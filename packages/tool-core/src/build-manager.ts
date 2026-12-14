import { createHash, randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  PROTOCOL_VERSION,
  TOOLCHAIN_ID,
  type Artifact,
  type BuildEvent,
  type BuildResult,
  type CompilerAdapter,
  type Diagnostic,
  type Workspace,
} from "@dimina-studio/contracts";
import {
  IGNORED_DIRECTORY_NAMES,
  MAX_TEXT_BYTES,
  MAX_WORKSPACE_BYTES,
  WorkspaceError,
  assertNoSymbolicLinks,
  collectRegularFiles,
  decodeEditableText,
  ensureSafeDirectory,
  formatError,
  hasFilesystemCode,
  isPathInside,
  readRegularFile,
  removeOwnedDirectory,
  type RegularFileEntry,
} from "./filesystem.js";
import { checkSnapshotTypes } from "./typecheck.js";
import { parseProjectConfig } from "./workspace-service.js";

export interface BuildManagerOptions {
  adapter: CompilerAdapter;
  dataDirectory: string;
  toolchainId?: string;
  timeoutMs?: number;
}

interface BuildTask {
  buildId: string;
  workspace: Workspace;
  controller: AbortController;
  finished: boolean;
  timedOut: boolean;
}

interface SourceSnapshot {
  sourceDirectory: string;
  sourceDigest: string;
  files: RegularFileEntry[];
}

class DiagnosticFailure extends Error {
  constructor(public readonly diagnostics: Diagnostic[]) {
    super(diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
  }
}

export class BuildManager {
  private readonly adapter: CompilerAdapter;
  private readonly dataDirectory: string;
  private readonly toolchainId: string;
  private readonly timeoutMs: number;
  private readonly latestTasks = new Map<string, BuildTask>();
  private readonly pendingResults = new Set<Promise<BuildResult>>();
  private readonly listeners = new Set<(event: BuildEvent) => void>();
  private disposed = false;

  constructor(options: BuildManagerOptions) {
    this.adapter = options.adapter;
    this.dataDirectory = resolve(options.dataDirectory);
    this.toolchainId = options.toolchainId ?? TOOLCHAIN_ID;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0 || this.timeoutMs > 2_147_483_647) {
      throw new Error("timeoutMs must be a positive finite timer duration.");
    }
  }

