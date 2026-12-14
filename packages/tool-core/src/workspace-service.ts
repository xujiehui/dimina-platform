import { randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import {
  projectConfigSchema,
  type FileContent,
  type ProjectConfig,
  type Workspace,
  type WorkspaceFile,
} from "@dimina-studio/contracts";
import {
  MAX_FILE_BYTES,
  MAX_TEXT_BYTES,
  MAX_WORKSPACE_BYTES,
  WorkspaceError,
  assertNoSymbolicLinks,
  calculateDigest,
  collectRegularFiles,
  decodeEditableText,
  hasFilesystemCode,
  isPathInside,
  openRegularFile,
  readBoundedFileHandle,
  readRegularFile,
  removeOwnedDirectory,
  validateProjectPath,
} from "./filesystem.js";

const EDITABLE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json",
  ".wxml", ".wxss", ".wxs", ".sjs", ".xml", ".html", ".css", ".scss", ".sass", ".less", ".md", ".txt",
]);

export function parseProjectConfig(content: string): ProjectConfig {
  let configValue: unknown;
  try {
    configValue = JSON.parse(content);
  } catch {
    throw new WorkspaceError("INVALID_PROJECT_CONFIG", "studio.project.json must contain valid JSON.");
  }
  const parsedConfig = projectConfigSchema.safeParse(configValue);
  if (!parsedConfig.success) {
    throw new WorkspaceError("INVALID_PROJECT_CONFIG", `Invalid studio.project.json: ${parsedConfig.error.message}`);
  }
  if (parsedConfig.data.sourceRoot !== ".") {
    throw new WorkspaceError("UNSUPPORTED_SOURCE_ROOT", "This version supports only sourceRoot: \".\" in studio.project.json.");
  }
  return parsedConfig.data;
}

export class WorkspaceService {
  private readonly authorizedWorkspaces = new Map<string, Workspace>();
  private readonly pendingWrites = new Map<string, Promise<unknown>>();

  async open(rootPath: string): Promise<Workspace> {
    const absoluteRootPath = resolve(rootPath);
    await collectRegularFiles(absoluteRootPath);
    const projectConfig = parseProjectConfig(decodeEditableText(await readRegularFile(join(absoluteRootPath, "studio.project.json"), MAX_TEXT_BYTES)));
    const workspace: Workspace = Object.freeze({
      workspaceId: randomUUID(),
      rootPath: absoluteRootPath,
      project: Object.freeze(projectConfig),
    });
    this.authorizedWorkspaces.set(workspace.workspaceId, workspace);
    return workspace;
  }

  async create(templateDirectory: string, destinationPath: string): Promise<Workspace> {
    const sourceDirectory = resolve(templateDirectory);
    const absoluteDestination = resolve(destinationPath);
    if (isPathInside(sourceDirectory, absoluteDestination) || isPathInside(absoluteDestination, sourceDirectory)) {
      throw new WorkspaceError("INVALID_DESTINATION", "The template and destination directories must not contain one another.");
    }
    const templateFiles = await collectRegularFiles(sourceDirectory);
    parseProjectConfig(decodeEditableText(await readRegularFile(join(sourceDirectory, "studio.project.json"), MAX_TEXT_BYTES)));
    await assertNoSymbolicLinks(dirname(absoluteDestination));
    try {
      await lstat(absoluteDestination);
      throw new WorkspaceError("DESTINATION_EXISTS", `The destination already exists; it will not be overwritten: ${absoluteDestination}`);
    } catch (error) {
      if (!hasFilesystemCode(error, "ENOENT")) throw error;
    }
    await mkdir(absoluteDestination);
    try {
      for (const templateFile of templateFiles) {
        const sourceContent = await readRegularFile(join(sourceDirectory, templateFile.path), MAX_FILE_BYTES);
        const destinationFile = join(absoluteDestination, templateFile.path);
        await mkdir(dirname(destinationFile), { recursive: true });
        await writeFile(destinationFile, sourceContent, { flag: "wx", mode: 0o600 });
      }
      return await this.open(absoluteDestination);
    } catch (error) {
      await removeOwnedDirectory(absoluteDestination);
      throw error;
    }
  }

