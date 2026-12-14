import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";
import { unzipSync } from "fflate";

const [majorVersion, minorVersion, patchVersion] = process.versions.node.split(".").map(Number);
assert.ok(
  majorVersion > 22 || majorVersion === 22 && (minorVersion > 22 || minorVersion === 22 && patchVersion >= 3),
  `Tool service smoke requires Node >=22.22.3; current version is ${process.versions.node}.`,
);

const repositoryDirectory = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const rootRequire = createRequire(new URL("../package.json", import.meta.url));
const compilerEntry = join(dirname(rootRequire.resolve("@dimina/compiler")), "bin", "index.js");
const serviceEntry = join(repositoryDirectory, "apps", "tool-service", "dist", "main.cjs");
const templateDirectory = join(repositoryDirectory, "templates", "miniprogram");
const baseTemplateDirectory = join(templateDirectory, "base");
const templateProjectConfig = JSON.parse(await readFile(join(baseTemplateDirectory, "project.config.json"), "utf8"));
const templateAppConfig = JSON.parse(await readFile(join(baseTemplateDirectory, "app.json"), "utf8"));
const entryPage = templateAppConfig.pages[0];
const entryScriptPath = `main/${entryPage.replaceAll("/", "_")}.js`;
assert.ok((await lstat(compilerEntry)).isFile(), "The root official @dimina/compiler entry must exist.");
assert.ok((await lstat(serviceEntry)).isFile(), "Build the tool service first: pnpm build:extension");

function withTimeout(promise, description, timeoutMs) {
  return new Promise((resolveValue, rejectValue) => {
    const timer = setTimeout(() => rejectValue(new Error(`Timed out waiting for ${description}.`)), timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolveValue(value); },
      (error) => { clearTimeout(timer); rejectValue(error); },
    );
  });
}

async function removeSmokeDirectory(directoryPath) {
  const pathStatus = await lstat(directoryPath);
  if (!pathStatus.isSymbolicLink()) {
    await chmod(directoryPath, pathStatus.isDirectory() ? 0o700 : 0o600);
    if (pathStatus.isDirectory()) {
      for (const entryName of await readdir(directoryPath)) await removeSmokeDirectory(join(directoryPath, entryName));
    }
  }
  await rm(directoryPath, { recursive: true, force: true });
}

const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina tool-service smoke-"));
const dataDirectory = join(temporaryDirectory, "build data");
const terminalEvents = new Map();
const serviceFailures = [];
let outputTail = "";
let client;
let summary;

async function waitForTerminalEvent(buildId) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const terminalEvent = terminalEvents.get(buildId);
    if (terminalEvent) return terminalEvent;
    if (serviceFailures.length) throw new Error(`Tool service failed: ${serviceFailures.join("; ")}\n${outputTail}`);
    await delay(25);
  }
  throw new Error(`Build ${buildId} did not reach a terminal state within 90 seconds.\n${outputTail}`);
}

