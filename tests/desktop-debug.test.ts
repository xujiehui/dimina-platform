import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { stat } from "node:fs/promises";
import { Session } from "node:inspector";
import { createRequire } from "node:module";
import { createConnection, type Socket } from "node:net";
import { dirname } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createContext, runInNewContext } from "node:vm";
import { build } from "esbuild";
import { APPDATA_SNAPSHOT_EXPRESSION } from "../packages/contracts/src/runtime-debug.js";
import {
  APP_DATA_EXPRESSION, MAX_JSON_BYTES, MAX_PROFILE_NODES, MAX_PROFILE_SAMPLES, MAX_RESPONSE_BODY_BYTES, MAX_SOURCE_BYTES,
  RENDER_METRICS_EXPRESSION, acceptCommandResult, assertBoundedJson, createTargetPolicy, filterTargetEvent,
  isRuntimeDocument, isRuntimeResource, parseRuntimeScope, readProtocolRecord, truncateUtf8, validateCommand,
  type ProtocolRecord, type TargetPolicy,
} from "../packages/desktop-debug/src/policy.js";

const runtimeUrl = `http://127.0.0.1:43123/${"a".repeat(64)}/index.html`;
const runtimeScope = parseRuntimeScope(runtimeUrl);
const nativeRequire = createRequire(import.meta.url);
const bridgeBundle = build({
  entryPoints: ["packages/desktop-debug/src/bridge.ts"], bundle: true, write: false,
  platform: "node", format: "cjs", target: "node22", external: ["electron"],
});

function createPolicy(type: "iframe" | "worker" = "iframe", targetId = "runtime-frame"): TargetPolicy {
  const policy = createTargetPolicy(runtimeScope, type, targetId);
  filterTargetEvent(policy, "Runtime.executionContextCreated", { context: {
    id: 101, origin: type === "worker" ? "" : runtimeScope.origin, name: "runtime", auxData: { isDefault: true, frameId: targetId },
  } });
  return policy;
}

function registerScript(policy: TargetPolicy, scriptId = "script-1", url = `${runtimeScope.prefix}runtime.js`): void {
  filterTargetEvent(policy, "Debugger.scriptParsed", { scriptId, url, executionContextId: 101, startLine: 0, startColumn: 0, endLine: 10, endColumn: 0 });
}

function pauseInScript(policy: TargetPolicy, objectId = "scope-object"): void {
  registerScript(policy);
  filterTargetEvent(policy, "Debugger.paused", { reason: "other", callFrames: [{ callFrameId: "frame-1", functionName: "onLaunch",
    url: `${runtimeScope.prefix}runtime.js`, location: { scriptId: "script-1", lineNumber: 1 },
    scopeChain: [{ type: "local", object: { type: "object", objectId } }],
  }] });
}

test("runtime URL authorization accepts only explicit ticket-scoped IPv4 loopback documents", () => {
  assert.equal(isRuntimeDocument(runtimeScope, `${runtimeUrl}?epoch=2`), true);
  assert.equal(isRuntimeResource(runtimeScope, `${runtimeScope.prefix}service.js?version=2`), true);
  assert.doesNotThrow(() => parseRuntimeScope(runtimeUrl.replace(":43123", ":80")));
  for (const invalid of [
    runtimeUrl.replace("127.0.0.1", "localhost"), runtimeUrl.replace("127.0.0.1", "[::1]"),
    runtimeUrl.replace("http:", "https:"), runtimeUrl.replace(":43123", ":65536"), runtimeUrl.replace(":43123", ""),
    runtimeUrl.replace("127.0.0.1", "user@127.0.0.1"), runtimeUrl.replace("index.html", "other.html"),
    runtimeUrl.replace("a".repeat(64), "a".repeat(63)), `${runtimeUrl}#fragment`, `${runtimeScope.prefix}../${"a".repeat(64)}/index.html`,
  ]) assert.throws(() => parseRuntimeScope(invalid), invalid);
  for (const invalid of [
    "file:///tmp/runtime.js", "data:text/javascript,debugger", `${runtimeScope.prefix}../secret.js`,
    `${runtimeScope.prefix}%2e%2e/secret.js`, `${runtimeScope.prefix}%2fsecret.js`,
    runtimeUrl.replace("a".repeat(64), "b".repeat(64)), runtimeUrl.replace(":43123", ":43124"),
  ]) assert.equal(isRuntimeResource(runtimeScope, invalid), false, invalid);
});

