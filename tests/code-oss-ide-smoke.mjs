import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants as filesystemConstants } from "node:fs";
import { access, chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readCodeOssConfiguration, verifyPackagedProduct } from "../scripts/code-oss.mjs";

const repositoryDirectory = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const productTimeoutMs = 300_000;
const shutdownTimeoutMs = 20_000;
const outputLimitBytes = 10_000;

function isInside(directoryPath, candidatePath) {
  const relativePath = relative(directoryPath, candidatePath);
  return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

async function assertDesktopSession() {
  if (process.platform === "darwin") {
    const consoleStatus = await stat("/dev/console");
    assert.ok(process.getuid?.() > 0 && consoleStatus.uid === process.getuid(),
      "The packaged macOS GUI requires a logged-in desktop session owned by the current user. Run this smoke test from that session; headless/root execution is not supported.");
  } else if (process.platform === "linux") {
    assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY,
      "The packaged Linux GUI requires a desktop display. Start Xvfb externally and set DISPLAY for headless testing; this test does not start Xvfb or add --no-sandbox.");
  }
}

async function removeSmokeDirectory(directoryPath) {
  let pathStatus;
  try { pathStatus = await lstat(directoryPath); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  // BuildManager publishes read-only snapshots. Never chmod or traverse link targets.
  if (!pathStatus.isSymbolicLink()) {
    if (pathStatus.isDirectory()) {
      await chmod(directoryPath, 0o700);
      for (const entryName of await readdir(directoryPath)) await removeSmokeDirectory(join(directoryPath, entryName));
    } else if (pathStatus.isFile()) await chmod(directoryPath, 0o600);
  }
  await rm(directoryPath, { recursive: true, force: true });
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

// Serialized as a normal User extension: no extension-development/test runner is used.
async function runEditorProbe(context) {
  const assert = require("node:assert/strict");
  const { createHash } = require("node:crypto");
  const { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } = require("node:fs/promises");
  const { dirname, isAbsolute, join, relative, sep } = require("node:path");
  const { setTimeout: delay } = require("node:timers/promises");
  const vscode = require("vscode");
  const resultPath = process.env.DIMINA_IDE_SMOKE_RESULT;
  const builtinIdentifier = "dimina-local.dimina-tools";
  const validTypeSource = "const textProbe: string = 'ready';\n";
  const report = { schemaVersion: 1, success: false, code: "PROBE_FAILED", phase: "bootstrap" };

  function isInside(directoryPath, candidatePath) {
    const relativePath = relative(directoryPath, candidatePath);
    return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
  }

  async function withTimeout(operation, description, timeoutMs) {
    let timeoutHandle;
    try {
      return await Promise.race([
        operation,
        new Promise((resolveValue, rejectValue) => {
          timeoutHandle = setTimeout(() => rejectValue(Object.assign(new Error(`Timed out waiting for ${description}.`), { code: "PROBE_TIMEOUT" })), timeoutMs);
        }),
      ]);
    } finally { clearTimeout(timeoutHandle); }
  }

  async function waitUntil(description, inspect, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await inspect();
      if (result) return result;
      await delay(100);
    }
    throw Object.assign(new Error(`Timed out waiting for ${description}.`), { code: "PROBE_TIMEOUT" });
  }

  async function readActiveManifests(activeDirectory) {
    let filenames;
    try { filenames = await readdir(activeDirectory); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
    const manifests = [];
    for (const filename of filenames.sort()) {
      assert.match(filename, /^[A-Za-z0-9_-]+\.json$/, "Unexpected active manifest filename.");
      const manifestPath = join(activeDirectory, filename);
      assert.ok((await lstat(manifestPath)).isFile(), "Active manifests must be regular files.");
      manifests.push({ filename, contents: await readFile(manifestPath, "utf8") });
    }
    return manifests;
  }

  async function digestArtifact(directoryPath) {
    const hasher = createHash("sha256");
    async function visitDirectory(currentDirectory, prefix) {
      const entries = await readdir(currentDirectory, { withFileTypes: true });
      entries.sort((firstEntry, secondEntry) => firstEntry.name.localeCompare(secondEntry.name, "en"));
      for (const entry of entries) {
        const entryPath = join(currentDirectory, entry.name);
        const projectPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        const entryStatus = await lstat(entryPath);
        assert.ok(!entryStatus.isSymbolicLink(), "Published artifacts must not contain symbolic links.");
        if (entryStatus.isDirectory()) await visitDirectory(entryPath, projectPath);
        else {
          assert.ok(entryStatus.isFile(), "Published artifacts must contain only regular files and directories.");
          const contents = await readFile(entryPath);
          hasher.update(`${Buffer.byteLength(projectPath, "utf8")}:${projectPath}:${contents.length}:`);
          hasher.update(contents);
        }
      }
    }
    await visitDirectory(directoryPath, "");
    return hasher.digest("hex");
  }

  async function runChecks() {
    assert.ok(resultPath && isAbsolute(resultPath), "DIMINA_IDE_SMOKE_RESULT must be an absolute path.");
    const expectedBuiltinPath = await realpath(process.env.DIMINA_IDE_SMOKE_BUILTIN_PATH);
    const expectedProjectPath = await realpath(process.env.DIMINA_IDE_SMOKE_PROJECT);
    const expectedProfilePath = await realpath(process.env.DIMINA_IDE_SMOKE_PROFILE);
    report.vscodeVersion = vscode.version;
    assert.equal(vscode.version, process.env.DIMINA_IDE_SMOKE_VERSION);
    assert.equal(vscode.workspace.workspaceFolders?.length, 1, "Only the disposable fixture may be open.");
    assert.equal(await realpath(vscode.workspace.workspaceFolders[0].uri.fsPath), expectedProjectPath);
    assert.ok(vscode.workspace.isTrusted, "The controlled fixture must allow automatic builds.");
    assert.equal(vscode.workspace.getConfiguration("dimina").get("nodeExecutable", ""), "");
    assert.equal(vscode.workspace.getConfiguration("dimina").get("toolchainDirectory", ""), "");

    report.phase = "activate-builtin";
    const builtinExtension = vscode.extensions.getExtension(builtinIdentifier);
    assert.ok(builtinExtension, "The packaged Dimina built-in extension was not discovered.");
    report.builtin = { extensionPath: builtinExtension.extensionPath, isActive: builtinExtension.isActive };
    assert.equal(builtinExtension.extensionUri.scheme, "file");
    assert.equal(await realpath(builtinExtension.extensionPath), expectedBuiltinPath,
      "Dimina must load from this verified product's extensions/dimina-tools, not a User/source extension.");
    assert.equal(builtinExtension.packageJSON.publisher, "dimina-local");
    assert.equal(builtinExtension.packageJSON.name, "dimina-tools");
    await withTimeout(builtinExtension.activate(), "packaged Dimina activation", 30_000);
    report.builtin.isActive = builtinExtension.isActive;
    assert.equal(builtinExtension.isActive, true);

    const runtimeManifest = JSON.parse(await readFile(join(expectedBuiltinPath, "dimina-runtime.json"), "utf8"));
    report.toolchain = {
      nodeVersion: runtimeManifest.nodeVersion, compilerVersion: runtimeManifest.compilerVersion,
      typescriptVersion: runtimeManifest.typescriptVersion, platform: runtimeManifest.platform, arch: runtimeManifest.arch,
    };
    assert.equal(runtimeManifest.kind, "dimina-code-oss-extension");
    assert.equal(runtimeManifest.platform, process.platform);
    assert.equal(runtimeManifest.arch, process.arch);
    report.phase = "registered-commands";
    const expectedCommands = ["dimina.build", "dimina.buildAndDevicePreview", "dimina.cancelBuild", "dimina.closePreview", "dimina.createProject", "dimina.devicePreview", "dimina.exportMobilePackage", "dimina.openProject", "dimina.preview", "dimina.projectDetails", "dimina.reloadPreview", "dimina.showSimulator", "dimina.showDebugger", "dimina.showOutput", "dimina.stopDevicePreview"].sort();
    const registeredCommands = (await vscode.commands.getCommands(true)).filter((command) => command.startsWith("dimina.") && !command.startsWith("dimina.debuggerConsole.") && !command.startsWith("dimina.previewSimulator.") && !command.startsWith("dimina.simulatorDock.")).sort();
    report.commandCount = registeredCommands.length;
    report.commands = registeredCommands;
    assert.deepEqual(registeredCommands, expectedCommands, "All packaged Dimina commands must be registered.");

    // A User extension's global storage shares the current profile's storage parent
    // with the built-in extension; do not guess a platform-specific user-data path.
    assert.equal(vscode.env.uiKind, vscode.UIKind.Desktop);
    assert.equal(vscode.env.remoteName, undefined);
    assert.ok(["file", "vscode-userdata"].includes(context.globalStorageUri.scheme));
    assert.equal(context.globalStorageUri.authority, "");
    report.storageUriScheme = context.globalStorageUri.scheme;
    assert.ok(isInside(expectedProfilePath, context.globalStorageUri.fsPath), "Probe storage escaped the isolated profile.");
    await mkdir(context.globalStorageUri.fsPath, { recursive: true });
    const storageParent = await realpath(dirname(context.globalStorageUri.fsPath));
    assert.ok(isInside(expectedProfilePath, storageParent));
    const buildDirectory = join(storageParent, builtinIdentifier, "builds");
    const activeDirectory = join(buildDirectory, "active");
    assert.deepEqual(await readActiveManifests(activeDirectory), [], "The isolated profile must not contain stale build artifacts.");
    const typeProbePath = join(expectedProjectPath, "ide-smoke-typecheck.ts");
    assert.equal(await readFile(typeProbePath, "utf8"), validTypeSource);
    const sourceProjectConfig = JSON.parse(await readFile(join(expectedProjectPath, "project.config.json"), "utf8"));

    report.phase = "first-build";
    await withTimeout(vscode.commands.executeCommand("dimina.build"), "first Dimina build command", 30_000);
    const firstManifests = await waitUntil("the first successful build's active manifest", async () => {
      const manifests = await readActiveManifests(activeDirectory);
      return manifests.length ? manifests : undefined;
    }, 90_000);
    assert.equal(firstManifests.length, 1, "Exactly one fixture build may be active.");
    const artifact = JSON.parse(firstManifests[0].contents);
    report.firstBuildId = artifact.buildId;
    report.artifactDigest = artifact.artifactDigest;
    report.artifact = artifact;
    assert.match(artifact.buildId, /^[a-f0-9-]{36}$/);
    assert.match(artifact.artifactDigest, /^[a-f0-9]{64}$/);
    assert.match(artifact.sourceDigest, /^[a-f0-9]{64}$/);
    assert.equal(artifact.toolchainId, "dimina-dmcc-1.3.3-node22-poc-v1");
    assert.equal(artifact.appId, sourceProjectConfig.appid);
    assert.equal(artifact.outputPath, join(buildDirectory, "artifacts", artifact.artifactDigest));
    assert.equal(await realpath(artifact.outputPath), artifact.outputPath);
    const appConfigurationPath = join(artifact.outputPath, "main/app-config.json");
    const logicPath = join(artifact.outputPath, "main/logic.js");
    assert.ok((await lstat(appConfigurationPath)).isFile());
    assert.ok((await lstat(logicPath)).isFile());
    const appConfiguration = JSON.parse(await readFile(appConfigurationPath, "utf8"));
    assert.ok(appConfiguration.app.pages.includes("pages/index"));
    assert.match(await readFile(logicPath, "utf8"), /app onLaunch===this.globalData=/);
    assert.ok((await lstat(join(artifact.outputPath, "main/pages_index.js"))).isFile());
    assert.equal(await readFile(join(buildDirectory, "sources", artifact.sourceDigest, "ide-smoke-typecheck.ts"), "utf8"), validTypeSource,
      "The successful build snapshot must include the TypeScript root file that loads bundled libraries.");
    assert.equal(await digestArtifact(artifact.outputPath), artifact.artifactDigest, "Published content must match its manifest digest.");
    await waitUntil("the successful build's staging cleanup", async () => (await readdir(join(buildDirectory, "staging"))).length === 0, 10_000);

    report.phase = "typed-failure";
    const typeProbeUri = vscode.Uri.file(typeProbePath);
    assert.ok(!vscode.languages.getDiagnostics(typeProbeUri).some((diagnostic) => diagnostic.source === "Dimina (typescript)"),
      "The initial valid TypeScript fixture must not have Dimina type diagnostics.");
    await writeFile(typeProbePath, "const textProbe: string = 123;\n");
    await withTimeout(vscode.commands.executeCommand("dimina.build"), "invalid TypeScript build command", 30_000);
    const typedDiagnostic = await waitUntil("the Dimina TS2322 Problems diagnostic", () =>
      vscode.languages.getDiagnostics(typeProbeUri).find((diagnostic) =>
        diagnostic.source === "Dimina (typescript)" && diagnostic.severity === vscode.DiagnosticSeverity.Error && /^TS2322:/.test(diagnostic.message)), 60_000);
    report.typedDiagnostic = {
      source: typedDiagnostic.source, message: typedDiagnostic.message,
      line: typedDiagnostic.range.start.line + 1, column: typedDiagnostic.range.start.character + 1,
    };
    assert.equal(typedDiagnostic.range.start.line, 0);
    // project.open can allocate a new workspace ID on every command. Compare the
    // entire active directory, not only the first workspace's manifest filename.
    assert.deepEqual(await readActiveManifests(activeDirectory), firstManifests,
      "A failed typed build must neither replace the successful manifest nor publish another active artifact.");
    assert.equal(await digestArtifact(artifact.outputPath), artifact.artifactDigest, "A failed build must not mutate the last good artifact.");
    assert.deepEqual(await readdir(join(buildDirectory, "staging")), [], "The terminal failed build must clean its staging directory.");
    report.typedFailureDidNotReplaceArtifact = true;
    report.phase = "complete";
    report.code = "PASSED";
    report.success = true;
  }

  async function writeReport() {
    const pendingPath = `${resultPath}.pending`;
    await writeFile(pendingPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    await rename(pendingPath, resultPath);
  }

  try {
    await withTimeout(runChecks(), "the complete IDE probe", 240_000);
  } catch (error) {
    report.success = false;
    report.code = error.code === "PROBE_TIMEOUT" ? "PROBE_TIMEOUT" : "PROBE_FAILED";
    report.error = { name: error.name ?? "Error", code: error.code, message: String(error.message ?? error).slice(0, 6_000) };
    if (vscode.workspace.workspaceFolders?.length === 1) {
      const fixtureUri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, "ide-smoke-typecheck.ts");
      report.diagnostics = vscode.languages.getDiagnostics(fixtureUri).slice(0, 10).map((diagnostic) => ({
        source: diagnostic.source, severity: diagnostic.severity, message: diagnostic.message.slice(0, 1_000),
      }));
    }
  } finally {
    try { await writeReport(); }
    catch (error) { console.error(`[dimina-ide-smoke] Could not write the probe report: ${error.message}`); }
    await delay(1_000);
    try {
      // The parent launched a separate user-data instance; never quit another app/profile.
      await vscode.commands.executeCommand("workbench.action.quit");
    } catch (error) {
      report.success = false;
      report.code = "QUIT_FAILED";
      report.quitError = String(error.message ?? error);
      try { await writeReport(); } catch { /* The parent also checks process exit and its deadline. */ }
    }
  }
}

function launchProduct(executable, commandArguments, environment, temporaryDirectory, resultPath) {
  return new Promise((resolveChild) => {
    const child = spawn(executable, commandArguments, {
      cwd: temporaryDirectory, env: environment, stdio: ["ignore", "pipe", "pipe"], shell: false,
      // A dedicated group limits timeout signals to this instance and its helpers.
      detached: true,
    });
    let stdoutTail = Buffer.alloc(0);
    let stderrTail = Buffer.alloc(0);
    let spawnError;
    let terminationReason;
    let killTimer;
    let reportShutdownTimer;
    let closed = false;
    let checkingReport = false;
    let reportSeen = false;

    child.stdout.on("data", (chunk) => { stdoutTail = Buffer.concat([stdoutTail, chunk]).subarray(-outputLimitBytes); });
    child.stderr.on("data", (chunk) => { stderrTail = Buffer.concat([stderrTail, chunk]).subarray(-outputLimitBytes); });
    child.once("error", (error) => { spawnError = error.message; });

    function signalOwnedInstance(signal) {
      if (closed || !child.pid) return;
      try { process.kill(-child.pid, signal); }
      catch (error) {
        if (error.code !== "ESRCH") spawnError ??= `Cannot signal the isolated product: ${error.message}`;
        child.kill(signal);
      }
    }

    function stopInstance(reason) {
      if (closed || terminationReason) return;
      terminationReason = reason;
      signalOwnedInstance("SIGTERM");
      killTimer = setTimeout(() => signalOwnedInstance("SIGKILL"), 5_000);
    }

    const productTimer = setTimeout(() => stopInstance("The packaged IDE exceeded its five-minute deadline."), productTimeoutMs);
    const interruptHandler = () => stopInstance("The smoke-test parent received SIGINT.");
    const terminateHandler = () => stopInstance("The smoke-test parent received SIGTERM.");
    process.once("SIGINT", interruptHandler);
    process.once("SIGTERM", terminateHandler);
    const reportPollTimer = setInterval(() => {
      if (closed || checkingReport || reportSeen) return;
      checkingReport = true;
      void lstat(resultPath).then(() => {
        if (closed || reportSeen) return;
        reportSeen = true;
        clearInterval(reportPollTimer);
        reportShutdownTimer = setTimeout(() => stopInstance("The packaged IDE did not quit within 20 seconds after writing its probe report."), shutdownTimeoutMs);
      }, (error) => {
        if (error.code !== "ENOENT") stopInstance(`Cannot inspect the probe report: ${error.message}`);
      }).finally(() => { checkingReport = false; });
    }, 250);

    // Resolve only on close, including spawn failure and timeout escalation.
    child.once("close", (exitCode, signal) => {
      closed = true;
      clearTimeout(productTimer);
      clearTimeout(killTimer);
      clearTimeout(reportShutdownTimer);
      clearInterval(reportPollTimer);
      process.removeListener("SIGINT", interruptHandler);
      process.removeListener("SIGTERM", terminateHandler);
      resolveChild({ exitCode, signal, spawnError, terminationReason, stdoutTail: stdoutTail.toString("utf8"), stderrTail: stderrTail.toString("utf8") });
    });
  });
}

function redactSummary(summary, temporaryDirectory) {
  let serializedSummary = JSON.stringify(summary, null, 2);
  for (const [privatePath, replacement] of [
    [temporaryDirectory, "<temporary>"], [repositoryDirectory, "<repository>"], [homedir(), "<home>"],
  ]) {
    if (privatePath) serializedSummary = serializedSummary.replaceAll(privatePath, replacement);
  }
  return serializedSummary;
}

async function main() {
  let temporaryDirectory;
  let childResult;
  let probeReport;
  let summary;
  try {
    assert.equal(process.argv.length, 2, "Usage: node tests/code-oss-ide-smoke.mjs");
    const { lock, productOverrides } = await readCodeOssConfiguration();
    const target = `${process.platform}-${process.arch}`;
    assert.ok(lock.buildTargets.includes(target), `Unsupported product target: ${target}`);
    const productRoot = join(repositoryDirectory, "out/code-oss", target);
    const product = await verifyPackagedProduct(productRoot, lock, productOverrides);
    assert.equal(product.receipt.target, target);
    assert.equal(product.extensionDirectory, join(product.appDirectory, "extensions/dimina-tools"));
    await access(product.executable, filesystemConstants.X_OK);
    await assertDesktopSession();

    temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "di-"));
    assert.ok(!isInside(repositoryDirectory, temporaryDirectory), "Smoke data must be outside the source repository.");
    const profileDirectory = join(temporaryDirectory, "profile");
    const extensionsDirectory = join(temporaryDirectory, "user-extensions");
    const projectDirectory = join(temporaryDirectory, "fixture project");
    const probeDirectory = join(extensionsDirectory, "dimina-ide-smoke.probe-0.0.1");
    const resultPath = join(temporaryDirectory, "result.json");
    await mkdir(join(profileDirectory, "User"), { recursive: true });
    await mkdir(probeDirectory, { recursive: true });
    await cp(join(repositoryDirectory, "templates/miniprogram/base"), projectDirectory, {
      recursive: true, dereference: false, verbatimSymlinks: true, force: false, errorOnExist: true,
    });
    await chmod(projectDirectory, 0o700);
    await writeFile(join(projectDirectory, "ide-smoke-typecheck.ts"), "const textProbe: string = 'ready';\n", { flag: "wx" });
    // Only the disposable profile changes; product trust defaults are not modified.
    await writeFile(join(profileDirectory, "User/settings.json"), `${JSON.stringify({
      "telemetry.telemetryLevel": "off", "update.mode": "none", "workbench.enableExperiments": false,
      "extensions.autoCheckUpdates": false, "extensions.autoUpdate": false,
      "typescript.disableAutomaticTypeAcquisition": true, "npm.fetchOnlinePackageInfo": false,
      "workbench.startupEditor": "none", "window.confirmBeforeClose": "never", "files.hotExit": "off",
    }, null, 2)}\n`);
    await writeFile(join(probeDirectory, "package.json"), `${JSON.stringify({
      name: "probe", publisher: "dimina-ide-smoke", version: "0.0.1", private: true,
      engines: { vscode: `^${lock.version}` }, main: "./extension.cjs",
      activationEvents: ["onStartupFinished"], extensionKind: ["workspace"],
    }, null, 2)}\n`);
    await writeFile(join(probeDirectory, "extension.cjs"), `"use strict";\nexports.activate = function activate(context) {\n  void (${runEditorProbe.toString()})(context).catch((error) => console.error("[dimina-ide-smoke] Probe crashed:", error));\n};\n`);

    const environment = { ...process.env };
    for (const variableName of Object.keys(environment)) {
      if (["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_PATH"].includes(variableName) || variableName.startsWith("VSCODE_")) delete environment[variableName];
    }
    Object.assign(environment, {
      DIMINA_IDE_SMOKE_RESULT: resultPath,
      DIMINA_IDE_SMOKE_BUILTIN_PATH: await realpath(product.extensionDirectory),
      DIMINA_IDE_SMOKE_PROJECT: projectDirectory,
      DIMINA_IDE_SMOKE_PROFILE: profileDirectory,
      DIMINA_IDE_SMOKE_VERSION: lock.version,
    });
    childResult = await launchProduct(product.executable, [
      "--user-data-dir", profileDirectory, "--extensions-dir", extensionsDirectory,
      "--new-window", "--skip-welcome", "--skip-release-notes", "--disable-workspace-trust", projectDirectory,
    ], environment, temporaryDirectory, resultPath);
    try { probeReport = JSON.parse(await readFile(resultPath, "utf8")); }
    catch (error) {
      throw new Error(`The packaged GUI produced no readable probe report (${error.message}). Check its output and the desktop session. macOS needs a logged-in GUI; Linux needs a working display. This test never starts Xvfb or bypasses the sandbox.`);
    }
    assert.ok(!childResult.spawnError, childResult.spawnError);
    assert.ok(!childResult.terminationReason, childResult.terminationReason);
    assert.equal(childResult.signal, null, "The packaged IDE must quit normally, not by a signal.");
    assert.equal(childResult.exitCode, 0, "The packaged IDE must exit successfully.");
    assert.equal(probeReport.schemaVersion, 1);
    assert.equal(probeReport.success, true, `The packaged extension probe failed: ${probeReport.error?.message ?? probeReport.code}`);
    assert.equal(probeReport.code, "PASSED");
    assert.equal(probeReport.vscodeVersion, lock.version);
    assert.equal(probeReport.builtin.isActive, true);
    assert.equal(await realpath(probeReport.builtin.extensionPath), await realpath(product.extensionDirectory));
    assert.equal(probeReport.commandCount, 15);
    assert.equal(probeReport.typedFailureDidNotReplaceArtifact, true);
    summary = {
      success: true, productRoot, executable: product.executable, target, ...probeReport,
      checks: ["packaged GUI and built-in activation", "fifteen Dimina commands including compile-and-preview and project guide", "real bundled-template build with TypeScript libraries", "artifact content digest", "TS2322 in Dimina Problems", "last good active manifest preserved"],
      workspaceTrust: "Disabled only for the controlled temporary fixture; trust prompts and refusal behavior are not tested.",
      process: { exitCode: childResult.exitCode, signal: childResult.signal },
    };
  } catch (error) {
    process.exitCode = 1;
    const failureLogs = temporaryDirectory
      ? await readFailureLogs(join(temporaryDirectory, "profile")).catch((logError) => [{ error: String(logError.message ?? logError) }]) : undefined;
    summary = { success: false, code: "IDE_SMOKE_FAILED", error: String(error.message ?? error), probe: probeReport, process: childResult, failureLogs };
  } finally {
    if (temporaryDirectory) {
      try { await removeSmokeDirectory(temporaryDirectory); }
      catch (error) {
        process.exitCode = 1;
        summary = { ...summary, success: false, cleanupError: String(error.message ?? error) };
      }
    }
  }
  const printSummary = summary.success ? console.log : console.error;
  printSummary(redactSummary(summary, temporaryDirectory));
}

await main();
