import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { readBundledPackages } = createRequire(import.meta.url)("../apps/expo-examples/plugins/bundled-packages.js");

test("native packaging rejects tampered ZIPs and duplicate app identities before copying resources", async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), "dimina-expo-assets-"));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const assetDirectory = join(projectRoot, "assets/mini-programs");
  await mkdir(assetDirectory, { recursive: true });
  const content = Buffer.from("fixture package bytes");
  const entry = { id: "base", appId: "wx-base", bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") };
  const catalog = { schemaVersion: 1, owner: "dimina-expo-examples", entries: [entry] };
  const catalogPath = join(assetDirectory, "catalog.json");
  await writeFile(catalogPath, JSON.stringify(catalog));
  await writeFile(join(assetDirectory, "base.zip"), content);
  await writeFile(join(assetDirectory, "LICENSE.templates.txt"), "fixture license");
  await writeFile(join(assetDirectory, "UPSTREAM.json"), "{}");
  const prepared = await readBundledPackages(projectRoot);
  assert.equal(prepared.catalog.entries.length, 1);
  assert.deepEqual(prepared.files.find((file) => file.name === "base.zip").content, content);

  await writeFile(join(assetDirectory, "base.zip"), Buffer.alloc(content.length));
  await assert.rejects(readBundledPackages(projectRoot), /digest/);
  await writeFile(join(assetDirectory, "base.zip"), content);
  catalog.entries.push({ ...entry, id: "other" });
  await writeFile(catalogPath, JSON.stringify(catalog));
  await assert.rejects(readBundledPackages(projectRoot), /Duplicate/);
  assert.deepEqual(await readFile(join(assetDirectory, "base.zip")), content);
});

test("the shared API 34 plugin resolves Expo from the calling host rather than the companion installation", async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), "dimina-independent-expo-"));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const expoDirectory = join(projectRoot, "node_modules/expo");
  await mkdir(expoDirectory, { recursive: true });
  await writeFile(join(projectRoot, "package.json"), "{}");
  await writeFile(join(expoDirectory, "package.json"), JSON.stringify({ name: "expo", exports: { "./config-plugins": "./plugins.js" } }));
  await writeFile(join(expoDirectory, "plugins.js"), `module.exports = Object.fromEntries([
    "withAppBuildGradle", "withDangerousMod", "withGradleProperties", "withProjectBuildGradle", "withSettingsGradle"
  ].map((name) => [name, (config, action) => {
    config.resolvedFromCallingHost = true;
    (config.api34Mods ||= {})[name] = action;
    return config;
  }]));`);
  const withApi34 = createRequire(import.meta.url)("../apps/preview-companion/plugins/with-api34.js");
  const config = withApi34({ _internal: { projectRoot } });
  assert.equal(config.resolvedFromCallingHost, true);
  const { transformAppBuildGradle, transformProjectBuildGradle } =
    createRequire(import.meta.url)("../adapters/expo/plugin/android.js");
  const appTemplate = `android { }\n// @generated begin dimina-api34-resources\nandroid { androidResources { noCompress += ['json'] } }\n// @generated end dimina-api34-resources\n`;
  const runAppMods = (contents) => transformAppBuildGradle(config.api34Mods.withAppBuildGradle({
    modResults: { contents, language: "groovy" },
  }).modResults.contents);
  const appBuild = runAppMods(appTemplate);
  assert.equal(runAppMods(appBuild), appBuild, "API 34 ABI configuration and Expo resource wiring must be jointly idempotent.");
  assert.match(appBuild, /android\.defaultConfig\.ndk/);
  assert.match(appBuild, /noCompress/);
  const rootBuild = config.api34Mods.withProjectBuildGradle({ modResults: { language: "groovy", contents: `buildscript {
    ext { minSdkVersion = 26; compileSdkVersion = 34 }
    dependencies {
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.0.21")
    }
}\n` } }).modResults.contents;
  const integratedRoot = transformProjectBuildGradle(rootBuild, "", {
    kotlinVersion: "2.0.21", mavenRepository: "https://jitpack.io", navigationSdk: { compileSdk: 34 },
  });
  assert.match(integratedRoot, /kotlin-gradle-plugin:\$\{findProperty/);
  assert.match(integratedRoot, /Math.max\(35,/, "The original Expo package keeps its official SDK minimum; source-specific adaptation belongs to the enhancement.");
});
