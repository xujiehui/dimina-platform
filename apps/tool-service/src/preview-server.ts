import { randomBytes, randomUUID } from "node:crypto";
import { constants as filesystemConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { relativePathSchema, type Artifact, type Workspace } from "@dimina-studio/contracts";
import { toolPreviewSessionSchema, type ToolPreviewSession } from "@dimina-studio/contracts/tool-service";

const MAX_RESOURCE_BYTES = 32 * 1024 * 1024;
const PREVIEW_CSP = "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self' blob: about:; object-src 'none'; base-uri 'self'; form-action 'none'";
const PERMISSIONS_POLICY = "accelerometer=(), autoplay=(), bluetooth=(), camera=(), clipboard-read=(), clipboard-write=(), display-capture=(), fullscreen=(), gamepad=(), geolocation=(), gyroscope=(), hid=(), local-fonts=(), magnetometer=(), microphone=(), midi=(), payment=(), publickey-credentials-get=(), screen-wake-lock=(), serial=(), speaker-selection=(), usb=(), xr-spatial-tracking=()";
const RESOURCE_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".ttf": "font/ttf", ".woff": "font/woff", ".wasm": "application/wasm", ".map": "application/json; charset=utf-8",
};

interface PreviewServerOptions {
  previewDirectory: string;
  workspace: Workspace;
  artifact: Artifact;
}

interface PreviewDescriptor {
  appId: string;
  name: string;
  buildId: string;
  artifactDigest: string;
  entryPage: string;
  sessionId: string;
}

