import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { transform } from "esbuild";
import type * as vscode from "vscode";
import type { PreviewPanel, PreviewSurface } from "../apps/vscode-extension/src/preview-panel.js";
import type { PreviewViewProvider } from "../apps/vscode-extension/src/preview-view.js";
import * as previewConsoleContract from "../packages/contracts/src/preview-console.js";
import * as previewInspectorContract from "../packages/contracts/src/preview-inspector.js";

const previewViewUrl = new URL("../apps/vscode-extension/src/preview-view.ts", import.meta.url);
const previewPanelUrl = new URL("../apps/vscode-extension/src/preview-panel.ts", import.meta.url);
const requirePreviewDependency = createRequire(previewViewUrl);

async function compileModule(moduleUrl: URL): Promise<string> {
  const { code } = await transform(await readFile(moduleUrl, "utf8"), {
    loader: "ts", format: "cjs", target: "node22", sourcefile: fileURLToPath(moduleUrl),
  });
  return code;
}

const [compiledPreviewView, compiledPreviewPanel] = await Promise.all([
  compileModule(previewViewUrl), compileModule(previewPanelUrl),
]);

class MockEventEmitter<EventType> {
  private readonly listeners = new Set<(event: EventType) => void>();

  readonly event = (listener: (event: EventType) => void) => {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  };

  fire(event: EventType): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  dispose(): void { this.listeners.clear(); }
  get listenerCount(): number { return this.listeners.size; }
}

function createViewFixture(testContext: TestContext, options: { delayedResolve?: boolean } = {}) {
  const visibilityChanges = new MockEventEmitter<void>();
  const viewDisposals = new MockEventEmitter<void>();
  const webviewMessages = new MockEventEmitter<unknown>();
  const commands: { command: string; arguments: unknown[] }[] = [];
  const showCalls: (boolean | undefined)[] = [];
  let editorPanelCreationCount = 0;
  let openCount = 0;
  let buildCount = 0;
  let panelDisposalCount = 0;
  const view = {
    visible: true,
    webview: {
      html: "", options: {},
      postMessage: async () => true,
      onDidReceiveMessage: webviewMessages.event,
    },
    onDidChangeVisibility: visibilityChanges.event,
    onDidDispose: viewDisposals.event,
    show: (preserveFocus?: boolean) => { showCalls.push(preserveFocus); },
  };
  const mockVscode = {
    EventEmitter: MockEventEmitter,
    commands: {
      executeCommand: async (command: string, ...commandArguments: unknown[]) => {
        commands.push({ command, arguments: structuredClone(commandArguments) });
      },
    },
    window: {
      createWebviewPanel: () => {
        editorPanelCreationCount += 1;
        throw new Error("The sidebar simulator must not create an editor panel.");
      },
    },
  };
  function loadModule<ModuleExports extends object>(compiledModule: string, moduleUrl: URL): Partial<ModuleExports> {
    const extensionModule: { exports: Partial<ModuleExports> } = { exports: {} };
    runInNewContext(compiledModule, {
      module: extensionModule,
      exports: extensionModule.exports,
      setTimeout, clearTimeout,
      require: (specifier: string) => specifier === "vscode" ? mockVscode
        : specifier === "../../../packages/contracts/src/preview-console.js" ? previewConsoleContract
          : specifier === "../../../packages/contracts/src/preview-inspector.js" ? previewInspectorContract
            : requirePreviewDependency(specifier),
    }, { filename: fileURLToPath(moduleUrl) });
    return extensionModule.exports;
  }
  const { PreviewViewProvider: ProviderConstructor } = loadModule<{ PreviewViewProvider: typeof PreviewViewProvider }>(compiledPreviewView, previewViewUrl);
  const { PreviewPanel: PanelConstructor } = loadModule<{ PreviewPanel: typeof PreviewPanel }>(compiledPreviewPanel, previewPanelUrl);
  assert.ok(ProviderConstructor, "The fixture must execute the real preview view provider.");
  assert.ok(PanelConstructor, "Listener cleanup must be exercised through the real PreviewPanel.");
  const provider = new ProviderConstructor(() => { openCount += 1; });
  testContext.after(() => provider.dispose());
  const resolveView = () => provider.resolveWebviewView(view as unknown as vscode.WebviewView);
  if (!options.delayedResolve) resolveView();

  function readNonce(): string {
    const nonce = /<script nonce="([^"]+)">/.exec(view.webview.html)?.[1];
    assert.ok(nonce, "Use the rendered webview nonce, not private provider or panel state.");
    return nonce;
  }
  const attachPanel = (surface: PreviewSurface): void => {
    new PanelConstructor("View lifecycle fixture", {
      onBuild: () => { buildCount += 1; },
      onReload: () => undefined,
      onAutomaticChange: () => undefined,
      onShowDebugger: () => undefined,
      onConsoleEntries: () => undefined,
      onReleaseSession: async () => undefined,
      onDispose: () => { panelDisposalCount += 1; },
    }, surface);
  };
  return {
    provider, view, commands, showCalls, readNonce, attachPanel, resolveView,
    sendMessage: (message: unknown) => webviewMessages.fire(message),
    setVisibility: (visible: boolean) => { view.visible = visible; visibilityChanges.fire(); },
    disposeView: () => viewDisposals.fire(),
    get subscriptions() {
      return { visibility: visibilityChanges.listenerCount, disposal: viewDisposals.listenerCount, messages: webviewMessages.listenerCount };
    },
    get editorPanelCreationCount() { return editorPanelCreationCount; },
    get openCount() { return openCount; },
    get buildCount() { return buildCount; },
    get panelDisposalCount() { return panelDisposalCount; },
  };
}

