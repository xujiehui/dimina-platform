import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import type { DebuggerView } from "../apps/vscode-extension/src/debugger-view.js";
import { createRuntimeDebugState, type RuntimeDebugCommand, type RuntimeDebugState } from "../packages/contracts/src/runtime-debug.js";

const nativeRequire = createRequire(import.meta.url);
const debuggerBundle = build({
  entryPoints: ["apps/vscode-extension/src/debugger-view.ts"], bundle: true, write: false,
  platform: "node", format: "cjs", target: "node22", external: ["vscode"],
});

async function createViewFixture(context: TestContext) {
  let receive: (message: unknown) => void = () => undefined;
  let changeVisibility: () => void = () => undefined;
  let release: () => void = () => undefined;
  let deliverRuntime = true;
  const messages: { kind: string; nonce: string; state?: RuntimeDebugState }[] = [];
  const commands: { command: RuntimeDebugCommand; epoch: number }[] = [];
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let timerSequence = 0;
  const view = {
    visible: true,
    webview: {
      html: "", options: {},
      onDidReceiveMessage: (listener: typeof receive) => { receive = listener; return { dispose: () => undefined }; },
      postMessage: async (message: typeof messages[number]) => { messages.push(structuredClone(message)); return message.kind !== "runtime-debug.update" || deliverRuntime; },
    },
    onDidChangeVisibility: (listener: () => void) => { changeVisibility = listener; return { dispose: () => undefined }; },
    onDidDispose: (listener: () => void) => { release = listener; return { dispose: () => undefined }; },
    show: () => undefined,
  };
  const debuggerModule = { exports: {} as { DebuggerView: typeof DebuggerView } };
  runInNewContext((await debuggerBundle).outputFiles[0].text, {
    module: debuggerModule, exports: debuggerModule.exports,
    require: (specifier: string) => specifier === "vscode" ? {} : nativeRequire(specifier),
    setTimeout: (callback: () => void, delay: number) => { timers.set(++timerSequence, { callback, delay }); return timerSequence; },
    clearTimeout: (timer: number) => timers.delete(timer),
  });
  const debuggerView = new debuggerModule.exports.DebuggerView();
  debuggerView.onRuntimeCommand = (command, epoch) => commands.push({ command: structuredClone(command), epoch });
  debuggerView.resolveWebviewView(view as never);
  context.after(() => debuggerView.dispose());
  const nonce = /<script nonce="([a-f0-9]+)">/.exec(view.webview.html)![1]!;
  async function flush(): Promise<void> {
    for (const [identifier, timer] of [...timers]) { timers.delete(identifier); timer.callback(); }
    await Promise.resolve();
    await Promise.resolve();
  }
  return {
    debuggerView, view, nonce, timers, messages, commands, flush,
    receive: (message: unknown) => receive(message),
    ready: () => receive({ nonce, operation: "ui.ready" }),
    runtime: (command: unknown, epoch: number) => receive({ nonce, operation: "runtime-debug", command, epoch }),
    setVisible: (visible: boolean) => { view.visible = visible; changeVisibility(); },
    setDelivery: (delivered: boolean) => { deliverRuntime = delivered; },
    release: () => release(),
  };
}

