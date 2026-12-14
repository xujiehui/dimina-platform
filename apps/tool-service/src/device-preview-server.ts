import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdtemp } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Artifact, Workspace } from "@dimina-studio/contracts";
import {
  DEVICE_PREVIEW_TTL_MS, MAX_DEVICE_PACKAGE_BYTES, isPrivateLanAddress, validateDevicePreviewTicket,
  type DevicePreviewTicket,
} from "@dimina-studio/contracts/device-preview";
import type { ToolDevicePreviewAddress } from "@dimina-studio/contracts/tool-service";
import { exportMobilePackage } from "@dimina-studio/tool-core";
import {
  assertNoSymbolicLinks, ensureSafeDirectory, hasFilesystemCode, readRegularFile, removeOwnedDirectory,
} from "../../../packages/tool-core/src/filesystem.js";

const MAX_CONNECTIONS = 8;
const MAX_REQUEST_HEADERS = 32;
const MAX_DOWNLOAD_ATTEMPTS = 8;
const CONNECTION_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;

interface DevicePreviewStartOptions {
  workspace: Workspace;
  artifact: Artifact;
  address: string;
}

interface DevicePackageRequest {
  method?: string;
  url?: string;
  rawHeaders: readonly string[];
  remoteAddress?: string;
}

interface OwnedStagingDirectory {
  path: string;
  device: number;
  inode: number;
}

export function listDevicePreviewAddresses(): ToolDevicePreviewAddress[] {
  const addresses = new Map<string, ToolDevicePreviewAddress>();
  for (const [interfaceName, interfaces] of Object.entries(networkInterfaces())) {
    for (const networkInterface of interfaces ?? []) {
      if (networkInterface.family !== "IPv4" || networkInterface.internal || !isPrivateLanAddress(networkInterface.address)) continue;
      if (!addresses.has(networkInterface.address)) {
        addresses.set(networkInterface.address, { address: networkInterface.address, label: `${interfaceName} - ${networkInterface.address}` });
      }
    }
  }
  return [...addresses.values()].sort((firstAddress, secondAddress) => firstAddress.label.localeCompare(secondAddress.label));
}

export function assertLocalDevicePreviewAddress(address: string): void {
  if (!isPrivateLanAddress(address) || !listDevicePreviewAddresses().some((candidate) => candidate.address === address)) {
    throw new Error("Select a current private IPv4 address of this computer for local device preview.");
  }
}

export function getDevicePackageRequestStatus(
  request: DevicePackageRequest,
  ticket: Pick<DevicePreviewTicket, "host" | "port" | "ticket" | "expiresAt">,
  now = Date.now(),
): 200 | 403 | 404 | 405 | 410 {
  if (now >= ticket.expiresAt) return 410;
  if (!isPrivateLanAddress(ticket.host) || !isPrivateLanAddress(request.remoteAddress ?? "")) return 403;
  if (request.rawHeaders.length % 2 !== 0 || request.rawHeaders.length > MAX_REQUEST_HEADERS * 2) return 403;
  let hostCount = 0;
  for (let headerIndex = 0; headerIndex < request.rawHeaders.length; headerIndex += 2) {
    const headerName = request.rawHeaders[headerIndex].toLowerCase();
    const headerValue = request.rawHeaders[headerIndex + 1];
    if (headerName === "host") {
      hostCount += 1;
      if (headerValue !== `${ticket.host}:${ticket.port}`) return 403;
    }
    if (["origin", "referer", "range", "content-length", "transfer-encoding", "content-encoding", "expect", "trailer", "upgrade"].includes(headerName) ||
      headerName.startsWith("sec-fetch-")) return 403;
  }
  if (hostCount !== 1) return 403;
  if (request.method !== "GET") return 405;
  if (request.url !== `/v1/${ticket.ticket}/package.zip`) return 404;
  return 200;
}

// Trusted-LAN plain HTTP only: the QR-bound digest checks bytes, not publisher authorization.
// Separate from the loopback Web preview, this exposes one immutable ZIP and no control endpoints.
class DevicePreviewSession {
  private readonly controller = new AbortController();
  private readonly sockets = new Set<Socket>();
  private readonly server = createServer({ maxHeaderSize: 8 * 1024 }, (request, response) => this.handleRequest(request, response));
  private staging?: OwnedStagingDirectory;
  private packageContent?: Buffer;
  private ticket?: DevicePreviewTicket;
  private expirationTimer?: ReturnType<typeof setTimeout>;
  private activeDownload?: Socket;
  private downloadAttempts = 0;
  private remainingDownloadBytes = 0;
  private opening?: Promise<DevicePreviewTicket>;
  private closing?: Promise<void>;
  private listenerClosing?: Promise<void>;

