import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { transform } from "esbuild";
import type { ToolPreviewSession } from "@dimina-studio/contracts/tool-service";
import * as previewConsoleContract from "../packages/contracts/src/preview-console.js";
import * as previewInspectorContract from "../packages/contracts/src/preview-inspector.js";
import type { PreviewPanel } from "../apps/vscode-extension/src/preview-panel.js";

const previewPanelUrl = new URL("../apps/vscode-extension/src/preview-panel.ts", import.meta.url);
const requirePreviewDependency = createRequire(previewPanelUrl);
const { code: compiledPreviewPanel } = await transform(await readFile(previewPanelUrl, "utf8"), {
  loader: "ts", format: "cjs", target: "node22", sourcefile: fileURLToPath(previewPanelUrl),
});

interface WebviewMessage {
  kind: string;
  nonce: string;
  sessionId?: string;
  buildId?: string;
  session?: ToolPreviewSession;
  command?: previewInspectorContract.InspectorCommand;
}

function createSession(): ToolPreviewSession {
  return {
    sessionId: randomUUID(), workspaceId: randomUUID(), buildId: randomUUID(), artifactDigest: "a".repeat(64),
    url: `http://127.0.0.1:43123/${randomBytes(32).toString("hex")}/index.html`,
  };
}

function createConsoleEntry(text = "Preview started"): previewConsoleContract.PreviewConsoleEntry {
  return { level: "log", source: "service", text, timestamp: 1_000 };
}

function createInspectorSnapshot(): previewInspectorContract.InspectorSnapshot {
  return {
    revision: 1,
    nodes: [{ nodeId: 1, parentId: null, name: "view", attributes: [{ name: "id", value: "preview" }], text: "Preview ready" }],
    selectedNodeId: 1,
    details: {
      nodeId: 1,
      styles: [{ selector: "#preview", properties: [{ name: "color", value: "green" }] }],
      computed: [{ name: "display", value: "flex" }],
      dataset: [{ name: "screen", value: "home" }],
    },
    picking: false, truncated: false, message: "",
  };
}

function deferClose() {
  let finishClosing!: () => void;
  const completion = new Promise<void>((resolveCompletion) => { finishClosing = resolveCompletion; });
  return { completion, finishClosing };
}