test("runtime updates coalesce independently of logs, resynchronize, and dispose their timer", async (context) => {
  const fixture = await createViewFixture(context);
  fixture.debuggerView.setRuntimeState({ ...createRuntimeDebugState(4), status: "first" });
  assert.equal(fixture.timers.size, 0, "Do not post before webview listeners are ready.");
  fixture.ready();
  fixture.debuggerView.setRuntimeState({ ...createRuntimeDebugState(4), status: "latest" });
  assert.equal([...fixture.timers.values()].filter((timer) => timer.delay === 100).length, 1);
  await fixture.flush();
  const runtimeMessages = () => fixture.messages.filter((message) => message.kind === "runtime-debug.update");
  assert.equal(runtimeMessages().length, 1);
  assert.equal(runtimeMessages()[0]!.state!.status, "latest");
  fixture.debuggerView.reportError("log-only update");
  await fixture.flush();
  assert.equal(runtimeMessages().length, 1, "Log deltas must not resend runtime state.");
  fixture.debuggerView.setInspector(null);
  await fixture.flush();
  assert.equal(runtimeMessages().length, 1, "Inspector updates must not resend runtime state.");
  fixture.setVisible(false);
  fixture.debuggerView.setRuntimeState({ ...createRuntimeDebugState(5), status: "hidden update" });
  assert.equal(fixture.timers.size, 0);
  fixture.setVisible(true);
  await fixture.flush();
  assert.equal(runtimeMessages().at(-1)!.state!.epoch, 5);
  fixture.setVisible(false);
  fixture.ready();
  fixture.setVisible(true);
  await fixture.flush();
  assert.equal(runtimeMessages().length, 3, "Readiness and visibility both allow cached state resynchronization.");
  fixture.debuggerView.setRuntimeState(createRuntimeDebugState(6));
  assert.equal(fixture.timers.size, 1);
  fixture.debuggerView.dispose();
  assert.equal(fixture.timers.size, 0);
  fixture.debuggerView.setRuntimeState(createRuntimeDebugState(7));
  assert.equal(fixture.timers.size, 0);
});

test("only exact nonce-bound runtime commands for the current cached epoch reach the backend", async (context) => {
  const fixture = await createViewFixture(context);
  fixture.debuggerView.setRuntimeState(createRuntimeDebugState(8));
  fixture.runtime({ action: "refresh" }, 8);
  assert.equal(fixture.commands.length, 0);
  fixture.ready();
  let getterCalls = 0;
  for (const message of [
    { nonce: "wrong", operation: "runtime-debug", epoch: 8, command: { action: "refresh" } },
    { nonce: fixture.nonce, operation: "runtime-debug", epoch: 7, command: { action: "refresh" } },
    { nonce: fixture.nonce, operation: "runtime-debug", epoch: 8, command: { action: "refresh" }, extra: true },
    { nonce: fixture.nonce, operation: "runtime-debug", epoch: 8, command: { action: "refresh" }, [Symbol("extra")]: true },
    { nonce: fixture.nonce, operation: "runtime-debug", epoch: 8, command: { action: "Runtime.evaluate", expression: "process.exit()" } },
    { nonce: fixture.nonce, operation: "runtime-debug", epoch: 8, command: { action: "refresh", method: "Runtime.evaluate" } },
    { nonce: fixture.nonce, operation: "runtime-debug", epoch: 8, command: { action: "breakpoint", scriptKey: "script.1", lineNumber: 0, enabled: true, condition: "x".repeat(501) } },
    { nonce: fixture.nonce, operation: "runtime-debug", epoch: 8, command: { action: "breakpoint", scriptKey: "script.1", lineNumber: 0, enabled: true, condition: "globalThis.secret = 1" } },
    { nonce: fixture.nonce, operation: "runtime-debug", epoch: 8, command: { action: "breakpoint", scriptKey: "script.1", lineNumber: 0, enabled: false, condition: "true" } },
    { nonce: fixture.nonce, operation: "runtime-debug", epoch: 8, get command() { getterCalls += 1; return { action: "refresh" }; } },
    { nonce: fixture.nonce, operation: "runtime-debug", epoch: 8, command: { get action() { getterCalls += 1; return "refresh"; } } },
  ]) fixture.receive(message);
  assert.equal(getterCalls, 0);
  assert.equal(fixture.commands.length, 0);
  fixture.runtime({ action: "scope", objectKey: "object.1" }, 8);
  assert.deepEqual(fixture.commands, [{ command: { action: "scope", objectKey: "object.1" }, epoch: 8 }]);
  const breakpoint: RuntimeDebugCommand = { action: "breakpoint", scriptKey: "script.1", lineNumber: 0, enabled: true, condition: "" };
  fixture.runtime(breakpoint, 8);
  assert.deepEqual(fixture.commands.at(-1), { command: breakpoint, epoch: 8 });
  fixture.debuggerView.setRuntimeState(createRuntimeDebugState(9));
  fixture.runtime({ action: "refresh" }, 8);
  fixture.runtime({ action: "refresh" }, 9);
  assert.equal(fixture.commands.length, 3, "Reject old commands before the asynchronous epoch update is delivered.");
  fixture.release();
  fixture.runtime({ action: "refresh" }, 9);
  assert.equal(fixture.commands.length, 3);
});

