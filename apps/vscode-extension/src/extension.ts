import * as vscode from "vscode";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { mobilePackageOptionsSchema, type BuildEvent, type Workspace } from "@dimina-studio/contracts";
import { resolveDiminaResources, resolveDiminaStorageDirectory } from "./resources.js";
import { ToolServiceClient } from "./tool-service-client.js";
import { DevicePreviewPanel, createDevicePreviewQr } from "./device-preview-panel.js";
import { LiveBuildScheduler } from "./live-build-scheduler.js";
import { PreviewPanel } from "./preview-panel.js";
import { DebuggerView } from "./debugger-view.js";
import { initializeDevelopmentWorkbench, initializePreviewDockLayout } from "./workbench-layout.js";
import { PreviewViewProvider } from "./preview-view.js";
import { RuntimeDebugController } from "./runtime-debug-controller.js";
import { BuildCompletionTracker } from "./build-completion-tracker.js";
import { ProjectDetailsPanel, type ProjectDetails } from "./project-details-panel.js";

let activeClient: ToolServiceClient | undefined;
let activePreviewPanel: PreviewPanel | undefined;
let disposeDevicePreview: (() => Promise<void>) | undefined;

interface DevicePreviewContext {
  folder: vscode.WorkspaceFolder;
  client: ToolServiceClient;
  startSent: boolean;
  cancelled: boolean;
  panel?: DevicePreviewPanel;
  stopping?: Promise<void>;
  expiresAt?: number;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

interface SuccessfulBuild {
  workspaceId: string;
  buildId: string;
  appId: string;
  builtAt: number;
}

interface LivePreviewContext {
  folder: vscode.WorkspaceFolder;
  panel: PreviewPanel;
  scheduler: LiveBuildScheduler;
  watcher: vscode.FileSystemWatcher;
  automatic: boolean;
  revision: number;
  disposed: boolean;
  sessionUpdates: Promise<void>;
  latestSuccessfulBuild?: { workspaceId: string; buildId: string };
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Dimina");
  const diagnostics = vscode.languages.createDiagnosticCollection("dimina");
  const workspaces = new Map<string, Workspace>();
  const latestBuilds = new Map<string, string>();
  const latestSuccessfulBuilds = new Map<string, SuccessfulBuild>();
  const buildStates = new Map<string, { state: string; errors: number }>();
  const buildCompletion = new BuildCompletionTracker();
  const diagnosticFiles = new Map<string, vscode.Uri[]>();
  const debuggerView = new DebuggerView();
  const runtimeDebugger = new RuntimeDebugController((state) => debuggerView.setRuntimeState(state), (message) => output.appendLine(`[debugger] ${message}`));
  const previewView = new PreviewViewProvider(() => { void vscode.commands.executeCommand("dimina.preview"); }, () => showProjectDetails());
  let preview: LivePreviewContext | undefined;
  let openingPreview: Promise<void> | undefined;
  let devicePreview: DevicePreviewContext | undefined;
  let openingDevicePreview = false;
  let devicePreviewRevision = 0;
  let devicePreviewDisposed = false;
  let devicePreviewOperations: Promise<void> = Promise.resolve();
  let buildAndPreviewCancellation: AbortController | undefined;
  let buildAndPreviewFolder: vscode.WorkspaceFolder | undefined;
  const explicitSaveContents = new Map<string, string>();
  let selectedProjectFolder: vscode.WorkspaceFolder | undefined;
  let detailsPanel: ProjectDetailsPanel | undefined;
  let devicePreviewFailure = false;
  let controlsDisposed = false;
  const contextValues = new Map<string, string | number | boolean>();
  const buildStatus = vscode.window.createStatusBarItem("dimina.buildStatus", vscode.StatusBarAlignment.Left, 110);
  const deviceStatus = vscode.window.createStatusBarItem("dimina.deviceStatus", vscode.StatusBarAlignment.Left, 109);
  debuggerView.onInspect = (command) => preview?.panel.inspect(command);
  debuggerView.onRuntimeCommand = (command, epoch) => { void runtimeDebugger.execute(command, epoch); };
  context.subscriptions.push(output, diagnostics, runtimeDebugger, debuggerView, previewView, buildCompletion, buildStatus, deviceStatus,
    { dispose: () => { controlsDisposed = true; buildAndPreviewCancellation?.abort(); detailsPanel?.dispose(); } },
    vscode.window.registerWebviewViewProvider(PreviewViewProvider.viewId, previewView, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider("dimina.debuggerConsole", debuggerView, { webviewOptions: { retainContextWhenHidden: true } }));
  const workbenchInitialization = initializeDevelopmentWorkbench(context).catch((error: unknown) => output.appendLine(`[layout] ${String(error)}`));

  function getControlsFolder(): vscode.WorkspaceFolder | undefined {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const editorUri = vscode.window.activeTextEditor?.document.uri;
    const editorFolder = editorUri?.scheme === "file" ? vscode.workspace.getWorkspaceFolder(editorUri) : undefined;
    return folders.find((folder) => folder.uri.toString() === selectedProjectFolder?.uri.toString()) ?? editorFolder ?? folders[0];
  }

  function getProjectDetails(): ProjectDetails {
    const folder = getControlsFolder();
    const successfulBuild = folder ? latestSuccessfulBuilds.get(folder.uri.fsPath) : undefined;
    const state = folder ? buildStates.get(folder.uri.fsPath)?.state : undefined;
    const labels: Record<string, string> = {
      idle: "\u5c1a\u672a\u7f16\u8bd1", building: "\u6b63\u5728\u7f16\u8bd1", succeeded: "\u7f16\u8bd1\u6210\u529f",
      failed: "\u7f16\u8bd1\u5931\u8d25", cancelled: "\u7f16\u8bd1\u5df2\u53d6\u6d88",
    };
    return { projectName: folder?.name, appId: successfulBuild?.appId, buildId: successfulBuild?.buildId,
      builtAt: successfulBuild?.builtAt, buildState: labels[state ?? "idle"]!, trusted: vscode.workspace.isTrusted };
  }

  function updateDevelopmentControls(): void {
    if (controlsDisposed) return;
    const folder = getControlsFolder();
    const projectState = folder ? buildStates.get(folder.uri.fsPath) : undefined;
    const state = projectState?.state ?? "idle";
    const deviceState = devicePreviewFailure ? "error" : devicePreview?.stopping ? "stopping"
      : openingDevicePreview || buildAndPreviewCancellation ? "preparing"
        : devicePreview?.expiresAt ? (devicePreview.expiresAt > Date.now() ? "available" : "expired") : "idle";
    const values: Record<string, string | number | boolean> = {
      "dimina.projectName": folder?.name ?? "", "dimina.buildState": state, "dimina.errorCount": projectState?.errors ?? 0,
      "dimina.hasSuccessfulBuild": Boolean(folder && latestSuccessfulBuilds.has(folder.uri.fsPath)), "dimina.devicePreviewState": deviceState,
    };
    for (const [key, value] of Object.entries(values)) {
      if (contextValues.get(key) === value) continue;
      contextValues.set(key, value);
      void vscode.commands.executeCommand("setContext", key, value).then(undefined, () => {
        output.appendLine("The development toolbar state could not be updated. Reload the window if needed.");
      });
    }
    const stateLabel = getProjectDetails().buildState;
    buildStatus.name = "Dimina \u7f16\u8bd1\u72b6\u6001";
    buildStatus.text = state === "building" ? "$(loading~spin) \u7f16\u8bd1\u4e2d" : `$(tools) ${stateLabel}`;
    buildStatus.tooltip = folder ? `${folder.name}\n${stateLabel}\n\u70b9\u51fb\u67e5\u770b\u7f16\u8bd1\u65e5\u5fd7` : "\u6253\u5f00\u9879\u76ee\u4e0e\u9884\u89c8\u6307\u5357";
    buildStatus.command = folder ? "dimina.showOutput" : "dimina.projectDetails";
    deviceStatus.name = "Dimina \u771f\u673a\u9884\u89c8";
    const activeDevicePreview = deviceState !== "idle";
    deviceStatus.text = deviceState === "available" ? "$(device-mobile) \u4e8c\u7ef4\u7801\u53ef\u4e0b\u8f7d"
      : deviceState === "preparing" ? "$(loading~spin) \u51c6\u5907\u771f\u673a\u9884\u89c8"
        : deviceState === "expired" ? "$(history) \u4e8c\u7ef4\u7801\u5df2\u8fc7\u671f"
          : deviceState === "error" ? "$(warning) \u9884\u89c8\u9700\u505c\u6b62" : "$(device-mobile) \u771f\u673a\u9884\u89c8";
    deviceStatus.tooltip = activeDevicePreview ? "\u70b9\u51fb\u505c\u6b62\u9884\u89c8\u3002\u4e8c\u7ef4\u7801\u6709\u6548\u4e0d\u4ee3\u8868\u624b\u673a\u5df2\u8fde\u63a5\u6216\u9996\u5c4f\u5df2\u6253\u5f00\u3002" : "\u4fdd\u5b58\u5e76\u7f16\u8bd1\u6210\u529f\u540e\uff0c\u786e\u8ba4\u5c40\u57df\u7f51\u6765\u6e90\u5e76\u751f\u6210\u4e8c\u7ef4\u7801\u3002";
    deviceStatus.command = activeDevicePreview ? "dimina.stopDevicePreview" : "dimina.buildAndDevicePreview";
    buildStatus.show();
    deviceStatus.show();
    detailsPanel?.update(getProjectDetails());
  }

  function queueDevicePreviewOperation<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = devicePreviewOperations.then(operation);
    devicePreviewOperations = result.then(() => undefined, () => undefined);
    return result;
  }

