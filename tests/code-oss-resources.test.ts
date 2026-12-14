import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveDiminaResources, resolveDiminaStorageDirectory, type DiminaRuntimeManifest } from "../apps/vscode-extension/src/resources.js";

test("local profile storage accepts the native userdata wrapper but rejects remote and virtual paths", async () => {
  const profilePath = join(await realpath(tmpdir()), "dimina-profile");
  const fileStorage = { scheme: "file", authority: "", fsPath: profilePath };
  assert.equal(resolveDiminaStorageDirectory(fileStorage, true), profilePath);
  assert.equal(resolveDiminaStorageDirectory({ ...fileStorage, scheme: "vscode-userdata" }, true), profilePath);
  assert.throws(() => resolveDiminaStorageDirectory({ ...fileStorage, scheme: "vscode-userdata" }, false), /local filesystem profile/);
  for (const invalidStorage of [
    { ...fileStorage, scheme: "vscode-remote" },
    { ...fileStorage, scheme: "memfs" },
    { ...fileStorage, authority: "remote-server" },
    { ...fileStorage, fsPath: "relative/profile" },
    { ...fileStorage, fsPath: `${profilePath}\0invalid` },
  ]) assert.throws(() => resolveDiminaStorageDirectory(invalidStorage, true), /local filesystem profile/);
});

