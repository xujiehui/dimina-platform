import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const resourcesDirectory = process.argv[2];
assert.ok(resourcesDirectory, "Usage: node tests/package-smoke.mjs <packaged Resources directory>");
const packagedResources = resolve(resourcesDirectory);
const require = createRequire(import.meta.url);
const forgeRequire = createRequire(require.resolve("@electron-forge/cli/package.json"));
const coreRequire = createRequire(forgeRequire.resolve("@electron-forge/core"));
const packagerRequire = createRequire(coreRequire.resolve("@electron/packager"));
const asar = await import(pathToFileURL(packagerRequire.resolve("@electron/asar")).href);
const temporaryDirectory = await realpath(await mkdtemp(join(tmpdir(), "dimina-package-")));
let child;

async function removeFixture(directoryPath) {
  const status = await lstat(directoryPath);
  if (!status.isSymbolicLink()) {
    await chmod(directoryPath, status.isDirectory() ? 0o755 : 0o644);
    if (status.isDirectory()) {
      for (const filename of await readdir(directoryPath)) await removeFixture(join(directoryPath, filename));
    }
  }
  await rm(directoryPath, { recursive: true, force: true });
}

try {
  const extractedDirectory = join(temporaryDirectory, "extracted");
  await mkdir(extractedDirectory);
  asar.extractAll(join(packagedResources, "app.asar"), extractedDirectory);
  for (const assetPath of [
    "dist/main.cjs", "dist/preload.cjs", "dist/renderer/index.html", "dist/preview/index.html",
    "dist/preview/runtime/assets/service.js", "dist/preview/runtime/pageFrame.html",
    "dist/preview/runtime/provenance.json", "resources/templates/miniprogram/catalog.json", "resources/templates/miniprogram/base/studio.project.json",
  ]) assert.equal((await lstat(join(extractedDirectory, assetPath))).isFile(), true, assetPath);
  const projectDirectory = join(temporaryDirectory, "project with spaces");
  await cp(join(extractedDirectory, "resources/templates/miniprogram/base"), projectDirectory, { recursive: true });
  await assert.rejects(lstat(join(projectDirectory, ".dimina")), { code: "ENOENT" });
  const project = JSON.parse(await readFile(join(projectDirectory, "studio.project.json"), "utf8"));
  const projectConfig = JSON.parse(await readFile(join(projectDirectory, "project.config.json"), "utf8"));
  const toolchainDirectory = join(packagedResources, "toolchain");
  const nodeExecutable = join(toolchainDirectory, process.platform === "win32" ? "node.exe" : "node");
  const nodeVersion = (await promisify(execFile)(nodeExecutable, ["--version"], { env: {} })).stdout.trim();
  child = fork(join(toolchainDirectory, "compiler/utility.cjs"), [], {
    execPath: nodeExecutable, execArgv: [], cwd: projectDirectory,
    env: {
      SystemRoot: process.env.SystemRoot ?? "",
      DIMINA_COMPILER_ENTRY: join(toolchainDirectory, "compiler/node_modules/@dimina/compiler/dist/bin/index.js"),
      DIMINA_DATA_DIRECTORY: join(temporaryDirectory, "builds"),
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stderr = "";
  child.stdout.on("data", () => undefined);
  child.stderr.on("data", chunk => { stderr = `${stderr}${chunk}`.slice(-16000); });
  const artifact = await new Promise((resolveArtifact, reject) => {
    const timer = setTimeout(() => reject(new Error(`Packaged build timed out: ${stderr}`)), 60_000);
    child.once("error", reject);
    child.once("exit", code => { clearTimeout(timer); if (code !== 0) reject(new Error(`Packaged worker exited ${code}: ${stderr}`)); });
    child.on("message", message => {
      if (message.kind !== "event") return;
      if (message.event.status === "failed" || message.event.status === "cancelled") {
        clearTimeout(timer);
        reject(new Error(JSON.stringify(message.event.diagnostics)));
      }
      if (message.event.status === "succeeded") {
        clearTimeout(timer);
        resolveArtifact(message.event.artifact);
      }
    });
    child.send({ operation: "start", requestId: randomUUID(), workspace: { workspaceId: randomUUID(), rootPath: projectDirectory, project } });
  });
  assert.equal(artifact.appId, projectConfig.appid);
  assert.ok((await readFile(join(artifact.outputPath, "main/logic.js"), "utf8")).includes("app onLaunch===this.globalData="));
  await new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => reject(new Error("Packaged tool process did not stop")), 5000);
    child.once("exit", () => { clearTimeout(timer); resolveExit(); });
    child.send({ operation: "dispose" });
  });
  console.log(JSON.stringify({ success: true, node: nodeVersion, resourceSource: packagedResources, artifactDigest: artifact.artifactDigest, appId: artifact.appId, checks: ["ASAR assets", "bundled template", "bundled Node", "external tool process", "bundled official DMCC", "no inherited PATH or credentials"] }, null, 2));
} finally {
  if (child && child.exitCode === null) child.kill("SIGKILL");
  await removeFixture(temporaryDirectory);
}