  get(workspaceId: string): Workspace {
    const workspace = this.authorizedWorkspaces.get(workspaceId);
    if (!workspace) {
      throw new WorkspaceError("UNAUTHORIZED_WORKSPACE", "This workspace has not been authorized in the current session.");
    }
    return workspace;
  }

  async listFiles(workspaceId: string): Promise<WorkspaceFile[]> {
    return collectRegularFiles(this.get(workspaceId).rootPath);
  }

  async readFile(workspaceId: string, projectPath: string): Promise<FileContent> {
    const workspace = this.get(workspaceId);
    this.assertEditablePath(projectPath);
    const content = await readRegularFile(join(workspace.rootPath, projectPath), MAX_TEXT_BYTES);
    return { path: projectPath, content: decodeEditableText(content), digest: calculateDigest(content) };
  }

  async writeFile(workspaceId: string, projectPath: string, content: string, expectedDigest: string): Promise<FileContent> {
    const workspace = this.get(workspaceId);
    this.assertEditablePath(projectPath);
    if (!/^[a-f0-9]{64}$/.test(expectedDigest)) {
      throw new WorkspaceError("INVALID_DIGEST", "expectedDigest must be a SHA-256 hexadecimal digest from readFile.");
    }
    const contentBytes = Buffer.from(content, "utf8");
    if (contentBytes.length > MAX_TEXT_BYTES) throw new WorkspaceError("FILE_TOO_LARGE", "Editable text is limited to 2,000,000 UTF-8 bytes.");
    if (decodeEditableText(contentBytes) !== content) throw new WorkspaceError("NOT_UTF8_TEXT", "The content contains invalid Unicode text.");
    const updatedProject = projectPath === "studio.project.json" ? parseProjectConfig(content) : undefined;
    const absoluteFilePath = join(workspace.rootPath, projectPath);
    const previousWrite = this.pendingWrites.get(absoluteFilePath) ?? Promise.resolve();
    const pendingWrite = previousWrite.catch(() => undefined).then(async () => {
      this.get(workspaceId);
      const workspaceFiles = await collectRegularFiles(workspace.rootPath);
      const totalBytesAfterWrite = workspaceFiles.reduce((totalBytes, workspaceFile) => totalBytes + (workspaceFile.path === projectPath ? contentBytes.length : workspaceFile.size), 0);
      if (totalBytesAfterWrite > MAX_WORKSPACE_BYTES) throw new WorkspaceError("WORKSPACE_LIMIT", "The updated workspace would exceed 128 MiB.");
      const fileHandle = await openRegularFile(absoluteFilePath, true);
      try {
        const previousContent = await readBoundedFileHandle(fileHandle, MAX_TEXT_BYTES);
        decodeEditableText(previousContent);
        if (calculateDigest(previousContent) !== expectedDigest) {
          throw new WorkspaceError("FILE_CONFLICT", `The file changed after it was read. Reload it before saving: ${projectPath}`);
        }
        await fileHandle.writeFile(contentBytes);
        await fileHandle.truncate(contentBytes.length);
      } finally {
        await fileHandle.close();
      }
      if (updatedProject && this.authorizedWorkspaces.has(workspaceId)) {
        this.authorizedWorkspaces.set(workspaceId, Object.freeze({ ...workspace, project: Object.freeze(updatedProject) }));
      }
      return { path: projectPath, content, digest: calculateDigest(contentBytes) };
    });
    this.pendingWrites.set(absoluteFilePath, pendingWrite);
    try {
      return await pendingWrite;
    } finally {
      if (this.pendingWrites.get(absoluteFilePath) === pendingWrite) this.pendingWrites.delete(absoluteFilePath);
    }
  }

  closeAll(): void {
    this.authorizedWorkspaces.clear();
  }

  private assertEditablePath(projectPath: string): void {
    validateProjectPath(projectPath);
    if (!EDITABLE_EXTENSIONS.has(extname(projectPath).toLowerCase())) {
      throw new WorkspaceError("UNSUPPORTED_FILE_TYPE", `This file extension is not editable: ${projectPath}`);
    }
  }
}