async function preparePayload(testContext: TestContext, includePreview = false) {
  const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-code-oss-resources-"));
  testContext.after(() => rm(temporaryDirectory, { recursive: true, force: true }));
  const payloadDirectory = join(temporaryDirectory, "original payload");
  const paths: DiminaRuntimeManifest["paths"] = {
    nodeExecutable: process.platform === "win32" ? "runtime/node.exe" : "runtime/node",
    compilerDirectory: "runtime/compiler",
    compilerEntry: "runtime/compiler/node_modules/@dimina/compiler/dist/bin/index.js",
    typescriptEntry: "runtime/compiler/node_modules/typescript/lib/typescript.js",
    serviceEntry: "runtime/compiler/tool-service.cjs",
    templateDirectory: "runtime/templates/miniprogram",
    extensionEntry: "dist/extension.cjs",
    lockfile: "runtime/pnpm-lock.yaml",
    nodeLicense: "runtime/licenses/NODE_LICENSE",
    notices: "THIRD_PARTY_NOTICES.md",
    templateSource: "runtime/templates/SOURCE.json",
  };
  for (const [resourceName, relativePath] of Object.entries(paths)) {
    const filePath = join(payloadDirectory, relativePath);
    if (["compilerDirectory", "templateDirectory"].includes(resourceName)) {
      await mkdir(filePath, { recursive: true });
      continue;
    }
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, `resource fixture: ${resourceName}\n`);
  }
  await writeFile(join(payloadDirectory, paths.compilerDirectory, "package.json"), "{}");
  await writeFile(join(payloadDirectory, paths.compilerDirectory, "node_modules/@dimina/compiler/package.json"), JSON.stringify({ name: "@dimina/compiler", version: "1.3.3", main: "dist/index.js" }));
  await writeFile(join(payloadDirectory, paths.compilerDirectory, "node_modules/@dimina/compiler/dist/index.js"), "// compiler package resolution fixture");
  await writeFile(join(payloadDirectory, paths.compilerDirectory, "node_modules/typescript/package.json"), JSON.stringify({ name: "typescript", version: "6.0.3", main: "lib/typescript.js" }));
  await mkdir(join(payloadDirectory, paths.templateDirectory, "base"));
  await writeFile(join(payloadDirectory, paths.templateDirectory, "catalog.json"), JSON.stringify({
    schemaVersion: 1, defaultTemplateId: "base",
    templates: [{ id: "base", name: "Base", description: "Official example fixture", compileType: "miniprogram" }],
  }));
  await writeFile(join(payloadDirectory, paths.templateDirectory, "base/studio.project.json"), "{}");
  await writeFile(join(payloadDirectory, paths.templateDirectory, "base/app.js"), "// fixed template fixture");
  const templateSourceFiles = [];
  for (const templatePath of ["catalog.json", "base/studio.project.json", "base/app.js"]) {
    templateSourceFiles.push({ path: templatePath, sha256: createHash("sha256").update(await readFile(join(payloadDirectory, paths.templateDirectory, templatePath))).digest("hex") });
  }
  await writeFile(join(payloadDirectory, paths.templateSource), JSON.stringify({ schemaVersion: 1, sourceDirectory: "templates/miniprogram", files: templateSourceFiles }));
  const integrity = {} as DiminaRuntimeManifest["integrity"];
  const integrityPaths: Record<keyof DiminaRuntimeManifest["integrity"], keyof DiminaRuntimeManifest["paths"]> = {
    nodeSha256: "nodeExecutable", compilerEntrySha256: "compilerEntry", typescriptEntrySha256: "typescriptEntry",
    serviceBundleSha256: "serviceEntry", extensionBundleSha256: "extensionEntry", lockfileSha256: "lockfile",
    nodeLicenseSha256: "nodeLicense", noticesSha256: "notices", templateSourceSha256: "templateSource",
  };
  for (const digestName of Object.keys(integrityPaths) as (keyof typeof integrityPaths)[]) {
    integrity[digestName] = createHash("sha256").update(await readFile(join(payloadDirectory, paths[integrityPaths[digestName]]))).digest("hex");
  }
  const manifest: DiminaRuntimeManifest = {
    schemaVersion: 1, kind: "dimina-code-oss-extension",
    nodeVersion: "22.23.5", platform: process.platform, arch: process.arch,
    packageManager: "pnpm@10.34.9", compilerVersion: "1.3.3", typescriptVersion: "6.0.3",
    paths, integrity, nodeLicenseSource: "test fixture",
    distribution: "private-internal-validation-only",
  };
  if (includePreview) {
    const previewDirectory = join(payloadDirectory, "runtime/preview");
    const previewFiles = [];
    for (const relativePath of ["index.html", "host.js", "host.css", "runtime/assets/container.js", "runtime/assets/index.css", "runtime/pageFrame.html"]) {
      const assetPath = join(previewDirectory, relativePath);
      const assetContents = `preview fixture: ${relativePath}\n`;
      await mkdir(dirname(assetPath), { recursive: true });
      await writeFile(assetPath, assetContents);
      previewFiles.push({ path: relativePath, sha256: createHash("sha256").update(assetContents).digest("hex") });
    }
    const previewManifest = JSON.stringify({ schemaVersion: 1, files: previewFiles });
    await writeFile(join(previewDirectory, "asset-manifest.json"), previewManifest);
    manifest.preview = { directory: "runtime/preview", manifestSha256: createHash("sha256").update(previewManifest).digest("hex") };
  }
  const manifestPath = join(payloadDirectory, "dimina-runtime.json");
  async function saveManifest(value: unknown = manifest) { await writeFile(manifestPath, JSON.stringify(value)); }
  await saveManifest();
  return { temporaryDirectory, payloadDirectory, manifest, manifestPath, saveManifest };
}

test("a copied built-in extension resolves only resources relative to its new location", async (testContext) => {
  const fixture = await preparePayload(testContext);
  const relocatedDirectory = join(fixture.temporaryDirectory, "elsewhere", "installed extension");
  await cp(fixture.payloadDirectory, relocatedDirectory, { recursive: true });
  await rm(fixture.payloadDirectory, { recursive: true });
  const resources = resolveDiminaResources({ extensionPath: relocatedDirectory });
  assert.equal(resources.source, "bundled");
  assert.equal(resources.nodeExecutable, join(relocatedDirectory, fixture.manifest.paths.nodeExecutable));
  assert.equal(resources.compilerEntry, join(relocatedDirectory, fixture.manifest.paths.compilerEntry));
  assert.equal(resources.serviceEntry, join(relocatedDirectory, fixture.manifest.paths.serviceEntry));
  assert.equal(resources.templateDirectory, join(relocatedDirectory, fixture.manifest.paths.templateDirectory));
  assert.equal(resources.toolchainDirectory, join(relocatedDirectory, "runtime"));
  assert.equal(resources.previewDirectory, undefined);
});

