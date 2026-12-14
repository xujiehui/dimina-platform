import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { prepareAndroidSdk } from "../apps/preview-companion/scripts/prepare-android-sdk.mjs";

const versionsPath = new URL("../apps/preview-companion/scripts/android-api34-versions.json", import.meta.url);
const modulePlugins = "plugins {\n    alias(libs.plugins.android.library)\n}\n";
const hostTestsConfiguration = `// Release AAR behavior (including host-controlled debugging) needs its own regression run.
androidComponents {
    beforeVariants(selector().withBuildType("release")) { variant ->
        variant.hostTests[com.android.build.api.variant.HostTestBuilder.UNIT_TEST_TYPE]?.enable = true
    }
}

`;

function runGit(sourceRoot, argumentsList) {
  return execFileSync("git", ["-C", sourceRoot, ...argumentsList], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

async function writeFixtureFile(filename, contents) {
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, contents);
}

async function createFixture(testContext) {
  const workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), "dimina-api34-test-")));
  testContext.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const sourcePath = join(workspaceRoot, "upstream source");
  const versionLock = JSON.parse(await readFile(versionsPath, "utf8"));
  const versionLines = Object.entries(versionLock.versions)
    .filter(([, versionPolicy]) => versionPolicy.original !== null)
    .map(([versionName, versionPolicy]) => `${versionName} = "${versionPolicy.original}"`);
  const libraryLines = [
    'androidx-compose-bom = { group = "androidx.compose", name = "compose-bom", version.ref = "composeBom" }',
    ...["ui", "ui-graphics", "ui-tooling", "ui-tooling-preview", "ui-test-manifest", "ui-test-junit4"]
      .map((artifactName) => `androidx-${artifactName} = { group = "androidx.compose.ui", name = "${artifactName}" }`),
    'ui-tooling = { module = "androidx.compose.ui:ui-tooling" }',
    'androidx-material3 = { group = "androidx.compose.material3", name = "material3" }',
  ];
  const files = {
    "LICENSE": "Fixture native SDK license\n",
    "NOTICE": "Fixture third-party notices\n",
    "android/build.gradle.kts": "plugins {\n    alias(libs.plugins.android.library) apply false\n}\n",
    "android/settings.gradle.kts": 'pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }\nplugins {\n    id("org.gradle.toolchains.foojay-resolver-convention") version "0.10.0"\n}\ndependencyResolutionManagement { repositories { google(); mavenCentral() } }\nrootProject.name = "Dimina Android"\ninclude(":app")\ninclude(":engine_qjs")\ninclude(":dimina")\n\n// Optional vendor adapter: applications include :map-amap only when they choose AMap.\ninclude(":map-amap")\n',
    "android/gradle/libs.versions.toml": `[versions]\n# Keep Android dependencies compatible with compileSdk 35, including transitive dependencies.\n${versionLines.join("\n")}\n\n[libraries]\n${libraryLines.join("\n")}\n\n[plugins]\nandroid-library = { id = "com.android.library", version.ref = "agp" }\ncompose-compiler = { id = "org.jetbrains.kotlin.plugin.compose", version.ref = "kotlin" }\n`,
    "android/gradle/wrapper/gradle-wrapper.properties": `distributionUrl=https\\://services.gradle.org/distributions/gradle-${versionLock.gradle.original}-bin.zip\ndistributionSha256Sum=${versionLock.gradle.originalSha256}\n`,
    "android/gradle/wrapper/gradle-wrapper.jar": "fixture wrapper bytes",
    "android/gradlew": "#!/bin/sh\nexit 0\n",
    "android/gradlew.bat": "@echo off\n",
    "android/gradle.properties": "android.useAndroidX=true\nDIMINA_VERSION=1.9.3-beta.3\n",
    "android/dimina/build.gradle.kts": `${modulePlugins}android {\n    compileSdk = 35\n}\n${hostTestsConfiguration}dependencies {\n    implementation(platform(libs.androidx.compose.bom))\n    implementation(project(":engine_qjs"))\n}\n`,
    "android/dimina/src/main/kotlin/Fixture.kt": "package fixture\nclass NativeSdkLogic\n",
    "android/dimina/src/main/kotlin/com/didi/dimina/common/MenuButtonGeometry.kt":
      "object MenuButtonLayout {\n    const val TRAILING_SPACING_DP = 10\n    const val NAVIGATION_BAR_CONTENT_HEIGHT_DP = 64\n}\n",
    "android/dimina/src/main/kotlin/com/didi/dimina/ui/container/DiminaActivity.kt":
      (await readFile(new URL("../adapters/wechat-navigation/tests/fixtures/android-navigation.kt", import.meta.url), "utf8")).replaceAll("\r\n", "\n"),
    "android/dimina/src/test/java/com/didi/dimina/common/MenuButtonGeometryTest.kt":
      "assertEquals(399, rect.right)\nassertEquals(312, rect.left)\nassertEquals(64, rect.top)\n",
    "android/dimina/src/main/kotlin/com/didi/dimina/api/network/NetworkApi.kt": `        internal fun requestResult(
            response: Response,
        ): JSONObject =
            JSONObject().apply {
                put("source", response.body.source())
                put("bytes", response.body.bytes())
                put("type", response.body.contentType())
                put("body", response.body)
            }

        internal fun deliverNetworkResult() {}
        fun downloadType(response: Response) {
            val contentType = response.body.contentType()
        }
        fun saveDownload(response: Response) {
        val body = response.body
        }
`,
    "android/engine_qjs/build.gradle.kts": `${modulePlugins}android {\n    compileSdk = 35\n    externalNativeBuild { cmake { path("src/main/cpp/CMakeLists.txt") } }\n}\nval engineBusinessLogic = "unchanged"\n`,
    "android/engine_qjs/src/main/cpp/CMakeLists.txt": "include(../../../../../cmake/DependencyVersions.cmake)\nadd_library(dimina SHARED qjs.cpp)\n",
    "android/engine_qjs/src/main/cpp/qjs.cpp": "int native_fixture() { return 34; }\n",
    "cmake/DependencyVersions.cmake": "set(DIMINA_PINNED_NATIVE_REVISION fixed)\n",
    "native/bridge/bridge_value.hpp": "#pragma once\n",
    "third_party/quickjs/upstream/LICENSE": "Fixture vendored license\n",
    "third_party/quickjs/upstream/quickjs.c": "int quickjs_fixture() { return 1; }\n",
    "shared/jssdk/config.json": "{\"fixture\":true}\n",
    "shared/jssdk/main.zip": "fixture bundled jssdk",
    "android/app/build.gradle.kts": "// Application must not be exported.\n",
    "android/map-amap/build.gradle.kts": "// Optional module must not be exported.\n",
  };
  for (const [relativeFilename, contents] of Object.entries(files)) {
    await writeFixtureFile(join(sourcePath, relativeFilename), contents);
  }
  await chmod(join(sourcePath, "android/gradlew"), 0o755);
  runGit(sourcePath, ["init", "-q"]);
  runGit(sourcePath, ["add", "."]);
  runGit(sourcePath, ["-c", "user.name=SDK preparation test", "-c", "user.email=sdk-preparation@example.invalid", "commit", "-qm", "Pin fixture native SDK"]);
  const commit = runGit(sourcePath, ["rev-parse", "HEAD"]);
  versionLock.upstreamCommit = commit;
  const fixtureVersionsPath = join(workspaceRoot, "api34-versions.json");
  const upstream = { repository: "https://example.invalid/native-sdk", commit, android: { minimumKotlinCompilerVersion: "2.4.20" } };
  await writeFixtureFile(fixtureVersionsPath, `${JSON.stringify(versionLock, null, 2)}\n`);
  await writeFixtureFile(join(workspaceRoot, "adapters/react-native/upstream.json"), JSON.stringify(upstream));
  const options = { workspaceRoot, sourcePath, versionsPath: fixtureVersionsPath };
  return { ...options, options, commit, files, versionLock, upstream, targetDirectory: join(workspaceRoot, ".cache/mobile-api34-sdk", `${commit}-kotlin2.0.21-r5-base`) };
}

