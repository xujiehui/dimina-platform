import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import {
  parseInspectorCommand,
  parseInspectorSnapshot,
  type InspectorSnapshot,
} from "../packages/contracts/src/preview-inspector.js";

type MockListener = (event: unknown) => void;

class MockEventTarget {
  listeners = new Map<string, Set<MockListener>>();

  addEventListener(type: string, listener: MockListener): void {
    const listeners = this.listeners.get(type) ?? new Set<MockListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: MockListener): void {
    this.listeners.get(type)?.delete(listener);
    if (!this.listeners.get(type)?.size) this.listeners.delete(type);
  }

  dispatch(type: string, event: unknown): void {
    for (const listener of [...this.listeners.get(type) ?? []]) listener(event);
  }
}

class MockStyle {
  declarations = new Map<string, string>();
  priorities = new Map<string, string>();
  cssText = "";
  display = "block";
  visibility = "visible";
  opacity = "1";
  left = "";
  top = "";
  width = "";
  height = "";

  constructor(properties: Record<string, string> = {}) {
    this.declarations = new Map(Object.entries(properties));
  }

  get length(): number { return this.declarations.size; }
  item(index: number): string { return [...this.declarations.keys()][index] ?? ""; }
  getPropertyValue(name: string): string { return this.declarations.get(name) ?? ""; }
  getPropertyPriority(name: string): string { return this.priorities.get(name) ?? ""; }
}

class MockNode extends MockEventTarget {
  parentNode: MockNode | null = null;
  childNodes: MockNode[] = [];
  nodeValue: string | null = null;

  constructor(public nodeType: number, public ownerDocument: MockDocument | null = null) { super(); }

  get firstChild(): MockNode | null { return this.childNodes[0] ?? null; }
  get children(): MockElement[] { return this.childNodes.filter((child): child is MockElement => child.nodeType === 1); }
  get firstElementChild(): MockElement | null { return this.children[0] ?? null; }
  get parentElement(): MockElement | null { return this.parentNode?.nodeType === 1 ? this.parentNode as MockElement : null; }
  get nextSibling(): MockNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get nextElementSibling(): MockElement | null {
    let sibling = this.nextSibling;
    while (sibling && sibling.nodeType !== 1) sibling = sibling.nextSibling;
    return sibling as MockElement | null;
  }
  get isConnected(): boolean {
    if (this.nodeType === 9) return true;
    if (this.nodeType === 11) return (this as unknown as MockShadowRoot).host.isConnected;
    return this.parentNode?.isConnected ?? false;
  }

  appendChild<TNode extends MockNode>(child: TNode): TNode {
    child.remove();
    this.childNodes.push(child);
    child.parentNode = this;
    return child;
  }

  remove(): void {
    if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((child) => child !== this);
    this.parentNode = null;
  }

  contains(candidate: MockNode): boolean {
    let ancestor: MockNode | null = candidate;
    while (ancestor) {
      if (ancestor === this) return true;
      ancestor = ancestor.parentNode;
    }
    return false;
  }

  getRootNode(): MockNode {
    let root: MockNode = this;
    while (root.parentNode) root = root.parentNode;
    return root;
  }
}

class MockElement extends MockNode {
  attributeValues = new Map<string, string>();
  style = new MockStyle();
  computedStyle: MockStyle | undefined;
  shadowRoot: MockShadowRoot | null = null;
  contentDocument: MockDocument | null = null;
  sheet: unknown = null;
  matchesCalls = 0;
  bounds = { left: 0, top: 0, right: 300, bottom: 600, width: 300, height: 600 };

  constructor(public localName: string, document: MockDocument) { super(1, document); }

  get attributes(): { length: number; item: (index: number) => { name: string; value: string } | null } {
    return {
      length: this.attributeValues.size,
      item: (index) => {
        const attribute = [...this.attributeValues][index];
        return attribute ? { name: attribute[0], value: attribute[1] } : null;
      },
    };
  }

  setAttribute(name: string, value: string): void { this.attributeValues.set(name, value); }
  hasAttribute(name: string): boolean { return this.attributeValues.has(name); }
  getAttribute(name: string): string | null { return this.attributeValues.get(name) ?? null; }
  getBoundingClientRect(): typeof this.bounds { return this.bounds; }
  matches(selector: string): boolean {
    this.matchesCalls += 1;
    if (selector === "*") return true;
    if (selector.startsWith(".")) return (this.getAttribute("class") ?? "").split(/\s+/).includes(selector.slice(1));
    if (selector.startsWith("#")) return this.getAttribute("id") === selector.slice(1);
    return selector === this.localName;
  }