function createPanelFixture(
  testContext: TestContext,
  closeSession: (sessionId: string) => Promise<void> = async () => undefined,
  options: { webviewReady?: boolean } = {},
) {
  const postedMessages: WebviewMessage[] = [];
  const releasedSessionIds: string[] = [];
  const consoleBatches: { entries: readonly previewConsoleContract.PreviewConsoleEntry[]; session: ToolPreviewSession }[] = [];
  const inspectorSnapshots: previewInspectorContract.InspectorSnapshot[] = [];
  let currentTime = 1_000;
  let receiveMessage: ((message: unknown) => void) | undefined;
  let disposeListener: (() => void) | undefined;
  let mockPanelDisposed = false;
  let disposalCount = 0;
  const mockPanel = {
    webview: {
      html: "",
      postMessage: async (message: WebviewMessage) => {
        // VS Code transports data, not VM-realm object identities or prototypes.
        postedMessages.push(structuredClone(message));
        return true;
      },
      onDidReceiveMessage: (listener: (message: unknown) => void) => {
        receiveMessage = listener;
        return { dispose: () => undefined };
      },
    },
    onDidDispose: (listener: () => void) => {
      disposeListener = listener;
      return { dispose: () => undefined };
    },
    reveal: () => undefined,
    dispose: () => {
      if (mockPanelDisposed) return;
      mockPanelDisposed = true;
      disposeListener?.();
    },
  };
  const previewModule: { exports: { PreviewPanel?: typeof PreviewPanel } } = { exports: {} };
  runInNewContext(compiledPreviewPanel, {
    module: previewModule,
    exports: previewModule.exports,
    Date: { now: () => currentTime },
    require: (specifier: string) => specifier === "vscode"
      ? { window: { createWebviewPanel: () => mockPanel }, ViewColumn: { Beside: 2 } }
      : specifier === "../../../packages/contracts/src/preview-console.js"
        ? previewConsoleContract : specifier === "../../../packages/contracts/src/preview-inspector.js"
          ? previewInspectorContract : requirePreviewDependency(specifier),
  }, { filename: fileURLToPath(previewPanelUrl) });
  const PreviewPanelConstructor = previewModule.exports.PreviewPanel;
  assert.ok(PreviewPanelConstructor, "The fixture must execute the real PreviewPanel module.");
  const panel = new PreviewPanelConstructor("Lifecycle fixture", {
    onBuild: () => undefined,
    onReload: () => undefined,
    onAutomaticChange: () => undefined,
    onShowDebugger: () => undefined,
    onConsoleEntries: (entries, session) => { consoleBatches.push(structuredClone({ entries, session })); },
    onInspectorSnapshot: (snapshot) => { inspectorSnapshots.push(structuredClone(snapshot)); },
    onReleaseSession: (sessionId) => {
      releasedSessionIds.push(sessionId);
      return closeSession(sessionId);
    },
    onDispose: () => { disposalCount += 1; },
  });
  testContext.after(() => panel.dispose());
  const nonce = /<script nonce="([^"]+)">/.exec(mockPanel.webview.html)?.[1];
  assert.ok(nonce, "Read the actual webview nonce rather than accessing private panel state.");
  function sendMessage(message: unknown): void {
    assert.ok(receiveMessage);
    receiveMessage(message);
  }
  function acknowledgeSession(session: ToolPreviewSession): void {
    sendMessage({ nonce, operation: "runtime.ready", sessionId: session.sessionId });
  }
  function sendConsoleEntries(session: ToolPreviewSession, entries: readonly previewConsoleContract.PreviewConsoleEntry[]): void {
    sendMessage({ nonce, operation: "runtime.console", sessionId: session.sessionId, buildId: session.buildId, entries });
  }
  function sendInspectorSnapshot(session: ToolPreviewSession, snapshot: previewInspectorContract.InspectorSnapshot): void {
    sendMessage({ nonce, operation: "runtime.inspector", sessionId: session.sessionId, buildId: session.buildId, snapshot });
  }
  if (options.webviewReady !== false) sendMessage({ nonce, operation: "ui.ready" });
  return {
    panel, nonce, postedMessages, releasedSessionIds, consoleBatches, inspectorSnapshots,
    sendMessage, acknowledgeSession, sendConsoleEntries, sendInspectorSnapshot,
    advanceTime: (milliseconds: number) => { currentTime += milliseconds; },
    get commitMessages() { return postedMessages.filter((message) => message.kind === "commit"); },
    get inspectMessages() { return postedMessages.filter((message) => message.kind === "inspect"); },
    get disposalCount() { return disposalCount; },
  };
}

test("a revoked pending ACK cannot replace or release the visible session", async (testContext) => {
  const pendingClose = deferClose();
  testContext.after(() => pendingClose.finishClosing());
  const currentSession = createSession();
  const revokedSession = createSession();
  const replacementSession = createSession();
  const fixture = createPanelFixture(testContext, async (sessionId) => {
    if (sessionId === revokedSession.sessionId) await pendingClose.completion;
  });
  fixture.panel.showSession(currentSession);
  fixture.acknowledgeSession(currentSession);
  fixture.panel.showSession(revokedSession);
  const commitsBeforeRevocation = fixture.commitMessages.length;

  const invalidation = fixture.panel.invalidatePending();
  assert.deepEqual(fixture.postedMessages.at(-1), {
    kind: "invalidate", nonce: fixture.nonce, sessionId: revokedSession.sessionId,
  }, "The loading frame must be revoked before its asynchronous server close finishes.");
  fixture.acknowledgeSession(revokedSession);
  assert.equal(fixture.commitMessages.length, commitsBeforeRevocation);
  assert.deepEqual(fixture.releasedSessionIds, [revokedSession.sessionId]);

  pendingClose.finishClosing();
  await invalidation;
  fixture.panel.showSession(replacementSession);
  fixture.acknowledgeSession(revokedSession);
  assert.equal(fixture.commitMessages.length, commitsBeforeRevocation);
  assert.deepEqual(fixture.releasedSessionIds, [revokedSession.sessionId]);
  fixture.acknowledgeSession(replacementSession);
  assert.deepEqual(fixture.commitMessages.at(-1), {
    kind: "commit", nonce: fixture.nonce, sessionId: replacementSession.sessionId,
  });
  assert.deepEqual(fixture.releasedSessionIds, [revokedSession.sessionId, currentSession.sessionId]);
});

