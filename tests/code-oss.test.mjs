import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import typescript from "typescript";
import {
  applyProductOverrides, createSourceVerificationRequest, getBaseBuildCommands, getBuildPrerequisiteProblems, getPackagedPaths, getSourceDirectory,
  isolateVscodeApiTypes, preventUpstreamGitConfigurationWrites, readCodeOssConfiguration, verifyPackagedProduct,
} from "../scripts/code-oss.mjs";
import { packageDesktopDebugBridge, verifyDesktopDebugBridge } from "../scripts/package-desktop-debug.mjs";
import { packageStartupLayout, verifyStartupLayout } from "../scripts/package-startup-layout.mjs";

test("the reviewed local baseline accepts Monterey but still rejects wrong Node or older macOS", async () => {
  const { lock } = await readCodeOssConfiguration();
  const problems = getBuildPrerequisiteProblems(lock, {
    platform: "darwin", architecture: "x64", nodeVersion: "24.22.3", macOSVersion: "11.7.10",
  });
  assert.equal(problems.length, 2);
  assert.match(problems.join("\n"), /Build Node must be 22\.20\.0/);
  assert.match(problems.join("\n"), /macOS >=12\.0/);
  assert.deepEqual(getBuildPrerequisiteProblems(lock, {
    platform: "darwin", architecture: "x64", nodeVersion: lock.nodeVersion, macOSVersion: "12.7.6",
  }), []);
  assert.deepEqual(getBuildPrerequisiteProblems(lock, {
    platform: "linux", architecture: "x64", nodeVersion: lock.nodeVersion, macOSVersion: "",
  }), []);
});

test("npm baseline uses ci and a separate immutable source cache", async () => {
  const { lock } = await readCodeOssConfiguration();
  const [installArguments, buildArguments] = getBaseBuildCommands(lock, "darwin-x64");
  assert.deepEqual(installArguments, ["--yes", "--package=npm@10.9.11", "npm", "ci", "--no-audit", "--no-fund"]);
  assert.deepEqual(buildArguments.slice(-5), ["npm", "run", "gulp", "--", "vscode-darwin-x64"]);
  assert.equal(getBaseBuildCommands({ ...lock, minify: true }, "darwin-x64")[1].at(-1), "vscode-darwin-x64-min");
  assert.notEqual(getSourceDirectory(lock), getSourceDirectory({ ...lock, commit: "f".repeat(40) }));
  assert.throws(() => getBaseBuildCommands({ ...lock, packageManager: "pnpm@12.16.0" }, "darwin-x64"), /pinned npm 10/);
});

test("source verification uses the Actions token without leaking it into command arguments", () => {
  const lock = { version: "1.106.3" };
  const environment = { GH_TOKEN: "fixture-primary-token", GITHUB_TOKEN: "fixture-fallback-token", PATH: "fixture-path" };
  const request = createSourceVerificationRequest(lock, environment);
  assert.deepEqual(request.commandArguments, ["api", "repos/microsoft/vscode/git/ref/tags/1.106.3", "--jq", ".object.sha"]);
  assert.equal(request.environment.GH_TOKEN, "fixture-primary-token");
  assert.equal(request.environment.PATH, environment.PATH);
  assert.equal(createSourceVerificationRequest(lock, { GITHUB_TOKEN: "fixture-fallback-token" }).environment.GH_TOKEN, "fixture-fallback-token");
  assert.equal(environment.GH_TOKEN, "fixture-primary-token");
  const anonymousRequest = createSourceVerificationRequest(lock, {});
  assert.ok(anonymousRequest.commandArguments.includes("Authorization: none"));
  assert.equal(anonymousRequest.environment.GH_TOKEN, "public-source-read");
});

test("the build-only patch removes Git settings writes but retains install operations", () => {
  const upstreamStatements = [
    "cp.execSync('git config pull.rebase merges');",
    "cp.execSync('git config blame.ignoreRevsFile .git-blame-ignore-revs');",
  ].join("\n");
  const installOperation = "await npmInstallAsync('build', { env });";
  const patchedSource = preventUpstreamGitConfigurationWrites(`${upstreamStatements}\n${installOperation}`);
  assert.equal(patchedSource.includes("git config"), false);
  assert.ok(patchedSource.includes(installOperation));
  assert.throws(() => preventUpstreamGitConfigurationWrites(`${upstreamStatements}\n${upstreamStatements}`), /reviewed upstream.*changed/);
});

