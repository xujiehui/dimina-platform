import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { WorkspaceError, WorkspaceService } from "@dimina-studio/tool-core";

const PROJECT_CONFIG = { schemaVersion: 1, name: "Workspace fixture", miniAppId: "fixture-app", sourceRoot: "." };

async function prepareProject(testContext: TestContext): Promise<{ temporaryDirectory: string; projectDirectory: string }> {
  const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-workspace-"));
  testContext.after(() => rm(temporaryDirectory, { recursive: true, force: true }));
  const projectDirectory = join(temporaryDirectory, "project");
  await mkdir(projectDirectory);
  await writeFile(join(projectDirectory, "studio.project.json"), JSON.stringify(PROJECT_CONFIG));
  await writeFile(join(projectDirectory, "app.js"), "const originalContent = 'unchanged';\n");
  return { temporaryDirectory, projectDirectory };
}

function hasWorkspaceCode(expectedCode: string): (error: unknown) => boolean {
  return (error) => error instanceof WorkspaceError && error.code === expectedCode;
}

test("workspace authorization and relative-path checks protect file access", async (testContext) => {
  const { projectDirectory } = await prepareProject(testContext);
  const workspaceService = new WorkspaceService();
  const workspace = await workspaceService.open(projectDirectory);
  assert.throws(() => workspaceService.get("not-authorized"), hasWorkspaceCode("UNAUTHORIZED_WORKSPACE"));
  await assert.rejects(workspaceService.listFiles("not-authorized"), hasWorkspaceCode("UNAUTHORIZED_WORKSPACE"));
  for (const invalidPath of ["../secret.txt", "/etc/passwd", "nested/../app.js", "nested\\app.js", "C:/app.js", "./app.js", "nested//app.js", "app.js\0"]) {
    await assert.rejects(workspaceService.readFile(workspace.workspaceId, invalidPath), hasWorkspaceCode("INVALID_PATH"));
    await assert.rejects(workspaceService.writeFile(workspace.workspaceId, invalidPath, "blocked", "0".repeat(64)), hasWorkspaceCode("INVALID_PATH"));
  }
  workspaceService.closeAll();
  await assert.rejects(workspaceService.readFile(workspace.workspaceId, "app.js"), hasWorkspaceCode("UNAUTHORIZED_WORKSPACE"));
});

test("file listing excludes build and dependency directories and denies direct access", async (testContext) => {
  const { projectDirectory } = await prepareProject(testContext);
  for (const ignoredDirectory of [".git", "node_modules", ".dimina", "dist", "out"]) {
    await mkdir(join(projectDirectory, ignoredDirectory));
    await writeFile(join(projectDirectory, ignoredDirectory, "hidden.txt"), "excluded");
  }
  const workspaceService = new WorkspaceService();
  const workspace = await workspaceService.open(projectDirectory);
  assert.deepEqual((await workspaceService.listFiles(workspace.workspaceId)).map((workspaceFile) => workspaceFile.path), ["app.js", "studio.project.json"]);
  await assert.rejects(workspaceService.readFile(workspace.workspaceId, ".git/hidden.txt"), hasWorkspaceCode("IGNORED_PATH"));
});

test("symbolic file and directory links are rejected, including links added after authorization", async (testContext) => {
  const { temporaryDirectory, projectDirectory } = await prepareProject(testContext);
  const outsideDirectory = join(temporaryDirectory, "outside");
  await mkdir(outsideDirectory);
  const outsideFile = join(outsideDirectory, "secret.txt");
  await writeFile(outsideFile, "do not change");
  const workspaceService = new WorkspaceService();
  const workspace = await workspaceService.open(projectDirectory);
  await symlink(outsideFile, join(projectDirectory, "linked.txt"));
  await assert.rejects(workspaceService.readFile(workspace.workspaceId, "linked.txt"), hasWorkspaceCode("SYMLINK_NOT_ALLOWED"));
  await assert.rejects(workspaceService.writeFile(workspace.workspaceId, "linked.txt", "attack", "0".repeat(64)), hasWorkspaceCode("SYMLINK_NOT_ALLOWED"));
  await assert.rejects(workspaceService.listFiles(workspace.workspaceId), hasWorkspaceCode("SYMLINK_NOT_ALLOWED"));
  await rm(join(projectDirectory, "linked.txt"));
  await symlink(outsideDirectory, join(projectDirectory, "linked-directory"), "dir");
  await assert.rejects(workspaceService.readFile(workspace.workspaceId, "linked-directory/secret.txt"), hasWorkspaceCode("SYMLINK_NOT_ALLOWED"));
  await assert.rejects(workspaceService.open(projectDirectory), hasWorkspaceCode("SYMLINK_NOT_ALLOWED"));
  await symlink(projectDirectory, join(temporaryDirectory, "project-link"), "dir");
  await assert.rejects(workspaceService.open(join(temporaryDirectory, "project-link")), hasWorkspaceCode("SYMLINK_NOT_ALLOWED"));
  assert.equal(await readFile(outsideFile, "utf8"), "do not change");
});