  function releaseDevicePreview(session: DevicePreviewContext): Promise<void> {
    if (session.stopping) return session.stopping;
    session.cancelled = true;
    if (session.expiryTimer) clearTimeout(session.expiryTimer);
    // Stop bypasses the pending start; both must settle before any later start.
    session.stopping = Promise.resolve().then(() => {
      if (session.startSent) return session.client.stopDevicePreview();
    }).then(() => {
      if (devicePreview === session) devicePreview = undefined;
      devicePreviewFailure = false;
      updateDevelopmentControls();
    }, (error: unknown) => {
      session.stopping = undefined;
      devicePreviewFailure = true;
      updateDevelopmentControls();
      throw error;
    });
    devicePreviewOperations = Promise.allSettled([devicePreviewOperations, session.stopping]).then(() => undefined);
    session.panel?.dispose();
    updateDevelopmentControls();
    return session.stopping;
  }

  function stopDevicePreview(): Promise<void> {
    devicePreviewRevision += 1;
    buildAndPreviewCancellation?.abort();
    updateDevelopmentControls();
    return devicePreview ? releaseDevicePreview(devicePreview) : devicePreviewOperations;
  }

  function showDevicePreviewError(): void {
    // The ticket and its URL must never reach logs, error dialogs, or the clipboard.
    output.appendLine("Device preview could not be revoked. Run Stop Device Preview again or close the editor window.");
    void vscode.window.showErrorMessage("\u672a\u80fd\u786e\u8ba4\u771f\u673a\u9884\u89c8\u5df2\u505c\u6b62\u3002\u8bf7\u91cd\u8bd5\u201c\u505c\u6b62\u771f\u673a\u9884\u89c8\u201d\uff0c\u6216\u5173\u95ed\u5ba2\u6237\u7aef\u7a97\u53e3\u64a4\u9500\u4e0b\u8f7d\uff1b\u4e8c\u7ef4\u7801\u6700\u957f 5 \u5206\u949f\u540e\u5931\u6548\u3002");
  }

  disposeDevicePreview = async () => {
    devicePreviewDisposed = true;
    controlsDisposed = true;
    detailsPanel?.dispose();
    buildCompletion.clear();
    await stopDevicePreview();
  };

  function showPreviewError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(`[preview] ${message}`);
    debuggerView.reportError(message);
    preview?.panel.update("error", message, preview.automatic);
  }

  async function releasePreviewSession(sessionId: string): Promise<void> {
    await activeClient?.closePreview(sessionId).catch((error: unknown) => output.appendLine(`[preview] ${String(error)}`));
  }

  async function showSuccessfulPreview(previewContext: LivePreviewContext, workspaceId: string, buildId: string): Promise<void> {
    const revision = ++previewContext.revision;
    const isCurrentUpdate = () => !previewContext.disposed && preview === previewContext && revision === previewContext.revision &&
      previewContext.latestSuccessfulBuild?.buildId === buildId;
    // Serialize opens as well as closes; rapid reloads must not reserve a third listener.
    previewContext.sessionUpdates = previewContext.sessionUpdates.then(async () => {
      if (!isCurrentUpdate()) return;
      await previewContext.panel.invalidatePending();
      if (!isCurrentUpdate()) return;
      const client = getClient();
      const session = await client.openPreview(workspaceId, buildId);
      if (!isCurrentUpdate()) await client.closePreview(session.sessionId);
      else {
        debuggerView.beginSession(buildId);
        previewContext.panel.showSession(session);
      }
    }).catch((error: unknown) => {
      if (isCurrentUpdate()) showPreviewError(error);
    });
    await previewContext.sessionUpdates;
  }