try {
  const clientBundle = join(temporaryDirectory, "tool-service-client.cjs");
  await withTimeout(bundle({
    absWorkingDir: repositoryDirectory,
    entryPoints: [join(repositoryDirectory, "apps", "vscode-extension", "src", "tool-service-client.ts")],
    outfile: clientBundle,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    tsconfig: join(repositoryDirectory, "tsconfig.json"),
    external: ["node:*", ...builtinModules],
    logLevel: "silent",
  }), "temporary client bundle", 15_000);
  const { ToolServiceClient } = rootRequire(clientBundle);
  client = new ToolServiceClient({
    serviceEntry,
    nodeExecutable: process.execPath,
    compilerEntry,
    templateDirectory,
    dataDirectory,
    requestTimeoutMs: 15_000,
    onBuildEvent: (event) => {
      if (["succeeded", "failed", "cancelled"].includes(event.status)) terminalEvents.set(event.buildId, event);
    },
    onOutput: (message) => { outputTail = `${outputTail}${message}`.slice(-16_384); },
    onFailure: (message) => { serviceFailures.push(message); },
  });

  const createdRoot = join(temporaryDirectory, "created project");
  const createdWorkspace = await withTimeout(client.createProject(createdRoot), "project creation over IPC", 20_000);
  assert.equal(createdWorkspace.rootPath, createdRoot);
  assert.equal(await readFile(join(createdRoot, "app.js"), "utf8"), await readFile(join(baseTemplateDirectory, "app.js"), "utf8"));

  // A new root exercises project.open authorization, not the cached project.create session.
  const openedRoot = join(temporaryDirectory, "opened project with spaces");
  await rename(createdRoot, openedRoot);
  const workspace = await withTimeout(client.openProject(openedRoot), "opening a new root over IPC", 20_000);
  assert.equal(workspace.rootPath, openedRoot);
  assert.notEqual(workspace.workspaceId, createdWorkspace.workspaceId);
  const { buildId } = await withTimeout(client.startBuild(workspace.workspaceId), "build start over IPC", 20_000);
  const completedBuild = await waitForTerminalEvent(buildId);
  assert.equal(completedBuild.status, "succeeded", JSON.stringify({ diagnostics: completedBuild.diagnostics, serviceFailures, outputTail }));
  assert.equal(completedBuild.workspaceId, workspace.workspaceId);
  assert.ok(completedBuild.artifact, "A succeeded build must publish an artifact.");

  const artifact = completedBuild.artifact;
  assert.equal(artifact.buildId, buildId);
  assert.match(artifact.artifactDigest, /^[a-f0-9]{64}$/);
  assert.match(artifact.sourceDigest, /^[a-f0-9]{64}$/);
  assert.equal(artifact.outputPath, join(dataDirectory, "artifacts", artifact.artifactDigest));
  assert.equal(artifact.appId, templateProjectConfig.appid);
  const appConfig = JSON.parse(await readFile(join(artifact.outputPath, "main", "app-config.json"), "utf8"));
  assert.deepEqual(appConfig.app.pages, templateAppConfig.pages);
  assert.match(await readFile(join(artifact.outputPath, "main", "logic.js"), "utf8"), /app onLaunch===this\.globalData=/);
  assert.ok((await lstat(join(artifact.outputPath, entryScriptPath))).isFile());
  assert.deepEqual(JSON.parse(await readFile(join(dataDirectory, "active", `${workspace.workspaceId}.json`), "utf8")), artifact);
  assert.deepEqual(await readdir(join(dataDirectory, "staging")), []);
  const packagePath = join(temporaryDirectory, "mobile package.zip");
  await assert.rejects(client.exportMobilePackage(workspace.workspaceId, randomUUID(), packagePath, { versionCode: 1 }), /authorized for mobile export/);
  const mobilePackage = await withTimeout(client.exportMobilePackage(workspace.workspaceId, buildId, packagePath, { versionCode: 1, versionName: "0.1.0" }), "official artifact mobile ZIP export", 30_000);
  const packageContent = await readFile(packagePath);
  assert.equal(mobilePackage.buildId, buildId);
  assert.equal(mobilePackage.appId, artifact.appId);
  assert.equal(mobilePackage.artifactDigest, artifact.artifactDigest);
  assert.equal(mobilePackage.sha256, createHash("sha256").update(packageContent).digest("hex"));
  assert.equal(mobilePackage.bytes, packageContent.length);
  const entries = unzipSync(packageContent);
  assert.deepEqual(JSON.parse(Buffer.from(entries["config.json"]).toString("utf8")), {
    appId: artifact.appId, name: workspace.project.name, path: entryPage, versionCode: 1, versionName: "0.1.0",
  });
  for (const [entryPath, content] of Object.entries(entries)) {
    if (entryPath !== "config.json") assert.deepEqual(Buffer.from(content), await readFile(join(artifact.outputPath, entryPath)));
  }
  assert.ok(entries["main/logic.js"] && entries[entryScriptPath]);
  await assert.rejects(client.exportMobilePackage(workspace.workspaceId, buildId, packagePath, { versionCode: 2 }), /already exists/);
  assert.deepEqual(JSON.parse(await readFile(join(dataDirectory, "active", `${workspace.workspaceId}.json`), "utf8")), artifact);
  assert.ok(!(await readdir(temporaryDirectory)).some((entry) => entry.startsWith(".dimina-zip-")));
  assert.deepEqual(serviceFailures, []);
  summary = {
    success: true,
    node: process.versions.node,
    appId: artifact.appId,
    artifactDigest: artifact.artifactDigest,
    mobilePackageSha256: mobilePackage.sha256,
    mobilePackageBytes: mobilePackage.bytes,
    checks: ["ToolServiceClient private IPC", "fixed template creation", "new root authorization", "official DMCC build", "successful terminal event", "published artifact and manifest", "authorized mobile ZIP export", "native root config and artifact bytes", "ZIP SHA-256", "no overwrite or active artifact mutation"],
  };
} finally {
  try {
    if (client) await withTimeout(client.dispose(), "tool service shutdown", 10_000);
  } finally {
    await removeSmokeDirectory(temporaryDirectory);
  }
}

console.log(JSON.stringify(summary, null, 2));