test("the command allowlist rejects evaluation escape hatches and executable breakpoint conditions", () => {
  const policy = createPolicy();
  registerScript(policy);
  for (const method of ["Runtime.callFunctionOn", "Runtime.compileScript", "Debugger.evaluateOnCallFrame", "Debugger.setBreakpointByUrl",
    "Target.attachToTarget", "Page.navigate", "Network.getAllCookies", "Storage.getCookies", "Input.dispatchKeyEvent", "Tracing.start", "HeapProfiler.takeHeapSnapshot"]) {
    assert.throws(() => validateCommand(policy, method, {}), /not permitted/);
  }
  assert.throws(() => validateCommand(policy, "Runtime.evaluate", { expression: "globalThis.process" }), /fixed/);
  assert.throws(() => validateCommand(policy, "Runtime.evaluate", { expression: `${APP_DATA_EXPRESSION} ` }), /fixed/);
  assert.throws(() => validateCommand(policy, "Runtime.evaluate", { expression: APP_DATA_EXPRESSION, contextId: 999 }), /context/);
  assert.throws(() => validateCommand(policy, "Runtime.evaluate", { expression: APP_DATA_EXPRESSION, returnByValue: false }), /by-value/);
  assert.throws(() => validateCommand(policy, "Runtime.evaluate", { expression: APP_DATA_EXPRESSION, timeout: 60_000 }), /fixed snapshot/);
  assert.throws(() => validateCommand(policy, "Runtime.evaluate", { expression: APP_DATA_EXPRESSION, objectGroup: "untrusted-group" }), /fixed snapshot/);
  assert.throws(() => validateCommand(policy, "Debugger.setBreakpoint", { location: { scriptId: "script-1", lineNumber: 0 }, condition: "fetch('/secret')" }), /conditions/);
  assert.deepEqual(validateCommand(policy, "Debugger.setBreakpoint", { location: { scriptId: "script-1", lineNumber: 0 } }), { location: { scriptId: "script-1", lineNumber: 0 } });
  for (const expression of [APP_DATA_EXPRESSION, RENDER_METRICS_EXPRESSION]) {
    const normalized = validateCommand(policy, "Runtime.evaluate", { expression, timeout: 1000, objectGroup: "dimina-appdata" });
    assert.deepEqual(normalized, validateCommand(policy, "Runtime.evaluate", { expression }));
    assert.equal(normalized.throwOnSideEffect, undefined);
    assert.equal(normalized.disableBreaks, true);
    assert.equal(normalized.returnByValue, true);
    assert.equal(normalized.timeout, 1000);
    assert.equal(normalized.objectGroup, "dimina-appdata");
    assert.equal(normalized.contextId, 101);
  }
  let accessed = false;
  assert.throws(() => readProtocolRecord({ get objectId() { accessed = true; return "forged"; } }), /Accessors/);
  assert.equal(accessed, false);
});

test("script, request, breakpoint and paused object IDs stay target-local and expire", () => {
  const policy = createPolicy();
  const other = createPolicy("iframe", "other-frame");
  registerScript(policy);
  assert.throws(() => validateCommand(other, "Debugger.getScriptSource", { scriptId: "script-1" }), /belong/);
  assert.equal(filterTargetEvent(policy, "Debugger.scriptParsed", { scriptId: "ide-script", url: "vscode-file://workbench.js", executionContextId: 101 }), undefined);
  assert.equal(filterTargetEvent(policy, "Debugger.scriptParsed", { scriptId: "isolated-script", url: `${runtimeScope.prefix}runtime.js`, executionContextId: 202 }), undefined);
  const worker = createPolicy("worker");
  registerScript(worker, "compiled", "app-service:///pages/index.js");
  assert.deepEqual(validateCommand(worker, "Debugger.getScriptSource", { scriptId: "compiled" }), { scriptId: "compiled" });
  acceptCommandResult(policy, "Debugger.setBreakpoint", {}, { breakpointId: "breakpoint-1", actualLocation: { scriptId: "script-1", lineNumber: 0 } });
  assert.throws(() => validateCommand(other, "Debugger.removeBreakpoint", { breakpointId: "breakpoint-1" }), /belong/);
  filterTargetEvent(policy, "Network.requestWillBeSent", { requestId: "request-1", request: { url: "https://api.example.test/", method: "GET" } });
  assert.throws(() => validateCommand(other, "Network.getResponseBody", { requestId: "request-1" }), /belong/);
  assert.throws(() => validateCommand(policy, "Runtime.getProperties", { objectId: "scope-object", ownProperties: true }), /belong/);
  pauseInScript(policy);
  assert.throws(() => validateCommand(policy, "Runtime.getProperties", { objectId: "scope-object", ownProperties: false }), /own data/);
  assert.throws(() => validateCommand(policy, "Runtime.getProperties", { objectId: "scope-object", ownProperties: true, generatePreview: true }), /own data/);
  const properties = acceptCommandResult(policy, "Runtime.getProperties", { objectId: "scope-object" }, { result: [
    { name: "child", isOwn: true, value: { type: "object", objectId: "child-object" } },
    { name: "getter", isOwn: true, get: { type: "function", objectId: "getter-object" } },
    { name: "prototype", isOwn: false, value: { type: "object", objectId: "prototype-object" } },
  ], internalProperties: [{ name: "[[Prototype]]", value: { objectId: "internal-object" } }] });
  assert.equal((properties.result as unknown[]).length, 1);
  assert.doesNotThrow(() => validateCommand(policy, "Runtime.getProperties", { objectId: "child-object", ownProperties: true }));
  for (const objectId of ["getter-object", "prototype-object", "internal-object"]) assert.throws(() => validateCommand(policy, "Runtime.getProperties", { objectId, ownProperties: true }), /belong/);
  const previousGeneration = policy.objectGeneration;
  filterTargetEvent(policy, "Debugger.resumed", {});
  assert.throws(() => validateCommand(policy, "Runtime.getProperties", { objectId: "child-object", ownProperties: true }), /belong/);
  pauseInScript(policy);
  assert.throws(() => acceptCommandResult(policy, "Runtime.getProperties", { objectId: "scope-object" }, { result: [] }, previousGeneration), /no longer current/);
  filterTargetEvent(policy, "Runtime.executionContextsCleared", {});
  assert.throws(() => validateCommand(policy, "Debugger.getScriptSource", { scriptId: "script-1" }), /belong/);
});

test("event filtering never publishes IDE contexts, unowned pauses or unrelated network IDs", () => {
  const policy = createPolicy();
  assert.equal(filterTargetEvent(policy, "Runtime.executionContextCreated", { context: { id: 303, origin: runtimeScope.origin,
    auxData: { isDefault: false, frameId: "runtime-frame" } } }), undefined);
  assert.equal(filterTargetEvent(policy, "Runtime.executionContextCreated", { context: { id: 404, origin: runtimeScope.origin,
    auxData: { isDefault: true, frameId: "IDE-PAGE" } } }), undefined);
  assert.equal(filterTargetEvent(policy, "Runtime.consoleAPICalled", { args: [{ objectId: "secret" }] }), undefined);
  assert.equal(filterTargetEvent(policy, "Debugger.paused", { callFrames: [{ location: { scriptId: "ide-script" }, scopeChain: [{ object: { objectId: "ide-global" } }] }] }), undefined);
  assert.equal(policy.objectIds.has("ide-global"), false);
  assert.equal(filterTargetEvent(policy, "Network.responseReceived", { requestId: "unknown", response: {} }), undefined);
  for (let requestIndex = 0; requestIndex < 2050; requestIndex += 1) {
    filterTargetEvent(policy, "Network.requestWillBeSent", { requestId: `request-${requestIndex}`, request: { url: runtimeUrl, method: "GET" } });
  }
  assert.equal(policy.requestIds.size, 2048);
  assert.throws(() => validateCommand(policy, "Network.getResponseBody", { requestId: "request-0" }), /belong/);
});

