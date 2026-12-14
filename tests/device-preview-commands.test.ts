import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { transform } from "esbuild";
import type * as vscode from "vscode";
import * as contracts from "@dimina-studio/contracts";
import type { DevicePreviewTicket } from "@dimina-studio/contracts/device-preview";
import type { activate, deactivate } from "../apps/vscode-extension/src/extension.js";
import type { DevicePreviewPanelHandlers } from "../apps/vscode-extension/src/device-preview-panel.js";
import type { ToolServiceClientOptions } from "../apps/vscode-extension/src/tool-service-client.js";
import { BuildCompletionTracker } from "../apps/vscode-extension/src/build-completion-tracker.js";
import { LiveBuildScheduler } from "../apps/vscode-extension/src/live-build-scheduler.js";
import type { PreviewPanelHandlers } from "../apps/vscode-extension/src/preview-panel.js";

const extensionUrl = new URL("../apps/vscode-extension/src/extension.ts", import.meta.url);
const requireDependency = createRequire(extensionUrl);
const { code: compiledExtension } = await transform(await readFile(extensionUrl, "utf8"), {
  loader: "ts", format: "cjs", target: "node22", sourcefile: fileURLToPath(extensionUrl),
});

function createDeferred<Value>() {
  let resolveValue!: (value: Value) => void;
  const promise = new Promise<Value>((resolvePromise) => { resolveValue = resolvePromise; });
  return { promise, resolve: resolveValue };
}