test("missing, forged and stale ACKs leave the pending session available for its authentic ACK", async (testContext) => {
  const fixture = createPanelFixture(testContext);
  const currentSession = createSession();
  const pendingSession = createSession();
  fixture.panel.showSession(currentSession);
  fixture.acknowledgeSession(currentSession);
  fixture.panel.showSession(pendingSession);
  const commitsBeforeInvalidAcks = fixture.commitMessages.length;
  const invalidAcknowledgements = [
    { operation: "runtime.ready", sessionId: pendingSession.sessionId },
    { nonce: `${fixture.nonce}-forged`, operation: "runtime.ready", sessionId: pendingSession.sessionId },
    { nonce: fixture.nonce, operation: "runtime.ready" },
    { nonce: fixture.nonce, operation: "runtime.ready", sessionId: randomUUID() },
    { nonce: fixture.nonce, operation: "runtime.ready", sessionId: currentSession.sessionId },
  ];
  for (const acknowledgement of invalidAcknowledgements) {
    fixture.sendMessage(acknowledgement);
    assert.equal(fixture.commitMessages.length, commitsBeforeInvalidAcks, JSON.stringify(acknowledgement));
    assert.deepEqual(fixture.releasedSessionIds, [], "An invalid ACK cannot release the visible or pending session.");
  }

  fixture.acknowledgeSession(pendingSession);
  assert.deepEqual(fixture.commitMessages.slice(commitsBeforeInvalidAcks), [{
    kind: "commit", nonce: fixture.nonce, sessionId: pendingSession.sessionId,
  }]);
  assert.deepEqual(fixture.releasedSessionIds, [currentSession.sessionId]);
  await fixture.panel.invalidatePending();
  assert.deepEqual(fixture.releasedSessionIds, [currentSession.sessionId], "The authenticated replacement is now visible, not pending.");
});

test("an authentic ACK commits once and releases only the previous visible session", async (testContext) => {
  const fixture = createPanelFixture(testContext);
  const currentSession = createSession();
  const replacementSession = createSession();
  fixture.panel.showSession(currentSession);
  assert.deepEqual(fixture.commitMessages, [], "Sending a session is not permission to switch the displayed frame.");
  fixture.acknowledgeSession(currentSession);
  assert.deepEqual(fixture.commitMessages, [{ kind: "commit", nonce: fixture.nonce, sessionId: currentSession.sessionId }]);
  assert.deepEqual(fixture.releasedSessionIds, []);

  fixture.panel.showSession(replacementSession);
  assert.equal(fixture.commitMessages.length, 1);
  assert.deepEqual(fixture.releasedSessionIds, [], "Keep the previous frame alive while its replacement loads.");
  fixture.acknowledgeSession(replacementSession);
  assert.deepEqual(fixture.commitMessages.at(-1), { kind: "commit", nonce: fixture.nonce, sessionId: replacementSession.sessionId });
  assert.deepEqual(fixture.releasedSessionIds, [currentSession.sessionId]);
  fixture.acknowledgeSession(replacementSession);
  fixture.acknowledgeSession(currentSession);
  await fixture.panel.invalidatePending();
  assert.equal(fixture.commitMessages.length, 2, "Duplicate or out-of-order ACKs must not commit again.");
  assert.deepEqual(fixture.releasedSessionIds, [currentSession.sessionId]);
});