test("source and body truncation preserve UTF-8 and profile limits reject rather than truncate", () => {
  const policy = createPolicy();
  const source = acceptCommandResult(policy, "Debugger.getScriptSource", {}, { scriptSource: "abcd".repeat(MAX_SOURCE_BYTES) });
  assert.equal(Buffer.byteLength(source.scriptSource as string), MAX_SOURCE_BYTES);
  assert.equal(source.truncated, true);
  const limited = truncateUtf8("a\u{1f600}b", 4);
  assert.equal(limited.text, "a");
  assert.equal(limited.truncated, true);
  const body = acceptCommandResult(policy, "Network.getResponseBody", {}, { body: "x".repeat(MAX_RESPONSE_BODY_BYTES + 1), base64Encoded: false });
  assert.equal((body.body as string).length, MAX_RESPONSE_BODY_BYTES);
  assert.equal(body.truncated, true);
  const binary = acceptCommandResult(policy, "Network.getResponseBody", {}, { body: Buffer.alloc(MAX_RESPONSE_BODY_BYTES + 10, 7).toString("base64"), base64Encoded: true });
  assert.equal(Buffer.from(binary.body as string, "base64").length, MAX_RESPONSE_BODY_BYTES);
  assert.equal(binary.truncated, true);
  assert.throws(() => acceptCommandResult(policy, "Profiler.stop", {}, { profile: { nodes: Array(MAX_PROFILE_NODES + 1).fill({}), samples: [] } }), /CPU profile/);
  assert.throws(() => acceptCommandResult(policy, "Profiler.stop", {}, { profile: { nodes: [], samples: Array(MAX_PROFILE_SAMPLES + 1).fill(1) } }), /CPU profile/);
  assert.throws(() => acceptCommandResult(policy, "HeapProfiler.stopSampling", {}, { profile: { head: { children: Array(MAX_PROFILE_NODES + 1).fill({}) }, samples: [] } }), /allocation profile/);
  assert.throws(() => assertBoundedJson({ body: "x".repeat(MAX_JSON_BYTES + 1) }), /size limit/);
  assert.throws(() => assertBoundedJson({ body: "\u0000".repeat(MAX_JSON_BYTES / 6) }), /size limit/);
  const cycle: ProtocolRecord = {}; cycle.self = cycle;
  assert.throws(() => assertBoundedJson(cycle), /cyclic/);
});

test("the AppData expression is shared with the controller and invokes only the injected snapshot hook", () => {
  assert.equal(APP_DATA_EXPRESSION, APPDATA_SNAPSHOT_EXPRESSION);
  assert.equal(runInNewContext(APP_DATA_EXPRESSION, {}), null);
  let snapshotCalls = 0;
  const expectedSnapshot = { capturedAt: 123, globalData: '{"ready":true}', pages: [], truncated: false };
  const snapshot = runInNewContext(APP_DATA_EXPRESSION, {
    __diminaDebugSnapshot: () => { snapshotCalls += 1; return expectedSnapshot; },
    getApp: () => { throw new Error("The bridge must use the injected snapshot hook."); },
    getCurrentPages: () => { throw new Error("The bridge must use the injected snapshot hook."); },
  });
  assert.equal(snapshotCalls, 1);
  assert.deepEqual(snapshot, expectedSnapshot);
});

test("both fixed snapshots run through real V8 CDP without opening a TCP inspector", async () => {
  const inspectorSession = new Session();
  inspectorSession.connect();
  const policy = createTargetPolicy(runtimeScope, "worker", "test-worker");
  let contextId = 0;
  inspectorSession.on("Runtime.executionContextCreated", ({ params }) => {
    if (params.context.name === "dimina-desktop-debug-test") contextId = params.context.id;
  });
  try {
    await new Promise<void>((resolve, reject) => inspectorSession.post("Runtime.enable", (error) => error ? reject(error) : resolve()));
    const snapshotContext = createContext({ __diminaDebugSnapshot: () => ({ capturedAt: 123, globalData: '{"ready":true}', pages: [], truncated: false }) }, { name: "dimina-desktop-debug-test" });
    assert.ok(snapshotContext);
    assert.ok(contextId);
    filterTargetEvent(policy, "Runtime.executionContextCreated", { context: { id: contextId, origin: "", name: "runtime" } });
    for (const expression of [APP_DATA_EXPRESSION, RENDER_METRICS_EXPRESSION]) {
      const params = validateCommand(policy, "Runtime.evaluate", { expression });
      const evaluation = readProtocolRecord(await new Promise<unknown>((resolve, reject) => {
        inspectorSession.post("Runtime.evaluate", { ...params, expression }, (error, result) => error ? reject(error) : resolve(result));
      }));
      assert.equal(evaluation.exceptionDetails, undefined);
      const remoteObject = readProtocolRecord(evaluation.result);
      const snapshot = readProtocolRecord(remoteObject.value);
      if (expression === APP_DATA_EXPRESSION) assert.deepEqual(JSON.parse(snapshot.globalData as string), { ready: true });
      else assert.equal(snapshot.elementCount, 0);
    }
  } finally { inspectorSession.disconnect(); }
});

