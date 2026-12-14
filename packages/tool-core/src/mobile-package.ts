import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { link, lstat, mkdtemp } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ZipFile } from "yazl";
import {
  mobilePackageExportSchema,
  mobilePackageOptionsSchema,
  relativePathSchema,
  type Artifact,
  type MobilePackageExport,
  type MobilePackageOptions,
  type Workspace,
} from "@dimina-studio/contracts";
import {
  IGNORED_DIRECTORY_NAMES,
  MAX_FILE_COUNT,
  MAX_WORKSPACE_BYTES,
  WorkspaceError,
  assertNoSymbolicLinks,
  collectRegularFiles,
  decodeEditableText,
  ensureSafeDirectory,
  hasFilesystemCode,
  isPathInside,
  readRegularFile,
  removeOwnedDirectory,
} from "./filesystem.js";

interface PackageFile {
  path: string;
  content: Buffer;
}

export async function exportMobilePackage(
  workspace: Workspace,
  artifact: Artifact,
  destinationPath: string,
  options: MobilePackageOptions,
  signal?: AbortSignal,
): Promise<MobilePackageExport> {
  const packageOptions = mobilePackageOptionsSchema.parse(options);
  if (!isAbsolute(destinationPath) || destinationPath.includes("\0") || !/\.zip$/i.test(destinationPath)) {
    throw new WorkspaceError("INVALID_PATH", "The mobile package destination must be an absolute ZIP file path.");
  }
  const packagePath = resolve(destinationPath);
  if (isPathInside(workspace.rootPath, packagePath)) {
    const firstSegment = relative(workspace.rootPath, packagePath).split(sep)[0];
    if (!IGNORED_DIRECTORY_NAMES.has(firstSegment)) {
      throw new WorkspaceError("INVALID_PATH", "Export outside the project or into an excluded directory such as .dimina/exports.");
    }
  }
  if (isPathInside(artifact.outputPath, packagePath)) {
    throw new WorkspaceError("INVALID_PATH", "A mobile package cannot be written into its source artifact.");
  }
  signal?.throwIfAborted();
  const artifactFiles = await collectRegularFiles(artifact.outputPath, new Set(), signal);
  if (artifactFiles.length >= MAX_FILE_COUNT) throw new WorkspaceError("ARTIFACT_LIMIT", "The mobile package, including config.json, exceeds 5,000 files.");

  const artifactHasher = createHash("sha256");
  const packageFiles: PackageFile[] = [];
  const portablePaths = new Set<string>(["config.json"]);
  const portableDirectories = new Set<string>();
  let totalBytes = 0;
  for (const artifactFile of artifactFiles) {
    signal?.throwIfAborted();
    const portablePath = artifactFile.path.normalize("NFC").toLowerCase();
    const pathSegments = portablePath.split("/");
    const parentPaths = pathSegments.slice(0, -1).map((_segment, index) => pathSegments.slice(0, index + 1).join("/"));
    if (portablePaths.has(portablePath) || portableDirectories.has(portablePath) || parentPaths.some((parentPath) => portablePaths.has(parentPath))) {
      throw new Error(`The artifact has a conflicting mobile package path: ${artifactFile.path}`);
    }
    portablePaths.add(portablePath);
    for (const parentPath of parentPaths) portableDirectories.add(parentPath);
    const content = await readRegularFile(join(artifact.outputPath, artifactFile.path));
    totalBytes += content.length;
    if (totalBytes > MAX_WORKSPACE_BYTES) throw new WorkspaceError("ARTIFACT_LIMIT", "The mobile package exceeds 128 MiB.");
    // Match BuildManager's tree digest, and archive these same checked bytes rather than reopening files.
    artifactHasher.update(`${Buffer.byteLength(artifactFile.path, "utf8")}:${artifactFile.path}:${content.length}:`);
    artifactHasher.update(content);
    packageFiles.push({ path: artifactFile.path, content });
  }
  if (artifactHasher.digest("hex") !== artifact.artifactDigest) {
    throw new Error("The successful artifact has been modified; rebuild before exporting a mobile package.");
  }
  const compiledConfig = packageFiles.find((entry) => entry.path === "main/app-config.json");
  const compiledLogic = packageFiles.find((entry) => entry.path === "main/logic.js");
  if (!compiledConfig || !compiledLogic?.content.length) {
    throw new Error("A mobile package requires main/app-config.json and nonempty main/logic.js.");
  }
  const appConfig: unknown = JSON.parse(decodeEditableText(compiledConfig.content));
  const app = typeof appConfig === "object" && appConfig !== null && "app" in appConfig ? appConfig.app : undefined;
  const pages = typeof app === "object" && app !== null && "pages" in app ? app.pages : undefined;
  const entryPath = relativePathSchema.parse(Array.isArray(pages) ? pages[0] : undefined);
  const rootConfig = Buffer.from(`${JSON.stringify({
    appId: artifact.appId,
    name: workspace.project.name,
    path: entryPath,
    ...packageOptions,
  }, null, 2)}\n`, "utf8");
  totalBytes += rootConfig.length;
  if (totalBytes > MAX_WORKSPACE_BYTES) throw new WorkspaceError("ARTIFACT_LIMIT", "The mobile package exceeds 128 MiB.");
  packageFiles.unshift({ path: "config.json", content: rootConfig });

  await ensureSafeDirectory(dirname(packagePath));
  await assertProtectedExportDirectory(dirname(packagePath));
  try {
    await lstat(packagePath);
    throw new WorkspaceError("DESTINATION_EXISTS", "The ZIP destination already exists. Choose a new file; exports never overwrite existing files.");
  } catch (error) {
    if (!hasFilesystemCode(error, "ENOENT")) throw error;
  }
  signal?.throwIfAborted();
  const stagingDirectory = await mkdtemp(join(dirname(packagePath), ".dimina-zip-"));
  try {
    const stagingIdentity = await lstat(stagingDirectory);
    const stagedPackagePath = join(stagingDirectory, "package.zip");
    const archive = new ZipFile();
    const archiveHasher = createHash("sha256");
    let packageBytes = 0;
    const digestStream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        archiveHasher.update(chunk);
        packageBytes += chunk.length;
        callback(null, chunk);
      },
    });
    const outputStream = createWriteStream(stagedPackagePath, { flags: "wx", mode: 0o600 });
    const activeInputs = new Set<Readable>();
    archive.on("error", (error: Error) => {
      for (const inputStream of activeInputs) inputStream.destroy();
      outputStream.destroy(error);
    });
    const writing = pipeline(archive.outputStream, digestStream, outputStream, { signal });
    try {
      for (const packageFile of packageFiles) {
        // Lazy streams keep only one compressor active, even for thousands of small files.
        archive.addReadStreamLazy(packageFile.path, {
          mtime: new Date(2000, 0, 1), mode: 0o100644, forceDosTimestamp: true, size: packageFile.content.length,
        }, (openInput) => {
          const inputStream = Readable.from(readPackageChunks(packageFile.content, signal), { objectMode: false });
          activeInputs.add(inputStream);
          inputStream.once("close", () => activeInputs.delete(inputStream));
          inputStream.on("error", (error) => archive.emit("error", error));
          openInput(null, inputStream);
        });
      }
      archive.end();
      await writing;
    } catch (error) {
      archive.emit("error", error instanceof Error ? error : new Error(String(error)));
      await writing.catch(() => undefined);
      throw error;
    }
    const result = mobilePackageExportSchema.parse({
      ...packageOptions,
      appId: artifact.appId,
      buildId: artifact.buildId,
      artifactDigest: artifact.artifactDigest,
      sourceDigest: artifact.sourceDigest,
      toolchainId: artifact.toolchainId,
      packagePath,
      sha256: archiveHasher.digest("hex"),
      bytes: packageBytes,
    });
    await assertNoSymbolicLinks(dirname(packagePath));
    await assertProtectedExportDirectory(dirname(packagePath));
    const currentStagingIdentity = await lstat(stagingDirectory);
    if (currentStagingIdentity.isSymbolicLink() || currentStagingIdentity.dev !== stagingIdentity.dev || currentStagingIdentity.ino !== stagingIdentity.ino) {
      throw new Error("The mobile package staging directory changed during export.");
    }
    signal?.throwIfAborted();
    // A same-filesystem hard link publishes the complete ZIP atomically without clobbering another export.
    await link(stagedPackagePath, packagePath);
    return result;
  } finally {
    await removeOwnedDirectory(stagingDirectory);
  }
}

function* readPackageChunks(content: Buffer, signal?: AbortSignal): Generator<Buffer> {
  for (let offset = 0; offset < content.length; offset += 64 * 1024) {
    signal?.throwIfAborted();
    yield content.subarray(offset, Math.min(offset + 64 * 1024, content.length));
  }
}

async function assertProtectedExportDirectory(directoryPath: string): Promise<void> {
  if (process.platform === "win32") return;
  const currentUserId = process.getuid?.();
  if (currentUserId === undefined) throw new Error("Cannot verify the export directory owner on this platform.");
  for (let currentPath = resolve(directoryPath); ; currentPath = dirname(currentPath)) {
    const status = await lstat(currentPath);
    const trustedOwner = status.uid === 0 || status.uid === currentUserId;
    const protectedStickyDirectory = (status.mode & 0o1000) !== 0 && trustedOwner;
    if (!trustedOwner || ((status.mode & 0o022) !== 0 && !protectedStickyDirectory)) {
      throw new WorkspaceError("UNSAFE_DIRECTORY", "Export to an owned directory whose ancestors cannot be renamed by other users, not an unprotected shared directory.");
    }
    if (dirname(currentPath) === currentPath) break;
  }
}
