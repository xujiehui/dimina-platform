import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transform } from "esbuild";

interface PreviewAssetManifest {
  files: { path: string; sha256: string }[];
}

function createContainerPresentationFixture(compiledContainer: string) {
  let nextIdentifier = 0;
  let elapsedMilliseconds = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, { callback: () => void; deadline: number }>();
  const scheduler = {
    requestAnimationFrame(callback: FrameRequestCallback) { frames.set(++nextIdentifier, callback); return nextIdentifier; },
    cancelAnimationFrame(identifier: number) { frames.delete(identifier); },
    setTimeout(callback: () => void, delay: number) {
      timers.set(++nextIdentifier, { callback, deadline: elapsedMilliseconds + delay });
      return nextIdentifier;
    },
    clearTimeout(identifier: number) { timers.delete(identifier); },
  };
  const containerModule = { exports: {} as Record<string, unknown> };
  const runtimeContext = {
    module: containerModule, exports: containerModule.exports,
    URL, URLSearchParams, window: scheduler, ...scheduler,
    __testPresentationWait: undefined as (() => Promise<void>) | undefined,
  };
  // Evaluate the built module without creating a container or bootstrapping application code.
  runInNewContext(compiledContainer, runtimeContext, { filename: "ticketed-container.cjs", timeout: 1_000 });
  assert.equal(typeof containerModule.exports.createContainer, "function");
  assert.ok(runtimeContext.__testPresentationWait, "Expose the adapted wait from the real bundled container.");
  return {
    waitForPresentation: runtimeContext.__testPresentationWait, frames, timers,
    paint() {
      const scheduledFrames = [...frames.values()];
      frames.clear();
      for (const callback of scheduledFrames) callback(elapsedMilliseconds);
    },
    advanceTime(milliseconds: number) {
      elapsedMilliseconds += milliseconds;
      for (const [identifier, timer] of [...timers]) {
        if (timer.deadline > elapsedMilliseconds) continue;
        timers.delete(identifier);
        timer.callback();
      }
    },
  };
}