test("repeated invalidation waits for server close before a third session can open", { timeout: 5_000 }, async (testContext) => {
  const pendingClose = deferClose();
  testContext.after(() => pendingClose.finishClosing());
  const currentSession = createSession();
  const pendingSession = createSession();
  const nextSession = createSession();
  const activeSessionIds = new Set([currentSession.sessionId, pendingSession.sessionId]);
  const fixture = createPanelFixture(testContext, async (sessionId) => {
    if (sessionId === pendingSession.sessionId) await pendingClose.completion;
    activeSessionIds.delete(sessionId);
  });
  fixture.panel.showSession(currentSession);
  fixture.acknowledgeSession(currentSession);
  fixture.panel.showSession(pendingSession);

  let firstBarrierCompleted = false;
  const firstBarrier = Promise.resolve(fixture.panel.invalidatePending()).then(() => { firstBarrierCompleted = true; });
  let activeCountWhenNextSessionOpened: number | undefined;
  const nextSessionOpened = Promise.resolve(fixture.panel.invalidatePending()).then(() => {
    activeCountWhenNextSessionOpened = activeSessionIds.size;
    activeSessionIds.add(nextSession.sessionId);
    fixture.panel.showSession(nextSession);
  });
  await nextTurn();
  assert.equal(firstBarrierCompleted, false, "Starting preview.close is not the same as completing it.");
  assert.equal(activeCountWhenNextSessionOpened, undefined, "A second invalidation must also wait after pending is synchronously cleared.");
  assert.deepEqual(fixture.releasedSessionIds, [pendingSession.sessionId]);
  assert.deepEqual(fixture.postedMessages.filter((message) => message.kind === "invalidate"), [{
    kind: "invalidate", nonce: fixture.nonce, sessionId: pendingSession.sessionId,
  }]);

  pendingClose.finishClosing();
  await Promise.all([firstBarrier, nextSessionOpened]);
  assert.equal(activeCountWhenNextSessionOpened, 1, "The service has a free slot before the next preview.open.");
  assert.equal(activeSessionIds.size, 2);
});

test("invalidation without a pending frame waits for the old visible session close started by commit", { timeout: 5_000 }, async (testContext) => {
  const previousClose = deferClose();
  testContext.after(() => previousClose.finishClosing());
  const previousSession = createSession();
  const currentSession = createSession();
  const fixture = createPanelFixture(testContext, async (sessionId) => {
    if (sessionId === previousSession.sessionId) await previousClose.completion;
  });
  fixture.panel.showSession(previousSession);
  fixture.acknowledgeSession(previousSession);
  fixture.panel.showSession(currentSession);
  fixture.acknowledgeSession(currentSession);
  assert.deepEqual(fixture.releasedSessionIds, [previousSession.sessionId]);

  let barrierCompleted = false;
  const barrier = Promise.resolve(fixture.panel.invalidatePending()).then(() => { barrierCompleted = true; });
  await nextTurn();
  assert.equal(barrierCompleted, false, "The former current session still occupies a service slot until its close resolves.");
  previousClose.finishClosing();
  await barrier;
  assert.equal(barrierCompleted, true);
  assert.deepEqual(fixture.releasedSessionIds, [previousSession.sessionId], "Waiting must not release the newly visible session.");
});

test("invalidation includes an earlier superseded pending close, not just the most recent close", { timeout: 5_000 }, async (testContext) => {
  const supersededClose = deferClose();
  const latestClose = deferClose();
  testContext.after(() => { supersededClose.finishClosing(); latestClose.finishClosing(); });
  const supersededSession = createSession();
  const latestSession = createSession();
  const fixture = createPanelFixture(testContext, (sessionId) => sessionId === supersededSession.sessionId
    ? supersededClose.completion : latestClose.completion);
  fixture.panel.showSession(supersededSession);
  fixture.panel.showSession(latestSession);
  let barrierCompleted = false;
  const barrier = Promise.resolve(fixture.panel.invalidatePending()).then(() => { barrierCompleted = true; });
  assert.deepEqual(fixture.releasedSessionIds, [supersededSession.sessionId, latestSession.sessionId]);

  latestClose.finishClosing();
  await nextTurn();
  assert.equal(barrierCompleted, false, "Closing the latest pending session does not free the earlier session's slot.");
  supersededClose.finishClosing();
  await barrier;
  assert.equal(barrierCompleted, true);
});