test("only bounded UTF-8 text files with supported extensions are editable", async (testContext) => {
  const { projectDirectory } = await prepareProject(testContext);
  await writeFile(join(projectDirectory, "invalid.txt"), Buffer.from([0xff, 0xfe]));
  await writeFile(join(projectDirectory, "nul.txt"), "before\0after");
  await writeFile(join(projectDirectory, "asset.png"), "not an editable format");
  await writeFile(join(projectDirectory, "large.txt"), "x".repeat(2_000_001));
  await mkdir(join(projectDirectory, "directory.json"));
  const workspaceService = new WorkspaceService();
  const workspace = await workspaceService.open(projectDirectory);
  await assert.rejects(workspaceService.readFile(workspace.workspaceId, "invalid.txt"), hasWorkspaceCode("NOT_UTF8_TEXT"));
  await assert.rejects(workspaceService.readFile(workspace.workspaceId, "nul.txt"), hasWorkspaceCode("NOT_UTF8_TEXT"));
  await assert.rejects(workspaceService.readFile(workspace.workspaceId, "asset.png"), hasWorkspaceCode("UNSUPPORTED_FILE_TYPE"));
  await assert.rejects(workspaceService.readFile(workspace.workspaceId, "large.txt"), hasWorkspaceCode("FILE_TOO_LARGE"));
  await assert.rejects(workspaceService.readFile(workspace.workspaceId, "directory.json"), hasWorkspaceCode("NOT_A_REGULAR_FILE"));
  const originalFile = await workspaceService.readFile(workspace.workspaceId, "app.js");
  await assert.rejects(workspaceService.writeFile(workspace.workspaceId, "app.js", "x".repeat(2_000_001), originalFile.digest), hasWorkspaceCode("FILE_TOO_LARGE"));
  await assert.rejects(workspaceService.writeFile(workspace.workspaceId, "app.js", "\ud800", originalFile.digest), hasWorkspaceCode("NOT_UTF8_TEXT"));
});

test("SHA-256 conflict checks serialize concurrent saves and do not truncate failed writes", async (testContext) => {
  const { projectDirectory } = await prepareProject(testContext);
  const workspaceService = new WorkspaceService();
  const workspace = await workspaceService.open(projectDirectory);
  const originalFile = await workspaceService.readFile(workspace.workspaceId, "app.js");
  assert.equal(originalFile.digest, createHash("sha256").update(originalFile.content).digest("hex"));
  const writeResults = await Promise.allSettled([
    workspaceService.writeFile(workspace.workspaceId, "app.js", "first", originalFile.digest),
    workspaceService.writeFile(workspace.workspaceId, "app.js", "second", originalFile.digest),
  ]);
  assert.equal(writeResults.filter((writeResult) => writeResult.status === "fulfilled").length, 1);
  const failedWrite = writeResults.find((writeResult) => writeResult.status === "rejected");
  assert.ok(failedWrite && failedWrite.status === "rejected" && hasWorkspaceCode("FILE_CONFLICT")(failedWrite.reason));
  assert.equal(await readFile(join(projectDirectory, "app.js"), "utf8"), "first");
  await writeFile(join(projectDirectory, "app.js"), "external update");
  await assert.rejects(workspaceService.writeFile(workspace.workspaceId, "app.js", "stale", originalFile.digest), hasWorkspaceCode("FILE_CONFLICT"));
  assert.equal(await readFile(join(projectDirectory, "app.js"), "utf8"), "external update");
});