  querySelectorAll(selector: string): MockElement[] {
    const matches: MockElement[] = [];
    function visit(parent: MockNode): void {
      for (const child of parent.children) {
        if (selector === "iframe.dimina-native-webview__window" && child.localName === "iframe" &&
            (child.getAttribute("class") ?? "").split(/\s+/).includes("dimina-native-webview__window")) matches.push(child);
        visit(child);
      }
    }
    visit(this);
    return matches;
  }
}

class MockShadowRoot extends MockNode {
  adoptedStyleSheets: unknown[] = [];
  constructor(public host: MockElement, document: MockDocument) { super(11, document); }
}

class MockDocument extends MockNode {
  documentElement: MockElement;
  body: MockElement;
  styleSheets: unknown[] = [];
  adoptedStyleSheets: unknown[] = [];
  foreground: MockElement | null = null;
  defaultView = {
    innerWidth: 1_000,
    innerHeight: 1_000,
    getComputedStyle: (element: MockElement) => element.computedStyle ?? element.style,
    matchMedia: (condition: string) => ({ matches: condition !== "never" }),
    CSS: { supports: (condition: string) => condition !== "never" },
  };

  constructor() {
    super(9);
    this.documentElement = this.appendChild(new MockElement("html", this));
    this.body = this.documentElement.appendChild(new MockElement("body", this));
  }

  createElement(name: string): MockElement { return new MockElement(name, this); }
  elementFromPoint(): MockElement | null { return this.foreground; }
  appendElement(parent: MockNode, name: string, text?: string): MockElement {
    const element = parent.appendChild(this.createElement(name));
    if (text !== undefined) {
      const textNode = new MockNode(3, this);
      textNode.nodeValue = text;
      element.appendChild(textNode);
    }
    return element;
  }
}

interface MockMutation {
  type: string;
  target: MockNode;
  addedNodes: MockNode[];
  removedNodes: MockNode[];
}

const bundledInspector = build({
  entryPoints: ["packages/preview-host/src/inspector.ts"], bundle: true, write: false,
  platform: "browser", format: "cjs", target: "es2022",
});

async function createInspectorHarness() {
  const hostDocument = new MockDocument();
  const mount = hostDocument.appendElement(hostDocument.body, "div");
  const pageDocument = new MockDocument();
  const frame = hostDocument.appendElement(mount, "iframe");
  frame.setAttribute("class", "dimina-native-webview__window");
  frame.contentDocument = pageDocument;
  hostDocument.foreground = frame;
  const messages: { kind: string; sessionId: string; buildId: string; snapshot: InspectorSnapshot }[] = [];
  const parent = {
    postMessage: (message: unknown, targetOrigin: string) => {
      assert.equal(targetOrigin, "*");
      const envelope = JSON.parse(JSON.stringify(message)) as typeof messages[number];
      assert.deepEqual(Object.keys(envelope).sort(), ["buildId", "kind", "sessionId", "snapshot"]);
      assert.ok(parseInspectorSnapshot(envelope.snapshot), "Every transmitted snapshot must pass the shared projection parser.");
      messages.push(envelope);
    },
  };
  const previewWindow = Object.assign(new MockEventTarget(), { parent });
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let nextTimerId = 1;
  const observers: MockMutationObserver[] = [];
  class MockMutationObserver {
    targets = new Map<MockNode, { subtree?: boolean }>();
    constructor(public callback: (mutations: MockMutation[]) => void) { observers.push(this); }
    observe(target: MockNode, options: { subtree?: boolean }): void { this.targets.set(target, options); }
    disconnect(): void { this.targets.clear(); }
  }
  const inspectorModule = { exports: {} as {
    installPreviewInspector: (options: { mount: HTMLElement; sessionId: string; buildId: string }) => () => void;
  } };
  runInNewContext((await bundledInspector).outputFiles[0].text, {
    module: inspectorModule, exports: inspectorModule.exports, window: previewWindow,
    MutationObserver: MockMutationObserver,
    setTimeout: (callback: () => void, delay: number) => {
      const timerId = nextTimerId++;
      timers.set(timerId, { callback, delay });
      return timerId;
    },
    clearTimeout: (timerId: number) => timers.delete(timerId),
    // No Element/HTMLElement globals: iframe and shadow nodes must not rely on host-realm instanceof.
  });
  const dispose = inspectorModule.exports.installPreviewInspector({ mount: mount as unknown as HTMLElement, sessionId: "session-one", buildId: "build-one" });
  function sendRaw(data: unknown, source: unknown = parent): void {
    previewWindow.dispatch("message", { type: "message", source, data });
  }
  function send(command: unknown, overrides: Record<string, unknown> = {}, source: unknown = parent): void {
    sendRaw({ kind: "dimina.preview.inspect", sessionId: "session-one", buildId: "build-one", command, ...overrides }, source);
  }
  function snapshot(): InspectorSnapshot {
    assert.ok(messages.length > 0);
    return messages.at(-1)!.snapshot;
  }
  function notify(target: MockNode, mutation: Partial<MockMutation> = {}): void {
    const record = { type: "childList", target, addedNodes: [], removedNodes: [], ...mutation };
    for (const observer of observers) {
      if ([...observer.targets].some(([root, options]) => root === target || options.subtree && root.contains(target))) {
        observer.callback([record]);
      }
    }
  }
  function flushTimers(): void {
    for (const [timerId, timer] of [...timers]) {
      timers.delete(timerId);
      timer.callback();
    }
  }
  function overlay(document = pageDocument): MockElement | undefined {
    return document.documentElement.children.find((element) => element.hasAttribute("data-dimina-preview-inspector-overlay"));
  }
  return { hostDocument, mount, pageDocument, frame, parent, previewWindow, messages, observers, timers, send, sendRaw, snapshot, notify, flushTimers, overlay, dispose };
}

