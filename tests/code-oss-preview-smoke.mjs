import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as filesystemConstants } from "node:fs";
import { access, chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readCodeOssConfiguration, verifyPackagedProduct } from "../scripts/code-oss.mjs";
import { verifyRuntimeDebugger } from "./code-oss-debugger-smoke.mjs";
import { addPreviewCounterPage } from "./preview-counter-fixture.cjs";

// Run explicitly with Node 22 after assembling and packaging the real product.
// This test installs no dependencies and never connects to another app's CDP port.
const repositoryDirectory = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const productTimeoutMs = 280_000;
const verificationTimeoutMs = 250_000;
const shutdownTimeoutMs = 20_000;
const outputLimitBytes = 10_000;
const runtimeUrlPattern = /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/index\.html$/;
const identifierPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function isInside(directoryPath, candidatePath) {
  const relativePath = relative(directoryPath, candidatePath);
  return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

async function assertDesktopSession() {
  if (process.platform === "darwin") {
    const consoleStatus = await stat("/dev/console");
    assert.ok(process.getuid?.() > 0 && consoleStatus.uid === process.getuid(),
      "The packaged macOS GUI requires a logged-in desktop session owned by the current user; headless/root execution is not supported.");
  } else if (process.platform === "linux") {
    assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY,
      "The packaged Linux GUI requires a desktop display. Start Xvfb externally if needed; this test never adds --no-sandbox.");
  }
}

async function removeSmokeDirectory(directoryPath) {
  let pathStatus;
  try { pathStatus = await lstat(directoryPath); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  // Published build snapshots are read-only. Do not follow links while cleaning up.
  if (!pathStatus.isSymbolicLink()) {
    if (pathStatus.isDirectory()) {
      await chmod(directoryPath, 0o700);
      for (const entryName of await readdir(directoryPath)) await removeSmokeDirectory(join(directoryPath, entryName));
    } else if (pathStatus.isFile()) await chmod(directoryPath, 0o600);
  }
  await rm(directoryPath, { recursive: true, force: true });
}

async function allocateDebugPort() {
  const listener = createServer();
  await new Promise((resolveListening, rejectListening) => {
    listener.once("error", rejectListening);
    listener.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolveListening);
  });
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  await new Promise((resolveClosed, rejectClosed) => listener.close((error) => error ? rejectClosed(error) : resolveClosed()));
  return address.port;
}

async function writeAtomicJson(filePath, value) {
  const pendingPath = `${filePath}.pending`;
  await writeFile(pendingPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(pendingPath, filePath);
}

async function isPreviewListenerClosed(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000), redirect: "error" });
    await response.body?.cancel();
    return response.status === 404;
  } catch (error) {
    // A timeout is not proof of closure; require an actual connection refusal/reset.
    return ["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"].includes(error.cause?.code);
  }
}

