import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm } from "node:fs/promises";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";
import { unzipSync } from "fflate";

const repositoryDirectory = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const argumentsList = process.argv.slice(2);
if (argumentsList.length && (argumentsList.length !== 2 || argumentsList[0] !== "--payload" || !argumentsList[1])) {
  throw new Error("Usage: node tests/code-oss-runtime-smoke.mjs [--payload assembled-extension-directory]");
}
const originalPayloadDirectory = await realpath(resolve(repositoryDirectory, argumentsList[1] ?? ".cache/code-oss/dimina-extension"));
assert.ok((await lstat(join(originalPayloadDirectory, "dimina-runtime.json"))).isFile(), "Assemble the Code - OSS built-in extension first.");

function isInside(directoryPath, filePath) {
  const relativePath = relative(directoryPath, filePath);
  return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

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

async function assertSelfContainedLinks(payloadDirectory) {
  async function visit(directoryPath) {
    for (const entry of await readdir(directoryPath, { withFileTypes: true })) {
      const entryPath = join(directoryPath, entry.name);
      if (entry.isSymbolicLink()) {
        const linkTarget = await readlink(entryPath);
        assert.ok(!isAbsolute(linkTarget) && !win32.isAbsolute(linkTarget), `Absolute dependency symlink: ${entryPath}`);
        assert.ok(isInside(payloadDirectory, await realpath(entryPath)), `Dependency symlink leaves the copied payload: ${entryPath}`);
      } else if (entry.isDirectory()) await visit(entryPath);
    }
  }
  await visit(payloadDirectory);
}

const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina code-oss runtime smoke-"));
const dataDirectory = join(temporaryDirectory, "build data");
const terminalEvents = new Map();
const serviceFailures = [];
const originalPath = process.env.PATH;
let client;
let outputTail = "";
let summary;

async function waitForTerminalEvent(buildId) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const terminalEvent = terminalEvents.get(buildId);
    if (terminalEvent) return terminalEvent;
    if (serviceFailures.length) throw new Error(`Bundled tool service failed: ${serviceFailures.join("; ")}\n${outputTail}`);
    await delay(25);
  }
  throw new Error(`Build ${buildId} did not reach a terminal state within 90 seconds.\n${outputTail}`);
}