function mockRules(rules: unknown[]) {
  return { length: rules.length, item: (index: number) => rules[index] ?? null };
}

function mockSheet(rules: unknown[]) {
  return { disabled: false, media: { mediaText: "" }, cssRules: mockRules(rules) };
}

function mockStyleRule(selector: string, properties: Record<string, string> = { color: "blue" }) {
  return { type: 1, selectorText: selector, style: new MockStyle(properties) };
}

function mockPointerEvent(type: string, path: MockNode[], key?: string) {
  return {
    type, key, prevented: false, stopped: false, stoppedImmediately: false,
    composedPath: () => path,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
    stopImmediatePropagation() { this.stoppedImmediately = true; },
  };
}

function snapshotTextLength(snapshot: InspectorSnapshot): number {
  const propertyLength = (properties: { name: string; value: string }[]) => properties.reduce((length, property) => length + property.name.length + property.value.length, 0);
  const treeLength = snapshot.nodes.reduce((length, node) => length + node.name.length + node.text.length + propertyLength(node.attributes), 0);
  const detailLength = snapshot.details ? snapshot.details.styles.reduce((length, rule) => length + rule.selector.length + propertyLength(rule.properties), 0) +
    propertyLength(snapshot.details.computed) + propertyLength(snapshot.details.dataset) : 0;
  return treeLength + detailLength + snapshot.message.length;
}

test("inspector accepts only exact parent/session/build commands and remains idle before activation", async (context) => {
  const harness = await createInspectorHarness();
  context.after(harness.dispose);
  const invalidCommands = [
    null, [], "refresh", { action: "eval", expression: "window.secret" }, { action: "refresh", execute: "anything" },
    { action: "select", nodeId: 1 }, { action: "select", revision: -1, nodeId: 1 },
    { action: "select", revision: 1, nodeId: 1.5 }, { action: "select", revision: NaN, nodeId: 1 },
    { action: "select", revision: 1, nodeId: Number.MAX_SAFE_INTEGER + 1 },
    { action: "select", revision: 1, nodeId: 1, style: "display:none" },
  ];
  for (const command of invalidCommands) {
    assert.equal(parseInspectorCommand(command), undefined);
    harness.send(command);
  }
  harness.send({ action: "refresh" }, {}, {});
  harness.send({ action: "refresh" }, { sessionId: "different-session" });
  harness.send({ action: "refresh" }, { buildId: "older-build" });
  harness.send({ action: "refresh" }, { kind: "dimina.preview.console" });
  harness.send({ action: "refresh" }, { execute: "anything" });
  for (const data of [null, [], "refresh"]) harness.sendRaw(data);
  assert.equal(harness.messages.length, 0);
  assert.equal(harness.observers.length, 0);
  assert.equal(harness.timers.size, 0);
  harness.pageDocument.appendElement(harness.pageDocument.body, "dd-view", "Authorized page");
  harness.send({ action: "refresh" });
  assert.equal(harness.messages.length, 1);
  assert.equal(harness.snapshot().revision, 1);
  assert.equal(harness.snapshot().nodes[0].name, "dd-view");
  assert.equal(harness.messages[0].kind, "dimina.preview.inspector");
  assert.equal(harness.messages[0].sessionId, "session-one");
  assert.equal(harness.messages[0].buildId, "build-one");
});

