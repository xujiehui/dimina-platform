import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { PREVIEW_CONSOLE_BATCH_LIMIT, parsePreviewConsoleBatch, type PreviewConsoleEntry } from "../packages/contracts/src/preview-console.js";
import { formatConsoleArguments } from "../packages/preview-host/src/console-capture.js";

test("console batches admit bounded display data, not additional commands or unbounded payloads", () => {
  const entry: PreviewConsoleEntry = { source: "service", level: "log", text: "Starter launched", timestamp: Date.now() };
  assert.deepEqual(parsePreviewConsoleBatch([entry]), [entry]);
  for (const invalidBatch of [
    [], Array(PREVIEW_CONSOLE_BATCH_LIMIT + 1).fill(entry),
    [{ ...entry, execute: "workbench.action.quit" }], [{ ...entry, source: "extension" }],
    [{ ...entry, level: "execute" }], [{ ...entry, text: "x".repeat(4_001) }], [{ ...entry, timestamp: Infinity }],
  ]) assert.equal(parsePreviewConsoleBatch(invalidBatch), undefined);
});

test("object console previews handle cycles and bigint without evaluating getters or conversion hooks", () => {
  let calledHooks = 0;
  const value: Record<string, unknown> = { count: 2n };
  value.self = value;
  Object.defineProperty(value, "secret", { enumerable: true, get: () => { calledHooks += 1; throw new Error("Do not execute getters"); } });
  value.toJSON = () => { calledHooks += 1; throw new Error("Do not execute toJSON"); };
  value.toString = () => { calledHooks += 1; throw new Error("Do not execute toString"); };
  const text = formatConsoleArguments(["event", value]);
  assert.match(text, /count: 2n/);
  assert.match(text, /\[Circular\]/);
  assert.match(text, /secret: \[Getter\]/);
  assert.equal(calledHooks, 0);
  assert.ok(formatConsoleArguments(["x".repeat(8_000)]).length <= 4_000);
  const { proxy: revokedValue, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.match(formatConsoleArguments([revokedValue]), /Uninspectable/);
});

test("console capture retains native calls, throttles the bridge and restores observers on disposal", async () => {
  const bundled = await build({
    entryPoints: ["packages/preview-host/src/console-capture.ts"], bundle: true, write: false,
    platform: "browser", format: "cjs", target: "es2022",
  });
  const messages: PreviewConsoleEntry[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  let nativeCallCount = 0;
  let currentTime = 1_000;
  const nativeConsole = { log: () => { nativeCallCount += 1; }, info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
  const originalLog = nativeConsole.log;
  const captureModule = { exports: {} as { installConsoleCapture: (source: string, report: (entry: PreviewConsoleEntry) => void) => () => void } };
  runInNewContext(bundled.outputFiles[0].text, {
    module: captureModule, exports: captureModule.exports, console: nativeConsole,
    Date: { now: () => currentTime },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  });
  const disposeCapture = captureModule.exports.installConsoleCapture("service", (entry) => messages.push(entry));
  for (let messageIndex = 0; messageIndex < 80; messageIndex += 1) nativeConsole.log();
  assert.equal(nativeCallCount, 80, "Observing console must not replace normal application logging.");
  assert.equal(messages.length, 40, "Limit serialization and transport before messages enter the iframe bridge.");
  currentTime += 1_001;
  listeners.get("unhandledrejection")?.({ reason: "unexpected failure" });
  assert.match(messages.at(-2)?.text ?? "", /40 messages omitted/);
  assert.equal(messages.at(-1)?.level, "error");
  assert.match(messages.at(-1)?.text ?? "", /unexpected failure/);
  disposeCapture();
  assert.equal(nativeConsole.log, originalLog);
  assert.equal(listeners.size, 0);
});