test("dispose releases current and pending once and ignores their queued ACKs", async (testContext) => {
  const fixture = createPanelFixture(testContext);
  const currentSession = createSession();
  const pendingSession = createSession();
  fixture.panel.showSession(currentSession);
  fixture.acknowledgeSession(currentSession);
  fixture.panel.showSession(pendingSession);
  const commitsBeforeDisposal = fixture.commitMessages.length;

  fixture.panel.dispose();
  assert.deepEqual(fixture.releasedSessionIds, [currentSession.sessionId, pendingSession.sessionId]);
  assert.equal(fixture.disposalCount, 1);
  fixture.acknowledgeSession(pendingSession);
  fixture.acknowledgeSession(currentSession);
  await fixture.panel.invalidatePending();
  assert.equal(fixture.commitMessages.length, commitsBeforeDisposal, "A queued ACK after disposal cannot authorize a frame switch.");
  assert.deepEqual(fixture.releasedSessionIds, [currentSession.sessionId, pendingSession.sessionId], "Disposal must detach both sessions before late callbacks run.");
});

test("current and pending console batches are accepted, and commit keeps only the new current session authorized", (testContext) => {
  const fixture = createPanelFixture(testContext);
  const currentSession = createSession();
  const pendingSession = createSession();
  const currentEntries = [createConsoleEntry("Visible runtime")];
  const pendingEntries = [createConsoleEntry("Candidate runtime")];
  fixture.panel.showSession(currentSession);
  fixture.acknowledgeSession(currentSession);
  fixture.panel.showSession(pendingSession);
  fixture.sendConsoleEntries(currentSession, currentEntries);
  fixture.sendConsoleEntries(pendingSession, pendingEntries);
  assert.deepEqual(fixture.consoleBatches, [
    { entries: currentEntries, session: currentSession },
    { entries: pendingEntries, session: pendingSession },
  ]);

  fixture.acknowledgeSession(pendingSession);
  fixture.sendConsoleEntries(currentSession, currentEntries);
  fixture.sendConsoleEntries(pendingSession, pendingEntries);
  assert.deepEqual(fixture.consoleBatches, [
    { entries: currentEntries, session: currentSession },
    { entries: pendingEntries, session: pendingSession },
    { entries: pendingEntries, session: pendingSession },
  ], "Commit must preserve the replacement's console permission while revoking the previous runtime.");
});

test("console messages reject forged identities, unexpected fields and invalid or oversized batches", (testContext) => {
  const fixture = createPanelFixture(testContext);
  const session = createSession();
  const entry = createConsoleEntry();
  fixture.panel.showSession(session);
  const validMessage = {
    nonce: fixture.nonce, operation: "runtime.console", sessionId: session.sessionId, buildId: session.buildId, entries: [entry],
  };
  const invalidMessages = [
    { ...validMessage, nonce: `${fixture.nonce}-forged` },
    { ...validMessage, sessionId: randomUUID() },
    { ...validMessage, buildId: randomUUID() },
    { ...validMessage, command: "workbench.action.quit" },
    { ...validMessage, entries: [{ ...entry, command: "workbench.action.quit" }] },
    { ...validMessage, entries: Array(21).fill(entry) },
    { ...validMessage, entries: [{ ...entry, text: "x".repeat(4_001) }] },
    { ...validMessage, entries: [{ ...entry, timestamp: Infinity }] },
  ];
  for (const message of invalidMessages) {
    fixture.sendMessage(message);
    assert.equal(fixture.consoleBatches.length, 0, "An invalid console message must never reach extension handlers.");
  }
  fixture.sendMessage(validMessage);
  assert.deepEqual(fixture.consoleBatches, [{ entries: [entry], session }]);
});