test("the pinned Web container builds with ticket-relative workers and verifiable host assets", async (testContext) => {
  const previewDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-ide-preview-assets-"));
  testContext.after(() => rm(previewDirectory, { recursive: true, force: true }));
  const buildModule = await import(new URL("../scripts/build-ide-preview.mjs", import.meta.url).href) as {
    buildIdePreview: (destinationDirectory: string) => Promise<PreviewAssetManifest>;
  };
  const manifest = await buildModule.buildIdePreview(previewDirectory);
  const containerSource = await readFile(join(previewDirectory, "runtime/assets/container.js"), "utf8");
  assert.ok(containerSource.includes('new URL("./service.js",import.meta.url)'), "Worker URLs must resolve beside the ticketed container module.");
  assert.equal(containerSource.includes("/assets/service.js"), false, "An unticketed root URL cannot load an authorized worker.");
  const pageFrameSource = await readFile(join(previewDirectory, "runtime/pageFrame.html"), "utf8");
  assert.match(pageFrameSource, /src="\.\/assets\/pageFrame\.js"/);
  assert.match(pageFrameSource, /href="\.\/assets\/pageFrame\.css"/);
  for (const runtimeFile of ["service.js", "pageFrame.js"]) {
    const instrumentedSource = await readFile(join(previewDirectory, "runtime/assets", runtimeFile), "utf8");
    assert.equal(instrumentedSource.split('kind: "dimina.console.capture"').length - 1, 1,
      "Install exactly one one-way console observer in each pinned IDE runtime.");
  }
  for (const resourcePath of ["index.html", "host.js", "host.css", "runtime/assets/container.js", "runtime/assets/service.js", "runtime/assets/index.css", "runtime/pageFrame.html"]) {
    const asset = manifest.files.find((entry) => entry.path === resourcePath);
    assert.ok(asset, `The preview manifest must authorize ${resourcePath}.`);
    const actualDigest = createHash("sha256").update(await readFile(join(previewDirectory, resourcePath))).digest("hex");
    assert.equal(actualDigest, asset.sha256);
  }

  await testContext.test("the styled capsule API reports its actual mini-app-relative rectangle", async () => {
    const navigationStyles = await readFile(new URL("../packages/preview-host/src/navigation.css", import.meta.url), "utf8");
    assert.ok((await readFile(join(previewDirectory, "host.css"), "utf8")).endsWith(navigationStyles),
      "Ship the navigation presentation in the authorized host stylesheet.");
    const geometryMethods = [...containerSource.matchAll(/getMenuButtonBoundingClientRect\(\) \{[\s\S]*?\n  \}/g)];
    assert.equal(geometryMethods.length, 1);
    const readMenuRectangle = runInNewContext(`({ ${geometryMethods[0]![0]} }).getMenuButtonBoundingClientRect`, {}, { timeout: 1_000 }) as
      (this: { el: { querySelector: (selector: string) => object; getBoundingClientRect: () => object } }) => object;
    const rectangle = readMenuRectangle.call({
      el: {
        querySelector: (selector) => {
          assert.equal(selector, ".dimina-mini-app-navigation__actions");
          return { getBoundingClientRect: () => ({ left: 336, top: 86, width: 87, height: 32 }) };
        },
        getBoundingClientRect: () => ({ left: 40, top: 80 }),
      },
    });
    assert.deepEqual(JSON.parse(JSON.stringify(rectangle)), {
      left: 296, top: 6, right: 383, bottom: 38, width: 87, height: 32, x: 296, y: 6,
    });
  });

  const presentationAdapters = [...containerSource.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)=\(\)=>__diminaPreviewFrames\.waitForPresentationFrames\(\)/g)];
  assert.equal(presentationAdapters.length, 1, "Adapt exactly one presentation wait in the pinned container, not just an unused helper.");
  assert.match(containerSource, /\bvar __diminaPreviewFrames\s*=/, "Bundle the bounded presentation helper into the IDE container.");
  assert.doesNotMatch(containerSource, /window\.onload\s*=/, "The pinned demo bootstrap must not execute in this fixture.");
  const ticketedContainerUrl = "http://127.0.0.1:43123/__preview/test-ticket/runtime/assets/container.js";
  const { code: compiledContainer } = await transform(containerSource.replaceAll("import.meta.url", JSON.stringify(ticketedContainerUrl)), {
    loader: "js", format: "cjs", target: "node22",
  });
  const instrumentedContainer = `${compiledContainer}\nglobalThis.__testPresentationWait = ${presentationAdapters[0]![1]};\n`;

  await testContext.test("the built container settles after 250 ms when no animation frame is delivered", async () => {
    const fixture = createContainerPresentationFixture(instrumentedContainer);
    let completed = false;
    const presentation = fixture.waitForPresentation().then(() => { completed = true; });
    const lateFrame = [...fixture.frames.values()][0]!;
    assert.equal(fixture.frames.size, 1);
    assert.equal(fixture.timers.size, 1);
    fixture.advanceTime(249);
    await Promise.resolve();
    assert.equal(completed, false, "The fallback must not complete before its 250 ms deadline.");
    fixture.advanceTime(1);
    await Promise.resolve();
    assert.equal(completed, true, "The actual container wait must settle even if Chromium withholds all frames.");
    await presentation;
    assert.equal(fixture.frames.size, 0);
    assert.equal(fixture.timers.size, 0);
    lateFrame(250);
    assert.equal(fixture.frames.size, 0, "A late callback must not schedule another frame after the fallback.");
    assert.equal(fixture.timers.size, 0);
  });

  await testContext.test("the built container still waits for two visible frames and clears its fallback", async () => {
    const fixture = createContainerPresentationFixture(instrumentedContainer);
    let completed = false;
    const presentation = fixture.waitForPresentation().then(() => { completed = true; });
    fixture.paint();
    await Promise.resolve();
    assert.equal(completed, false);
    assert.equal(fixture.frames.size, 1);
    assert.equal(fixture.timers.size, 1);
    fixture.paint();
    await Promise.resolve();
    assert.equal(completed, true);
    await presentation;
    assert.equal(fixture.frames.size, 0);
    assert.equal(fixture.timers.size, 0);
  });
});