test("exports a pinned two-module SDK, preserves JNI and resources, and verifies repeated preparation", async (testContext) => {
  const fixture = await createFixture(testContext);
  const result = await prepareAndroidSdk(fixture.options);
  assert.equal(result.reused, false);
  assert.equal(result.sourceWorktreeDirty, false);
  assert.equal(result.androidRoot, join(fixture.targetDirectory, "android"));
  const manifestContents = await readFile(result.manifestPath, "utf8");
  const manifest = JSON.parse(manifestContents);
  assert.equal(manifest.upstream.commit, fixture.commit);
  assert.equal(manifest.versionLock.versions.kotlin.compatible, "2.0.21");
  assert.deepEqual((await readdir(result.androidRoot)).filter((filename) => ["app", "map-amap"].includes(filename)), []);
  const settings = await readFile(join(result.androidRoot, "settings.gradle.kts"), "utf8");
  assert.deepEqual([...settings.matchAll(/include\("([^"]+)"\)/g)].map((match) => match[1]), [":dimina", ":engine_qjs"]);
  assert.doesNotMatch(settings, /foojay|includeBuild/);
  for (const moduleName of ["dimina", "engine_qjs"]) {
    const moduleBuild = await readFile(join(result.androidRoot, moduleName, "build.gradle.kts"), "utf8");
    assert.match(moduleBuild, /alias\(libs\.plugins\.kotlin\.android\)/);
    assert.match(moduleBuild, /compileSdk = 34/);
    assert.doesNotMatch(moduleBuild, /hostTests|compose\.bom/);
  }
  const engineBuild = await readFile(join(result.androidRoot, "engine_qjs/build.gradle.kts"), "utf8");
  assert.match(engineBuild, /externalNativeBuild.*CMakeLists\.txt/);
  assert.match(engineBuild, /engineBusinessLogic = "unchanged"/);
  const catalog = await readFile(join(result.androidRoot, "gradle/libs.versions.toml"), "utf8");
  assert.match(catalog, /kotlin = "2\.0\.21"/);
  assert.match(catalog, /composeUi = "1\.7\.8"/);
  assert.match(catalog, /composeMaterial3 = "1\.3\.2"/);
  assert.match(catalog, /media3 = "1\.4\.1"/);
  assert.doesNotMatch(catalog, /composeBom|compose-bom/);
  const networkAdapter = await readFile(join(result.sourceRoot, "android/dimina/src/main/kotlin/com/didi/dimina/api/network/NetworkApi.kt"), "utf8");
  assert.match(networkAdapter, /val responseBody = requireNotNull\(response\.body\)/);
  assert.match(networkAdapter, /responseBody\.source\(\)/);
  const navigationActivity = await readFile(join(result.sourceRoot, "android/dimina/src/main/kotlin/com/didi/dimina/ui/container/DiminaActivity.kt"), "utf8");
  assert.equal(navigationActivity, fixture.files["android/dimina/src/main/kotlin/com/didi/dimina/ui/container/DiminaActivity.kt"],
    "API 34 compatibility must not own navigation styling; the RN package applies it separately.");
  const menuGeometry = await readFile(join(result.sourceRoot, "android/dimina/src/main/kotlin/com/didi/dimina/common/MenuButtonGeometry.kt"), "utf8");
  assert.match(menuGeometry, /NAVIGATION_BAR_CONTENT_HEIGHT_DP = 64/);
  assert.match(menuGeometry, /TRAILING_SPACING_DP = 10/);
  for (const relativeFilename of ["LICENSE", "NOTICE", "cmake/DependencyVersions.cmake", "native/bridge/bridge_value.hpp", "third_party/quickjs/upstream/quickjs.c", "shared/jssdk/main.zip", "android/engine_qjs/src/main/cpp/qjs.cpp", "android/dimina/src/main/kotlin/Fixture.kt"]) {
    assert.equal(await readFile(join(result.sourceRoot, relativeFilename), "utf8"), fixture.files[relativeFilename]);
  }
  const wrapper = await readFile(join(result.androidRoot, "gradle/wrapper/gradle-wrapper.properties"), "utf8");
  assert.match(wrapper, /gradle-8\.14\.3-bin\.zip/);
  assert.match(wrapper, new RegExp(fixture.versionLock.gradle.sha256));
  const secondResult = await prepareAndroidSdk(fixture.options);
  assert.equal(secondResult.reused, true);
  assert.equal(await readFile(result.manifestPath, "utf8"), manifestContents);
  await writeFixtureFile(join(result.androidRoot, "engine_qjs/.cxx/build.ninja"), "generated native build state\n");
  await writeFixtureFile(join(result.androidRoot, "dimina/build/outputs/aar/dimina-debug.aar"), "generated AAR\n");
  assert.equal((await prepareAndroidSdk(fixture.options)).reused, true);
  assert.equal(runGit(fixture.sourcePath, ["status", "--porcelain=v1"]), "");
  assert.equal(await readFile(join(fixture.sourcePath, "android/dimina/build.gradle.kts"), "utf8"), fixture.files["android/dimina/build.gradle.kts"]);
});

test("exports pinned SDK bytes even when the host Git configuration requests CRLF", async (testContext) => {
  const fixture = await createFixture(testContext);
  const configurationCount = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  const environment = {
    ...process.env,
    GIT_CONFIG_COUNT: String(configurationCount + 2),
    [`GIT_CONFIG_KEY_${configurationCount}`]: "core.autocrlf",
    [`GIT_CONFIG_VALUE_${configurationCount}`]: "true",
    [`GIT_CONFIG_KEY_${configurationCount + 1}`]: "core.eol",
    [`GIT_CONFIG_VALUE_${configurationCount + 1}`]: "crlf",
  };
  const preparationModule = new URL("../apps/preview-companion/scripts/prepare-android-sdk.mjs", import.meta.url).href;
  const result = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    const { prepareAndroidSdk } = await import(${JSON.stringify(preparationModule)});
    console.log(JSON.stringify(await prepareAndroidSdk(JSON.parse(process.argv[1]))));
  `, JSON.stringify(fixture.options)], {
    env: environment, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
  }));
  for (const relativeFilename of ["LICENSE", "NOTICE", "android/engine_qjs/src/main/cpp/qjs.cpp"]) {
    assert.equal(await readFile(join(result.sourceRoot, relativeFilename), "utf8"), fixture.files[relativeFilename]);
  }
  assert.equal((await prepareAndroidSdk(fixture.options)).reused, true);
});

test("never copies dirty tracked changes, staged changes, or untracked native sources", async (testContext) => {
  const fixture = await createFixture(testContext);
  await writeFile(join(fixture.sourcePath, "android/engine_qjs/src/main/cpp/qjs.cpp"), "dirty JNI must not enter the export\n");
  runGit(fixture.sourcePath, ["add", "android/engine_qjs/src/main/cpp/qjs.cpp"]);
  await writeFile(join(fixture.sourcePath, "android/dimina/build.gradle.kts"), "dirty Gradle must not enter the export\n");
  await writeFixtureFile(join(fixture.sourcePath, "android/dimina/src/main/kotlin/Untracked.kt"), "untracked Kotlin must not enter the export\n");
  const statusBefore = runGit(fixture.sourcePath, ["status", "--porcelain=v1"]);
  const result = await prepareAndroidSdk(fixture.options);
  assert.equal(result.sourceWorktreeDirty, true);
  assert.equal(await readFile(join(result.sourceRoot, "android/engine_qjs/src/main/cpp/qjs.cpp"), "utf8"), fixture.files["android/engine_qjs/src/main/cpp/qjs.cpp"]);
  await assert.rejects(readFile(join(result.sourceRoot, "android/dimina/src/main/kotlin/Untracked.kt")), { code: "ENOENT" });
  assert.equal(runGit(fixture.sourcePath, ["status", "--porcelain=v1"]), statusBefore);
});

test("refuses HEAD drift without creating an output directory", async (testContext) => {
  const fixture = await createFixture(testContext);
  runGit(fixture.sourcePath, ["-c", "user.name=SDK preparation test", "-c", "user.email=sdk-preparation@example.invalid", "commit", "--allow-empty", "-qm", "Move fixture HEAD"]);
  await assert.rejects(prepareAndroidSdk(fixture.options), /HEAD must match pinned commit/);
  await assert.rejects(readFile(join(fixture.targetDirectory, ".dimina-api34-owner.json")), { code: "ENOENT" });
});

test("does not claim or overwrite an existing unmarked directory, even when empty", async (testContext) => {
  const fixture = await createFixture(testContext);
  await mkdir(fixture.targetDirectory, { recursive: true });
  await assert.rejects(prepareAndroidSdk(fixture.options), /without a valid owner marker/);
  assert.deepEqual(await readdir(fixture.targetDirectory), []);
  await writeFile(join(fixture.targetDirectory, "user-data.txt"), "preserve this\n");
  await assert.rejects(prepareAndroidSdk(fixture.options), /without a valid owner marker/);
  assert.equal(await readFile(join(fixture.targetDirectory, "user-data.txt"), "utf8"), "preserve this\n");
});

test("rejects symlinked cache parents and source/output overlap", async (testContext) => {
  const fixture = await createFixture(testContext);
  const outsideDirectory = join(fixture.workspaceRoot, "outside");
  await mkdir(outsideDirectory);
  await symlink(outsideDirectory, join(fixture.workspaceRoot, ".cache"));
  await assert.rejects(prepareAndroidSdk(fixture.options), /symlink cache path/);
  assert.deepEqual(await readdir(outsideDirectory), []);
  await writeFixtureFile(join(fixture.sourcePath, "adapters/react-native/upstream.json"), JSON.stringify(fixture.upstream));
  await assert.rejects(prepareAndroidSdk({ ...fixture.options, workspaceRoot: fixture.sourcePath }), /must not overlap/);
});

test("rejects a symlinked output and a mismatched owner without touching either", async (testContext) => {
  const fixture = await createFixture(testContext);
  const outsideDirectory = join(fixture.workspaceRoot, "outside");
  await mkdir(outsideDirectory);
  await mkdir(dirname(fixture.targetDirectory), { recursive: true });
  await symlink(outsideDirectory, fixture.targetDirectory);
  await assert.rejects(prepareAndroidSdk(fixture.options), /symlink output/);
  assert.deepEqual(await readdir(outsideDirectory), []);
  await rm(fixture.targetDirectory);
  await mkdir(fixture.targetDirectory);
  const ownerContents = JSON.stringify({ schemaVersion: 1, owner: "another-task", upstreamCommit: fixture.commit });
  await writeFile(join(fixture.targetDirectory, ".dimina-api34-owner.json"), ownerContents);
  await assert.rejects(prepareAndroidSdk(fixture.options), /owned by another task/);
  assert.equal(await readFile(join(fixture.targetDirectory, ".dimina-api34-owner.json"), "utf8"), ownerContents);
});

test("detects prepared source and manifest tampering rather than silently repairing it", async (testContext) => {
  const fixture = await createFixture(testContext);
  const result = await prepareAndroidSdk(fixture.options);
  const nativeFilename = join(result.sourceRoot, "android/engine_qjs/src/main/cpp/qjs.cpp");
  await writeFile(nativeFilename, "user-modified prepared JNI\n");
  await assert.rejects(prepareAndroidSdk(fixture.options), /Prepared input changed/);
  assert.equal(await readFile(nativeFilename, "utf8"), "user-modified prepared JNI\n");
  await writeFile(nativeFilename, fixture.files["android/engine_qjs/src/main/cpp/qjs.cpp"]);
  const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
  manifest.inputs["LICENSE"].sha256 = "0".repeat(64);
  await writeFile(result.manifestPath, JSON.stringify(manifest));
  await assert.rejects(prepareAndroidSdk(fixture.options), /manifest does not match/);
});

test("does not follow a prepared input symlink on repeated verification", async (testContext) => {
  const fixture = await createFixture(testContext);
  const result = await prepareAndroidSdk(fixture.options);
  const preparedNativeDirectory = join(result.sourceRoot, "native");
  await rename(preparedNativeDirectory, join(result.sourceRoot, "original-native"));
  await symlink(join(fixture.sourcePath, "native"), preparedNativeDirectory);
  await assert.rejects(prepareAndroidSdk(fixture.options), /non-regular prepared input/);
});

test("rejects newly injected build inputs but leaves them untouched", async (testContext) => {
  const fixture = await createFixture(testContext);
  const result = await prepareAndroidSdk(fixture.options);
  const injectedFilename = join(result.sourceRoot, "android/dimina/src/main/kotlin/Injected.kt");
  await writeFile(injectedFilename, "package fixture\nclass UnexpectedSource\n");
  await assert.rejects(prepareAndroidSdk(fixture.options), /Unexpected prepared input/);
  assert.equal(await readFile(injectedFilename, "utf8"), "package fixture\nclass UnexpectedSource\n");
});