  function handleBuildEvent(event: BuildEvent): void {
    const workspace = workspaces.get(event.workspaceId);
    if (!workspace) return;
    if (event.status === "queued") {
      latestBuilds.set(event.workspaceId, event.buildId);
      for (const documentUri of diagnosticFiles.get(event.workspaceId) ?? []) diagnostics.delete(documentUri);
      diagnosticFiles.delete(event.workspaceId);
    }
    if (latestBuilds.get(event.workspaceId) !== event.buildId) return;
    buildCompletion.observe(event);
    const buildState = event.status === "queued" || event.status === "running" ? "building" : event.status;
    const previousState = buildStates.get(workspace.rootPath);
    buildStates.set(workspace.rootPath, { state: buildState, errors: event.diagnostics.filter((diagnostic) => diagnostic.severity === "error").length });
    debuggerView.appendBuild(event);
    const currentPreview = preview?.folder.uri.fsPath === workspace.rootPath ? preview : undefined;
    if (event.message) output.append(event.message);
    if (event.status === "queued" || event.status === "running") {
      currentPreview?.scheduler.notifyBuildStatus(event.status);
      if (event.status === "queued" && currentPreview) {
        currentPreview.revision += 1;
        void currentPreview.panel.invalidatePending().catch(showPreviewError);
        currentPreview.panel.update("building", "\u6b63\u5728\u7f16\u8bd1\u2026\u4fdd\u7559\u4e0a\u6b21\u753b\u9762", currentPreview.automatic);
      }
      if (previousState?.state !== buildState) updateDevelopmentControls();
      return;
    }

    const diagnosticsByFile = new Map<string, vscode.Diagnostic[]>();
    for (const diagnostic of event.diagnostics) {
      output.appendLine(`[${diagnostic.severity}] ${diagnostic.message}`);
      if (!diagnostic.file) continue;
      const filePath = resolve(workspace.rootPath, diagnostic.file);
      if (!isProjectFile(workspace.rootPath, filePath)) continue;
      const lineIndex = Math.max(0, (diagnostic.line ?? 1) - 1);
      const columnIndex = Math.max(0, (diagnostic.column ?? 1) - 1);
      const severity = diagnostic.severity === "error" ? vscode.DiagnosticSeverity.Error
        : diagnostic.severity === "warning" ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information;
      const editorDiagnostic = new vscode.Diagnostic(new vscode.Range(lineIndex, columnIndex, lineIndex, columnIndex + 1), diagnostic.message, severity);
      editorDiagnostic.source = `Dimina (${diagnostic.source})`;
      const fileDiagnostics = diagnosticsByFile.get(filePath) ?? [];
      fileDiagnostics.push(editorDiagnostic);
      diagnosticsByFile.set(filePath, fileDiagnostics);
    }
    const documentUris: vscode.Uri[] = [];
    for (const [filePath, fileDiagnostics] of diagnosticsByFile) {
      const documentUri = vscode.Uri.file(filePath);
      diagnostics.set(documentUri, fileDiagnostics);
      documentUris.push(documentUri);
    }
    diagnosticFiles.set(event.workspaceId, documentUris);
    output.appendLine(`Build ${event.buildId}: ${event.status}`);
    if (event.artifact) output.appendLine(`Artifact: ${event.artifact.outputPath}`);
    if (event.status === "succeeded" && event.artifact) {
      latestSuccessfulBuilds.set(workspace.rootPath, { workspaceId: event.workspaceId, buildId: event.buildId, appId: event.artifact.appId, builtAt: Date.now() });
    }
    updateDevelopmentControls();
    if (currentPreview) {
      if (event.status === "succeeded" && event.artifact) {
        currentPreview.latestSuccessfulBuild = { workspaceId: event.workspaceId, buildId: event.buildId };
        if (!currentPreview.scheduler.hasPendingChanges) void showSuccessfulPreview(currentPreview, event.workspaceId, event.buildId);
      } else if (event.status === "failed") {
        currentPreview.panel.update("error", "\u7f16\u8bd1\u5931\u8d25\uff0c\u4fdd\u7559\u4e0a\u6b21\u6210\u529f\u753b\u9762\u3002\u8bf7\u67e5\u770b\u95ee\u9898\u9762\u677f\u6216 Dimina \u65e5\u5fd7", currentPreview.automatic);
      } else if (event.status === "cancelled") {
        currentPreview.panel.update("idle", "\u6784\u5efa\u5df2\u53d6\u6d88\uff0c\u4fdd\u7559\u4e0a\u6b21\u753b\u9762", currentPreview.automatic);
      }
      currentPreview.scheduler.notifyBuildStatus(event.status);
    } else if (event.status === "failed") void vscode.window.showErrorMessage("\u7f16\u8bd1\u5931\u8d25\uff0c\u5df2\u4fdd\u7559\u4e0a\u6b21\u6210\u529f\u5236\u54c1\u3002\u8bf7\u70b9\u51fb\u9876\u90e8\u72b6\u6001\u6216\u5e95\u90e8\u72b6\u6001\u680f\u67e5\u770b\u95ee\u9898\u4e0e\u65e5\u5fd7\u3002");
  }

  function getStorageDirectory(): string {
    return resolveDiminaStorageDirectory(context.globalStorageUri,
      vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName);
  }

  function getClient(): ToolServiceClient {
    assertTrustedWorkspace();
    if (activeClient) return activeClient;
    const storageDirectory = getStorageDirectory();
    const configuration = vscode.workspace.getConfiguration("dimina");
    const { nodeExecutable, compilerEntry, serviceEntry, templateDirectory, previewDirectory } = resolveDiminaResources({
      extensionPath: context.extensionPath,
      developmentMode: context.extensionMode === vscode.ExtensionMode.Development,
      nodeExecutable: configuration.get<string>("nodeExecutable"),
      toolchainDirectory: configuration.get<string>("toolchainDirectory"),
    });
    activeClient = new ToolServiceClient({
      nodeExecutable, compilerEntry, serviceEntry, templateDirectory, previewDirectory,
      dataDirectory: join(storageDirectory, "builds"),
      onBuildEvent: handleBuildEvent,
      onOutput: (message) => output.append(message),
      onFailure: (message) => {
        buildCompletion.clear();
        buildStates.clear();
        workspaces.clear();
        latestBuilds.clear();
        latestSuccessfulBuilds.clear();
        diagnosticFiles.clear();
        diagnostics.clear();
        void stopDevicePreview().catch(showDevicePreviewError);
        updateDevelopmentControls();
        debuggerView.reportError(`Tool service unavailable: ${message}`);
        output.appendLine(`Tool service unavailable: ${message}. Run a Dimina command to start a new session.`);
        if (preview) {
          preview.revision += 1;
          preview.latestSuccessfulBuild = undefined;
          void preview.panel.invalidatePending().catch(showPreviewError);
          preview.panel.update("error", "\u5de5\u5177\u670d\u52a1\u5df2\u65ad\u5f00\uff0c\u8bf7\u91cd\u65b0\u7f16\u8bd1", preview.automatic);
          preview.scheduler.notifyBuildStatus("failed");
        }
      },
    });
    return activeClient;
  }

