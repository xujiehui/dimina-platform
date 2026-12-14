import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import type { BuildEvent } from "@dimina-studio/contracts";
import type { PreviewConsoleEntry } from "../packages/contracts/src/preview-console.js";
import { DebuggerStore } from "../apps/vscode-extension/src/debugger-store.js";

const identity = { sessionId: "session-one", buildId: "build-one" };

function createEntry(text: string, changes: Partial<PreviewConsoleEntry> = {}): PreviewConsoleEntry {
  return { level: "log", source: "service", text, timestamp: 1_700_000_000_000, ...changes };
}

function createBuild(status: BuildEvent["status"], changes: Partial<BuildEvent> = {}): BuildEvent {
  return { protocolVersion: 1, buildId: identity.buildId, workspaceId: "workspace-one", status, diagnostics: [], ...changes };
}

test("each channel retains a bounded tail and accounts for discarded entries", () => {
  const store = new DebuggerStore({ maximumEntries: 3 });
  store.beginSession(identity.buildId);
  store.appendConsole(["first", "second", "third", "fourth", "fifth"].map((text) => createEntry(text)), identity);
  store.appendBuild(createBuild("running", { message: "compiler output" }));
  let snapshot = store.snapshot();
  assert.deepEqual(snapshot.channels.console.entries.map((entry) => entry.text), ["third", "fourth", "fifth"]);
  assert.equal(snapshot.channels.console.dropped, 2);
  assert.deepEqual(snapshot.channels.build.entries.map((entry) => entry.text), ["compiler output"]);

  store.appendConsole([createEntry("latest")], identity);
  snapshot = store.snapshot();
  assert.deepEqual(snapshot.channels.console.entries.map((entry) => entry.text), ["fourth", "fifth", "latest"]);
  assert.equal(snapshot.channels.console.dropped, 3);
  assert.equal(snapshot.channels.build.dropped, 0);
});

test("the default byte budget bounds multibyte logs even before the entry limit", () => {
  const store = new DebuggerStore();
  store.beginSession(identity.buildId);
  const text = "\u4e2d".repeat(4_000);
  store.appendConsole(Array.from({ length: 500 }, () => createEntry(text)), identity);
  const channel = store.snapshot().channels.console;
  assert.ok(channel.entries.length > 0 && channel.entries.length < 500);
  assert.ok(channel.bytes <= 1_000_000);
  assert.equal(channel.dropped + channel.entries.length, 500);
  assert.ok(channel.bytes >= channel.entries.reduce((totalBytes, entry) => totalBytes + Buffer.byteLength(entry.text, "utf8"), 0));

  const tinyStore = new DebuggerStore({ maximumBytes: 128 });
  tinyStore.reportError("cannot fit");
  assert.equal(tinyStore.snapshot().channels.console.entries.length, 0);
  assert.equal(tinyStore.snapshot().channels.console.bytes, 0);
  assert.equal(tinyStore.snapshot().channels.console.dropped, 1);
});

test("clear affects only the selected channel and snapshots cannot mutate the model", () => {
  const store = new DebuggerStore({ maximumEntries: 1 });
  store.beginSession(identity.buildId);
  const original = createEntry("retained");
  store.appendConsole([createEntry("before"), original], identity);
  store.appendBuild(createBuild("queued"));
  const before = store.snapshot();
  original.text = "changed outside the model";
  assert.ok(Object.isFrozen(before) && Object.isFrozen(before.channels.console.entries));
  assert.ok(Object.isFrozen(before.channels.console.entries[0]));
  store.clear("console");
  const after = store.snapshot();
  assert.deepEqual(after.channels.console.entries, []);
  assert.equal(after.channels.console.dropped, 0);
  assert.equal(after.channels.console.bytes, 0);
  assert.ok(after.channels.console.generation > before.channels.console.generation);
  assert.deepEqual(after.channels.build, before.channels.build);
  assert.equal(before.channels.console.entries[0].text, "retained");
  store.clear("build");
  assert.deepEqual(store.snapshot().channels.build.entries, []);
});

