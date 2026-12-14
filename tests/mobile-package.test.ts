import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { mobilePackageExportSchema, type CompilerInput } from "@dimina-studio/contracts";
import { toolServiceRequestSchema, type ToolServiceCommand } from "@dimina-studio/contracts/tool-service";
import { BuildManager, WorkspaceService, exportMobilePackage } from "@dimina-studio/tool-core";
import { removeOwnedDirectory } from "../packages/tool-core/src/filesystem.js";
import { ToolService } from "../apps/tool-service/src/service.js";

async function writeOutput(input: CompilerInput): Promise<void> {
  await mkdir(join(input.outputDirectory, "main"));
  await mkdir(join(input.outputDirectory, "subpackage"));
  await writeFile(join(input.outputDirectory, "main/app-config.json"), JSON.stringify({ app: { pages: ["pages/index/index"] } }));
  await writeFile(join(input.outputDirectory, "main/logic.js"), "console.log('mobile fixture');");
  await writeFile(join(input.outputDirectory, "main/pages_index_index.js"), "compiled page view");
  await writeFile(join(input.outputDirectory, "subpackage/image.bin"), Buffer.from([0, 1, 128, 255]));
}

async function prepareFixture(testContext: TestContext, extraOutput?: (input: CompilerInput) => Promise<void>) {
  const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-mobile-"));
  testContext.after(() => removeOwnedDirectory(temporaryDirectory));
  const projectDirectory = join(temporaryDirectory, "project with spaces");
  await mkdir(projectDirectory);
  await writeFile(join(projectDirectory, "studio.project.json"), JSON.stringify({ schemaVersion: 1, name: "Mobile fixture", miniAppId: "platform-id", sourceRoot: "." }));
  await writeFile(join(projectDirectory, "project.config.json"), JSON.stringify({ appid: "runtime-app" }));
  const workspaceService = new WorkspaceService();
  testContext.after(() => workspaceService.closeAll());
  const workspace = await workspaceService.open(projectDirectory);
  const dataDirectory = join(temporaryDirectory, "build data");
  const buildManager = new BuildManager({
    dataDirectory,
    adapter: { async compile(input) { await writeOutput(input); await extraOutput?.(input); return []; } },
  });
  testContext.after(() => buildManager.dispose());
  const result = await buildManager.start(workspace).result;
  assert.equal(result.status, "succeeded", JSON.stringify(result.diagnostics));
  assert.ok(result.artifact);
  return { temporaryDirectory, workspace, artifact: result.artifact, dataDirectory, packagePath: join(temporaryDirectory, "mobile.zip") };
}

test("mobile ZIP contains the complete checked artifact plus native root metadata, without changing the active build", async (testContext) => {
  const fixture = await prepareFixture(testContext);
  const activePath = join(fixture.dataDirectory, "active", `${fixture.workspace.workspaceId}.json`);
  const originalActive = await readFile(activePath);
  const exported = await exportMobilePackage(fixture.workspace, fixture.artifact, fixture.packagePath, { versionCode: 7, versionName: "0.7.0" });
  const packageContent = await readFile(fixture.packagePath);
  assert.equal(exported.appId, "runtime-app");
  assert.notEqual(exported.appId, fixture.workspace.project.miniAppId);
  assert.equal(exported.buildId, fixture.artifact.buildId);
  assert.equal(exported.artifactDigest, fixture.artifact.artifactDigest);
  assert.equal(exported.sha256, createHash("sha256").update(packageContent).digest("hex"));
  assert.equal(exported.bytes, packageContent.length);
  const entries = unzipSync(packageContent);
  assert.deepEqual(Object.keys(entries).sort(), ["config.json", "main/app-config.json", "main/logic.js", "main/pages_index_index.js", "subpackage/image.bin"]);
  assert.deepEqual(JSON.parse(Buffer.from(entries["config.json"]).toString("utf8")), {
    appId: "runtime-app", name: "Mobile fixture", path: "pages/index/index", versionCode: 7, versionName: "0.7.0",
  });
  for (const [entryPath, content] of Object.entries(entries)) {
    if (entryPath !== "config.json") assert.deepEqual(Buffer.from(content), await readFile(join(fixture.artifact.outputPath, entryPath)));
  }
  assert.deepEqual(await readFile(activePath), originalActive);
  await assert.rejects(lstat(join(fixture.artifact.outputPath, "config.json")), { code: "ENOENT" });
  const repeated = await exportMobilePackage(fixture.workspace, fixture.artifact, join(fixture.temporaryDirectory, "again.zip"), { versionCode: 7, versionName: "0.7.0" });
  assert.equal(repeated.sha256, exported.sha256);
  assert.ok(!(await readdir(fixture.temporaryDirectory)).some((entry) => entry.startsWith(".dimina-zip-")));
});