test("a rejected runtime post waits for state or visibility instead of retrying on log traffic", async (context) => {
  const fixture = await createViewFixture(context);
  fixture.setDelivery(false);
  fixture.ready();
  await fixture.flush();
  assert.equal(fixture.timers.size, 0);
  fixture.debuggerView.reportError("new log");
  await fixture.flush();
  assert.equal(fixture.messages.filter((message) => message.kind === "runtime-debug.update").length, 1);
  fixture.setDelivery(true);
  fixture.debuggerView.setRuntimeState(createRuntimeDebugState(10));
  await fixture.flush();
  assert.equal(fixture.messages.at(-1)!.state!.epoch, 10);
});

// A deliberately small DOM surface tests serialized webview behavior without a browser or new dependencies.
class TestElement {
  readonly children: TestElement[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, ((event: Record<string, unknown>) => void)[]>();
  parentElement: TestElement | null = null;
  className = "";
  value = "";
  hidden = false;
  disabled = false;
  checked = false;
  tabIndex = 0;
  scrollTop = 0;
  scrollHeight = 300;
  clientHeight = 300;
  offsetTop = 0;
  offsetHeight = 19;
  focused = false;
  private content = "";

  constructor(readonly tagName: string) {}
  get childNodes(): TestElement[] { return this.children; }
  get childElementCount(): number { return this.children.length; }
  get textContent(): string { return this.content + this.children.map((child) => child.textContent).join(""); }
  set textContent(value: string) { this.content = value; this.children.length = 0; }
  set innerHTML(_value: string) { throw new Error("Runtime content must never be assigned as HTML."); }
  append(...children: TestElement[]): void {
    for (const child of children) {
      if (child.tagName === "#fragment") this.append(...child.children);
      else { child.parentElement = this; this.children.push(child); }
    }
  }
  appendChild(child: TestElement): TestElement { this.append(child); return child; }
  replaceChildren(...children: TestElement[]): void { this.content = ""; this.children.length = 0; this.append(...children); }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  addEventListener(type: string, listener: (event: Record<string, unknown>) => void): void {
    this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
  }
  trigger(type: string, values: Record<string, unknown> = {}): void {
    const event = { currentTarget: this, target: this, preventDefault: () => undefined, ...values };
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  contains(candidate: TestElement | null): boolean { return candidate === this || this.children.some((child) => child.contains(candidate)); }
  focus(): void { this.focused = true; }
  querySelector(): null { return null; }
}

function runWebview(html: string, panel: string, initialState: RuntimeDebugState) {
  const elements = new Map<string, TestElement>();
  for (const match of html.matchAll(/<([a-z]+)\b[^>]*\bid="([^"]+)"[^>]*>/gi)) {
    const node = new TestElement(match[1]!);
    node.hidden = /\shidden(?:[\s>])/.test(match[0]);
    node.checked = /\schecked(?:[\s>])/.test(match[0]);
    elements.set(match[2]!, node);
  }
  const element = (identifier: string): TestElement => { const node = elements.get(identifier); assert.ok(node, `Missing element ${identifier}`); return node; };
  element("network-type").value = "all";
  element("network-target-filter").value = "current";
  element("performance-sort").value = "self";
  element("level-filter").value = "all";
  element("source-filter").value = "all";
  const requestTable = new TestElement("table");
  requestTable.append(element("network-requests"));
  new TestElement("div").append(requestTable);
  const body = new TestElement("body");
  const listeners: ((event: { data: unknown }) => void)[] = [];
  const outgoing: { operation: string; command?: RuntimeDebugCommand; epoch?: number }[] = [];
  const savedStates: unknown[] = [];
  const nonce = /<script nonce="([a-f0-9]+)">/.exec(html)![1]!;
  const emit = (data: unknown) => { for (const listener of listeners) listener({ data }); };
  const script = /<script nonce="[a-f0-9]+">([\s\S]*)<\/script>/.exec(html)![1]!;
  runInNewContext(script, {
    document: { body, activeElement: null, getElementById: (identifier: string) => element(identifier), createElement: (tag: string) => new TestElement(tag), createDocumentFragment: () => new TestElement("#fragment") },
    window: { addEventListener: (_type: string, listener: typeof listeners[number]) => listeners.push(listener) },
    acquireVsCodeApi: () => ({
      getState: () => ({ panel }), setState: (value: unknown) => savedStates.push(structuredClone(value)),
      postMessage: (message: typeof outgoing[number]) => {
        outgoing.push(structuredClone(message));
        if (message.operation === "ui.ready") emit({ kind: "runtime-debug.update", nonce, state: structuredClone(initialState) });
      },
    }),
  });
  return { element, outgoing, savedStates, body, update: (state: RuntimeDebugState, messageNonce = nonce) => emit({ kind: "runtime-debug.update", nonce: messageNonce, state: structuredClone(state) }) };
}

function createConnectedState(): RuntimeDebugState {
  return {
    ...createRuntimeDebugState(12), connected: true, status: "Connected", selectedTargetId: "worker.1",
    targets: [{ id: "worker.1", label: "Service", type: "worker", paused: true }, { id: "iframe.1", label: "Render", type: "iframe", paused: false }],
    scripts: [{ key: "script.1", targetId: "worker.1", url: "service.js", startLine: 40 }, { key: "script.2", targetId: "iframe.1", url: "render.js", startLine: 0 }],
  };
}

test("serialized Sources UI uses real lines and opaque keys, keeps code read-only, and preserves all tab routes", async (context) => {
  const fixture = await createViewFixture(context);
  const state = createConnectedState();
  state.source = { scriptKey: "script.1", text: "const answer = 42;\n<img onerror=\"throw 1\">\nanswer;", truncated: true };
  state.breakpoints = [{ key: "breakpoint.1", scriptKey: "script.1", lineNumber: 40, actualLineNumber: 41, condition: "answer > 0" }];
  state.pause = { targetId: "worker.1", reason: "breakpoint", frames: [{ key: "frame.1", name: "run", url: "service.js", lineNumber: 41, scriptKey: "script.1", scopes: [{ name: "Local", objectKey: "scope.1" }] }] };
  state.selectedFrameKey = "frame.1";
  state.variables = [{ name: "answer", value: "42" }, { name: "data", value: "Object", objectKey: "object.1" }];
  const webview = runWebview(fixture.view.webview.html, "sources", state);
  const lines = webview.element("source-code").children;
  assert.equal(lines.length, 3, "Runtime listener was installed before ui.ready could synchronously deliver state.");
  assert.equal(lines[0]!.children[0]!.textContent, "41");
  assert.equal(lines[1]!.dataset.paused, "true");
  assert.equal(lines[1]!.children[0]!.getAttribute("aria-pressed"), "true");
  assert.equal(lines[1]!.children[1]!.textContent, '<img onerror="throw 1">');
  assert.equal(webview.element("source-truncated").hidden, false);
  assert.equal(webview.element("source-pause").disabled, true);
  assert.equal(webview.element("source-resume").disabled, false);
  lines[1]!.children[0]!.trigger("click");
  assert.deepEqual(webview.outgoing.at(-1), { nonce: fixture.nonce, operation: "runtime-debug", epoch: 12, command: { action: "breakpoint", scriptKey: "script.1", lineNumber: 40, enabled: false, condition: "" } });
  assert.doesNotMatch(fixture.view.webview.html, /id="breakpoint-condition"/);
  assert.match(fixture.view.webview.html, /Unconditional breakpoints only/);
  lines[2]!.children[0]!.trigger("click");
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "breakpoint", scriptKey: "script.1", lineNumber: 42, enabled: true, condition: "" });
  webview.element("source-breakpoints").children[0]!.trigger("click");
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "breakpoint", scriptKey: "script.1", lineNumber: 40, enabled: false, condition: "" });
  webview.element("source-frames").children[0]!.trigger("click");
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "frame", frameKey: "frame.1" });
  webview.element("source-scope").trigger("change");
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "scope", objectKey: "scope.1" });
  webview.element("source-variables").children[1]!.trigger("click");
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "scope", objectKey: "object.1" });
  for (const [identifier, control] of [["source-pause", "pause"], ["source-resume", "resume"], ["source-step-over", "stepOver"], ["source-step-into", "stepInto"], ["source-step-out", "stepOut"]]) {
    webview.element(identifier!).trigger("click");
    assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "debug", control });
  }
  webview.element("source-exceptions").checked = true;
  webview.element("source-exceptions").trigger("change");
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "exceptions", enabled: true });
  assert.equal(webview.element("source-scripts").children.length, 1, "Do not mix scripts from different targets.");
  webview.element("source-scripts").children[0]!.trigger("click");
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "source", scriptKey: "script.1" });
  webview.update({ ...state, performance: { ...state.performance, samples: 5 } });
  assert.equal(webview.element("source-code").children[0], lines[0], "Unrelated metrics do not replace the read-only code DOM.");
  webview.update({ ...state, source: null }, "wrong-nonce");
  assert.equal(webview.element("source-code").children.length, 3);
  const panelOrder = ["wxml", "console", "sources", "network", "performance", "memory", "appdata", "build"];
  assert.deepEqual(panelOrder.map((panel) => fixture.view.webview.html.indexOf(`id="${panel}-tab"`)), panelOrder.map((panel) => fixture.view.webview.html.indexOf(`id="${panel}-tab"`)).sort((first, second) => first - second));
  webview.element("sources-tab").trigger("keydown", { key: "ArrowRight" });
  assert.equal(webview.body.dataset.activePanel, "network");
  for (const identifier of ["log-toolbar", "log-status", "inspector-toolbar", "inspector-status"]) assert.equal(webview.element(identifier).hidden, true);
  assert.equal(webview.element("runtime-toolbar").hidden, false);
  webview.element("network-tab").trigger("keydown", { key: "End" });
  assert.equal(webview.body.dataset.activePanel, "build");
  assert.equal(webview.element("log-toolbar").hidden, false);
  assert.equal(webview.element("runtime-toolbar").hidden, true);
  assert.equal((webview.savedStates.at(-1) as { panel: string }).panel, "build");
  assert.match(fixture.view.webview.html, /connect-src 'none'/);
});