test("session changes clear Console by default, preserve opt-in logs, and never clear build history", () => {
  const store = new DebuggerStore();
  store.beginSession(identity.buildId);
  store.appendConsole([createEntry("first session")], identity);
  store.appendBuild(createBuild("queued"));
  const buildHistory = store.snapshot().channels.build;
  store.beginSession("build-two");
  assert.deepEqual(store.snapshot().channels.console.entries, []);
  assert.deepEqual(store.snapshot().channels.build, buildHistory);

  const secondIdentity = { buildId: "build-two", sessionId: "session-two" };
  store.appendConsole([createEntry("second session")], secondIdentity);
  store.setPreserveLogs(true);
  store.beginSession("build-three");
  store.appendConsole([createEntry("third session")], { buildId: "build-three", sessionId: "session-three" });
  assert.deepEqual(store.snapshot().channels.console.entries.map((entry) => entry.text), ["second session", "third session"]);
  assert.equal(store.snapshot().preserveLogs, true);
  assert.deepEqual(store.snapshot().channels.build, buildHistory);
  store.setPreserveLogs(false);
  store.beginSession("build-four");
  assert.deepEqual(store.snapshot().channels.console.entries, []);
});

test("authorized visible and loading session logs may interleave during double-buffer replacement", () => {
  const store = new DebuggerStore();
  store.beginSession(identity.buildId);
  store.appendConsole([createEntry("current")], identity);
  store.setPreserveLogs(true);
  store.beginSession(identity.buildId);
  store.appendConsole([createEntry("visible still running")], identity);
  store.appendConsole([createEntry("replacement startup")], { ...identity, sessionId: "replacement-session" });
  assert.deepEqual(store.snapshot().channels.console.entries.map((entry) => entry.text), ["current", "visible still running", "replacement startup"],
    "Binding to the first producer after reload would silently discard the replacement's actual startup logs.");
  store.setProject("another project");
  assert.deepEqual(store.snapshot().channels.console.entries, [], "A project switch must not retain another project's console history.");
});

test("same-named workspace folders do not share console or build history", () => {
  const store = new DebuggerStore();
  store.setProject("demo", "file:///projects/first/demo");
  store.setPreserveLogs(true);
  store.beginSession(identity.buildId);
  store.appendConsole([createEntry("first project")], identity);
  store.appendBuild(createBuild("succeeded"));
  store.setProject("demo", "file:///projects/first/demo");
  assert.equal(store.snapshot().channels.console.entries.length, 1, "Reopening the same folder must not erase its logs.");
  store.setProject("demo", "file:///projects/second/demo");
  assert.equal(store.snapshot().projectName, "demo");
  assert.deepEqual(store.snapshot().channels.console.entries, []);
  assert.deepEqual(store.snapshot().channels.build.entries, [], "Switch before compilation succeeds, not only when a new runtime starts.");
});

test("reading log entries never invokes accessors, inherited fields, or coercion hooks", () => {
  const store = new DebuggerStore();
  store.beginSession(identity.buildId);
  let executedHooks = 0;
  const unexpectedHook = () => { executedHooks += 1; throw new Error("must not execute"); };
  const invalidEntries: PreviewConsoleEntry[] = [];
  for (const property of ["level", "source", "text", "timestamp"]) {
    invalidEntries.push(Object.defineProperty(createEntry("accessor"), property, { get: unexpectedHook }));
  }
  invalidEntries.push(Object.create(createEntry("inherited")) as PreviewConsoleEntry);
  invalidEntries.push({ ...createEntry("coercion"), text: { toString: unexpectedHook, [Symbol.toPrimitive]: unexpectedHook } } as unknown as PreviewConsoleEntry);
  Object.defineProperty(invalidEntries, String(invalidEntries.length), { get: unexpectedHook, configurable: true });
  const validEntry = Object.defineProperty(createEntry("safe data"), "unused", { get: unexpectedHook });
  store.appendConsole(invalidEntries, identity);
  store.appendConsole([validEntry], identity);
  assert.equal(executedHooks, 0);
  assert.deepEqual(store.snapshot().channels.console.entries.map((entry) => entry.text), ["safe data"]);
});