  async function selectProjectFolder(): Promise<vscode.WorkspaceFolder | undefined> {
    assertTrustedWorkspace();
    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.length) {
      showProjectDetails();
      return undefined;
    }
    const folder = folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick({ placeHolder: "\u9009\u62e9\u8981\u64cd\u4f5c\u7684 Dimina \u5de5\u7a0b" });
    if (folder && folder.uri.scheme !== "file") throw new Error("Dimina builds support only filesystem-backed project folders.");
    if (folder) selectedProjectFolder = folder;
    updateDevelopmentControls();
    return folder;
  }

  async function buildProject(folder: vscode.WorkspaceFolder, saveDirtyFiles: boolean, revealOutput: boolean, signal?: AbortSignal): Promise<{ client: ToolServiceClient; workspaceId: string; buildId: string }> {
    const assertNotCancelled = () => {
      if (signal?.aborted) throw new Error("\u672c\u6b21\u7f16\u8bd1\u5e76\u9884\u89c8\u5df2\u53d6\u6d88\u3002");
    };
    assertNotCancelled();
    assertTrustedWorkspace();
    if (saveDirtyFiles) {
      for (const document of vscode.workspace.textDocuments) {
        if (document.isDirty && document.uri.scheme === "file" && isProjectFile(folder.uri.fsPath, document.uri.fsPath)) {
          if (signal && preview?.folder.uri.toString() === folder.uri.toString()) explicitSaveContents.set(document.uri.fsPath, document.getText());
          if (!await document.save()) throw new Error(`Cannot save ${document.uri.fsPath}; the build was not started.`);
        }
      }
    }
    assertNotCancelled();
    await mkdir(getStorageDirectory(), { recursive: true });
    assertNotCancelled();
    const client = getClient();
    const workspace = await client.openProject(folder.uri.fsPath);
    assertNotCancelled();
    assertTrustedWorkspace();
    if (!vscode.workspace.workspaceFolders?.some((currentFolder) => currentFolder.uri.toString() === folder.uri.toString())) {
      throw new Error("The selected project folder is no longer open; the build was not started.");
    }
    workspaces.set(workspace.workspaceId, workspace);
    if (revealOutput) output.show(true);
    output.appendLine(`Building ${workspace.project.name} with the independent Dimina tool service...`);
    if (signal && preview?.folder.uri.toString() === folder.uri.toString()) preview.scheduler.consumePendingChanges();
    const result = await client.startBuild(workspace.workspaceId);
    return { client, workspaceId: workspace.workspaceId, buildId: result.buildId };
  }

  async function exportMobilePackage(): Promise<void> {
    const folder = await selectProjectFolder();
    if (!folder) return;
    assertTrustedWorkspace();
    const successfulBuild = latestSuccessfulBuilds.get(folder.uri.fsPath);
    const client = activeClient;
    if (!successfulBuild || !client) {
      void vscode.window.showWarningMessage("Run Dimina: Build Project successfully before exporting a Mobile ZIP. Export does not build current code.");
      return;
    }

    const assertCurrentExport = (): void => {
      assertTrustedWorkspace();
      if (!vscode.workspace.workspaceFolders?.some((currentFolder) => currentFolder.uri.toString() === folder.uri.toString())) {
        throw new Error("The selected project folder is no longer open; export was not started.");
      }
      if (activeClient !== client || workspaces.get(successfulBuild.workspaceId)?.rootPath !== folder.uri.fsPath) {
        throw new Error("The tool service session changed. Build the project successfully before exporting again.");
      }
      if (latestSuccessfulBuilds.get(folder.uri.fsPath) !== successfulBuild) {
        throw new Error("The last successful build changed. Run Export Mobile ZIP again to confirm the new build; export was not started.");
      }
    };

    assertCurrentExport();
    const confirmation = await vscode.window.showWarningMessage("Export the last successful build as a local Mobile ZIP?", {
      modal: true,
      detail: `App ID: ${successfulBuild.appId}\nBuild ID: ${successfulBuild.buildId}\n\nOnly this successful build is exported, not current code. Failed builds, unsaved edits and later unbuilt changes are not included.\n\nThis is a local test package without a production signature. The original artifact remains unchanged. Choose a new ZIP file: existing files cannot be overwritten, even if the Save dialog offers Replace.`,
    }, "Continue");
    if (confirmation !== "Continue") return;
    assertCurrentExport();

    const versionCodeInput = await vscode.window.showInputBox({
      title: "Mobile ZIP versionCode",
      prompt: "Enter a nonnegative 32-bit integer (0 to 2147483647).",
      value: "1",
      validateInput: (input) => /^\d+$/.test(input) && Number.isInteger(Number(input)) && Number(input) <= 2_147_483_647
        ? undefined : "versionCode must be an integer from 0 to 2147483647 using decimal digits only.",
    });
    if (versionCodeInput === undefined) return;
    assertCurrentExport();
    const versionCode = Number(versionCodeInput);
    const versionName = await vscode.window.showInputBox({
      title: "Mobile ZIP versionName (optional)",
      prompt: "Enter an optional versionName, or leave empty to omit it.",
      validateInput: (input) => {
        const parsedOptions = mobilePackageOptionsSchema.safeParse({ versionCode, ...(input ? { versionName: input } : {}) });
        return parsedOptions.success ? undefined : parsedOptions.error.issues.map((issue) => issue.message).join(" ");
      },
    });
    if (versionName === undefined) return;
    assertCurrentExport();
    const options = mobilePackageOptionsSchema.parse({ versionCode, ...(versionName ? { versionName } : {}) });
    const destinationUri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(join(folder.uri.fsPath, ".dimina", "exports", `${successfulBuild.appId}-${versionCode}.zip`)),
      title: "Export Mobile ZIP to a new file (existing files cannot be overwritten)",
      saveLabel: "Export new ZIP",
      filters: { "ZIP archives": ["zip"] },
    });
    if (!destinationUri) return;
    assertCurrentExport();
    if (destinationUri.scheme !== "file") throw new Error("Select a filesystem-backed destination for the Mobile ZIP.");
    const result = await client.exportMobilePackage(successfulBuild.workspaceId, successfulBuild.buildId, destinationUri.fsPath, options);
    const version = result.versionName ? `${result.versionCode} (${result.versionName})` : String(result.versionCode);
    const summary = `Mobile ZIP exported: ${result.packagePath}\nApp ID: ${result.appId}\nVersion: ${version}\nBuild ID: ${result.buildId}\nSHA-256: ${result.sha256}\nLocal test package without a production signature. The original artifact remains unchanged.`;
    output.appendLine(summary);
    output.show(true);
    void vscode.window.showInformationMessage(summary);
  }

  async function buildAndDevicePreview(): Promise<void> {
    if (buildAndPreviewCancellation || openingDevicePreview) {
      void vscode.window.showWarningMessage("\u6b63\u5728\u51c6\u5907\u771f\u673a\u9884\u89c8\uff0c\u8bf7\u7b49\u5f85\u5b8c\u6210\u6216\u5148\u70b9\u51fb\u505c\u6b62\u3002");
      return;
    }
    const cancellation = new AbortController();
    buildAndPreviewCancellation = cancellation;
    const revision = devicePreviewRevision;
    updateDevelopmentControls();
    try {
      const folder = await selectProjectFolder();
      if (!folder || cancellation.signal.aborted) return;
      buildAndPreviewFolder = folder;
      const started = await buildProject(folder, true, false, cancellation.signal);
      if (cancellation.signal.aborted || revision !== devicePreviewRevision) return;
      assertTrustedWorkspace();
      if (activeClient !== started.client || !workspaces.has(started.workspaceId)) {
        throw new Error("\u5de5\u5177\u670d\u52a1\u4f1a\u8bdd\u5df2\u53d8\u66f4\uff0c\u8bf7\u91cd\u65b0\u7f16\u8bd1\u3002");
      }
      await buildCompletion.waitForSuccess(started.workspaceId, started.buildId, cancellation.signal);
      if (cancellation.signal.aborted || revision !== devicePreviewRevision) return;
      const successfulBuild = latestSuccessfulBuilds.get(folder.uri.fsPath);
      if (!successfulBuild || successfulBuild.buildId !== started.buildId || latestBuilds.get(started.workspaceId) !== started.buildId) {
        throw new Error("\u6784\u5efa\u5df2\u53d8\u66f4\uff0c\u672a\u5206\u4eab\u65e7\u5305\u3002\u8bf7\u91cd\u65b0\u70b9\u51fb\u7f16\u8bd1\u5e76\u771f\u673a\u9884\u89c8\u3002");
      }
      await openDevicePreview(folder, successfulBuild, cancellation.signal);
    } catch (error) {
      if (!cancellation.signal.aborted) throw error;
    } finally {
      buildAndPreviewCancellation = undefined;
      buildAndPreviewFolder = undefined;
      explicitSaveContents.clear();
      updateDevelopmentControls();
    }
  }

  async function openDevicePreview(confirmedFolder?: vscode.WorkspaceFolder, expectedBuild?: SuccessfulBuild, signal?: AbortSignal): Promise<void> {
    if (openingDevicePreview || (buildAndPreviewCancellation && !expectedBuild)) {
      void vscode.window.showWarningMessage("\u6b63\u5728\u51c6\u5907\u771f\u673a\u9884\u89c8\uff0c\u8bf7\u7b49\u5f85\u5b8c\u6210\u6216\u5148\u505c\u6b62\u3002");
      return;
    }
    openingDevicePreview = true;
    devicePreviewFailure = false;
    updateDevelopmentControls();
    const revision = devicePreviewRevision;
    let preparedSession: DevicePreviewContext | undefined;
    const onAbort = () => { if (preparedSession) void releaseDevicePreview(preparedSession).catch(showDevicePreviewError); };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const folder = confirmedFolder ?? await selectProjectFolder();
      if (!folder) return;
      assertTrustedWorkspace();
      const successfulBuild = latestSuccessfulBuilds.get(folder.uri.fsPath);
      const client = activeClient;
      if (!successfulBuild || !client) {
        const action = await vscode.window.showWarningMessage("\u8bf7\u5148\u6210\u529f\u7f16\u8bd1\u3002\u201c\u9884\u89c8\u6210\u529f\u6784\u5efa\u201d\u4e0d\u4f1a\u81ea\u52a8\u7f16\u8bd1\u5f53\u524d\u4ee3\u7801\u3002", "\u67e5\u770b\u9884\u89c8\u6307\u5357");
        if (action === "\u67e5\u770b\u9884\u89c8\u6307\u5357") showProjectDetails();
        return;
      }
      const assertCurrentDevicePreview = (): void => {
        assertTrustedWorkspace();
        if (signal?.aborted || devicePreviewDisposed || revision !== devicePreviewRevision) throw new Error("\u771f\u673a\u9884\u89c8\u5df2\u53d6\u6d88\u3002\u9700\u8981\u7ee7\u7eed\u65f6\u8bf7\u91cd\u65b0\u70b9\u51fb\u9884\u89c8\u3002");
        if (!vscode.workspace.workspaceFolders?.some((currentFolder) => currentFolder.uri.toString() === folder.uri.toString())) {
          throw new Error("\u5de5\u7a0b\u5df2\u5173\u95ed\uff0c\u672a\u542f\u52a8\u771f\u673a\u9884\u89c8\u3002");
        }
        if (activeClient !== client || workspaces.get(successfulBuild.workspaceId)?.rootPath !== folder.uri.fsPath) {
          throw new Error("\u5de5\u5177\u670d\u52a1\u4f1a\u8bdd\u5df2\u53d8\u66f4\uff0c\u8bf7\u91cd\u65b0\u7f16\u8bd1\u6210\u529f\u540e\u518d\u9884\u89c8\u3002");
        }
        if (latestSuccessfulBuilds.get(folder.uri.fsPath) !== successfulBuild) {
          throw new Error("\u4e0a\u6b21\u6210\u529f\u6784\u5efa\u5df2\u53d8\u66f4\uff0c\u8bf7\u91cd\u65b0\u70b9\u51fb\u9884\u89c8\u5e76\u786e\u8ba4\u65b0\u6784\u5efa\u3002");
        }
        if (expectedBuild && (successfulBuild !== expectedBuild || latestBuilds.get(successfulBuild.workspaceId) !== expectedBuild.buildId)) {
          throw new Error("\u672c\u6b21\u6784\u5efa\u5df2\u88ab\u66ff\u4ee3\uff0c\u8bf7\u91cd\u65b0\u7f16\u8bd1\u5e76\u771f\u673a\u9884\u89c8\u3002");
        }
      };
      assertCurrentDevicePreview();
      const addresses = await client.listDevicePreviewAddresses().catch(() => {
        throw new Error("\u672a\u80fd\u83b7\u53d6\u7535\u8111\u5c40\u57df\u7f51\u7f51\u5361\uff0c\u8bf7\u68c0\u67e5\u7f51\u7edc\u8fde\u63a5\u540e\u91cd\u8bd5\u3002");
      });
      assertCurrentDevicePreview();
      if (addresses.length === 0) throw new Error("\u672a\u627e\u5230\u53ef\u7528\u7684\u5c40\u57df\u7f51 IPv4\u3002\u8bf7\u8ba9\u7535\u8111\u548c\u624b\u673a\u8fde\u63a5\u540c\u4e00\u53ef\u4fe1 Wi-Fi\uff0c\u5e76\u68c0\u67e5 VPN \u6216\u7f51\u5361\u8bbe\u7f6e\u3002");
      const selectedAddress = await vscode.window.showQuickPick(addresses.map((entry) => ({
        label: entry.address, description: entry.label, address: entry.address,
      })), { title: "\u771f\u673a\u9884\u89c8\uff1a\u9009\u62e9\u7535\u8111\u7f51\u5361", placeHolder: "\u9009\u62e9\u624b\u673a\u53ef\u8fbe\u7684 IPv4\uff0c\u4e0d\u8981\u9009\u9519 VPN / \u865a\u62df\u7f51\u5361" });
      if (!selectedAddress) return;
      assertCurrentDevicePreview();
      const confirmation = await vscode.window.showWarningMessage("\u786e\u8ba4\u901a\u8fc7\u5c40\u57df\u7f51\u5206\u4eab\u8fd9\u4e2a\u6210\u529f\u6784\u5efa\uff1f", {
        modal: true,
        detail: `App ID: ${successfulBuild.appId}\nBuild ID: ${successfulBuild.buildId}\n\u6784\u5efa\u65f6\u95f4: ${new Date(successfulBuild.builtAt).toLocaleString("zh-CN")}\n\u7535\u8111\u5730\u5740: ${selectedAddress.address}\n\n\u4ec5\u5206\u4eab\u4e0a\u8ff0\u6210\u529f\u6784\u5efa\uff0c\u4e0d\u5305\u542b\u5c1a\u672a\u7f16\u8bd1\u7684\u4fee\u6539\u3002\n\n\u8bf7\u4f7f\u7528\u72ec\u7acb Dimina Preview App\uff0c\u4e0d\u662f Expo Go\u3002\u624b\u673a\u548c\u7535\u8111\u9700\u8fde\u63a5\u540c\u4e00\u53ef\u4fe1\u5c40\u57df\u7f51\u3002HTTP \u672a\u52a0\u5bc6\uff0c\u6301\u6709\u4e8c\u7ef4\u7801\u8005\u5728 5 \u5206\u949f\u5185\u53ef\u4e0b\u8f7d\u6d4b\u8bd5\u5305\u3002\n\n\u505c\u6b62\u6216\u5173\u95ed\u4e8c\u7ef4\u7801\u9762\u677f\u53ea\u64a4\u9500\u540e\u7eed\u4e0b\u8f7d\uff0c\u4e0d\u4f1a\u5378\u8f7d\u624b\u673a\u5df2\u5b89\u88c5\u7684\u5305\u3002\u4e8c\u7ef4\u7801\u6709\u6548\u4e0d\u4ee3\u8868\u624b\u673a\u5df2\u8fde\u63a5\u6216\u4e1a\u52a1\u9996\u5c4f\u5df2\u6253\u5f00\u3002`,
      }, "\u751f\u6210\u9884\u89c8\u4e8c\u7ef4\u7801");
      if (confirmation !== "\u751f\u6210\u9884\u89c8\u4e8c\u7ef4\u7801") return;
      assertCurrentDevicePreview();
      if (devicePreview) await releaseDevicePreview(devicePreview).catch(() => {
        throw new Error("\u4e0a\u4e00\u6b21\u9884\u89c8\u672a\u80fd\u64a4\u9500\uff0c\u8bf7\u5148\u70b9\u51fb\u505c\u6b62\u771f\u673a\u9884\u89c8\u3002");
      });
      assertCurrentDevicePreview();
      const session: DevicePreviewContext = { folder, client, startSent: false, cancelled: false };
      preparedSession = session;
      devicePreview = session;
      try {
        const ticket = await queueDevicePreviewOperation(async () => {
          assertCurrentDevicePreview();
          if (devicePreview !== session || session.cancelled) throw new Error("Device preview was cancelled.");
          session.startSent = true;
          return client.startDevicePreview(successfulBuild.workspaceId, successfulBuild.buildId, selectedAddress.address);
        });
        assertCurrentDevicePreview();
        if (ticket.appId !== successfulBuild.appId) throw new Error("The device preview package does not match the confirmed App ID.");
        const qrImage = await createDevicePreviewQr(ticket);
        assertCurrentDevicePreview();
        if (devicePreview !== session || session.cancelled) throw new Error("Device preview was cancelled.");
        session.expiresAt = ticket.expiresAt;
        session.expiryTimer = setTimeout(() => {
          if (devicePreview === session) updateDevelopmentControls();
        }, Math.max(0, ticket.expiresAt - Date.now()) + 1);
        session.panel = new DevicePreviewPanel(folder.name, ticket, qrImage, {
          onStop: () => { void releaseDevicePreview(session).catch(showDevicePreviewError); },
          onDispose: () => { void releaseDevicePreview(session).catch(showDevicePreviewError); },
          onRefresh: () => { void refreshDevicePreview(session).catch(showDevicePreviewError); },
        });
      } catch {
        await releaseDevicePreview(session).catch(showDevicePreviewError);
        // Do not surface service/QR errors that might contain the bearer ticket.
        assertCurrentDevicePreview();
        throw new Error("\u672a\u80fd\u51c6\u5907\u771f\u673a\u9884\u89c8\uff0c\u672a\u5206\u4eab\u4e8c\u7ef4\u7801\u3002\u8bf7\u68c0\u67e5\u7f51\u5361\uff0c\u5fc5\u8981\u65f6\u91cd\u65b0\u7f16\u8bd1\uff1b\u9879\u76ee\u6307\u5357\u4e2d\u6709\u8054\u7f51\u6392\u67e5\u6b65\u9aa4\u3002");
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      openingDevicePreview = false;
      updateDevelopmentControls();
    }
  }

  async function refreshDevicePreview(session: DevicePreviewContext): Promise<void> {
    if (devicePreview !== session || session.cancelled) return;
    const revision = devicePreviewRevision;
    await releaseDevicePreview(session);
    if (devicePreviewDisposed || revision !== devicePreviewRevision || devicePreview || openingDevicePreview || buildAndPreviewCancellation) return;
    await vscode.commands.executeCommand("dimina.devicePreview");
  }

  async function reloadPreview(): Promise<void> {
    assertTrustedWorkspace();
    if (!preview) { await vscode.commands.executeCommand("dimina.preview"); return; }
    const successfulBuild = preview.latestSuccessfulBuild;
    if (!successfulBuild) { await preview.scheduler.buildNow(); return; }
    await showSuccessfulPreview(preview, successfulBuild.workspaceId, successfulBuild.buildId);
  }

  async function openLivePreview(): Promise<void> {
    if (openingPreview) return openingPreview;
    openingPreview = createLivePreview();
    try { await openingPreview; }
    finally { openingPreview = undefined; }
  }

  async function createLivePreview(): Promise<void> {
    const folder = await selectProjectFolder();
    if (!folder) return;
    if (preview?.folder.uri.toString() === folder.uri.toString()) { preview.panel.reveal(); await debuggerView.show(); return; }
    // Validate the selected project and tool resources before creating any watcher or runtime.
    await getClient().openProject(folder.uri.fsPath);
    await workbenchInitialization;
    await initializePreviewDockLayout(context);
    preview?.panel.dispose();
    const surface = await previewView.acquireSurface();
    debuggerView.resetInspector();
    const scheduler = new LiveBuildScheduler({
      build: async () => {
        if (!preview || preview.disposed || preview.folder.uri.toString() !== folder.uri.toString()) return;
        await buildProject(folder, false, false);
      },
      onError: showPreviewError,
    });
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "**/*"));
    const panel = new PreviewPanel(folder.name, {
      onBuild: () => { void buildProject(folder, true, false).catch(showPreviewError); },
      onReload: () => { void reloadPreview().catch(showPreviewError); },
      onShowDebugger: () => { void debuggerView.show().catch(showPreviewError); },
      onConsoleEntries: (entries, session) => debuggerView.appendConsole(entries, session),
      onInspectorSnapshot: (snapshot) => debuggerView.setInspector(snapshot),
      onSessionReady: (session) => {
        debuggerView.resetInspector();
        panel.inspect({ action: "refresh" });
        void runtimeDebugger.attach(session);
      },
      onAutomaticChange: (enabled) => {
        if (!preview || preview.panel !== panel) return;
        preview.automatic = enabled;
        scheduler.setEnabled(enabled);
        panel.update(enabled ? "building" : "idle", enabled ? "\u5df2\u542f\u7528\u81ea\u52a8\u7f16\u8bd1" : "\u81ea\u52a8\u7f16\u8bd1\u5df2\u6682\u505c\uff0c\u53ef\u624b\u52a8\u7f16\u8bd1", enabled);
      },
      onReleaseSession: releasePreviewSession,
      onDispose: () => {
        scheduler.dispose();
        watcher.dispose();
        if (preview?.panel === panel) {
          preview.disposed = true;
          preview.revision += 1;
          preview = undefined;
          activePreviewPanel = undefined;
          debuggerView.resetInspector();
          runtimeDebugger.disconnect();
        }
        for (const workspace of workspaces.values()) {
          if (workspace.rootPath === folder.uri.fsPath) void activeClient?.cancelBuild(workspace.workspaceId).catch(() => undefined);
        }
      },
    }, surface);
    preview = { folder, panel, scheduler, watcher, automatic: true, revision: 0, disposed: false, sessionUpdates: Promise.resolve() };
    activePreviewPanel = panel;
    const handleSourceChange = (resource: vscode.Uri) => {
      if (preview?.panel !== panel || !preview.automatic || !isPreviewSourceFile(folder.uri.fsPath, resource.fsPath)) return;
      const savedContents = explicitSaveContents.get(resource.fsPath);
      if (savedContents !== undefined && buildAndPreviewFolder?.uri.toString() === folder.uri.toString()) {
        // A manual save emits both editor and disk notifications. Ignore only
        // byte-identical copies of our own save; real subsequent edits still build.
        void vscode.workspace.fs.readFile(resource).then((contents) => {
          if (Buffer.from(contents).toString("utf8") !== savedContents) scheduler.schedule();
        }, () => scheduler.schedule());
        return;
      }
      scheduler.schedule();
    };
    watcher.onDidChange(handleSourceChange);
    watcher.onDidCreate(handleSourceChange);
    watcher.onDidDelete(handleSourceChange);
    // Save events cover editor atomic-write patterns; disk events also cover external edits.
    const savedDocumentListener = vscode.workspace.onDidSaveTextDocument((document) => handleSourceChange(document.uri));
    panel.panel.onDidDispose(() => savedDocumentListener.dispose());
    debuggerView.setProject(folder.name, folder.uri.toString());
    await debuggerView.show();
    await scheduler.buildNow();
  }

  function showProjectDetails(): void {
    if (detailsPanel && !detailsPanel.isDisposed) {
      detailsPanel.update(getProjectDetails());
      detailsPanel.reveal();
      return;
    }
    detailsPanel = new ProjectDetailsPanel(getProjectDetails(), (action) => {
      const commands = {
        create: "dimina.createProject", open: "dimina.openProject", trust: "workbench.trust.manage", build: "dimina.build",
        simulator: "dimina.preview", device: "dimina.buildAndDevicePreview", logs: "dimina.showOutput", problems: "workbench.actions.view.problems",
      };
      if (action === "configuration") {
        const folder = getControlsFolder();
        if (folder) void vscode.commands.executeCommand("vscode.open", vscode.Uri.file(join(folder.uri.fsPath, "studio.project.json")));
      } else void vscode.commands.executeCommand(commands[action]);
    });
  }

  function registerCommand(commandName: string, handler: () => unknown): void {
    context.subscriptions.push(vscode.commands.registerCommand(commandName, async () => {
      try {
        return await handler();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        output.appendLine(message);
        void vscode.window.showErrorMessage(message, "\u67e5\u770b\u95ee\u9898", "\u67e5\u770b\u65e5\u5fd7").then((action) => {
          if (action === "\u67e5\u770b\u95ee\u9898") void vscode.commands.executeCommand("workbench.actions.view.problems");
          if (action === "\u67e5\u770b\u65e5\u5fd7") output.show(true);
        });
        return undefined;
      }
    }));
  }

  registerCommand("dimina.showOutput", () => output.show(true));
  registerCommand("dimina.preview", openLivePreview);
  registerCommand("dimina.showSimulator", () => vscode.commands.executeCommand("dimina.previewSimulator.focus", { preserveFocus: true }));
  registerCommand("dimina.reloadPreview", reloadPreview);
  registerCommand("dimina.closePreview", () => { preview?.panel.dispose(); });
  registerCommand("dimina.showDebugger", () => debuggerView.show());
  registerCommand("dimina.exportMobilePackage", exportMobilePackage);
  registerCommand("dimina.devicePreview", () => openDevicePreview());
  registerCommand("dimina.buildAndDevicePreview", buildAndDevicePreview);
  registerCommand("dimina.projectDetails", showProjectDetails);
  registerCommand("dimina.stopDevicePreview", async () => { await stopDevicePreview().catch(showDevicePreviewError); });
  registerCommand("dimina.openProject", async () => {
    assertTrustedWorkspace();
    const selectedFolders = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: "Open Dimina project" });
    const projectUri = selectedFolders?.[0];
    if (!projectUri) return;
    if (projectUri.scheme !== "file") throw new Error("Select a filesystem-backed project.");
    await getClient().openProject(projectUri.fsPath);
    await vscode.commands.executeCommand("vscode.openFolder", projectUri, false);
  });
  registerCommand("dimina.createProject", async () => {
    assertTrustedWorkspace();
    const client = getClient();
    const catalog = await client.listProjectTemplates();
    const selectedTemplate = await vscode.window.showQuickPick(catalog.templates.map((template) => ({
      label: template.name,
      description: `${template.id}${template.id === catalog.defaultTemplateId ? " (default)" : ""} - ${template.compileType === "game" ? "Mini Game" : "Mini Program"}`,
      detail: template.description,
      templateId: template.id,
    })), { title: "Dimina: Choose an official template", matchOnDescription: true, matchOnDetail: true });
    if (!selectedTemplate) return;
    const destinationUri = await vscode.window.showSaveDialog({ saveLabel: "Create Dimina project", title: "Choose a new project directory (must not exist)" });
    if (!destinationUri) return;
    if (destinationUri.scheme !== "file") throw new Error("Select a filesystem-backed destination.");
    assertTrustedWorkspace();
    const workspace = await client.createProject(destinationUri.fsPath, selectedTemplate.templateId);
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(workspace.rootPath), false);
  });
  registerCommand("dimina.build", async () => {
    const folder = await selectProjectFolder();
    if (!folder) return;
    // A toolbar compile must not replace the current simulator's debugger with Output.
    await buildProject(folder, true, preview?.folder.uri.toString() !== folder.uri.toString());
  });
  registerCommand("dimina.cancelBuild", async () => {
    const folder = await selectProjectFolder();
    if (!folder || !activeClient) return;
    if (buildAndPreviewFolder?.uri.toString() === folder.uri.toString()) buildAndPreviewCancellation?.abort();
    for (const workspace of workspaces.values()) {
      if (workspace.rootPath === folder.uri.fsPath) await activeClient.cancelBuild(workspace.workspaceId);
    }
  });
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders((event) => {
    for (const removedFolder of event.removed) {
      latestSuccessfulBuilds.delete(removedFolder.uri.fsPath);
      buildStates.delete(removedFolder.uri.fsPath);
      if (buildAndPreviewFolder?.uri.toString() === removedFolder.uri.toString()) buildAndPreviewCancellation?.abort();
      if (devicePreview?.folder.uri.toString() === removedFolder.uri.toString()) {
        void releaseDevicePreview(devicePreview).catch(showDevicePreviewError);
      }
      if (preview?.folder.uri.toString() === removedFolder.uri.toString()) preview.panel.dispose();
      for (const [workspaceId, workspace] of workspaces) {
        if (workspace.rootPath !== removedFolder.uri.fsPath) continue;
        workspaces.delete(workspaceId);
        buildCompletion.removeWorkspace(workspaceId);
        latestBuilds.delete(workspaceId);
        for (const documentUri of diagnosticFiles.get(workspaceId) ?? []) diagnostics.delete(documentUri);
        diagnosticFiles.delete(workspaceId);
        void activeClient?.cancelBuild(workspaceId).catch((error: unknown) => output.appendLine(String(error)));
      }
    }
    updateDevelopmentControls();
  }));
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor((editor) => {
    if (editor?.document.uri.scheme === "file") {
      const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
      if (folder) selectedProjectFolder = folder;
    }
    updateDevelopmentControls();
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration("dimina.nodeExecutable") && !event.affectsConfiguration("dimina.toolchainDirectory")) return;
    void vscode.window.showInformationMessage("Reload the editor window to apply Dimina toolchain changes.");
  }));
  updateDevelopmentControls();
}

