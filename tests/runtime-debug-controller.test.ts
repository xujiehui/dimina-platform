import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import type { ToolPreviewSession } from "@dimina-studio/contracts/tool-service";
import type { RuntimeDebugCommand, RuntimeDebugState } from "../packages/contracts/src/runtime-debug.js";
import type { RuntimeDebugEvent } from "../apps/vscode-extension/src/runtime-debug-client.js";
import type { RuntimeDebugController } from "../apps/vscode-extension/src/runtime-debug-controller.js";

const nativeRequire = createRequire(import.meta.url);
const bundle = build({
  absWorkingDir: fileURLToPath(new URL("..", import.meta.url)),
  entryPoints: ["apps/vscode-extension/src/runtime-debug-controller.ts"], bundle: true, write: false,
  platform: "node", format: "cjs", target: "node22", external: ["vscode", "./runtime-debug-client.js"],
});

type ProtocolValue = Record<string, unknown>;
interface CommandCall { sessionId: string; targetId: string; method: string; params: ProtocolValue }

function lastCommand(calls: CommandCall[], method: string): CommandCall | undefined {
  return calls.filter((call) => call.method === method).at(-1);
}

function createSession(ticket = "a".repeat(64)): ToolPreviewSession {
  return {
    sessionId: randomUUID(), workspaceId: randomUUID(), buildId: randomUUID(), artifactDigest: "b".repeat(64),
    url: `http://127.0.0.1:43123/${ticket}/index.html`,
  };
}

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Value>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

function cpuProfile(url = "app.js") {
  return {
    startTime: 1_000, endTime: 4_000,
    nodes: [{ id: 1, callFrame: { functionName: "renderPage", url, lineNumber: 4, columnNumber: 0, scriptId: "17" }, children: [] }],
    samples: [1, 1], timeDeltas: [1_000, 2_000],
  };
}

function heapProfile(url = "app.js") {
  return {
    head: { id: 1, callFrame: { functionName: "createPage", url, lineNumber: 7, columnNumber: 0, scriptId: "17" }, selfSize: 4_096, children: [] },
    samples: [{ size: 4_096, nodeId: 1, ordinal: 1 }],
  };
}