try {
  const copyDirectory = join(temporaryDirectory, "first payload location");
  const payloadDirectory = join(temporaryDirectory, "moved built-in extension with spaces");
  await cp(originalPayloadDirectory, copyDirectory, { recursive: true, dereference: false, verbatimSymlinks: true });
  await rename(copyDirectory, payloadDirectory);
  assert.ok(!isInside(repositoryDirectory, payloadDirectory));
  await assertSelfContainedLinks(payloadDirectory);

  // Only the IPC client and resource resolver are built from source. Runtime service,
  // compiler, TypeScript, Node and template must all come from the moved payload.
  const clientBundle = join(temporaryDirectory, "smoke-client.cjs");
  await withTimeout(bundle({
    absWorkingDir: repositoryDirectory,
    stdin: {
      contents: `export { ToolServiceClient } from "./apps/vscode-extension/src/tool-service-client.ts";\nexport { resolveDiminaResources } from "./apps/vscode-extension/src/resources.ts";`,
      resolveDir: repositoryDirectory, sourcefile: "code-oss-smoke-client.ts", loader: "ts",
    },
    outfile: clientBundle,
    bundle: true, platform: "node", format: "cjs", target: "node22",
    tsconfig: join(repositoryDirectory, "tsconfig.json"),
    external: ["node:*", ...builtinModules], logLevel: "silent",
  }), "temporary standalone client bundle", 15_000);
  const { ToolServiceClient, resolveDiminaResources } = createRequire(import.meta.url)(clientBundle);
  const resources = resolveDiminaResources({ extensionPath: payloadDirectory });
  assert.equal(resources.source, "bundled");
  for (const resourcePath of [resources.nodeExecutable, resources.serviceEntry, resources.compilerEntry, resources.templateDirectory]) {
    assert.ok(isInside(payloadDirectory, resourcePath), `Resource is outside the moved payload: ${resourcePath}`);
    assert.ok(!isInside(repositoryDirectory, resourcePath), `Runtime resource still references the source repository: ${resourcePath}`);
  }
  const compilerDirectory = join(payloadDirectory, "runtime/compiler");
  const deployedRequire = createRequire(join(compilerDirectory, "package.json"));
  for (const packageName of ["@dimina/compiler", "typescript"]) {
    assert.ok(isInside(compilerDirectory, await realpath(deployedRequire.resolve(packageName))), `${packageName} must resolve inside the copied production deployment.`);
  }
  assert.equal(resources.serviceEntry, join(compilerDirectory, "tool-service.cjs"));
  for (const bundlePath of [resources.serviceEntry, join(payloadDirectory, "dist/extension.cjs")]) {
    assert.ok(!(await readFile(bundlePath, "utf8")).includes(repositoryDirectory), `Runtime bundle embeds the source repository path: ${bundlePath}`);
  }
  const extensionManifest = JSON.parse(await readFile(join(payloadDirectory, "package.json"), "utf8"));
  assert.equal(extensionManifest.publisher, "dimina-local");
  assert.equal(extensionManifest.private, true);
  assert.equal(extensionManifest.license, "MIT");
  const repositoryLicense = await readFile(join(repositoryDirectory, "LICENSE"), "utf8");
  assert.equal(await readFile(join(payloadDirectory, "LICENSE"), "utf8"), repositoryLicense);
  const defaultTemplateDirectory = join(resources.templateDirectory, "base");
  const upstreamLicense = await readFile(join(repositoryDirectory, "templates/miniprogram/base/LICENSE"), "utf8");
  assert.equal(await readFile(join(defaultTemplateDirectory, "LICENSE"), "utf8"), upstreamLicense);
  const templateSource = JSON.parse(await readFile(join(payloadDirectory, "runtime/templates/SOURCE.json"), "utf8"));
  assert.equal(templateSource.license, "Apache-2.0");
  const distributionWarning = await readFile(join(payloadDirectory, "DISTRIBUTION_WARNING.txt"), "utf8");
  assert.match(distributionWarning, /internal technical validation/i);
  assert.match(distributionWarning, /third-party components retain their original licenses/);

  await mkdir(dataDirectory);
  process.env.PATH = "";
  const runtimeEnvironment = { PATH: "" };
  for (const variableName of ["SYSTEMROOT", "SystemRoot", "WINDIR", "TMPDIR", "TMP", "TEMP"]) {
    if (process.env[variableName] !== undefined) runtimeEnvironment[variableName] = process.env[variableName];
  }
  const runtimeIdentity = JSON.parse(execFileSync(resources.nodeExecutable, ["-p", "JSON.stringify({nodeVersion:process.versions.node,platform:process.platform,arch:process.arch})"], {
    encoding: "utf8", env: runtimeEnvironment, timeout: 15_000, windowsHide: true,
  }));
  assert.deepEqual(runtimeIdentity, { nodeVersion: "22.23.5", platform: process.platform, arch: process.arch });
  client = new ToolServiceClient({
    nodeExecutable: resources.nodeExecutable,
    compilerEntry: resources.compilerEntry,
    serviceEntry: resources.serviceEntry,
    templateDirectory: resources.templateDirectory,
    dataDirectory, requestTimeoutMs: 15_000,
    onBuildEvent: (event) => {
      if (["succeeded", "failed", "cancelled"].includes(event.status)) terminalEvents.set(event.buildId, event);
    },
    onOutput: (message) => { outputTail = `${outputTail}${message}`.slice(-16_384); },
    onFailure: (message) => { serviceFailures.push(message); },
  });
  const templateCatalog = await client.listProjectTemplates();
  assert.equal(templateCatalog.defaultTemplateId, "base");
  assert.equal(templateCatalog.templates.length, 8);
  const createdRoot = join(temporaryDirectory, "new project");
  const createdWorkspace = await withTimeout(client.createProject(createdRoot), "project creation using the bundled template", 20_000);
  assert.equal(createdWorkspace.rootPath, createdRoot);
  assert.equal(await readFile(join(createdRoot, "app.js"), "utf8"), await readFile(join(defaultTemplateDirectory, "app.js"), "utf8"));
  assert.equal(await readFile(join(createdRoot, "LICENSE"), "utf8"), upstreamLicense);
  const sourceProjectConfig = JSON.parse(await readFile(join(createdRoot, "project.config.json"), "utf8"));
  const sourceAppConfig = JSON.parse(await readFile(join(createdRoot, "app.json"), "utf8"));
  const openedRoot = join(temporaryDirectory, "moved project with spaces");
  await rename(createdRoot, openedRoot);
  const workspace = await withTimeout(client.openProject(openedRoot), "opening the moved project", 20_000);
  assert.equal(workspace.rootPath, openedRoot);
  const { buildId } = await withTimeout(client.startBuild(workspace.workspaceId), "bundled DMCC build start", 20_000);
  const completedBuild = await waitForTerminalEvent(buildId);
  assert.equal(completedBuild.status, "succeeded", JSON.stringify({ diagnostics: completedBuild.diagnostics, serviceFailures, outputTail }));
  assert.equal(completedBuild.workspaceId, workspace.workspaceId);
  assert.ok(completedBuild.artifact, "The real DMCC build must publish an artifact.");
  const artifact = completedBuild.artifact;
  assert.equal(artifact.buildId, buildId);
  assert.match(artifact.artifactDigest, /^[a-f0-9]{64}$/);
  assert.match(artifact.sourceDigest, /^[a-f0-9]{64}$/);
  assert.equal(artifact.outputPath, join(dataDirectory, "artifacts", artifact.artifactDigest));
  assert.equal(artifact.appId, sourceProjectConfig.appid);
  const appConfiguration = JSON.parse(await readFile(join(artifact.outputPath, "main/app-config.json"), "utf8"));
  assert.deepEqual(appConfiguration.app.pages, sourceAppConfig.pages);
  assert.ok((await readFile(join(artifact.outputPath, "main/logic.js"))).length > 0);
  assert.ok((await lstat(join(artifact.outputPath, "main", `${sourceAppConfig.pages[0].replaceAll("/", "_")}.js`))).isFile());
  assert.deepEqual(JSON.parse(await readFile(join(dataDirectory, "active", `${workspace.workspaceId}.json`), "utf8")), artifact);
  assert.deepEqual(await readdir(join(dataDirectory, "staging")), []);
  const packagePath = join(temporaryDirectory, "bundled mobile package.zip");
  const mobilePackage = await client.exportMobilePackage(workspace.workspaceId, buildId, packagePath, { versionCode: 1 });
  const packageContent = await readFile(packagePath);
  assert.equal(mobilePackage.sha256, createHash("sha256").update(packageContent).digest("hex"));
  assert.equal(mobilePackage.bytes, packageContent.length);
  assert.equal(mobilePackage.buildId, buildId);
  const packageEntries = unzipSync(packageContent);
  const rootConfig = JSON.parse(Buffer.from(packageEntries["config.json"]).toString("utf8"));
  assert.equal(rootConfig.appId, artifact.appId);
  assert.equal(rootConfig.versionCode, 1);
  assert.equal(rootConfig.path, appConfiguration.app.entryPagePath ?? sourceAppConfig.pages[0]);
  assert.deepEqual(Buffer.from(packageEntries["main/logic.js"]), await readFile(join(artifact.outputPath, "main/logic.js")));
  assert.deepEqual(serviceFailures, []);
  summary = {
    success: true, ...runtimeIdentity,
    compilerVersion: resources.manifest.compilerVersion,
    typescriptVersion: resources.manifest.typescriptVersion,
    artifactDigest: artifact.artifactDigest,
    mobilePackageSha256: mobilePackage.sha256,
    checks: ["copied and moved payload outside repository", "relative in-payload dependency links", "MIT product license and Apache-2.0 template licenses retained", "private publication guard and internal distribution warning", "empty PATH", "bundled Node and private IPC service", "bundled TypeScript and official DMCC production dependencies", "eight official templates and default base creation", "real published compiler artifact", "self-contained mobile ZIP export with empty PATH"],
  };
} finally {
  try { if (client) await withTimeout(client.dispose(), "bundled tool service shutdown", 10_000); }
  finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await removeSmokeDirectory(temporaryDirectory);
  }
}

console.log(JSON.stringify(summary, null, 2));