// Serialized into a normal onStartupFinished User extension. It observes the real
// built-in, uses ordinary editor APIs, and supplies no implementation of Dimina.
async function runEditorProbe(context) {
  const assert = require("node:assert/strict");
  const { access, lstat, mkdir, readFile, readdir, realpath, rename, writeFile } = require("node:fs/promises");
  const { dirname, isAbsolute, join, relative, sep } = require("node:path");
  const { setTimeout: delay } = require("node:timers/promises");
  const vscode = require("vscode");
  const resultPath = process.env.DIMINA_PREVIEW_SMOKE_RESULT;
  const actionPath = process.env.DIMINA_PREVIEW_SMOKE_ACTION;
  const finishPath = process.env.DIMINA_PREVIEW_SMOKE_FINISH;
  const sourcePath = process.env.DIMINA_PREVIEW_SMOKE_SOURCE;
  const builtinIdentifier = "dimina-local.dimina-tools";
  const deadline = Date.now() + 265_000;
  const publishedBuildIds = new Set();
  const observedBuildAttemptIds = new Set();
  const report = { schemaVersion: 1, phase: "bootstrap", sequence: 0, activeManifests: [], diagnostics: [], previewTabs: [] };
  let projectDirectory;
  let buildDirectory;
  let activeDirectory;
  let builtinExtension;
  let lastRequestId;

  function isInside(directoryPath, candidatePath) {
    const relativePath = relative(directoryPath, candidatePath);
    return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
  }

  async function withTimeout(operation, description) {
    let timer;
    try {
      return await Promise.race([
        operation,
        new Promise((resolveWaiting, rejectWaiting) => {
          timer = setTimeout(() => rejectWaiting(new Error(`Timed out waiting for ${description}.`)), 30_000);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }

  function findPreviewTabs() {
    return vscode.window.tabGroups.all.flatMap((group) => group.tabs
      .filter((tab) => tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("dimina.previewSimulator"))
      .map((tab) => ({ tab, viewType: tab.input.viewType, viewColumn: group.viewColumn, isActive: tab.isActive })));
  }

  async function waitForPreviewTabs(expectedCount) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const tabs = findPreviewTabs();
      if (tabs.length === expectedCount) return tabs;
      await delay(50);
    }
    throw new Error(`Expected ${expectedCount} actual preview tabs after the editor operation.`);
  }

  async function collectObservations() {
    if (activeDirectory) {
      let filenames;
      try { filenames = await readdir(activeDirectory); }
      catch (error) { if (error.code !== "ENOENT") throw error; filenames = []; }
      report.activeManifests = [];
      for (const filename of filenames.sort()) {
        assert.match(filename, /^[A-Za-z0-9_-]+\.json$/);
        const manifestPath = join(activeDirectory, filename);
        assert.ok((await lstat(manifestPath)).isFile());
        const artifact = JSON.parse(await readFile(manifestPath, "utf8"));
        report.activeManifests.push({ filename, artifact });
        publishedBuildIds.add(artifact.buildId);
      }
    }
    if (buildDirectory) {
      let stagingEntries;
      try { stagingEntries = await readdir(join(buildDirectory, "staging")); }
      catch (error) { if (error.code !== "ENOENT") throw error; stagingEntries = []; }
      report.stagingBuildIds = stagingEntries.map((entry) => entry.slice(0, 36)).sort();
      for (const buildId of report.stagingBuildIds) observedBuildAttemptIds.add(buildId);
    }
    report.publishedBuildIds = [...publishedBuildIds];
    report.observedBuildAttemptIds = [...observedBuildAttemptIds];
    report.previewTabs = findPreviewTabs().map(({ viewType, viewColumn, isActive }) => ({ viewType, viewColumn, isActive }));
    report.diagnostics = projectDirectory ? vscode.languages.getDiagnostics()
      .filter(([documentUri]) => documentUri.scheme === "file" && isInside(projectDirectory, documentUri.fsPath))
      .flatMap(([documentUri, diagnostics]) => diagnostics.filter((diagnostic) => diagnostic.source?.startsWith("Dimina"))
        .map((diagnostic) => ({
          file: relative(projectDirectory, documentUri.fsPath), source: diagnostic.source, severity: diagnostic.severity,
          message: diagnostic.message.slice(0, 2_000), line: diagnostic.range.start.line + 1, column: diagnostic.range.start.character + 1,
        }))) : [];
    if (builtinExtension) report.builtin = { extensionPath: builtinExtension.extensionPath, isActive: builtinExtension.isActive };
  }

  async function publishReport() {
    report.sequence += 1;
    const pendingPath = `${resultPath}.pending`;
    await writeFile(pendingPath, `${JSON.stringify(report)}\n`, { mode: 0o600 });
    await rename(pendingPath, resultPath);
  }

  async function performRequestedAction() {
    let request;
    try { request = JSON.parse(await readFile(actionPath, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    if (request.requestId === lastRequestId) return;
    assert.equal(typeof request.requestId, "string");
    lastRequestId = request.requestId;
    if (request.kind === "save-source") {
      assert.equal(typeof request.contents, "string");
      const diskContents = await readFile(sourcePath, "utf8");
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(sourcePath));
      const reloadDeadline = Date.now() + 5_000;
      while (document.getText() !== diskContents && !document.isDirty && Date.now() < reloadDeadline) await delay(50);
      assert.equal(document.isDirty, false, "The probe must not overwrite unsaved editor changes.");
      assert.equal(document.getText(), diskContents, "Wait for ordinary editor reload after an external disk edit before saving.");
      const edit = new vscode.WorkspaceEdit();
      edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), request.contents);
      assert.equal(await vscode.workspace.applyEdit(edit), true, "The ordinary editor edit must succeed.");
      assert.equal(await document.save(), true, "The ordinary editor save must succeed.");
    } else if (request.kind === "close-preview") {
      await vscode.commands.executeCommand("dimina.closePreview");
      await waitForPreviewTabs(0);
    } else if (request.kind === "open-chat") {
      await vscode.commands.executeCommand("workbench.action.chat.open");
    } else if (request.kind === "close-chat") {
      await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
    } else if (request.kind === "reveal-preview") {
      await vscode.commands.executeCommand("dimina.preview");
    } else if (request.kind === "hide-debugger") {
      await vscode.commands.executeCommand("workbench.action.closePanel");
    } else if (request.kind === "show-debugger") {
      await vscode.commands.executeCommand("dimina.showDebugger");
    } else if (request.kind === "project-details") {
      await vscode.commands.executeCommand("dimina.projectDetails");
    } else if (request.kind === "close-guide") {
      const guideTabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs.filter((tab) =>
        tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("dimina.projectDetails")));
      assert.equal(guideTabs.length, 1);
      await vscode.window.tabGroups.close(guideTabs);
    } else throw new Error(`Unknown smoke action: ${request.kind}`);
    report.lastAction = { requestId: request.requestId, kind: request.kind, completed: true };
  }

  try {
    assert.ok([resultPath, actionPath, finishPath, sourcePath].every((filePath) => filePath && isAbsolute(filePath)));
    projectDirectory = await realpath(process.env.DIMINA_PREVIEW_SMOKE_PROJECT);
    assert.ok(isInside(projectDirectory, sourcePath), "The editable counter page must remain inside the disposable project.");
    const profileDirectory = await realpath(process.env.DIMINA_PREVIEW_SMOKE_PROFILE);
    const builtinDirectory = await realpath(process.env.DIMINA_PREVIEW_SMOKE_BUILTIN);
    report.version = vscode.version;
    assert.equal(vscode.version, process.env.DIMINA_PREVIEW_SMOKE_VERSION);
    assert.equal(vscode.env.uiKind, vscode.UIKind.Desktop);
    assert.equal(vscode.env.remoteName, undefined);
    assert.equal(vscode.workspace.workspaceFolders?.length, 1);
    assert.equal(await realpath(vscode.workspace.workspaceFolders[0].uri.fsPath), projectDirectory);
    // Trust is disabled only in this disposable fixture; refusal behavior is not tested.
    assert.equal(vscode.workspace.isTrusted, true);
    assert.equal(vscode.workspace.getConfiguration("dimina").get("nodeExecutable", ""), "");
    assert.equal(vscode.workspace.getConfiguration("dimina").get("toolchainDirectory", ""), "");
    builtinExtension = vscode.extensions.getExtension(builtinIdentifier);
    assert.ok(builtinExtension, "The packaged built-in extension was not discovered.");
    assert.equal(builtinExtension.extensionUri.scheme, "file");
    assert.equal(await realpath(builtinExtension.extensionPath), builtinDirectory,
      "The built-in must come from the verified product, not a source or User copy.");
    assert.equal(builtinExtension.packageJSON.publisher, "dimina-local");
    assert.equal(builtinExtension.packageJSON.name, "dimina-tools");
    await withTimeout(builtinExtension.activate(), "built-in activation");
    assert.equal(builtinExtension.isActive, true);
    const expectedCommands = ["dimina.build", "dimina.buildAndDevicePreview", "dimina.cancelBuild", "dimina.closePreview", "dimina.createProject", "dimina.devicePreview", "dimina.exportMobilePackage", "dimina.openProject", "dimina.preview", "dimina.projectDetails", "dimina.reloadPreview", "dimina.showSimulator", "dimina.showDebugger", "dimina.showOutput", "dimina.stopDevicePreview"].sort();
    report.commands = (await vscode.commands.getCommands(true)).filter((command) => command.startsWith("dimina.") && !command.startsWith("dimina.debuggerConsole.") && !command.startsWith("dimina.previewSimulator.") && !command.startsWith("dimina.simulatorDock.")).sort();
    assert.deepEqual(report.commands, expectedCommands, "All real Dimina commands must be registered.");
    report.secondarySideBarDefault = vscode.workspace.getConfiguration("workbench.secondarySideBar").get("defaultVisibility");
    assert.equal(report.secondarySideBarDefault, "hidden", "Hide Chat by default without writing this fixture's user settings.");
    assert.ok(["file", "vscode-userdata"].includes(context.globalStorageUri.scheme));
    assert.equal(context.globalStorageUri.authority, "");
    assert.ok(isInside(profileDirectory, context.globalStorageUri.fsPath));
    await mkdir(context.globalStorageUri.fsPath, { recursive: true });
    const storageParent = await realpath(dirname(context.globalStorageUri.fsPath));
    assert.ok(isInside(profileDirectory, storageParent));
    buildDirectory = join(storageParent, builtinIdentifier, "builds");
    activeDirectory = join(buildDirectory, "active");
    await collectObservations();
    assert.deepEqual(report.activeManifests, [], "The isolated profile must start without active artifacts.");
    const sourceDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(sourcePath));
    await vscode.window.showTextDocument(sourceDocument, { viewColumn: vscode.ViewColumn.One, preview: false });
    report.phase = "opening-preview";
    await publishReport();
    await withTimeout(Promise.all([vscode.commands.executeCommand("dimina.preview"), vscode.commands.executeCommand("dimina.preview")]), "concurrent real preview commands");
    await waitForPreviewTabs(0);
    report.previewLocation = "independentSimulatorDock";
    report.phase = "observing";
    while (Date.now() < deadline) {
      await performRequestedAction();
      await collectObservations();
      await publishReport();
      const finished = await access(finishPath).then(() => true, (error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (finished) {
        report.phase = "quitting";
        await publishReport();
        await vscode.commands.executeCommand("workbench.action.quit");
        return;
      }
      await delay(200);
    }
    throw new Error("The parent did not finish within the probe deadline.");
  } catch (error) {
    report.failure = { name: error.name ?? "Error", message: String(error.message ?? error).slice(0, 6_000) };
    try { await collectObservations(); } catch { /* Preserve the original failure. */ }
    try { await publishReport(); } catch { /* The parent checks for a missing report. */ }
    try { await vscode.commands.executeCommand("workbench.action.quit"); }
    catch (quitError) { console.error(`[dimina-preview-smoke] Probe quit failed: ${quitError.message}`); }
  }
}

function launchProduct(executable, commandArguments, environment, temporaryDirectory) {
  const child = spawn(executable, commandArguments, {
    cwd: temporaryDirectory, env: environment, stdio: ["ignore", "pipe", "pipe"], shell: false, detached: true,
  });
  const state = { closed: false, stdoutTail: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
  let killTimer;
  child.stdout.on("data", (chunk) => { state.stdoutTail = Buffer.concat([state.stdoutTail, chunk]).subarray(-outputLimitBytes); });
  child.stderr.on("data", (chunk) => { state.stderrTail = Buffer.concat([state.stderrTail, chunk]).subarray(-outputLimitBytes); });
  child.once("error", (error) => { state.spawnError = error.message; });

  function signalOwnedGroup(signal) {
    if (state.closed || !child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) {
      if (error.code !== "ESRCH") state.spawnError ??= `Cannot signal the owned product group: ${error.message}`;
      child.kill(signal);
    }
  }

  function stop(reason) {
    if (state.closed || state.terminationReason) return;
    state.terminationReason = reason;
    signalOwnedGroup("SIGTERM");
    killTimer = setTimeout(() => signalOwnedGroup("SIGKILL"), 5_000);
  }

  const timeoutTimer = setTimeout(() => stop("The isolated product exceeded its GUI smoke deadline."), productTimeoutMs);
  const interruptHandler = () => stop("The smoke parent received SIGINT.");
  const terminateHandler = () => stop("The smoke parent received SIGTERM.");
  process.once("SIGINT", interruptHandler);
  process.once("SIGTERM", terminateHandler);
  const closed = new Promise((resolveClosed) => child.once("close", (exitCode, signal) => {
    state.closed = true;
    state.exitCode = exitCode;
    state.signal = signal;
    clearTimeout(timeoutTimer);
    clearTimeout(killTimer);
    process.removeListener("SIGINT", interruptHandler);
    process.removeListener("SIGTERM", terminateHandler);
    resolveClosed(state);
  }));
  return { state, closed, stop };
}

function isDiscardedContext(error) {
  return /Cannot find context|Execution context was destroyed|Inspected target navigated|Session closed|No session with given id|Session with given id not found|No target with given id|Target closed|target was closed/i.test(error.message);
}

class CdpConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextRequestId = 0;
    this.pendingRequests = new Map();
    this.sessions = new Map();
    this.targets = [];
    this.contexts = new Map();
    this.runtimeErrors = [];
    socket.addEventListener("message", (event) => this.receiveMessage(JSON.parse(String(event.data))));
    socket.addEventListener("error", () => this.failConnection(new Error("The isolated CDP WebSocket failed.")));
    socket.addEventListener("close", () => this.failConnection(new Error("The isolated CDP WebSocket closed.")));
  }

  static async connect(debugPort) {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(1_000) });
    assert.equal(response.status, 200);
    const information = await response.json();
    const socketUrl = new URL(information.webSocketDebuggerUrl);
    assert.equal(socketUrl.protocol, "ws:");
    assert.ok(["127.0.0.1", "localhost"].includes(socketUrl.hostname), "CDP must remain on loopback.");
    assert.equal(socketUrl.port, String(debugPort), "Never attach to another debug port.");
    socketUrl.hostname = "127.0.0.1";
    const socket = new WebSocket(socketUrl);
    const connection = new CdpConnection(socket);
    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => { socket.close(); rejectOpen(new Error("Timed out opening the isolated CDP socket.")); }, 3_000);
      socket.addEventListener("open", () => { clearTimeout(timer); resolveOpen(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); rejectOpen(new Error("Cannot open the isolated CDP socket.")); }, { once: true });
    });
    return connection;
  }

  failConnection(error) {
    this.connectionError = error;
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingRequests.clear();
  }

  receiveMessage(message) {
    if (message.id !== undefined) {
      const pending = this.pendingRequests.get(message.id);
      if (!pending) return;
      this.pendingRequests.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`CDP ${pending.method}: ${message.error.message}`));
      else pending.resolve(message.result);
      return;
    }
    const sessionId = message.sessionId;
    if (message.method === "Runtime.exceptionThrown") {
      const exception = message.params.exceptionDetails;
      this.runtimeErrors.push({ text: String(exception.exception?.description ?? exception.text).slice(0, 1_000) });
      if (this.runtimeErrors.length > 12) this.runtimeErrors.shift();
    }
    if (message.method === "Runtime.executionContextCreated") {
      const context = message.params.context;
      this.contexts.set(`${sessionId}:${context.id}`, { ...context, sessionId });
    } else if (message.method === "Runtime.executionContextDestroyed") {
      this.contexts.delete(`${sessionId}:${message.params.executionContextId}`);
    } else if (message.method === "Runtime.executionContextsCleared") {
      for (const [contextKey, context] of this.contexts) if (context.sessionId === sessionId) this.contexts.delete(contextKey);
    } else if (message.method === "Target.detachedFromTarget") {
      const detachedSessionId = message.params.sessionId;
      for (const [targetId, attachedSessionId] of this.sessions) if (attachedSessionId === detachedSessionId) this.sessions.delete(targetId);
      for (const [contextKey, context] of this.contexts) if (context.sessionId === detachedSessionId) this.contexts.delete(contextKey);
    }
  }

  call(method, parameters = {}, sessionId, timeoutMs = 5_000) {
    if (this.connectionError) return Promise.reject(this.connectionError);
    const requestId = ++this.nextRequestId;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        rejectRequest(new Error(`CDP ${method} timed out.`));
      }, timeoutMs);
      this.pendingRequests.set(requestId, { method, timer, resolve: resolveRequest, reject: rejectRequest });
      try {
        this.socket.send(JSON.stringify({ id: requestId, method, params: parameters, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        rejectRequest(error);
      }
    });
  }

  async discoverContexts() {
    const result = await this.call("Target.getTargets");
    this.targets = result.targetInfos;
    const candidateTargets = this.targets.filter((target) => ["page", "iframe", "webview"].includes(target.type));
    await Promise.all(candidateTargets.map(async (target) => {
      if (this.sessions.has(target.targetId)) return;
      try {
        // Flattened sessions include OOPIFs; Runtime.enable also enumerates
        // already-existing same-process frame contexts in each attached target.
        const attached = await this.call("Target.attachToTarget", { targetId: target.targetId, flatten: true });
        this.sessions.set(target.targetId, attached.sessionId);
        await this.call("Runtime.enable", {}, attached.sessionId);
      } catch (error) {
        this.sessions.delete(target.targetId);
        if (!isDiscardedContext(error)) throw error;
      }
    }));
  }

  async evaluate(context, operation, argumentsList = [], timeoutMs = 5_000) {
    const result = await this.call("Runtime.evaluate", {
      expression: `(${operation.toString()})(...${JSON.stringify(argumentsList)})`,
      contextId: context.id, returnByValue: true, awaitPromise: true, userGesture: true, timeout: timeoutMs - 500,
    }, context.sessionId, timeoutMs);
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      throw new Error(`CDP page evaluation failed: ${String(description).slice(0, 1_500)}`);
    }
    return result.result?.value;
  }

  async findContext(kind, expectedUrl) {
    await this.discoverContexts();
    const candidates = [...this.contexts.values()].filter((context) => context.auxData?.isDefault !== false);
    const matches = await Promise.all(candidates.map(async (context) => {
      try {
        const identity = await this.evaluate(context, function identifyPreviewContext() {
          if (typeof document === "undefined") return undefined;
          return {
            url: window.location.href,
            chrome: Boolean(document.querySelector("#automatic") && document.querySelector("#frames") && document.querySelector("#device")),
            runtime: Boolean(document.querySelector("#miniapp") && document.querySelector("#preview-status")),
            debugger: Boolean(document.querySelector("#console-tab") && document.querySelector("#build-tab") && document.querySelector("#console-rows")),
            guide: Boolean(document.querySelector('button[data-operation="configuration"]') && document.querySelector('button[data-operation="device"]')),
          };
        });
        if (!identity) return undefined;
        if (kind === "chrome") return identity.chrome ? context : undefined;
        if (kind === "debugger") return identity.debugger ? context : undefined;
        if (kind === "guide") return identity.guide ? context : undefined;
        // The pinned container writes its route query via history.replaceState.
        const runtimeUrl = new URL(identity.url);
        const authorizedUrl = new URL(expectedUrl);
        if (identity.runtime && runtimeUrl.origin === authorizedUrl.origin && runtimeUrl.pathname === authorizedUrl.pathname) return context;
      } catch (error) {
        if (!isDiscardedContext(error)) throw error;
      }
      return undefined;
    }));
    return matches.find(Boolean);
  }

  describe() {
    return {
      targets: this.targets.slice(0, 24).map(({ targetId, type, url }) => ({ targetId, type, url: String(url).slice(0, 350) })),
      contexts: [...this.contexts.values()].slice(0, 40).map((context) => ({
        id: context.id, origin: context.origin, name: context.name?.slice(0, 150), sessionId: context.sessionId,
        frameId: context.auxData?.frameId, isDefault: context.auxData?.isDefault,
      })),
      connectionError: this.connectionError?.message,
      runtimeErrors: this.runtimeErrors,
    };
  }

  close() {
    this.socket.close();
    this.failConnection(new Error("The smoke test closed its CDP connection."));
  }
}

