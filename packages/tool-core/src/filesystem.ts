import { constants as filesystemConstants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { relativePathSchema } from "@dimina-studio/contracts";

export const MAX_TEXT_BYTES = 2_000_000;
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_WORKSPACE_BYTES = 128 * 1024 * 1024;
export const MAX_FILE_COUNT = 5_000;
export const IGNORED_DIRECTORY_NAMES = new Set([".git", "node_modules", ".dimina", "dist", "out"]);

export class WorkspaceError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}

export interface RegularFileEntry {
  path: string;
  size: number;
}

export function calculateDigest(content: Uint8Array | string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function isPathInside(parentDirectory: string, candidatePath: string): boolean {
  const relativePath = relative(parentDirectory, candidatePath);
  return relativePath === "" || (!isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${sep}`));
}

export function validateProjectPath(projectPath: string): void {
  if (!relativePathSchema.safeParse(projectPath).success) {
    throw new WorkspaceError("INVALID_PATH", "Expected a relative project path without absolute paths, traversal, or backslashes.");
  }
  if (projectPath.split("/").some((segment) => IGNORED_DIRECTORY_NAMES.has(segment))) {
    throw new WorkspaceError("IGNORED_PATH", `Access to an excluded project path is not allowed: ${projectPath}`);
  }
}

export async function assertNoSymbolicLinks(absolutePath: string): Promise<void> {
  const resolvedPath = resolve(absolutePath);
  const pathRoot = parse(resolvedPath).root;
  const pathSegments = resolvedPath.slice(pathRoot.length).split(sep).filter(Boolean);
  let currentPath = pathRoot;
  for (const pathSegment of pathSegments) {
    currentPath = join(currentPath, pathSegment);
    const pathStatus = await lstat(currentPath);
    if (pathStatus.isSymbolicLink()) {
      throw new WorkspaceError("SYMLINK_NOT_ALLOWED", `Symbolic links are not allowed: ${currentPath}`);
    }
  }
}

export async function ensureSafeDirectory(directoryPath: string): Promise<void> {
  const resolvedDirectory = resolve(directoryPath);
  const directoryRoot = parse(resolvedDirectory).root;
  let currentDirectory = directoryRoot;
  for (const directorySegment of resolvedDirectory.slice(directoryRoot.length).split(sep).filter(Boolean)) {
    currentDirectory = join(currentDirectory, directorySegment);
    try {
      await mkdir(currentDirectory);
    } catch (error) {
      if (!hasFilesystemCode(error, "EEXIST")) throw error;
    }
    const directoryStatus = await lstat(currentDirectory);
    if (directoryStatus.isSymbolicLink() || !directoryStatus.isDirectory()) {
      throw new WorkspaceError("UNSAFE_DIRECTORY", `Expected a directory without symbolic links: ${currentDirectory}`);
    }
  }
}

export async function collectRegularFiles(
  rootDirectory: string,
  ignoredNames: ReadonlySet<string> = IGNORED_DIRECTORY_NAMES,
  signal?: AbortSignal,
): Promise<RegularFileEntry[]> {
  await assertNoSymbolicLinks(rootDirectory);
  if (!(await lstat(rootDirectory)).isDirectory()) {
    throw new WorkspaceError("NOT_A_DIRECTORY", `Expected a project directory: ${rootDirectory}`);
  }
  const collectedFiles: RegularFileEntry[] = [];
  let totalBytes = 0;
  let directoryCount = 0;
  async function visitDirectory(directoryPath: string, projectPrefix: string, depth: number): Promise<void> {
    signal?.throwIfAborted();
    directoryCount += 1;
    if (depth > 64 || directoryCount > MAX_FILE_COUNT) {
      throw new WorkspaceError("WORKSPACE_LIMIT", "The directory depth or directory count exceeds the workspace limit.");
    }
    await assertNoSymbolicLinks(directoryPath);
    const directoryEntries = await readdir(directoryPath, { withFileTypes: true });
    directoryEntries.sort((firstEntry, secondEntry) => firstEntry.name.localeCompare(secondEntry.name, "en"));
    for (const directoryEntry of directoryEntries) {
      signal?.throwIfAborted();
      const absoluteEntryPath = join(directoryPath, directoryEntry.name);
      const projectPath = projectPrefix ? `${projectPrefix}/${directoryEntry.name}` : directoryEntry.name;
      const entryStatus = await lstat(absoluteEntryPath);
      if (entryStatus.isSymbolicLink()) {
        throw new WorkspaceError("SYMLINK_NOT_ALLOWED", `Symbolic links are not allowed: ${projectPath}`);
      }
      if (!relativePathSchema.safeParse(projectPath).success) {
        throw new WorkspaceError("INVALID_PATH", `Unsupported project file path: ${projectPath}`);
      }
      if (entryStatus.isDirectory()) {
        if (!ignoredNames.has(directoryEntry.name)) await visitDirectory(absoluteEntryPath, projectPath, depth + 1);
      } else if (entryStatus.isFile()) {
        if (ignoredNames.has(directoryEntry.name)) continue;
        totalBytes += entryStatus.size;
        if (entryStatus.size > MAX_FILE_BYTES || totalBytes > MAX_WORKSPACE_BYTES || collectedFiles.length >= MAX_FILE_COUNT) {
          throw new WorkspaceError("WORKSPACE_LIMIT", "The workspace exceeds 5,000 files, 32 MiB per file, or 128 MiB in total.");
        }
        collectedFiles.push({ path: projectPath, size: entryStatus.size });
      } else {
        throw new WorkspaceError("NOT_A_REGULAR_FILE", `Only regular files and directories are supported: ${projectPath}`);
      }
    }
  }
  await visitDirectory(rootDirectory, "", 0);
  return collectedFiles;
}

export async function openRegularFile(absolutePath: string, writable = false): Promise<FileHandle> {
  await assertNoSymbolicLinks(absolutePath);
  if (!(await lstat(absolutePath)).isFile()) {
    throw new WorkspaceError("NOT_A_REGULAR_FILE", `Expected a regular file: ${absolutePath}`);
  }
  const fileHandle = await open(absolutePath, (writable ? filesystemConstants.O_RDWR : filesystemConstants.O_RDONLY) | filesystemConstants.O_NOFOLLOW);
  try {
    if (!(await fileHandle.stat()).isFile()) {
      throw new WorkspaceError("NOT_A_REGULAR_FILE", `Expected a regular file: ${absolutePath}`);
    }
    return fileHandle;
  } catch (error) {
    await fileHandle.close();
    throw error;
  }
}

export async function readBoundedFileHandle(fileHandle: FileHandle, maximumBytes: number): Promise<Buffer> {
  if ((await fileHandle.stat()).size > maximumBytes) {
    throw new WorkspaceError("FILE_TOO_LARGE", `The file exceeds the ${maximumBytes}-byte limit.`);
  }
  const contentChunks: Buffer[] = [];
  let bytesReadTotal = 0;
  while (bytesReadTotal <= maximumBytes) {
    const contentChunk = Buffer.alloc(Math.min(64 * 1024, maximumBytes + 1 - bytesReadTotal));
    const { bytesRead } = await fileHandle.read(contentChunk, 0, contentChunk.length, bytesReadTotal);
    if (bytesRead === 0) return Buffer.concat(contentChunks, bytesReadTotal);
    contentChunks.push(contentChunk.subarray(0, bytesRead));
    bytesReadTotal += bytesRead;
  }
  throw new WorkspaceError("FILE_TOO_LARGE", `The file exceeds the ${maximumBytes}-byte limit.`);
}

export async function readRegularFile(absolutePath: string, maximumBytes = MAX_FILE_BYTES): Promise<Buffer> {
  const fileHandle = await openRegularFile(absolutePath);
  try {
    return await readBoundedFileHandle(fileHandle, maximumBytes);
  } finally {
    await fileHandle.close();
  }
}

export function decodeEditableText(content: Buffer): string {
  try {
    const decodedContent = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
    if (decodedContent.includes("\0")) throw new Error("NUL character");
    return decodedContent;
  } catch {
    throw new WorkspaceError("NOT_UTF8_TEXT", "Only valid UTF-8 text without NUL characters can be edited.");
  }
}

export function hasFilesystemCode(error: unknown, expectedCode: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === expectedCode;
}

export async function removeOwnedDirectory(directoryPath: string): Promise<void> {
  async function makeWritable(currentPath: string): Promise<void> {
    const pathStatus = await lstat(currentPath);
    if (pathStatus.isSymbolicLink()) return;
    if (pathStatus.isDirectory()) {
      await chmod(currentPath, 0o700);
      for (const entryName of await readdir(currentPath)) await makeWritable(join(currentPath, entryName));
    }
  }
  try {
    await makeWritable(directoryPath);
    await rm(directoryPath, { recursive: true, force: true });
  } catch (error) {
    if (!hasFilesystemCode(error, "ENOENT")) throw error;
  }
}

export function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