function createCommandFixture(context: TestContext) {
  const commands = new Map<string, () => Promise<unknown>>();
  const logs: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const confirmations: { message: string; detail: string }[] = [];
  const selectedInterfaces: unknown[][] = [];
  const calls: string[] = [];
  const starts: { workspaceId: string; buildId: string; address: string }[] = [];
  const contexts = new Map<string, unknown>();
  const statusItems: { text?: string; command?: string }[] = [];
  const documents: { isDirty: boolean; uri: typeof folder.uri; save: () => Promise<boolean>; getText?: () => string }[] = [];
  const fileContents = new Map<string, string>();
  let watchSource: (resource: typeof folder.uri) => void = () => undefined;
  let saveSource: (document: { uri: typeof folder.uri }) => void = () => undefined;
  const workspaceId = randomUUID();
  const appId = "device-preview-commands";
  const folder = { name: "Device preview fixture", uri: { scheme: "file", fsPath: "/fixture/project", toString: () => "file:///fixture/project" } };
  let folders = [folder];
  let trusted = true;
  let clientOptions: ToolServiceClientOptions | undefined;
  let buildCount = 0;
  let clientCount = 0;
  let stopCount = 0;
  let clientDisposalCount = 0;
  let lastSuccessfulBuildId: string | undefined;
  let workspaceListener: ((event: { removed: typeof folders }) => void) | undefined;
  const addresses = [{ address: "192.168.1.23", label: "en0 (Wi-Fi)" }, { address: "10.0.0.4", label: "en1" }];
  const hooks: {
    listAddresses?: () => Promise<typeof addresses>;
    selectFolder?: () => Promise<typeof folder | undefined>;
    selectAddress?: () => Promise<(typeof addresses[number] & { description?: string }) | undefined>;
    confirm?: () => Promise<string | undefined>;
    start?: (buildId: string, address: string) => Promise<DevicePreviewTicket>;
    stop?: () => Promise<void>;
    generateQr?: () => Promise<string>;
    build?: () => Promise<{ buildId: string }>;
  } = {};
  function createTicket(buildId = lastSuccessfulBuildId!, address = addresses[0]!.address): DevicePreviewTicket {
    return {
      protocolVersion: 1, host: address, port: 43123, ticket: "a".repeat(64), appId, buildId,
      versionCode: 1, sha256: "b".repeat(64), bytes: 2048, expiresAt: Date.now() + 300_000,
    };
  }
  function beginBuild(): string {
    assert.ok(clientOptions);
    const buildId = randomUUID();
    clientOptions.onBuildEvent({ protocolVersion: 1, workspaceId, buildId, diagnostics: [], status: "queued" });
    return buildId;
  }
  function finishBuild(buildId: string, status: "succeeded" | "failed" | "cancelled" = "succeeded"): void {
    assert.ok(clientOptions);
    const baseEvent = { protocolVersion: 1 as const, workspaceId, buildId, diagnostics: [] };
    if (status === "succeeded") {
      lastSuccessfulBuildId = buildId;
      clientOptions.onBuildEvent({ ...baseEvent, status, artifact: {
        buildId, appId, artifactDigest: "b".repeat(64), sourceDigest: "c".repeat(64), toolchainId: "fixture", outputPath: "/fixture/build",
      } });
    } else clientOptions.onBuildEvent({ ...baseEvent, status });
  }
  function emitBuild(status: "succeeded" | "failed" = "succeeded"): string {
    const buildId = beginBuild();
    finishBuild(buildId, status);
    return buildId;
  }
  class MockClient {
    constructor(options: ToolServiceClientOptions) { clientOptions = options; clientCount += 1; }
    async openProject() { return { workspaceId, rootPath: folder.uri.fsPath, project: { name: folder.name } }; }
    async startBuild() { buildCount += 1; return hooks.build ? hooks.build() : { buildId: emitBuild() }; }
    async cancelBuild() { return undefined; }
    async openPreview() { return { sessionId: randomUUID() }; }
    async closePreview() { return undefined; }
    async listDevicePreviewAddresses() { return hooks.listAddresses ? hooks.listAddresses() : addresses; }
    async startDevicePreview(requestWorkspaceId: string, buildId: string, address: string) {
      starts.push({ workspaceId: requestWorkspaceId, buildId, address }); calls.push("start");
      return hooks.start ? hooks.start(buildId, address) : createTicket(buildId, address);
    }
    async stopDevicePreview() { stopCount += 1; calls.push("stop"); await hooks.stop?.(); }
    async dispose() { clientDisposalCount += 1; calls.push("client.dispose"); }
  }
  const panels: MockPanel[] = [];
  class MockPanel {
    disposed = false;
    constructor(readonly projectName: string, readonly ticket: DevicePreviewTicket, _image: string, readonly handlers: DevicePreviewPanelHandlers) {
      calls.push("panel.create"); panels.push(this);
    }
    dispose(): void { if (!this.disposed) { this.disposed = true; calls.push("panel.close"); this.handlers.onDispose(); } }
  }
  class MockDebugger {
    appendBuild(): void {}
    reportError(): void {}
    dispose(): void {}
    resetInspector(): void {}
    setProject(): void {}
    beginSession(): void {}
    async show() {}
  }
  const disposable = () => ({ dispose: () => undefined });
  const extensionModule = { exports: {} as { activate: typeof activate; deactivate: typeof deactivate } };
  const mockVscode = {
    workspace: {
      get isTrusted() { return trusted; }, get workspaceFolders() { return folders; }, textDocuments: documents,
      getConfiguration: () => ({ get: () => undefined }),
      onDidChangeWorkspaceFolders: (listener: typeof workspaceListener) => { workspaceListener = listener; return disposable(); },
      onDidChangeConfiguration: disposable,
      createFileSystemWatcher: () => ({ onDidChange: (listener: typeof watchSource) => { watchSource = listener; }, onDidCreate: disposable, onDidDelete: disposable, dispose: () => undefined }),
      onDidSaveTextDocument: (listener: typeof saveSource) => { saveSource = listener; return disposable(); },
      fs: { readFile: async (resource: typeof folder.uri) => Buffer.from(fileContents.get(resource.fsPath) ?? "") },
    },
    window: {
      createOutputChannel: () => ({ append: (message: string) => logs.push(message), appendLine: (message: string) => logs.push(message), show: () => undefined, dispose: () => undefined }),
      registerWebviewViewProvider: disposable,
      onDidChangeActiveTextEditor: disposable,
      createStatusBarItem: () => {
        const item = { text: "", command: "", show: () => undefined, dispose: () => undefined };
        statusItems.push(item);
        return item;
      },
      showWorkspaceFolderPick: async () => hooks.selectFolder ? hooks.selectFolder() : folder,
      showQuickPick: async (items: unknown[]) => { selectedInterfaces.push(structuredClone(items)); return hooks.selectAddress ? hooks.selectAddress() : items[0]; },
      showWarningMessage: async (message: string, options?: { modal?: boolean; detail: string }) => {
        if (options?.modal) { confirmations.push({ message, detail: options.detail }); return hooks.confirm ? hooks.confirm() : "生成预览二维码"; }
        warnings.push(message); return undefined;
      },
      showErrorMessage: async (message: string) => { errors.push(message); return undefined; },
    },
    languages: { createDiagnosticCollection: () => ({ clear: () => undefined, delete: () => undefined, dispose: () => undefined }) },
    commands: {
      registerCommand: (name: string, handler: () => Promise<unknown>) => { commands.set(name, handler); return disposable(); },
      executeCommand: async (name: string, ...argumentsList: unknown[]) => {
        if (name === "setContext") contexts.set(String(argumentsList[0]), argumentsList[1]);
        else await commands.get(name)?.();
      },
    },
    StatusBarAlignment: { Left: 1 }, RelativePattern: class {},
    env: { uiKind: 1 }, UIKind: { Desktop: 1 }, ExtensionMode: { Development: 2 },
  };
  runInNewContext(compiledExtension, {
    module: extensionModule, exports: extensionModule.exports, setTimeout, clearTimeout, AbortController, Buffer,
    require: (specifier: string) => {
      if (specifier === "vscode") return mockVscode;
      if (specifier === "node:fs/promises") return { mkdir: async () => undefined };
      if (specifier === "@dimina-studio/contracts") return contracts;
      if (specifier === "./tool-service-client.js") return { ToolServiceClient: MockClient };
      if (specifier === "./build-completion-tracker.js") return { BuildCompletionTracker };
      if (specifier === "./project-details-panel.js") return { ProjectDetailsPanel: class { update(): void {} reveal(): void {} dispose(): void {} } };
      if (specifier === "./device-preview-panel.js") return { DevicePreviewPanel: MockPanel, createDevicePreviewQr: async () => hooks.generateQr ? hooks.generateQr() : "data:image/png;base64,fixture" };
      if (specifier === "./resources.js") return {
        resolveDiminaStorageDirectory: () => "/fixture/storage",
        resolveDiminaResources: () => ({ nodeExecutable: process.execPath, compilerEntry: "/fixture/compiler.cjs", serviceEntry: "/fixture/service.cjs", templateDirectory: "/fixture/template" }),
      };
      if (specifier === "./debugger-view.js") return { DebuggerView: MockDebugger };
      if (specifier === "./preview-view.js") return { PreviewViewProvider: class { static viewId = "dimina.previewSimulator"; dispose(): void {} async acquireSurface() { return {}; } } };
      if (specifier === "./runtime-debug-controller.js") return { RuntimeDebugController: class { dispose(): void {} disconnect(): void {} } };
      if (specifier === "./workbench-layout.js") return { initializeDevelopmentWorkbench: async () => undefined, initializePreviewDockLayout: async () => undefined };
      if (specifier === "./live-build-scheduler.js") return { LiveBuildScheduler };
      if (specifier === "./preview-panel.js") return { PreviewPanel: class {
        panel = { onDidDispose: disposable };
        constructor(_name: string, private readonly handlers: PreviewPanelHandlers) {}
        update(): void {} reveal(): void {} showSession(): void {}
        async invalidatePending() {}
        dispose(): void { this.handlers.onDispose(); }
      } };
      return requireDependency(specifier);
    },
  }, { filename: fileURLToPath(extensionUrl) });
  extensionModule.exports.activate({ subscriptions: [], extensionPath: "/fixture/extension", extensionMode: 2 } as unknown as vscode.ExtensionContext);
  context.after(() => extensionModule.exports.deactivate());
  return {
    commands, hooks, logs, warnings, errors, confirmations, selectedInterfaces, calls, starts, panels, appId, workspaceId, folder,
    createTicket, emitBuild, beginBuild, finishBuild, contexts, statusItems, documents,
    saveNotification: (resource: typeof folder.uri, contents: string) => { fileContents.set(resource.fsPath, contents); saveSource({ uri: resource }); watchSource(resource); },
    diskEdit: (resource: typeof folder.uri, contents: string) => { fileContents.set(resource.fsPath, contents); watchSource(resource); },
    run: (command = "dimina.devicePreview") => { const handler = commands.get(command); assert.ok(handler); return handler(); },
    loseTrust: () => { trusted = false; },
    requireFolderPick: () => { folders = [folder, { ...folder, name: "Other project" }]; },
    removeProject: () => { folders = []; workspaceListener?.({ removed: [folder] }); },
    failService: () => { assert.ok(clientOptions); clientOptions.onFailure("fixture service disconnected"); },
    deactivate: extensionModule.exports.deactivate,
    get buildCount() { return buildCount; }, get clientCount() { return clientCount; },
    get stopCount() { return stopCount; }, get clientDisposalCount() { return clientDisposalCount; },
    get lastSuccessfulBuildId() { return lastSuccessfulBuildId; },
  };
}