function isPathInside(rootDirectory: string, candidatePath: string): boolean {
  const relativePath = relative(rootDirectory, candidatePath);
  return relativePath === "" || !isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${sep}`);
}

async function validateResourceDirectory(directoryPath: string): Promise<string> {
  if (!isAbsolute(directoryPath)) throw new Error("Preview resource directories must be absolute.");
  const directory = resolve(directoryPath);
  const rootPath = parse(directory).root;
  let currentPath = rootPath;
  for (const segment of directory.slice(rootPath.length).split(sep).filter(Boolean)) {
    currentPath = join(currentPath, segment);
    const pathStatus = await lstat(currentPath);
    if (pathStatus.isSymbolicLink() || !pathStatus.isDirectory()) throw new Error("Preview resources require directories without symbolic links.");
  }
  if (await realpath(directory) !== directory) throw new Error("Preview resource directory is not canonical.");
  return directory;
}

async function readResource(rootDirectory: string, resourcePath: string): Promise<Buffer> {
  if (!relativePathSchema.safeParse(resourcePath).success) throw new Error("Invalid preview resource path.");
  if ((await lstat(rootDirectory)).isSymbolicLink() || await realpath(rootDirectory) !== rootDirectory) throw new Error("Unsafe preview resource directory.");
  let candidatePath = rootDirectory;
  for (const segment of resourcePath.split("/")) {
    candidatePath = join(candidatePath, segment);
    if (!isPathInside(rootDirectory, candidatePath) || (await lstat(candidatePath)).isSymbolicLink()) throw new Error("Unsafe preview resource path.");
  }
  if (!isPathInside(rootDirectory, await realpath(candidatePath))) throw new Error("Preview resource escaped its authorized directory.");
  const pathStatus = await lstat(candidatePath);
  if (!pathStatus.isFile() || pathStatus.size > MAX_RESOURCE_BYTES) throw new Error("Preview resource is not a supported regular file.");
  const fileHandle = await open(candidatePath, filesystemConstants.O_RDONLY | filesystemConstants.O_NOFOLLOW);
  try {
    const openedStatus = await fileHandle.stat();
    if (!openedStatus.isFile() || openedStatus.size > MAX_RESOURCE_BYTES || openedStatus.ino !== pathStatus.ino || openedStatus.dev !== pathStatus.dev ||
      await realpath(candidatePath) !== candidatePath) throw new Error("Preview resource changed during authorization.");
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (totalBytes <= MAX_RESOURCE_BYTES) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_RESOURCE_BYTES + 1 - totalBytes));
      const { bytesRead } = await fileHandle.read(chunk, 0, chunk.length, totalBytes);
      if (bytesRead === 0) return Buffer.concat(chunks, totalBytes);
      chunks.push(chunk.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }
    throw new Error("Preview resource exceeds the resource size limit.");
  } finally { await fileHandle.close(); }
}

function decodeResourcePath(rawUrl: string, prefix: string): string | undefined {
  if (rawUrl.length > 8192 || !rawUrl.startsWith("/") || rawUrl.startsWith("//") || /[\\\x00-\x20\x7f#]/.test(rawUrl)) return undefined;
  const rawPath = rawUrl.split("?", 1)[0];
  if (/%(?:2f|5c|00|25)/i.test(rawPath)) return undefined;
  const hasUnsafeSegment = (path: string) => path.slice(1).split("/").some((segment) => segment === "." || segment === ".." || segment === "");
  if (hasUnsafeSegment(rawPath)) return undefined;
  try {
    const decodedPath = decodeURIComponent(rawPath);
    if (/[\\\x00-\x20\x7f%?#]/.test(decodedPath) || hasUnsafeSegment(decodedPath) || !rawPath.startsWith(prefix) || !decodedPath.startsWith(prefix)) return undefined;
    return decodedPath.slice(prefix.length);
  } catch { return undefined; }
}

function readEntryPage(configContent: Buffer): string {
  const config: unknown = JSON.parse(configContent.toString("utf8"));
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("The authorized build has an invalid app configuration.");
  const appConfig = config as { app?: { entryPagePath?: unknown; pages?: unknown[] }; pages?: unknown[] };
  const entryPage = appConfig.app?.entryPagePath ?? appConfig.app?.pages?.[0] ?? appConfig.pages?.[0] ?? "pages/index/index";
  if (!relativePathSchema.safeParse(entryPage).success) throw new Error("The authorized build has an invalid preview entry page.");
  return entryPage as string;
}

export class PreviewServer {
  readonly sessionId = randomUUID();
  readonly workspaceId: string;
  private readonly artifact: Artifact;
  private readonly name: string;
  private readonly prefix = `/${randomBytes(32).toString("hex")}/`;
  private readonly server = createServer((request, response) => {
    void this.handleRequest(request, response).catch(() => {
      // Resource errors deliberately exclude paths, tickets, and artifact contents.
      if (!response.headersSent) this.respond(response, 404, "Resource not authorized or not found");
      else response.destroy();
    });
  });
  private previewRoot = "";
  private artifactRoot = "";
  private origin = "";
  private descriptor?: PreviewDescriptor;
  private opening?: Promise<ToolPreviewSession>;
  private closing?: Promise<void>;

  constructor(private readonly options: PreviewServerOptions) {
    this.workspaceId = options.workspace.workspaceId;
    this.name = options.workspace.project.name;
    this.artifact = { ...options.artifact };
    this.server.requestTimeout = 10_000;
    this.server.headersTimeout = 10_000;
    this.server.keepAliveTimeout = 1_000;
    this.server.maxHeadersCount = 50;
  }

  start(): Promise<ToolPreviewSession> {
    this.opening ??= this.startListening();
    return this.opening;
  }

  close(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      await this.opening?.catch(() => undefined);
      if (!this.server.listening) return;
      await new Promise<void>((resolveClosed, rejectClosed) => {
        this.server.close((error) => error ? rejectClosed(new Error("Could not close the preview listener.")) : resolveClosed());
        this.server.closeAllConnections();
      });
    });
    return this.closing;
  }

  private async startListening(): Promise<ToolPreviewSession> {
    if (this.closing) throw new Error("The preview session is closed.");
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(this.artifact.appId)) throw new Error("The authorized build has an invalid runtime identity.");
    this.previewRoot = await validateResourceDirectory(this.options.previewDirectory);
    this.artifactRoot = await validateResourceDirectory(this.artifact.outputPath);
    await Promise.all(["index.html", "host.js", "host.css", "runtime/assets/container.js", "runtime/assets/index.css", "runtime/pageFrame.html"].map((resourcePath) => readResource(this.previewRoot, resourcePath)));
    const entryPage = readEntryPage(await readResource(this.artifactRoot, "main/app-config.json"));
    this.descriptor = {
      appId: this.artifact.appId, name: this.name, buildId: this.artifact.buildId,
      artifactDigest: this.artifact.artifactDigest, entryPage, sessionId: this.sessionId,
    };
    if (this.closing) throw new Error("The preview session is closed.");
    await new Promise<void>((resolveListening, rejectListening) => {
      const rejectListen = () => rejectListening(new Error("Could not open the isolated preview listener."));
      this.server.once("error", rejectListen);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", rejectListen);
        resolveListening();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("The preview listener did not provide a loopback address.");
    this.origin = `http://127.0.0.1:${address.port}`;
    return toolPreviewSessionSchema.parse({
      sessionId: this.sessionId, workspaceId: this.workspaceId, buildId: this.artifact.buildId,
      artifactDigest: this.artifact.artifactDigest, url: `${this.origin}${this.prefix}index.html`,
    });
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("Content-Security-Policy", PREVIEW_CSP);
    response.setHeader("Permissions-Policy", PERMISSIONS_POLICY);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cache-Control", "no-store");
    const hostHeaderCount = request.rawHeaders.filter((header, index) => index % 2 === 0 && header.toLowerCase() === "host").length;
    if (this.closing || !this.origin || hostHeaderCount !== 1 || request.headers.host !== new URL(this.origin).host ||
      request.headers.origin !== undefined && request.headers.origin !== this.origin) {
      this.respond(response, 403, "Denied");
      return;
    }
    if (request.method !== "GET") {
      response.setHeader("Allow", "GET");
      this.respond(response, 405, "Only resource GET requests are supported");
      return;
    }
    const resourcePath = decodeResourcePath(request.url ?? "", this.prefix);
    if (resourcePath === undefined) { this.respond(response, 404, "Resource not authorized or not found"); return; }
    if (resourcePath === "preview.json") { this.respond(response, 200, JSON.stringify(this.descriptor), RESOURCE_CONTENT_TYPES[".json"]); return; }
    const contentType = RESOURCE_CONTENT_TYPES[extname(resourcePath)];
    if (!contentType) { this.respond(response, 404, "Resource not authorized or not found"); return; }
    let rootDirectory: string;
    let filePath: string;
    let adaptRuntime = false;
    if (["index.html", "host.js", "host.css"].includes(resourcePath) || resourcePath.startsWith("runtime/")) {
      rootDirectory = this.previewRoot;
      filePath = resourcePath;
      adaptRuntime = resourcePath.startsWith("runtime/");
    } else if (/^assets\/(?:service|pageFrame)(?:[.-][A-Za-z0-9_-]+)?\.(?:js|css)$/.test(resourcePath)) {
      rootDirectory = this.previewRoot;
      filePath = `runtime/${resourcePath}`;
      adaptRuntime = true;
    } else if (resourcePath.startsWith(`${this.artifact.appId}/`)) {
      rootDirectory = this.artifactRoot;
      filePath = resourcePath.slice(this.artifact.appId.length + 1);
    } else { this.respond(response, 404, "Resource not authorized or not found"); return; }
    let content = await readResource(rootDirectory, filePath);
    if (adaptRuntime && [".html", ".js"].includes(extname(filePath))) {
      // The pinned devkit emits root-absolute worker/page-frame URLs; never expose an unticketed alias.
      const adaptedSource = content.toString("utf8").replace(/(["'`])\/assets\/((?:service|pageFrame)(?:[.-][A-Za-z0-9_-]+)?\.(?:js|css))\1/g,
        (_match, quote: string, assetName: string) => `${quote}${this.prefix}assets/${assetName}${quote}`);
      content = Buffer.from(adaptedSource);
    }
    if (!this.closing) this.respond(response, 200, content, contentType);
    else response.destroy();
  }

  private respond(response: ServerResponse, statusCode: number, content: string | Buffer, contentType = "text/plain; charset=utf-8"): void {
    response.writeHead(statusCode, { "Content-Type": contentType, "Content-Length": Buffer.byteLength(content) });
    response.end(content);
  }
}