test("Network filters captured targets and types, renders headers and text safely, and emits capture controls", async (context) => {
  const fixture = await createViewFixture(context);
  const state = createConnectedState();
  state.network.requests = [
    { key: "request.1", targetId: "worker.1", method: "GET", url: "https://example.test/api", type: "Fetch", status: 200, mimeType: "text/plain", startedAt: 1, durationMs: 12, transferBytes: 2048, finished: true, failed: false, error: "" },
    { key: "request.2", targetId: "worker.1", method: "POST", url: "https://example.test/save", type: "XHR", status: 201, mimeType: "application/json", startedAt: 2, durationMs: 23, transferBytes: 300, finished: true, failed: false, error: "" },
    { key: "request.3", targetId: "iframe.1", method: "GET", url: "https://example.test/image", type: "Image", status: null, mimeType: "", startedAt: 3, durationMs: 0, transferBytes: 0, finished: false, failed: false, error: "" },
  ];
  state.network.details = { requestKey: "request.1", requestHeaders: [{ name: "Accept", value: "<text>" }], responseHeaders: [{ name: "Content-Type", value: "text/plain" }], requestBody: "<request>", body: '<img src=x onerror="throw 1">', bodyTruncated: true };
  const webview = runWebview(fixture.view.webview.html, "network", state);
  assert.equal(webview.element("network-requests").children.length, 2);
  assert.match(webview.element("network-details").textContent, /<img src=x onerror="throw 1">/);
  assert.match(webview.element("network-details").textContent, /truncated/);
  webview.element("network-type").value = "XHR";
  webview.element("network-type").trigger("change");
  assert.equal(webview.element("network-requests").children.length, 1);
  webview.element("network-requests").children[0]!.trigger("keydown", { key: "Enter" });
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "network.select", requestKey: "request.2" });
  webview.element("network-type").value = "all";
  webview.element("network-target-filter").value = "all";
  webview.element("network-target-filter").trigger("change");
  assert.equal(webview.element("network-requests").children.length, 3);
  webview.element("network-filter").value = "image";
  webview.element("network-filter").trigger("input");
  assert.equal(webview.element("network-requests").children.length, 1);
  webview.element("network-record").checked = false;
  webview.element("network-record").trigger("change");
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "network.record", enabled: false });
  webview.element("network-export").trigger("click");
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "export", artifact: "network" });
  webview.element("network-clear").trigger("click");
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "network.clear" });
});