test("mobile export rejects tampered successful artifacts and conflicting native config", async (testContext) => {
  const fixture = await prepareFixture(testContext);
  await writeFile(join(fixture.artifact.outputPath, "main/logic.js"), "modified after success");
  await assert.rejects(exportMobilePackage(fixture.workspace, fixture.artifact, fixture.packagePath, { versionCode: 1 }), /artifact has been modified/);
  await assert.rejects(lstat(fixture.packagePath), { code: "ENOENT" });
  const conflicting = await prepareFixture(testContext, (input) => writeFile(join(input.outputDirectory, "config.json"), "{}"));
  await assert.rejects(exportMobilePackage(conflicting.workspace, conflicting.artifact, conflicting.packagePath, { versionCode: 1 }), /conflicting mobile package path/);
  const conflictingDirectory = await prepareFixture(testContext, async (input) => {
    await mkdir(join(input.outputDirectory, "config.json"));
    await writeFile(join(input.outputDirectory, "config.json/data.bin"), "cannot coexist with root config.json");
  });
  await assert.rejects(exportMobilePackage(conflictingDirectory.workspace, conflictingDirectory.artifact, conflictingDirectory.packagePath, { versionCode: 1 }), /conflicting mobile package path/);
});

test("mobile export refuses to guess an entry page absent from the compiled configuration", async (testContext) => {
  const fixture = await prepareFixture(testContext, (input) => writeFile(join(input.outputDirectory, "main/app-config.json"), "{}"));
  await assert.rejects(exportMobilePackage(fixture.workspace, fixture.artifact, fixture.packagePath, { versionCode: 1 }));
  await assert.rejects(lstat(fixture.packagePath), { code: "ENOENT" });
});

