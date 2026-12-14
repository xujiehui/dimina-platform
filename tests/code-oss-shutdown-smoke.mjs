import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readCodeOssConfiguration, verifyPackagedProduct } from "../scripts/code-oss.mjs";
import { allocateDebugPort, assertDesktopSession, CdpConnection, launchProduct, readFailureLogs, removeSmokeDirectory } from "./code-oss-preview-smoke.mjs";

// Keep the real runtime debugger attached until native window close. Closing the
// preview first would hide the Electron target-teardown regression.
const repositoryDirectory = fileURLToPath(new URL("../", import.meta.url));
const template = process.env.DIMINA_SHUTDOWN_TEMPLATE ?? "basic";
const action = process.env.DIMINA_SHUTDOWN_ACTION ?? "close-window";
assert.ok(["basic", "game"].includes(template));
assert.ok(["close-window", "quit"].includes(action));
const { lock, productOverrides } = await readCodeOssConfiguration();
const product = await verifyPackagedProduct(join(repositoryDirectory, "out/code-oss", `${process.platform}-${process.arch}`), lock, productOverrides);
await assertDesktopSession();
const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dq-"));
const profileDirectory = join(temporaryDirectory, "profile");
const extensionsDirectory = join(temporaryDirectory, "extensions");
const probeDirectory = join(extensionsDirectory, "dimina-shutdown.probe-0.0.1");
const projectDirectory = join(temporaryDirectory, "project");
const reportPath = join(temporaryDirectory, "report.json");
const actionPath = join(temporaryDirectory, "action.txt");
let launched;
let browserConnection;
let mainConnection;
const summary = { success: false, template, action };

async function runShutdownProbe() {
  const vscode = require("vscode");
  const { readFile, rename, writeFile } = require("node:fs/promises");
  const { setTimeout: delay } = require("node:timers/promises");
  const reportPath = process.env.DIMINA_SHUTDOWN_REPORT;
  async function publish(report) {
    await writeFile(`${reportPath}.pending`, JSON.stringify(report), { mode: 0o600 });
    await rename(`${reportPath}.pending`, reportPath);
  }
  try {
    await vscode.extensions.getExtension("dimina-local.dimina-tools").activate();
    await vscode.commands.executeCommand("dimina.preview");
    await publish({ ready: true });
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const action = await readFile(process.env.DIMINA_SHUTDOWN_ACTION_FILE, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      if (action) {
        await publish({ ready: true, closing: action });
        await vscode.commands.executeCommand(action === "close-window" ? "workbench.action.closeWindow" : "workbench.action.quit");
        return;
      }
      await delay(50);
    }
    throw new Error("No shutdown action received.");
  } catch (error) {
    await publish({ error: error.message });
    await vscode.commands.executeCommand("workbench.action.quit");
  }
}