test("inspector exposes only the visible foreground frame body and open shadow DOM, not host or overlays", async (context) => {
  const harness = await createInspectorHarness();
  context.after(harness.dispose);
  harness.hostDocument.appendElement(harness.mount, "div", "HOST PRIVATE STATUS");
  const background = new MockDocument();
  background.appendElement(background.body, "private-background", "BACKGROUND PRIVATE STATE");
  const backgroundFrame = harness.hostDocument.appendElement(harness.mount, "iframe");
  backgroundFrame.setAttribute("class", "dimina-native-webview__window");
  backgroundFrame.contentDocument = background;
  const hiddenFrame = harness.hostDocument.appendElement(harness.mount, "iframe");
  hiddenFrame.setAttribute("class", "dimina-native-webview__window");
  hiddenFrame.style.display = "none";
  Object.defineProperty(hiddenFrame, "contentDocument", { get: () => { throw new Error("A hidden frame must not be read"); } });
  const root = harness.pageDocument.appendElement(harness.pageDocument.body, "dd-view", "Visible text");
  for (const ignoredName of ["script", "style", "link", "debug-overlay"]) {
    const ignored = harness.pageDocument.appendElement(root, ignoredName, "DO NOT DISPLAY");
    harness.pageDocument.appendElement(ignored, "private-overlay-child");
  }
  const debugPanel = harness.pageDocument.appendElement(root, "div");
  debugPanel.setAttribute("id", "dimina-debug-overlay");
  const shadowHost = harness.pageDocument.appendElement(root, "dd-custom");
  shadowHost.shadowRoot = new MockShadowRoot(shadowHost, harness.pageDocument);
  const shadowChild = harness.pageDocument.appendElement(shadowHost.shadowRoot, "button", "Shadow button");
  shadowChild.setAttribute("data-record-id", "42");
  harness.send({ action: "refresh" });
  const snapshot = harness.snapshot();
  assert.deepEqual(snapshot.nodes.map((node) => node.name), ["dd-view", "dd-custom", "button"]);
  assert.deepEqual(snapshot.nodes.map((node) => node.parentId), [null, 1, 2]);
  assert.equal(snapshot.nodes[0].text, "Visible text");
  assert.equal(snapshot.selectedNodeId, 1);
  assert.match(snapshot.message, /Rendered DOM, not a WXML source AST/);
  assert.doesNotMatch(JSON.stringify(snapshot), /HOST PRIVATE|BACKGROUND PRIVATE|DO NOT DISPLAY/);
  harness.send({ action: "select", revision: snapshot.revision, nodeId: 3 });
  assert.deepEqual(harness.snapshot().details?.dataset, [{ name: "data-record-id", value: "42" }]);
});

test("inspector bounds tree count, depth, attributes and total text using contract-valid projections", async (context) => {
  const harness = await createInspectorHarness();
  context.after(harness.dispose);
  for (let nodeIndex = 0; nodeIndex < 260; nodeIndex += 1) harness.pageDocument.appendElement(harness.pageDocument.body, "dd-view");
  harness.send({ action: "refresh" });
  assert.equal(harness.snapshot().nodes.length, 250);
  assert.equal(harness.snapshot().truncated, true);
  for (const element of [...harness.pageDocument.body.children]) element.remove();
  let parent = harness.pageDocument.body;
  for (let depth = 0; depth < 30; depth += 1) parent = harness.pageDocument.appendElement(parent, "dd-view");
  harness.send({ action: "refresh" });
  assert.equal(harness.snapshot().nodes.length, 20);
  assert.equal(harness.snapshot().truncated, true);
  for (const element of [...harness.pageDocument.body.children]) element.remove();
  for (let nodeIndex = 0; nodeIndex < 250; nodeIndex += 1) {
    const element = harness.pageDocument.appendElement(harness.pageDocument.body, "dd-text", "t".repeat(5_000));
    for (let attributeIndex = 0; attributeIndex < 20; attributeIndex += 1) element.setAttribute(`data-${attributeIndex}-${"n".repeat(300)}`, "v".repeat(5_000));
  }
  harness.send({ action: "refresh" });
  const snapshot = harness.snapshot();
  assert.ok(snapshot.nodes.length <= 250);
  assert.ok(snapshot.nodes.every((node) => node.text.length <= 300 && node.attributes.length <= 12 &&
    node.attributes.every((attribute) => attribute.name.length <= 200 && attribute.value.length <= 1_000)));
  assert.ok(snapshotTextLength(snapshot) <= 160_000);
  assert.equal(snapshot.truncated, true);
  assert.ok(parseInspectorSnapshot(snapshot));
});