  constructor(private readonly dataDirectory: string, private readonly options: DevicePreviewStartOptions) {
    this.server.requestTimeout = CONNECTION_TIMEOUT_MS;
    this.server.headersTimeout = CONNECTION_TIMEOUT_MS;
    this.server.keepAliveTimeout = 1_000;
    // Do not truncate rawHeaders: a hidden Origin/Host after the limit must still be rejected by the policy.
    this.server.maxHeadersCount = 0;
    this.server.maxRequestsPerSocket = 1;
    this.server.maxConnections = MAX_CONNECTIONS;
    this.server.on("connection", (socket) => {
      if (this.isExpiredOrClosed() || !isPrivateLanAddress(socket.remoteAddress ?? "") || this.sockets.size >= MAX_CONNECTIONS) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
      socket.setTimeout(CONNECTION_TIMEOUT_MS, () => socket.destroy());
    });
    this.server.on("clientError", (_error, socket) => socket.destroy());
    this.server.on("connect", (_request, socket) => socket.destroy());
    this.server.on("upgrade", (_request, socket) => socket.destroy());
    this.server.on("checkContinue", (_request, response) => this.respond(response, 403));
    this.server.on("checkExpectation", (_request, response) => this.respond(response, 403));
    this.server.on("error", () => { void this.close().catch(() => undefined); });
  }