test("entry validation caps text and rejects invalid levels, sources and timestamps", () => {
  const store = new DebuggerStore();
  store.beginSession(identity.buildId);
  const invalidEntries = [
    createEntry("invalid", { timestamp: Number.NaN }), createEntry("invalid", { timestamp: Number.POSITIVE_INFINITY }),
    createEntry("invalid", { timestamp: -1 }), createEntry("invalid", { timestamp: 8.64e15 + 1 }),
    { ...createEntry("invalid"), level: "trace" }, { ...createEntry("invalid"), source: "file" },
  ] as PreviewConsoleEntry[];
  store.appendConsole([...invalidEntries, createEntry("\u4fdd".repeat(4_100))], identity);
  const entries = store.snapshot().channels.console.entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, "\u4fdd".repeat(4_000));
});

test("build messages retain Chinese and diagnostics while stripping ANSI and repeated running status", () => {
  const store = new DebuggerStore();
  store.appendBuild(createBuild("queued"));
  store.appendBuild(createBuild("running"));
  store.appendBuild(createBuild("running"));
  assert.equal(store.snapshot().channels.build.entries.length, 2);
  store.appendBuild(createBuild("running", { message: "\u001b[32m\u6b63\u5728\u7f16\u8bd1\u001b[0m\n\u001b]8;;file:///private\u0007\u4fdd\u7559\u6587\u5b57\u001b]8;;\u001b\\" }));
  const failed = createBuild("failed", {
    message: "\u001b[31m\u7f16\u8bd1\u9519\u8bef\u001b[0m",
    diagnostics: [{ severity: "warning", source: "typescript", file: "src/index.ts", line: 3, column: 2, message: "\u001b[33m\u8b66\u544a\u001b[0m" }],
  });
  store.appendBuild(failed);
  const beforeDuplicate = store.snapshot().channels.build;
  store.appendBuild(failed);
  const entries = store.snapshot().channels.build.entries;
  assert.deepEqual(store.snapshot().channels.build, beforeDuplicate);
  assert.ok(entries.some((entry) => entry.text === "\u6b63\u5728\u7f16\u8bd1\n\u4fdd\u7559\u6587\u5b57"));
  assert.ok(entries.some((entry) => entry.level === "warn" && entry.text === "src/index.ts:3:2 \u8b66\u544a"));
  assert.ok(entries.some((entry) => entry.level === "error" && entry.text.startsWith("\u7f16\u8bd1\u5931\u8d25")));
  assert.ok(entries.every((entry) => entry.source === "host" && !entry.text.includes("\u001b")));
  assert.deepEqual(store.snapshot().channels.console.entries, []);
});

test("host errors are bounded Console entries and buffer limits cannot be disabled", () => {
  const store = new DebuggerStore();
  store.reportError("\u001b[31m\u5bbf\u4e3b\u9519\u8bef\u001b[0m");
  assert.equal(store.snapshot().channels.console.entries[0].text, "\u5bbf\u4e3b\u9519\u8bef");
  assert.equal(store.snapshot().channels.console.entries[0].source, "host");
  assert.equal(store.snapshot().channels.console.entries[0].level, "error");
  for (const maximumEntries of [0, 501, Number.POSITIVE_INFINITY, 1.5]) {
    assert.throws(() => new DebuggerStore({ maximumEntries }), RangeError);
  }
  for (const maximumBytes of [0, 1_000_001, Number.NaN]) {
    assert.throws(() => new DebuggerStore({ maximumBytes }), RangeError);
  }
});