test("a copied built-in extension resolves preview assets relative to its new location", async (testContext) => {
  const fixture = await preparePayload(testContext, true);
  const relocatedDirectory = join(fixture.temporaryDirectory, "elsewhere", "installed extension");
  await cp(fixture.payloadDirectory, relocatedDirectory, { recursive: true });
  await rm(fixture.payloadDirectory, { recursive: true });
  const resources = resolveDiminaResources({ extensionPath: relocatedDirectory });
  assert.equal(resources.source, "bundled");
  assert.equal(resources.previewDirectory, join(relocatedDirectory, "runtime/preview"));
  assert.deepEqual(resources.manifest?.preview, fixture.manifest.preview);
});

test("modified preview manifests and host bundles never fall back to development resources", async (testContext) => {
  const fixture = await preparePayload(testContext, true);
  const previewDirectory = join(fixture.payloadDirectory, "runtime/preview");
  const previewManifestPath = join(previewDirectory, "asset-manifest.json");
  const previewManifestContents = await readFile(previewManifestPath);
  await writeFile(previewManifestPath, JSON.stringify({ schemaVersion: 1, files: [] }));
  assert.throws(() => resolveDiminaResources({ extensionPath: fixture.payloadDirectory, developmentMode: true }), /SHA-256 mismatch: preview\/asset-manifest\.json/);
  await writeFile(previewManifestPath, previewManifestContents);
  await writeFile(join(previewDirectory, "host.js"), "modified preview host bundle");
  assert.throws(() => resolveDiminaResources({ extensionPath: fixture.payloadDirectory, developmentMode: true }), /SHA-256 mismatch: preview\/host\.js/);
});

test("runtime schema, pinned versions and host platform/arch mismatches fail closed", async (testContext) => {
  const fixture = await preparePayload(testContext);
  const invalidManifests = [
    { ...fixture.manifest, schemaVersion: 2 },
    { ...fixture.manifest, nodeVersion: "22.22.3" },
    { ...fixture.manifest, packageManager: "pnpm@10.0.0" },
    { ...fixture.manifest, compilerVersion: "1.3.2" },
    { ...fixture.manifest, typescriptVersion: "6.0.2" },
    { ...fixture.manifest, platform: process.platform === "darwin" ? "linux" : "darwin" },
    { ...fixture.manifest, arch: process.arch === "arm64" ? "x64" : "arm64" },
  ];
  for (const invalidManifest of invalidManifests) {
    await fixture.saveManifest(invalidManifest);
    assert.throws(() => resolveDiminaResources({ extensionPath: fixture.payloadDirectory, developmentMode: true }), /manifest version|pinned Node|version mismatch|platform\/arch mismatch/);
  }
});

test("manifest resource paths reject traversal, absolute paths and escaping symlinks", async (testContext) => {
  const fixture = await preparePayload(testContext);
  for (const nodeExecutable of ["../outside-node", "/outside/node", "C:\\outside\\node.exe", "runtime/../node", "runtime\\node"]) {
    await fixture.saveManifest({ ...fixture.manifest, paths: { ...fixture.manifest.paths, nodeExecutable } });
    assert.throws(() => resolveDiminaResources({ extensionPath: fixture.payloadDirectory }), /Invalid Dimina relative resource path/);
  }
  await fixture.saveManifest();
  const nodePath = join(fixture.payloadDirectory, fixture.manifest.paths.nodeExecutable);
  const outsideNodePath = join(fixture.temporaryDirectory, "outside node");
  await writeFile(outsideNodePath, await readFile(nodePath));
  await rm(nodePath);
  await symlink(outsideNodePath, nodePath, "file");
  assert.throws(() => resolveDiminaResources({ extensionPath: fixture.payloadDirectory }), /escapes its payload/);
});