class FakeFrame {
  detached = false;
  destroyed = false;
  framesInSubtree: FakeFrame[] = [];
  parent: FakeFrame | null = null;
  constructor(public url: string) {}
  isDestroyed(): boolean { return this.destroyed; }
}

interface FakeCommand { method: string; params: ProtocolRecord; cdpSessionId?: string }

class FakeDebugger extends EventEmitter {
  attached = false;
  attachVersions: string[] = [];
  detachCount = 0;
  commands: FakeCommand[] = [];
  readonly frameTarget: ProtocolRecord;
  readonly workerTarget: ProtocolRecord;
  readonly rootTarget: ProtocolRecord;
  readonly outerTarget: ProtocolRecord;
  private readonly attachedSessions = new Set<string>();
  hangMethod = "";

  constructor(readonly contents: FakeContents) {
    super();
    this.frameTarget = { targetId: `runtime-${contents.id}`, type: "iframe", url: contents.runtimeFrame.url };
    this.workerTarget = { targetId: `worker-${contents.id}`, type: "worker", url: contents.runtimeFrame.url.replace("index.html?epoch=2", "service.js") };
    this.rootTarget = { targetId: `IDE-${contents.id}`, type: "page", url: contents.mainFrame.url };
    this.outerTarget = { targetId: `webview-${contents.id}`, type: "iframe", url: contents.outerFrame.url };
  }
  isAttached(): boolean { return this.attached; }
  attach(version: string): void { assert.equal(this.attached, false); this.attached = true; this.attachVersions.push(version); }
  detach(): void { this.attached = false; this.detachCount += 1; this.emit("detach", {}, "target_closed"); }
  emitProtocol(method: string, params: ProtocolRecord, sessionId = ""): void { this.emit("message", {}, method, params, sessionId); }

  async sendCommand(method: string, params: ProtocolRecord = {}, cdpSessionId?: string): Promise<unknown> {
    this.commands.push({ method, params, cdpSessionId });
    if (method === this.hangMethod) return new Promise(() => undefined);
    if (method === "Page.getFrameTree" && this.contents.nestedFrameTree) {
      if (!cdpSessionId) return { frameTree: { frame: { id: this.rootTarget.targetId, url: this.contents.mainFrame.url },
        childFrames: [{ frame: { id: this.outerTarget.targetId, url: this.contents.outerFrame.url } }],
      } };
      if (cdpSessionId === `outer-session-${this.contents.id}`) return { frameTree: {
        frame: { id: this.outerTarget.targetId, url: this.contents.outerFrame.url },
        childFrames: [{ frame: { id: this.frameTarget.targetId, url: this.contents.runtimeFrame.url } }],
      } };
      if (cdpSessionId === `iframe-session-${this.contents.id}`) return { frameTree: {
        frame: { id: this.frameTarget.targetId, url: this.contents.runtimeFrame.url },
      } };
      throw new Error("No frame tree for this target.");
    }
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: `IDE-${this.contents.id}`, url: this.contents.mainFrame.url },
      childFrames: [{ frame: { id: this.frameTarget.targetId, url: this.contents.runtimeFrame.url } }],
    } };
    if (method === "Target.getTargets") return { targetInfos: [this.rootTarget, this.frameTarget, this.workerTarget,
      ...(this.contents.nestedFrameTree ? [this.outerTarget] : []),
      { targetId: "foreign-iframe", type: "iframe", url: this.contents.runtimeFrame.url },
      { targetId: "foreign-worker", type: "worker", url: this.workerTarget.url },
    ] };
    if (method === "Target.getTargetInfo") {
      const targetInfo = [this.rootTarget, this.frameTarget, this.workerTarget,
        ...(this.contents.nestedFrameTree ? [this.outerTarget] : []),
      ].find((target) => target.targetId === params.targetId);
      if (!targetInfo) throw new Error("No such target.");
      return { targetInfo: structuredClone(targetInfo) };
    }
    if (method === "Target.setAutoAttach" && params.autoAttach === true) {
      let childTarget: ProtocolRecord | undefined;
      let childSessionId = "";
      if (!cdpSessionId) {
        childTarget = this.contents.nestedFrameTree ? this.outerTarget : this.frameTarget;
        childSessionId = `${this.contents.nestedFrameTree ? "outer" : "iframe"}-session-${this.contents.id}`;
      } else if (this.contents.nestedFrameTree && cdpSessionId === `outer-session-${this.contents.id}`) {
        childTarget = this.frameTarget;
        childSessionId = `iframe-session-${this.contents.id}`;
      } else if (cdpSessionId === `iframe-session-${this.contents.id}`) {
        childTarget = this.workerTarget;
        childSessionId = `worker-session-${this.contents.id}`;
      }
      if (childTarget && !this.attachedSessions.has(childSessionId)) {
        this.attachedSessions.add(childSessionId);
        this.emitProtocol("Target.attachedToTarget", { sessionId: childSessionId, targetInfo: childTarget, waitingForDebugger: false }, cdpSessionId);
        if (!cdpSessionId) this.emitProtocol("Target.attachedToTarget", { sessionId: `foreign-session-${this.contents.id}`,
          targetInfo: { targetId: "foreign-worker", type: "worker", url: this.workerTarget.url }, waitingForDebugger: false });
      }
    }
    if (method === "Runtime.enable" && cdpSessionId) {
      this.emitProtocol("Runtime.executionContextCreated", { context: { id: 101, origin: cdpSessionId.startsWith("worker") ? "" : new URL(this.contents.runtimeFrame.url).origin,
        name: "runtime", auxData: { isDefault: true, frameId: this.frameTarget.targetId } } }, cdpSessionId);
    }
    if (method === "Debugger.enable" && cdpSessionId) {
      this.emitProtocol("Debugger.scriptParsed", { scriptId: "script-1", url: cdpSessionId.startsWith("worker") ? "app-service:///compiled.js" : this.workerTarget.url,
        executionContextId: 101, startLine: 0, startColumn: 0, endLine: 10, endColumn: 0 }, cdpSessionId);
    }
    if (method === "Runtime.getHeapUsage") return { usedSize: 1024, totalSize: 2048 };
    if (method === "Debugger.getScriptSource") return { scriptSource: "function onLaunch() {}" };
    return {};
  }
}