test("the locked API binding prevents resolving vscode imports to an ancestor package", async (testContext) => {
  const fixtureRoot = await mkdtemp(join(await realpath(tmpdir()), "dimina-api-isolation-"));
  testContext.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const sourceDirectory = join(fixtureRoot, "base/src");
  const ancestorTypesDirectory = join(fixtureRoot, "node_modules/@types/vscode");
  await mkdir(sourceDirectory, { recursive: true });
  await mkdir(ancestorTypesDirectory, { recursive: true });
  await writeFile(join(fixtureRoot, "base/package.json"), '{"type":"module"}');
  await writeFile(join(ancestorTypesDirectory, "package.json"), '{"name":"@types/vscode","version":"9.9.9","types":"index.d.ts"}');
  await writeFile(join(sourceDirectory, "vscode.d.ts"), 'declare module "vscode" { export const apiVersion: "locked"; }');
  await writeFile(join(ancestorTypesDirectory, "index.d.ts"), 'declare module "vscode" { export const apiVersion: "ancestor"; }');
  await writeFile(join(sourceDirectory, "probe.ts"), 'import { apiVersion } from "vscode"; const expectedVersion: "locked" = apiVersion;');
  const originalConfiguration = {
    compilerOptions: { strict: true, noEmit: true, types: [], module: "nodenext", moduleResolution: "nodenext", target: "ES2022" },
    include: ["probe.ts", "vscode.d.ts"],
  };
  function inspectProgram(configuration) {
    const parsedConfiguration = typescript.parseJsonConfigFileContent(configuration, typescript.sys, sourceDirectory);
    assert.deepEqual(parsedConfiguration.errors, []);
    const program = typescript.createProgram(parsedConfiguration.fileNames, parsedConfiguration.options);
    return { program, diagnostics: typescript.getPreEmitDiagnostics(program) };
  }
  const unisolatedOptions = typescript.parseJsonConfigFileContent(originalConfiguration, typescript.sys, sourceDirectory).options;
  const unisolatedResolution = typescript.resolveModuleName("vscode", join(sourceDirectory, "probe.ts"), unisolatedOptions, typescript.sys).resolvedModule;
  assert.equal(resolve(unisolatedResolution.resolvedFileName), join(ancestorTypesDirectory, "index.d.ts"));
  const isolatedProgram = inspectProgram(isolateVscodeApiTypes(originalConfiguration, "./vscode.d.ts"));
  const isolatedResolution = typescript.resolveModuleName("vscode", join(sourceDirectory, "probe.ts"), isolatedProgram.program.getCompilerOptions(), typescript.sys).resolvedModule;
  assert.equal(resolve(isolatedResolution.resolvedFileName), join(sourceDirectory, "vscode.d.ts"));
  assert.deepEqual(isolatedProgram.diagnostics.map((diagnostic) => typescript.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), []);
  assert.equal(isolatedProgram.program.getSourceFile(join(ancestorTypesDirectory, "index.d.ts")), undefined);
  assert.equal(isolatedProgram.program.getCompilerOptions().strict, true);
});

test("branding retains OSS notices but removes Microsoft product service defaults", async () => {
  const { lock, productOverrides } = await readCodeOssConfiguration();
  const upstream = {
    nameLong: "Code - OSS", licenseName: "MIT", licenseFileName: "LICENSE.txt",
    extensionsGallery: { serviceUrl: "https://example.invalid" }, defaultChatAgent: { extensionId: "example.agent" },
    updateUrl: "https://example.invalid", builtInExtensions: [{ name: "external.extension" }],
  };
  const product = applyProductOverrides(upstream, productOverrides, lock);
  assert.equal(product.nameLong, "Dimina Studio");
  assert.equal(product.licenseFileName, "LICENSE.txt");
  for (const propertyName of lock.disabledProductProperties) assert.equal(Object.hasOwn(product, propertyName), false);
  assert.deepEqual(product.builtInExtensions, []);
  assert.ok(upstream.extensionsGallery, "Product configuration must not mutate the upstream reference.");
});

