import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { unzipSync } from "fflate";
import type { Artifact, Workspace } from "@dimina-studio/contracts";
import { DiminaCompilerAdapter, resolveCompilerEntry } from "@dimina-studio/dimina-adapter";
import { BuildManager, WorkspaceService, exportMobilePackage, listProjectTemplates, resolveProjectTemplateDirectory } from "@dimina-studio/tool-core";
import { removeOwnedDirectory } from "../packages/tool-core/src/filesystem.js";
import { PreviewServer } from "../apps/tool-service/src/preview-server.js";

const argumentsList = process.argv.slice(2);
if (argumentsList.length > 1 || argumentsList.length === 1 && argumentsList[0] !== "--serve-game") {
  throw new Error("Usage: tsx tests/project-templates-smoke.ts [--serve-game]");
}
const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-template-compilation-"));
const templateDirectory = resolve("templates/miniprogram");
const workspaceService = new WorkspaceService();
const buildManager = new BuildManager({
  adapter: new DiminaCompilerAdapter({ nodeExecutable: process.execPath, compilerEntry: resolveCompilerEntry(import.meta.url) }),
  dataDirectory: join(temporaryDirectory, "builds"),
});
let gameArtifact: Artifact | undefined;
let gameWorkspace: Workspace | undefined;
let previewServer: PreviewServer | undefined;

try {
  await mkdir(join(temporaryDirectory, "projects"));
  const catalog = await listProjectTemplates(templateDirectory);
  const results = [];
  for (const template of catalog.templates) {
    console.log(`Compiling official template: ${template.id}`);
    const sourceDirectory = await resolveProjectTemplateDirectory(templateDirectory, template.id);
    const workspace = await workspaceService.create(sourceDirectory, join(temporaryDirectory, "projects", template.id));
    const result = await buildManager.start(workspace).result;
    results.push({ templateId: template.id, compileType: template.compileType, status: result.status, diagnostics: result.diagnostics });
    if (template.compileType === "game" && result.artifact) {
      const compiledConfig = JSON.parse(await readFile(join(result.artifact.outputPath, "main/app-config.json"), "utf8"));
      assert.equal(compiledConfig.app.runtimeType, "game");
      assert.equal(compiledConfig.app.entryPagePath, "game");
      gameArtifact = result.artifact;
      gameWorkspace = workspace;
    }
    console.log(`${template.id}: ${result.status}`);
  }
  assert.ok(gameArtifact && gameWorkspace, "The real official compiler must produce a playable game artifact.");
  const packagePath = join(temporaryDirectory, "air-battle.zip");
  await exportMobilePackage(gameWorkspace, gameArtifact, packagePath, { versionCode: 1, versionName: "0.1.0" });
  const packageEntries = unzipSync(await readFile(packagePath));
  assert.equal(JSON.parse(Buffer.from(packageEntries["config.json"]).toString("utf8")).path, "game");
  assert.equal(JSON.parse(Buffer.from(packageEntries["main/app-config.json"]).toString("utf8")).app.runtimeType, "game");
  assert.ok(packageEntries["main/logic.js"].length > 0);
  console.log(JSON.stringify({ results, gamePackageVerified: true }, null, 2));
  if (results.some((result) => result.status !== "succeeded")) process.exitCode = 1;

  if (argumentsList[0] === "--serve-game") {
    previewServer = new PreviewServer({ previewDirectory: resolve("apps/vscode-extension/dist/preview"), workspace: gameWorkspace, artifact: gameArtifact });
    const previewSession = await previewServer.start();
    console.log(JSON.stringify({ gamePreviewUrl: previewSession.url, expiresInSeconds: 600 }));
    await new Promise<void>((resolveStopped) => {
      const timeout = setTimeout(stopPreview, 600_000);
      function stopPreview(): void {
        clearTimeout(timeout);
        process.off("SIGINT", stopPreview);
        process.off("SIGTERM", stopPreview);
        resolveStopped();
      }
      process.once("SIGINT", stopPreview);
      process.once("SIGTERM", stopPreview);
    });
  }
} finally {
  await previewServer?.close();
  await buildManager.dispose();
  workspaceService.closeAll();
  await removeOwnedDirectory(temporaryDirectory);
}