async function createFixture(context: TestContext) {
  const states: RuntimeDebugState[] = [];
  const output: string[] = [];
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const clients: MockClient[] = [];
  const writes: { destination: unknown; text: string }[] = [];
  const saveDialogs: unknown[] = [];
  let nextTimer = 0;
  let saveDialog: () => Promise<unknown> = async () => undefined;
  class MockClient {
    readonly calls: CommandCall[] = [];
    readonly closed: (string | undefined)[] = [];
    readonly handlers = new Map<string, (call: CommandCall) => ProtocolValue | Promise<ProtocolValue>>();
    connectGate?: Promise<void>;
    openGate?: Promise<ProtocolValue>;
    disposeGate?: Promise<void>;
    connectCalls = 0;
    session?: ToolPreviewSession;
    constructor(readonly onEvent: (event: RuntimeDebugEvent) => void, readonly onFailure: (error: Error) => void) { clients.push(this); }
    async connect(): Promise<void> { this.connectCalls += 1; await Promise.resolve(); await this.connectGate; }
    async open(session: ToolPreviewSession): Promise<ProtocolValue> { this.session = session; return await this.openGate ?? {}; }
    async command(sessionId: string, targetId: string, method: string, params: ProtocolValue = {}): Promise<ProtocolValue> {
      const call = structuredClone({ sessionId, targetId, method, params });
      this.calls.push(call);
      const handler = this.handlers.get(method);
      if (handler) return await handler(call);
      if (method === "Debugger.getScriptSource") return { scriptSource: "const page = 1;" };
      if (method === "Runtime.getProperties") return { result: [] };
      if (method === "Profiler.stop") return { profile: cpuProfile() };
      if (method === "HeapProfiler.stopSampling") return { profile: heapProfile() };
      if (method === "Runtime.getHeapUsage") return { usedSize: 1_024, totalSize: 4_096 };
      return {};
    }
    async dispose(sessionId?: string): Promise<void> { this.closed.push(sessionId); await this.disposeGate; }
    announce(targetId = "worker-1", type: "worker" | "iframe" = "worker"): void {
      assert.ok(this.session);
      this.onEvent({ sessionId: this.session.sessionId, targetId, kind: "target", target: { targetId, type, url: this.session.url } });
    }
    event(method: string, params: ProtocolValue, targetId = "worker-1"): void {
      assert.ok(this.session);
      this.onEvent({ sessionId: this.session.sessionId, targetId, kind: "event", method, params });
    }
    remove(targetId = "worker-1"): void {
      assert.ok(this.session);
      this.onEvent({ sessionId: this.session.sessionId, targetId, kind: "removed" });
    }
  }
  const controllerModule = { exports: {} as { RuntimeDebugController: typeof RuntimeDebugController } };
  runInNewContext((await bundle).outputFiles[0].text, {
    module: controllerModule, exports: controllerModule.exports, Buffer, structuredClone, URL,
    require: (specifier: string) => specifier === "vscode" ? {
      window: { showSaveDialog: async (options: unknown) => { saveDialogs.push(options); return await saveDialog(); } },
      workspace: { fs: { writeFile: async (destination: unknown, bytes: Uint8Array) => { writes.push({ destination, text: Buffer.from(bytes).toString("utf8") }); } } },
    } : specifier === "./runtime-debug-client.js" ? { RuntimeDebugClient: MockClient } : nativeRequire(specifier),
    setTimeout: (callback: () => void, delay: number) => { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: (timer: number) => { timers.delete(timer); },
  });
  const controller = new controllerModule.exports.RuntimeDebugController((state) => states.push(state), (message) => output.push(message));
  context.after(async () => { controller.dispose(); await nextTurn(); });
  return {
    controller, clients, states, output, timers, writes, saveDialogs,
    get state() { assert.ok(states.at(-1)); return states.at(-1)!; },
    get client() { assert.ok(clients.at(-1)); return clients.at(-1)!; },
    execute(command: RuntimeDebugCommand, epoch = states.at(-1)!.epoch) { return controller.execute(command, epoch); },
    setSaveDialog(handler: typeof saveDialog) { saveDialog = handler; },
    async flush() { await nextTurn(); },
    async fireTimers() {
      for (const [timer, entry] of [...timers]) { timers.delete(timer); entry.callback(); }
      await nextTurn();
    },
  };
}

async function attachWorker(fixture: Awaited<ReturnType<typeof createFixture>>, session = createSession()) {
  await fixture.controller.attach(session);
  fixture.client.announce();
  await fixture.flush();
  return session;
}

function sendRequest(client: Awaited<ReturnType<typeof createFixture>>["client"], requestId: string, url: string, timestamp = 10) {
  client.event("Network.requestWillBeSent", {
    requestId, timestamp, wallTime: 1_700_000_000 + timestamp, type: "Fetch",
    request: { method: "POST", url, headers: { Authorization: "Bearer secret", Cookie: "ticket=secret", "X-Api-Key": "secret", Accept: "application/json" }, postData: `{"url":"${url}"}` },
  });
}

function finishRequest(client: Awaited<ReturnType<typeof createFixture>>["client"], requestId: string, timestamp = 10.25) {
  client.event("Network.responseReceived", { requestId, timestamp: timestamp - 0.1, response: { status: 200, mimeType: "application/json", headers: { "Set-Cookie": "secret", "Content-Type": "application/json" } } });
  client.event("Network.loadingFinished", { requestId, timestamp, encodedDataLength: 512 });
}

test("replacement epochs reject old connect, open, command results and events", async (context) => {
  const fixture = await createFixture(context);
  const firstSession = createSession();
  const firstAttach = fixture.controller.attach(firstSession);
  const firstClient = fixture.client;
  const pendingConnect = deferred<void>();
  firstClient.connectGate = pendingConnect.promise;
  // The second attach happens before the first connect continuation can open a session.
  const replacement = createSession("c".repeat(64));
  await fixture.controller.attach(replacement);
  const secondClient = fixture.client;
  secondClient.announce();
  await fixture.flush();
  pendingConnect.resolve();
  await firstAttach;
  assert.equal(firstClient.session, undefined);
  assert.equal(fixture.state.connected, true);
  const currentEpoch = fixture.state.epoch;
  firstClient.onEvent({ sessionId: firstSession.sessionId, targetId: "forged-old", kind: "target", target: { targetId: "forged-old", type: "worker", url: firstSession.url } });
  firstClient.onFailure(new Error("late old failure"));
  assert.equal(fixture.state.epoch, currentEpoch);
  assert.equal(fixture.state.targets.length, 1);
  await fixture.execute({ action: "debug", control: "pause" }, currentEpoch - 1);
  assert.equal(secondClient.calls.some((call) => call.method === "Debugger.pause"), false);

  const sourceResult = deferred<ProtocolValue>();
  secondClient.handlers.set("Debugger.getScriptSource", () => sourceResult.promise);
  secondClient.event("Debugger.scriptParsed", { scriptId: "17", url: replacement.url.replace("index.html", "app.js"), startLine: 9 });
  const readSource = fixture.execute({ action: "source", scriptKey: fixture.state.scripts[0].key });
  fixture.controller.disconnect();
  const disconnectedEpoch = fixture.state.epoch;
  sourceResult.resolve({ scriptSource: "OLD SESSION CONTENT" });
  await readSource;
  await fixture.flush();
  assert.equal(fixture.state.epoch, disconnectedEpoch);
  assert.equal(fixture.state.connected, false);
  assert.equal(fixture.state.source, null);
  assert.deepEqual(fixture.state.targets, []);
  assert.ok(secondClient.closed.includes(replacement.sessionId));
});

test("disconnect during open never revives the preview and copied state cannot mutate the controller", async (context) => {
  const fixture = await createFixture(context);
  const session = createSession();
  const pendingOpen = deferred<ProtocolValue>();
  const attaching = fixture.controller.attach(session);
  fixture.client.openGate = pendingOpen.promise;
  await fixture.flush();
  fixture.controller.disconnect();
  const epoch = fixture.state.epoch;
  pendingOpen.resolve({ targets: [{ targetId: "stale-worker", type: "worker", url: session.url }] });
  await attaching;
  assert.equal(fixture.state.epoch, epoch);
  assert.equal(fixture.state.connected, false);
  assert.deepEqual(fixture.state.targets, []);
  await attachWorker(fixture);
  const attachedState: RuntimeDebugState = fixture.state;
  attachedState.targets[0].label = "mutated by consumer";
  await fixture.execute({ action: "network.record", enabled: false });
  assert.equal((fixture.state as RuntimeDebugState).targets[0].label, "Service (Dedicated Worker)");
});

test("rapid replacement waits for the previous window owner to release and skips superseded attaches", async (context) => {
  const fixture = await createFixture(context);
  await attachWorker(fixture);
  const previousClient = fixture.client;
  const closing = deferred<void>();
  previousClient.disposeGate = closing.promise;
  const secondAttach = fixture.controller.attach(createSession("c".repeat(64)));
  const secondClient = fixture.client;
  const finalSession = createSession("d".repeat(64));
  const finalAttach = fixture.controller.attach(finalSession);
  const finalClient = fixture.client;
  await fixture.flush();
  assert.equal(secondClient.connectCalls, 0);
  assert.equal(finalClient.connectCalls, 0);
  assert.equal(fixture.state.connected, false);
  closing.resolve();
  await Promise.all([secondAttach, finalAttach]);
  assert.equal(secondClient.connectCalls, 0, "A superseded pending preview must not acquire the shared window debugger.");
  assert.equal(finalClient.session?.sessionId, finalSession.sessionId);
  assert.equal(fixture.state.connected, true);
});

test("late source, heap, AppData and network results cannot overwrite a replacement using the same target ID", async (context) => {
  const fixture = await createFixture(context);
  await attachWorker(fixture);
  const previousClient = fixture.client;
  const source = deferred<ProtocolValue>();
  const heap = deferred<ProtocolValue>();
  const appdata = deferred<ProtocolValue>();
  const body = deferred<ProtocolValue>();
  previousClient.handlers.set("Debugger.getScriptSource", () => source.promise);
  previousClient.handlers.set("Runtime.getHeapUsage", () => heap.promise);
  previousClient.handlers.set("Runtime.evaluate", () => appdata.promise);
  previousClient.handlers.set("Network.getResponseBody", () => body.promise);
  previousClient.event("Debugger.scriptParsed", { scriptId: "17", url: "old.js" });
  sendRequest(previousClient, "reused-request", "https://example.test/old");
  finishRequest(previousClient, "reused-request");
  const operations = [
    fixture.execute({ action: "source", scriptKey: fixture.state.scripts[0].key }),
    fixture.execute({ action: "memory.refresh" }),
    fixture.execute({ action: "appdata.refresh" }),
    fixture.execute({ action: "network.select", requestKey: fixture.state.network.requests[0].key }),
  ];
  await attachWorker(fixture, createSession("c".repeat(64)));
  fixture.client.event("Debugger.scriptParsed", { scriptId: "17", url: "new.js" });
  await fixture.execute({ action: "source", scriptKey: fixture.state.scripts[0].key });
  const expected = structuredClone(fixture.state);
  source.resolve({ scriptSource: "stale source" });
  heap.resolve({ usedSize: 999_999, totalSize: 999_999 });
  appdata.resolve({ result: { value: { capturedAt: 1, globalData: "stale", pages: [], truncated: false } } });
  body.resolve({ body: "stale body", base64Encoded: false });
  await Promise.all(operations);
  assert.deepEqual(fixture.state, expected);
});

test("opaque source and breakpoint keys route real commands only to the current selected target", async (context) => {
  const fixture = await createFixture(context);
  const session = await attachWorker(fixture);
  fixture.client.announce("iframe-1", "iframe");
  await fixture.flush();
  assert.equal(fixture.state.selectedTargetId, "worker-1");
  for (const method of ["Runtime.enable", "Debugger.enable", "Network.enable", "Profiler.enable", "HeapProfiler.enable"]) {
    assert.ok(fixture.client.calls.some((call) => call.method === method && call.targetId === "worker-1"));
  }
  fixture.client.event("Debugger.scriptParsed", { scriptId: "17", url: session.url.replace("index.html", "app.js"), startLine: 12 });
  fixture.client.event("Debugger.scriptParsed", { scriptId: "17", url: "", startLine: 2 }, "iframe-1");
  const script = fixture.state.scripts[0];
  assert.match(script.key, /^[a-f0-9-]{36}$/);
  assert.equal(script.url, "[preview]/app.js");
  assert.equal(script.startLine, 12);
  assert.equal(fixture.state.scripts[1].url, "eval-17.js");
  fixture.client.handlers.set("Debugger.getScriptSource", () => ({ scriptSource: "x".repeat(600 * 1024) }));
  await fixture.execute({ action: "source", scriptKey: script.key });
  assert.equal(fixture.state.source?.text.length, 512 * 1024);
  assert.equal(fixture.state.source?.truncated, true);
  fixture.client.handlers.set("Debugger.setBreakpoint", () => ({ breakpointId: "real-breakpoint-17", actualLocation: { scriptId: "17", lineNumber: 16 } }));
  const breakpoint = { action: "breakpoint", scriptKey: script.key, lineNumber: 14, enabled: true, condition: "page.ready === true" } as const;
  await fixture.execute(breakpoint);
  const setCall = lastCommand(fixture.client.calls, "Debugger.setBreakpoint");
  assert.deepEqual(setCall, {
    sessionId: session.sessionId, targetId: "worker-1", method: "Debugger.setBreakpoint",
    params: { location: { scriptId: "17", lineNumber: 14, columnNumber: 0 }, condition: "page.ready === true" },
  });
  assert.equal(fixture.state.breakpoints[0].actualLineNumber, 16);
  assert.notEqual(fixture.state.breakpoints[0].key, "real-breakpoint-17");
  await fixture.execute({ ...breakpoint, enabled: false });
  assert.deepEqual(lastCommand(fixture.client.calls, "Debugger.removeBreakpoint")?.params, { breakpointId: "real-breakpoint-17" });
  const callsBeforeForgery = fixture.client.calls.length;
  await fixture.execute({ ...breakpoint, scriptKey: "17" });
  await fixture.execute({ action: "source", scriptKey: fixture.state.scripts[1].key });
  await fixture.execute({ action: "debug", control: "evaluate" } as never);
  await fixture.execute({ action: "debug", control: "stepInto" });
  assert.equal(fixture.client.calls.length, callsBeforeForgery, "Forged script IDs, cross-target sources and unpaused stepping must not reach CDP.");
  await fixture.execute({ action: "debug", control: "pause" });
  fixture.client.event("Debugger.paused", { reason: "other", callFrames: [] });
  for (const control of ["stepOver", "stepInto", "stepOut", "resume"] as const) await fixture.execute({ action: "debug", control });
  assert.deepEqual(fixture.client.calls.filter((call) => /^Debugger\.(pause|stepOver|stepInto|stepOut|resume)$/.test(call.method)).map((call) => call.method),
    ["Debugger.pause", "Debugger.stepOver", "Debugger.stepInto", "Debugger.stepOut", "Debugger.resume"]);
  await fixture.execute({ action: "exceptions", enabled: true });
  assert.equal(fixture.state.pauseOnExceptions, true);
  assert.deepEqual(lastCommand(fixture.client.calls, "Debugger.setPauseOnExceptions")?.params, { state: "uncaught" });
});

test("paused scopes ignore getters, expand only registered objects and reject resumed frame/object keys", async (context) => {
  const fixture = await createFixture(context);
  await attachWorker(fixture);
  fixture.client.event("Debugger.scriptParsed", { scriptId: "script-1", url: "app.js", startLine: 0 });
  fixture.client.handlers.set("Runtime.getProperties", (call) => ({ result: call.params.objectId === "scope-secret" ? [
    { name: "plain", value: { type: "number", value: 42 }, isOwn: true },
    { name: "getter", get: { type: "function", objectId: "getter-secret" }, isOwn: true },
    { name: "nested", value: { type: "object", description: "Object", objectId: "child-secret" }, isOwn: true },
  ] : [{ name: "child", value: { type: "string", value: "bounded value" }, isOwn: true }] }));
  fixture.client.event("Debugger.paused", {
    reason: "breakpoint", callFrames: [{ callFrameId: "frame-secret", functionName: "onLoad", location: { scriptId: "script-1", lineNumber: 4 },
      scopeChain: [{ type: "local", object: { objectId: "scope-secret", type: "object" } }] }],
  });
  await fixture.flush();
  assert.equal(fixture.state.variables.length, 2);
  assert.deepEqual(fixture.state.variables.map((property) => property.name), ["plain", "nested"]);
  assert.equal(fixture.state.variables[0].value, "42");
  const propertiesCall = lastCommand(fixture.client.calls, "Runtime.getProperties");
  assert.deepEqual(propertiesCall?.params, { objectId: "scope-secret", ownProperties: true, accessorPropertiesOnly: false, generatePreview: false });
  const nestedKey = fixture.state.variables[1].objectKey;
  assert.ok(nestedKey);
  assert.notEqual(nestedKey, "child-secret");
  await fixture.execute({ action: "scope", objectKey: nestedKey });
  assert.equal(fixture.state.variables[0].name, "child");
  const frameKey = fixture.state.selectedFrameKey;
  assert.ok(frameKey);
  const staleScopeKey = fixture.state.pause!.frames[0].scopes[0].objectKey;
  fixture.client.event("Debugger.resumed", {});
  const callsBeforeStaleSelections = fixture.client.calls.length;
  await fixture.execute({ action: "scope", objectKey: staleScopeKey });
  await fixture.execute({ action: "scope", objectKey: "scope-secret" });
  await fixture.execute({ action: "frame", frameKey });
  assert.equal(fixture.client.calls.length, callsBeforeStaleSelections);
  assert.equal(fixture.state.pause, null);
  assert.deepEqual(fixture.state.variables, []);
});

test("network redacts secrets, follows redirect timing, does not fetch pending bodies, and retains pending completion when recording stops", async (context) => {
  const fixture = await createFixture(context);
  const session = await attachWorker(fixture);
  const url = session.url.replace("index.html", "api/data");
  sendRequest(fixture.client, "request-1", url);
  const firstKey = fixture.state.network.requests[0].key;
  await fixture.execute({ action: "network.select", requestKey: firstKey });
  assert.equal(fixture.client.calls.some((call) => call.method === "Network.getResponseBody"), false);
  assert.equal(fixture.state.network.details?.requestHeaders.find((header) => header.name === "Authorization")?.value, "[redacted]");
  assert.equal(fixture.state.network.details?.requestHeaders.find((header) => header.name === "Cookie")?.value, "[redacted]");
  assert.equal(fixture.state.network.details?.requestHeaders.find((header) => header.name === "X-Api-Key")?.value, "[redacted]");
  fixture.client.event("Network.requestWillBeSent", {
    requestId: "request-1", timestamp: 10.1, wallTime: 1_700_000_010.1, type: "Fetch",
    redirectResponse: { status: 302, mimeType: "text/html", headers: { Location: url } },
    request: { url: `${url}/final`, method: "GET", headers: {} },
  });
  assert.equal(fixture.state.network.requests.length, 2);
  assert.notEqual(fixture.state.network.requests[1].key, firstKey);
  assert.equal(fixture.state.network.requests[0].status, 302);
  assert.equal(fixture.state.network.requests[0].finished, true);
  assert.ok(Math.abs(fixture.state.network.requests[0].durationMs - 100) < 0.001);
  const finalKey = fixture.state.network.requests[1].key;
  await fixture.execute({ action: "network.record", enabled: false });
  sendRequest(fixture.client, "ignored", "https://example.test/ignored");
  finishRequest(fixture.client, "request-1", 10.4);
  const final = fixture.state.network.requests[1];
  assert.equal(final.finished, true);
  assert.equal(final.status, 200);
  assert.ok(Math.abs(final.durationMs - 300) < 0.001);
  assert.equal(final.transferBytes, 512);
  assert.equal(fixture.state.network.requests.length, 2);
  fixture.client.handlers.set("Network.getResponseBody", () => ({ body: `${url}\n${"x".repeat(70 * 1024)}`, base64Encoded: false }));
  await fixture.execute({ action: "network.select", requestKey: finalKey });
  assert.equal(fixture.state.network.details?.bodyTruncated, true);
  assert.equal(Buffer.byteLength(fixture.state.network.details!.body), 64 * 1024);
  assert.equal(fixture.state.network.details?.responseHeaders.find((header) => header.name === "Set-Cookie")?.value, "[redacted]");
  assert.equal(JSON.stringify(fixture.state.network).includes("a".repeat(64)), false);
  assert.equal(fixture.state.network.requests[0].startedAt, 1_700_000_010_000);
});

test("network selection races and clear drop late bodies without recreating requests", async (context) => {
  const fixture = await createFixture(context);
  await attachWorker(fixture);
  sendRequest(fixture.client, "first", "https://example.test/first");
  finishRequest(fixture.client, "first");
  sendRequest(fixture.client, "second", "https://example.test/second");
  finishRequest(fixture.client, "second");
  const [first, second] = fixture.state.network.requests;
  const firstBody = deferred<ProtocolValue>();
  const secondBody = deferred<ProtocolValue>();
  fixture.client.handlers.set("Network.getResponseBody", (call) => call.params.requestId === "first" ? firstBody.promise : secondBody.promise);
  const selectFirst = fixture.execute({ action: "network.select", requestKey: first.key });
  const selectSecond = fixture.execute({ action: "network.select", requestKey: second.key });
  firstBody.resolve({ body: "wrong old body", base64Encoded: false });
  await selectFirst;
  assert.equal(fixture.state.network.details?.requestKey, second.key);
  assert.equal(fixture.state.network.details?.body, "");
  await fixture.execute({ action: "network.clear" });
  secondBody.resolve({ body: "cleared body", base64Encoded: false });
  await selectSecond;
  fixture.client.event("Network.loadingFinished", { requestId: "second", timestamp: 12, encodedDataLength: 100 });
  assert.deepEqual(fixture.state.network.requests, []);
  assert.equal(fixture.state.network.details, null);
  sendRequest(fixture.client, "late-failure", "https://example.test/late-failure");
  finishRequest(fixture.client, "late-failure");
  const lateFailure = deferred<ProtocolValue>();
  fixture.client.handlers.set("Network.getResponseBody", () => lateFailure.promise);
  const selectingFailure = fixture.execute({ action: "network.select", requestKey: (fixture.state as RuntimeDebugState).network.requests[0].key });
  const previousError = fixture.state.error;
  await fixture.execute({ action: "network.clear" });
  lateFailure.reject(new Error("An obsolete request failed after clear"));
  await selectingFailure;
  assert.equal(fixture.state.error, previousError, "A stale selection must not write errors either.");
  await fixture.execute({ action: "network.select", requestKey: second.key });
  assert.equal(fixture.state.network.details, null);
});

test("binary and failed network responses are never decoded or fetched as ordinary text", async (context) => {
  const fixture = await createFixture(context);
  await attachWorker(fixture);
  sendRequest(fixture.client, "binary", "https://example.test/binary");
  finishRequest(fixture.client, "binary");
  fixture.client.handlers.set("Network.getResponseBody", () => ({ body: "c2VjcmV0", base64Encoded: true }));
  await fixture.execute({ action: "network.select", requestKey: fixture.state.network.requests[0].key });
  assert.match(fixture.state.network.details!.body, /Binary\/base64/);
  assert.equal(fixture.state.network.details!.body.includes("secret"), false);
  sendRequest(fixture.client, "failed", "https://example.test/failed");
  fixture.client.event("Network.loadingFailed", { requestId: "failed", timestamp: 10.5, errorText: "net::ERR_ABORTED" });
  const callsBeforeFailedSelection = fixture.client.calls.length;
  await fixture.execute({ action: "network.select", requestKey: fixture.state.network.requests[1].key });
  assert.equal(fixture.client.calls.length, callsBeforeFailedSelection);
  assert.equal(fixture.state.network.requests[1].failed, true);
  assert.equal(fixture.state.network.requests[1].durationMs, 500);
});

test("CPU and heap sampling use real CDP, stop within 60 seconds and disconnect resumes then closes", async (context) => {
  const fixture = await createFixture(context);
  const session = await attachWorker(fixture);
  fixture.client.announce("iframe-1", "iframe");
  await fixture.flush();
  await fixture.execute({ action: "profile.start" });
  await fixture.execute({ action: "memory.start" });
  assert.equal(fixture.state.performance.recording, true);
  assert.equal(fixture.state.memory.sampling, true);
  assert.deepEqual(fixture.client.calls.find((call) => call.method === "Profiler.setSamplingInterval")?.params, { interval: 1_000 });
  assert.deepEqual(fixture.client.calls.find((call) => call.method === "HeapProfiler.startSampling")?.params, {
    samplingInterval: 32_768, includeObjectsCollectedByMajorGC: false, includeObjectsCollectedByMinorGC: false,
  });
  assert.equal(fixture.timers.size, 2);
  assert.ok([...fixture.timers.values()].every((timer) => timer.delay === 60_000));
  await fixture.execute({ action: "target", targetId: "iframe-1" });
  assert.equal(fixture.state.selectedTargetId, "worker-1");
  await fixture.fireTimers();
  assert.equal(fixture.state.performance.recording, false);
  assert.equal(fixture.state.performance.samples, 2);
  assert.equal(fixture.state.performance.durationMs, 3);
  assert.equal(fixture.state.performance.functions[0].name, "renderPage");
  assert.equal(fixture.state.performance.canExport, true);
  assert.equal(fixture.state.memory.sampling, false);
  assert.equal(fixture.state.memory.sampledBytes, 4_096);
  assert.equal(fixture.state.memory.canExport, true);
  await fixture.execute({ action: "memory.refresh" });
  assert.equal(fixture.state.memory.heapUsedBytes, 1_024);
  assert.equal(fixture.state.memory.heapTotalBytes, 4_096);
  await fixture.execute({ action: "profile.start" });
  await fixture.execute({ action: "memory.start" });
  fixture.client.event("Debugger.paused", { reason: "other", callFrames: [] });
  const client = fixture.client;
  const beforeClose = client.calls.length;
  fixture.controller.disconnect();
  assert.equal(fixture.state.performance.recording, false);
  assert.equal(fixture.state.memory.sampling, false);
  assert.equal(fixture.timers.size, 0);
  await fixture.flush();
  const cleanupMethods = client.calls.slice(beforeClose).map((call) => call.method);
  assert.ok(cleanupMethods.includes("Profiler.stop"));
  assert.ok(cleanupMethods.includes("HeapProfiler.stopSampling"));
  assert.ok(cleanupMethods.includes("Debugger.resume"));
  assert.ok(client.closed.includes(session.sessionId));
  assert.equal(fixture.state.connected, false);
});

test("disconnect waits for an in-flight sampling start to stop the old target without touching a new client", async (context) => {
  const fixture = await createFixture(context);
  const previousSession = await attachWorker(fixture);
  const previousClient = fixture.client;
  const starting = deferred<ProtocolValue>();
  previousClient.handlers.set("Profiler.start", () => starting.promise);
  const recording = fixture.execute({ action: "profile.start" });
  await fixture.flush();
  assert.ok(previousClient.calls.some((call) => call.method === "Profiler.start"));
  fixture.controller.disconnect();
  const replacement = attachWorker(fixture, createSession("c".repeat(64)));
  const currentEpoch = fixture.state.epoch;
  assert.equal(fixture.state.connected, false);
  starting.resolve({});
  await Promise.all([recording, replacement]);
  await fixture.flush();
  assert.equal(fixture.state.epoch, currentEpoch);
  assert.equal(fixture.state.connected, true);
  assert.equal(fixture.state.performance.recording, false);
  assert.ok(previousClient.calls.some((call) => call.method === "Profiler.stop"));
  assert.ok(previousClient.closed.includes(previousSession.sessionId));
  assert.equal(fixture.client.calls.some((call) => call.method === "Profiler.stop"), false);
});

test("metrics are iframe-scoped and AppData uses only the fixed worker expression", async (context) => {
  const fixture = await createFixture(context);
  await attachWorker(fixture);
  fixture.client.announce("iframe-1", "iframe");
  await fixture.flush();
  fixture.client.handlers.set("Performance.getMetrics", () => ({ metrics: [{ name: "TaskDuration", value: 0.025 }] }));
  await fixture.execute({ action: "refresh" });
  assert.equal(lastCommand(fixture.client.calls, "Performance.getMetrics")?.targetId, "iframe-1");
  assert.match(fixture.state.performance.metrics[0].value, /not the whole IDE/);
  await fixture.execute({ action: "target", targetId: "iframe-1" });
  fixture.client.handlers.set("Runtime.evaluate", () => ({ result: { value: null } }));
  await fixture.execute({ action: "appdata.refresh" });
  assert.equal(fixture.state.appdata, null);
  assert.match(fixture.state.error, /__diminaDebugSnapshot hook/);
  fixture.client.handlers.set("Runtime.evaluate", () => ({ result: { value: { capturedAt: 123, globalData: '{"ready":true}', pages: [{ id: "page-1", route: "pages/home", data: '{"title":"Home"}' }], truncated: false } } }));
  await fixture.execute({ action: "appdata.refresh" });
  const evaluation = lastCommand(fixture.client.calls, "Runtime.evaluate");
  assert.equal(evaluation?.targetId, "worker-1");
  assert.deepEqual(evaluation?.params, {
    expression: "globalThis.__diminaDebugSnapshot?.() ?? null", returnByValue: true, silent: true, timeout: 1_000, awaitPromise: false, objectGroup: "dimina-appdata",
  });
  const appdata = (fixture.state as RuntimeDebugState).appdata;
  assert.equal(appdata?.globalData, '{"ready":true}');
  assert.equal(appdata?.pages[0].route, "pages/home");
  assert.equal(fixture.client.calls.some((call) => call.method === "HeapProfiler.collectGarbage"), false);
});

test("exports require an explicit save dialog and a current epoch, exporting bounded redacted artifacts", async (context) => {
  const fixture = await createFixture(context);
  const session = await attachWorker(fixture);
  sendRequest(fixture.client, "request-export", session.url);
  finishRequest(fixture.client, "request-export");
  fixture.setSaveDialog(async () => ({ path: "/chosen/network.json" }));
  await fixture.execute({ action: "export", artifact: "network" });
  assert.equal(fixture.saveDialogs.length, 1);
  assert.equal(fixture.writes.length, 1);
  assert.equal(fixture.writes[0].text.includes("a".repeat(64)), false);
  assert.equal(fixture.writes[0].text.includes("Bearer secret"), false);
  assert.equal(JSON.parse(fixture.writes[0].text).requests[0].url, "[preview]/index.html");
  fixture.client.handlers.set("Profiler.stop", () => ({ profile: cpuProfile(session.url.replace("index.html", "app.js")) }));
  await fixture.execute({ action: "profile.start" });
  await fixture.execute({ action: "profile.stop" });
  await fixture.execute({ action: "export", artifact: "cpu" });
  assert.equal(JSON.parse(fixture.writes[1].text).nodes[0].callFrame.url, "[preview]/app.js");
  assert.deepEqual(JSON.parse(fixture.writes[1].text).samples, [1, 1]);
  const saveDestination = deferred<unknown>();
  fixture.setSaveDialog(() => saveDestination.promise);
  const exporting = fixture.execute({ action: "export", artifact: "network" });
  fixture.controller.disconnect();
  saveDestination.resolve({ path: "/must-not-write.json" });
  await exporting;
  assert.equal(fixture.writes.length, 2);
});

test("target removal preserves unrelated runtime state and bounds target, script and request inventories", async (context) => {
  const fixture = await createFixture(context);
  await attachWorker(fixture);
  fixture.client.announce("iframe-1", "iframe");
  fixture.client.event("Debugger.scriptParsed", { scriptId: "worker-script", url: "worker.js" });
  fixture.client.event("Debugger.scriptParsed", { scriptId: "iframe-script", url: "iframe.js" }, "iframe-1");
  sendRequest(fixture.client, "worker-request", "https://example.test/worker");
  fixture.client.event("Network.requestWillBeSent", { requestId: "iframe-request", timestamp: 1, request: { url: "https://example.test/iframe", method: "GET" } }, "iframe-1");
  fixture.client.remove();
  assert.equal(fixture.state.selectedTargetId, "iframe-1");
  assert.deepEqual(fixture.state.scripts.map((script) => script.url), ["iframe.js"]);
  assert.deepEqual(fixture.state.network.requests.map((entry) => entry.url), ["https://example.test/iframe"]);
  for (let targetIndex = 0; targetIndex < 12; targetIndex += 1) fixture.client.announce(`extra-${targetIndex}`, "iframe");
  for (let scriptIndex = 0; scriptIndex < 310; scriptIndex += 1) fixture.client.event("Debugger.scriptParsed", { scriptId: `script-${scriptIndex}`, url: `app-${scriptIndex}.js` }, "iframe-1");
  for (let requestIndex = 0; requestIndex < 310; requestIndex += 1) fixture.client.event("Network.requestWillBeSent", { requestId: `request-${requestIndex}`, timestamp: requestIndex, request: { url: `https://example.test/${requestIndex}` } }, "iframe-1");
  assert.equal(fixture.state.targets.length, 8);
  assert.equal(fixture.state.scripts.length, 300);
  assert.equal(fixture.state.network.requests.length, 300);
  assert.equal(fixture.state.network.dropped, 11);
});