test("Performance, Memory, and AppData show actual state and issue only typed profiling or refresh commands", async (context) => {
  const fixture = await createViewFixture(context);
  const state = createConnectedState();
  state.performance = { recording: false, startedAt: 1, durationMs: 100, samples: 30, canExport: true,
    metrics: [{ name: "TaskDuration", value: "0.1" }], functions: [{ name: "self-heavy", url: "service.js", lineNumber: 4, selfMs: 20, totalMs: 30 }, { name: "total-heavy", url: "service.js", lineNumber: 5, selfMs: 10, totalMs: 80 }] };
  state.memory = { sampling: false, heapUsedBytes: 1024, heapTotalBytes: 4096, history: [{ timestamp: 1, usedBytes: 1024, totalBytes: 4096 }], sampledBytes: 300, canExport: true,
    allocations: [{ name: "small", url: "service.js", lineNumber: 1, bytes: 100 }, { name: "large", url: "service.js", lineNumber: 2, bytes: 200 }] };
  state.appdata = { capturedAt: 1, globalData: '{"unsafe":"<script>throw 1</script>"}', pages: [{ id: "page.1", route: "pages/index", data: '{"answer":42}' }], truncated: true };
  const webview = runWebview(fixture.view.webview.html, "performance", state);
  assert.match(webview.element("performance-metrics").textContent, /TaskDuration0.1/);
  assert.match(webview.element("performance-functions").children[0]!.textContent, /self-heavy/);
  webview.element("performance-sort").value = "total";
  webview.element("performance-sort").trigger("change");
  assert.match(webview.element("performance-functions").children[0]!.textContent, /total-heavy/);
  for (const [identifier, command] of [
    ["performance-start", { action: "profile.start" }], ["performance-stop", { action: "profile.stop" }], ["performance-export", { action: "export", artifact: "cpu" }],
  ] as const) { webview.element(identifier).trigger("click"); assert.deepEqual(webview.outgoing.at(-1)!.command, command); }
  webview.element("memory-tab").trigger("click");
  assert.match(webview.element("memory-heap").textContent, /1.0 KiB/);
  assert.equal(webview.element("memory-history").children.length, 1);
  assert.match(webview.element("memory-allocations").children[0]!.textContent, /large/);
  for (const [identifier, command] of [
    ["memory-refresh", { action: "memory.refresh" }], ["memory-start", { action: "memory.start" }], ["memory-stop", { action: "memory.stop" }], ["memory-export", { action: "export", artifact: "heap" }],
  ] as const) { webview.element(identifier).trigger("click"); assert.deepEqual(webview.outgoing.at(-1)!.command, command); }
  webview.update({ ...state, memory: { ...state.memory, allocations: [], sampledBytes: 0, canExport: true } });
  assert.match(webview.element("memory-empty").textContent, /completed with no retained allocation samples/);
  assert.equal(webview.element("memory-export").disabled, false);
  webview.element("appdata-tab").trigger("click");
  assert.match(webview.element("appdata-content").textContent, /<script>throw 1<\/script>/);
  assert.equal(webview.element("appdata-truncated").hidden, false);
  webview.element("appdata-filter").value = "answer";
  webview.element("appdata-filter").trigger("input");
  assert.match(webview.element("appdata-content").textContent, /pages\/index/);
  assert.doesNotMatch(webview.element("appdata-content").textContent, /unsafe/);
  webview.element("appdata-refresh").trigger("click");
  assert.deepEqual(webview.outgoing.at(-1)!.command, { action: "appdata.refresh" });
  webview.update({ ...state, epoch: 13 });
  webview.element("appdata-refresh").trigger("click");
  assert.equal(webview.outgoing.at(-1)!.epoch, 13);
});