test("native startup packaging changes only the visibility default and rejects drift or tampering", async (testContext) => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "dimina-startup-default-"));
  testContext.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const bundleDirectory = join(fixtureRoot, "out/vs/workbench");
  await mkdir(bundleDirectory, { recursive: true });
  const bundlePath = join(bundleDirectory, "workbench.desktop.main.js");
  const upstreamBundle = `const settings = {
      "workbench.secondarySideBar.defaultVisibility": {
        "type": "string",
        "enum": ["hidden", "visibleInWorkspace", "visible", "maximizedInWorkspace", "maximized"],
        "default": "visibleInWorkspace",
      },
      "unrelatedSetting": { "default": "visibleInWorkspace" }
};\n`;
  await writeFile(bundlePath, upstreamBundle);
  const metadata = await packageStartupLayout(fixtureRoot);
  const packagedBundle = await readFile(bundlePath, "utf8");
  assert.equal(packagedBundle, upstreamBundle.replace('"default": "visibleInWorkspace"', '"default": "hidden"'));
  await verifyStartupLayout(fixtureRoot, metadata);
  await assert.rejects(verifyStartupLayout(fixtureRoot, { ...metadata, bundle: "../escape.js" }), /Invalid startup layout receipt/);
  await writeFile(bundlePath, `${packagedBundle}\n// changed after packaging\n`);
  await assert.rejects(verifyStartupLayout(fixtureRoot, metadata), /integrity check failed/);
  for (const changedBundle of [upstreamBundle.replace('"type": "string"', '"type": "boolean"'), upstreamBundle + upstreamBundle]) {
    await writeFile(bundlePath, changedBundle);
    await assert.rejects(packageStartupLayout(fixtureRoot), /declaration changed/);
    assert.equal(await readFile(bundlePath, "utf8"), changedBundle, "Unexpected bundle declarations must not be partially rewritten.");
  }
});

test("additive desktop bootstrap preserves upstream startup and verifies its own complete payload", async (testContext) => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "dimina-desktop-bootstrap-"));
  testContext.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await mkdir(join(fixtureRoot, "out"));
  const upstreamMain = "// Fixture representing the untouched locked desktop startup.\n";
  await writeFile(join(fixtureRoot, "out/main.js"), upstreamMain);
  await writeFile(join(fixtureRoot, "package.json"), JSON.stringify({ main: "./out/main.js", type: "module" }));
  const metadata = await packageDesktopDebugBridge(fileURLToPath(new URL("../", import.meta.url)), fixtureRoot);
  assert.equal(await readFile(join(fixtureRoot, "out/main.js"), "utf8"), upstreamMain);
  assert.match(await readFile(join(fixtureRoot, "dimina-desktop.mjs"), "utf8"), /import "\.\/out\/main\.js"/);
  await verifyDesktopDebugBridge(fixtureRoot, metadata);
  await writeFile(join(fixtureRoot, "dimina-debug-bridge.mjs"), "modified bridge");
  await assert.rejects(verifyDesktopDebugBridge(fixtureRoot, metadata), /integrity check failed/);
});

