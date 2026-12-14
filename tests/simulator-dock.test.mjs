import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { installSimulatorDock } from "../packages/workbench-layout/src/simulator-dock.mjs";
import { packageSimulatorDock, previousSimulatorDockPatches, simulatorDockPatches, verifySimulatorDock } from "../scripts/package-simulator-dock.mjs";
import { packageStartupLayout, verifyStartupLayout } from "../scripts/package-startup-layout.mjs";

const simulatorPartId = "workbench.parts.diminaSimulator";
const simulatorViewId = "dimina.previewSimulator";
const simulatorWidthKey = "dimina.simulatorDock.width.v1";
const toolbarPartId = "workbench.parts.diminaToolbar";
const repositoryDirectory = fileURLToPath(new URL("../", import.meta.url));
const bundleRelativePath = "out/vs/workbench/workbench.desktop.main.js";
const adapterFilename = "out/vs/workbench/dimina-simulator-dock.mjs";
const bundleChecksumKey = "vs/workbench/workbench.desktop.main.js";
const adapterChecksumKey = "vs/workbench/dimina-simulator-dock.mjs";
const otherChecksumKey = "vs/workbench/workbench.desktop.main.css";
const adapterImport = 'import { installSimulatorDock } from "./dimina-simulator-dock.mjs";\n';
const calculateDigest = (contents) => createHash("sha256").update(contents).digest("hex");
const calculateNativeChecksum = (contents) => createHash("sha256").update(contents).digest("base64").replace(/=+$/, "");
const readyToolbarContext = {
  "dimina.projectName": "Fixture Project",
  "dimina.buildState": "idle",
  "dimina.errorCount": 0,
  "dimina.hasSuccessfulBuild": false,
  "dimina.devicePreviewState": "idle",
  isWorkspaceTrusted: true,
};

class FakeEmitter {
  listeners = new Set();
  event = (listener) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire(value) {
    for (const listener of [...this.listeners]) listener(value);
  }
  dispose() { this.listeners.clear(); }
}