test("acquiring and revealing the secondary-sidebar surface preserves focus without creating an editor", async (testContext) => {
  const fixture = createViewFixture(testContext);
  const surface = await fixture.provider.acquireSurface();
  assert.equal(surface.webview, fixture.view.webview);
  surface.reveal();
  assert.deepEqual(fixture.commands, [
    { command: "dimina.previewSimulator.focus", arguments: [{ preserveFocus: true }] },
    { command: "dimina.previewSimulator.focus", arguments: [{ preserveFocus: true }] },
  ]);
  assert.deepEqual(fixture.showCalls, [true]);
  assert.equal(fixture.editorPanelCreationCount, 0);
});

test("surface acquisition waits for delayed view resolution and visibility after focus completes", { timeout: 5_000 }, async (testContext) => {
  const fixture = createViewFixture(testContext, { delayedResolve: true });
  let acquisitionCompleted = false;
  const acquisition = fixture.provider.acquireSurface().then((surface) => {
    acquisitionCompleted = true;
    return surface;
  });
  await nextTurn();
  assert.deepEqual(fixture.commands, [{ command: "dimina.previewSimulator.focus", arguments: [{ preserveFocus: true }] }]);
  assert.equal(acquisitionCompleted, false, "The focus command completing does not mean the view has resolved.");

  fixture.view.visible = false;
  fixture.resolveView();
  await nextTurn();
  assert.equal(acquisitionCompleted, false, "A resolved but hidden view is still not ready for a surface.");
  fixture.setVisibility(true);
  const surface = await acquisition;
  assert.equal(surface.webview, fixture.view.webview);
  assert.equal(fixture.editorPanelCreationCount, 0);
});

test("hiding disposes a surface once and reopening reuses the webview without the previous panel listener", async (testContext) => {
  const fixture = createViewFixture(testContext);
  const previousSurface = await fixture.provider.acquireSurface();
  let surfaceDisposalCount = 0;
  previousSurface.onDidDispose(() => { surfaceDisposalCount += 1; });
  fixture.attachPanel(previousSurface);
  const previousNonce = fixture.readNonce();
  assert.equal(fixture.subscriptions.messages, 2, "The provider and active panel each own their message subscription.");

  fixture.setVisibility(false);
  fixture.setVisibility(false);
  previousSurface.dispose();
  assert.equal(surfaceDisposalCount, 1);
  assert.equal(fixture.panelDisposalCount, 1);
  assert.equal(fixture.subscriptions.messages, 1, "PreviewPanel must remove its own listener when its surface closes.");

  fixture.setVisibility(true);
  const currentSurface = await fixture.provider.acquireSurface();
  assert.notEqual(currentSurface, previousSurface);
  assert.equal(currentSurface.webview, previousSurface.webview);
  fixture.attachPanel(currentSurface);
  fixture.sendMessage({ nonce: previousNonce, operation: "build" });
  fixture.sendMessage({ nonce: fixture.readNonce(), operation: "build" });
  assert.equal(fixture.buildCount, 1, "Only the newly opened panel can handle webview actions.");
});

test("placeholder open accepts only its current nonce and is inactive while a surface is acquired", async (testContext) => {
  const fixture = createViewFixture(testContext);
  const previousNonce = fixture.readNonce();
  fixture.sendMessage({ operation: "open" });
  fixture.sendMessage({ nonce: `${previousNonce}-forged`, operation: "open" });
  fixture.sendMessage({ nonce: previousNonce, operation: "open", command: "workbench.action.quit" });
  assert.equal(fixture.openCount, 0);
  fixture.sendMessage({ nonce: previousNonce, operation: "open" });
  assert.equal(fixture.openCount, 1);

  const surface = await fixture.provider.acquireSurface();
  fixture.sendMessage({ nonce: previousNonce, operation: "open" });
  assert.equal(fixture.openCount, 1, "An active runtime must not start another preview through the placeholder handler.");
  surface.dispose();
  const currentNonce = fixture.readNonce();
  assert.notEqual(currentNonce, previousNonce);
  fixture.sendMessage({ nonce: previousNonce, operation: "open" });
  assert.equal(fixture.openCount, 1);
  fixture.sendMessage({ nonce: currentNonce, operation: "open" });
  assert.equal(fixture.openCount, 2);
});

test("provider disposal releases event subscriptions and ignores late placeholder open events", async (testContext) => {
  const fixture = createViewFixture(testContext);
  const placeholderNonce = fixture.readNonce();
  const surface = await fixture.provider.acquireSurface();
  let surfaceDisposalCount = 0;
  surface.onDidDispose(() => { surfaceDisposalCount += 1; });
  assert.deepEqual(fixture.subscriptions, { visibility: 1, disposal: 1, messages: 1 });

  fixture.provider.dispose();
  assert.deepEqual(fixture.subscriptions, { visibility: 0, disposal: 0, messages: 0 });
  fixture.sendMessage({ nonce: placeholderNonce, operation: "open" });
  fixture.setVisibility(false);
  fixture.disposeView();
  fixture.provider.dispose();
  surface.dispose();
  assert.equal(surfaceDisposalCount, 1);
  assert.equal(fixture.openCount, 0, "A disposed provider cannot reopen preview in response to a late placeholder message.");
  await assert.rejects(fixture.provider.acquireSurface(), /disposed/);
  assert.equal(fixture.commands.length, 1, "A disposed provider must not try to focus its view again.");
});