test("pending console permission is revoked before asynchronous close completes", async (testContext) => {
  const pendingClose = deferClose();
  testContext.after(() => pendingClose.finishClosing());
  const currentSession = createSession();
  const pendingSession = createSession();
  const fixture = createPanelFixture(testContext, async (sessionId) => {
    if (sessionId === pendingSession.sessionId) await pendingClose.completion;
  });
  const entries = [createConsoleEntry()];
  fixture.panel.showSession(currentSession);
  fixture.acknowledgeSession(currentSession);
  fixture.panel.showSession(pendingSession);

  const invalidation = fixture.panel.invalidatePending();
  fixture.sendConsoleEntries(pendingSession, entries);
  assert.deepEqual(fixture.consoleBatches, [], "A closing candidate is already unauthorized.");
  fixture.sendConsoleEntries(currentSession, entries);
  pendingClose.finishClosing();
  await invalidation;
  fixture.sendConsoleEntries(pendingSession, entries);
  assert.deepEqual(fixture.consoleBatches, [{ entries, session: currentSession }]);
});

test("disposed panels reject queued console batches from both current and pending sessions", (testContext) => {
  const fixture = createPanelFixture(testContext);
  const currentSession = createSession();
  const pendingSession = createSession();
  const entries = [createConsoleEntry()];
  fixture.panel.showSession(currentSession);
  fixture.acknowledgeSession(currentSession);
  fixture.panel.showSession(pendingSession);
  fixture.panel.dispose();
  fixture.sendConsoleEntries(currentSession, entries);
  fixture.sendConsoleEntries(pendingSession, entries);
  assert.deepEqual(fixture.consoleBatches, []);
});

test("current and pending sessions share a 200-entry per-second console budget", (testContext) => {
  const fixture = createPanelFixture(testContext);
  const currentSession = createSession();
  const pendingSession = createSession();
  fixture.panel.showSession(currentSession);
  fixture.acknowledgeSession(currentSession);
  fixture.panel.showSession(pendingSession);
  const entries = Array.from({ length: 20 }, () => createConsoleEntry());
  for (let batchIndex = 0; batchIndex < 10; batchIndex += 1) {
    fixture.sendConsoleEntries(batchIndex % 2 === 0 ? currentSession : pendingSession, entries);
  }
  assert.equal(fixture.consoleBatches.flatMap((batch) => batch.entries).length, 200);
  fixture.sendConsoleEntries(currentSession, [createConsoleEntry()]);
  fixture.advanceTime(999);
  fixture.sendConsoleEntries(pendingSession, [createConsoleEntry()]);
  assert.equal(fixture.consoleBatches.length, 10, "Neither session can exceed the shared budget before one second elapses.");
  fixture.advanceTime(1);
  fixture.sendConsoleEntries(pendingSession, [createConsoleEntry()]);
  assert.equal(fixture.consoleBatches.length, 11, "A new interval restores console delivery without real-time waits.");
});

test("inspector snapshots require a committed session, authentic identities and the shared snapshot shape", (testContext) => {
  const fixture = createPanelFixture(testContext);
  const currentSession = createSession();
  const pendingSession = createSession();
  const snapshot = createInspectorSnapshot();
  fixture.panel.showSession(currentSession);
  fixture.sendInspectorSnapshot(currentSession, snapshot);
  assert.deepEqual(fixture.inspectorSnapshots, [], "A loading session is not authorized to populate the inspector.");
  fixture.acknowledgeSession(currentSession);
  fixture.panel.showSession(pendingSession);
  fixture.sendInspectorSnapshot(pendingSession, snapshot);

  const validMessage = {
    nonce: fixture.nonce, operation: "runtime.inspector", sessionId: currentSession.sessionId, buildId: currentSession.buildId, snapshot,
  };
  const invalidMessages = [
    { operation: "runtime.inspector", sessionId: currentSession.sessionId, buildId: currentSession.buildId, snapshot },
    { ...validMessage, nonce: `${fixture.nonce}-forged` },
    { ...validMessage, sessionId: randomUUID() },
    { ...validMessage, buildId: randomUUID() },
    { ...validMessage, command: "workbench.action.quit" },
    { ...validMessage, snapshot: { ...snapshot, command: "workbench.action.quit" } },
    { ...validMessage, snapshot: { ...snapshot, nodes: [{ ...snapshot.nodes[0], parentId: 99 }] } },
    { ...validMessage, snapshot: { ...snapshot, details: { ...snapshot.details, nodeId: 99 } } },
  ];
  for (const message of invalidMessages) {
    fixture.sendMessage(message);
    assert.deepEqual(fixture.inspectorSnapshots, [], "Untrusted inspector messages must not reach extension handlers.");
  }
  fixture.sendMessage(validMessage);
  assert.deepEqual(fixture.inspectorSnapshots, [snapshot]);
});