async function waitUntil(description, inspect, timeoutMilliseconds = 60000) {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    assert.ok(!launched.state.closed, `Product exited while waiting for ${description}: ${launched.state.exitCode ?? launched.state.signal}`);
    const result = await inspect();
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function evaluateMain(expression) {
  const result = await mainConnection.call("Runtime.evaluate", { expression, returnByValue: true });
  assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
  return result.result?.value;
}

async function waitForExit() {
  let timer;
  try {
    assert.equal(await Promise.race([
      launched.closed.then(() => true),
      new Promise((resolveWaiting) => { timer = setTimeout(() => resolveWaiting(false), 20000); }),
    ]), true, "The test-owned product must quit normally without signals from the harness.");
    assert.equal(launched.state.exitCode, 0);
    assert.equal(launched.state.signal, null);
    assert.equal(launched.state.terminationReason, undefined);
  } finally { clearTimeout(timer); }
}

try {
  await mkdir(join(profileDirectory, "User"), { recursive: true });
  await mkdir(probeDirectory, { recursive: true });
  await cp(join(repositoryDirectory, template === "game" ? "templates/miniprogram/air-battle" : "templates/miniprogram/base"), projectDirectory, { recursive: true });
  await writeFile(join(profileDirectory, "User/settings.json"), JSON.stringify({
    "workbench.startupEditor": "none", "window.confirmBeforeClose": "never", "files.hotExit": "off",
    "telemetry.telemetryLevel": "off", "update.mode": "none", "extensions.autoCheckUpdates": false,
    "typescript.disableAutomaticTypeAcquisition": true, "npm.fetchOnlinePackageInfo": false,
  }));
  await writeFile(join(probeDirectory, "package.json"), JSON.stringify({
    name: "probe", publisher: "dimina-shutdown", version: "0.0.1", engines: { vscode: `^${lock.version}` },
    main: "./extension.cjs", activationEvents: ["onStartupFinished"],
  }));
  await writeFile(join(probeDirectory, "extension.cjs"), `exports.activate = () => { void (${runShutdownProbe.toString()})(); };`);
  const environment = { ...process.env, DIMINA_SHUTDOWN_REPORT: reportPath, DIMINA_SHUTDOWN_ACTION_FILE: actionPath };
  for (const variableName of Object.keys(environment)) {
    if (["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_PATH"].includes(variableName) || variableName.startsWith("VSCODE_")) delete environment[variableName];
  }
  const browserPort = await allocateDebugPort();
  const inspectorPort = await allocateDebugPort();
  launched = launchProduct(product.executable, [
    "--user-data-dir", profileDirectory, "--extensions-dir", extensionsDirectory, "--new-window", "--skip-welcome",
    "--skip-release-notes", "--disable-workspace-trust", `--remote-debugging-port=${browserPort}`,
    `--inspect=127.0.0.1:${inspectorPort}`, projectDirectory,
  ], environment, temporaryDirectory);
  await waitUntil("the test-owned browser endpoint", async () => {
    try { browserConnection = await CdpConnection.connect(browserPort); return true; }
    catch (error) { if (error.cause?.code === "ECONNREFUSED" || error.name === "TimeoutError") return false; throw error; }
  }, 60000);
  await waitUntil("the preview command", async () => {
    const report = JSON.parse(await readFile(reportPath, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "{}";
    }));
    if (report.error) throw new Error(report.error);
    return report.ready;
  });
  summary.debuggerTargets = await waitUntil("the attached iframe and worker debugger targets", async () => {
    const context = await browserConnection.findContext("debugger");
    if (!context) return undefined;
    return browserConnection.evaluate(context, function inspectConnectedDebugger() {
      const selector = document.getElementById("runtime-target");
      const targets = [...(selector?.options ?? [])].map((option) => option.textContent);
      return !selector?.disabled && targets.some((target) => target.includes("[iframe]")) && targets.some((target) => target.includes("[worker]")) ? targets : undefined;
    });
  });
  browserConnection.close();
  browserConnection = undefined;

  // Use only this process's inspector to observe native close and then quit the
  // macOS background application; never terminate another running client.
  const endpoints = await (await fetch(`http://127.0.0.1:${inspectorPort}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
  const inspectorUrl = new URL(endpoints[0].webSocketDebuggerUrl);
  assert.equal(inspectorUrl.hostname, "127.0.0.1");
  assert.equal(inspectorUrl.port, String(inspectorPort));
  const socket = new WebSocket(inspectorUrl);
  mainConnection = new CdpConnection(socket);
  await new Promise((resolveOpen, rejectOpen) => {
    const timer = setTimeout(() => { socket.close(); rejectOpen(new Error("Inspector connection timed out.")); }, 3000);
    socket.addEventListener("open", () => { clearTimeout(timer); resolveOpen(); }, { once: true });
    socket.addEventListener("error", () => { clearTimeout(timer); rejectOpen(new Error("Inspector connection failed.")); }, { once: true });
  });
  const electronExpression = `process.getBuiltinModule("module").createRequire(${JSON.stringify(join(product.appDirectory, "package.json"))})("electron")`;
  assert.equal(await evaluateMain(`${electronExpression}.BrowserWindow.getAllWindows().length`), 1);
  assert.equal(await evaluateMain(`${electronExpression}.webContents.getAllWebContents().some((contents) => contents.debugger.isAttached())`), true);
  const observeBackgroundClose = action === "close-window" && process.platform === "darwin";
  if (!observeBackgroundClose) {
    mainConnection.close();
    mainConnection = undefined;
  }
  await writeFile(actionPath, action);
  if (observeBackgroundClose) {
    await waitUntil("the native window to close without crashing", () => evaluateMain(`${electronExpression}.BrowserWindow.getAllWindows().length === 0`), 15000);
    summary.nativeWindowClosed = true;
    await evaluateMain(`setTimeout(() => ${electronExpression}.app.quit(), 100); true`);
    mainConnection.close();
    mainConnection = undefined;
  }
  await waitForExit();
  summary.success = true;
} catch (error) {
  process.exitCode = 1;
  summary.error = error.message;
  summary.logs = await readFailureLogs(profileDirectory).catch(() => []);
} finally {
  browserConnection?.close();
  mainConnection?.close();
  if (launched && !launched.state.closed) { launched.stop("Shutdown regression did not finish normally."); await launched.closed; }
  if (launched && !summary.success) summary.process = {
    exitCode: launched.state.exitCode, signal: launched.state.signal, terminationReason: launched.state.terminationReason,
    stderr: launched.state.stderrTail.toString("utf8"),
  };
  await removeSmokeDirectory(temporaryDirectory);
}
(summary.success ? console.log : console.error)(JSON.stringify(summary, null, 2));
