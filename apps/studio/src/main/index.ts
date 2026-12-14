import { app, BrowserWindow, dialog, ipcMain, net, protocol, session, WebContentsView, type IpcMainInvokeEvent } from "electron";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BUILD_EVENT_CHANNEL, PROTOCOL_VERSION, STUDIO_IPC_CHANNEL, studioRequestSchema, type Artifact, type BuildEvent, type StudioResponse, type Workspace } from "@dimina-studio/contracts";
import { WorkspaceService } from "@dimina-studio/tool-core/workspace";
import { listProjectTemplates, resolveProjectTemplateDirectory } from "../../../../packages/tool-core/src/project-templates.js";
import { BuildProcess } from "./build-process";
import { isPathInside, isTrustedWorkbenchUrl, PREVIEW_CSP, resolveResourcePath, WORKBENCH_CSP } from "./resource-policy";

protocol.registerSchemesAsPrivileged([
  { scheme: "studio", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: "preview", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const workspaceService = new WorkspaceService();
const studioDirectory = resolve(__dirname, "..");
const repositoryDirectory = resolve(studioDirectory, "../..");
const toolchainDirectory = app.isPackaged
  ? join(process.resourcesPath, "toolchain")
  : join(studioDirectory, "resources/toolchain");
const templateDirectory = join(studioDirectory, "resources/templates/miniprogram");
let window: BrowserWindow | undefined;
let currentWorkspace: Workspace | undefined;
let currentBuildId: string | undefined;
let previewView: WebContentsView | undefined;
let previewBounds = { x: 0, y: 0, width: 0, height: 0 };
let buildProcess: BuildProcess | undefined;
let quitting = false;
let switchingWorkspace = false;

function emitBuildEvent(event: BuildEvent): void {
  if (window && !window.isDestroyed()) window.webContents.send(BUILD_EVENT_CHANNEL, event);
}

function destroyPreview(): void {
  if (!previewView) return;
  const oldView = previewView;
  const oldSession = oldView.webContents.session;
  previewView = undefined;
  if (window && !window.isDestroyed()) window.contentView.removeChildView(oldView);
  oldView.webContents.close();
  oldSession.protocol.unhandle("preview");
  void oldSession.clearStorageData().catch(console.error);
}

async function serveFile(rootDirectory: string, urlPath: string, csp: string): Promise<Response> {
  try {
    const filePath = await resolveResourcePath(rootDirectory, urlPath);
    const response = await net.fetch(pathToFileURL(filePath).href);
    const headers = new Headers(response.headers);
    headers.set("Content-Security-Policy", csp);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  } catch {
    return new Response("Resource not authorized or not found", { status: 404 });
  }
}

async function showArtifact(artifact: Artifact, workspace: Workspace): Promise<void> {
  const artifactRoot = resolve(app.getPath("userData"), "builds/artifacts");
  if (!isPathInside(artifactRoot, resolve(artifact.outputPath))) throw new Error("Unexpected artifact location");
  const appConfig = JSON.parse(await readFile(join(artifact.outputPath, "main/app-config.json"), "utf8"));
  if (workspace.workspaceId !== currentWorkspace?.workspaceId || artifact.buildId !== currentBuildId) return;
  destroyPreview();
  const previewSession = session.fromPartition(`preview-${workspace.workspaceId}-${randomUUID()}`);
  previewSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  previewSession.setPermissionCheckHandler(() => false);
  previewSession.on("will-download", (event) => event.preventDefault());
  previewSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !/^(preview:|blob:|data:|about:)/.test(details.url) });
  });
  const entryPage = appConfig.app?.entryPagePath ?? appConfig.app?.pages?.[0] ?? appConfig.pages?.[0] ?? "pages/index/index";
  const previewRoot = join(__dirname, "preview");
  previewSession.protocol.handle("preview", async (request) => {
    const resource = new URL(request.url);
    if (resource.host !== "app" || request.method !== "GET") return new Response("Denied", { status: 403 });
    if (resource.pathname === "/preview.json") {
      return Response.json({
        appId: artifact.appId, name: workspace.project.name,
        buildId: artifact.buildId, artifactDigest: artifact.artifactDigest, entryPage,
      });
    }
    const appPrefix = `/${encodeURIComponent(artifact.appId)}/`;
    if (resource.pathname.startsWith(appPrefix)) {
      return serveFile(artifact.outputPath, resource.pathname.slice(appPrefix.length), PREVIEW_CSP);
    }
    if (resource.pathname.startsWith("/assets/") && /(?:service|pageFrame)\.(?:js|css)$/.test(resource.pathname)) {
      return serveFile(join(previewRoot, "runtime"), resource.pathname, PREVIEW_CSP);
    }
    return serveFile(previewRoot, resource.pathname === "/" ? "/index.html" : resource.pathname, PREVIEW_CSP);
  });
  const view = new WebContentsView({
    webPreferences: { session: previewSession, nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  previewView = view;
  view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  view.webContents.on("will-navigate", (event, url) => { if (!url.startsWith("preview://app/")) event.preventDefault(); });
  view.webContents.on("will-attach-webview", (event) => event.preventDefault());
  view.webContents.on("console-message", (event) => {
    if (currentWorkspace?.workspaceId === workspace.workspaceId) {
      emitBuildEvent({ protocolVersion: 1, workspaceId: workspace.workspaceId, buildId: artifact.buildId, status: "succeeded", diagnostics: [], message: `[preview] ${event.message.slice(0, 4000)}` });
    }
  });
  view.webContents.on("render-process-gone", (_event, details) => {
    if (previewView !== view) return;
    emitBuildEvent({ protocolVersion: 1, workspaceId: workspace.workspaceId, buildId: artifact.buildId, status: "failed", diagnostics: [{ severity: "error", source: "build", message: `Preview process stopped: ${details.reason}` }] });
    destroyPreview();
  });
  window?.contentView.addChildView(view);
  view.setBounds(previewBounds);
  await view.webContents.loadURL("preview://app/index.html");
}

function getBuildProcess(): BuildProcess {
  if (buildProcess) return buildProcess;
  const localRequire = createRequire(join(repositoryDirectory, "package.json"));
  const compilerEntry = app.isPackaged
    ? join(toolchainDirectory, "compiler/node_modules/@dimina/compiler/dist/bin/index.js")
    : join(dirname(localRequire.resolve("@dimina/compiler")), "bin/index.js");
  const nodeExecutable = join(toolchainDirectory, process.platform === "win32" ? "node.exe" : "node");
  if (!existsSync(nodeExecutable)) throw new Error("Node toolchain missing: run pnpm prepare:toolchain first");
  buildProcess = new BuildProcess({
    workerEntry: join(toolchainDirectory, "compiler/utility.cjs"), nodeExecutable, compilerEntry,
    dataDirectory: join(app.getPath("userData"), "builds"),
    onEvent: (event) => {
      if (event.workspaceId !== currentWorkspace?.workspaceId) return;
      // The worker can emit queued/running before the start acknowledgement arrives.
      if (event.status === "queued") currentBuildId = event.buildId;
      if (event.buildId !== currentBuildId) return;
      emitBuildEvent(event);
      if (event.status === "succeeded" && event.artifact && currentWorkspace) {
        void showArtifact(event.artifact, currentWorkspace).catch((error: unknown) => {
          emitBuildEvent({ ...event, status: "failed", diagnostics: [{ severity: "error", source: "build", message: error instanceof Error ? error.message : String(error) }] });
        });
      }
    },
    onFailure: (message) => {
      if (currentWorkspace && currentBuildId) emitBuildEvent({
        protocolVersion: 1, workspaceId: currentWorkspace.workspaceId, buildId: currentBuildId,
        status: "failed", diagnostics: [{ severity: "error", source: "build", message }],
      });
    },
  });
  return buildProcess;
}

function requireCurrentWorkspace(workspaceId: string): Workspace {
  if (!currentWorkspace || workspaceId !== currentWorkspace.workspaceId) throw new Error("Workspace is not authorized for this window");
  return currentWorkspace;
}

async function selectWorkspace(create: boolean): Promise<Workspace | null> {
  if (!window || switchingWorkspace) return null;
  switchingWorkspace = true;
  try {
    let destination: string | undefined;
    let selectedTemplateDirectory = templateDirectory;
    if (create) {
      const catalog = await listProjectTemplates(templateDirectory);
      const selection = await dialog.showMessageBox(window, {
        title: "选择官方 Dimina 模板", message: "选择小程序或小游戏示例",
        buttons: [...catalog.templates.map((template) => `${template.name} (${template.compileType})`), "取消"],
        defaultId: catalog.templates.findIndex((template) => template.id === catalog.defaultTemplateId), cancelId: catalog.templates.length,
      });
      const selectedTemplate = catalog.templates[selection.response];
      if (!selectedTemplate) return null;
      selectedTemplateDirectory = await resolveProjectTemplateDirectory(templateDirectory, selectedTemplate.id);
      const result = await dialog.showSaveDialog(window, { title: "创建模板工程（请选择尚不存在的目录）", defaultPath: join(app.getPath("documents"), `dimina-${selectedTemplate.id}`) });
      if (!result.canceled) destination = result.filePath;
    } else {
      const result = await dialog.showOpenDialog(window, { title: "打开 Dimina 工程", properties: ["openDirectory"] });
      if (!result.canceled) destination = result.filePaths[0];
    }
    if (!destination) return null;
    const workspace = create ? await workspaceService.create(selectedTemplateDirectory, destination) : await workspaceService.open(destination);
    if (currentWorkspace) buildProcess?.cancel(currentWorkspace.workspaceId);
    destroyPreview();
    currentBuildId = undefined;
    currentWorkspace = workspace;
    window.setTitle(`${workspace.project.name} - Dimina Studio PoC`);
    return workspace;
  } finally { switchingWorkspace = false; }
}

async function handleRequest(event: IpcMainInvokeEvent, payload: unknown): Promise<StudioResponse> {
  let requestId = "invalid-request";
  try {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !isTrustedWorkbenchUrl(event.senderFrame.url)) {
      throw new Error("IPC sender is not the trusted workbench main frame");
    }
    const request = studioRequestSchema.parse(payload);
    requestId = request.requestId;
    let value: unknown;
    switch (request.operation) {
      case "workspace.open": value = await selectWorkspace(false); break;
      case "workspace.create": value = await selectWorkspace(true); break;
      case "preview.bounds":
        previewBounds = request.bounds;
        previewView?.setBounds(previewBounds);
        value = undefined;
        break;
      default:
        requireCurrentWorkspace(request.workspaceId);
        switch (request.operation) {
          case "workspace.files": value = await workspaceService.listFiles(request.workspaceId); break;
          case "file.read": value = await workspaceService.readFile(request.workspaceId, request.path); break;
          case "file.write": value = await workspaceService.writeFile(request.workspaceId, request.path, request.content, request.expectedDigest); break;
          case "build.start": value = await getBuildProcess().start(requireCurrentWorkspace(request.workspaceId)); break;
          case "build.cancel": buildProcess?.cancel(request.workspaceId); value = undefined; break;
        }
    }
    return { protocolVersion: PROTOCOL_VERSION, requestId, success: true, value };
  } catch (error) {
    return { protocolVersion: PROTOCOL_VERSION, requestId, success: false, error: { code: "REQUEST_REJECTED", message: error instanceof Error ? error.message : String(error) } };
  }
}

async function createWindow(): Promise<void> {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  window = new BrowserWindow({
    width: 1440, height: 940, minWidth: 1100, minHeight: 700,
    backgroundColor: "#171b18", title: "Dimina Studio PoC",
    webPreferences: { preload: join(__dirname, "preload.cjs"), nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.on("will-prevent-unload", (event) => {
    const choice = dialog.showMessageBoxSync(window!, { type: "warning", buttons: ["继续编辑", "放弃修改并关闭"], defaultId: 0, cancelId: 0, message: "存在未保存修改，是否关闭？" });
    if (choice === 1) event.preventDefault();
  });
  window.on("closed", () => {
    destroyPreview();
    if (currentWorkspace) buildProcess?.cancel(currentWorkspace.workspaceId);
    currentWorkspace = undefined;
    currentBuildId = undefined;
    window = undefined;
  });
  await window.loadURL("studio://workbench/index.html");
}

app.whenReady().then(async () => {
  protocol.handle("studio", (request) => {
    const resource = new URL(request.url);
    if (resource.host !== "workbench" || request.method !== "GET") return new Response("Denied", { status: 403 });
    return serveFile(join(__dirname, "renderer"), resource.pathname, WORKBENCH_CSP);
  });
  ipcMain.handle(STUDIO_IPC_CHANNEL, handleRequest);
  await createWindow();
}).catch((error: unknown) => { console.error(error); app.exit(1); });

app.on("activate", () => { if (!window) void createWindow(); });
app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void (buildProcess?.dispose() ?? Promise.resolve()).finally(() => app.quit());
});
