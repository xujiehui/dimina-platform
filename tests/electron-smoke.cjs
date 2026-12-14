const assert = require("node:assert/strict");
const { mkdtempSync, realpathSync } = require("node:fs");
const { cp, mkdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { app, BrowserWindow, dialog, webContents } = require("electron");
const { addPreviewCounterPage } = require("./preview-counter-fixture.cjs");

const repositoryDirectory = resolve(__dirname, "..");
const temporaryDirectory = realpathSync(mkdtempSync(join(tmpdir(), "dimina-electron-")));
const projectDirectory = join(temporaryDirectory, "project");
const deadline = Date.now() + 100_000;
// Keep automation deterministic when another desktop application occludes the test window.
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.setPath("userData", temporaryDirectory);
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [projectDirectory] });
require("../apps/studio/dist/main.cjs");

async function waitFor(description, readValue) {
  while (Date.now() < deadline) {
    const value = await readValue();
    if (value) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
  }
  throw new Error(`Timed out: ${description}`);
}

async function run() {
  await cp(join(repositoryDirectory, "templates/miniprogram/base"), projectDirectory, { recursive: true });
  await addPreviewCounterPage(projectDirectory);
  const window = await waitFor("workbench window", async () => BrowserWindow.getAllWindows()[0]);
  window.webContents.on("console-message", (event) => console.log(`[workbench] ${event.message}`));
  await waitFor("workbench preload and React", () => window.webContents.executeJavaScript("Boolean(window.studio && document.querySelector('button'))"));
  await window.webContents.executeJavaScript(`(() => {
    window.__smokeEvents = [];
    window.studio.onBuildEvent(event => window.__smokeEvents.push(event));
    Array.from(document.querySelectorAll('button')).find(button => button.textContent === '打开项目').click();
  })()`);
  await waitFor("project and editor loaded", () => window.webContents.executeJavaScript("document.querySelectorAll('.file-button').length > 0 && !Array.from(document.querySelectorAll('button')).find(button => button.textContent === '编译')?.disabled"));
  await window.webContents.executeJavaScript("Array.from(document.querySelectorAll('button')).find(button => button.textContent === '编译').click()");
  const result = await waitFor("completed official compiler build", async () => {
    const events = await window.webContents.executeJavaScript("window.__smokeEvents");
    const failure = events.find(event => event.status === 'failed');
    if (failure) throw new Error(JSON.stringify(failure.diagnostics));
    return events.find(event => event.status === 'succeeded' && event.artifact);
  });
  const workspace = { workspaceId: result.workspaceId };
  const preview = await waitFor("isolated preview view", async () => webContents.getAllWebContents().find((contents) => contents.getURL().startsWith("preview://app/")));
  preview.on("console-message", (event) => console.log(`[preview] ${event.message}`));
  const readPreviewState = () => preview.executeJavaScript(`({
    ready: document.documentElement.dataset.previewReady,
    status: document.querySelector('#preview-status')?.textContent,
    error: document.querySelector('#preview-status')?.dataset.state,
    text: Array.from(document.querySelectorAll('iframe')).map(frame => {
      try { return frame.contentDocument?.body?.textContent || ''; } catch { return ''; }
    }).join(' '),
    count: Array.from(document.querySelectorAll('iframe')).map(frame => frame.contentDocument?.querySelector('.count')?.textContent).find(Boolean),
    frames: Array.from(document.querySelectorAll('iframe')).map(frame => ({ source: frame.src, documentUrl: frame.contentDocument?.URL, state: frame.contentDocument?.readyState })),
    privilegedBridge: typeof window.studio,
    nodeRequire: typeof require
  })`);
  const state = await waitFor("compiled miniapp rendering", async () => {
    const current = await readPreviewState();
    if (current.error) throw new Error(current.status);
    return current.ready && current.text.includes("Hello, Dimina") ? current : null;
  }).catch(async error => { throw new Error(`${error.message}; last preview state: ${JSON.stringify(await readPreviewState())}`); });
  assert.equal(state.privilegedBridge, "undefined");
  assert.equal(state.nodeRequire, "undefined");
  assert.equal(await preview.executeJavaScript("fetch('studio://workbench/index.html').then(() => false, () => true)"), true);
  const clicked = await preview.executeJavaScript(`(() => {
    for (const frame of document.querySelectorAll('iframe')) {
      const button = frame.contentDocument?.querySelector('.primary');
      if (button) { button.click(); return true; }
    }
    return false;
  })()`);
  assert.equal(clicked, true, "Rendered miniapp must expose its counter button");
  await waitFor("miniapp logic Worker updating the view", async () => (await readPreviewState()).count?.trim() === "1");
  const embeddedView = window.contentView.children.find(view => view.webContents === preview);
  assert.ok(embeddedView && embeddedView.getBounds().width > 0 && embeddedView.getBounds().height > 0);
  await mkdir(join(repositoryDirectory, ".cache"), { recursive: true });
  await writeFile(join(repositoryDirectory, ".cache/workbench-smoke.png"), (await window.webContents.capturePage()).toPNG());
  await writeFile(join(repositoryDirectory, ".cache/preview-smoke.png"), (await preview.capturePage()).toPNG());
  console.log(JSON.stringify({ success: true, electron: process.versions.electron, workspaceId: workspace.workspaceId, buildId: result.buildId, preview: await readPreviewState(), counterUpdated: true }, null, 2));
  app.quit();
}

run().catch((error) => { console.error(error); app.exit(1); });
app.on("will-quit", () => { void rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined); });