test("device commands register all 15 contributions and last-success preview still requires an explicit successful build", async (context) => {
  const fixture = createCommandFixture(context);
  const manifest = JSON.parse(await readFile(new URL("../apps/vscode-extension/package.json", import.meta.url), "utf8"));
  assert.equal(fixture.commands.size, 15);
  assert.deepEqual([...fixture.commands.keys()].sort(), manifest.contributes.commands.map((command: { command: string }) => command.command).sort());
  assert.match(manifest.contributes.commands.find((command: { command: string }) => command.command === "dimina.devicePreview").title, /预览成功构建/);
  await fixture.run();
  assert.match(fixture.warnings[0]!, /先成功编译/);
  assert.equal(fixture.clientCount, 0);
  assert.equal(fixture.buildCount, 0);
  assert.equal(fixture.confirmations.length, 0);
});

test("device preview shares only the confirmed latest successful build and service-listed interface", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  const successfulBuildId = fixture.lastSuccessfulBuildId;
  fixture.emitBuild("failed");
  fixture.hooks.selectAddress = async () => ({ address: "10.0.0.4", label: "en1" });
  await fixture.run();
  assert.deepEqual(fixture.starts, [{ workspaceId: fixture.workspaceId, buildId: successfulBuildId, address: "10.0.0.4" }]);
  assert.equal(fixture.buildCount, 1, "Device preview must never trigger an implicit build.");
  assert.deepEqual(fixture.selectedInterfaces[0], [
    { label: "192.168.1.23", description: "en0 (Wi-Fi)", address: "192.168.1.23" },
    { label: "10.0.0.4", description: "en1", address: "10.0.0.4" },
  ]);
  const confirmation = fixture.confirmations[0]!;
  assert.ok(confirmation.detail.includes(successfulBuildId!) && confirmation.detail.includes(fixture.appId));
  for (const text of ["同一可信局域网", "HTTP 未加密", "5 分钟", "不会卸载", "不是 Expo Go", "不代表手机已连接或业务首屏已打开"]) {
    assert.ok(confirmation.detail.includes(text), text);
  }
  assert.equal(fixture.panels.length, 1);
  assert.doesNotMatch(fixture.logs.join("\n"), /dimina-preview:\/\/|a{64}/);
});