  start(workspace: Workspace): { buildId: string; result: Promise<BuildResult> } {
    if (this.disposed) throw new Error("The build manager has been disposed.");
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(workspace.workspaceId)) throw new Error("Invalid workspace identifier.");
    this.cancel(workspace.workspaceId);
    const task: BuildTask = {
      buildId: randomUUID(),
      workspace: { ...workspace, rootPath: resolve(workspace.rootPath), project: { ...workspace.project } },
      controller: new AbortController(),
      finished: false,
      timedOut: false,
    };
    this.latestTasks.set(workspace.workspaceId, task);
    this.emit({ buildId: task.buildId, workspaceId: workspace.workspaceId, status: "queued", diagnostics: [] });
    const result = this.execute(task);
    this.pendingResults.add(result);
    void result.then(() => this.pendingResults.delete(result), () => this.pendingResults.delete(result));
    return { buildId: task.buildId, result };
  }

  cancel(workspaceId: string): void {
    const task = this.latestTasks.get(workspaceId);
    if (task && !task.finished) task.controller.abort(new Error("The build was cancelled or superseded by a newer build."));
  }

  subscribe(listener: (event: BuildEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const workspaceId of this.latestTasks.keys()) this.cancel(workspaceId);
    await Promise.allSettled([...this.pendingResults]);
    this.listeners.clear();
  }

  private async execute(task: BuildTask): Promise<BuildResult> {
    let stagingDirectory: string | undefined;
    let diagnostics: Diagnostic[] = [];
    let completedResult: BuildResult;
    const timeoutHandle = setTimeout(() => {
      if (!task.finished) {
        task.timedOut = true;
        task.controller.abort(new Error(`The build exceeded the ${this.timeoutMs} ms timeout.`));
      }
    }, this.timeoutMs);
    try {
      this.assertCurrentTask(task);
      this.assertDataDirectoryIsOutsideSources(task.workspace.rootPath);
      await ensureSafeDirectory(join(this.dataDirectory, "staging"));
      stagingDirectory = await mkdtemp(join(this.dataDirectory, "staging", `${task.buildId}-`));
      this.assertCurrentTask(task);
      this.emit({ buildId: task.buildId, workspaceId: task.workspace.workspaceId, status: "running", diagnostics: [] });
      const snapshot = await this.createSourceSnapshot(task, stagingDirectory);
      parseProjectConfig(decodeEditableText(await readRegularFile(join(snapshot.sourceDirectory, "studio.project.json"), MAX_TEXT_BYTES)));
      diagnostics = checkSnapshotTypes(snapshot.sourceDirectory, snapshot.files);
      if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) throw new DiagnosticFailure(diagnostics);
      this.assertCurrentTask(task);
      const outputDirectory = join(stagingDirectory, "output");
      await mkdir(outputDirectory);
      const compilerDiagnostics = await this.adapter.compile({
        sourceDirectory: snapshot.sourceDirectory,
        outputDirectory,
        signal: task.controller.signal,
        onLog: (message) => {
          if (!task.controller.signal.aborted && this.latestTasks.get(task.workspace.workspaceId) === task) {
            this.emit({ buildId: task.buildId, workspaceId: task.workspace.workspaceId, status: "running", diagnostics: [], message: message.slice(0, 16_384) });
          }
        },
      });
      diagnostics.push(...compilerDiagnostics);
      this.assertCurrentTask(task);
      if (diagnostics.some((diagnostic) => diagnostic.severity === "error")) throw new DiagnosticFailure(diagnostics);
      const runtimeAppId = await this.validateOutput(outputDirectory, snapshot.sourceDirectory);
      const artifactDigest = await this.digestDirectory(outputDirectory, task.controller.signal);
      this.assertCurrentTask(task);
      const artifactDirectory = join(this.dataDirectory, "artifacts", artifactDigest);
      await this.persistContentDirectory(snapshot.sourceDirectory, join(this.dataDirectory, "sources", snapshot.sourceDigest), snapshot.sourceDigest, task.controller.signal);
      await this.persistContentDirectory(outputDirectory, artifactDirectory, artifactDigest, task.controller.signal);
      const artifact: Artifact = {
        buildId: task.buildId,
        artifactDigest,
        sourceDigest: snapshot.sourceDigest,
        toolchainId: this.toolchainId,
        outputPath: artifactDirectory,
        appId: runtimeAppId,
      };
      await ensureSafeDirectory(join(this.dataDirectory, "active"));
      const stagedManifest = join(stagingDirectory, "active.json");
      await writeFile(stagedManifest, `${JSON.stringify(artifact, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      await assertNoSymbolicLinks(join(this.dataDirectory, "active"));
      // A synchronous rename keeps the latest-task check and publication in one event-loop turn.
      this.assertCurrentTask(task);
      renameSync(stagedManifest, join(this.dataDirectory, "active", `${task.workspace.workspaceId}.json`));
      task.finished = true;
      completedResult = { buildId: task.buildId, workspaceId: task.workspace.workspaceId, status: "succeeded", diagnostics, artifact };
    } catch (error) {
      if (task.controller.signal.aborted || this.latestTasks.get(task.workspace.workspaceId) !== task) {
        diagnostics = [{ source: "build", severity: task.timedOut ? "error" : "info", message: task.timedOut ? `The build exceeded the ${this.timeoutMs} ms timeout.` : "The build was cancelled or superseded by a newer build." }];
        completedResult = { buildId: task.buildId, workspaceId: task.workspace.workspaceId, status: task.timedOut ? "failed" : "cancelled", diagnostics };
      } else {
        if (error instanceof DiagnosticFailure) diagnostics = error.diagnostics;
        else diagnostics.push({ source: error instanceof WorkspaceError ? "workspace" : "build", severity: "error", message: formatError(error) });
        completedResult = { buildId: task.buildId, workspaceId: task.workspace.workspaceId, status: "failed", diagnostics };
      }
      task.finished = true;
    } finally {
      clearTimeout(timeoutHandle);
    }
    if (stagingDirectory) {
      try {
        await removeOwnedDirectory(stagingDirectory);
      } catch (error) {
        completedResult.diagnostics.push({ source: "build", severity: "warning", message: `Could not clean task staging: ${formatError(error)}` });
      }
    }
    if (completedResult.status !== "succeeded" || this.latestTasks.get(task.workspace.workspaceId) === task) this.emit(completedResult);
    if (this.latestTasks.get(task.workspace.workspaceId) === task) this.latestTasks.delete(task.workspace.workspaceId);
    return completedResult;
  }

  private async createSourceSnapshot(task: BuildTask, stagingDirectory: string): Promise<SourceSnapshot> {
    const sourceDirectory = join(stagingDirectory, "source");
    const sourceFiles = await collectRegularFiles(task.workspace.rootPath, IGNORED_DIRECTORY_NAMES, task.controller.signal);
    await mkdir(sourceDirectory);
    const sourceHasher = createHash("sha256");
    let copiedBytes = 0;
    const copiedFiles: RegularFileEntry[] = [];
    const copiedDirectories = new Set<string>([sourceDirectory]);
    for (const sourceFile of sourceFiles) {
      this.assertCurrentTask(task);
      const sourceContent = await readRegularFile(join(task.workspace.rootPath, sourceFile.path));
      copiedBytes += sourceContent.length;
      if (copiedBytes > MAX_WORKSPACE_BYTES) throw new WorkspaceError("WORKSPACE_LIMIT", "The source snapshot exceeds 128 MiB.");
      const snapshotFilePath = join(sourceDirectory, sourceFile.path);
      await mkdir(dirname(snapshotFilePath), { recursive: true });
      await writeFile(snapshotFilePath, sourceContent, { flag: "wx", mode: 0o444 });
      for (let directoryPath = dirname(snapshotFilePath); isPathInside(sourceDirectory, directoryPath); directoryPath = dirname(directoryPath)) {
        copiedDirectories.add(directoryPath);
        if (directoryPath === sourceDirectory) break;
      }
      this.updateTreeDigest(sourceHasher, sourceFile.path, sourceContent);
      copiedFiles.push({ path: sourceFile.path, size: sourceContent.length });
    }
    for (const copiedDirectory of [...copiedDirectories].sort((firstPath, secondPath) => secondPath.length - firstPath.length)) {
      await chmod(copiedDirectory, 0o555);
    }
    this.assertCurrentTask(task);
    return { sourceDirectory, sourceDigest: sourceHasher.digest("hex"), files: copiedFiles };
  }

  private async validateOutput(outputDirectory: string, sourceDirectory: string): Promise<string> {
    let configContent: Buffer;
    let logicContent: Buffer;
    try {
      configContent = await readRegularFile(join(outputDirectory, "main", "app-config.json"), MAX_TEXT_BYTES);
      logicContent = await readRegularFile(join(outputDirectory, "main", "logic.js"));
    } catch (error) {
      throw new Error(`DMCC output must contain regular main/app-config.json and main/logic.js files: ${formatError(error)}`);
    }
    let compiledAppId: unknown;
    try {
      const appConfig: unknown = JSON.parse(decodeEditableText(configContent));
      if (typeof appConfig !== "object" || appConfig === null || Array.isArray(appConfig)) throw new Error("Expected a JSON object.");
      compiledAppId = "appId" in appConfig ? appConfig.appId : undefined;
    } catch (error) {
      throw new Error(`Invalid DMCC main/app-config.json: ${formatError(error)}`);
    }
    if (logicContent.length === 0) throw new Error("DMCC main/logic.js must not be empty.");
    return this.resolveRuntimeAppId(sourceDirectory, compiledAppId);
  }

  private async resolveRuntimeAppId(sourceDirectory: string, compiledAppId: unknown): Promise<string> {
    let projectConfigContent: Buffer | undefined;
    try {
      projectConfigContent = await readRegularFile(join(sourceDirectory, "project.config.json"), MAX_TEXT_BYTES);
    } catch (error) {
      if (!hasFilesystemCode(error, "ENOENT")) throw error;
    }
    let runtimeAppId = compiledAppId;
    let identitySource = "main/app-config.json.appId";
    if (projectConfigContent !== undefined) {
      let projectConfig: unknown;
      try {
        projectConfig = JSON.parse(decodeEditableText(projectConfigContent));
        if (typeof projectConfig !== "object" || projectConfig === null || Array.isArray(projectConfig)) throw new Error("Expected a JSON object.");
      } catch (error) {
        throw new Error(`Invalid snapshot project.config.json: ${formatError(error)}`);
      }
      if ("appid" in projectConfig) {
        runtimeAppId = projectConfig.appid;
        identitySource = "project.config.json.appid";
      }
    }
    if (typeof runtimeAppId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(runtimeAppId)) {
      throw new Error(`Invalid runtime appId from ${identitySource}: expected 1-200 letters, digits, underscores, or hyphens. The platform miniAppId is not a runtime identity fallback.`);
    }
    return runtimeAppId;
  }

  private async digestDirectory(directoryPath: string, signal: AbortSignal): Promise<string> {
    const artifactFiles = await collectRegularFiles(directoryPath, new Set(), signal);
    const artifactHasher = createHash("sha256");
    let totalBytes = 0;
    for (const artifactFile of artifactFiles) {
      signal.throwIfAborted();
      const artifactContent = await readRegularFile(join(directoryPath, artifactFile.path));
      totalBytes += artifactContent.length;
      if (totalBytes > MAX_WORKSPACE_BYTES) throw new WorkspaceError("ARTIFACT_LIMIT", "The build output exceeds 128 MiB.");
      this.updateTreeDigest(artifactHasher, artifactFile.path, artifactContent);
    }
    return artifactHasher.digest("hex");
  }

  private updateTreeDigest(hasher: ReturnType<typeof createHash>, projectPath: string, content: Buffer): void {
    hasher.update(`${Buffer.byteLength(projectPath, "utf8")}:${projectPath}:${content.length}:`);
    hasher.update(content);
  }

  private async persistContentDirectory(sourceDirectory: string, destinationDirectory: string, expectedDigest: string, signal: AbortSignal): Promise<void> {
    await ensureSafeDirectory(dirname(destinationDirectory));
    try {
      await lstat(destinationDirectory);
    } catch (error) {
      if (!hasFilesystemCode(error, "ENOENT")) throw error;
      signal.throwIfAborted();
      try {
        // macOS needs write permission on a directory to update its parent during rename.
        await chmod(sourceDirectory, 0o755);
        await rename(sourceDirectory, destinationDirectory);
        await chmod(destinationDirectory, 0o555);
        return;
      } catch (renameError) {
        if (!hasFilesystemCode(renameError, "EEXIST") && !hasFilesystemCode(renameError, "ENOTEMPTY")) throw renameError;
      }
    }
    if (await this.digestDirectory(destinationDirectory, signal) !== expectedDigest) {
      throw new Error(`A content-addressed directory has been modified: ${destinationDirectory}`);
    }
    await removeOwnedDirectory(sourceDirectory);
  }

  private assertDataDirectoryIsOutsideSources(sourceDirectory: string): void {
    if (isPathInside(sourceDirectory, this.dataDirectory)) {
      const firstDirectory = relative(sourceDirectory, this.dataDirectory).split(sep)[0];
      if (!firstDirectory || !IGNORED_DIRECTORY_NAMES.has(firstDirectory)) {
        throw new Error("dataDirectory must be outside the project or inside an excluded directory such as .dimina.");
      }
    }
  }

  private assertCurrentTask(task: BuildTask): void {
    task.controller.signal.throwIfAborted();
    if (this.disposed || this.latestTasks.get(task.workspace.workspaceId) !== task) throw new Error("This build is no longer the latest task.");
  }

  private emit(result: BuildResult & { message?: string }): void {
    for (const listener of this.listeners) {
      try {
        listener({ ...result, protocolVersion: PROTOCOL_VERSION });
      } catch {
        // A UI listener must not interrupt compilation or artifact publication.
      }
    }
  }
}