test("packaged validation refuses stale identity, missing built-in extension and reenabled gallery", async (testContext) => {
  const { lock, productOverrides } = await readCodeOssConfiguration();
  const fixtureRoot = await mkdtemp(join(tmpdir(), "dimina-product-verification-"));
  testContext.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  assert.equal(getPackagedPaths(fixtureRoot, "darwin", productOverrides).executable,
    join(fixtureRoot, "Dimina Studio.app/Contents/MacOS/Electron"));
  const paths = getPackagedPaths(fixtureRoot, "linux", productOverrides);
  const extensionDirectory = join(paths.appDirectory, "extensions/dimina-tools");
  await mkdir(join(extensionDirectory, "dist"), { recursive: true });
  const receiptPath = join(fixtureRoot, "dimina-code-oss-build.json");
  const productPath = join(paths.appDirectory, "product.json");
  const runtimeManifest = {
    schemaVersion: 1, kind: "dimina-code-oss-extension", nodeVersion: lock.toolNodeVersion,
    platform: "linux", arch: "x64", paths: {}, integrity: {},
  };
  const runtimeResources = {
    nodeSha256: ["nodeExecutable", "runtime/node"],
    compilerEntrySha256: ["compilerEntry", "runtime/compiler/index.js"],
    typescriptEntrySha256: ["typescriptEntry", "runtime/compiler/typescript.js"],
    serviceBundleSha256: ["serviceEntry", "runtime/compiler/tool-service.cjs"],
    extensionBundleSha256: ["extensionEntry", "dist/extension.cjs"],
    lockfileSha256: ["lockfile", "runtime/pnpm-lock.yaml"],
    nodeLicenseSha256: ["nodeLicense", "runtime/licenses/NODE_LICENSE"],
    noticesSha256: ["notices", "THIRD_PARTY_NOTICES.md"],
    templateSourceSha256: ["templateSource", "runtime/templates/SOURCE.json"],
  };
  for (const [digestName, [resourceName, resourcePath]] of Object.entries(runtimeResources)) {
    const resourceContents = `Unit fixture for ${resourceName}; never executed.\n`;
    await mkdir(join(extensionDirectory, resourcePath, ".."), { recursive: true });
    await writeFile(join(extensionDirectory, resourcePath), resourceContents);
    runtimeManifest.paths[resourceName] = resourcePath;
    runtimeManifest.integrity[digestName] = createHash("sha256").update(resourceContents).digest("hex");
  }
  const runtimeContents = JSON.stringify(runtimeManifest);
  const receipt = {
    schemaVersion: 1, commit: lock.commit, version: lock.version, target: "linux-x64",
    productOverridesSha256: createHash("sha256").update(JSON.stringify(productOverrides)).digest("hex"),
    runtimeManifestSha256: createHash("sha256").update(runtimeContents).digest("hex"),
  };
  const product = { ...productOverrides, commit: lock.commit };
  await writeFile(receiptPath, JSON.stringify(receipt));
  await writeFile(productPath, JSON.stringify(product));
  await writeFile(join(paths.appDirectory, "package.json"), JSON.stringify({ version: lock.version }));
  await writeFile(join(paths.appDirectory, "LICENSE.txt"), "Unit fixture, not an actual Code - OSS build.");
  await writeFile(paths.executable, "Unit fixture, never executed.");
  await writeFile(join(extensionDirectory, "package.json"), JSON.stringify({ name: "dimina-tools", publisher: "dimina" }));
  await writeFile(join(extensionDirectory, "dimina-runtime.json"), runtimeContents);
  assert.equal((await verifyPackagedProduct(fixtureRoot, lock, productOverrides)).extensionDirectory, extensionDirectory);

  await writeFile(receiptPath, JSON.stringify({ ...receipt, commit: "0".repeat(40) }));
  await assert.rejects(verifyPackagedProduct(fixtureRoot, lock, productOverrides), /receipt does not match/);
  await writeFile(receiptPath, JSON.stringify(receipt));

  await writeFile(productPath, JSON.stringify({ ...product, extensionsGallery: { serviceUrl: "https://example.invalid" } }));
  await assert.rejects(verifyPackagedProduct(fixtureRoot, lock, productOverrides), /Disabled Microsoft product integration/);
  await writeFile(productPath, JSON.stringify(product));

  const extensionManifest = await readFile(join(extensionDirectory, "package.json"), "utf8");
  await rm(join(extensionDirectory, "package.json"));
  await assert.rejects(verifyPackagedProduct(fixtureRoot, lock, productOverrides), { code: "ENOENT" });
  await writeFile(join(extensionDirectory, "package.json"), extensionManifest);

  await writeFile(join(extensionDirectory, runtimeManifest.paths.serviceEntry), "changed after packaging");
  await assert.rejects(verifyPackagedProduct(fixtureRoot, lock, productOverrides), /integrity check failed: serviceEntry/);
});