class FakeContents extends EventEmitter {
  readonly mainFrame = new FakeFrame("vscode-file://vscode-app/workbench.html");
  readonly outerFrame = new FakeFrame("vscode-webview://dimina-preview/index.html");
  readonly runtimeFrame: FakeFrame;
  readonly debugger: FakeDebugger;
  destroyed = false;
  constructor(readonly id: number, url = runtimeUrl, readonly nestedFrameTree = false) {
    super();
    this.runtimeFrame = new FakeFrame(`${url}?epoch=2`);
    if (nestedFrameTree) {
      this.outerFrame.parent = this.mainFrame;
      this.outerFrame.framesInSubtree = [this.outerFrame, this.runtimeFrame];
      this.runtimeFrame.parent = this.outerFrame;
      this.mainFrame.framesInSubtree = [this.mainFrame, this.outerFrame, this.runtimeFrame];
    } else {
      this.runtimeFrame.parent = this.mainFrame;
      this.mainFrame.framesInSubtree = [this.mainFrame, this.runtimeFrame];
    }
    this.debugger = new FakeDebugger(this);
  }
  isDestroyed(): boolean { return this.destroyed; }
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 2500;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}.`);
    await wait(5);
  }
}

class PipeClient {
  readonly packets: ProtocolRecord[] = [];
  private input = "";
  private nextRequestId = 0;
  private readonly waiting = new Map<string, (packet: ProtocolRecord) => void>();
  constructor(readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("error", () => undefined);
    socket.on("data", (chunk: string) => {
      this.input += chunk;
      let boundary = this.input.indexOf("\n");
      while (boundary !== -1) {
        const packet = JSON.parse(this.input.slice(0, boundary)) as ProtocolRecord;
        this.input = this.input.slice(boundary + 1);
        this.packets.push(packet);
        if (typeof packet.id === "string") { this.waiting.get(packet.id)?.(packet); this.waiting.delete(packet.id); }
        boundary = this.input.indexOf("\n");
      }
    });
  }
  request(request: ProtocolRecord): Promise<ProtocolRecord> {
    const identifier = `request-${++this.nextRequestId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(identifier); reject(new Error("The test pipe request timed out.")); }, 4000);
      this.waiting.set(identifier, (packet) => { clearTimeout(timer); resolve(packet); });
      this.socket.write(`${JSON.stringify({ id: identifier, ...request })}\n`);
    });
  }
}

async function createBridgeFixture(context: TestContext, options: { windows?: FakeContents[]; shortenTimeouts?: boolean; nestedFrameTree?: boolean } = {}) {
  const application = new EventEmitter();
  const windows = options.windows ?? [new FakeContents(1, runtimeUrl, options.nestedFrameTree)];
  const environment: NodeJS.ProcessEnv = {};
  const bridgeModule = { exports: {} as { startDesktopDebugBridge(): Promise<void> } };
  runInNewContext((await bridgeBundle).outputFiles[0].text, {
    module: bridgeModule, exports: bridgeModule.exports,
    require: (specifier: string) => specifier === "electron" ? { app: application, webContents: { getAllWebContents: () => windows } } : nativeRequire(specifier),
    process: { env: environment, platform: process.platform, pid: process.pid }, Buffer, URL,
    setTimeout: (callback: () => void, milliseconds: number) => setTimeout(callback, options.shortenTimeouts && milliseconds >= 1000 ? 75 : milliseconds),
    clearTimeout, setInterval, clearInterval, setImmediate,
  });
  const initialization = bridgeModule.exports.startDesktopDebugBridge();
  // A fire-and-forget product bootstrap must publish these before yielding.
  assert.ok(environment.DIMINA_DEBUG_PIPE);
  assert.match(environment.DIMINA_DEBUG_TOKEN!, /^[a-f0-9]{64}$/);
  await initialization;
  const pipe = environment.DIMINA_DEBUG_PIPE!;
  const token = environment.DIMINA_DEBUG_TOKEN!;
  const clients: PipeClient[] = [];
  context.after(async () => {
    for (const client of clients) client.socket.destroy();
    application.emit("before-quit");
    await waitFor(() => windows.every((window) => window.debugger.listenerCount("message") === 0), "bridge cleanup");
  });
  async function connect(authenticate = true): Promise<PipeClient> {
    const client = new PipeClient(createConnection(pipe));
    clients.push(client);
    await once(client.socket, "connect");
    if (authenticate) assert.deepEqual(await client.request({ operation: "hello", token }), { id: "request-1", result: {} });
    return client;
  }
  return { pipe, token, environment, application, windows, connect };
}

test("the bridge uses a private authenticated local pipe and refuses IDE top-level targets", async (context) => {
  const fixture = await createBridgeFixture(context);
  assert.match(fixture.token, /^[a-f0-9]{64}$/);
  if (process.platform !== "win32") {
    assert.equal((await stat(dirname(fixture.pipe))).mode & 0o777, 0o700);
    assert.equal((await stat(fixture.pipe)).mode & 0o777, 0o600);
    assert.equal((await stat(fixture.pipe)).isSocket(), true);
  }
  const denied = await fixture.connect(false);
  assert.match((await denied.request({ operation: "hello", token: "incorrect" })).error as string, /authentication/);
  await waitFor(() => denied.socket.destroyed, "rejected authentication socket close");
  const noHello = await fixture.connect(false);
  assert.ok((await noHello.request({ operation: "open", sessionId: "forged", buildId: "build-1", url: runtimeUrl })).error);
  const client = await fixture.connect();
  assert.ok((await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: "vscode-file://vscode-app/workbench.html" })).error);
  fixture.windows[0].mainFrame.framesInSubtree = [fixture.windows[0].mainFrame];
  assert.match((await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl })).error as string, /existing/);
  assert.equal(fixture.windows[0].debugger.attachVersions.length, 0);
});

