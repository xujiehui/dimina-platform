import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { unzipSync } from "fflate";

const [majorVersion, minorVersion, patchVersion] = process.versions.node.split(".").map(Number);
assert.ok(
  majorVersion > 22 || majorVersion === 22 && (minorVersion > 22 || minorVersion === 22 && patchVersion >= 3),
  `Mobile package smoke requires Node >=22.22.3; current version is ${process.versions.node}.`,
);

const executeFile = promisify(execFile);
const repositoryDirectory = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const cliEntry = join(repositoryDirectory, "apps", "cli", "dist", "main.mjs");
const templateDirectory = join(repositoryDirectory, "templates", "miniprogram", "base");
const templateProjectConfig = JSON.parse(await readFile(join(templateDirectory, "project.config.json"), "utf8"));
const templateAppConfig = JSON.parse(await readFile(join(templateDirectory, "app.json"), "utf8"));
const templateStudioConfig = JSON.parse(await readFile(join(templateDirectory, "studio.project.json"), "utf8"));
const entryPage = templateAppConfig.pages[0];
const entryScriptPath = `main/${entryPage.replaceAll("/", "_")}.js`;
assert.ok((await lstat(cliEntry)).isFile(), "Build the packaged ESM CLI first: pnpm build");

async function runPackagedCli(commandArguments, timeoutMs = 120_000) {
  try {
    return await executeFile(process.execPath, [cliEntry, ...commandArguments], {
      cwd: repositoryDirectory,
      encoding: "utf8",
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (error) {
    throw new Error(
      `Packaged CLI ${commandArguments[0]} failed (exit code: ${error.code ?? "unknown"}, signal: ${error.signal ?? "none"}).\nstdout:\n${error.stdout ?? ""}\nstderr:\n${error.stderr ?? ""}`,
      { cause: error },
    );
  }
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

const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina mobile-package smoke-"));
const dataDirectory = join(temporaryDirectory, "build data");
const packagePath = join(temporaryDirectory, "mobile package.zip");
let summary;

try {
  // Exercise the actual ESM bundle before building, including its bundled dependency imports.
  const helpResult = await runPackagedCli(["help"], 15_000);
  assert.match(helpResult.stdout, /Dimina Studio CLI/);
  assert.match(helpResult.stdout, /dimina-studio package/);

  const packageArguments = ["package", templateDirectory, "--destination", packagePath, "--output", dataDirectory];
  const packageResult = await runPackagedCli([...packageArguments, "--version-code", "0", "--version-name", "0.0.0"]);
  let packageOutput;
  try {
    packageOutput = JSON.parse(packageResult.stdout);
  } catch (error) {
    throw new Error(`Package stdout must be JSON.\nstdout:\n${packageResult.stdout}\nstderr:\n${packageResult.stderr}`, { cause: error });
  }
  const { buildResult, mobilePackage } = packageOutput;
  assert.ok(buildResult && mobilePackage, "Package stdout must contain buildResult and mobilePackage.");
  assert.equal(buildResult.status, "succeeded", JSON.stringify({ buildResult, stderr: packageResult.stderr }));
  assert.ok(buildResult.artifact, "An official DMCC build must publish an artifact.");
  const artifact = buildResult.artifact;
  assert.ok(artifact.buildId);
  assert.equal(artifact.buildId, buildResult.buildId);
  assert.equal(artifact.appId, templateProjectConfig.appid);
  assert.match(artifact.artifactDigest, /^[a-f0-9]{64}$/);
  assert.match(artifact.sourceDigest, /^[a-f0-9]{64}$/);
  assert.match(artifact.toolchainId, /^dimina-dmcc-/);
  assert.equal(artifact.outputPath, join(dataDirectory, "artifacts", artifact.artifactDigest));
  assert.equal(mobilePackage.buildId, artifact.buildId);
  assert.equal(mobilePackage.appId, artifact.appId);
  assert.equal(mobilePackage.artifactDigest, artifact.artifactDigest);
  assert.equal(mobilePackage.sourceDigest, artifact.sourceDigest);
  assert.equal(mobilePackage.toolchainId, artifact.toolchainId);
  assert.equal(mobilePackage.packagePath, packagePath);
  assert.equal(mobilePackage.versionCode, 0);
  assert.equal(mobilePackage.versionName, "0.0.0");

  const packageContent = await readFile(packagePath);
  const packageSha256 = createHash("sha256").update(packageContent).digest("hex");
  assert.ok(packageContent.length > 0);
  assert.equal(mobilePackage.sha256, packageSha256);
  assert.equal(mobilePackage.bytes, packageContent.length);

  // Decode with an independent ZIP implementation rather than the exporter's ZIP writer.
  const entries = unzipSync(packageContent);
  for (const entryPath of ["config.json", "main/app-config.json", "main/logic.js", entryScriptPath]) {
    assert.ok(entries[entryPath]?.length > 0, `The mobile ZIP must contain nonempty ${entryPath}.`);
  }
  assert.deepEqual(JSON.parse(Buffer.from(entries["config.json"]).toString("utf8")), {
    appId: templateProjectConfig.appid,
    name: templateStudioConfig.name,
    path: entryPage,
    versionCode: 0,
    versionName: "0.0.0",
  });
  const appConfig = JSON.parse(Buffer.from(entries["main/app-config.json"]).toString("utf8"));
  assert.deepEqual(appConfig.app.pages, templateAppConfig.pages);
  assert.match(Buffer.from(entries["main/logic.js"]).toString("utf8"), /app onLaunch===this\.globalData=/);
  for (const [entryPath, content] of Object.entries(entries)) {
    if (entryPath !== "config.json") assert.deepEqual(Buffer.from(content), await readFile(join(artifact.outputPath, entryPath)));
  }

  await assert.rejects(
    runPackagedCli([...packageArguments, "--version-code", "2", "--version-name", "0.0.2"]),
    (error) => {
      assert.equal(typeof error.cause?.code, "number", error.message);
      assert.notEqual(error.cause.code, 0, error.message);
      assert.match(error.cause.stderr, /already exists|not be overwritten/i, error.message);
      return true;
    },
  );
  assert.deepEqual(await readFile(packagePath), packageContent, "A rejected version-2 export must leave the original ZIP unchanged.");
  assert.ok(!(await readdir(temporaryDirectory)).some((entryName) => entryName.startsWith(".dimina-zip-")));
  summary = {
    success: true,
    node: process.versions.node,
    sha256: packageSha256,
    bytes: packageContent.length,
    checks: ["packaged ESM CLI help", "official DMCC build in temporary output", "package stdout JSON", "build and artifact identity", "independent ZIP decoding", "native root config and required main files", "artifact byte equality", "ZIP SHA-256 and byte count", "version code zero", "nonzero exit without ZIP overwrite", "export staging cleanup"],
  };
} finally {
  await removeSmokeDirectory(temporaryDirectory);
}

console.log(JSON.stringify(summary, null, 2));