class FakeElement {
  children = [];
  attributes = new Map();
  listeners = new Map();
  style = {};
  hidden = false;
  disabled = false;
  constructor(ownerDocument, tagName) {
    this.ownerDocument = ownerDocument;
    this.tagName = tagName;
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  addEventListener(name, listener) { this.listeners.set(name, listener); }
  removeEventListener(name, listener) {
    if (this.listeners.get(name) === listener) this.listeners.delete(name);
  }
  click() { if (!this.disabled) this.listeners.get("click")?.(); }
  focus() { this.ownerDocument.activeElement = this; }
}

// Interface fakes, not a grid geometry engine: moves record native calls/rows;
// layout forwards dimensions and visibility changes invoke Part.setVisible.
// Native Part.create does NOT assign element. The adapter must do that itself.
// The resolver records its contract without loading an extension host or iframe.
function createDockHarness(testContext, {
  chatVisible = false, panelVisible = true, storageValues = new Map(), contextValues = new Map(),
  workbenchState = 2, bannerFirst = false, commandHandler,
} = {}) {
  const document = { createElement: (tagName) => new FakeElement(document, tagName) };
  const mainWindow = { document };
  const theme = {};
  const saveState = new FakeEmitter();
  const resolverRegistered = new FakeEmitter();
  const contextChanged = new FakeEmitter();
  const workspaceChanged = new FakeEmitter();
  const partVisibilityChanged = new FakeEmitter();
  const visibilityEvents = [];
  const disposalEvents = [];
  const storageWrites = [];
  const overlays = [];
  const resolutions = [];
  const lifetimes = [];
  const commands = new Map();
  const registeredParts = new Map();
  const registrations = [];
  const operations = [];
  const executedCommands = [];
  const loggedErrors = [];
  const storage = {
    onWillSaveState: saveState.event,
    getNumber(key, scope, defaultValue) {
      assert.equal(key, simulatorWidthKey);
      assert.equal(scope, 1);
      assert.equal(defaultValue, 360);
      return storageValues.get(key) ?? defaultValue;
    },
    store(key, value, scope, target) {
      storageWrites.push({ key, value, scope, target });
      storageValues.set(key, value);
    },
  };
  const titleBar = { id: "title", element: document.createElement("div") };
  const banner = { id: "banner", element: document.createElement("div") };
  const statusBar = { id: "status", element: document.createElement("div") };
  const editor = { element: document.createElement("div") };
  const panel = { element: document.createElement("div") };
  const chat = { element: document.createElement("div") };
  const middleRow = { children: [{ children: [editor, panel] }, chat] };
  const rootRows = [...(bannerFirst ? [banner, titleBar] : [titleBar, banner]), middleRow, statusBar];
  const states = new Map([
    [titleBar, { visible: true, width: 1600 }],
    [chat, { visible: chatVisible, width: 410 }],
    [panel, { visible: panelVisible, width: 700 }],
  ]);
  const getState = (view) => {
    assert.ok(states.has(view), "Grid operations must address a registered view.");
    return states.get(view);
  };
  const grid = {
    addView(view, sizing, referenceView, direction) {
      assert.equal(view.element, view.getContainer(), "Native Grid requires the Part's actual container as element.");
      assert.ok(view.element instanceof FakeElement, "Part.create does not populate the native Grid element contract.");
      assert.equal(states.has(view), false);
      if (view.getId() === toolbarPartId) {
        assert.equal(referenceView, titleBar);
        assert.equal(direction, 1);
        assert.equal(sizing, 40);
        states.set(view, { visible: true, width: 1600, height: sizing });
        rootRows.splice(rootRows.indexOf(titleBar) + 1, 0, view);
      } else {
        assert.equal(referenceView, chat);
        assert.equal(direction, 2);
        assert.equal(sizing.type, "invisible");
        states.set(view, { visible: false, width: sizing.cachedVisibleSize });
        middleRow.children.splice(middleRow.children.indexOf(chat), 0, view);
      }
      operations.push({ method: "addView", view, sizing, referenceView, direction });
      view.setVisible(getState(view).visible);
    },
    isViewVisible(view) { return getState(view).visible; },
    getViewSize(view) { return { width: getState(view).visible ? getState(view).width : 0, height: 720 }; },
    getViewCachedVisibleSize(view) { return getState(view).visible ? undefined : getState(view).width; },
    setViewVisible(view, visible) {
      const state = getState(view);
      operations.push({ method: "setViewVisible", view, visible });
      if (state.visible === visible) return;
      state.visible = visible;
      view.setVisible?.(visible);
      if (view === panel || view === chat) partVisibilityChanged.fire();
    },
    moveViewTo(view, location) {
      getState(view);
      assert.deepEqual(location, [3, -1]);
      assert.equal(rootRows[location[0]], middleRow, "An inserted toolbar must not send native moves into the banner row.");
      const previousIndex = middleRow.children.indexOf(view);
      assert.notEqual(previousIndex, -1);
      middleRow.children.splice(previousIndex, 1);
      middleRow.children.push(view);
      operations.push({ method: "moveViewTo", view, location });
    },
    resizeView(view, size) {
      assert.equal(typeof size.width, "number");
      getState(view).width = size.width;
      operations.push({ method: "resizeView", view, size });
    },
    layout(width, height, top = 0, left = 0) {
      assert.ok(width > 0);
      for (const [view, state] of states) {
        view.layout?.(state.visible ? state.width : 0, state.height ?? height, top, left);
      }
    },
  };
  const workbench = {
    workbenchGrid: grid,
    auxiliaryBarPartView: chat,
    titleBarPartView: titleBar,
    panelPartView: panel,
    onDidChangePartVisibility: partVisibilityChanged.event,
    _register(disposable) { registrations.push(disposable); return disposable; },
    registerPart(part) {
      registeredParts.set(part.getId(), part);
      return { dispose: () => registeredParts.delete(part.getId()) };
    },
    createPart(identifier, role, classes) {
      const container = document.createElement("div");
      container.id = identifier;
      container.className = ["part", ...classes].join(" ");
      container.setAttribute("role", role);
      return container;
    },
    dispose() {
      for (const disposable of registrations.splice(0)) disposable.dispose();
    },
  };
  class FakePart {
    registrations = [];
    nativeVisibility = new FakeEmitter();
    onDidVisibilityChange = this.nativeVisibility.event;
    constructor(identifier, options, themeService, storageService, layoutService) {
      assert.deepEqual(options, { hasTitle: identifier !== toolbarPartId });
      assert.equal(themeService, theme);
      assert.equal(storageService, storage);
      assert.equal(layoutService, workbench);
      this.identifier = identifier;
      this.options = options;
      this._register(this.nativeVisibility);
      this._register(layoutService.registerPart(this));
    }
    getId() { return this.identifier; }
    _register(disposable) { this.registrations.push(disposable); return disposable; }
    create(parent) {
      this.parent = parent;
      this.titleArea = this.createTitleArea?.(parent);
      this.contentArea = this.createContentArea(parent);
    }
    getContainer() { return this.parent; }
    layout(width, height, top, left) {
      this.dimension = { width, height };
      this.contentPosition = { top, left };
    }
    layoutContents(width, height) {
      assert.ok(this.contentArea);
      this.contentArea.style.width = `${width}px`;
      this.contentArea.style.height = `${Math.max(0, height - (this.options.hasTitle ? 35 : 0))}px`;
    }
    setVisible(visible) { this.nativeVisibility.fire(visible); }
    dispose() { for (const disposable of this.registrations.splice(0)) disposable.dispose(); }
  }
  class FakeExtensionIdentifier {
    constructor(value) { this.value = value; }
  }
  const native = {
    Part: FakePart, Emitter: FakeEmitter, ExtensionIdentifier: FakeExtensionIdentifier,
    mainWindow, theme, storage, webviewViewPurpose: "webviewView", leftDirection: 2, downDirection: 1,
    invisibleSize: (cachedVisibleSize) => ({ type: "invisible", cachedVisibleSize }),
    CancellationTokenSource: class {
      token = { isCancellationRequested: false };
      cancelCount = 0;
      disposeCount = 0;
      constructor() { lifetimes.push(this); }
      cancel() { this.token.isCancellationRequested = true; this.cancelCount += 1; }
      dispose() { this.disposeCount += 1; }
    },
    origins: {
      getOrigin(viewType, extension) {
        assert.equal(viewType, simulatorViewId);
        assert.equal(extension.value, "dimina-local.dimina-tools");
        return "test-simulator-origin";
      },
    },
    commands: {
      registerCommand(identifier, handler) {
        assert.equal(commands.has(identifier), false);
        commands.set(identifier, handler);
        return { dispose: () => commands.delete(identifier) };
      },
    },
    commandService: {
      async executeCommand(identifier, ...arguments_) {
        executedCommands.push({ identifier, arguments_ });
        if (commandHandler) return commandHandler(identifier, ...arguments_);
        if (identifier === "dimina.showSimulator") return commands.get(`${simulatorViewId}.focus`)();
        if (identifier === "dimina.simulatorDock.hide") return commands.get(identifier)();
        if (identifier === "dimina.showDebugger") grid.setViewVisible(panel, true);
        if (identifier === "workbench.action.togglePanel") grid.setViewVisible(panel, !grid.isViewVisible(panel));
        if (identifier === "workbench.action.toggleAuxiliaryBar") grid.setViewVisible(chat, !grid.isViewVisible(chat));
      },
    },
    contextKeys: {
      onDidChangeContext: contextChanged.event,
      getContextKeyValue: (key) => contextValues.get(key),
    },
    workspace: {
      onDidChangeWorkbenchState: workspaceChanged.event,
      getWorkbenchState: () => workbenchState,
    },
    webviews: {
      createWebviewOverlay(initInfo) {
        const overlay = {
          initInfo, claims: [], layoutElements: [], releaseCount: 0, disposeCount: 0, focusCount: 0,
          claim(claimant, targetWindow, contextKeyService) {
            assert.equal(targetWindow, mainWindow);
            assert.equal(contextKeyService, undefined);
            this.claims.push(claimant);
          },
          release(claimant) {
            assert.ok(this.claims.includes(claimant));
            this.releaseCount += 1;
          },
          dispose() { this.disposeCount += 1; },
          focus() { this.focusCount += 1; },
          layoutWebviewOverElement(element) {
            assert.ok(element instanceof FakeElement);
            this.layoutElements.push(element);
          },
        };
        overlays.push(overlay);
        return overlay;
      },
    },
    webviewViews: {
      onNewResolverRegistered: resolverRegistered.event,
      resolve(viewType, view, token) {
        resolutions.push({ viewType, view, token });
        view.onDidChangeVisibility((visible) => visibilityEvents.push(visible));
        view.onDispose(() => disposalEvents.push(view));
        return Promise.resolve();
      },
    },
    log: { error: (...arguments_) => {
      if (arguments_[0] !== "[Dimina toolbar]") assert.fail(`Unexpected resolver error: ${arguments_.join(" ")}`);
      loggedErrors.push(arguments_);
    } },
  };
  testContext.after(() => workbench.dispose());
  const part = installSimulatorDock(workbench, native);
  const executeCommand = (identifier, options) => {
    assert.ok(commands.has(identifier), `Missing native command: ${identifier}`);
    return commands.get(identifier)({ nativeCommandAccessor: true }, options);
  };
  const publishContext = (values) => {
    const changedKeys = new Set(Object.keys(values));
    for (const [key, value] of Object.entries(values)) contextValues.set(key, value);
    contextChanged.fire({ affectsSome: (keys) => [...keys].some((key) => changedKeys.has(key)) });
  };
  const changeWorkspace = (state) => {
    workbenchState = state;
    workspaceChanged.fire(state);
  };
  return {
    part, toolbar: registeredParts.get(toolbarPartId), workbench, grid, chat, panel, document, rootRows, middleRow,
    commands, registeredParts, operations, storageWrites, storageValues, executedCommands, loggedErrors,
    contextValues, contextChanged, workspaceChanged, partVisibilityChanged, publishContext, changeWorkspace,
    overlays, resolutions, lifetimes, visibilityEvents, disposalEvents, saveState, resolverRegistered, executeCommand,
  };
}

test("native installation starts hidden; focus commands resolve one retained webview with native options", (testContext) => {
  const harness = createDockHarness(testContext);
  const { part, grid, chat, overlays, resolutions, executeCommand, resolverRegistered } = harness;
  assert.equal(part.visible, false);
  assert.equal(grid.isViewVisible(part), false);
  assert.equal(grid.isViewVisible(chat), false);
  assert.equal(overlays.length, 0);
  assert.equal(resolutions.length, 0);
  assert.equal(harness.registeredParts.get(simulatorPartId), part);
  assert.deepEqual(part.toJSON(), { type: simulatorPartId });
  assert.equal(part.getContainer().getAttribute("role"), "region");
  assert.ok(part.getContainer().getAttribute("aria-label"));
  resolverRegistered.fire({ viewType: simulatorViewId });
  assert.equal(overlays.length, 0, "Registering a resolver must not open a hidden dock.");

  executeCommand(`${simulatorViewId}.focus`);
  const [overlay] = overlays;
  const [resolution] = resolutions;
  assert.equal(part.visible, true);
  assert.equal(grid.isViewVisible(chat), false);
  assert.equal(resolution.viewType, simulatorViewId);
  assert.equal(resolution.view.webview, overlay);
  assert.equal(resolution.token, harness.lifetimes[0].token);
  assert.equal(overlay.initInfo.providedViewType, simulatorViewId);
  assert.equal(overlay.initInfo.origin, "test-simulator-origin");
  assert.equal(overlay.initInfo.extension.id.value, "dimina-local.dimina-tools");
  assert.deepEqual(overlay.initInfo.options, { purpose: "webviewView", retainContextWhenHidden: true });
  assert.equal(overlay.focusCount, 0, "The command preserves focus unless explicitly asked otherwise.");
  executeCommand(`${simulatorViewId}.focus`, { preserveFocus: false });
  executeCommand(`${simulatorViewId}.focus`, { preserveFocus: true });
  resolution.view.show(false);
  resolverRegistered.fire({ viewType: "unrelated.view" });
  resolverRegistered.fire({ viewType: simulatorViewId });
  assert.equal(overlay.focusCount, 2);
  assert.equal(overlays.length, 1);
  assert.equal(resolutions.length, 1);
  assert.deepEqual(harness.visibilityEvents, [true]);
  assert.ok(overlay.claims.every((claimant) => claimant === part));
  assert.ok(overlay.layoutElements.every((element) => element === part.contentArea));
});

test("Chat visibility and native layout keep the simulator alive; explicit hide and close affect only its own dock", (testContext) => {
  const harness = createDockHarness(testContext, { chatVisible: true });
  const { part, grid, chat, overlays, executeCommand } = harness;
  assert.equal(part.visible, false);
  assert.equal(grid.isViewVisible(chat), true, "Installation must not hide an independently visible Chat.");
  executeCommand(`${simulatorViewId}.focus`);
  const [overlay] = overlays;
  const initialLayoutCount = overlay.layoutElements.length;
  for (const visible of [true, false, true]) {
    grid.setViewVisible(chat, visible);
    grid.layout(1600, 900, 10, 20);
    part.restorePosition();
    assert.equal(grid.isViewVisible(chat), visible);
    assert.equal(grid.getViewCachedVisibleSize(chat) ?? grid.getViewSize(chat).width, 410);
    assert.equal(part.visible, true);
    assert.equal(overlay.releaseCount, 0);
    assert.equal(overlay.disposeCount, 0);
    assert.equal(overlays.length, 1);
    assert.equal(harness.resolutions.length, 1);
    assert.deepEqual(harness.visibilityEvents, [true]);
  }
  assert.ok(overlay.layoutElements.length > initialLayoutCount);
  assert.deepEqual(harness.operations.filter((operation) => operation.method === "moveViewTo").slice(-2).map((operation) => operation.view), [part, chat]);

  const beforeHide = harness.operations.length;
  executeCommand("dimina.simulatorDock.hide");
  executeCommand("dimina.simulatorDock.hide");
  assert.equal(part.visible, false);
  assert.equal(grid.isViewVisible(chat), true);
  assert.ok(harness.operations.slice(beforeHide).every((operation) => operation.view === part));
  assert.equal(overlay.releaseCount, 1);
  assert.equal(overlay.disposeCount, 0);
  assert.deepEqual(harness.visibilityEvents, [true, false]);
  part.restorePosition();
  grid.layout(1400, 800);
  assert.equal(part.visible, false, "Restoring native positions must not reopen a deliberately hidden dock.");
  executeCommand(`${simulatorViewId}.focus`);
  assert.equal(overlays.length, 1, "Explicit hide/show retains the resolved overlay.");
  const closeButton = part.titleArea.children.find((element) => element.tagName === "button");
  assert.ok(closeButton.getAttribute("aria-label"));
  closeButton.click();
  assert.equal(part.visible, false);
  assert.equal(grid.isViewVisible(chat), true);
  assert.equal(overlay.releaseCount, 2);
  assert.deepEqual(harness.visibilityEvents, [true, false, true, false]);
});

test("workbench disposal cancels resolution and releases the overlay and subscriptions exactly once", (testContext) => {
  const harness = createDockHarness(testContext);
  harness.executeCommand(`${simulatorViewId}.focus`);
  const [overlay] = harness.overlays;
  const [lifetime] = harness.lifetimes;
  harness.workbench.dispose();
  assert.equal(harness.part.disposed, true);
  assert.equal(lifetime.token.isCancellationRequested, true);
  assert.equal(lifetime.cancelCount, 1);
  assert.equal(lifetime.disposeCount, 1);
  assert.equal(overlay.releaseCount, 1);
  assert.equal(overlay.disposeCount, 1);
  assert.deepEqual(harness.disposalEvents, [harness.resolutions[0].view]);
  assert.equal(harness.commands.size, 0);
  assert.equal(harness.registeredParts.size, 0);
  assert.equal(harness.saveState.listeners.size, 0);
  assert.equal(harness.resolverRegistered.listeners.size, 0);
  const operationCount = harness.operations.length;
  harness.part.show(false);
  harness.part.hide();
  harness.part.restorePosition();
  harness.part.dispose();
  harness.resolverRegistered.fire({ viewType: simulatorViewId });
  harness.saveState.fire();
  assert.equal(harness.operations.length, operationCount);
  assert.equal(harness.overlays.length, 1);
  assert.equal(overlay.disposeCount, 1);
  assert.equal(lifetime.cancelCount, 1);
  assert.equal(harness.storageWrites.length, 0);
});

test("remembered width is bounded on restore and persists native boundary sizes without hidden-layout overwrites", (testContext) => {
  for (const [storedWidth, expectedWidth] of [[undefined, 360], [NaN, 360], [Infinity, 360], [0, 220], [220, 220], [515, 515], [800, 800], [9000, 800]]) {
    const storageValues = new Map(storedWidth === undefined ? [] : [[simulatorWidthKey, storedWidth]]);
    const harness = createDockHarness(testContext, { storageValues });
    assert.equal(harness.part.minimumWidth, 220);
    assert.equal(harness.part.maximumWidth, 800);
    assert.equal(harness.grid.getViewCachedVisibleSize(harness.part), expectedWidth);
    harness.saveState.fire();
    assert.deepEqual(harness.storageWrites.at(-1), { key: simulatorWidthKey, value: expectedWidth, scope: 1, target: 1 });
    harness.executeCommand(`${simulatorViewId}.focus`);
    for (const nativeWidth of [220, 800, 537]) {
      harness.grid.resizeView(harness.part, { width: nativeWidth });
      harness.grid.layout(1600, 900);
      harness.saveState.fire();
      assert.equal(storageValues.get(simulatorWidthKey), nativeWidth);
    }
    harness.executeCommand("dimina.simulatorDock.hide");
    harness.grid.layout(1600, 900);
    harness.saveState.fire();
    assert.equal(storageValues.get(simulatorWidthKey), 537);
    harness.workbench.dispose();
    const restored = createDockHarness(testContext, { storageValues });
    assert.equal(restored.grid.getViewCachedVisibleSize(restored.part), 537);
    assert.equal(restored.part.visible, false);
  }
});

test("the fixed-height toolbar is a native root Part and preserves the middle row with either banner ordering", (testContext) => {
  for (const bannerFirst of [false, true]) {
    const harness = createDockHarness(testContext, { bannerFirst });
    const { toolbar, part, grid, rootRows, middleRow, chat } = harness;
    assert.equal(toolbar.minimumHeight, 40);
    assert.equal(toolbar.maximumHeight, 40);
    assert.equal(toolbar.minimumWidth, 0, "Toolbar overflow must not impose a wider native Grid minimum.");
    assert.equal(toolbar.maximumWidth, Infinity);
    assert.equal(toolbar.getContainer().getAttribute("role"), "toolbar");
    assert.ok(toolbar.getContainer().getAttribute("aria-label"));
    assert.deepEqual(toolbar.toJSON(), { type: toolbarPartId });
    assert.equal(rootRows[3], middleRow);
    assert.deepEqual(rootRows.slice(0, 3).map((view) => view === toolbar ? "toolbar" : view.id),
      bannerFirst ? ["banner", "title", "toolbar"] : ["title", "toolbar", "banner"]);
    assert.deepEqual(middleRow.children.slice(-2), [part, chat]);
    assert.deepEqual([...harness.commands.keys()], [`${simulatorViewId}.focus`, "dimina.simulatorDock.hide"],
      "The toolbar dispatches extension/native commands; it must not register new dimina commands.");
    grid.layout(1600, 900);
    assert.equal(toolbar.contentArea.style.height, "40px");
    for (const visible of [true, false, true]) {
      grid.setViewVisible(chat, visible);
      part.restorePosition();
      assert.equal(rootRows[3], middleRow);
      assert.deepEqual(middleRow.children.slice(-2), [part, chat]);
      assert.equal(grid.isViewVisible(chat), visible);
      assert.equal(grid.isViewVisible(toolbar), true);
    }
  }
});

test("toolbar waits for complete activation keys, blocks untrusted builds/shares, and offers no-workspace guidance", async (testContext) => {
  const harness = createDockHarness(testContext, { contextValues: new Map([["isWorkspaceTrusted", true]]) });
  const { toolbar } = harness;
  const action = (actionId) => toolbar.buttons.get(actionId).button;
  assert.match(toolbar.statusLabel.textContent, /\u6269\u5c55\u6b63\u5728\u542f\u52a8/);
  for (const actionId of ["build", "buildAndPreview", "preview", "details"]) {
    assert.equal(action(actionId).disabled, true, actionId);
    assert.ok(action(actionId).getAttribute("aria-label"));
    await toolbar.runAction(actionId);
  }
  assert.equal(harness.executedCommands.length, 0);
  harness.publishContext(readyToolbarContext);
  assert.equal(toolbar.projectLabel.textContent, "Fixture Project");
  assert.equal(action("build").disabled, false);
  assert.equal(action("buildAndPreview").disabled, false);
  assert.equal(action("preview").disabled, true);
  assert.match(action("preview").title, /\u6210\u529f\u7f16\u8bd1/);
  harness.publishContext({ "dimina.hasSuccessfulBuild": true });
  assert.equal(action("preview").disabled, false);
  harness.publishContext({ isWorkspaceTrusted: false });
  assert.match(toolbar.statusLabel.textContent, /\u672a\u53d7\u4fe1\u4efb/);
  for (const actionId of ["build", "buildAndPreview", "preview"]) {
    assert.equal(action(actionId).disabled, true);
    assert.match(action(actionId).title, /\u4fe1\u4efb/);
    await toolbar.runAction(actionId);
  }
  assert.equal(harness.executedCommands.length, 0);
  assert.equal(action("details").disabled, false, "Inspecting project details does not build or share code.");
  harness.publishContext({ isWorkspaceTrusted: undefined });
  assert.equal(action("build").disabled, true, "An unpublished native trust key is never trusted by default.");
  harness.publishContext({ ...readyToolbarContext, "dimina.devicePreviewState": undefined });
  assert.equal(action("build").disabled, true, "Partial activation must not enable actions using guessed defaults.");
  assert.match(toolbar.statusLabel.textContent, /\u6269\u5c55\u6b63\u5728\u542f\u52a8/);

  harness.changeWorkspace(1);
  assert.equal(toolbar.welcomeActions.hidden, false);
  assert.equal(toolbar.buildActions.hidden, true);
  assert.match(toolbar.statusLabel.textContent, /\u65b0\u5efa\u6216\u5bfc\u5165\u9879\u76ee/);
  assert.equal(action("details").disabled, true);
  await toolbar.runAction("create");
  await toolbar.runAction("open");
  assert.deepEqual(harness.executedCommands.map(({ identifier }) => identifier), ["dimina.createProject", "dimina.openProject"]);
  harness.changeWorkspace(2);
  harness.publishContext({ ...readyToolbarContext, "dimina.projectName": "" });
  assert.match(toolbar.statusLabel.textContent, /\u9009\u62e9\u9879\u76ee/);
  assert.equal(action("build").disabled, true);
  assert.equal(action("details").disabled, false, "The project guide must remain available before selecting a project.");
});

test("status is a keyboard-accessible button routing only fixed output, problems and trust commands", async (testContext) => {
  const harness = createDockHarness(testContext, { contextValues: new Map([["isWorkspaceTrusted", true]]) });
  const { toolbar } = harness;
  assert.equal(toolbar.statusLabel.tagName, "button");
  assert.equal(toolbar.statusLabel.type, "button");
  assert.equal(toolbar.statusLabel.getAttribute("role"), null, "A live button must retain its native button semantics.");
  assert.equal(toolbar.statusLabel.getAttribute("aria-live"), "polite");
  assert.equal(toolbar.statusLabel.disabled, true, "A trusted workspace cannot dispatch an extension log command before activation.");
  await toolbar.runAction("status");
  assert.equal(harness.executedCommands.length, 0);
  harness.publishContext(readyToolbarContext);
  assert.equal(toolbar.statusLabel.disabled, false);
  assert.match(toolbar.statusLabel.getAttribute("aria-label"), /\u67e5\u770b\u65e5\u5fd7/);
  await toolbar.runAction("status");
  assert.equal(harness.executedCommands.at(-1).identifier, "dimina.showOutput");
  harness.publishContext({ "dimina.buildState": "failed", "dimina.errorCount": 0 });
  assert.match(toolbar.statusLabel.getAttribute("aria-label"), /\u67e5\u770b\u95ee\u9898/);
  await toolbar.runAction("status");
  assert.equal(harness.executedCommands.at(-1).identifier, "workbench.actions.view.problems");
  harness.publishContext({ "dimina.buildState": "succeeded", "dimina.errorCount": 2 });
  await toolbar.runAction("status");
  assert.equal(harness.executedCommands.at(-1).identifier, "workbench.actions.view.problems");
  harness.publishContext({ "dimina.buildState": "idle", "dimina.errorCount": 0, "dimina.devicePreviewState": "error" });
  await toolbar.runAction("status");
  assert.equal(harness.executedCommands.at(-1).identifier, "dimina.showOutput", "A device-preview error is diagnosed in the output, not presented as a compiler diagnostic.");
  harness.publishContext({ "dimina.devicePreviewState": "available" });
  assert.equal(toolbar.statusLabel.textContent, "\u4e8c\u7ef4\u7801\u53ef\u4e0b\u8f7d");
  assert.doesNotMatch(toolbar.statusLabel.textContent, /\u771f\u673a\u9884\u89c8\u53ef\u7528|\u5df2\u8fde\u63a5|\u5728\u7ebf\u8bbe\u5907/);
  await toolbar.runAction("status");
  assert.equal(harness.executedCommands.at(-1).identifier, "dimina.showOutput");
  harness.publishContext({ isWorkspaceTrusted: false });
  assert.match(toolbar.statusLabel.textContent, /\u70b9\u51fb\u7ba1\u7406\u4fe1\u4efb/);
  await toolbar.runAction("status");
  assert.equal(harness.executedCommands.at(-1).identifier, "workbench.trust.manage");
  assert.ok(harness.executedCommands.every(({ arguments_ }) => arguments_.length === 0));
});

test("project guide needs activation but no selected project and untrusted onboarding opens native trust instead of inactive extension actions", async (testContext) => {
  const guide = createDockHarness(testContext, { workbenchState: 1 });
  guide.publishContext({ ...readyToolbarContext, "dimina.projectName": "" });
  assert.equal(guide.toolbar.buttons.get("details").button.textContent, "\u9879\u76ee\u4e0e\u6307\u5357");
  assert.equal(guide.toolbar.buttons.get("details").button.disabled, false);
  await guide.toolbar.runAction("details");
  assert.equal(guide.executedCommands.at(-1).identifier, "dimina.projectDetails");
  guide.changeWorkspace(2);
  await guide.toolbar.runAction("details");
  assert.equal(guide.executedCommands.at(-1).identifier, "dimina.projectDetails");
  for (const nativeTrust of [false, undefined]) {
    const inactive = createDockHarness(testContext, { workbenchState: 1, contextValues: new Map([["isWorkspaceTrusted", nativeTrust]]) });
    const { toolbar } = inactive;
    for (const actionId of ["create", "open"]) {
      const { button } = toolbar.buttons.get(actionId);
      assert.equal(button.disabled, true);
      assert.match(button.title, /\u7ba1\u7406\u5de5\u4f5c\u533a\u4fe1\u4efb/);
      await toolbar.runAction(actionId);
    }
    assert.equal(inactive.executedCommands.length, 0, "Untrusted onboarding must not dispatch extension commands that cannot activate.");
    assert.equal(toolbar.buttons.get("details").button.disabled, true);
    assert.equal(toolbar.statusLabel.disabled, false);
    assert.match(toolbar.statusLabel.getAttribute("aria-label"), /\u7ba1\u7406\u5de5\u4f5c\u533a\u4fe1\u4efb/);
    await toolbar.runAction("status");
    assert.equal(inactive.executedCommands.at(-1).identifier, "workbench.trust.manage");
    assert.equal(inactive.executedCommands.length, 1);
    inactive.publishContext({ isWorkspaceTrusted: true });
    assert.equal(toolbar.buttons.get("create").button.disabled, false);
    assert.equal(toolbar.buttons.get("open").button.disabled, false);
    assert.equal(toolbar.buttons.get("details").button.disabled, true, "Opening the trust page does not fabricate extension activation.");
    await toolbar.runAction("create");
    await toolbar.runAction("open");
    assert.deepEqual(inactive.executedCommands.map(({ identifier }) => identifier),
      ["workbench.trust.manage", "dimina.createProject", "dimina.openProject"]);
  }
});

test("toolbar uses only fixed command IDs and reflects build, cancellation and preview lifecycle context", async (testContext) => {
  const harness = createDockHarness(testContext);
  const { toolbar } = harness;
  const disabled = (actionId) => toolbar.buttons.get(actionId).button.disabled;
  harness.publishContext(readyToolbarContext);
  await toolbar.runAction("build");
  await toolbar.runAction("buildAndPreview");
  await toolbar.runAction("details");
  assert.deepEqual(harness.executedCommands.map(({ identifier }) => identifier),
    ["dimina.build", "dimina.buildAndDevicePreview", "dimina.projectDetails"]);
  assert.ok(harness.executedCommands.every(({ arguments_ }) => arguments_.length === 0));
  harness.publishContext({ "dimina.buildState": "building" });
  assert.match(toolbar.statusLabel.textContent, /\u6b63\u5728\u7f16\u8bd1/);
  assert.equal(disabled("build"), true);
  assert.equal(disabled("buildAndPreview"), true);
  assert.equal(disabled("preview"), true);
  assert.equal(disabled("cancel"), false);
  await toolbar.runAction("cancel");
  assert.equal(harness.executedCommands.at(-1).identifier, "dimina.cancelBuild");
  harness.publishContext({ "dimina.buildState": "cancelled" });
  assert.match(toolbar.statusLabel.textContent, /\u7f16\u8bd1\u5df2\u53d6\u6d88/);
  assert.equal(disabled("cancel"), true);
  harness.publishContext({ "dimina.buildState": "succeeded", "dimina.hasSuccessfulBuild": true });
  assert.match(toolbar.statusLabel.textContent, /\u7f16\u8bd1\u6210\u529f/);
  assert.equal(disabled("preview"), false);
  await toolbar.runAction("preview");
  assert.equal(harness.executedCommands.at(-1).identifier, "dimina.devicePreview");
  harness.publishContext({ "dimina.buildState": "failed", "dimina.errorCount": 3 });
  assert.match(toolbar.statusLabel.textContent, /\u7f16\u8bd1\u5931\u8d25 \u00b7 3 \u4e2a\u9519\u8bef/);
  assert.equal(disabled("preview"), false, "A failed new build must not remove access to an older successful build.");
  harness.publishContext({ "dimina.buildState": "idle", "dimina.errorCount": 0 });
  for (const [state, expectedStatus, stopDisabled] of [
    ["preparing", /\u6b63\u5728\u51c6\u5907/, false],
    ["available", /\u4e8c\u7ef4\u7801\u53ef\u4e0b\u8f7d/, false],
    ["expired", /\u5df2\u8fc7\u671f/, false],
    ["stopping", /\u6b63\u5728\u505c\u6b62/, true],
    ["error", /\u771f\u673a\u9884\u89c8\u5931\u8d25/, false],
    ["idle", /\u5c31\u7eea/, true],
  ]) {
    harness.publishContext({ "dimina.devicePreviewState": state });
    assert.match(toolbar.statusLabel.textContent, expectedStatus);
    assert.doesNotMatch(toolbar.statusLabel.textContent, /\u5df2\u8fde\u63a5|\u5728\u7ebf\u8bbe\u5907/);
    assert.equal(disabled("stop"), stopDisabled, state);
    assert.equal(disabled("build"), state === "preparing" || state === "stopping");
  }
  harness.publishContext({ "dimina.devicePreviewState": "available", isWorkspaceTrusted: false });
  await toolbar.runAction("stop");
  assert.equal(harness.executedCommands.at(-1).identifier, "dimina.stopDevicePreview", "Cleanup remains available after trust is revoked.");
});

test("toolbar region toggles dispatch verified native commands and use actual Grid visibility without optimistic pressed state", async (testContext) => {
  const harness = createDockHarness(testContext);
  const { toolbar, grid, part, panel, chat } = harness;
  const pressed = (actionId) => toolbar.buttons.get(actionId).button.getAttribute("aria-pressed");
  assert.equal(pressed("simulator"), "false");
  assert.equal(pressed("debugger"), "true");
  assert.equal(pressed("chat"), "false");
  await toolbar.runAction("simulator");
  assert.equal(harness.executedCommands.at(-1).identifier, "dimina.showSimulator");
  assert.equal(pressed("simulator"), "true");
  await toolbar.runAction("simulator");
  assert.equal(harness.executedCommands.at(-1).identifier, "dimina.simulatorDock.hide");
  assert.equal(pressed("simulator"), "false");
  await toolbar.runAction("debugger");
  assert.equal(harness.executedCommands.at(-1).identifier, "workbench.action.togglePanel");
  assert.equal(pressed("debugger"), "false");
  await toolbar.runAction("debugger");
  assert.equal(harness.executedCommands.at(-1).identifier, "dimina.showDebugger");
  assert.equal(pressed("debugger"), "true");
  await toolbar.runAction("chat");
  assert.equal(harness.executedCommands.at(-1).identifier, "workbench.action.toggleAuxiliaryBar");
  assert.equal(pressed("chat"), "true");
  for (const visible of [false, true]) {
    grid.setViewVisible(part, visible);
    grid.setViewVisible(panel, visible);
    grid.setViewVisible(chat, visible);
    for (const actionId of ["simulator", "debugger", "chat"]) assert.equal(pressed(actionId), String(visible));
  }
  const deferred = createDockHarness(testContext, { commandHandler: async () => undefined });
  await deferred.toolbar.runAction("chat");
  assert.equal(deferred.toolbar.buttons.get("chat").button.getAttribute("aria-pressed"), "false",
    "A successfully dispatched command is not evidence that a Part became visible.");
});

test("toolbar prevents duplicate build flows, rechecks trust at dispatch and removes all listeners on disposal", async (testContext) => {
  let finishCommand;
  const harness = createDockHarness(testContext, { commandHandler: () => new Promise((resolve) => { finishCommand = resolve; }) });
  const { toolbar } = harness;
  harness.publishContext(readyToolbarContext);
  const building = toolbar.runAction("buildAndPreview");
  assert.equal(toolbar.buttons.get("build").button.disabled, true);
  await toolbar.runAction("build");
  await toolbar.runAction("buildAndPreview");
  assert.equal(harness.executedCommands.length, 1);
  assert.equal(harness.executedCommands[0].identifier, "dimina.buildAndDevicePreview");
  finishCommand();
  await building;
  assert.equal(toolbar.buttons.get("build").button.disabled, false);
  harness.contextValues.set("isWorkspaceTrusted", false);
  await toolbar.runAction("build");
  assert.equal(harness.executedCommands.length, 1, "A stale enabled button cannot bypass the live native trust key.");
  harness.workbench.dispose();
  assert.equal(toolbar.disposed, true);
  assert.equal(harness.contextChanged.listeners.size, 0);
  assert.equal(harness.workspaceChanged.listeners.size, 0);
  assert.equal(harness.partVisibilityChanged.listeners.size, 0);
  assert.equal(toolbar.contentArea.listeners.size, 0);
  for (const { button } of toolbar.buttons.values()) assert.equal(button.listeners.size, 0);
  await toolbar.runAction("chat");
  assert.equal(harness.executedCommands.length, 1);
});

test("toolbar keyboard navigation skips hidden/disabled actions and command failures do not expose raw error data", async (testContext) => {
  const harness = createDockHarness(testContext, { commandHandler: () => { throw new Error("sensitive fixture details"); } });
  const { toolbar, document } = harness;
  harness.publishContext(readyToolbarContext);
  const actionButton = (actionId) => toolbar.buttons.get(actionId).button;
  const keydown = (key) => {
    let prevented = false;
    toolbar.contentArea.listeners.get("keydown")({ key, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
  };
  assert.equal(toolbar.statusLabel.tagName, "button");
  assert.equal(toolbar.statusLabel.getAttribute("aria-live"), "polite");
  actionButton("build").focus();
  keydown("ArrowRight");
  assert.equal(document.activeElement, actionButton("buildAndPreview"));
  keydown("ArrowRight");
  assert.equal(document.activeElement, actionButton("status"), "Share/cancel/stop are disabled and must be skipped.");
  keydown("ArrowRight");
  assert.equal(document.activeElement, actionButton("simulator"));
  keydown("End");
  assert.equal(document.activeElement, actionButton("details"));
  keydown("Home");
  assert.equal(document.activeElement, actionButton("build"), "Hidden welcome buttons are not toolbar navigation targets.");
  keydown("ArrowLeft");
  assert.equal(document.activeElement, actionButton("details"));
  await toolbar.runAction("build");
  assert.equal(harness.loggedErrors.length, 1);
  assert.match(toolbar.statusLabel.textContent, /\u64cd\u4f5c\u672a\u5b8c\u6210/);
  assert.doesNotMatch(toolbar.statusLabel.textContent, /sensitive/);
  assert.equal(actionButton("build").disabled, false, "A rejected command must release the duplicate-dispatch guard.");
  harness.changeWorkspace(1);
  actionButton("create").focus();
  keydown("ArrowRight");
  assert.equal(document.activeElement, actionButton("open"));
  keydown("ArrowRight");
  assert.equal(document.activeElement, actionButton("status"));
  keydown("ArrowRight");
  assert.equal(document.activeElement, actionButton("simulator"));
});

// Deliberately independent of the exported patch table: changing a locked seam
// must not silently change the upstream fixture to make the test pass.
const lockedSeams = [
  { name: "native-grid-host", original: "        this.createWorkbenchLayout();\n        this.layout();" },
  { name: "toolbar-activity-left-row", original: "      this.workbenchGrid.moveViewTo(this.activityBarPartView, [2, 0]);" },
  { name: "toolbar-activity-right-row", original: "      this.workbenchGrid.moveViewTo(this.activityBarPartView, [2, -1]);" },
  { name: "toolbar-chat-right-row", original: "        this.workbenchGrid.moveViewTo(this.auxiliaryBarPartView, [2, -1]);" },
  { name: "toolbar-chat-left-row", original: "        this.workbenchGrid.moveViewTo(this.auxiliaryBarPartView, [2, 0]);" },
  { name: "keep-simulator-outside-code-panel", original: "    }\n  }\n  setPanelAlignment(alignment) {" },
  { name: "independent-visibility", original: '      case "workbench.parts.auxiliarybar":\n        return !this.stateModel.getRuntimeValue(LayoutStateKeys.AUXILIARYBAR_HIDDEN);' },
  { name: "migrate-only-the-former-simulator-container", original: "      resetLayout: Boolean(this.layoutOptions?.resetLayout)\n    });\n    this._register(this.stateModel.onDidChangeState" },
];
const upstreamBundleFixture = [
  "// Untouched upstream prefix; this text fixture is never executed.",
  '      "workbench.secondarySideBar.defaultVisibility": {',
  '        "type": "string",',
  '        "enum": ["hidden", "visibleInWorkspace", "visible", "maximizedInWorkspace", "maximized"],',
  '        "default": "visibleInWorkspace",',
  ...lockedSeams.flatMap((seam) => [`// Before ${seam.name}`, seam.original, `// After ${seam.name}`]),
  "// Untouched upstream suffix.\n",
].join("\n");

test("cached locked native Grid/API contracts and real layout methods agree with the inserted toolbar row", async (testContext) => {
  const nativeFilename = join(repositoryDirectory, ".cache/code-oss/VSCode-darwin-x64/Dimina Studio.app/Contents/Resources/app", bundleRelativePath);
  let nativeBundle;
  try {
    nativeBundle = await readFile(nativeFilename, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    testContext.skip("The optional locked Code-OSS native bundle is not cached.");
    return;
  }
  const extractSource = (source, startMarker, endMarker) => {
    const startIndex = source.indexOf(startMarker);
    assert.notEqual(startIndex, -1, startMarker);
    const endIndex = source.indexOf(endMarker, startIndex + startMarker.length);
    assert.ok(endIndex > startIndex, endMarker);
    return source.slice(startIndex, endIndex);
  };
  for (const [symbol, serviceId] of [
    ["ICommandService", "commandService"], ["IContextKeyService", "contextKeyService"], ["IWorkspaceContextService", "contextService"],
  ]) assert.ok(nativeBundle.includes(`var ${symbol} = createDecorator("${serviceId}");`), symbol);
  for (const signature of [
    "  async executeCommand(id2, ...args2) {", "  getContextKeyValue(key2) {", "  get onDidChangeContext() {",
    "  moveViewTo(view, location2) {", "  addView(newView, size2, referenceView, direction) {",
    "  getWorkbenchState() {", 'this.ID = "workbench.action.togglePanel";', 'this.ID = "workbench.action.toggleAuxiliaryBar";',
  ]) assert.ok(nativeBundle.includes(signature), signature);
  for (const seam of lockedSeams) assert.equal(nativeBundle.split(seam.original).length - 1, 1, seam.name);

  // Execute the actual native descriptor and relative-location helpers. The
  // descriptor's native sizing services are stubs; no DOM/geometry is claimed.
  const descriptorSource = extractSource(nativeBundle, "  createGridDescriptor() {", "  dispose() {\n    super.dispose();");
  const NativeDescriptor = new Function("LayoutStateKeys", "mainWindow", "positionToString",
    `return class NativeDescriptor { ${descriptorSource} };`)({}, {}, String);
  const relativeSource = extractSource(nativeBundle, "function getLocationOrientation(rootOrientation, location2) {", "function indexInParent(element) {");
  const nativeRelativeLocation = new Function("orthogonal", "tail", `${relativeSource}\nreturn getRelativeLocation;`)(
    (orientation) => orientation === 0 ? 1 : 0,
    (location) => [location.slice(0, -1), location.at(-1)],
  );
  for (const bannerFirst of [false, true]) {
    const descriptorHost = Object.assign(new NativeDescriptor(), {
      _mainContainerDimension: { width: 1600, height: 900 },
      stateModel: { getInitializationValue: () => 300, getRuntimeValue: () => false },
      titleBarPartView: { minimumHeight: 35 }, bannerPartView: { minimumHeight: 26 },
      statusBarPartView: { minimumHeight: 22 }, activityBarPartView: { minimumWidth: 48 },
      isVisible: () => true, shouldShowBannerFirst: () => bannerFirst,
      arrangeMiddleSectionNodes: (nodes) => [nodes.editor, nodes.panel, nodes.auxiliaryBar],
      telemetryService: { publicLog2() {} },
    });
    const descriptor = descriptorHost.createGridDescriptor();
    assert.equal(descriptor.orientation, 0, "The locked root must remain vertical.");
    assert.equal(descriptor.root.data[2].type, "branch");
    assert.equal(descriptor.root.data[3].data.type, "workbench.parts.statusbar");
    const titleIndex = descriptor.root.data.findIndex((node) => node.data.type === "workbench.parts.titlebar");
    const insertionLocation = nativeRelativeLocation(descriptor.orientation, [titleIndex], 1);
    assert.deepEqual(insertionLocation, [titleIndex + 1], "Native Direction.Down must insert a full-width root row, not a body child.");
    descriptor.root.data.splice(insertionLocation[0], 0, { type: "leaf", data: { type: toolbarPartId } });
    assert.equal(descriptor.root.data[3].type, "branch");
  }

  let reviewedBundle = nativeBundle;
  for (const patch of simulatorDockPatches) reviewedBundle = reviewedBundle.replace(patch.original, patch.replacement);
  const nativeAdjustSource = extractSource(reviewedBundle,
    "  adjustPartPositions(sideBarPosition, panelAlignment, panelPosition) {", "  setPanelAlignment(alignment) {");
  assert.doesNotMatch(nativeAdjustSource, /moveViewTo\([^\n]+\[2,/);
  assert.equal((nativeAdjustSource.match(/\[this\.diminaSimulatorPart \? 3 : 2,/g) ?? []).length, 4);
  const NativeLayout = new Function("Sizing2", "isHorizontal", `return class NativeLayout { ${nativeAdjustSource} };`)(
    { Invisible: (cachedVisibleSize) => ({ type: "invisible", cachedVisibleSize }) },
    (position) => position === 2 || position === 3,
  );
  for (const installed of [false, true]) {
    const moves = [];
    let restores = 0;
    const layout = Object.assign(new NativeLayout(), {
      isVisible: () => true, hasFocus: () => false,
      activityBarPartView: "activity", sideBarPartView: "sidebar", panelPartView: "panel",
      editorPartView: "editor", auxiliaryBarPartView: "chat",
      diminaSimulatorPart: installed ? { restorePosition: () => { restores += 1; } } : undefined,
      workbenchGrid: {
        getViewSize: () => ({ width: 400, height: 720 }), getViewCachedVisibleSize: () => 400,
        moveViewTo: (view, location) => moves.push({ view, location }), moveView() {}, resizeView() {},
      },
    });
    for (const sideBarPosition of [0, 1]) {
      for (const panelAlignment of ["center", "left", "right", "justify"]) {
        for (const panelPosition of [0, 1, 2, 3]) layout.adjustPartPositions(sideBarPosition, panelAlignment, panelPosition);
      }
    }
    assert.ok(moves.some(({ view }) => view === "activity"));
    assert.ok(moves.some(({ view }) => view === "chat"));
    for (const { location } of moves) assert.equal(location[0], installed ? 3 : 2);
    assert.equal(restores, installed ? 32 : 0, "Every native position adjustment must restore the independent full-height docks.");
  }
});

async function createBundleFixture(testContext, contents = upstreamBundleFixture) {
  const appDirectory = await mkdtemp(join(tmpdir(), "dimina-simulator-dock-"));
  testContext.after(() => rm(appDirectory, { recursive: true, force: true }));
  const bundlePath = join(appDirectory, bundleRelativePath);
  const adapterPath = join(appDirectory, adapterFilename);
  const productPath = join(appDirectory, "product.json");
  const originalProduct = {
    nameLong: "Dimina Studio",
    checksums: { [bundleChecksumKey]: calculateNativeChecksum(contents), [otherChecksumKey]: "otherChecksum" },
  };
  await mkdir(join(appDirectory, "out/vs/workbench"), { recursive: true });
  await writeFile(bundlePath, contents);
  await writeFile(productPath, `${JSON.stringify(originalProduct, null, 2)}\n`);
  return { appDirectory, bundlePath, adapterPath, productPath, originalProduct };
}

test("packaging changes exactly the locked seams and authenticates the preceding startup-layout stage", async (testContext) => {
  assert.deepEqual(simulatorDockPatches.map(({ name, original }) => ({ name, original })), lockedSeams);
  const fixture = await createBundleFixture(testContext);
  const startupReceipt = await packageStartupLayout(fixture.appDirectory);
  const priorStage = await readFile(fixture.bundlePath, "utf8");
  const receipt = await packageSimulatorDock(repositoryDirectory, fixture.appDirectory);
  const packagedBundle = await readFile(fixture.bundlePath, "utf8");
  const adapter = await readFile(fixture.adapterPath, "utf8");
  const packagedProduct = JSON.parse(await readFile(fixture.productPath, "utf8"));
  const expectedBundle = adapterImport + simulatorDockPatches.reduce((contents, patch) => contents.replace(patch.original, patch.replacement), priorStage);
  assert.equal(packagedBundle, expectedBundle, "Bytes outside the reviewed seams and adapter import must stay unchanged.");
  assert.equal(adapter, await readFile(join(repositoryDirectory, "packages/workbench-layout/src/simulator-dock.mjs"), "utf8"));
  for (const patch of simulatorDockPatches) {
    assert.equal(packagedBundle.split(patch.replacement).length - 1, 1, patch.name);
  }
  assert.deepEqual(receipt, {
    schemaVersion: 1, bundle: bundleRelativePath, adapter: adapterFilename,
    upstreamSha256: calculateDigest(priorStage), bundleSha256: calculateDigest(packagedBundle), adapterSha256: calculateDigest(adapter),
    originalChecksum: fixture.originalProduct.checksums[bundleChecksumKey],
    upstreamProductSha256: calculateDigest(JSON.stringify(fixture.originalProduct)),
    productSha256: calculateDigest(JSON.stringify(packagedProduct)),
    seams: lockedSeams.map((seam) => seam.name),
  });
  const verifiedPriorStage = await verifySimulatorDock(fixture.appDirectory, receipt);
  assert.equal(verifiedPriorStage, priorStage);
  await verifyStartupLayout(fixture.appDirectory, startupReceipt, verifiedPriorStage);
  await assert.rejects(verifyStartupLayout(fixture.appDirectory, startupReceipt), /integrity check failed/);
  assert.equal(await readFile(fixture.bundlePath, "utf8"), packagedBundle, "Verification must not undo the packaged stages on disk.");
});

test("an existing four-seam installation remains verifiable for upgrade without accepting partial layouts or tampering", async (testContext) => {
  const fixture = await createBundleFixture(testContext);
  const bundle = adapterImport + previousSimulatorDockPatches.reduce((contents, patch) => contents.replace(patch.original, patch.replacement), upstreamBundleFixture);
  const adapter = "// Prior adapter bytes in an integrity-only fixture.\n";
  const product = structuredClone(fixture.originalProduct);
  product.checksums[bundleChecksumKey] = calculateNativeChecksum(bundle);
  product.checksums[adapterChecksumKey] = calculateNativeChecksum(adapter);
  await writeFile(fixture.bundlePath, bundle);
  await writeFile(fixture.adapterPath, adapter);
  await writeFile(fixture.productPath, JSON.stringify(product));
  const receipt = {
    schemaVersion: 1, bundle: bundleRelativePath, adapter: adapterFilename,
    upstreamSha256: calculateDigest(upstreamBundleFixture), bundleSha256: calculateDigest(bundle), adapterSha256: calculateDigest(adapter),
    originalChecksum: fixture.originalProduct.checksums[bundleChecksumKey],
    upstreamProductSha256: calculateDigest(JSON.stringify(fixture.originalProduct)), productSha256: calculateDigest(JSON.stringify(product)),
    seams: previousSimulatorDockPatches.map((patch) => patch.name),
  };
  assert.equal(await verifySimulatorDock(fixture.appDirectory, receipt), upstreamBundleFixture);
  await assert.rejects(verifySimulatorDock(fixture.appDirectory, { ...receipt, seams: receipt.seams.slice(1) }), /Invalid simulator dock receipt/);
  await writeFile(fixture.adapterPath, `${adapter}// tampered\n`);
  await assert.rejects(verifySimulatorDock(fixture.appDirectory, receipt), /integrity check failed/);
});

test("verification rejects bundle or adapter tampering, invalid receipts and a falsely authenticated prior stage", async (testContext) => {
  const fixture = await createBundleFixture(testContext);
  const receipt = await packageSimulatorDock(repositoryDirectory, fixture.appDirectory);
  const packagedBundle = await readFile(fixture.bundlePath, "utf8");
  const adapter = await readFile(fixture.adapterPath, "utf8");
  await writeFile(fixture.bundlePath, `${packagedBundle}\n// tampered bundle\n`);
  await assert.rejects(verifySimulatorDock(fixture.appDirectory, receipt), /Simulator dock integrity check failed/);
  await writeFile(fixture.bundlePath, packagedBundle);
  await writeFile(fixture.adapterPath, `${adapter}\n// tampered adapter\n`);
  await assert.rejects(verifySimulatorDock(fixture.appDirectory, receipt), /Simulator dock integrity check failed/);
  await writeFile(fixture.adapterPath, adapter);
  for (const invalidReceipt of [null, { ...receipt, schemaVersion: 2 }, { ...receipt, bundle: "../escape.js" },
    { ...receipt, adapter: "../escape.mjs" }, { ...receipt, seams: [...receipt.seams].reverse() }]) {
    await assert.rejects(verifySimulatorDock(fixture.appDirectory, invalidReceipt), /Invalid simulator dock receipt/);
  }
  await assert.rejects(verifySimulatorDock(fixture.appDirectory, { ...receipt, upstreamSha256: "0".repeat(64) }), /upstream integrity check failed/);
  const missingImport = packagedBundle.replace(adapterImport, "");
  await writeFile(fixture.bundlePath, missingImport);
  // Keep earlier digest gates consistent so this still exercises the import seam.
  const missingImportProduct = JSON.parse(await readFile(fixture.productPath, "utf8"));
  missingImportProduct.checksums[bundleChecksumKey] = calculateNativeChecksum(missingImport);
  await writeFile(fixture.productPath, JSON.stringify(missingImportProduct));
  await assert.rejects(verifySimulatorDock(fixture.appDirectory, {
    ...receipt, bundleSha256: calculateDigest(missingImport), productSha256: calculateDigest(JSON.stringify(missingImportProduct)),
  }), /seam changed \(adapter-import\)/);
});

test("packaging updates only the two native SHA-256 base64 checksums and reversibly authenticates the original product", async (testContext) => {
  const fixture = await createBundleFixture(testContext);
  const receipt = await packageSimulatorDock(repositoryDirectory, fixture.appDirectory);
  const bundleBytes = await readFile(fixture.bundlePath);
  const adapterBytes = await readFile(fixture.adapterPath);
  const productContents = await readFile(fixture.productPath, "utf8");
  const product = JSON.parse(productContents);
  for (const [checksumKey, contents] of [[bundleChecksumKey, bundleBytes], [adapterChecksumKey, adapterBytes]]) {
    assert.equal(product.checksums[checksumKey], calculateNativeChecksum(contents), checksumKey);
    assert.match(product.checksums[checksumKey], /^[A-Za-z0-9+/]{43}$/, "Native checksums use base64 without '=' padding, not hex or base64url.");
  }
  assert.deepEqual(product, {
    ...fixture.originalProduct,
    checksums: {
      ...fixture.originalProduct.checksums,
      [bundleChecksumKey]: calculateNativeChecksum(bundleBytes),
      [adapterChecksumKey]: calculateNativeChecksum(adapterBytes),
    },
  }, "Unrelated product fields and checksum entries must survive packaging unchanged.");
  assert.equal(product.checksums[otherChecksumKey], "otherChecksum");
  const restoredProduct = structuredClone(product);
  restoredProduct.checksums[bundleChecksumKey] = receipt.originalChecksum;
  delete restoredProduct.checksums[adapterChecksumKey];
  assert.deepEqual(restoredProduct, fixture.originalProduct);
  assert.equal(calculateDigest(JSON.stringify(restoredProduct)), receipt.upstreamProductSha256);
  assert.equal(await verifySimulatorDock(fixture.appDirectory, receipt), upstreamBundleFixture);
  assert.equal(await readFile(fixture.productPath, "utf8"), productContents, "Inverse verification must not restore the original product on disk.");
});

test("verification rejects product tampering and checks the native checksums and reconstructed original product independently", async (testContext) => {
  const fixture = await createBundleFixture(testContext);
  const receipt = await packageSimulatorDock(repositoryDirectory, fixture.appDirectory);
  const productContents = await readFile(fixture.productPath, "utf8");
  const packagedProduct = JSON.parse(productContents);
  const tamperingCases = [
    {
      description: "unrelated product metadata",
      mutate(product) { product.nameLong = "Tampered Studio"; },
      expectedAfterResigning: /Simulator dock upstream product integrity check failed/,
    },
    {
      description: "unrelated native checksum",
      mutate(product) { product.checksums[otherChecksumKey] = "tamperedChecksum"; },
      expectedAfterResigning: /Simulator dock upstream product integrity check failed/,
    },
    {
      description: "native bundle checksum",
      mutate(product) { product.checksums[bundleChecksumKey] = "tamperedChecksum"; },
      expectedAfterResigning: /Simulator dock product checksum integrity check failed/,
    },
    {
      description: "native adapter checksum",
      mutate(product) { product.checksums[adapterChecksumKey] = "tamperedChecksum"; },
      expectedAfterResigning: /Simulator dock product checksum integrity check failed/,
    },
  ];
  for (const tampering of tamperingCases) {
    const product = structuredClone(packagedProduct);
    tampering.mutate(product);
    await writeFile(fixture.productPath, JSON.stringify(product));
    await assert.rejects(verifySimulatorDock(fixture.appDirectory, receipt), /Simulator dock product checksum integrity check failed/, tampering.description);
    await assert.rejects(verifySimulatorDock(fixture.appDirectory, {
      ...receipt, productSha256: calculateDigest(JSON.stringify(product)),
    }), tampering.expectedAfterResigning, `${tampering.description}: a forged current product digest must not bypass the other checks.`);
  }
  await writeFile(fixture.productPath, productContents);
  for (const alteredReceipt of [
    { ...receipt, originalChecksum: "notTheOriginalChecksum" },
    { ...receipt, upstreamProductSha256: "0".repeat(64) },
  ]) {
    await assert.rejects(verifySimulatorDock(fixture.appDirectory, alteredReceipt), /Simulator dock upstream product integrity check failed/);
  }
});

test("zero or multiple matches for any seam fail before rewriting the bundle or creating its adapter", async (testContext) => {
  for (const seam of lockedSeams) {
    for (const replacement of [`// Missing ${seam.name}`, `${seam.original}\n${seam.original}`]) {
      const changedBundle = upstreamBundleFixture.replace(seam.original, replacement);
      const fixture = await createBundleFixture(testContext, changedBundle);
      const productContents = await readFile(fixture.productPath, "utf8");
      await assert.rejects(packageSimulatorDock(repositoryDirectory, fixture.appDirectory), new RegExp(`seam changed \\(${seam.name}\\)`));
      assert.equal(await readFile(fixture.bundlePath, "utf8"), changedBundle, `${seam.name}: earlier seams must not be partially written.`);
      assert.equal(await readFile(fixture.productPath, "utf8"), productContents, "A failed seam check must not rewrite native checksums.");
      await assert.rejects(readFile(fixture.adapterPath), { code: "ENOENT" }, "A failed seam check must not leave a partial adapter.");
    }
  }
});
