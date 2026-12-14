#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const scriptFilename = fileURLToPath(import.meta.url);
const defaultWorkspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));
const defaultVersionsPath = fileURLToPath(new URL("./android-api34-versions.json", import.meta.url));
const ownerFilename = ".dimina-api34-owner.json";
const manifestFilename = "dimina-api34-source.json";
const ownerIdentifier = "dimina-preview-companion.prepare-android-sdk";
const generatedDirectories = [
  "android/.gradle", "android/.kotlin", "android/build",
  "android/dimina/build", "android/dimina/.cxx", "android/dimina/.externalNativeBuild",
  "android/engine_qjs/build", "android/engine_qjs/.cxx", "android/engine_qjs/.externalNativeBuild",
  "android/dimina/src/androidTest/assets/generated",
];
const archiveRoots = [
  "android/build.gradle.kts",
  "android/settings.gradle.kts",
  "android/gradle.properties",
  "android/gradlew",
  "android/gradlew.bat",
  "android/gradle",
  "android/dimina",
  "android/engine_qjs",
  "cmake",
  "native",
  "third_party",
  "shared/jssdk",
];
const releaseHostTestsBlock = `// Release AAR behavior (including host-controlled debugging) needs its own regression run.
androidComponents {
    beforeVariants(selector().withBuildType("release")) { variant ->
        variant.hostTests[com.android.build.api.variant.HostTestBuilder.UNIT_TEST_TYPE]?.enable = true
    }
}

`;

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function calculateSha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

function calculateGitBlob(contents) {
  return createHash("sha1").update(`blob ${contents.length}\0`).update(contents).digest("hex");
}