test("open acknowledges before target events and exposes only its iframe and recursively attached worker", async (context) => {
  const fixture = await createBridgeFixture(context);
  const client = await fixture.connect();
  const opened = await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl });
  assert.deepEqual(opened.result, {});
  await waitFor(() => client.packets.filter((packet) => packet.kind === "target").length === 2, "iframe and worker targets");
  const targetPackets = client.packets.filter((packet) => packet.kind === "target");
  assert.deepEqual(targetPackets.map((packet) => packet.targetId).sort(), ["runtime-1", "worker-1"]);
  assert.ok(client.packets.indexOf(opened) < client.packets.indexOf(targetPackets[0]));
  assert.deepEqual(fixture.windows[0].debugger.attachVersions, ["1.3"]);
  const command = (targetId: string, method: string, params: ProtocolRecord = {}) => client.request({ operation: "command", sessionId: "runtime", targetId, method, params });
  assert.deepEqual((await command("worker-1", "Runtime.getHeapUsage")).result, { usedSize: 1024, totalSize: 2048 });
  assert.ok((await command("IDE-1", "Runtime.getHeapUsage")).error);
  assert.ok((await command("foreign-worker", "Runtime.getHeapUsage")).error);
  assert.ok((await command("worker-1", "Runtime.evaluate", { expression: "process" })).error);
  assert.ok((await command("worker-1", "Target.getTargets")).error);
  await command("worker-1", "Debugger.enable");
  assert.equal((await command("worker-1", "Debugger.getScriptSource", { scriptId: "script-1" })).error, undefined);
  const beforeRootEvent = client.packets.length;
  fixture.windows[0].debugger.emitProtocol("Debugger.scriptParsed", { scriptId: "IDE-secret", url: "vscode-file://workbench.js", executionContextId: 101 });
  await wait(15);
  assert.equal(client.packets.length, beforeRootEvent);
});

test("the bridge discovers runtime targets through a nested Webview OOPIF without authorizing same-URL foreign iframes", async (context) => {
  const fixture = await createBridgeFixture(context, { nestedFrameTree: true });
  const client = await fixture.connect();
  const opened = await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl });
  assert.equal(opened.error, undefined);
  assert.deepEqual(opened.result, {});
  await waitFor(() => client.packets.filter((packet) => packet.kind === "target").length === 2, "nested runtime iframe and worker targets");
  const targets = client.packets.filter((packet) => packet.kind === "target");
  assert.deepEqual(targets.map((packet) => packet.targetId).sort(), ["runtime-1", "worker-1"]);
  assert.ok(client.packets.indexOf(opened) < client.packets.indexOf(targets[0]));
  const debuggerTransport = fixture.windows[0].debugger;
  const frameTreeSessions = debuggerTransport.commands.filter((command) => command.method === "Page.getFrameTree").map((command) => command.cdpSessionId);
  assert.ok(frameTreeSessions.includes(undefined));
  assert.ok(frameTreeSessions.includes("outer-session-1"));
  assert.ok(frameTreeSessions.includes("iframe-session-1"));
  const command = (targetId: string) => client.request({ operation: "command", sessionId: "runtime", targetId, method: "Runtime.getHeapUsage" });
  for (const targetId of ["runtime-1", "worker-1"]) {
    assert.deepEqual((await command(targetId)).result, { usedSize: 1024, totalSize: 2048 });
  }
  for (const targetId of ["IDE-1", "webview-1", "foreign-iframe"]) assert.ok((await command(targetId)).error, targetId);
  assert.equal(debuggerTransport.commands.some((command) => command.method === "Target.attachToTarget" && command.params.targetId === "foreign-iframe"), false);
});

test("active CPU and heap recordings reject duplicate starts, restart after stop and clean up on close", async (context) => {
  const fixture = await createBridgeFixture(context);
  const client = await fixture.connect();
  assert.deepEqual((await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl })).result, {});
  const debuggerTransport = fixture.windows[0].debugger;
  const rootCallFrame = { functionName: "(root)", scriptId: "0", url: "", lineNumber: -1, columnNumber: -1 };
  const recordings = [
    { startMethod: "Profiler.start", stopMethod: "Profiler.stop", stopResult: { profile: {
      nodes: [{ id: 1, callFrame: rootCallFrame }], startTime: 0, endTime: 1, samples: [], timeDeltas: [],
    } } },
    { startMethod: "HeapProfiler.startSampling", stopMethod: "HeapProfiler.stopSampling", stopResult: { profile: {
      head: { id: 1, callFrame: rootCallFrame, selfSize: 0, children: [] }, samples: [],
    } } },
  ];
  const sendCommand = debuggerTransport.sendCommand.bind(debuggerTransport);
  debuggerTransport.sendCommand = async (method, params = {}, cdpSessionId) => {
    const result = await sendCommand(method, params, cdpSessionId);
    return recordings.find((recording) => recording.stopMethod === method)?.stopResult ?? result;
  };
  const command = (method: string) => client.request({ operation: "command", sessionId: "runtime", targetId: "worker-1", method });
  const commandSessions = (method: string) => debuggerTransport.commands.filter((entry) => entry.method === method).map((entry) => entry.cdpSessionId);

  for (const recording of recordings) {
    assert.deepEqual((await command(recording.startMethod)).result, {});
    assert.deepEqual(commandSessions(recording.startMethod), ["worker-session-1"]);
  }
  for (const recording of recordings) {
    assert.match((await command(recording.startMethod)).error as string, /already.*active/);
    assert.deepEqual(commandSessions(recording.startMethod), ["worker-session-1"]);
  }
  for (const recording of recordings) {
    assert.deepEqual((await command(recording.stopMethod)).result, recording.stopResult);
    assert.deepEqual(commandSessions(recording.stopMethod), ["worker-session-1"]);
    assert.deepEqual((await command(recording.startMethod)).result, {});
    assert.deepEqual(commandSessions(recording.startMethod), ["worker-session-1", "worker-session-1"]);
  }

  assert.deepEqual((await client.request({ operation: "close", sessionId: "runtime" })).result, {});
  for (const recording of recordings) {
    assert.deepEqual(commandSessions(recording.stopMethod), ["worker-session-1", "worker-session-1"]);
  }
  assert.equal(debuggerTransport.detachCount, 1);
  assert.equal(debuggerTransport.isAttached(), false);
  assert.equal(debuggerTransport.listenerCount("message"), 0);
  assert.equal(debuggerTransport.listenerCount("detach"), 0);
  assert.equal(fixture.windows[0].listenerCount("did-frame-navigate"), 0);
});