test("mobile ZIP export rejects source destinations, symlinks, existing files and invalid versions", async (testContext) => {
  const fixture = await prepareFixture(testContext);
  for (const destinationPath of ["relative.zip", join(fixture.temporaryDirectory, "not-a-zip"), join(fixture.workspace.rootPath, "source.zip"), join(fixture.artifact.outputPath, "nested.zip")]) {
    await assert.rejects(exportMobilePackage(fixture.workspace, fixture.artifact, destinationPath, { versionCode: 1 }), /destination|Export outside|source artifact/);
  }
  for (const versionCode of [-1, 1.5, 2_147_483_648, NaN]) {
    await assert.rejects(exportMobilePackage(fixture.workspace, fixture.artifact, fixture.packagePath, { versionCode }));
  }
  await writeFile(fixture.packagePath, "existing package");
  await assert.rejects(exportMobilePackage(fixture.workspace, fixture.artifact, fixture.packagePath, { versionCode: 1 }), /already exists/);
  assert.equal(await readFile(fixture.packagePath, "utf8"), "existing package");
  const linkedDirectory = join(fixture.temporaryDirectory, "linked directory");
  await symlink(fixture.workspace.rootPath, linkedDirectory, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(exportMobilePackage(fixture.workspace, fixture.artifact, join(linkedDirectory, "bad.zip"), { versionCode: 1 }), /without symbolic links/);
  await chmod(fixture.artifact.outputPath, 0o755);
  await symlink(fixture.packagePath, join(fixture.artifact.outputPath, "external.zip"), "file");
  await assert.rejects(exportMobilePackage(fixture.workspace, fixture.artifact, join(fixture.temporaryDirectory, "linked-artifact.zip"), { versionCode: 1 }), /Symbolic links are not allowed/);
});

test("competing exports publish one complete ZIP without overwrite or staging residue", async (testContext) => {
  const fixture = await prepareFixture(testContext);
  const outcomes = await Promise.allSettled([
    exportMobilePackage(fixture.workspace, fixture.artifact, fixture.packagePath, { versionCode: 1 }),
    exportMobilePackage(fixture.workspace, fixture.artifact, fixture.packagePath, { versionCode: 2 }),
  ]);
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
  const winner = outcomes.find((outcome) => outcome.status === "fulfilled");
  assert.ok(winner?.status === "fulfilled");
  const entries = unzipSync(await readFile(fixture.packagePath));
  assert.equal(JSON.parse(Buffer.from(entries["config.json"]).toString("utf8")).versionCode, winner.value.versionCode);
  assert.ok(!(await readdir(fixture.temporaryDirectory)).some((entry) => entry.startsWith(".dimina-zip-")));
});

test("an aborted mobile export creates no package", async (testContext) => {
  const fixture = await prepareFixture(testContext);
  const controller = new AbortController();
  controller.abort(new Error("export cancelled"));
  await assert.rejects(exportMobilePackage(fixture.workspace, fixture.artifact, fixture.packagePath, { versionCode: 0 }, controller.signal), /export cancelled/);
  await assert.rejects(lstat(fixture.packagePath), { code: "ENOENT" });
});

test("cancelling during ZIP creation stops writing and removes incomplete staging", { timeout: 10_000 }, async (testContext) => {
  const fixture = await prepareFixture(testContext, (input) => writeFile(join(input.outputDirectory, "subpackage/large.bin"), randomBytes(4 * 1024 * 1024)));
  const controller = new AbortController();
  const exporting = exportMobilePackage(fixture.workspace, fixture.artifact, fixture.packagePath, { versionCode: 1 }, controller.signal);
  const rejected = assert.rejects(exporting, /abort|cancel/i);
  const deadline = Date.now() + 5_000;
  let stagingCreated = false;
  while (Date.now() < deadline && !stagingCreated) {
    stagingCreated = (await readdir(fixture.temporaryDirectory)).some((entry) => entry.startsWith(".dimina-zip-"));
    if (!stagingCreated) await delay(1);
  }
  assert.equal(stagingCreated, true);
  controller.abort(new Error("cancel active ZIP creation"));
  await rejected;
  await assert.rejects(lstat(fixture.packagePath), { code: "ENOENT" });
  assert.ok(!(await readdir(fixture.temporaryDirectory)).some((entry) => entry.startsWith(".dimina-zip-")));
});

test("mobile export rejects an unprotected shared output directory", { skip: process.platform === "win32" }, async (testContext) => {
  const fixture = await prepareFixture(testContext);
  const sharedDirectory = join(fixture.temporaryDirectory, "shared");
  await mkdir(sharedDirectory);
  await chmod(sharedDirectory, 0o777);
  await assert.rejects(exportMobilePackage(fixture.workspace, fixture.artifact, join(sharedDirectory, "shared.zip"), { versionCode: 1 }), /unprotected shared directory/);
  assert.deepEqual(await readdir(sharedDirectory), []);
});

test("mobile export IPC authorizes successful build identities, preserves explicit last-success semantics, and cancels on shutdown", async (testContext) => {
  const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-mobile-service-"));
  testContext.after(() => removeOwnedDirectory(temporaryDirectory));
  let failBuild = false;
  let resolveBuild: (buildId: string) => void = () => undefined;
  const service = new ToolService({
    dataDirectory: join(temporaryDirectory, "data"),
    templateDirectory: fileURLToPath(new URL("../templates/miniprogram/base/", import.meta.url)),
    adapter: { async compile(input) {
      if (failBuild) throw new Error("expected build failure");
      await writeOutput(input);
      return [];
    } },
    onBuildEvent(event) {
      if (["succeeded", "failed", "cancelled"].includes(event.status)) resolveBuild(event.buildId);
    },
  });
  testContext.after(() => service.dispose());
  const request = (command: ToolServiceCommand) => service.handleRequest({ ...command, protocolVersion: 1, requestId: randomUUID() });
  const opened = await request({ operation: "project.create", destinationPath: join(temporaryDirectory, "project") });
  assert.ok(opened.kind === "response" && opened.success);
  const workspace = opened.value as { workspaceId: string };
  async function build(): Promise<string> {
    const completed = new Promise<string>((resolveValue) => { resolveBuild = resolveValue; });
    const started = await request({ operation: "build.start", workspaceId: workspace.workspaceId });
    assert.ok(started.kind === "response" && started.success);
    return completed;
  }
  const buildId = await build();
  const command = {
    operation: "artifact.export" as const, workspaceId: workspace.workspaceId, buildId,
    destinationPath: join(temporaryDirectory, "package.zip"), options: { versionCode: 1 },
  };
  for (const invalidCommand of [{ ...command, workspaceId: randomUUID() }, { ...command, buildId: randomUUID() }]) {
    const response = await request(invalidCommand);
    assert.ok(response.kind === "response" && !response.success);
  }
  const newerBuildId = await build();
  const stale = await request(command);
  assert.ok(stale.kind === "response" && !stale.success);
  failBuild = true;
  await build();
  const exported = await request({ ...command, buildId: newerBuildId });
  assert.ok(exported.kind === "response" && exported.success);
  assert.equal(mobilePackageExportSchema.parse(exported.value).buildId, newerBuildId);
  const pending = request({ ...command, buildId: newerBuildId, destinationPath: join(temporaryDirectory, "interrupted.zip") });
  const concurrent = await request({ ...command, buildId: newerBuildId, destinationPath: join(temporaryDirectory, "concurrent.zip") });
  assert.ok(concurrent.kind === "response" && !concurrent.success);
  await service.dispose();
  const interrupted = await pending;
  assert.ok(interrupted.kind === "response" && !interrupted.success);
  await assert.rejects(lstat(join(temporaryDirectory, "interrupted.zip")), { code: "ENOENT" });
  const envelope = { ...command, protocolVersion: 1, requestId: randomUUID() };
  for (const invalidRequest of [
    { ...envelope, outputPath: "/arbitrary/artifact" },
    { ...envelope, options: { versionCode: -1 } },
    { ...envelope, options: { versionCode: 1, appId: "forged" } },
  ]) assert.equal(toolServiceRequestSchema.safeParse(invalidRequest).success, false);
});