function inspectChrome() {
  const frameElements = [...document.querySelectorAll("#frames iframe")];
  const viewport = document.querySelector("#viewport");
  return {
    state: document.body.dataset.previewState, buildId: document.body.dataset.buildId, sessionId: document.body.dataset.sessionId,
    automatic: document.querySelector("#automatic")?.checked, origin: window.location.origin,
    device: document.querySelector("#device")?.value, zoom: document.querySelector("#zoom")?.value,
    viewportWidth: viewport?.clientWidth, viewportStyleWidth: viewport?.style.width,
    deviceOptions: [...document.querySelectorAll("#device option")].map((option) => option.value),
    status: document.querySelector("#status-text")?.textContent?.slice(0, 1_000),
    frames: frameElements.map((frame) => {
      const style = getComputedStyle(frame);
      return {
        url: frame.src, visible: frame.classList.contains("visible"), display: style.display, visibility: style.visibility,
        opacity: style.opacity, ariaHidden: frame.getAttribute("aria-hidden"), width: frame.clientWidth, height: frame.clientHeight,
        sandbox: [...frame.sandbox], parentCannotRead: frame.contentDocument === null, accessibleDocumentUrl: frame.contentDocument?.URL,
      };
    }),
  };
}

function inspectSimulatorLayout() {
  const stage = document.querySelector("#stage");
  const stageBounds = stage.getBoundingClientRect();
  const viewportBounds = document.querySelector("#viewport").getBoundingClientRect();
  const statusBounds = document.querySelector("#status").getBoundingClientRect();
  return {
    toolbarHeight: stageBounds.top,
    statusBelowStage: statusBounds.top >= stageBounds.bottom,
    documentFitsWidth: document.documentElement.scrollWidth <= window.innerWidth,
    previewFitsStage: viewportBounds.left >= stageBounds.left && viewportBounds.right <= stageBounds.right + 1 &&
      viewportBounds.top >= stageBounds.top && viewportBounds.bottom <= stageBounds.bottom + 1,
    stageFitsContent: stage.scrollWidth <= stage.clientWidth + 1 && stage.scrollHeight <= stage.clientHeight + 1,
  };
}

function inspectWorkbenchLayout() {
  const auxiliaryBar = document.getElementById("workbench.parts.auxiliarybar");
  const simulator = document.getElementById("workbench.parts.diminaSimulator");
  const panel = document.getElementById("workbench.parts.panel");
  const editor = document.getElementById("workbench.parts.editor");
  const toolbar = document.getElementById("workbench.parts.diminaToolbar");
  const auxiliaryBounds = simulator?.getBoundingClientRect();
  const panelBounds = panel?.getBoundingClientRect();
  const editorBounds = editor?.getBoundingClientRect();
  const chatBounds = auxiliaryBar?.getBoundingClientRect();
  const chat = document.getElementById("workbench.panel.chat");
  const toolbarBounds = toolbar?.getBoundingClientRect();
  return {
    toolbarBounds: toolbarBounds?.toJSON(),
    toolbarAboveWorkspace: Boolean(toolbarBounds?.height && editorBounds && auxiliaryBounds && toolbarBounds.bottom <= Math.min(editorBounds.top, auxiliaryBounds.top) + 1),
    toolbarButtons: [...(toolbar?.querySelectorAll("button[data-action]") ?? [])].map((button) => ({
      action: button.dataset.action, label: button.textContent, disabled: button.disabled, pressed: button.getAttribute("aria-pressed"),
    })),
    chatHidden: !auxiliaryBar || auxiliaryBar.getBoundingClientRect().width < 1,
    integrityWarning: document.body.innerText.includes("installation appears to be corrupt"),
    chatVisible: Boolean(chat && chat.getBoundingClientRect().width > 1 && chat.getBoundingClientRect().height > 1),
    chatIndependent: Boolean(auxiliaryBounds && chatBounds?.width && auxiliaryBounds.right <= chatBounds.left + 1),
    simulatorBounds: auxiliaryBounds?.toJSON(),
    chatBounds: chatBounds?.toJSON(),
    simulatorAtRight: Boolean(auxiliaryBounds?.width && editorBounds && auxiliaryBounds.left >= editorBounds.right - 1),
    simulatorFullHeight: Boolean(auxiliaryBounds && editorBounds && panelBounds && auxiliaryBounds.top <= editorBounds.top + 1 && auxiliaryBounds.bottom >= panelBounds.bottom - 1),
    panelStopsBeforeSimulator: Boolean(auxiliaryBounds && panelBounds && panelBounds.right <= auxiliaryBounds.left + 1),
    panelVisible: Boolean(panelBounds?.width && panelBounds.height && getComputedStyle(panel).display !== "none"),
    panelAtBottom: Boolean(panelBounds && editorBounds && panelBounds.top >= editorBounds.bottom - 1 && panelBounds.bottom <= window.innerHeight),
  };
}

