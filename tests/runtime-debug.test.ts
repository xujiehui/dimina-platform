import assert from "node:assert/strict";
import test from "node:test";
import { parseRuntimeDebugCommand } from "../packages/contracts/src/runtime-debug.js";
import { captureAppData } from "../packages/preview-host/src/app-data-capture.js";

test("runtime commands project exact shapes and reject evaluator/extra fields/accessors", () => {
  assert.deepEqual(parseRuntimeDebugCommand({ action: "breakpoint", scriptKey: "script-1", lineNumber: 7, enabled: true, condition: "count > 2" }),
    { action: "breakpoint", scriptKey: "script-1", lineNumber: 7, enabled: true, condition: "count > 2" });
  for (const candidate of [
    { action: "evaluate", expression: "process.exit()" },
    { action: "debug", control: "resume", targetId: "IDE" },
    { action: "source", scriptKey: "../../secret" },
    { action: "breakpoint", scriptKey: "script-1", lineNumber: -1, enabled: true, condition: "" },
    { action: "source", get scriptKey() { throw new Error("Getter must not run"); } },
    { action: "export", artifact: "/tmp/secret" },
  ]) assert.equal(parseRuntimeDebugCommand(candidate), undefined);
});

test("AppData reads live App/globalData and current Page data without getters or toJSON", () => {
  let accessorCalls = 0;
  let serializerCalls = 0;
  const globalData = {
    account: "fixture", get token() { accessorCalls += 1; return "secret"; },
    toJSON() { serializerCalls += 1; throw new Error("Custom serialization must not execute"); },
  };
  const page = { bridgeId: "bridge-a", __id__: "page-a", route: "pages/index/index", data: { count: 2 } };
  const runtime = { getApp: () => ({ globalData }), getCurrentPages: () => [page] };
  const before = captureAppData(runtime);
  assert.equal(JSON.parse(before.globalData).account, "fixture");
  assert.equal(JSON.parse(before.globalData).token, "[Accessor not evaluated]");
  assert.equal(before.pages[0]?.id, "bridge-a:page-a");
  assert.equal(JSON.parse(before.pages[0]!.data).count, 2);
  page.data.count = 3;
  assert.equal(JSON.parse(captureAppData(runtime).pages[0]!.data).count, 3);
  assert.equal(accessorCalls, 0);
  assert.equal(serializerCalls, 0);
});

test("AppData bounds cyclic/oversized data and handles absent runtime instances", () => {
  const data: Record<string, unknown> = { text: "x".repeat(200_000) };
  data.self = data;
  const snapshot = captureAppData({ getApp: () => ({ globalData: data }), getCurrentPages: () => Array.from({ length: 100 }, (_, index) => ({ route: `page-${index}`, data })) });
  assert.equal(snapshot.pages.length, 30);
  assert.equal(snapshot.truncated, true);
  assert.ok(JSON.stringify(snapshot).length < 200_000);
  assert.match(snapshot.globalData, /Circular/);
  const absent = captureAppData({});
  assert.deepEqual(absent.pages, []);
  assert.equal(absent.globalData, '"[undefined]"');
});
