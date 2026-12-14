import assert from "node:assert/strict";
import test from "node:test";
import { waitForPresentationFrames, type PresentationFrameScheduler } from "../packages/preview-host/src/presentation-frame.js";

function createScheduler() {
  let nextIdentifier = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const cancelledFrames: number[] = [];
  const scheduler: PresentationFrameScheduler = {
    requestAnimationFrame(callback) { frames.set(++nextIdentifier, callback); return nextIdentifier; },
    cancelAnimationFrame(identifier) { cancelledFrames.push(identifier); frames.delete(identifier); },
    setTimeout(callback, delay) { timers.set(++nextIdentifier, { callback, delay }); return nextIdentifier; },
    clearTimeout(identifier) { timers.delete(identifier); },
  };
  return {
    scheduler, frames, timers, cancelledFrames,
    paint() {
      const scheduled = [...frames];
      frames.clear();
      for (const [, callback] of scheduled) callback(0);
    },
    expireFallback() {
      for (const [identifier, timer] of [...timers]) { timers.delete(identifier); timer.callback(); }
    },
  };
}

test("visible preview presentation still waits for two frames and clears its fallback", async () => {
  const fixture = createScheduler();
  let completed = false;
  const presentation = waitForPresentationFrames(fixture.scheduler).then(() => { completed = true; });
  fixture.paint();
  await Promise.resolve();
  assert.equal(completed, false);
  fixture.paint();
  await presentation;
  assert.equal(completed, true);
  assert.equal(fixture.timers.size, 0);
  assert.equal(fixture.frames.size, 0);
});

test("an occluded candidate completes its presentation wait without receiving any animation frame", async () => {
  const fixture = createScheduler();
  const presentation = waitForPresentationFrames(fixture.scheduler);
  const lateFrame = [...fixture.frames.values()][0]!;
  assert.equal([...fixture.timers.values()][0]?.delay, 250);
  fixture.expireFallback();
  await presentation;
  assert.equal(fixture.cancelledFrames.length, 1);
  assert.equal(fixture.frames.size, 0);
  lateFrame(0);
  assert.equal(fixture.frames.size, 0, "A late callback must not queue a new frame after completion.");
});

test("occlusion between the first and second frames cancels the remaining frame", async () => {
  const fixture = createScheduler();
  const presentation = waitForPresentationFrames(fixture.scheduler);
  fixture.paint();
  const pendingFrame = [...fixture.frames.keys()][0]!;
  fixture.expireFallback();
  await presentation;
  assert.deepEqual(fixture.cancelledFrames, [pendingFrame]);
  assert.equal(fixture.timers.size, 0);
  assert.equal(fixture.frames.size, 0);
});
