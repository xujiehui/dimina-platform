import assert from "node:assert/strict";
import test from "node:test";
import type { BuildEvent } from "@dimina-studio/contracts";
import { BuildCompletionTracker } from "../apps/vscode-extension/src/build-completion-tracker.js";

test("a missing terminal event times out and cleanup does not revive a cancelled waiter", async (context) => {
  const tracker = new BuildCompletionTracker();
  context.after(() => tracker.dispose());
  const cancellation = new AbortController();
  await assert.rejects(tracker.waitForSuccess("workspace", "build", cancellation.signal, 5), /超时/);
  cancellation.abort();
  await assert.rejects(tracker.waitForSuccess("workspace", "build", cancellation.signal), /取消/);
  tracker.clear();
});

test("a success without an artifact and a prior build's success cannot authorize preview", async (context) => {
  const tracker = new BuildCompletionTracker();
  context.after(() => tracker.dispose());
  const event: BuildEvent = { protocolVersion: 1, workspaceId: "workspace", buildId: "build", status: "succeeded", diagnostics: [] };
  tracker.observe(event);
  await assert.rejects(tracker.waitForSuccess("workspace", "build", new AbortController().signal), /未分享旧包/);
  await assert.rejects(tracker.waitForSuccess("workspace", "other-build", new AbortController().signal), /替代/);
});