test("workspace trust is rechecked after folder selection without changing the real workspace", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  fixture.requireFolderPick();
  fixture.hooks.selectFolder = async () => { fixture.loseTrust(); return fixture.folder; };
  await fixture.run();
  assert.equal(fixture.starts.length, 0);
  assert.equal(fixture.buildCount, 1);
  assert.match(fixture.errors[0]!, /信任工作区/);
});

test("cancelling the interface picker or security confirmation leaves an existing preview unchanged", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  await fixture.run();
  fixture.hooks.selectAddress = async () => undefined;
  await fixture.run();
  fixture.hooks.selectAddress = undefined;
  fixture.hooks.confirm = async () => undefined;
  await fixture.run();
  assert.equal(fixture.starts.length, 1);
  assert.equal(fixture.stopCount, 0);
  assert.equal(fixture.panels[0]!.disposed, false);
});

test("device preview reports missing LAN interfaces without building or starting a listener", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  fixture.hooks.listAddresses = async () => [];
  await fixture.run();
  assert.match(fixture.errors[0]!, /未找到可用的局域网 IPv4/);
  assert.equal(fixture.selectedInterfaces.length, 0);
  assert.equal(fixture.starts.length, 0);
  assert.equal(fixture.buildCount, 1);
});

for (const dialogue of ["address", "confirmation"] as const) {
  for (const invalidation of ["trust", "project", "build", "service"] as const) {
    test(`device preview rechecks ${invalidation} after ${dialogue} dialogue`, async (context) => {
      const fixture = createCommandFixture(context);
      await fixture.run("dimina.build");
      const invalidate = () => {
        if (invalidation === "trust") fixture.loseTrust();
        if (invalidation === "project") fixture.removeProject();
        if (invalidation === "build") fixture.emitBuild();
        if (invalidation === "service") fixture.failService();
      };
      if (dialogue === "address") fixture.hooks.selectAddress = async () => { invalidate(); return { address: "192.168.1.23", label: "en0" }; };
      else fixture.hooks.confirm = async () => { invalidate(); return "生成预览二维码"; };
      await fixture.run();
      assert.equal(fixture.starts.length, 0);
      assert.equal(fixture.panels.length, 0);
      assert.equal(fixture.errors.length, 1);
    });
  }
}

