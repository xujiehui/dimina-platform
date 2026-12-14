import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, projectTemplateCatalogSchema } from "@dimina-studio/contracts";
import { WorkspaceService, listProjectTemplates, resolveProjectTemplateDirectory } from "@dimina-studio/tool-core";
import { runCli } from "../apps/cli/src/index.js";
import { ToolService } from "../apps/tool-service/src/service.js";

const templateDirectory = fileURLToPath(new URL("../templates/miniprogram/", import.meta.url));
const officialTemplateIds = ["base", "host-appearance", "mpx-demo", "subpackages", "taro-todo", "vant", "weui", "air-battle"];

async function prepareTemporaryDirectory(testContext: TestContext): Promise<string> {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "dimina-official-templates-"));
  testContext.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("all official examples create independent projects with their original entrypoints, resources and licenses", async (testContext) => {
  const temporaryDirectory = await prepareTemporaryDirectory(testContext);
  const catalog = await listProjectTemplates(templateDirectory);
  assert.equal(catalog.defaultTemplateId, "base");
  assert.deepEqual(catalog.templates.map((template) => template.id), officialTemplateIds);
  const workspaceService = new WorkspaceService();
  testContext.after(() => workspaceService.closeAll());
  for (const template of catalog.templates) {
    const sourceDirectory = await resolveProjectTemplateDirectory(templateDirectory, template.id);
    const workspace = await workspaceService.create(sourceDirectory, join(temporaryDirectory, template.id));
    const projectConfig = JSON.parse(await readFile(join(workspace.rootPath, "project.config.json"), "utf8"));
    assert.equal(projectConfig.compileType ?? "miniprogram", template.compileType);
    const entrypoint = template.compileType === "game" ? "game.js" : "app.js";
    assert.deepEqual(await readFile(join(workspace.rootPath, entrypoint)), await readFile(join(sourceDirectory, entrypoint)));
    assert.match(await readFile(join(workspace.rootPath, "LICENSE"), "utf8"), /Apache License/);
    await assert.rejects(access(join(workspace.rootPath, "project.private.config.json")));
  }
  assert.ok((await readdir(join(temporaryDirectory, "base/miniprogram_npm"))).length > 0);
  assert.ok((await readFile(join(temporaryDirectory, "air-battle/js/game.js"))).length > 0);
  const licenseDirectory = fileURLToPath(new URL("../scripts/template-licenses/", import.meta.url));
  const licenseManifest = JSON.parse(await readFile(join(licenseDirectory, "manifest.json"), "utf8")) as {
    artifacts: { source: string; sha256: string; destinations: string[] }[];
  };
  for (const artifact of licenseManifest.artifacts) {
    const sourceContents = await readFile(join(licenseDirectory, artifact.source));
    assert.equal(createHash("sha256").update(sourceContents).digest("hex"), artifact.sha256);
    for (const destination of artifact.destinations) {
      assert.deepEqual(await readFile(join(temporaryDirectory, destination)), sourceContents, `Created projects must retain ${destination}`);
    }
  }
  await assert.rejects(access(join(temporaryDirectory, "air-battle/app.json")));
  await writeFile(join(temporaryDirectory, "air-battle/game.js"), "// independent user project\n");
  assert.notEqual(await readFile(join(temporaryDirectory, "air-battle/game.js"), "utf8"), await readFile(join(templateDirectory, "air-battle/game.js"), "utf8"));
});

test("template selection defaults to base and rejects unknown identifiers and path traversal", async () => {
  assert.equal(await resolveProjectTemplateDirectory(templateDirectory), join(templateDirectory, "base"));
  for (const templateId of ["missing", "../base", "/tmp", "base/../../", "..\\base"]) {
    await assert.rejects(resolveProjectTemplateDirectory(templateDirectory, templateId), /Unknown project template/);
  }
});

test("CLI lists the official catalog and creates the default example or the selected game", async (testContext) => {
  const temporaryDirectory = await prepareTemporaryDirectory(testContext);
  const output: string[] = [];
  testContext.mock.method(console, "log", (message: string) => output.push(message));
  assert.equal(await runCli(["templates"]), 0);
  assert.deepEqual(JSON.parse(output[0]).templates.map((template: { id: string }) => template.id), officialTemplateIds);
  assert.equal(await runCli(["create", join(temporaryDirectory, "default")]), 0);
  assert.equal(await runCli(["create", join(temporaryDirectory, "game"), "--template", "air-battle"]), 0);
  assert.deepEqual(await readFile(join(temporaryDirectory, "default/app.js")), await readFile(join(templateDirectory, "base/app.js")));
  assert.deepEqual(await readFile(join(temporaryDirectory, "game/game.js")), await readFile(join(templateDirectory, "air-battle/game.js")));
  await assert.rejects(runCli(["create", join(temporaryDirectory, "default")]), /already exists/);
  await assert.rejects(runCli(["create", join(temporaryDirectory, "invalid"), "--template", "missing"]), /Unknown project template/);
  await assert.rejects(runCli(["create", join(temporaryDirectory, "invalid"), "--template"]), /Usage:/);
});

test("the tool service exposes only catalog templates and preserves game configuration on creation", async (testContext) => {
  const temporaryDirectory = await prepareTemporaryDirectory(testContext);
  const service = new ToolService({
    templateDirectory, dataDirectory: join(temporaryDirectory, "builds"),
    adapter: { async compile() { throw new Error("Project creation must not execute a compiler."); } }, onBuildEvent() {},
  });
  testContext.after(() => service.dispose());
  const catalogResponse = await service.handleRequest({ operation: "project.templates", protocolVersion: PROTOCOL_VERSION, requestId: randomUUID() });
  assert.ok(catalogResponse.kind === "response" && catalogResponse.success);
  assert.deepEqual(projectTemplateCatalogSchema.parse(catalogResponse.value).templates.map((template) => template.id), officialTemplateIds);
  const destinationPath = join(temporaryDirectory, "game");
  const gameResponse = await service.handleRequest({ operation: "project.create", templateId: "air-battle", destinationPath, protocolVersion: PROTOCOL_VERSION, requestId: randomUUID() });
  assert.ok(gameResponse.kind === "response" && gameResponse.success);
  assert.equal(JSON.parse(await readFile(join(destinationPath, "project.config.json"), "utf8")).compileType, "game");
  const invalidDestination = join(temporaryDirectory, "invalid");
  const invalidResponse = await service.handleRequest({ operation: "project.create", templateId: "missing", destinationPath: invalidDestination, protocolVersion: PROTOCOL_VERSION, requestId: randomUUID() });
  assert.ok(invalidResponse.kind === "response" && !invalidResponse.success);
  assert.equal(invalidResponse.error.code, "UNKNOWN_TEMPLATE");
  await assert.rejects(access(invalidDestination));
});