test("inspector rejects expired revisions and disconnected/reparented elements without selecting reused IDs", async (context) => {
  const harness = await createInspectorHarness();
  context.after(harness.dispose);
  const root = harness.pageDocument.appendElement(harness.pageDocument.body, "dd-view");
  const original = harness.pageDocument.appendElement(root, "button", "Original");
  harness.send({ action: "refresh" });
  const originalRevision = harness.snapshot().revision;
  harness.send({ action: "select", revision: originalRevision, nodeId: 2 });
  assert.equal(harness.snapshot().selectedNodeId, 2);
  original.remove();
  const replacement = harness.pageDocument.appendElement(root, "span", "Replacement");
  harness.send({ action: "select", revision: originalRevision, nodeId: 2 });
  assert.equal(harness.snapshot().revision, originalRevision + 1);
  assert.equal(harness.snapshot().selectedNodeId, null);
  assert.match(harness.snapshot().message, /selection expired/);
  assert.equal(harness.snapshot().nodes[1].name, "span");
  harness.send({ action: "select", revision: harness.snapshot().revision, nodeId: 2 });
  assert.equal(harness.snapshot().selectedNodeId, 2);
  harness.send({ action: "select", revision: originalRevision, nodeId: 2 });
  assert.equal(harness.snapshot().selectedNodeId, null);
  const latestRevision = harness.snapshot().revision;
  harness.pageDocument.documentElement.appendChild(replacement);
  harness.send({ action: "select", revision: latestRevision, nodeId: 2 });
  assert.equal(harness.snapshot().selectedNodeId, null);
  assert.equal(harness.snapshot().nodes.length, 1);
});

test("inspector reads bounded inline/matched styles, computed values and data attributes without component access", async (context) => {
  const harness = await createInspectorHarness();
  context.after(harness.dispose);
  const element = harness.pageDocument.appendElement(harness.pageDocument.body, "dd-view");
  element.setAttribute("class", "target");
  element.setAttribute("title", "not a dataset entry");
  for (let attributeIndex = 0; attributeIndex < 60; attributeIndex += 1) element.setAttribute(`data-entry-${attributeIndex}`, "dataset-value");
  for (let propertyIndex = 0; propertyIndex < 50; propertyIndex += 1) element.style.declarations.set(`--property-${propertyIndex}`, "v".repeat(1_500));
  element.style.priorities.set("--property-0", "important");
  element.computedStyle = new MockStyle({ display: "flex", color: "rgb(0, 0, 255)" });
  Object.defineProperty(element, "dataset", { get: () => { throw new Error("Do not read a JavaScript dataset object"); } });
  Object.defineProperty(element, "__vue__", { get: () => { throw new Error("Do not inspect component instances"); } });
  harness.pageDocument.styleSheets.push(mockSheet([
    { type: 4, conditionText: "never", cssRules: mockRules([mockStyleRule(".target", { color: "hidden-media" })]) },
    mockStyleRule(".not-matched"),
    ...Array.from({ length: 45 }, () => mockStyleRule(".target")),
  ]));
  harness.send({ action: "refresh" });
  const snapshot = harness.snapshot();
  assert.ok(snapshot.details);
  assert.equal(snapshot.details.styles.length, 30);
  assert.equal(snapshot.details.styles[0].selector, "element.style");
  assert.equal(snapshot.details.styles[0].properties.length, 40);
  assert.ok(snapshot.details.styles.every((rule) => rule.properties.length <= 40 && rule.properties.every((property) => property.value.length <= 1_000)));
  assert.ok(snapshot.details.computed.length <= 100);
  assert.ok(snapshot.details.computed.some((property) => property.name === "display" && property.value === "flex"));
  assert.equal(snapshot.details.dataset.length, 40);
  assert.ok(snapshot.details.dataset.every((property) => property.name.startsWith("data-entry-")));
  assert.doesNotMatch(JSON.stringify(snapshot.details), /hidden-media|not a dataset entry|sourcePath|sourceLink/);
  assert.equal(snapshot.truncated, true);
  assert.ok(snapshotTextLength(snapshot) <= 160_000);
});

