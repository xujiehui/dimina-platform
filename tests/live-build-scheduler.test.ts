import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { LiveBuildScheduler } from "../apps/vscode-extension/src/live-build-scheduler.js";

test("rapid saves coalesce and changes during a build wait for its terminal event", async (testContext) => {
  let startedBuilds = 0;
  const scheduler = new LiveBuildScheduler({
    debounceMs: 15,
    build: async () => { startedBuilds += 1; },
    onError: (error) => { throw error; },
  });
  testContext.after(() => scheduler.dispose());
  scheduler.schedule();
  scheduler.schedule();
  scheduler.schedule();
  await delay(50);
  assert.equal(startedBuilds, 1);
  scheduler.schedule();
  scheduler.schedule();
  await delay(50);
  assert.equal(startedBuilds, 1, "A start acknowledgement is not a completed build.");
  assert.equal(scheduler.hasPendingChanges, true);
  scheduler.notifyBuildStatus("succeeded");
  await delay(10);
  assert.equal(startedBuilds, 2);
  assert.equal(scheduler.hasPendingChanges, false);
});

test("pause, resume, manual compile and disposal do not leave automatic work behind", async () => {
  let startedBuilds = 0;
  const scheduler = new LiveBuildScheduler({ debounceMs: 10, build: async () => { startedBuilds += 1; }, onError: () => undefined });
  scheduler.schedule();
  scheduler.setEnabled(false);
  scheduler.schedule();
  await delay(35);
  assert.equal(startedBuilds, 0);
  await scheduler.buildNow();
  assert.equal(startedBuilds, 1);
  scheduler.notifyBuildStatus("failed");
  scheduler.setEnabled(true);
  await delay(35);
  assert.equal(startedBuilds, 2);
  scheduler.schedule();
  scheduler.dispose();
  scheduler.notifyBuildStatus("cancelled");
  await delay(35);
  assert.equal(startedBuilds, 2);
});

test("a failed start releases the scheduler for a subsequent save", async (testContext) => {
  let attempts = 0;
  const errors: unknown[] = [];
  const scheduler = new LiveBuildScheduler({
    debounceMs: 10,
    build: async () => { attempts += 1; if (attempts === 1) throw new Error("Service unavailable"); },
    onError: (error) => errors.push(error),
  });
  testContext.after(() => scheduler.dispose());
  await scheduler.buildNow();
  scheduler.schedule();
  await delay(35);
  assert.equal(attempts, 2);
  assert.equal(errors.length, 1);
});