test("connection/session/window ownership prevents cross-window target reuse", async (context) => {
  const secondUrl = runtimeUrl.replace("a".repeat(64), "b".repeat(64));
  const fixture = await createBridgeFixture(context, { windows: [new FakeContents(1), new FakeContents(2, secondUrl)] });
  const first = await fixture.connect();
  const second = await fixture.connect();
  assert.equal((await first.request({ operation: "open", sessionId: "first", buildId: "build-1", url: runtimeUrl })).error, undefined);
  assert.ok((await second.request({ operation: "open", sessionId: "second", buildId: "build-1", url: runtimeUrl })).error);
  assert.equal((await second.request({ operation: "open", sessionId: "second", buildId: "build-2", url: secondUrl })).error, undefined);
  assert.ok((await first.request({ operation: "command", sessionId: "first", targetId: "worker-2", method: "Runtime.getHeapUsage" })).error);
  assert.ok((await second.request({ operation: "command", sessionId: "first", targetId: "worker-1", method: "Runtime.getHeapUsage" })).error);
  assert.ok((await first.request({ operation: "close", sessionId: "second" })).error);
  await first.request({ operation: "close", sessionId: "first" });
  assert.equal(fixture.windows[0].debugger.detachCount, 1);
  assert.equal(fixture.windows[1].debugger.detachCount, 0);
});

test("navigation away revokes paused targets by detaching without commands to the old frame", async (context) => {
  const fixture = await createBridgeFixture(context);
  const client = await fixture.connect();
  await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl });
  await client.request({ operation: "command", sessionId: "runtime", targetId: "worker-1", method: "Debugger.enable" });
  fixture.windows[0].debugger.emitProtocol("Debugger.paused", { reason: "other", callFrames: [{ callFrameId: "paused-frame",
    location: { scriptId: "script-1", lineNumber: 1 }, scopeChain: [{ type: "local", object: { objectId: "scope-object" } }],
  }] }, "worker-session-1");
  const previousCommandCount = fixture.windows[0].debugger.commands.length;
  fixture.windows[0].runtimeFrame.url = "https://unrelated.example.test/";
  fixture.windows[0].emit("did-frame-navigate");
  await waitFor(() => fixture.windows[0].debugger.detachCount === 1, "navigation detach");
  assert.equal(fixture.windows[0].debugger.listenerCount("message"), 0);
  assert.equal(fixture.windows[0].debugger.listenerCount("detach"), 0);
  assert.equal(fixture.windows[0].listenerCount("did-frame-navigate"), 0);
  assert.deepEqual(fixture.windows[0].debugger.commands.slice(previousCommandCount), []);
  assert.ok((await client.request({ operation: "command", sessionId: "runtime", targetId: "worker-1", method: "Runtime.getHeapUsage" })).error);
});

test("window teardown revokes targets without sending cleanup commands into a dying frame", async (context) => {
  const fixture = await createBridgeFixture(context);
  const client = await fixture.connect();
  await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl });
  const contents = fixture.windows[0];
  const debuggerTransport = contents.debugger;
  const previousCommandCount = debuggerTransport.commands.length;

  // Chromium can destroy the iframe before its owning WebContents is destroyed.
  contents.runtimeFrame.detached = true;
  debuggerTransport.emitProtocol("Target.detachedFromTarget", { sessionId: "iframe-session-1" });
  assert.equal(contents.isDestroyed(), false);
  for (let checkpoint = 0; checkpoint < 10; checkpoint += 1) await Promise.resolve();
  assert.equal(debuggerTransport.detachCount, 0, "Native detach must wait past the debugger callback's microtasks.");
  await waitFor(() => debuggerTransport.detachCount === 1, "teardown detach");
  assert.deepEqual(debuggerTransport.commands.slice(previousCommandCount), []);
  await waitFor(() => client.packets.filter((packet) => packet.kind === "removed").length === 2, "teardown target revocation");
  assert.equal(debuggerTransport.listenerCount("message"), 0);
  assert.equal(debuggerTransport.listenerCount("detach"), 0);
  assert.ok((await client.request({ operation: "command", sessionId: "runtime", targetId: "worker-1", method: "Runtime.getHeapUsage" })).error);
});