test("inspector caps stylesheet scanning and safely omits inaccessible CSSOM", async (context) => {
  const harness = await createInspectorHarness();
  context.after(harness.dispose);
  const element = harness.pageDocument.appendElement(harness.pageDocument.body, "div");
  harness.pageDocument.styleSheets.push({ get cssRules() { throw new Error("SecurityError"); } });
  harness.pageDocument.styleSheets.push(mockSheet(Array.from({ length: 5_000 }, () => mockStyleRule(".not-matched"))));
  harness.send({ action: "refresh" });
  assert.equal(element.matchesCalls, 2_000);
  assert.equal(harness.snapshot().truncated, true);
  assert.equal(harness.snapshot().details?.styles.length, 0);
  assert.ok(parseInspectorSnapshot(harness.snapshot()));
});

test("inspector picking uses composedPath and an independent overlay while suppressing activation side effects", async (context) => {
  const harness = await createInspectorHarness();
  context.after(harness.dispose);
  const shadowHost = harness.pageDocument.appendElement(harness.pageDocument.body, "dd-custom");
  const shadowRoot = new MockShadowRoot(shadowHost, harness.pageDocument);
  shadowHost.shadowRoot = shadowRoot;
  const button = harness.pageDocument.appendElement(shadowRoot, "button", "Pick me");
  button.style.declarations.set("color", "green");
  button.bounds = { left: 11, top: 22, width: 100, height: 40, right: 111, bottom: 62 };
  const originalStyle = JSON.stringify([...button.style.declarations]);
  harness.send({ action: "pick" });
  assert.equal(harness.snapshot().picking, true);
  assert.equal(harness.pageDocument.listeners.has("pointerdown"), true);
  assert.equal(shadowRoot.listeners.has("pointerdown"), true);
  assert.equal(harness.hostDocument.listeners.size, 0);
  const pointerPath = [button, shadowRoot, shadowHost, harness.pageDocument.body, harness.pageDocument];
  const movement = mockPointerEvent("mousemove", pointerPath);
  harness.pageDocument.dispatch("mousemove", movement);
  shadowRoot.dispatch("mousemove", movement);
  assert.equal(harness.overlay()?.style.left, "11px");
  assert.equal(harness.overlay()?.style.width, "100px");
  assert.match(harness.overlay()?.style.cssText ?? "", /pointer-events:none/);
  assert.equal(movement.prevented, false);
  assert.equal(JSON.stringify([...button.style.declarations]), originalStyle);
  for (const eventName of ["pointerdown", "mousedown", "touchstart"]) {
    const activation = mockPointerEvent(eventName, pointerPath);
    harness.pageDocument.dispatch(eventName, activation);
    assert.equal(activation.prevented, true, "Inspection must prevent focus or touch activation before the selecting click.");
    assert.equal(activation.stoppedImmediately, true);
    assert.equal(harness.snapshot().picking, true);
  }
  const click = mockPointerEvent("click", pointerPath);
  harness.pageDocument.dispatch("click", click);
  shadowRoot.dispatch("click", click);
  assert.equal(click.prevented, true);
  assert.equal(click.stopped, true);
  assert.equal(click.stoppedImmediately, true);
  assert.equal(harness.snapshot().selectedNodeId, 2);
  assert.equal(harness.snapshot().picking, false);
  assert.equal(harness.overlay(), undefined);
  assert.equal(harness.pageDocument.listeners.size, 0);
  assert.equal(shadowRoot.listeners.size, 0);
  const normalClick = mockPointerEvent("click", pointerPath);
  harness.pageDocument.dispatch("click", normalClick);
  assert.equal(normalClick.prevented, false);
  assert.equal(JSON.stringify([...button.style.declarations]), originalStyle);
});