test("a replacement waits for old stop and stale old panel disposal cannot revoke the new start", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  await fixture.run();
  const oldPanel = fixture.panels[0]!;
  const stopGate = createDeferred<void>();
  const startGate = createDeferred<DevicePreviewTicket>();
  fixture.hooks.stop = () => stopGate.promise;
  fixture.hooks.start = () => startGate.promise;
  const replacement = fixture.run();
  await nextTurn();
  assert.equal(oldPanel.disposed, true);
  assert.equal(fixture.stopCount, 1);
  assert.equal(fixture.starts.length, 1, "Do not start while the previous listener is still being revoked.");
  oldPanel.handlers.onDispose();
  stopGate.resolve();
  await nextTurn();
  assert.equal(fixture.starts.length, 2);
  oldPanel.handlers.onDispose();
  await nextTurn();
  assert.equal(fixture.stopCount, 1, "A late old close must reuse the old stop, not stop the replacement.");
  startGate.resolve(fixture.createTicket());
  await replacement;
  assert.equal(fixture.panels.length, 2);
  assert.equal(fixture.panels[1]!.disposed, false);
  assert.equal(fixture.stopCount, 1);
});

test("concurrent launches are rejected and stop is sent before a pending start settles", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  const startGate = createDeferred<DevicePreviewTicket>();
  fixture.hooks.start = () => startGate.promise;
  const opening = fixture.run();
  await nextTurn();
  await fixture.run();
  assert.match(fixture.warnings.at(-1)!, /正在准备真机预览/);
  assert.equal(fixture.starts.length, 1);
  const stopping = fixture.run("dimina.stopDevicePreview");
  try {
    await nextTurn();
    assert.equal(fixture.stopCount, 1, "Stop must reach the service while export/start is still pending.");
    await stopping;
    await fixture.run();
    assert.equal(fixture.starts.length, 1, "A new start must not bypass the previous unsettled start.");
  } finally {
    startGate.resolve(fixture.createTicket());
    await Promise.all([opening, stopping]);
  }
  assert.equal(fixture.stopCount, 1);
  assert.equal(fixture.panels.length, 0);
  fixture.hooks.start = undefined;
  await fixture.run();
  assert.equal(fixture.panels.length, 1);
});