test("missing resources and modified bundles never fall back to the repository toolchain", async (testContext) => {
  const fixture = await preparePayload(testContext);
  const serviceEntry = join(fixture.payloadDirectory, fixture.manifest.paths.serviceEntry);
  const serviceContents = await readFile(serviceEntry);
  await writeFile(serviceEntry, "modified bundle");
  assert.throws(() => resolveDiminaResources({ extensionPath: fixture.payloadDirectory, developmentMode: true }), /SHA-256 mismatch/);
  await writeFile(serviceEntry, serviceContents);
  const templateEntry = join(fixture.payloadDirectory, fixture.manifest.paths.templateDirectory, "base/app.js");
  const templateContents = await readFile(templateEntry);
  await rm(templateEntry);
  assert.throws(() => resolveDiminaResources({ extensionPath: fixture.payloadDirectory, developmentMode: true }), /Missing or invalid bundled Dimina resource/);
  await writeFile(templateEntry, templateContents);
  await rm(serviceEntry);
  assert.throws(() => resolveDiminaResources({ extensionPath: fixture.payloadDirectory, developmentMode: true }), /Missing or invalid bundled Dimina resource/);
  await rm(fixture.manifestPath);
  assert.throws(() => resolveDiminaResources({ extensionPath: fixture.payloadDirectory, nodeExecutable: process.execPath }), /Missing bundled dimina-runtime.json/);
});

test("explicit absolute machine overrides keep the packaged service and template", async (testContext) => {
  const fixture = await preparePayload(testContext);
  const configuredNode = join(fixture.temporaryDirectory, "machine node");
  await writeFile(configuredNode, "machine node fixture");
  const resources = resolveDiminaResources({ extensionPath: fixture.payloadDirectory, nodeExecutable: configuredNode });
  assert.equal(resources.nodeExecutable, configuredNode);
  assert.equal(resources.serviceEntry, join(fixture.payloadDirectory, fixture.manifest.paths.serviceEntry));
  assert.equal(resources.templateDirectory, join(fixture.payloadDirectory, fixture.manifest.paths.templateDirectory));
  const configuredToolchain = join(fixture.temporaryDirectory, "machine toolchain");
  await cp(join(fixture.payloadDirectory, "runtime"), configuredToolchain, { recursive: true });
  const configuredResources = resolveDiminaResources({ extensionPath: fixture.payloadDirectory, toolchainDirectory: configuredToolchain });
  assert.equal(configuredResources.nodeExecutable, join(configuredToolchain, process.platform === "win32" ? "node.exe" : "node"));
  assert.equal(configuredResources.compilerEntry, join(configuredToolchain, "compiler/node_modules/@dimina/compiler/dist/bin/index.js"));
  assert.equal(configuredResources.serviceEntry, resources.serviceEntry);
  assert.throws(() => resolveDiminaResources({ extensionPath: fixture.payloadDirectory, nodeExecutable: "node" }), /absolute path/);
  assert.throws(() => resolveDiminaResources({ extensionPath: fixture.payloadDirectory, toolchainDirectory: "runtime" }), /absolute path/);
});

test("only a real source extension layout or explicit development mode enables the legacy toolchain", async (testContext) => {
  const fixture = await preparePayload(testContext);
  const sourceRepository = join(fixture.temporaryDirectory, "source checkout");
  const extensionPath = join(sourceRepository, "apps/vscode-extension");
  for (const relativePath of ["package.json", "scripts/build-extension.mjs", "apps/tool-service/src/main.ts", "apps/tool-service/dist/main.cjs", "apps/vscode-extension/src/extension.ts", "apps/vscode-extension/src/tool-service-client.ts"]) {
    const filePath = join(sourceRepository, relativePath);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, "// source layout fixture");
  }
  await cp(join(fixture.payloadDirectory, "runtime"), join(sourceRepository, "apps/studio/resources/toolchain"), { recursive: true });
  await cp(join(fixture.payloadDirectory, "runtime/templates/miniprogram"), join(sourceRepository, "templates/miniprogram"), { recursive: true });
  assert.equal(resolveDiminaResources({ extensionPath }).source, "development");
  await rm(join(extensionPath, "src/extension.ts"));
  assert.throws(() => resolveDiminaResources({ extensionPath }), /Missing bundled dimina-runtime.json/);
  assert.equal(resolveDiminaResources({ extensionPath, developmentMode: true }).source, "development");
});