test("inspector stops picking on Escape/document replacement and cleans listeners, overlays, observers and timers", async () => {
  const harness = await createInspectorHarness();
  harness.pageDocument.appendElement(harness.pageDocument.body, "button");
  harness.send({ action: "pick" });
  const escape = mockPointerEvent("keydown", [], "Escape");
  harness.pageDocument.dispatch("keydown", escape);
  assert.equal(escape.prevented, true);
  assert.equal(harness.snapshot().picking, false);
  assert.equal(harness.overlay(), undefined);
  harness.send({ action: "pick" });
  const previousRevision = harness.snapshot().revision;
  const replacementDocument = new MockDocument();
  replacementDocument.appendElement(replacementDocument.body, "new-page", "New document");
  harness.frame.contentDocument = replacementDocument;
  harness.frame.dispatch("load", { type: "load" });
  assert.equal(harness.pageDocument.listeners.size, 0);
  assert.equal(harness.overlay(), undefined);
  assert.equal(harness.timers.size, 1);
  harness.send({ action: "select", revision: previousRevision, nodeId: 1 });
  assert.equal(harness.snapshot().nodes[0].name, "new-page");
  assert.equal(harness.snapshot().selectedNodeId, null);
  assert.equal(harness.snapshot().picking, false);
  harness.send({ action: "pick" });
  assert.equal(replacementDocument.listeners.has("pointerdown"), true);
  assert.ok(harness.overlay(replacementDocument));
  harness.notify(replacementDocument.body, { type: "attributes" });
  harness.dispose();
  harness.dispose();
  assert.equal(replacementDocument.listeners.size, 0);
  assert.equal(harness.frame.listeners.size, 0);
  assert.equal(harness.previewWindow.listeners.size, 0);
  assert.equal(harness.overlay(replacementDocument), undefined);
  assert.ok(harness.observers.every((observer) => observer.targets.size === 0));
  assert.equal(harness.timers.size, 0);
  const previousCount = harness.messages.length;
  harness.send({ action: "refresh" });
  assert.equal(harness.messages.length, previousCount);
});

test("inspector observes only after activation, throttles DOM refreshes at 500ms and ignores its own overlay mutations", async (context) => {
  const harness = await createInspectorHarness();
  context.after(harness.dispose);
  const root = harness.pageDocument.appendElement(harness.pageDocument.body, "dd-view");
  harness.notify(harness.pageDocument.body, { addedNodes: [root] });
  assert.equal(harness.observers.length, 0);
  assert.equal(harness.timers.size, 0);
  harness.send({ action: "refresh" });
  const previousCount = harness.messages.length;
  const child = harness.pageDocument.appendElement(root, "dd-text", "New text");
  for (let notificationIndex = 0; notificationIndex < 20; notificationIndex += 1) harness.notify(root, { addedNodes: [child] });
  assert.equal(harness.timers.size, 1);
  assert.equal([...harness.timers.values()][0].delay, 500);
  harness.flushTimers();
  assert.equal(harness.messages.length, previousCount + 1);
  assert.equal(harness.snapshot().nodes.length, 2);
  assert.equal(harness.timers.size, 0);
  harness.send({ action: "pick" });
  const overlay = harness.overlay();
  assert.ok(overlay);
  harness.notify(harness.pageDocument.documentElement, { addedNodes: [overlay] });
  assert.equal(harness.timers.size, 0, "Highlight insertion must not create a self-refresh loop.");
  harness.send({ action: "stop" });
  harness.notify(harness.pageDocument.documentElement, { removedNodes: [overlay] });
  assert.equal(harness.timers.size, 0);
  assert.equal(harness.snapshot().picking, false);
});

test("inspector reports an unavailable foreground page instead of exposing hidden documents", async (context) => {
  const harness = await createInspectorHarness();
  context.after(harness.dispose);
  harness.pageDocument.appendElement(harness.pageDocument.body, "private-node", "Hidden data");
  harness.frame.style.opacity = "0";
  harness.send({ action: "pick" });
  assert.deepEqual(harness.snapshot().nodes, []);
  assert.equal(harness.snapshot().picking, false);
  assert.equal(harness.snapshot().details, null);
  assert.match(harness.snapshot().message, /No visible foreground/);
  assert.equal(harness.pageDocument.listeners.size, 0);
  assert.equal(harness.overlay(), undefined);
});