test("removing the project sends stop while its start is pending and suppresses any late panel", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  const startGate = createDeferred<DevicePreviewTicket>();
  fixture.hooks.start = () => startGate.promise;
  const opening = fixture.run();
  await nextTurn();
  assert.equal(fixture.starts.length, 1);
  fixture.removeProject();
  try {
    await nextTurn();
    assert.equal(fixture.stopCount, 1, "Workspace removal must revoke a pending export without awaiting its result.");
    assert.equal(fixture.panels.length, 0);
  } finally {
    startGate.resolve(fixture.createTicket());
    await opening;
  }
  assert.equal(fixture.stopCount, 1, "The late start result must reuse the same session's completed stop.");
  assert.equal(fixture.panels.length, 0);
});

test("stopping before confirmation prevents an unsent start without sending an unrelated stop", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  const confirmationGate = createDeferred<string>();
  fixture.hooks.confirm = () => confirmationGate.promise;
  const opening = fixture.run();
  await nextTurn();
  assert.equal(fixture.confirmations.length, 1);
  await fixture.run("dimina.stopDevicePreview");
  confirmationGate.resolve("生成预览二维码");
  await opening;
  assert.equal(fixture.starts.length, 0);
  assert.equal(fixture.stopCount, 0);
  assert.equal(fixture.panels.length, 0);
});

test("stopping during QR generation cannot create a late panel or stop a later preview", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  const qrGate = createDeferred<string>();
  fixture.hooks.generateQr = () => qrGate.promise;
  const opening = fixture.run();
  await nextTurn();
  await fixture.run("dimina.stopDevicePreview");
  qrGate.resolve("data:image/png;base64,fixture");
  await opening;
  assert.equal(fixture.stopCount, 1);
  assert.equal(fixture.panels.length, 0);
});

for (const cleanup of ["panel", "project", "service", "deactivate"] as const) {
  test(`device preview is cleaned up automatically on ${cleanup}`, async (context) => {
    const fixture = createCommandFixture(context);
    await fixture.run("dimina.build");
    await fixture.run();
    if (cleanup === "panel") fixture.panels[0]!.dispose();
    if (cleanup === "project") fixture.removeProject();
    if (cleanup === "service") fixture.failService();
    if (cleanup === "deactivate") await fixture.deactivate();
    await nextTurn();
    assert.equal(fixture.panels[0]!.disposed, true);
    assert.equal(fixture.stopCount, 1);
    if (cleanup === "deactivate") assert.equal(fixture.clientDisposalCount, 1);
    if (cleanup === "service") {
      await fixture.run();
      assert.match(fixture.warnings.at(-1)!, /先成功编译/);
      assert.equal(fixture.starts.length, 1, "Do not reuse a prior service session's successful build.");
    }
  });
}

test("failed revocation blocks replacement, can be retried, and never logs bearer URLs", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  await fixture.run();
  const secret = `http://192.168.1.23:43123/v1/${"a".repeat(64)}/package.zip`;
  fixture.hooks.stop = async () => { throw new Error(secret); };
  await fixture.run();
  assert.equal(fixture.starts.length, 1);
  assert.doesNotMatch([...fixture.logs, ...fixture.errors].join("\n"), /http:\/\/|a{64}/);
  fixture.hooks.stop = undefined;
  await fixture.run("dimina.stopDevicePreview");
  await fixture.run();
  assert.equal(fixture.starts.length, 2);
});

test("failed QR generation revokes its started listener and sanitizes the error", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  fixture.hooks.generateQr = async () => { throw new Error(`dimina-preview://local?data=${"a".repeat(64)}`); };
  await fixture.run();
  assert.equal(fixture.stopCount, 1);
  assert.equal(fixture.panels.length, 0);
  assert.doesNotMatch([...fixture.logs, ...fixture.errors].join("\n"), /dimina-preview:\/\/|a{64}/);
});

