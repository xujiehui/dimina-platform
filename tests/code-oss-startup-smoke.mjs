import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readCodeOssConfiguration, verifyPackagedProduct } from "../scripts/code-oss.mjs";
import { allocateDebugPort, assertDesktopSession, CdpConnection, launchProduct, removeSmokeDirectory, readFailureLogs, dragSimulatorSash } from "./code-oss-preview-smoke.mjs";

// The default mode disables the business extension to check the native default.
// Development-view mode enables it without issuing a preview/build command.
async function runStartupProbe() {
  const vscode = require("vscode");
  const { readFile, rename, writeFile } = require("node:fs/promises");
  const { setTimeout: delay } = require("node:timers/promises");
  const { DIMINA_STARTUP_REPORT: reportPath, DIMINA_STARTUP_ACTION: actionPath } = process.env;
  if (process.env.DIMINA_STARTUP_VIEWS === "1") {
    const activationDeadline = Date.now() + 10_000;
    while (!vscode.extensions.getExtension("dimina-local.dimina-tools")?.isActive && Date.now() < activationDeadline) await delay(50);
  }
  const report = {
    visibility: vscode.workspace.getConfiguration("workbench.secondarySideBar").get("defaultVisibility"),
    businessExtensionActive: vscode.extensions.getExtension("dimina-local.dimina-tools")?.isActive ?? false,
  };
  async function publish() {
    await writeFile(`${reportPath}.pending`, JSON.stringify(report), { mode: 0o600 });
    await rename(`${reportPath}.pending`, reportPath);
  }
  await publish();
  const deadline = Date.now() + 100_000;
  while (Date.now() < deadline) {
    const action = await readFile(actionPath, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    if (action === "quit") { await vscode.commands.executeCommand("workbench.action.quit"); return; }
    if (action && action !== report.action) {
      if (action === "open") await vscode.commands.executeCommand("workbench.action.toggleAuxiliaryBar");
      else if (action === "open-chat") await vscode.commands.executeCommand("workbench.action.chat.open");
      else if (action === "close") await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
      else if (action === "hide-simulator") await vscode.commands.executeCommand("dimina.simulatorDock.hide");
      else if (action === "show-simulator") await vscode.commands.executeCommand("dimina.showSimulator");
      else if (action === "reload-window") {
        await writeFile(actionPath, "");
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
        return;
      } else if (action === "hide-development-views") {
        await vscode.commands.executeCommand("dimina.simulatorDock.hide");
        await vscode.commands.executeCommand("workbench.action.closePanel");
      } else throw new Error(`Unexpected startup test action: ${action}`);
      report.action = action;
      await publish();
    }
    await delay(100);
  }
  await vscode.commands.executeCommand("workbench.action.quit");
}

function observeStartupLayout() {
  const audit = { observations: 0, everVisible: false, firstVisible: undefined };
  function inspect() {
    const workbench = document.querySelector(".monaco-workbench");
    const auxiliaryBar = document.querySelector('[id="workbench.parts.auxiliarybar"]');
    if (!workbench || !auxiliaryBar || workbench.getBoundingClientRect().width === 0) return;
    audit.observations += 1;
    const visible = auxiliaryBar.getBoundingClientRect().width > 1 && getComputedStyle(auxiliaryBar).display !== "none";
    if (audit.firstVisible === undefined) audit.firstVisible = visible;
    audit.everVisible ||= visible;
  }
  new MutationObserver(inspect).observe(document, { attributes: true, childList: true, subtree: true });
  window.__diminaStartupAudit = audit;
  inspect();
}

function inspectLayout() {
  const auxiliaryBar = document.querySelector('[id="workbench.parts.auxiliarybar"]');
  const simulator = document.getElementById("workbench.parts.diminaSimulator");
  const panel = document.getElementById("workbench.parts.panel");
  const editor = document.getElementById("workbench.parts.editor");
  function isVisible(element) {
    return Boolean(element && element.getBoundingClientRect().width > 1 && element.getBoundingClientRect().height > 1 &&
      getComputedStyle(element).display !== "none" && getComputedStyle(element).visibility !== "hidden");
  }
  return {
    ready: Boolean(document.querySelector(".monaco-workbench") && auxiliaryBar),
    visible: Boolean(auxiliaryBar && auxiliaryBar.getBoundingClientRect().width > 1 && getComputedStyle(auxiliaryBar).display !== "none"),
    panelVisible: isVisible(panel),
    simulatorVisible: isVisible(simulator),
    simulatorWidth: simulator?.getBoundingClientRect().width,
    debuggerVisible: isVisible(document.getElementById("workbench.view.extension.diminaDebugger")),
    chatVisible: isVisible(document.getElementById("workbench.panel.chat")),
    integrityWarning: document.body.innerText.includes("installation appears to be corrupt"),
    dockedLayout: Boolean(isVisible(simulator) && isVisible(panel) && editor &&
      panel.getBoundingClientRect().top >= editor.getBoundingClientRect().bottom - 1 &&
      panel.getBoundingClientRect().right <= simulator.getBoundingClientRect().left + 1 &&
      simulator.getBoundingClientRect().bottom >= panel.getBoundingClientRect().bottom - 1),
    audit: window.__diminaStartupAudit,
  };
}

const repositoryDirectory = fileURLToPath(new URL("../", import.meta.url));
const { lock, productOverrides } = await readCodeOssConfiguration();
const product = await verifyPackagedProduct(join(repositoryDirectory, "out/code-oss", `${process.platform}-${process.arch}`), lock, productOverrides);
await assertDesktopSession();
const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-startup-"));
const profileDirectory = join(temporaryDirectory, "profile");
const extensionsDirectory = join(temporaryDirectory, "extensions");
const probeDirectory = join(extensionsDirectory, "dimina-startup-smoke.probe-0.0.1");
const reportPath = join(temporaryDirectory, "report.json");
const actionPath = join(temporaryDirectory, "action.txt");
const settingsPath = join(profileDirectory, "User/settings.json");
const explicitVisibility = process.env.DIMINA_STARTUP_VISIBLE === "1";
const showDevelopmentViews = process.env.DIMINA_STARTUP_VIEWS === "1";
const settings = `${JSON.stringify({
  "workbench.startupEditor": "none", "window.confirmBeforeClose": "never", "update.mode": "none",
  "telemetry.telemetryLevel": "off", "extensions.autoCheckUpdates": false,
  ...(explicitVisibility ? { "workbench.secondarySideBar.defaultVisibility": "visible" } : {}),
}, null, 2)}\n`;
let launched;
let connection;
let summary = { success: false, explicitVisibility, showDevelopmentViews };

async function waitUntil(description, inspect, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    assert.ok(!launched?.state.closed, "The isolated product exited before startup validation completed.");
    const result = await inspect();
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function readReport() {
  try { return JSON.parse(await readFile(reportPath, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

try {
  await mkdir(join(profileDirectory, "User"), { recursive: true });
  await mkdir(probeDirectory, { recursive: true });
  await mkdir(join(temporaryDirectory, "workspace"));
  await writeFile(settingsPath, settings);
  await writeFile(join(probeDirectory, "package.json"), JSON.stringify({
    name: "probe", publisher: "dimina-startup-smoke", version: "0.0.1", engines: { vscode: `^${lock.version}` },
    main: "./extension.cjs", activationEvents: ["onStartupFinished"],
  }));
  await writeFile(join(probeDirectory, "extension.cjs"), `exports.activate = () => { void (${runStartupProbe.toString()})(); };`);
  const environment = { ...process.env, DIMINA_STARTUP_REPORT: reportPath, DIMINA_STARTUP_ACTION: actionPath };
  for (const variableName of Object.keys(environment)) {
    if (["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_PATH"].includes(variableName) || variableName.startsWith("VSCODE_")) delete environment[variableName];
  }
  const debugPort = await allocateDebugPort();
  launched = launchProduct(product.executable, [
    "--user-data-dir", profileDirectory, "--extensions-dir", extensionsDirectory,
    ...(!showDevelopmentViews ? ["--disable-extension", "dimina-local.dimina-tools"] : []),
    "--new-window", "--skip-welcome", "--skip-release-notes",
    "--disable-workspace-trust", "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${debugPort}`,
    join(temporaryDirectory, "workspace"),
  ], environment, temporaryDirectory);
  await waitUntil("the test-owned CDP endpoint", async () => {
    try { connection = await CdpConnection.connect(debugPort); return true; }
    catch (error) { if (error.cause?.code === "ECONNREFUSED" || error.name === "TimeoutError") return false; throw error; }
  }, 35_000);
  const report = await waitUntil("the startup-only probe", readReport);
  assert.equal(report.businessExtensionActive, showDevelopmentViews);
  assert.equal(report.visibility, explicitVisibility ? "visible" : "hidden", "Native startup defaults must apply before extension contributions.");
  let workbenchContext;
  async function findWorkbench() {
    await connection.discoverContexts();
    const target = connection.targets.find((entry) => entry.type === "page" && entry.url.endsWith("/workbench.html"));
    if (!target) return undefined;
    const sessionId = connection.sessions.get(target.targetId);
    const context = [...connection.contexts.values()].find((entry) => entry.sessionId === sessionId && entry.auxData?.isDefault);
    if (context) workbenchContext = context;
    return context;
  }
  await waitUntil("the workbench context", findWorkbench);
  const initialLayout = await connection.evaluate(workbenchContext, inspectLayout);
  summary = { ...summary, report, initialLayout };
  assert.equal(initialLayout.ready, true, "The startup check must observe the actual native workbench.");
  if (showDevelopmentViews) {
    const developmentLayout = await waitUntil("the simulator and bottom debugger without a manual preview command", async () => {
      const layout = await connection.evaluate(workbenchContext, inspectLayout);
      summary.developmentLayout = layout;
      return layout.simulatorVisible && layout.debuggerVisible && layout.dockedLayout ? layout : undefined;
    }, 5_000);
    assert.equal(developmentLayout.chatVisible, false);
    assert.equal(developmentLayout.integrityWarning, false);
    await waitUntil("the real idle debugger webview", () => connection.findContext("debugger"));
    assert.equal(connection.targets.some((target) => /^http:\/\/127\.0\.0\.1:\d+\//.test(target.url)), false,
      "Restoring development areas must not start a preview runtime.");
    const resized = await dragSimulatorSash(connection, workbenchContext);
    await rm(reportPath);
    await writeFile(actionPath, "reload-window");
    await waitUntil("the probe after native window reload", readReport);
    await waitUntil("the workbench after window reload", findWorkbench);
    const restored = await waitUntil("the independent dock width to restore after reload", async () => {
      const layout = await connection.evaluate(workbenchContext, inspectLayout);
      summary.restoredLayout = layout;
      return layout.simulatorVisible && layout.debuggerVisible && layout.dockedLayout ? layout : undefined;
    });
    assert.ok(Math.abs(restored.simulatorWidth - resized.after) < 2, "Native storage must restore the user's simulator width.");
    assert.equal(restored.integrityWarning, false);
    await writeFile(actionPath, "open-chat");
    await waitUntil("the actual native Chat next to the idle simulator", async () => {
      const layout = await connection.evaluate(workbenchContext, inspectLayout);
      return layout.chatVisible && layout.simulatorVisible;
    });
    await writeFile(actionPath, "hide-simulator");
    await waitUntil("closing only the simulator to preserve Chat and debugger", async () => {
      const layout = await connection.evaluate(workbenchContext, inspectLayout);
      return !layout.simulatorVisible && layout.chatVisible && layout.debuggerVisible;
    });
    await writeFile(actionPath, "show-simulator");
    await waitUntil("the simulator to reopen without replacing Chat", async () => {
      const layout = await connection.evaluate(workbenchContext, inspectLayout);
      return layout.simulatorVisible && layout.chatVisible && layout.dockedLayout;
    });
    await writeFile(actionPath, "close");
    await waitUntil("Chat to close independently", async () => {
      const layout = await connection.evaluate(workbenchContext, inspectLayout);
      return !layout.chatVisible && layout.simulatorVisible && layout.debuggerVisible;
    });
    await writeFile(actionPath, "hide-development-views");
    await waitUntil("the user to hide both development areas", async () => {
      const layout = await connection.evaluate(workbenchContext, inspectLayout);
      return !layout.simulatorVisible && !layout.panelVisible;
    });
    await delay(800);
    const hiddenLayout = await connection.evaluate(workbenchContext, inspectLayout);
    assert.equal(hiddenLayout.simulatorVisible || hiddenLayout.panelVisible, false, "Initialization must not continuously reopen manually hidden views.");
    summary = { ...summary, success: true, manualHide: true, widthRestored: resized, independentClose: true };
  } else {
    assert.equal(initialLayout.visible, explicitVisibility);

    // Observe from document creation on a fresh renderer startup, not just a
    // screenshot after onStartupFinished. No business extension is enabled.
    await connection.call("Page.enable", {}, workbenchContext.sessionId);
    await connection.call("Page.addScriptToEvaluateOnNewDocument", { source: `(${observeStartupLayout.toString()})();` }, workbenchContext.sessionId);
    await rm(reportPath);
    await connection.call("Page.reload", {}, workbenchContext.sessionId);
    await waitUntil("the restarted probe", readReport);
    await waitUntil("the restarted workbench context", findWorkbench);
    const startupLayout = await waitUntil("the first observed native layout", async () => {
      const layout = await connection.evaluate(workbenchContext, inspectLayout);
      summary.startupLayout = layout;
      return layout.audit?.observations > 0 ? layout : undefined;
    });
    assert.equal(startupLayout.visible, explicitVisibility);
    if (!explicitVisibility) assert.equal(startupLayout.audit.firstVisible, false);
    assert.equal(startupLayout.audit.everVisible, explicitVisibility, "Chat must not appear for one frame and then be hidden.");
    if (!explicitVisibility) {
      await writeFile(actionPath, "open");
      await waitUntil("manual Chat opening", async () => (await connection.evaluate(workbenchContext, inspectLayout)).visible);
    }
    await writeFile(actionPath, "close");
    await waitUntil("manual Chat closing", async () => !(await connection.evaluate(workbenchContext, inspectLayout)).visible);
    summary = { ...summary, success: true, businessExtensionDisabled: true, initialLayout, startupLayout, manualChat: true };
  }
} catch (error) {
  process.exitCode = 1;
  summary = { ...summary, error: error.message, cdp: connection?.describe(), logs: await readFailureLogs(profileDirectory).catch(() => []) };
} finally {
  if (launched && !launched.state.closed) {
    await writeFile(actionPath, "quit");
    let quitTimer;
    try {
      const normalQuit = await Promise.race([
        launched.closed.then(() => true),
        new Promise((resolveQuit) => { quitTimer = setTimeout(() => resolveQuit(false), 20_000); }),
      ]);
      if (!normalQuit) { launched.stop("Startup test did not quit normally."); await launched.closed; }
    } finally { clearTimeout(quitTimer); }
  }
  connection?.close();
  if (launched) {
    const normalExit = launched.state.exitCode === 0 && launched.state.signal === null;
    if (!normalExit) {
      process.exitCode = 1;
      summary = { ...summary, success: false, process: {
        exitCode: launched.state.exitCode, signal: launched.state.signal,
        stderr: launched.state.stderrTail.toString("utf8"),
      } };
    }
  }
  if (await readFile(settingsPath, "utf8").catch(() => "") !== settings) {
    process.exitCode = 1;
    summary = { ...summary, success: false, error: "Startup must not rewrite user settings." };
  }
  await removeSmokeDirectory(temporaryDirectory);
}
(summary.success ? console.log : console.error)(JSON.stringify(summary, null, 2));
