import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parsePublishOptions, publishNpmPackages, releasePackages } from "../scripts/publish-npm.mjs";

async function prepareFixture(testContext, { dirty = false, failPackage, registryError = "E404", existingVersion = false } = {}) {
  const rootDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-npm-publish-"));
  testContext.after(() => rm(rootDirectory, { recursive: true, force: true }));
  testContext.mock.method(console, "log", () => undefined);
  const commands = [];
  for (const releasePackage of releasePackages) {
    const packageDirectory = join(rootDirectory, releasePackage.directory);
    await mkdir(packageDirectory, { recursive: true });
    await writeFile(join(packageDirectory, "package.json"), JSON.stringify({
      name: releasePackage.name, version: "0.1.0",
      publishConfig: { access: "public", registry: "https://registry.npmjs.org/", tag: "next" },
      scripts: releasePackage.name === "react-native-dimina" ? { codegen: "fixture" } : {},
    }));
  }
  function runCommand(command, commandArguments, options) {
    commands.push({ command, arguments: commandArguments, cwd: options.cwd });
    if (command === "git") return { status: 0, stdout: dirty ? " M package.json\n" : "", stderr: "" };
    if (commandArguments[0] === "test" && options.cwd.endsWith(failPackage ?? "not-a-package")) return { status: 1, stdout: "", stderr: "" };
    if (commandArguments[0] === "view") return existingVersion
      ? { status: 0, stdout: '"0.1.0"', stderr: "" }
      : { status: 1, stdout: JSON.stringify({ error: { code: registryError } }), stderr: "" };
    if (commandArguments[0] === "pack") {
      const releasePackage = releasePackages.find((candidate) => join(rootDirectory, candidate.directory) === options.cwd);
      const filename = `${releasePackage.name}-0.1.0.tgz`;
      const content = Buffer.from(`immutable tarball fixture: ${releasePackage.name}`);
      const outputDirectory = commandArguments[commandArguments.indexOf("--pack-destination") + 1];
      writeFileSync(join(outputDirectory, filename), content);
      return { status: 0, stderr: "", stdout: JSON.stringify([{
        name: releasePackage.name, version: "0.1.0", filename,
        integrity: `sha512-${createHash("sha512").update(content).digest("base64")}`,
        files: ["package.json", "LICENSE", "README.md", ...releasePackage.requiredFiles].map((path) => ({ path })),
      }]) };
    }
    return { status: 0, stdout: "", stderr: "" };
  }
  return { rootDirectory, runCommand, commands };
}

function getUploads(commands) {
  return commands.filter((command) => command.arguments[0] === "publish" && !command.arguments.includes("--dry-run"));
}

test("release arguments default to next dry-run and never admit internal packages or ambiguous modes", () => {
  assert.deepEqual(parsePublishOptions([]), { publish: false, tag: "next", packageNames: [], help: false });
  for (const argumentsList of [
    ["--publish", "--dry-run"], ["--package", "@dimina-studio/cli"], ["--package", "../expo"],
    ["--tag"], ["--tag", "next", "--tag", "latest"], ["--registry", "https://other.example"],
  ]) assert.throws(() => parsePublishOptions(argumentsList));
});

test("default execution only preflights archives and never authenticates or uploads", async (testContext) => {
  const fixture = await prepareFixture(testContext);
  const result = await publishNpmPackages(parsePublishOptions([]), fixture);
  assert.equal(result.published, false);
  assert.equal(getUploads(fixture.commands).length, 0);
  assert.ok(!fixture.commands.some((command) => ["whoami", "view"].includes(command.arguments[0])));
  const dryRuns = fixture.commands.filter((command) => command.arguments[0] === "publish");
  assert.equal(dryRuns.length, 3);
  assert.ok(dryRuns.every((command) => command.arguments.includes("--dry-run") && command.arguments.includes("--ignore-scripts")));
});

test("explicit publication checks the entire batch first and uploads in dependency order", async (testContext) => {
  const fixture = await prepareFixture(testContext);
  const options = parsePublishOptions(["--publish", "--tag", "latest", "--package", "dimina-wechat-navigation", "--package", "react-native-dimina"]);
  await publishNpmPackages(options, fixture);
  const uploads = getUploads(fixture.commands);
  assert.deepEqual(uploads.map((command) => command.cwd), releasePackages.filter((releasePackage) => options.packageNames.includes(releasePackage.name))
    .map((releasePackage) => join(fixture.rootDirectory, releasePackage.directory)));
  assert.ok(uploads.every((command) => command.arguments.includes("latest") && command.arguments.includes("https://registry.npmjs.org/")));
  const firstUploadIndex = fixture.commands.indexOf(uploads[0]);
  assert.ok(fixture.commands.every((command, index) => !["pack", "test", "view", "whoami"].includes(command.arguments[0]) || index < firstUploadIndex));
});

test("a late package check failure cannot upload an earlier successful package", async (testContext) => {
  const fixture = await prepareFixture(testContext, { failPackage: "wechat-navigation" });
  await assert.rejects(publishNpmPackages(parsePublishOptions(["--publish"]), fixture), /failed/);
  assert.equal(getUploads(fixture.commands).length, 0);
});

test("dirty worktrees, existing versions and registry permission failures stop before upload", async (testContext) => {
  for (const settings of [{ dirty: true }, { existingVersion: true }, { registryError: "E403" }]) {
    const fixture = await prepareFixture(testContext, settings);
    await assert.rejects(publishNpmPackages(parsePublishOptions(["--publish"]), fixture), /clean Git|already exists|Cannot verify/);
    assert.equal(getUploads(fixture.commands).length, 0);
    if (settings.dirty) assert.equal(fixture.commands.length, 1);
  }
});