test("a mismatched App ID or a new successful build during start revokes the unconfirmed package", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  fixture.hooks.start = async (buildId, address) => ({ ...fixture.createTicket(buildId, address), appId: "other-app" });
  await fixture.run();
  assert.equal(fixture.stopCount, 1);
  assert.equal(fixture.panels.length, 0);
  fixture.hooks.start = async (buildId, address) => {
    fixture.emitBuild();
    return fixture.createTicket(buildId, address);
  };
  await fixture.run();
  assert.equal(fixture.stopCount, 2);
  assert.equal(fixture.panels.length, 0);
  assert.match(fixture.errors.at(-1)!, /成功构建已变更/);
});

test("compile-and-preview saves this project's dirty files and waits for its exact terminal build", async (context) => {
  const fixture = createCommandFixture(context);
  let saves = 0;
  fixture.documents.push({
    isDirty: true, uri: { ...fixture.folder.uri, fsPath: "/fixture/project/pages/index.js" },
    save: async () => { saves += 1; return true; },
  });
  let pendingBuildId = "";
  fixture.hooks.build = async () => ({ buildId: pendingBuildId = fixture.beginBuild() });
  const previewing = fixture.run("dimina.buildAndDevicePreview");
  await nextTurn();
  assert.equal(saves, 1);
  assert.equal(fixture.contexts.get("dimina.buildState"), "building");
  assert.equal(fixture.contexts.get("dimina.devicePreviewState"), "preparing");
  assert.equal(fixture.confirmations.length, 0);
  assert.equal(fixture.starts.length, 0);
  fixture.finishBuild(pendingBuildId);
  await previewing;
  assert.equal(fixture.starts[0]!.buildId, pendingBuildId);
  assert.equal(fixture.confirmations.length, 1, "A successful new build does not bypass LAN confirmation.");
  assert.equal(fixture.contexts.get("dimina.buildState"), "succeeded");
  assert.equal(fixture.contexts.get("dimina.devicePreviewState"), "available");
  assert.match(fixture.statusItems[1]!.text!, /二维码可下载/);
  assert.doesNotMatch(fixture.statusItems[1]!.text!, /设备已连接/);
  assert.equal(fixture.statusItems[1]!.command, "dimina.stopDevicePreview");
});

for (const outcome of ["failed", "cancelled", "superseded", "service", "removed", "stop"] as const) {
  test(`compile-and-preview never falls back to the old successful artifact after ${outcome}`, async (context) => {
    const fixture = createCommandFixture(context);
    await fixture.run("dimina.build");
    let pendingBuildId = "";
    fixture.hooks.build = async () => ({ buildId: pendingBuildId = fixture.beginBuild() });
    const previewing = fixture.run("dimina.buildAndDevicePreview");
    await nextTurn();
    if (outcome === "failed" || outcome === "cancelled") fixture.finishBuild(pendingBuildId, outcome);
    if (outcome === "superseded") fixture.emitBuild();
    if (outcome === "service") fixture.failService();
    if (outcome === "removed") fixture.removeProject();
    if (outcome === "stop") await fixture.run("dimina.stopDevicePreview");
    await previewing;
    assert.equal(fixture.starts.length, 0);
    assert.equal(fixture.confirmations.length, 0);
    assert.equal(fixture.panels.length, 0);
    assert.equal(fixture.contexts.get("dimina.devicePreviewState"), "idle");
  });
}

test("compile-and-preview does not continue after a refused save or start another concurrent workflow", async (context) => {
  const fixture = createCommandFixture(context);
  const saveGate = createDeferred<boolean>();
  fixture.documents.push({ isDirty: true, uri: { ...fixture.folder.uri, fsPath: "/fixture/project/app.js" }, save: () => saveGate.promise });
  const previewing = fixture.run("dimina.buildAndDevicePreview");
  await nextTurn();
  await fixture.run("dimina.buildAndDevicePreview");
  assert.match(fixture.warnings.at(-1)!, /正在准备真机预览/);
  saveGate.resolve(false);
  await previewing;
  assert.equal(fixture.buildCount, 0);
  assert.equal(fixture.starts.length, 0);
});