export async function deactivate(): Promise<void> {
  activePreviewPanel?.dispose();
  activePreviewPanel = undefined;
  const devicePreviewDisposal = disposeDevicePreview?.();
  disposeDevicePreview = undefined;
  const client = activeClient;
  activeClient = undefined;
  await Promise.all([devicePreviewDisposal, client?.dispose()]);
}

function assertTrustedWorkspace(): void {
  if (!vscode.workspace.isTrusted) throw new Error("\u8bf7\u5148\u786e\u8ba4\u5de5\u7a0b\u6765\u6e90\u5e76\u4fe1\u4efb\u5de5\u4f5c\u533a\uff0c\u518d\u6267\u884c\u7f16\u8bd1\u6216\u5206\u4eab\u3002");
}

function isProjectFile(rootPath: string, filePath: string): boolean {
  const projectPath = relative(rootPath, filePath);
  return projectPath !== "" && projectPath !== ".." && !projectPath.startsWith(`..${sep}`) && !isAbsolute(projectPath);
}

function isPreviewSourceFile(rootPath: string, filePath: string): boolean {
  if (!isProjectFile(rootPath, filePath)) return false;
  const ignoredNames = new Set([".git", "node_modules", ".dimina", "dist", "out", ".DS_Store"]);
  return !relative(rootPath, filePath).split(sep).some((segment) => ignoredNames.has(segment));
}