async function dragSimulatorSash(connection, context) {
  const initial = await connection.evaluate(context, function locateNativeSimulatorSash() {
    const simulator = document.getElementById("workbench.parts.diminaSimulator").getBoundingClientRect();
    const candidates = [...document.querySelectorAll(".monaco-sash.vertical")].map((element) => {
      const bounds = element.getBoundingClientRect();
      return { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height,
        distance: Math.abs(bounds.left + bounds.width / 2 - simulator.left) };
    }).filter((entry) => entry.height >= simulator.height - 2 && entry.width > 0 && entry.distance < 6)
      .sort((first, second) => first.distance - second.distance);
    return { simulator: simulator.toJSON(), sash: candidates[0] };
  });
  assert.ok(initial.sash, "The simulator must use a real native Grid sash.");
  const position = { x: initial.sash.left + initial.sash.width / 2, y: initial.simulator.top + initial.simulator.height / 2 };
  await connection.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...position }, context.sessionId);
  await connection.call("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...position }, context.sessionId);
  try {
    await connection.call("Input.dispatchMouseEvent", { type: "mouseMoved", buttons: 1, x: position.x + 40, y: position.y }, context.sessionId);
  } finally {
    await connection.call("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x: position.x + 40, y: position.y }, context.sessionId);
  }
  const resized = await connection.evaluate(context, function measureResizedSimulator() {
    return document.getElementById("workbench.parts.diminaSimulator").getBoundingClientRect().toJSON();
  });
  assert.ok(Math.abs(resized.width - initial.simulator.width) > 15, "Dragging the Grid separator must change the simulator width.");
  return { before: initial.simulator.width, after: resized.width };
}

function inspectWxml(operation = "inspect", value) {
  const tree = document.querySelector("#inspector-tree");
  if (operation === "wxml") document.querySelector("#wxml-tab").click();
  else if (operation === "select") {
    const button = [...tree.querySelectorAll("button[data-node-id]")].find((node) => node.textContent.includes(value));
    if (!button) throw new Error(`No actual DOM tree node contains ${value}. Tree: ${tree.textContent.slice(0, 2_000)}`);
    button.click();
  } else if (["styles", "computed", "dataset"].includes(operation)) document.querySelector(`#${operation}-tab`).click();
  else if (operation === "pick") document.querySelector("#inspect-pick").click();
  else if (operation !== "inspect") throw new Error(`Unknown Wxml action ${operation}`);
  return {
    active: document.querySelector("#wxml-tab").getAttribute("aria-selected") === "true",
    nodes: tree.querySelectorAll("button[data-node-id]").length,
    tree: tree.textContent,
    selection: document.querySelector("#inspector-selection").textContent,
    properties: document.querySelector("#inspector-properties").textContent,
    picking: document.querySelector("#inspect-pick").getAttribute("aria-pressed") === "true",
  };
}

function inspectDebugger(operation = "inspect", value) {
  if (operation === "console" || operation === "build") document.querySelector(`#${operation}-tab`).click();
  else if (operation === "clear") document.querySelector("#clear").click();
  else if (["level-filter", "source-filter", "text-filter"].includes(operation)) {
    const control = document.getElementById(operation);
    control.value = value;
    control.dispatchEvent(new Event(operation === "text-filter" ? "input" : "change", { bubbles: true }));
  } else if (operation === "preserve") {
    const checkbox = document.querySelector("#preserve");
    if (checkbox.checked !== value) checkbox.click();
  } else if (operation !== "inspect") throw new Error(`Unknown debugger action: ${operation}`);
  const activeChannel = document.querySelector("#build-tab").getAttribute("aria-selected") === "true" ? "build" : "console";
  return {
    activeChannel,
    preserve: document.querySelector("#preserve").checked,
    consoleCount: Number(document.querySelector("#console-count").textContent),
    buildCount: Number(document.querySelector("#build-count").textContent),
    rows: [...document.querySelectorAll(`#${activeChannel}-rows .log-row`)].map((row) => ({
      level: row.querySelector(".severity").textContent, source: row.querySelector(".origin").textContent,
      text: row.querySelector("pre").textContent,
      injectedElements: row.querySelector("pre").childElementCount,
    })),
  };
}

function inspectRuntime(operation = "inspect") {
  const documents = [];
  function visitWindow(currentWindow, isPageFrame, depth) {
    if (depth > 5) return;
    let currentDocument;
    try { currentDocument = currentWindow.document; } catch { return; }
    documents.push({ currentWindow, currentDocument, isPageFrame });
    for (const frame of currentDocument.querySelectorAll("iframe")) {
      if (frame.contentWindow) visitWindow(frame.contentWindow, isPageFrame || frame.classList.contains("dimina-native-webview__window"), depth + 1);
    }
  }
  visitWindow(window, false, 0);
  const pageDocuments = documents.filter((entry) => entry.isPageFrame);
  if (operation === "increment") {
    const buttons = pageDocuments.flatMap(({ currentDocument }) => [...currentDocument.querySelectorAll("button, [role='button'], wx-button, .primary")])
      .filter((element) => element.textContent.trim() === "Add one");
    if (!buttons.length) throw new Error("The real rendered page has no Add one button.");
    buttons[0].click();
  } else if (operation === "post-unprivileged-build") {
    window.parent.postMessage({ kind: "build" }, "*");
  } else if (operation === "console-probe") {
    const renderWindow = pageDocuments[0]?.currentWindow;
    if (!renderWindow) throw new Error("A real application pageFrame is required for console verification.");
    renderWindow.console.warn("DBG render warning", { count: 3 });
    renderWindow.console.error("DBG render <img src=x onerror=alert(1)>");
  } else if (operation === "pick-title") {
    const pageWindow = pageDocuments[0]?.currentWindow;
    const title = pageWindow?.document.querySelector(".title");
    if (!title) throw new Error("The running application must expose its real title element.");
    title.dispatchEvent(new pageWindow.MouseEvent("mousemove", { bubbles: true, composed: true }));
    title.dispatchEvent(new pageWindow.MouseEvent("click", { bubbles: true, composed: true, cancelable: true }));
  } else if (operation !== "inspect") throw new Error("Unknown runtime inspection operation.");
  let parentAccessDenied = false;
  try { void window.parent.document.body; } catch { parentAccessDenied = true; }
  return {
    url: window.location.href, origin: window.location.origin, ready: document.documentElement.dataset.previewReady,
    buildId: document.documentElement.dataset.buildId, innerWidth: window.innerWidth, innerHeight: window.innerHeight,
    parentAccessDenied,
    pickingOverlays: pageDocuments.reduce((total, { currentDocument }) => total + currentDocument.querySelectorAll("[data-dimina-preview-inspector-overlay]").length, 0),
    documents: documents.map(({ currentWindow, currentDocument, isPageFrame }) => ({
      url: currentWindow.location.href, origin: currentWindow.location.origin, isPageFrame,
      text: (currentDocument.body?.innerText ?? currentDocument.body?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 12_000),
      count: currentDocument.querySelector(".count")?.textContent?.trim(),
      privileges: {
        require: typeof currentWindow.require, acquireVsCodeApi: typeof currentWindow.acquireVsCodeApi,
        process: typeof currentWindow.process, module: typeof currentWindow.module, studio: typeof currentWindow.studio,
        electron: typeof currentWindow.electron, ipcRenderer: typeof currentWindow.ipcRenderer,
      },
    })),
  };
}

async function inspectRuntimeCsp() {
  const windows = [window];
  for (const frame of document.querySelectorAll("iframe.dimina-native-webview__window")) {
    if (frame.contentWindow && frame.contentDocument) windows.push(frame.contentWindow);
  }
  const results = [];
  for (const currentWindow of windows) {
    const violations = [];
    const recordViolation = (event) => violations.push({ directive: event.effectiveDirective, blockedURI: event.blockedURI, disposition: event.disposition });
    currentWindow.document.addEventListener("securitypolicyviolation", recordViolation);
    let rejected = false;
    try {
      await currentWindow.fetch("https://example.invalid/dimina-preview-smoke", {
        credentials: "omit", mode: "no-cors", signal: currentWindow.AbortSignal.timeout(1_000),
      });
    } catch { rejected = true; }
    await new Promise((resolveWaiting) => setTimeout(resolveWaiting, 80));
    currentWindow.document.removeEventListener("securitypolicyviolation", recordViolation);
    results.push({ rejected, violations });
  }
  return results;
}

function operateChrome(operation, value) {
  if (operation === "automatic") {
    const automatic = document.querySelector("#automatic");
    if (!automatic || automatic.type !== "checkbox") throw new Error("The real automatic checkbox is unavailable.");
    if (automatic.checked !== value) automatic.click();
  } else if (operation === "device" || operation === "zoom") {
    const select = document.querySelector(`#${operation}`);
    if (!select || ![...select.options].some((option) => option.value === value)) throw new Error(`Unavailable ${operation} option.`);
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (operation === "build" || operation === "reload") {
    const button = document.querySelector(`#${operation}`);
    if (!button || button.disabled) throw new Error(`The real ${operation} button is unavailable.`);
    button.click();
  } else throw new Error("Unknown chrome operation.");
  return true;
}

function assertFramePresentation(chrome, previousPreview) {
  const visibleFrames = chrome.frames.filter((frame) => frame.visible);
  assert.ok(chrome.frames.length <= 2, "Double buffering must not leak additional runtime frames.");
  assert.ok(visibleFrames.length <= 1, "A pending runtime must never appear beside/over the old visible frame.");
  for (const frame of chrome.frames) {
    assert.match(frame.url, runtimeUrlPattern, "The actual iframe must use a ticketed loopback runtime URL.");
    assert.deepEqual([...frame.sandbox].sort(), ["allow-same-origin", "allow-scripts"],
      "Runtime sandbox permissions must not include top-navigation or privileged capabilities.");
    if (!frame.visible) {
      assert.ok(frame.display === "none" || frame.visibility === "hidden" || Number(frame.opacity) === 0,
        "A runtime that has not announced readiness must be hidden.");
      assert.equal(frame.ariaHidden, "true");
      // A newly appended iframe can briefly expose its inherited about:blank
      // document before committing the cross-origin HTTP navigation.
      if (!frame.parentCannotRead) assert.equal(frame.accessibleDocumentUrl, "about:blank");
    } else {
      assert.equal(frame.ariaHidden, "false");
      assert.equal(frame.parentCannotRead, true, "The chrome must not have same-origin access to the live runtime document.");
      assert.notEqual(frame.display, "none");
      assert.equal(frame.visibility, "visible");
      assert.ok(Number(frame.opacity) > 0 && frame.width > 0 && frame.height > 0, "The ready frame must actually be visible and have a viewport.");
    }
  }
  if (previousPreview && chrome.sessionId === previousPreview.chrome.sessionId) {
    assert.equal(chrome.buildId, previousPreview.chrome.buildId);
    assert.equal(visibleFrames.length, 1, "Keep the last successful frame visible until the replacement is ready.");
    assert.equal(visibleFrames[0].url, previousPreview.url, "Do not replace the old frame before accepting a new ready session.");
  }
}

function assertRenderedPreview(preview, expectedText, expectedCount, expectedState = "ready") {
  assert.equal(preview.chrome.state, expectedState);
  assert.match(preview.chrome.buildId, identifierPattern);
  assert.match(preview.chrome.sessionId, identifierPattern);
  assert.equal(preview.runtime.ready, "true", "The actual runtime must have rendered its authorized page.");
  assert.equal(preview.runtime.buildId, preview.chrome.buildId);
  assert.notEqual(preview.runtime.origin, preview.chrome.origin);
  assert.equal(preview.runtime.parentAccessDenied, true, "Runtime scripts must not access the editor/chrome document.");
  const pageDocuments = preview.runtime.documents.filter((entry) => entry.isPageFrame);
  assert.ok(pageDocuments.length > 0, "createContainer must render a real nested pageFrame, not only the host status.");
  assert.ok(pageDocuments.some((entry) => entry.text.includes(expectedText)), "The real nested page must show the expected application text.");
  assert.ok(pageDocuments.some((entry) => entry.count === String(expectedCount)), "The rendered counter must have its expected state.");
  for (const document of preview.runtime.documents) {
    assert.equal(document.origin, preview.runtime.origin, "Application page frames must remain inside the authorized runtime origin.");
    for (const [capability, actualType] of Object.entries(document.privileges)) {
      assert.equal(actualType, "undefined", `The runtime/pageFrame must not expose ${capability}.`);
    }
  }
  assert.equal(preview.report.activeManifests.length, 1, "Only this fixture's latest successful artifact may be active.");
  const artifact = preview.report.activeManifests[0].artifact;
  assert.equal(artifact.buildId, preview.chrome.buildId, "The frame must render the actual active artifact.");
  assert.match(artifact.artifactDigest, /^[a-f0-9]{64}$/);
  assert.match(artifact.sourceDigest, /^[a-f0-9]{64}$/);
}

async function readFailureLogs(profileDirectory) {
  const excerpts = [];
  async function visitDirectory(directoryPath, depth) {
    if (depth > 6 || excerpts.length >= 4) return;
    let entries;
    try { entries = await readdir(directoryPath, { withFileTypes: true }); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    for (const entry of entries.sort((firstEntry, secondEntry) => firstEntry.name.localeCompare(secondEntry.name, "en"))) {
      if (excerpts.length >= 4) break;
      const entryPath = join(directoryPath, entry.name);
      if (entry.isDirectory()) await visitDirectory(entryPath, depth + 1);
      else if (entry.isFile() && /^(?:main|renderer|exthost|.*dimina.*)\.log$/i.test(entry.name)) {
        excerpts.push({ file: relative(profileDirectory, entryPath), tail: (await readFile(entryPath)).subarray(-2_500).toString("utf8") });
      }
    }
  }
  await visitDirectory(join(profileDirectory, "logs"), 0);
  return excerpts;
}

function redactSummary(summary, temporaryDirectory) {
  let serialized = JSON.stringify(summary, null, 2).replace(/[a-f0-9]{64}/gi, "<ticket-or-digest>");
  for (const [privatePath, replacement] of [[temporaryDirectory, "<temporary>"], [repositoryDirectory, "<repository>"], [homedir(), "<home>"]]) {
    if (privatePath) serialized = serialized.replaceAll(privatePath, replacement);
  }
  return serialized;
}

async function main() {
  let temporaryDirectory;
  let launched;
  let cdp;
  let latestReport;
  let latestChrome;
  let latestRuntime;
  let latestPendingRuntime;
  let chromeContext;
  let phase = "preflight";
  let reportedPhase = "";
  let summary = { success: false };
  let resultPath;
  let actionPath;
  let finishPath;
  let globalDeadline;
  const runtimeUrls = new Set();

  async function readProbeReport() {
    let report;
    try { report = JSON.parse(await readFile(resultPath, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
    assert.equal(report.schemaVersion, 1);
    latestReport = report;
    if (report.failure) throw new Error(`The real built-in/editor probe failed in ${report.phase}: ${report.failure.message}`);
    return report;
  }

  function assertProductRunning() {
    assert.ok(!launched.state.spawnError, launched.state.spawnError);
    assert.ok(!launched.state.terminationReason, launched.state.terminationReason);
    assert.equal(launched.state.closed, false, `The isolated product exited before ${phase} completed.`);
  }

  async function waitUntil(description, inspect, timeoutMs = 30_000) {
    if (phase !== reportedPhase) { reportedPhase = phase; console.log(`[preview-smoke] ${phase}`); }
    const deadline = Math.min(Date.now() + timeoutMs, globalDeadline);
    while (Date.now() < deadline) {
      await readProbeReport();
      assertProductRunning();
      const value = await inspect();
      if (value) return value;
      await delay(180);
    }
    throw new Error(`Timed out waiting for ${description} (phase: ${phase}).`);
  }

  async function getChrome() {
    if (!chromeContext) chromeContext = await cdp.findContext("chrome");
    if (!chromeContext) return undefined;
    try {
      latestChrome = await cdp.evaluate(chromeContext, inspectChrome);
      return latestChrome;
    } catch (error) {
      if (!isDiscardedContext(error)) throw error;
      chromeContext = undefined;
      return undefined;
    }
  }

  async function getRuntime(url) {
    const context = await cdp.findContext("runtime", url);
    if (!context) return undefined;
    try {
      latestRuntime = await cdp.evaluate(context, inspectRuntime);
      return { context, runtime: latestRuntime };
    } catch (error) {
      if (!isDiscardedContext(error)) throw error;
      return undefined;
    }
  }

  async function waitForPreview(expectedText, previousPreview, timeoutMs = 40_000, sameArtifact = false) {
    let candidateIdentity;
    let candidateReadyAt;
    let nextPendingInspectionAt = Date.now() + 4_000;
    return waitUntil(`a real ready page containing ${expectedText}`, async () => {
      const chrome = await getChrome();
      if (!chrome) return undefined;
      assertFramePresentation(chrome, previousPreview);
      const pendingFrame = chrome.frames.find((frame) => !frame.visible);
      if (pendingFrame && Date.now() >= nextPendingInspectionAt) {
        nextPendingInspectionAt = Date.now() + 2_000;
        try {
          const pendingContext = await cdp.findContext("runtime", pendingFrame.url);
          if (pendingContext) latestPendingRuntime = await cdp.evaluate(pendingContext, function inspectPendingStartup() {
            return {
              url: location.href, ready: document.documentElement.dataset.previewReady, state: document.readyState,
              status: document.getElementById("preview-status")?.textContent,
              frames: [...document.querySelectorAll("iframe")].slice(0, 8).map((frame) => ({
                url: frame.src, state: frame.contentDocument?.readyState, text: frame.contentDocument?.body?.textContent?.slice(0, 1_000),
              })),
              resources: performance.getEntriesByType("resource").slice(-30).map((entry) => ({
                name: entry.name, duration: entry.duration, responseEnd: entry.responseEnd,
              })),
            };
          });
        } catch (inspectionError) {
          latestPendingRuntime = { error: inspectionError.message };
        }
      }
      const visibleFrames = chrome.frames.filter((frame) => frame.visible);
      if (chrome.state !== "ready" || visibleFrames.length !== 1) return undefined;
      if (previousPreview && (chrome.sessionId === previousPreview.chrome.sessionId ||
        (!sameArtifact && chrome.buildId === previousPreview.chrome.buildId))) return undefined;
      const url = visibleFrames[0].url;
      runtimeUrls.add(url);
      const foundRuntime = await getRuntime(url);
      if (!foundRuntime || foundRuntime.runtime.ready !== "true" || foundRuntime.runtime.buildId !== chrome.buildId) return undefined;
      if (!foundRuntime.runtime.documents.some((entry) => entry.isPageFrame && entry.text.includes(expectedText) && entry.count === "0")) return undefined;
      if (!latestReport) return undefined;
      if (!latestReport.activeManifests.some((entry) => entry.artifact.buildId === chrome.buildId)) return undefined;
      const preview = { chrome, url, report: latestReport, ...foundRuntime };
      assertRenderedPreview(preview, expectedText, 0);
      const identity = `${chrome.buildId}:${chrome.sessionId}`;
      if (identity !== candidateIdentity) {
        candidateIdentity = identity;
        candidateReadyAt = Date.now();
      }
      // Let the 400 ms save/disk debounce settle before starting a stateful
      // counter or negative-build assertion against this particular runtime.
      if (Date.now() - candidateReadyAt < 600 || latestReport.stagingBuildIds.length) return undefined;
      return preview;
    }, timeoutMs);
  }

  async function assertNoBuild(previousPreview, durationMs, expectedText, expectedState = previousPreview.chrome.state) {
    const deadline = Date.now() + durationMs;
    while (Date.now() < deadline) {
      assert.ok(Date.now() < globalDeadline, "The shared GUI verification deadline expired.");
      await readProbeReport();
      assertProductRunning();
      assert.deepEqual(latestReport.activeManifests, previousPreview.report.activeManifests, "This operation must not publish any build.");
      assert.deepEqual(latestReport.publishedBuildIds, previousPreview.report.publishedBuildIds, "No transient extra build may be published.");
      assert.deepEqual(latestReport.observedBuildAttemptIds, previousPreview.report.observedBuildAttemptIds, "No build attempt may begin.");
      assert.deepEqual(latestReport.stagingBuildIds, [], "No unnoticed build may remain in progress.");
      const chrome = await getChrome();
      assert.ok(chrome, "The actual simulator chrome must remain available.");
      assertFramePresentation(chrome, previousPreview);
      assert.equal(chrome.state, expectedState, "A queued build must not be hidden merely because publication is slow.");
      assert.equal(chrome.buildId, previousPreview.chrome.buildId);
      assert.equal(chrome.sessionId, previousPreview.chrome.sessionId);
      await delay(200);
    }
    const foundRuntime = await getRuntime(previousPreview.url);
    assert.ok(foundRuntime, "The existing runtime must remain alive.");
    const expectedCount = previousPreview.runtime.documents.find((entry) => entry.isPageFrame && entry.count !== undefined)?.count;
    assertRenderedPreview({ chrome: latestChrome, report: latestReport, runtime: foundRuntime.runtime }, expectedText, expectedCount, expectedState);
  }

  async function clickCounter(preview, expectedText) {
    await cdp.evaluate(preview.context, inspectRuntime, ["increment"]);
    await waitUntil("the real Add one button to change count 0 to 1", async () => {
      const runtime = await cdp.evaluate(preview.context, inspectRuntime);
      if (!runtime.documents.some((entry) => entry.isPageFrame && entry.count === "1")) return undefined;
      preview.runtime = runtime;
      assertRenderedPreview(preview, expectedText, 1);
      return true;
    }, 5_000);
  }

  async function sendEditorAction(kind, contents) {
    const requestId = randomUUID();
    await writeAtomicJson(actionPath, { requestId, kind, ...(contents === undefined ? {} : { contents }) });
    await waitUntil(`the ordinary editor action ${kind}`, () => latestReport?.lastAction?.requestId === requestId && latestReport.lastAction.completed, 10_000);
  }

  async function waitForListenerClosed(url) {
    await waitUntil("the previous preview HTTP listener to close", () => isPreviewListenerClosed(url), 8_000);
  }

  async function requestQuit() {
    if (!launched || launched.state.closed) return;
    await writeFile(finishPath, "finished\n", { mode: 0o600 });
    let timer;
    try {
      const quitNormally = await Promise.race([
        launched.closed.then(() => true),
        new Promise((resolveWaiting) => { timer = setTimeout(() => resolveWaiting(false), shutdownTimeoutMs); }),
      ]);
      if (!quitNormally) launched.stop("The isolated product did not quit after the finish flag.");
      await launched.closed;
    } finally { clearTimeout(timer); }
  }

  async function verifyChatCoexistence(preview) {
    await cdp.discoverContexts();
    const target = cdp.targets.find((entry) => entry.type === "page" && entry.url.endsWith("/workbench.html"));
    const workbenchContext = [...cdp.contexts.values()].find((context) => context.auxData?.isDefault && context.auxData.frameId === target?.targetId);
    assert.ok(workbenchContext);
    const previousChrome = await getChrome();
    const previousRuntime = await cdp.evaluate(preview.context, inspectRuntime);
    await sendEditorAction("open-chat");
    const together = await waitUntil("the native Chat and full-height simulator to coexist", async () => {
      const layout = await cdp.evaluate(workbenchContext, inspectWorkbenchLayout);
      return layout.chatVisible && layout.chatIndependent && layout.simulatorFullHeight && layout.panelStopsBeforeSimulator ? layout : undefined;
    }, 8_000);
    const sashResize = await dragSimulatorSash(cdp, workbenchContext);
    assert.equal((await getChrome()).sessionId, previousChrome.sessionId, "Opening Chat must not replace the preview session.");
    const whileChatOpen = await cdp.evaluate(preview.context, inspectRuntime);
    assert.deepEqual(whileChatOpen.documents.filter((entry) => entry.isPageFrame).map((entry) => [entry.url, entry.count]),
      previousRuntime.documents.filter((entry) => entry.isPageFrame).map((entry) => [entry.url, entry.count]));
    if (process.env.DIMINA_PREVIEW_SMOKE_SCREENSHOT === "1") {
      const capture = await cdp.call("Page.captureScreenshot", { format: "png" }, workbenchContext.sessionId, 15_000);
      await writeFile(join(repositoryDirectory, ".cache/code-oss-simulator-chat.png"), Buffer.from(capture.data, "base64"));
    }
    await sendEditorAction("close-chat");
    await waitUntil("Chat to close without hiding the simulator", async () => {
      const layout = await cdp.evaluate(workbenchContext, inspectWorkbenchLayout);
      return layout.chatHidden && layout.simulatorFullHeight && layout.panelVisible;
    });
    assert.equal((await getChrome()).sessionId, previousChrome.sessionId, "Closing Chat must not reset the runtime or its debugger.");
    summary.simulatorAndChat = { simultaneous: true, fullHeight: true, panelOnlyUnderCode: true, sessionPreserved: true, sashResize, together };
  }

  try {
    assert.equal(process.argv.length, 2, "Usage: node tests/code-oss-preview-smoke.mjs");
    assert.ok(Number(process.versions.node.split(".")[0]) >= 22 && typeof WebSocket === "function", "Use Node 22+ with its built-in WebSocket; no CDP dependency is installed.");
    const { lock, productOverrides } = await readCodeOssConfiguration();
    const target = `${process.platform}-${process.arch}`;
    assert.ok(lock.buildTargets.includes(target), `Unsupported packaged product target: ${target}`);
    const product = await verifyPackagedProduct(join(repositoryDirectory, "out/code-oss", target), lock, productOverrides);
    assert.equal(product.receipt.target, target);
    assert.equal(product.extensionDirectory, join(product.appDirectory, "extensions/dimina-tools"));
    await access(product.executable, filesystemConstants.X_OK);
    const runtimeManifest = JSON.parse(await readFile(join(product.extensionDirectory, "dimina-runtime.json"), "utf8"));
    assert.equal(runtimeManifest.preview?.directory, "runtime/preview", "Assemble and package the new real preview runtime before running this test.");
    await assertDesktopSession();
    temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dp-"));
    assert.ok(!isInside(repositoryDirectory, temporaryDirectory), "All GUI profile, extension and source changes must stay outside the repository.");
    const profileDirectory = join(temporaryDirectory, "profile");
    const extensionsDirectory = join(temporaryDirectory, "extensions");
    const projectDirectory = join(temporaryDirectory, "fixture");
    const probeDirectory = join(extensionsDirectory, "dimina-preview-smoke.probe-0.0.1");
    resultPath = join(temporaryDirectory, "report.json");
    actionPath = join(temporaryDirectory, "action.json");
    finishPath = join(temporaryDirectory, "finish.flag");
    await mkdir(join(profileDirectory, "User"), { recursive: true });
    await mkdir(probeDirectory, { recursive: true });
    await cp(join(repositoryDirectory, "templates/miniprogram/base"), projectDirectory, {
      recursive: true, dereference: false, verbatimSymlinks: true, force: false, errorOnExist: true,
    });
    await chmod(projectDirectory, 0o700);
    const counterPage = await addPreviewCounterPage(projectDirectory);
    const sourcePath = counterPage.markupPath;
    assert.equal(await realpath(sourcePath), sourcePath, "The copied editable source must not resolve through a symbolic link.");
    assert.ok((await lstat(sourcePath)).isFile());
    await chmod(join(projectDirectory, "pages"), 0o700);
    await chmod(counterPage.pageDirectory, 0o700);
    await chmod(sourcePath, 0o600);
    const originalSource = (await readFile(sourcePath, "utf8")).replace('<view class="page">', '<view class="page" data-inspect="fixture">');
    await writeFile(sourcePath, originalSource);
    const appSourcePath = join(projectDirectory, "app.js");
    await chmod(appSourcePath, 0o600);
    await writeFile(appSourcePath, `${await readFile(appSourcePath, "utf8")}\nconsole.info('DBG service data', { count: 1 });\nconsole.warn('DBG service warning');\nconsole.error(new Error('DBG service error'));\n`);
    if (process.env.DIMINA_DEBUGGER_SMOKE === "1") {
      const pageSourcePath = counterPage.scriptPath;
      await chmod(pageSourcePath, 0o600);
      const pageSource = await readFile(pageSourcePath, "utf8");
      // Retain real fixture allocations in the Worker so Memory checks a
      // nonempty allocation profile, not renderer work or fabricated samples.
      await writeFile(pageSourcePath, pageSource.replace("this.setData({ count: this.data.count + 1 });", `this.setData({ count: this.data.count + 1 });
    this.__diminaDebuggerAllocations = Array.from({ length: 1024 }, (unusedEntry, allocationIndex) => ({
      allocationIndex, values: Array.from({ length: 128 }, (unusedValue, valueIndex) => allocationIndex + valueIndex),
    }));`));
    }
    assert.equal(originalSource.split("{{title}}").length, 2, "The disposable counter page must contain one rendered title binding.");
    const liveText = "Live Preview Updated";
    const savedText = "Editor Save Preview Updated";
    const pausedText = "Paused Preview Updated";
    const liveSource = originalSource.replace("{{title}}", liveText);
    const savedSource = originalSource.replace("{{title}}", savedText);
    const pausedSource = originalSource.replace("{{title}}", pausedText);
    await writeFile(join(profileDirectory, "User/settings.json"), `${JSON.stringify({
      "telemetry.telemetryLevel": "off", "update.mode": "none", "workbench.enableExperiments": false,
      "extensions.autoCheckUpdates": false, "extensions.autoUpdate": false,
      "typescript.disableAutomaticTypeAcquisition": true, "npm.fetchOnlinePackageInfo": false,
      "workbench.startupEditor": "none", "window.confirmBeforeClose": "never", "files.hotExit": "off", "files.autoSave": "off",
    }, null, 2)}\n`);
    await writeFile(join(probeDirectory, "package.json"), `${JSON.stringify({
      name: "probe", publisher: "dimina-preview-smoke", version: "0.0.1", private: true,
      engines: { vscode: `^${lock.version}` }, main: "./extension.cjs", activationEvents: ["onStartupFinished"], extensionKind: ["workspace"],
    }, null, 2)}\n`);
    await writeFile(join(probeDirectory, "extension.cjs"), `"use strict";\nexports.activate = function activate(context) {\n  void (${runEditorProbe.toString()})(context).catch((error) => console.error("[dimina-preview-smoke] Probe crashed:", error.message));\n};\n`);
    const environment = { ...process.env };
    for (const variableName of Object.keys(environment)) {
      if (["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_PATH"].includes(variableName) || variableName.startsWith("VSCODE_")) delete environment[variableName];
    }
    Object.assign(environment, {
      DIMINA_PREVIEW_SMOKE_RESULT: resultPath, DIMINA_PREVIEW_SMOKE_ACTION: actionPath, DIMINA_PREVIEW_SMOKE_FINISH: finishPath,
      DIMINA_PREVIEW_SMOKE_SOURCE: sourcePath,
      DIMINA_PREVIEW_SMOKE_BUILTIN: await realpath(product.extensionDirectory), DIMINA_PREVIEW_SMOKE_PROJECT: projectDirectory,
      DIMINA_PREVIEW_SMOKE_PROFILE: profileDirectory, DIMINA_PREVIEW_SMOKE_VERSION: lock.version,
    });
    const debugPort = await allocateDebugPort();
    phase = "launching-real-product";
    globalDeadline = Date.now() + verificationTimeoutMs;
    launched = launchProduct(product.executable, [
      "--user-data-dir", profileDirectory, "--extensions-dir", extensionsDirectory,
      "--new-window", "--skip-welcome", "--skip-release-notes", "--disable-workspace-trust",
      "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${debugPort}`, projectDirectory,
    ], environment, temporaryDirectory);
    await waitUntil("the isolated product's loopback CDP endpoint", async () => {
      try { cdp = await CdpConnection.connect(debugPort); return true; }
      catch (error) {
        if (error.cause?.code === "ECONNREFUSED" || error.name === "TimeoutError") return undefined;
        throw error;
      }
    }, 35_000);
    await waitUntil("the verified product's own workbench target", async () => {
      const result = await cdp.call("Target.getTargets");
      cdp.targets = result.targetInfos;
      return result.targetInfos.some((targetInfo) => {
        if (targetInfo.type !== "page") return false;
        try {
          const targetUrl = new URL(targetInfo.url);
          return ["file:", "vscode-file:"].includes(targetUrl.protocol) &&
            isInside(product.appDirectory, decodeURIComponent(targetUrl.pathname)) && targetUrl.pathname.endsWith("/workbench.html");
        } catch { return false; }
      });
    }, 80_000);
    phase = "real-first-frame";
    let preview = await waitForPreview("Hello, Dimina", undefined, 85_000);
    assert.equal(preview.chrome.automatic, true);
    assert.equal(latestReport.version, lock.version);
    assert.equal(await realpath(latestReport.builtin.extensionPath), await realpath(product.extensionDirectory));
    assert.equal(latestReport.builtin.isActive, true);
    summary = { success: false, version: lock.version, firstBuildId: preview.chrome.buildId };
    const simulatorLayout = await cdp.evaluate(chromeContext, inspectSimulatorLayout);
    assert.ok(simulatorLayout.toolbarHeight <= 80, "Compact simulator controls must leave the available space to the page.");
    assert.equal(simulatorLayout.statusBelowStage, true, "Build feedback belongs below, not above, the preview canvas.");
    assert.equal(simulatorLayout.documentFitsWidth, true);
    assert.equal(simulatorLayout.previewFitsStage, true, "Fit mode must include the status bar and thin frame in its scale.");
    assert.equal(simulatorLayout.stageFitsContent, true, "Fit mode must not introduce scrollbars around the preview.");
    summary.compactLayout = simulatorLayout;
    const debuggerContext = await waitUntil("the native bottom debugger view", () => cdp.findContext("debugger"), 15_000);
    if (process.env.DIMINA_DEBUGGER_SMOKE === "1") {
      phase = "runtime-debugger-five-tools";
      summary.runtimeDebugger = await verifyRuntimeDebugger({ cdp, debuggerContext, preview, waitUntil, inspectRuntime,
        onBreakpointPaused: () => verifyChatCoexistence(preview) });
      await cdp.evaluate(debuggerContext, function refreshInspectorAfterDebuggerInteractions() {
        return new Promise((resolveRefreshed, rejectRefreshed) => {
          const cleanup = () => { clearTimeout(timer); window.removeEventListener("message", observeSnapshot); };
          const observeSnapshot = (event) => {
            if (event.data?.kind !== "inspector.update" || !event.data.snapshot?.nodes?.some((node) =>
              node.text === "0" && node.attributes.some((attribute) => attribute.name === "class" && attribute.value.split(" ").includes("count")))) return;
            cleanup();
            resolveRefreshed(true);
          };
          const timer = setTimeout(() => { cleanup(); rejectRefreshed(new Error("The inspector did not refresh after the real counter reset.")); }, 4_000);
          window.addEventListener("message", observeSnapshot);
          document.querySelector("#inspect-refresh").click();
        });
      });
    }
    if (process.env.DIMINA_DEBUGGER_SMOKE !== "1") await verifyChatCoexistence(preview);
    phase = "wxml-inspector-regression";
    await waitUntil("the actual application DOM tree", async () => {
      const inspector = await cdp.evaluate(debuggerContext, inspectWxml);
      return inspector.active && inspector.nodes > 0 && inspector.tree.includes("Hello, Dimina");
    }, 12_000);
    await cdp.evaluate(debuggerContext, inspectWxml, ["select", "title"]);
    await waitUntil("the title element's matched styles", async () => {
      const inspector = await cdp.evaluate(debuggerContext, inspectWxml);
      return inspector.selection.includes("title") && inspector.properties.includes("font-size");
    }, 6_000);
    const computed = await cdp.evaluate(debuggerContext, inspectWxml, ["computed"]);
    assert.ok(computed.properties.includes("display") && computed.properties.includes("font-size"));
    await cdp.evaluate(debuggerContext, inspectWxml, ["select", 'data-inspect="fixture"']);
    await waitUntil("the selected root dataset", async () => {
      const inspector = await cdp.evaluate(debuggerContext, inspectWxml, ["dataset"]);
      return inspector.properties.includes("fixture");
    }, 6_000);
    await cdp.evaluate(debuggerContext, inspectWxml, ["pick"]);
    await waitUntil("the inspector's actual pick mode", async () => (await cdp.evaluate(debuggerContext, inspectWxml)).picking, 5_000);
    await cdp.evaluate(preview.context, inspectRuntime, ["pick-title"]);
    await waitUntil("the preview-picked title to become selected", async () => {
      const inspector = await cdp.evaluate(debuggerContext, inspectWxml);
      return inspector.selection.includes("title") && !inspector.picking;
    }, 5_000);
    await cdp.evaluate(debuggerContext, inspectWxml, ["pick"]);
    await waitUntil("the second pick mode before hiding the panel", async () => (await cdp.evaluate(debuggerContext, inspectWxml)).picking, 5_000);
    await sendEditorAction("hide-debugger");
    await waitUntil("hiding the debugger to stop interception in the preview", async () =>
      (await cdp.evaluate(preview.context, inspectRuntime)).pickingOverlays === 0, 5_000);
    await sendEditorAction("show-debugger");
    await cdp.evaluate(debuggerContext, inspectWxml, ["styles"]);
    summary.inspector = { actualDom: true, matchedStyles: true, computed: true, dataset: true, pickedElement: true, stopsWhenHidden: true };
    await cdp.evaluate(debuggerContext, inspectDebugger, ["console"]);
    await waitUntil("real service Worker console output", async () => {
      const consoleState = await cdp.evaluate(debuggerContext, inspectDebugger);
      return consoleState.rows.some((row) => row.source === "service" && row.text.includes("app onLaunch===this.globalData=")) &&
        consoleState.rows.some((row) => row.source === "service" && row.level === "error" && row.text.includes("DBG service error"));
    }, 12_000);
    const workbenchTarget = cdp.targets.find((target) => target.type === "page" && target.url.endsWith("/workbench.html"));
    assert.ok(workbenchTarget);
    const workbenchContext = [...cdp.contexts.values()].find((context) => context.auxData?.isDefault && context.auxData.frameId === workbenchTarget.targetId);
    assert.ok(workbenchContext);
    const workbenchLayout = await cdp.evaluate(workbenchContext, inspectWorkbenchLayout);
    assert.equal(workbenchLayout.integrityWarning, false, "Native installation checks must accept the fully assembled product.");
    assert.equal(workbenchLayout.chatHidden, true, "The secondary Chat panel must not occupy space in the default project layout.");
    assert.equal(workbenchLayout.panelVisible, true);
    assert.equal(workbenchLayout.simulatorAtRight, true);
    assert.equal(workbenchLayout.simulatorFullHeight, true);
    assert.equal(workbenchLayout.panelStopsBeforeSimulator, true, "The panel must stop at the editor's right edge, not extend below the simulator.");
    assert.equal(workbenchLayout.panelAtBottom, true, "Use Code - OSS's real resizable bottom panel, not another editor tab.");
    summary.defaultLayout = workbenchLayout;
    assert.equal(workbenchLayout.toolbarBounds?.height, 40, "The operation bar is a real fixed-height native Grid row.");
    assert.equal(workbenchLayout.toolbarAboveWorkspace, true, "The toolbar must not overlay the editor or full-height simulator.");
    for (const action of ["build", "buildAndPreview", "preview", "details"]) {
      assert.equal(workbenchLayout.toolbarButtons.find((button) => button.action === action)?.disabled, false, `Toolbar action ${action} should be ready after the first successful build.`);
    }
    assert.equal(workbenchLayout.toolbarButtons.find((button) => button.action === "stop")?.disabled, true);
    assert.equal(workbenchLayout.toolbarButtons.find((button) => button.action === "chat")?.pressed, "false");
    summary.operationToolbar = { nativeGrid: true, height: 40, readyActions: true, simulatorStillAtRight: true };
    await sendEditorAction("project-details");
    const guideContext = await waitUntil("the real Chinese project and device guide", () => cdp.findContext("guide"), 10_000);
    const guide = await cdp.evaluate(guideContext, function inspectProjectGuide() {
      return { language: document.documentElement.lang, title: document.querySelector("h1")?.textContent,
        actions: [...document.querySelectorAll("button[data-operation]")].map((button) => button.dataset.operation),
        remoteContent: document.querySelectorAll('iframe,script[src],img[src^="http"]').length,
        hasCompanionInstructions: document.body.textContent.includes("Dimina Preview") && document.body.textContent.includes("ARM64"),
      };
    });
    assert.equal(guide.language, "zh-CN");
    assert.equal(guide.remoteContent, 0);
    assert.equal(guide.hasCompanionInstructions, true);
    assert.ok(guide.actions.includes("configuration") && guide.actions.includes("device"));
    await sendEditorAction("close-guide");
    summary.projectGuide = { rendered: true, localized: true, localOnly: true, closedNormally: true };
    if (process.env.DIMINA_PREVIEW_SMOKE_SCREENSHOT === "1") {
      await cdp.evaluate(debuggerContext, inspectWxml, ["wxml"]);
      const workbenchSession = cdp.sessions.get(workbenchTarget.targetId);
      assert.ok(workbenchSession, "Capture only the verified smoke product's own workbench.");
      const screenshot = await cdp.call("Page.captureScreenshot", { format: "png" }, workbenchSession, 15_000);
      const screenshotDirectory = join(repositoryDirectory, ".cache");
      await mkdir(screenshotDirectory, { recursive: true });
      await writeFile(join(screenshotDirectory, "code-oss-preview-ui.png"), Buffer.from(screenshot.data, "base64"));
      summary.screenshot = ".cache/code-oss-preview-ui.png";
      if (summary.runtimeDebugger?.success) {
        summary.runtimeDebugger.screenshots = [];
        for (const panel of ["sources", "network", "performance", "memory", "appdata"]) {
          await cdp.evaluate(debuggerContext, (panelName) => { document.getElementById(`${panelName}-tab`).click(); }, [panel]);
          const panelScreenshot = await cdp.call("Page.captureScreenshot", { format: "png" }, workbenchSession, 15_000);
          const screenshotName = `code-oss-debugger-${panel}.png`;
          await writeFile(join(screenshotDirectory, screenshotName), Buffer.from(panelScreenshot.data, "base64"));
          summary.runtimeDebugger.screenshots.push(`.cache/${screenshotName}`);
        }
      }
      await cdp.evaluate(debuggerContext, inspectDebugger, ["console"]);
    }
    await clickCounter(preview, "Hello, Dimina");

    phase = "bottom-debugger-console-and-filters";
    await cdp.evaluate(preview.context, inspectRuntime, ["console-probe"]);
    await waitUntil("real render-layer console output", async () => {
      const consoleState = await cdp.evaluate(debuggerContext, inspectDebugger);
      const markupLog = consoleState.rows.find((row) => row.source === "render" && row.text.includes("DBG render <img"));
      if (!markupLog) return undefined;
      assert.equal(markupLog.injectedElements, 0, "Console data must remain text, never HTML or privileged actions.");
      assert.equal(consoleState.rows.some((row) => /[a-f0-9]{64}/i.test(row.text)), false, "Runtime stacks must not expose session URL tickets.");
      return true;
    }, 8_000);
    await cdp.evaluate(debuggerContext, inspectDebugger, ["text-filter", "DBG"]);
    await cdp.evaluate(debuggerContext, inspectDebugger, ["source-filter", "service"]);
    const warnings = await cdp.evaluate(debuggerContext, inspectDebugger, ["level-filter", "warn"]);
    assert.ok(warnings.rows.length > 0);
    assert.ok(warnings.rows.every((row) => row.source === "service" && row.level === "warn" && row.text.includes("DBG")));
    await cdp.evaluate(debuggerContext, inspectDebugger, ["text-filter", ""]);
    await cdp.evaluate(debuggerContext, inspectDebugger, ["source-filter", "all"]);
    await cdp.evaluate(debuggerContext, inspectDebugger, ["level-filter", "all"]);
    await cdp.evaluate(debuggerContext, inspectDebugger, ["clear"]);
    await waitUntil("the Console clear action", async () => (await cdp.evaluate(debuggerContext, inspectDebugger)).consoleCount === 0, 5_000);
    const buildState = await cdp.evaluate(debuggerContext, inspectDebugger, ["build"]);
    assert.ok(buildState.buildCount > 0, "Clearing Console must not erase the independent compilation log.");
    assert.ok(buildState.rows.some((row) => row.text.includes("\u7f16\u8bd1\u6210\u529f")));
    await cdp.evaluate(debuggerContext, inspectDebugger, ["console"]);
    await cdp.evaluate(debuggerContext, inspectDebugger, ["preserve", true]);
    summary.debugger = { realWorkerLogs: true, realRenderLogs: true, filters: true, escapedMarkup: true, clearedIndependently: true };

    phase = "runtime-security-boundary";
    // Require the HTTP policy before the negative fetch; rejection alone could
    // otherwise just be DNS failure and would not prove CSP enforcement.
    for (const documentUrl of new Set(preview.runtime.documents.map((entry) => entry.url))) {
      assert.equal(new URL(documentUrl).origin, new URL(preview.url).origin);
      const runtimeResponse = await fetch(documentUrl, { signal: AbortSignal.timeout(3_000) });
      assert.equal(runtimeResponse.status, 200);
      assert.match(runtimeResponse.headers.get("content-security-policy") ?? "", /(?:^|;)\s*connect-src 'self'\s*(?:;|$)/);
      await runtimeResponse.body?.cancel();
    }
    const cspResults = await cdp.evaluate(preview.context, inspectRuntimeCsp, [], 6_000);
    assert.ok(cspResults.length >= 2, "Check CSP in both the runtime host and the actual nested pageFrame.");
    for (const result of cspResults) {
      assert.equal(result.rejected, true);
      assert.ok(result.violations.some((violation) => violation.directive === "connect-src" &&
        violation.blockedURI.startsWith("https://example.invalid") && violation.disposition === "enforce"),
      "An enforced securitypolicyviolation must prove that CSP blocked the external fetch before networking.");
    }
    await cdp.evaluate(preview.context, inspectRuntime, ["post-unprivileged-build"]);
    await assertNoBuild(preview, 1_600, "Hello, Dimina");
    summary.privilegeIsolation = true;
    summary.CSP = true;

    phase = "viewport-sizing-only";
    const deviceMeasurements = [];
    await cdp.evaluate(chromeContext, operateChrome, ["zoom", "1"]);
    for (const deviceValue of ["375x667", "390x844", "414x896"]) {
      const [deviceWidth, deviceHeight] = deviceValue.split("x").map(Number);
      await cdp.evaluate(chromeContext, operateChrome, ["device", deviceValue]);
      const measurement = await waitUntil(`the ${deviceValue} CSS viewport size`, async () => {
        const chrome = await getChrome();
        const visibleFrame = chrome?.frames.find((frame) => frame.visible);
        if (!chrome || !visibleFrame || visibleFrame.width !== deviceWidth || visibleFrame.height !== deviceHeight) return undefined;
        const runtime = await cdp.evaluate(preview.context, inspectRuntime);
        if (runtime.innerWidth !== deviceWidth || runtime.innerHeight !== deviceHeight) return undefined;
        return { model: deviceValue, viewportWidth: deviceWidth, iframeWidth: visibleFrame.width };
      }, 5_000);
      assert.equal(measurement.iframeWidth, deviceWidth, "The decorative phone border must not reduce the application's CSS viewport.");
      deviceMeasurements.push(measurement);
    }
    for (let measurementIndex = 1; measurementIndex < deviceMeasurements.length; measurementIndex += 1) {
      assert.equal(deviceMeasurements[measurementIndex].iframeWidth - deviceMeasurements[measurementIndex - 1].iframeWidth,
        deviceMeasurements[measurementIndex].viewportWidth - deviceMeasurements[measurementIndex - 1].viewportWidth);
    }
    summary.viewportSizing = { sizingOnly: true, measurements: deviceMeasurements };

    phase = "automatic-disk-refresh";
    await writeFile(sourcePath, liveSource);
    const firstPreview = preview;
    preview = await waitForPreview(liveText, preview);
    assert.notEqual(preview.chrome.buildId, firstPreview.chrome.buildId);
    assert.notEqual(preview.report.activeManifests[0].artifact.sourceDigest, firstPreview.report.activeManifests[0].artifact.sourceDigest);
    summary.automaticRefresh = true;
    await clickCounter(preview, liveText);

    phase = "typed-failure-preserves-visible-runtime";
    const goodPreview = preview;
    const typeProbePath = join(projectDirectory, "preview-smoke-typecheck.ts");
    await writeFile(typeProbePath, "const previewSmokeText: string = 123;\n", { flag: "wx" });
    await waitUntil("Dimina TS2322 and a preserved error-state frame", async () => {
      const chrome = await getChrome();
      if (!chrome) return undefined;
      assertFramePresentation(chrome, goodPreview);
      assert.equal(chrome.buildId, goodPreview.chrome.buildId);
      assert.deepEqual(latestReport.activeManifests, goodPreview.report.activeManifests,
        "A failed automatic typecheck must not replace the last good active artifact.");
      const diagnostic = latestReport.diagnostics.find((entry) => entry.file === "preview-smoke-typecheck.ts" &&
        entry.source === "Dimina (typescript)" && entry.severity === 0 && /^TS2322:/.test(entry.message));
      if (!diagnostic || chrome.state !== "error") return undefined;
      assert.equal(diagnostic.line, 1);
      return true;
    }, 40_000);
    const failedPreview = { ...goodPreview, chrome: latestChrome, report: latestReport };
    await assertNoBuild(failedPreview, 1_200, liveText);
    const failedRuntime = await cdp.evaluate(goodPreview.context, inspectRuntime);
    assertRenderedPreview({ ...failedPreview, runtime: failedRuntime }, liveText, 1, "error");
    summary.failedPreserved = true;

    phase = "automatic-typecheck-recovery";
    await writeFile(typeProbePath, "const previewSmokeText: string = 'recovered';\n");
    preview = await waitForPreview(liveText, goodPreview);
    assert.equal(latestReport.diagnostics.some((entry) => /^TS2322:/.test(entry.message)), false);
    summary.recovered = true;

    phase = "ordinary-editor-save-refresh";
    await sendEditorAction("save-source", savedSource);
    preview = await waitForPreview(savedText, preview);
    summary.editorSaveRefresh = true;

    phase = "ignored-directories-do-not-build";
    for (const ignoredName of [".git", "node_modules", ".dimina", "dist", "out"]) {
      const ignoredDirectory = join(projectDirectory, ignoredName);
      await mkdir(ignoredDirectory, { recursive: true });
      await writeFile(join(ignoredDirectory, "preview-smoke.txt"), "Ignored watcher event.\n");
    }
    await assertNoBuild(preview, 1_800, savedText);
    summary.ignoredDirectories = true;

    phase = "paused-automatic-builds";
    await cdp.evaluate(chromeContext, operateChrome, ["automatic", false]);
    await waitUntil("the built-in to acknowledge paused automatic builds", async () => {
      const chrome = await getChrome();
      return chrome?.automatic === false && chrome.state === "idle";
    }, 5_000);
    await writeFile(sourcePath, pausedSource);
    await assertNoBuild(preview, 1_800, savedText, "idle");
    summary.automaticPaused = true;
    await cdp.evaluate(workbenchContext, function clickNativeCompileButton() {
      const button = document.querySelector('#workbench\\.parts\\.diminaToolbar button[data-action="build"]');
      if (!button || button.disabled) throw new Error("The native compile action is unavailable.");
      button.click();
    });
    preview = await waitForPreview(pausedText, preview);
    assert.equal(preview.chrome.automatic, false, "Manual compile must not silently re-enable automatic builds.");
    summary.manualCompileWhilePaused = true;
    summary.operationToolbar.manualCompileExecuted = true;

    phase = "reload-same-artifact-new-runtime";
    await clickCounter(preview, pausedText);
    await cdp.evaluate(preview.context, inspectRuntime, ["console-probe"]);
    await waitUntil("the pre-reload console marker", async () =>
      (await cdp.evaluate(debuggerContext, inspectDebugger)).rows.some((row) => row.text.includes("DBG render warning")), 5_000);
    const beforeReload = preview;
    await cdp.evaluate(chromeContext, operateChrome, ["reload"]);
    // Cover the existing 35-second runtime load window plus observation overhead.
    preview = await waitForPreview(pausedText, beforeReload, 40_000, true);
    assert.equal(preview.chrome.buildId, beforeReload.chrome.buildId, "Reload must execute the same latest successful build without recompiling.");
    assert.notEqual(preview.chrome.sessionId, beforeReload.chrome.sessionId);
    assert.notEqual(new URL(preview.url).origin, new URL(beforeReload.url).origin, "Reload must allocate a fresh loopback listener.");
    assert.notEqual(new URL(preview.url).pathname, new URL(beforeReload.url).pathname, "Reload must allocate a new private ticket.");
    assert.deepEqual(preview.report.activeManifests, beforeReload.report.activeManifests);
    await waitForListenerClosed(beforeReload.url);
    assert.equal((await cdp.evaluate(debuggerContext, inspectDebugger)).rows.some((row) => row.text.includes("DBG render warning")), true,
      "Preserve logs must retain output across runtime replacement.");
    summary.debugger.preservedAcrossReload = true;
    summary.reload = { sameBuild: true, newSession: true, newListener: true, oldListenerClosed: true };
    summary.runtimeCounter = { firstClick: "0 -> 1", afterReload: 0 };

    phase = "rapid-reloads-retain-one-visible-runtime";
    await cdp.evaluate(debuggerContext, inspectDebugger, ["preserve", false]);
    const beforeRapidReloads = preview;
    for (let reloadAttempt = 0; reloadAttempt < 4; reloadAttempt += 1) {
      await cdp.evaluate(chromeContext, operateChrome, ["reload"]);
      const chrome = await getChrome();
      assertFramePresentation(chrome, beforeRapidReloads);
      assert.notEqual(chrome.state, "error", "Overlapping reloads must not exhaust the two authorized session slots.");
      for (const frame of chrome.frames) runtimeUrls.add(frame.url);
    }
    preview = await waitForPreview(pausedText, beforeRapidReloads, 40_000, true);
    assert.equal(preview.chrome.buildId, beforeRapidReloads.chrome.buildId);
    assert.deepEqual(preview.report.activeManifests, beforeRapidReloads.report.activeManifests);
    await waitForListenerClosed(beforeRapidReloads.url);
    assert.equal((await cdp.evaluate(debuggerContext, inspectDebugger)).rows.some((row) => row.text.includes("DBG render warning")), false,
      "Disabling preservation must clear previous runtime output on the next session.");
    summary.debugger.resetOnReload = true;
    summary.rapidReloads = true;

    if (process.env.DIMINA_DEBUGGER_SMOKE === "1") {
      phase = "runtime-debugger-reconnect-after-reloads";
      summary.runtimeDebuggerAfterReload = await verifyRuntimeDebugger({ cdp, debuggerContext, preview, waitUntil, inspectRuntime,
        onBreakpointPaused: () => verifyChatCoexistence(preview) });
      assert.notEqual(summary.runtimeDebuggerAfterReload.epoch, summary.runtimeDebugger.epoch,
        "The reconnected tools must use a new runtime generation, not stale script or object handles.");
    }

    phase = "close-panel-releases-live-resources";
    await cdp.evaluate(chromeContext, operateChrome, ["automatic", true]);
    preview = await waitForPreview(pausedText, preview);
    assert.equal(preview.chrome.automatic, true);
    const beforeClose = preview;
    await sendEditorAction("close-preview");
    assert.equal(latestReport.previewTabs.length, 0);
    await waitForListenerClosed(beforeClose.url);
    if (process.env.DIMINA_DEBUGGER_SMOKE === "1") {
      await waitUntil("the closed preview to revoke runtime debugger targets", async () => cdp.evaluate(debuggerContext, function inspectClosedDebugger() {
        const target = document.getElementById("runtime-target");
        return target.disabled && target.value === "" && document.getElementById("runtime-connection").textContent === "Disconnected";
      }), 5_000);
      summary.runtimeDebuggerClosed = true;
    }
    await writeFile(sourcePath, originalSource.replace("{{title}}", "Closed Disk Edit"));
    await sendEditorAction("save-source", originalSource.replace("{{title}}", "Closed Editor Save"));
    const closedObservationDeadline = Date.now() + 1_800;
    while (Date.now() < closedObservationDeadline) {
      await readProbeReport();
      assertProductRunning();
      assert.equal(latestReport.previewTabs.length, 0);
      assert.deepEqual(latestReport.activeManifests, beforeClose.report.activeManifests,
        "After closing an automatic preview, disk edits and editor saves must no longer trigger builds.");
      assert.deepEqual(latestReport.publishedBuildIds, beforeClose.report.publishedBuildIds);
      assert.deepEqual(latestReport.observedBuildAttemptIds, beforeClose.report.observedBuildAttemptIds);
      assert.deepEqual(latestReport.stagingBuildIds, []);
      await delay(200);
    }
    summary.closed = { panel: true, listener: true, automaticBuildListeners: true };
    summary.latestBuildId = beforeClose.chrome.buildId;

    phase = "normal-product-quit";
    await requestQuit();
    assert.ok(!launched.state.spawnError, launched.state.spawnError);
    assert.ok(!launched.state.terminationReason, launched.state.terminationReason);
    assert.equal(launched.state.exitCode, 0);
    assert.equal(launched.state.signal, null, "The isolated product must quit normally, not be killed by the harness.");
    for (const url of runtimeUrls) {
      assert.equal(await isPreviewListenerClosed(url), true,
        "After quit, every observed old runtime URL must refuse/reset its connection or return 404; a timeout is not success.");
    }
    summary.closed.quit = true;
    summary.success = true;
    summary.workspaceTrust = "Disabled only for the disposable fixture; trust refusal and native-device emulation are not tested.";
  } catch (error) {
    process.exitCode = 1;
    summary = {
      ...summary, success: false, phase, error: String(error.message ?? error),
      evidence: { probe: latestReport, chrome: latestChrome, runtime: latestRuntime, pendingRuntime: latestPendingRuntime, cdp: cdp?.describe() },
    };
    const loadingRuntimeUrl = latestChrome?.frames.find((frame) => !frame.visible)?.url;
    if (loadingRuntimeUrl && runtimeUrlPattern.test(loadingRuntimeUrl)) {
      summary.runtimeResources = await Promise.all(["index.html", "preview.json", "host.js", "runtime/assets/container.js", "runtime/assets/service.js", "runtime/pageFrame.html"].map(async (resource) => {
        const startedAt = Date.now();
        try {
          const response = await fetch(new URL(resource, loadingRuntimeUrl), { redirect: "error", signal: AbortSignal.timeout(3_000) });
          await response.body?.cancel();
          return { resource, status: response.status, elapsedMs: Date.now() - startedAt };
        } catch (resourceError) { return { resource, error: resourceError.name, elapsedMs: Date.now() - startedAt }; }
      }));
    }
    if (temporaryDirectory) summary.failureLogs = await readFailureLogs(join(temporaryDirectory, "profile")).catch((logError) => [{ error: logError.message }]);
  } finally {
    if (launched) {
      try { await requestQuit(); }
      catch (error) {
        launched.stop("Could not ask the isolated product to quit.");
        await launched.closed;
        process.exitCode = 1;
        summary = { ...summary, success: false, shutdownError: String(error.message ?? error) };
      }
      if (!summary.success) summary.process = {
        exitCode: launched.state.exitCode, signal: launched.state.signal, spawnError: launched.state.spawnError,
        terminationReason: launched.state.terminationReason,
        stdoutTail: launched.state.stdoutTail.toString("utf8"), stderrTail: launched.state.stderrTail.toString("utf8"),
      };
    }
    cdp?.close();
    if (temporaryDirectory) {
      try { await removeSmokeDirectory(temporaryDirectory); }
      catch (error) {
        process.exitCode = 1;
        summary = { ...summary, success: false, cleanupError: String(error.message ?? error) };
      }
    }
  }
  (summary.success ? console.log : console.error)(redactSummary(summary, temporaryDirectory));
}

export { allocateDebugPort, assertDesktopSession, CdpConnection, launchProduct, removeSmokeDirectory, readFailureLogs, dragSimulatorSash };

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