test("refresh revokes the owning QR before a new explicit LAN confirmation and ignores old callbacks", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  await fixture.run();
  const previous = fixture.panels[0]!;
  const stopGate = createDeferred<void>();
  fixture.hooks.stop = () => stopGate.promise;
  previous.handlers.onRefresh?.();
  await nextTurn();
  assert.equal(fixture.starts.length, 1);
  assert.equal(fixture.stopCount, 1);
  stopGate.resolve();
  await nextTurn();
  await nextTurn();
  assert.equal(fixture.starts.length, 2);
  assert.equal(fixture.confirmations.length, 2);
  previous.handlers.onRefresh?.();
  await nextTurn();
  assert.equal(fixture.starts.length, 2);
});

test("stopping during a pending save prevents a later compiler start", async (context) => {
  const fixture = createCommandFixture(context);
  const saveGate = createDeferred<boolean>();
  fixture.documents.push({ isDirty: true, uri: { ...fixture.folder.uri, fsPath: "/fixture/project/app.js" }, save: () => saveGate.promise });
  const previewing = fixture.run("dimina.buildAndDevicePreview");
  await nextTurn();
  await fixture.run("dimina.stopDevicePreview");
  saveGate.resolve(true);
  await previewing;
  assert.equal(fixture.buildCount, 0);
  assert.equal(fixture.starts.length, 0);
});

test("an explicit preview build absorbs its own editor/disk save events but still observes later real edits", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.preview");
  const resource = { ...fixture.folder.uri, fsPath: "/fixture/project/pages/index.js" };
  const document = { isDirty: true, uri: resource, getText: () => "Page({ title: 'saved' });", save: async () => {
    document.isDirty = false;
    fixture.saveNotification(resource, document.getText());
    return true;
  } };
  fixture.documents.push(document);
  const confirmation = createDeferred<string>();
  fixture.hooks.confirm = () => confirmation.promise;
  const previewing = fixture.run("dimina.buildAndDevicePreview");
  try {
    await delay(600);
    assert.equal(fixture.buildCount, 2, "The explicit save must not schedule another build that replaces its own confirmed artifact.");
    assert.equal(fixture.confirmations.length, 1);
    fixture.diskEdit(resource, "Page({ title: 'changed after snapshot' });");
    await delay(600);
    assert.equal(fixture.buildCount, 3, "A genuine edit of the same file must not be swallowed by save coalescing.");
  } finally {
    confirmation.resolve("生成预览二维码");
    await previewing;
  }
  assert.equal(fixture.starts.length, 0, "The edited build must be confirmed again before sharing.");
});

test("cancel compilation during a pending new share revokes it immediately and rejects its late ticket", async (context) => {
  const fixture = createCommandFixture(context);
  const startGate = createDeferred<DevicePreviewTicket>();
  fixture.hooks.start = () => startGate.promise;
  const previewing = fixture.run("dimina.buildAndDevicePreview");
  await nextTurn();
  await fixture.run("dimina.cancelBuild");
  assert.equal(fixture.stopCount, 1);
  startGate.resolve(fixture.createTicket());
  await previewing;
  assert.equal(fixture.panels.length, 0);
});

test("refresh of the current old QR revokes and closes it even while a new preview build is busy", async (context) => {
  const fixture = createCommandFixture(context);
  await fixture.run("dimina.build");
  await fixture.run();
  const previous = fixture.panels[0]!;
  fixture.hooks.build = async () => ({ buildId: fixture.beginBuild() });
  const previewing = fixture.run("dimina.buildAndDevicePreview");
  await nextTurn();
  previous.handlers.onRefresh?.();
  await nextTurn();
  assert.equal(previous.disposed, true);
  assert.equal(fixture.stopCount, 1);
  assert.equal(fixture.starts.length, 1);
  await fixture.run("dimina.cancelBuild");
  await previewing;
});