  start(previousClosed: Promise<void>): Promise<DevicePreviewTicket> {
    this.opening ??= this.prepare(previousClosed).catch(async (error: unknown) => {
      this.controller.abort(new Error("The local device preview could not start."));
      this.packageContent = undefined;
      await this.closeListener();
      await this.removeStaging();
      throw error;
    });
    return this.opening;
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.controller.abort(new Error("The local device preview was stopped or replaced."));
      clearTimeout(this.expirationTimer);
      this.packageContent = undefined;
      const listenerClosed = this.closeListener();
      this.closing = (async () => {
        // Publication can finish its final hard link after cancellation; wait before deleting our staging directory.
        await this.opening?.catch(() => undefined);
        await listenerClosed;
        await this.closeListener();
        await this.removeStaging();
      })();
    }
    return this.closing;
  }

  private async prepare(previousClosed: Promise<void>): Promise<DevicePreviewTicket> {
    await previousClosed;
    this.controller.signal.throwIfAborted();
    if (!isAbsolute(this.dataDirectory) || this.dataDirectory.includes("\0")) throw new Error("Device preview requires an absolute data directory.");
    const previewDirectory = join(this.dataDirectory, "device-previews");
    await ensureSafeDirectory(previewDirectory);
    this.controller.signal.throwIfAborted();
    const stagingPath = await mkdtemp(join(previewDirectory, "session-"));
    const stagingStatus = await lstat(stagingPath);
    if (!stagingStatus.isDirectory() || stagingStatus.isSymbolicLink()) throw new Error("The device preview staging directory is unsafe.");
    this.staging = { path: stagingPath, device: stagingStatus.dev, inode: stagingStatus.ino };
    this.controller.signal.throwIfAborted();
    const packagePath = join(stagingPath, "package.zip");
    // Local debugging intentionally reuses version 1, allowing replacement of the same installed preview.
    const exported = await exportMobilePackage(this.options.workspace, this.options.artifact, packagePath, { versionCode: 1 }, this.controller.signal);
    this.controller.signal.throwIfAborted();
    const packageContent = await readRegularFile(packagePath, MAX_DEVICE_PACKAGE_BYTES);
    this.controller.signal.throwIfAborted();
    const sha256 = createHash("sha256").update(packageContent).digest("hex");
    if (packageContent.length === 0 || exported.bytes !== packageContent.length || exported.sha256 !== sha256) {
      throw new Error("The exported device preview package changed during verification.");
    }
    this.packageContent = packageContent;
    this.remainingDownloadBytes = packageContent.length * MAX_DOWNLOAD_ATTEMPTS;
    assertLocalDevicePreviewAddress(this.options.address);
    this.controller.signal.throwIfAborted();
    await new Promise<void>((resolveListening, rejectListening) => {
      const rejectListen = () => rejectListening(new Error("Could not open the selected local device preview listener."));
      this.server.once("error", rejectListen);
      this.server.listen(0, this.options.address, () => {
        this.server.off("error", rejectListen);
        resolveListening();
      });
    });
    this.controller.signal.throwIfAborted();
    const address = this.server.address();
    if (!address || typeof address === "string" || address.address !== this.options.address) {
      throw new Error("The device preview listener did not bind the selected address.");
    }
    this.ticket = validateDevicePreviewTicket({
      protocolVersion: 1, host: this.options.address, port: address.port, ticket: randomBytes(32).toString("hex"),
      appId: exported.appId, buildId: exported.buildId, versionCode: 1, sha256, bytes: packageContent.length,
      expiresAt: Date.now() + DEVICE_PREVIEW_TTL_MS,
    });
    this.expirationTimer = setTimeout(() => { void this.close().catch(() => undefined); }, this.ticket.expiresAt - Date.now());
    this.expirationTimer.unref();
    return { ...this.ticket };
  }

  private isExpiredOrClosed(): boolean {
    if (this.controller.signal.aborted) return true;
    if (this.ticket && Date.now() >= this.ticket.expiresAt) {
      void this.close().catch(() => undefined);
      return true;
    }
    return false;
  }

  private handleRequest(request: IncomingMessage, response: ServerResponse): void {
    const ticket = this.ticket;
    const packageContent = this.packageContent;
    if (this.isExpiredOrClosed() || !ticket || !packageContent) { response.destroy(); return; }
    const status = getDevicePackageRequestStatus({
      method: request.method, url: request.url, rawHeaders: request.rawHeaders, remoteAddress: request.socket.remoteAddress,
    }, ticket);
    if (status !== 200) { this.respond(response, status); return; }
    if (this.activeDownload || this.downloadAttempts >= MAX_DOWNLOAD_ATTEMPTS || this.remainingDownloadBytes < packageContent.length) {
      this.respond(response, 429);
      return;
    }
    this.activeDownload = request.socket;
    this.downloadAttempts += 1;
    // Reserve an entire download even if the peer aborts, bounding retries and total queued bytes together.
    this.remainingDownloadBytes -= packageContent.length;
    const downloadTimeout = setTimeout(() => request.socket.destroy(), DOWNLOAD_TIMEOUT_MS);
    downloadTimeout.unref();
    request.socket.once("close", () => {
      clearTimeout(downloadTimeout);
      if (this.activeDownload === request.socket) this.activeDownload = undefined;
    });
    response.on("error", () => request.socket.destroy());
    response.writeHead(200, {
      "Content-Type": "application/zip", "Content-Length": packageContent.length,
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Connection": "close",
    });
    response.end(packageContent);
  }

  private respond(response: ServerResponse, status: number): void {
    const body = Buffer.from("Local device preview request denied.\n");
    response.once("error", () => response.destroy());
    response.writeHead(status, {
      "Content-Type": "text/plain; charset=utf-8", "Content-Length": body.length,
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Connection": "close",
      ...(status === 405 ? { Allow: "GET" } : {}),
    });
    response.end(body);
  }

  private closeListener(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    if (!this.listenerClosing && this.server.listening) {
      this.listenerClosing = new Promise<void>((resolveClosed) => this.server.close(() => resolveClosed()));
      this.server.closeAllConnections();
    }
    return this.listenerClosing ?? Promise.resolve();
  }

  private async removeStaging(): Promise<void> {
    const staging = this.staging;
    if (!staging) return;
    try {
      await assertNoSymbolicLinks(staging.path);
      const currentStatus = await lstat(staging.path);
      if (currentStatus.isDirectory() && currentStatus.dev === staging.device && currentStatus.ino === staging.inode) {
        await removeOwnedDirectory(staging.path);
      }
      this.staging = undefined;
    } catch (error) {
      // A renamed/replaced directory is no longer ours to remove; never follow its replacement.
      if (hasFilesystemCode(error, "ENOENT") || hasFilesystemCode(error, "SYMLINK_NOT_ALLOWED")) { this.staging = undefined; return; }
      throw new Error("Could not clean the owned local device preview staging directory.");
    }
  }
}

export class DevicePreviewManager {
  private session?: DevicePreviewSession;
  private disposal?: Promise<void>;

  constructor(private readonly dataDirectory: string) {}

  start(options: DevicePreviewStartOptions): Promise<DevicePreviewTicket> {
    if (this.disposal) return Promise.reject(new Error("The local device preview manager has been shut down."));
    assertLocalDevicePreviewAddress(options.address);
    const previousClosed = this.session?.close() ?? Promise.resolve();
    const session = new DevicePreviewSession(this.dataDirectory, {
      address: options.address, workspace: { ...options.workspace, project: { ...options.workspace.project } }, artifact: { ...options.artifact },
    });
    this.session = session;
    return session.start(previousClosed);
  }

  stop(): Promise<void> {
    // Retain the closed session as a barrier: a concurrent subsequent start must await all earlier export cleanup.
    return this.session?.close() ?? Promise.resolve();
  }

  dispose(): Promise<void> {
    this.disposal ??= this.stop();
    return this.disposal;
  }
}