test("target destruction notifications do not send commands to a detached worker session", async (context) => {
  for (const notification of ["Target.detachedFromTarget", "Target.targetDestroyed"]) {
    const fixture = await createBridgeFixture(context);
    const client = await fixture.connect();
    await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl });
    const debuggerTransport = fixture.windows[0].debugger;
    const previousCommandCount = debuggerTransport.commands.length;
    debuggerTransport.emitProtocol(notification, notification === "Target.detachedFromTarget"
      ? { sessionId: "worker-session-1" } : { targetId: "worker-1" });
    await waitFor(() => client.packets.some((packet) => packet.kind === "removed" && packet.targetId === "worker-1"), "worker revocation");
    assert.deepEqual(debuggerTransport.commands.slice(previousCommandCount), []);
    assert.equal(debuggerTransport.isAttached(), true, "The live iframe must keep its debugger.");
    assert.deepEqual((await client.request({ operation: "command", sessionId: "runtime", targetId: "runtime-1", method: "Runtime.getHeapUsage" })).result,
      { usedSize: 1024, totalSize: 2048 });
  }
});

test("frame teardown during an in-flight graceful close prevents subsequent cleanup commands", async (context) => {
  const fixture = await createBridgeFixture(context, { shortenTimeouts: true });
  const client = await fixture.connect();
  await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl });
  const contents = fixture.windows[0];
  const debuggerTransport = contents.debugger;
  debuggerTransport.hangMethod = "Runtime.runIfWaitingForDebugger";
  const closing = client.request({ operation: "close", sessionId: "runtime" });
  await waitFor(() => debuggerTransport.commands.some((command) => command.method === debuggerTransport.hangMethod), "in-flight cleanup");
  contents.runtimeFrame.detached = true;
  const previousCommandCount = debuggerTransport.commands.length;
  assert.equal((await closing).error, undefined);
  assert.deepEqual(debuggerTransport.commands.slice(previousCommandCount), []);
  assert.equal(debuggerTransport.detachCount, 1);
});

test("the bridge never detaches a debugger it did not attach", async (context) => {
  const contents = new FakeContents(1);
  contents.debugger.attached = true;
  const fixture = await createBridgeFixture(context, { windows: [contents] });
  const client = await fixture.connect();
  assert.match((await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl })).error as string, /already/);
  client.socket.destroy();
  await wait(15);
  assert.equal(contents.debugger.detachCount, 0);
  assert.equal(contents.debugger.isAttached(), true);
});

test("cleanup does not detach a replacement debugger acquired after our attachment is lost", async (context) => {
  const fixture = await createBridgeFixture(context, { shortenTimeouts: true });
  const client = await fixture.connect();
  await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl });
  const debuggerTransport = fixture.windows[0].debugger;
  debuggerTransport.hangMethod = "Runtime.runIfWaitingForDebugger";
  const closing = client.request({ operation: "close", sessionId: "runtime" });
  await waitFor(() => debuggerTransport.commands.some((command) => command.method === "Runtime.runIfWaitingForDebugger"), "cleanup command");
  debuggerTransport.attached = false;
  debuggerTransport.emit("detach", {}, "replaced_with_devtools");
  debuggerTransport.attached = true;
  assert.equal((await closing).error, undefined);
  assert.equal(debuggerTransport.detachCount, 0);
  assert.equal(debuggerTransport.isAttached(), true);
  assert.equal(debuggerTransport.listenerCount("detach"), 0);
});

test("every command rechecks the current target URL even without a navigation notification", async (context) => {
  const fixture = await createBridgeFixture(context);
  const client = await fixture.connect();
  await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl });
  fixture.windows[0].debugger.workerTarget.url = "https://unrelated.example.test/worker.js";
  const response = await client.request({ operation: "command", sessionId: "runtime", targetId: "worker-1", method: "Runtime.getHeapUsage" });
  assert.match(response.error as string, /no longer belongs/);
  assert.equal(fixture.windows[0].debugger.commands.some((command) => command.method === "Runtime.getHeapUsage"), false);
  await waitFor(() => fixture.windows[0].debugger.commands.some((command) => command.method === "Debugger.resume" && command.cdpSessionId === "worker-session-1"), "removed worker resumption");
});

test("socket disconnection removes listeners and resumes all owned runtime targets", async (context) => {
  const fixture = await createBridgeFixture(context);
  const client = await fixture.connect();
  await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl });
  client.socket.destroy();
  await waitFor(() => fixture.windows[0].debugger.detachCount === 1, "disconnected socket cleanup");
  assert.equal(fixture.windows[0].debugger.listenerCount("message"), 0);
  for (const cdpSessionId of ["iframe-session-1", "worker-session-1"]) {
    assert.ok(fixture.windows[0].debugger.commands.some((command) => command.method === "Debugger.resume" && command.cdpSessionId === cdpSessionId));
  }
});

test("CDP timeouts close and detach without blocking the main event loop", async (context) => {
  const fixture = await createBridgeFixture(context, { shortenTimeouts: true });
  const client = await fixture.connect();
  await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl });
  fixture.windows[0].debugger.hangMethod = "Runtime.getHeapUsage";
  const result = await client.request({ operation: "command", sessionId: "runtime", targetId: "worker-1", method: "Runtime.getHeapUsage" });
  assert.match(result.error as string, /timed out/);
  await waitFor(() => fixture.windows[0].debugger.detachCount === 1, "timeout cleanup");
});

test("before-quit removes the private endpoint and inherited credentials", async (context) => {
  const fixture = await createBridgeFixture(context);
  const client = await fixture.connect();
  await client.request({ operation: "open", sessionId: "runtime", buildId: "build-1", url: runtimeUrl });
  fixture.application.emit("before-quit");
  assert.equal(fixture.environment.DIMINA_DEBUG_PIPE, undefined);
  assert.equal(fixture.environment.DIMINA_DEBUG_TOKEN, undefined);
  if (process.platform !== "win32") await assert.rejects(stat(dirname(fixture.pipe)), { code: "ENOENT" });
  await waitFor(() => fixture.windows[0].debugger.detachCount === 1, "quit cleanup");
});