test("commit revokes the previous inspector session and disposal rejects queued snapshots", (testContext) => {
  const fixture = createPanelFixture(testContext);
  const previousSession = createSession();
  const currentSession = createSession();
  const snapshot = createInspectorSnapshot();
  fixture.panel.showSession(previousSession);
  fixture.acknowledgeSession(previousSession);
  fixture.panel.showSession(currentSession);
  fixture.acknowledgeSession(currentSession);
  fixture.sendInspectorSnapshot(previousSession, snapshot);
  assert.deepEqual(fixture.inspectorSnapshots, [], "The replaced runtime loses inspector permission immediately after commit.");
  fixture.sendInspectorSnapshot(currentSession, snapshot);
  assert.deepEqual(fixture.inspectorSnapshots, [snapshot]);

  fixture.panel.dispose();
  fixture.sendInspectorSnapshot(currentSession, snapshot);
  fixture.sendInspectorSnapshot(previousSession, snapshot);
  assert.deepEqual(fixture.inspectorSnapshots, [snapshot], "Already queued snapshots cannot revive a disposed inspector.");
});

test("inspect posts only narrow nonce-protected commands for the current ready session", (testContext) => {
  const fixture = createPanelFixture(testContext, undefined, { webviewReady: false });
  const currentSession = createSession();
  const pendingSession = createSession();
  fixture.panel.inspect({ action: "refresh" });
  fixture.panel.showSession(currentSession);
  fixture.panel.inspect({ action: "pick" });
  assert.deepEqual(fixture.inspectMessages, [], "Neither an absent nor a pending runtime is an inspection target.");
  fixture.acknowledgeSession(currentSession);
  fixture.panel.inspect({ action: "refresh" });
  assert.deepEqual(fixture.inspectMessages, [], "Inspection waits for the simulator chrome to be ready.");
  fixture.sendMessage({ nonce: fixture.nonce, operation: "ui.ready" });
  fixture.panel.showSession(pendingSession);

  const inspectorCommands: previewInspectorContract.InspectorCommand[] = [
    { action: "refresh" }, { action: "pick" }, { action: "stop" }, { action: "select", revision: 1, nodeId: 1 },
  ];
  for (const command of inspectorCommands) fixture.panel.inspect(command);
  const expectedMessages = inspectorCommands.map((command) => ({
    kind: "inspect", nonce: fixture.nonce, sessionId: currentSession.sessionId, buildId: currentSession.buildId, command,
  }));
  assert.deepEqual(fixture.inspectMessages, expectedMessages, "A loading replacement must never receive the current runtime's commands.");

  fixture.acknowledgeSession(pendingSession);
  const command: previewInspectorContract.InspectorCommand = { action: "select", revision: 2, nodeId: 1 };
  fixture.panel.inspect(command);
  expectedMessages.push({ kind: "inspect", nonce: fixture.nonce, sessionId: pendingSession.sessionId, buildId: pendingSession.buildId, command });
  assert.deepEqual(fixture.inspectMessages, expectedMessages);
  fixture.panel.dispose();
  fixture.panel.inspect({ action: "refresh" });
  assert.deepEqual(fixture.inspectMessages, expectedMessages, "Disposal must stop outbound inspection as well as inbound snapshots.");
});