test("template creation supports spaces and Unicode without overwriting existing targets", async (testContext) => {
  const { temporaryDirectory, projectDirectory } = await prepareProject(testContext);
  const workspaceService = new WorkspaceService();
  const destinationDirectory = join(temporaryDirectory, "new project \u4e2d\u6587");
  const createdWorkspace = await workspaceService.create(projectDirectory, destinationDirectory);
  assert.equal(createdWorkspace.rootPath, destinationDirectory);
  assert.equal((await workspaceService.readFile(createdWorkspace.workspaceId, "app.js")).content, "const originalContent = 'unchanged';\n");
  await assert.rejects(workspaceService.create(projectDirectory, destinationDirectory), hasWorkspaceCode("DESTINATION_EXISTS"));
  const existingFile = join(temporaryDirectory, "existing-file");
  await writeFile(existingFile, "keep this");
  await assert.rejects(workspaceService.create(projectDirectory, existingFile), hasWorkspaceCode("DESTINATION_EXISTS"));
  assert.equal(await readFile(existingFile, "utf8"), "keep this");
  await symlink(join(projectDirectory, "app.js"), join(projectDirectory, "linked.js"));
  const rejectedDestination = join(temporaryDirectory, "rejected");
  await assert.rejects(workspaceService.create(projectDirectory, rejectedDestination), hasWorkspaceCode("SYMLINK_NOT_ALLOWED"));
  await assert.rejects(lstat(rejectedDestination), { code: "ENOENT" });
});

test("project configuration is schema-checked and non-root sourceRoot is rejected clearly", async (testContext) => {
  const { projectDirectory } = await prepareProject(testContext);
  const workspaceService = new WorkspaceService();
  await writeFile(join(projectDirectory, "studio.project.json"), JSON.stringify({ ...PROJECT_CONFIG, sourceRoot: "../outside" }));
  await assert.rejects(workspaceService.open(projectDirectory), hasWorkspaceCode("UNSUPPORTED_SOURCE_ROOT"));
  await writeFile(join(projectDirectory, "studio.project.json"), JSON.stringify({ ...PROJECT_CONFIG, unexpected: true }));
  await assert.rejects(workspaceService.open(projectDirectory), hasWorkspaceCode("INVALID_PROJECT_CONFIG"));
  await writeFile(join(projectDirectory, "studio.project.json"), JSON.stringify(PROJECT_CONFIG));
  const workspace = await workspaceService.open(projectDirectory);
  const originalConfig = await workspaceService.readFile(workspace.workspaceId, "studio.project.json");
  await assert.rejects(workspaceService.writeFile(workspace.workspaceId, "studio.project.json", "{}", originalConfig.digest), hasWorkspaceCode("INVALID_PROJECT_CONFIG"));
  assert.equal((await workspaceService.readFile(workspace.workspaceId, "studio.project.json")).digest, originalConfig.digest);
});

test("workspace byte limits reject oversized individual assets and aggregate size", async (testContext) => {
  const { projectDirectory } = await prepareProject(testContext);
  const workspaceService = new WorkspaceService();
  const oversizedAsset = join(projectDirectory, "oversized.bin");
  await writeFile(oversizedAsset, "");
  await truncate(oversizedAsset, 32 * 1024 * 1024 + 1);
  await assert.rejects(workspaceService.open(projectDirectory), hasWorkspaceCode("WORKSPACE_LIMIT"));
  await rm(oversizedAsset);
  for (let assetIndex = 0; assetIndex < 5; assetIndex += 1) {
    const assetPath = join(projectDirectory, `asset-${assetIndex}.bin`);
    await writeFile(assetPath, "");
    await truncate(assetPath, 32 * 1024 * 1024);
  }
  await assert.rejects(workspaceService.open(projectDirectory), hasWorkspaceCode("WORKSPACE_LIMIT"));
});