function runGit(sourceRoot, argumentsList, encoding = "utf8") {
  return execFileSync("git", ["-C", sourceRoot, ...argumentsList], {
    encoding,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

async function inspectPath(filename) {
  try {
    return await lstat(filename);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function containsPath(parentDirectory, candidatePath) {
  const relativePath = relative(parentDirectory, candidatePath);
  return relativePath === "" || (!isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${sep}`));
}

async function ensurePlainDirectories(workspaceRoot, pathSegments) {
  let directory = workspaceRoot;
  for (const segment of pathSegments) {
    directory = join(directory, segment);
    try {
      await mkdir(directory);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const metadata = await lstat(directory);
    requireCondition(metadata.isDirectory() && !metadata.isSymbolicLink(), `Refusing non-directory or symlink cache path: ${directory}`);
  }
  return directory;
}

async function readPlainFile(sourceRoot, relativeFilename) {
  requireCondition(!isAbsolute(relativeFilename) && containsPath(sourceRoot, resolve(sourceRoot, relativeFilename)), `Unsafe input path: ${relativeFilename}`);
  const pathSegments = relativeFilename.split("/");
  let filename = sourceRoot;
  for (const [segmentIndex, segment] of pathSegments.entries()) {
    filename = join(filename, segment);
    const metadata = await lstat(filename);
    const isLastSegment = segmentIndex === pathSegments.length - 1;
    requireCondition(!metadata.isSymbolicLink() && (isLastSegment ? metadata.isFile() : metadata.isDirectory()), `Refusing non-regular prepared input: ${filename}`);
  }
  return readFile(filename);
}

function replaceOnce(contents, original, replacement, description) {
  requireCondition(contents.split(original).length === 2, `Pinned upstream layout changed (${description}); refusing an approximate patch.`);
  return contents.replace(original, () => replacement);
}

function patchVersionCatalog(contents, versionLock) {
  let patchedContents = replaceOnce(
    contents,
    "# Keep Android dependencies compatible with compileSdk 35, including transitive dependencies.",
    "# Isolated API 34 compatibility policy; see dimina-api34-source.json at the source root.",
    "version catalog comment",
  );
  for (const [versionName, versionPolicy] of Object.entries(versionLock.versions)) {
    if (versionPolicy.original === null) continue;
    const originalLine = `${versionName} = "${versionPolicy.original}"\n`;
    const replacementLine = versionPolicy.compatible === null ? "" : `${versionName} = "${versionPolicy.compatible}"\n`;
    patchedContents = replaceOnce(patchedContents, originalLine, replacementLine, `version ${versionName}`);
  }
  const addedVersions = Object.entries(versionLock.versions)
    .filter(([, versionPolicy]) => versionPolicy.original === null)
    .map(([versionName, versionPolicy]) => `${versionName} = "${versionPolicy.compatible}"\n`)
    .join("");
  patchedContents = replaceOnce(patchedContents, "\n[libraries]\n", `\n${addedVersions}\n[libraries]\n`, "explicit Compose versions");
  patchedContents = replaceOnce(
    patchedContents,
    'androidx-compose-bom = { group = "androidx.compose", name = "compose-bom", version.ref = "composeBom" }\n',
    "",
    "remove direct Compose BOM alias",
  );
  for (const libraryAlias of ["androidx-ui", "androidx-ui-graphics", "androidx-ui-tooling", "androidx-ui-tooling-preview", "androidx-ui-test-manifest", "androidx-ui-test-junit4", "ui-tooling", "androidx-material3"]) {
    const libraryLine = patchedContents.split("\n").find((line) => line.startsWith(`${libraryAlias} = `));
    requireCondition(libraryLine && !libraryLine.includes("version"), `Unexpected unversioned library alias: ${libraryAlias}`);
    const versionName = libraryAlias === "androidx-material3" ? "composeMaterial3" : "composeUi";
    patchedContents = replaceOnce(patchedContents, libraryLine, libraryLine.replace(" }", `, version.ref = "${versionName}" }`), `library ${libraryAlias}`);
  }
  return replaceOnce(
    patchedContents,
    "[plugins]\n",
    '[plugins]\nkotlin-android = { id = "org.jetbrains.kotlin.android", version.ref = "kotlin" }\n',
    "explicit Kotlin Android plugin alias",
  );
}

function createPatches(sourceRoot, commit, versionLock) {
  const patches = new Map();
  function patchFile(relativeFilename, patchContents) {
    const original = runGit(sourceRoot, ["show", `${commit}:${relativeFilename}`]);
    patches.set(relativeFilename, Buffer.from(patchContents(original), "utf8"));
  }
  patchFile("android/gradle/libs.versions.toml", (contents) => patchVersionCatalog(contents, versionLock));
  patchFile("android/build.gradle.kts", (contents) => replaceOnce(
    contents,
    "    alias(libs.plugins.android.library) apply false\n",
    "    alias(libs.plugins.android.library) apply false\n    alias(libs.plugins.kotlin.android) apply false\n",
    "root Kotlin Android plugin",
  ));
  for (const moduleName of ["dimina", "engine_qjs"]) {
    patchFile(`android/${moduleName}/build.gradle.kts`, (contents) => {
      let patchedContents = replaceOnce(
        contents,
        "    alias(libs.plugins.android.library)\n",
        "    alias(libs.plugins.android.library)\n    alias(libs.plugins.kotlin.android)\n",
        `${moduleName} Kotlin Android plugin`,
      );
      patchedContents = replaceOnce(patchedContents, `    compileSdk = ${versionLock.compileSdk.original}\n`, `    compileSdk = ${versionLock.compileSdk.compatible}\n`, `${moduleName} compileSdk`);
      if (moduleName === "dimina") {
        patchedContents = replaceOnce(patchedContents, releaseHostTestsBlock, "", "AGP 9 release host-unit-test-only configuration");
        patchedContents = replaceOnce(patchedContents, "    implementation(platform(libs.androidx.compose.bom))\n", "", "direct Compose BOM dependency");
      }
      return patchedContents;
    });
  }
  patchFile("android/settings.gradle.kts", (contents) => {
    const withoutToolchainDownload = replaceOnce(
      contents,
      'plugins {\n    id("org.gradle.toolchains.foojay-resolver-convention") version "0.10.0"\n}\n',
      "",
      "automatic JDK download plugin",
    );
    return replaceOnce(
      withoutToolchainDownload,
      'rootProject.name = "Dimina Android"\ninclude(":app")\ninclude(":engine_qjs")\ninclude(":dimina")\n\n// Optional vendor adapter: applications include :map-amap only when they choose AMap.\ninclude(":map-amap")\n',
      'rootProject.name = "Dimina API 34 SDK"\ninclude(":dimina")\ninclude(":engine_qjs")\n',
      "independent two-module SDK settings",
    );
  });
  patchFile("android/gradle/wrapper/gradle-wrapper.properties", (contents) => {
    const patchedContents = replaceOnce(contents, `gradle-${versionLock.gradle.original}-bin.zip`, `gradle-${versionLock.gradle.compatible}-bin.zip`, "Gradle wrapper version");
    return replaceOnce(patchedContents, versionLock.gradle.originalSha256, versionLock.gradle.sha256, "Gradle wrapper checksum");
  });
  patchFile("android/dimina/src/main/kotlin/com/didi/dimina/api/network/NetworkApi.kt", (contents) => {
    const start = contents.indexOf("        internal fun requestResult(");
    const end = contents.indexOf("        internal fun deliverNetworkResult(", start);
    requireCondition(start >= 0 && end > start, "Pinned HTTP response adapter layout changed.");
    const responseAdapter = contents.slice(start, end);
    requireCondition(responseAdapter.split("response.body").length === 5, "Unexpected HTTP response body access count.");
    const checkedAdapter = replaceOnce(
      responseAdapter.replaceAll("response.body", "responseBody"),
      "            JSONObject().apply {\n",
      '            JSONObject().apply {\n                val responseBody = requireNotNull(response.body) { "HTTP response body is missing" }\n',
      "OkHttp 4 nullable response body contract",
    );
    let compatibleContents = contents.slice(0, start) + checkedAdapter + contents.slice(end);
    compatibleContents = replaceOnce(compatibleContents,
      'val contentType = response.body.contentType()',
      'val contentType = requireNotNull(response.body) { "HTTP response body is missing" }.contentType()',
      "OkHttp 4 download content type body contract");
    return replaceOnce(compatibleContents,
      '        val body = response.body\n',
      '        val body = requireNotNull(response.body) { "HTTP response body is missing" }\n',
      "OkHttp 4 download stream body contract");
  });
  return patches;
}

function readArchivePlan(sourceRoot, commit) {
  const rootNames = runGit(sourceRoot, ["ls-tree", "-z", "--name-only", commit]).split("\0").filter(Boolean);
  const licenseRoots = rootNames.filter((name) => /^(?:LICENSE|NOTICE)(?:[._-].*)?$/i.test(name));
  requireCondition(licenseRoots.includes("LICENSE"), "Pinned upstream LICENSE is missing.");
  const paths = [...archiveRoots, ...licenseRoots].sort();
  const treeOutput = runGit(sourceRoot, ["ls-tree", "-r", "-z", commit, "--", ...paths]);
  const entries = treeOutput.split("\0").filter(Boolean).map((entry) => {
    const separatorIndex = entry.indexOf("\t");
    const [mode, objectType, objectId] = entry.slice(0, separatorIndex).split(" ");
    const filename = entry.slice(separatorIndex + 1);
    requireCondition(objectType === "blob" && ["100644", "100755"].includes(mode), `Unsupported archive entry (no symlinks/submodules allowed): ${filename}`);
    requireCondition(!filename.split("/").some((segment) => segment === ".." || segment === ".") && !isAbsolute(filename), `Unsafe archive filename: ${filename}`);
    return { filename, mode, objectId };
  });
  for (const archivePath of paths) {
    requireCondition(entries.some(({ filename }) => filename === archivePath || filename.startsWith(`${archivePath}/`)), `Missing pinned native resource: ${archivePath}`);
  }
  return { paths, entries };
}

async function verifyNoUnexpectedInputs(targetDirectory, archivePlan) {
  const allowedFiles = new Set([ownerFilename, manifestFilename, "android/local.properties", ...archivePlan.entries.map((entry) => entry.filename)]);
  const generatedAssets = new Map(archivePlan.entries
    .filter((entry) => entry.filename.startsWith("shared/jssdk/"))
    .map((entry) => [entry.filename.replace("shared/jssdk/", "android/dimina/src/main/assets/jssdk/"), entry.objectId]));
  for (const filename of generatedAssets.keys()) allowedFiles.add(filename);
  const allowedDirectories = new Set(generatedDirectories);
  for (const filename of [...allowedFiles, ...generatedDirectories]) {
    const segments = filename.split("/");
    while (segments.length > 1) {
      segments.pop();
      allowedDirectories.add(segments.join("/"));
    }
  }
  async function visitDirectory(relativeDirectory = "") {
    for (const entry of await readdir(join(targetDirectory, relativeDirectory), { withFileTypes: true })) {
      const filename = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      requireCondition(!entry.isSymbolicLink(), `Refusing symlinked prepared input: ${filename}`);
      if (generatedDirectories.includes(filename) && entry.isDirectory()) continue;
      if (entry.isDirectory()) {
        requireCondition(allowedDirectories.has(filename), `Unexpected prepared input directory: ${filename}`);
        await visitDirectory(filename);
      } else {
        requireCondition(entry.isFile() && allowedFiles.has(filename), `Unexpected prepared input: ${filename}`);
        if (generatedAssets.has(filename)) {
          requireCondition(calculateGitBlob(await readPlainFile(targetDirectory, filename)) === generatedAssets.get(filename), `Generated JS SDK asset changed: ${filename}`);
        }
      }
    }
  }
  await visitDirectory();
}

async function inspectPreparedInputs(targetDirectory, archivePlan, patches) {
  const inputs = {};
  for (const entry of archivePlan.entries) {
    const contents = await readPlainFile(targetDirectory, entry.filename);
    const expectedBlob = patches.has(entry.filename) ? calculateGitBlob(patches.get(entry.filename)) : entry.objectId;
    requireCondition(calculateGitBlob(contents) === expectedBlob, `Prepared input changed; refusing to overwrite: ${entry.filename}`);
    const metadata = await lstat(join(targetDirectory, entry.filename));
    if (process.platform !== "win32") {
      requireCondition(Boolean(metadata.mode & 0o111) === (entry.mode === "100755"), `Prepared input executable mode changed: ${entry.filename}`);
    }
    inputs[entry.filename] = { gitBlob: expectedBlob, sha256: calculateSha256(contents), mode: entry.mode };
  }
  await verifyNoUnexpectedInputs(targetDirectory, archivePlan);
  return inputs;
}

/**
 * Export only committed native build inputs. No npm install, Gradle invocation,
 * source-worktree mutation, prebuilt AAR replacement, or JNI stubbing occurs.
 * workspaceRoot/versionsPath are injectable so safety tests use temporary repos.
 */
export async function prepareAndroidSdk({ workspaceRoot = defaultWorkspaceRoot, sourcePath, versionsPath = defaultVersionsPath, destinationPath } = {}) {
  const canonicalWorkspaceRoot = await realpath(resolve(workspaceRoot));
  const sourceRoot = await realpath(resolve(sourcePath ?? join(canonicalWorkspaceRoot, ".cache/dimina-upstream")));
  const upstream = JSON.parse(await readFile(join(canonicalWorkspaceRoot, "adapters/react-native/upstream.json"), "utf8"));
  requireCondition(/^[0-9a-f]{40}$/.test(upstream.commit), "upstream.json must pin a full 40-character commit.");
  const commit = upstream.commit;
  const repositoryRoot = await realpath(runGit(sourceRoot, ["rev-parse", "--show-toplevel"]).trim());
  requireCondition(repositoryRoot === sourceRoot, "--source must name the upstream Git repository root, not a nested directory.");
  requireCondition(runGit(sourceRoot, ["rev-parse", "HEAD"]).trim() === commit, `Upstream HEAD must match pinned commit ${commit}.`);
  const lockContents = await readFile(versionsPath);
  const versionLock = JSON.parse(lockContents);
  requireCondition(destinationPath === undefined || isAbsolute(destinationPath), "SDK destinationPath must be absolute.");
  const targetDirectory = destinationPath ? resolve(destinationPath) :
    join(canonicalWorkspaceRoot, ".cache/mobile-api34-sdk", `${commit}-kotlin2.0.21-r5-base`);
  requireCondition(containsPath(canonicalWorkspaceRoot, targetDirectory) && targetDirectory !== canonicalWorkspaceRoot,
    "The API 34 destination must stay inside its workspace.");
  requireCondition(!containsPath(sourceRoot, targetDirectory) && !containsPath(targetDirectory, sourceRoot), "Source and isolated output paths must not overlap.");
  requireCondition(versionLock.schemaVersion === 1 && versionLock.upstreamCommit === commit, "Version policy must match the pinned upstream commit.");
  requireCondition(versionLock.compileSdk.compatible === 34 && versionLock.jdk === 17, "Expected the API 34 / host JDK 17 policy.");
  requireCondition(versionLock.versions.kotlin.original === upstream.android.minimumKotlinCompilerVersion &&
    versionLock.versions.kotlin.compatible === "2.0.21", "Expected the explicitly rebuilt Kotlin 2.0.21 source variant, not the published AAR.");
  const archivePlan = readArchivePlan(sourceRoot, commit);
  const patches = createPatches(sourceRoot, commit, versionLock);
  const sourceWorktreeDirty = runGit(sourceRoot, ["status", "--porcelain=v1", "-z"]).length > 0;
  const owner = { schemaVersion: 1, owner: ownerIdentifier, upstreamCommit: commit };
  const preparation = {
    scriptSha256: calculateSha256(await readFile(scriptFilename)),
    versionLockSha256: calculateSha256(lockContents),
    archiveMethod: "git -c core.autocrlf=false -c core.eol=lf archive --format=tar <pinned-commit> -- <native-resource-paths>",
    worktreePolicy: "Ignore all tracked and untracked worktree changes; export only pinned Git objects.",
    patchStrategy: [
      "Patch six build/configuration files plus an explicit non-null check in the OkHttp 4 response adapter; retain all runtime features and JNI sources.",
      "Use AGP 8.7.3, compileSdk 34, Gradle 8.14.3 and explicitly apply Kotlin Android in both SDK modules.",
      "Rebuild with matching Kotlin/Compose/serialization plugins 2.0.21 and compatible runtime dependencies; preserve JNI externalNativeBuild.",
      "Remove only the AGP 9 release host-unit-test enablement block; use explicit Compose UI/Material3 versions.",
      "Include only dimina and engine_qjs; remove Foojay automatic JDK download and use host JDK 17.",
    ],
  };
  await ensurePlainDirectories(canonicalWorkspaceRoot, relative(canonicalWorkspaceRoot, dirname(targetDirectory)).split(sep));
  const targetMetadata = await inspectPath(targetDirectory);
  let reused = false;
  if (targetMetadata) {
    requireCondition(targetMetadata.isDirectory() && !targetMetadata.isSymbolicLink(), `Refusing non-directory or symlink output: ${targetDirectory}`);
    let existingOwner;
    try {
      existingOwner = JSON.parse((await readPlainFile(targetDirectory, ownerFilename)).toString("utf8"));
    } catch {
      throw new Error(`Refusing existing output without a valid owner marker: ${targetDirectory}`);
    }
    requireCondition(JSON.stringify(existingOwner) === JSON.stringify(owner), `Refusing output owned by another task or commit: ${targetDirectory}`);
    const manifest = JSON.parse((await readPlainFile(targetDirectory, manifestFilename)).toString("utf8"));
    requireCondition(manifest.schemaVersion === 1 && manifest.upstream.commit === commit && JSON.stringify(manifest.preparation) === JSON.stringify(preparation), "Prepared output has a different policy or script revision; remove only this explicitly owner-marked cache before regenerating.");
    const inputs = await inspectPreparedInputs(targetDirectory, archivePlan, patches);
    requireCondition(JSON.stringify(manifest.inputs) === JSON.stringify(inputs) && JSON.stringify(manifest.versionLock) === JSON.stringify(versionLock) && JSON.stringify(manifest.archivePaths) === JSON.stringify(archivePlan.paths), "Prepared output manifest does not match the pinned source and version policy.");
    reused = true;
  } else {
    // Exclusive creation also protects a previously absent, unowned empty directory
    // that another process might create between inspection and preparation.
    await mkdir(targetDirectory);
    await writeFile(join(targetDirectory, ownerFilename), `${JSON.stringify(owner, null, 2)}\n`, { flag: "wx" });
    try {
      // The exported SDK must match Git blobs, not this machine's checkout line endings.
      const archive = runGit(sourceRoot, ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "archive", "--format=tar", commit, "--", ...archivePlan.paths], null);
      execFileSync("tar", ["-xf", "-", "-C", targetDirectory], { input: archive, stdio: ["pipe", "pipe", "pipe"] });
      for (const [relativeFilename, contents] of patches) {
        await writeFile(join(targetDirectory, relativeFilename), contents);
      }
      const inputs = await inspectPreparedInputs(targetDirectory, archivePlan, patches);
      const manifest = {
        schemaVersion: 1,
        upstream: { repository: upstream.repository, commit },
        preparation,
        archivePaths: archivePlan.paths,
        versionLock,
        inputs,
      };
      await writeFile(join(targetDirectory, manifestFilename), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    } catch (error) {
      // Retain the owner-marked partial output for diagnosis. Never recursively
      // delete a directory that might contain a user's intervening changes.
      throw new Error(`Preparation failed in owner-marked cache ${targetDirectory}; inspect it before removing it. ${error.message}`, { cause: error });
    }
  }
  return {
    sourceRoot: targetDirectory,
    androidRoot: join(targetDirectory, "android"),
    manifestPath: join(targetDirectory, manifestFilename),
    upstreamCommit: commit,
    reused,
    sourceWorktreeDirty,
  };
}

function parseArguments(argumentsList) {
  const options = {};
  for (let argumentIndex = 0; argumentIndex < argumentsList.length; argumentIndex += 1) {
    const argument = argumentsList[argumentIndex];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (argument === "--source") {
      requireCondition(!options.sourcePath && argumentsList[argumentIndex + 1] && !argumentsList[argumentIndex + 1].startsWith("-"), "--source requires one upstream repository path.");
      options.sourcePath = argumentsList[++argumentIndex];
    } else if (argument === "--destination") {
      requireCondition(!options.destinationPath && argumentsList[argumentIndex + 1] && !argumentsList[argumentIndex + 1].startsWith("-"), "--destination requires one workspace-local absolute path.");
      options.destinationPath = resolve(argumentsList[++argumentIndex]);
    } else if (!argument.startsWith("-") && !options.sourcePath) {
      options.sourcePath = argument;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === scriptFilename) {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      console.log("Usage: node apps/preview-companion/scripts/prepare-android-sdk.mjs [--source <upstream-git-root>] [--destination <absolute-directory>]");
      console.log("Defaults to .cache/dimina-upstream. Emits JSON paths for the isolated native source / included build. Does not build an APK.");
    } else {
      console.log(JSON.stringify(await prepareAndroidSdk(options), null, 2));
    }
  } catch (error) {
    console.error(`[prepare-android-sdk] ${error.message}`);
    process.exitCode = 1;
  }
}
