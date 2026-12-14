import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, copyFile, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const companionDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function buildAndroidApi34({
  appDirectory = companionDirectory,
  outputFilename = "Dimina-Preview-api34-arm64.apk",
  environmentOverrides = {},
  requiredArchiveEntries = [],
  validateApk,
} = {}) {
  const repositoryDirectory = resolve(appDirectory, "../..");
  const require = createRequire(join(appDirectory, "package.json"));
  const sdkEnvironment = { ...process.env, ...environmentOverrides };
  const sdkDirectory = sdkEnvironment.ANDROID_HOME || sdkEnvironment.ANDROID_SDK_ROOT ||
    (process.platform === "darwin" ? join(homedir(), "Library/Android/sdk") : join(homedir(), "Android/Sdk"));
  const buildToolsDirectory = join(sdkDirectory, "build-tools/34.0.0");
  const environment = {
    ...process.env, ANDROID_HOME: sdkDirectory, ANDROID_SDK_ROOT: sdkDirectory,
    DIMINA_PREVIEW_TARGET: "android", NODE_BINARY: process.execPath,
    ...environmentOverrides,
  };

  async function run(executable, argumentsList, workingDirectory = appDirectory, collectOutput = false) {
    return new Promise((resolveCommand, rejectCommand) => {
      const child = spawn(executable, argumentsList, {
        cwd: workingDirectory, env: environment, shell: false, windowsHide: true,
        stdio: collectOutput ? ["ignore", "pipe", "inherit"] : "inherit",
      });
      let output = "";
      child.stdout?.on("data", (chunk) => { output += chunk; });
      child.once("error", rejectCommand);
      child.once("close", (code, signal) => code === 0 ? resolveCommand(output) :
        rejectCommand(new Error(`${executable} failed (${code ?? signal}). No successful APK is reported.`)));
    });
  }

  for (const resource of [
    "platforms/android-34/android.jar", "build-tools/34.0.0/aapt",
    "ndk/26.1.10909125/source.properties", "cmake/3.22.1/bin/cmake",
  ]) await access(join(sdkDirectory, resource));
  await run(process.execPath, [join(companionDirectory, "scripts/prepare-android-sdk.mjs"), ...process.argv.slice(2),
    "--destination", join(appDirectory, "vendor/dimina-api34-base")]);
  const androidDirectory = join(appDirectory, "android");
  const packageManifest = JSON.parse(await readFile(join(appDirectory, "package.json"), "utf8"));
  const appPackageName = packageManifest.name.replaceAll("/", "-");
  try {
    await access(join(androidDirectory, ".dimina-api34-native.json"));
  } catch {
    try {
      const status = await lstat(androidDirectory);
      if (status.isSymbolicLink() || !status.isDirectory()) throw new Error("Refusing to replace an unsafe native project path.");
      const backupDirectory = join(repositoryDirectory, ".cache/native-project-backups");
      await mkdir(backupDirectory, { recursive: true });
      const backupPath = join(backupDirectory, `${appPackageName}-android-${Date.now()}`);
      await rename(androidDirectory, backupPath);
      console.log(`Preserved the previous native project at ${backupPath}`);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const expoCli = require.resolve("expo/bin/cli");
  await run(process.execPath, [expoCli, "prebuild", "--platform", "android", "--no-install"]);
  await writeFile(join(androidDirectory, ".dimina-api34-native.json"), `${JSON.stringify({ compileSdk: 34, expoVersion: "51.0.39" })}\n`);
  // Write SDK location only to the generated native project, never to global Gradle configuration.
  await writeFile(join(androidDirectory, "local.properties"), `sdk.dir=${sdkDirectory.replace(/\\/g, "\\\\").replace(/:/g, "\\:")}\n`);
  const wrapper = process.platform === "win32" ? "gradlew.bat" : "./gradlew";
  await run(wrapper, [
    ":app:assembleRelease", "-PreactNativeArchitectures=arm64-v8a", "--no-daemon", "--console=plain",
    "-Dorg.gradle.internal.http.connectionTimeout=20000", "-Dorg.gradle.internal.http.socketTimeout=60000",
    ...(environment.DIMINA_ANDROID_BUILD_VERBOSE === "1" ? ["--info"] : []),
  ], androidDirectory);
  const apkPath = join(androidDirectory, "app/build/outputs/apk/release/app-release.apk");
  const badging = await run(join(buildToolsDirectory, "aapt"), ["dump", "badging", apkPath], appDirectory, true);
  if (!/^package:.* compileSdkVersion='34'(?: |$)/m.test(badging) ||
      !/^sdkVersion:'26'$/m.test(badging) || !/^targetSdkVersion:'34'$/m.test(badging) ||
      !/^native-code: 'arm64-v8a'\s*$/m.test(badging)) {
    throw new Error("APK metadata does not match compileSdk 34 / targetSdk 34 / minSdk 26 / ARM64-only. No APK is published.");
  }
  const archiveEntries = new Set((await run(join(buildToolsDirectory, "aapt"), ["list", apkPath], appDirectory, true)).split(/\r?\n/));
  const requiredEntries = [
    "assets/index.android.bundle", "assets/jssdk/config.json", "assets/jssdk/main.zip",
    "lib/arm64-v8a/libdimina.so", "lib/arm64-v8a/libhermes.so",
    ...requiredArchiveEntries,
  ];
  if (requiredEntries.some((entry) => !archiveEntries.has(entry))) {
    throw new Error("The APK is missing its bundled application, Dimina runtime, ARM64 engines or required resources. No APK is published.");
  }
  await run(join(buildToolsDirectory, "apksigner"), ["verify", "--verbose", apkPath]);
  const apkContent = await readFile(apkPath);
  if (validateApk) await validateApk({ apkPath, apkContent, archiveEntries });
  const outputDirectory = join(repositoryDirectory, "out/mobile");
  await mkdir(outputDirectory, { recursive: true });
  const outputPath = join(outputDirectory, outputFilename);
  await copyFile(apkPath, outputPath);
  const report = {
    success: true, compileSdk: 34, targetSdk: 34, minSdk: 26, abi: "arm64-v8a",
    apkPath: outputPath, bytes: apkContent.length,
    sha256: createHash("sha256").update(apkContent).digest("hex"),
    verifiedResources: requiredEntries,
    signing: "internal Expo template debug key; not a production release identity",
    deviceRunVerified: false,
  };
  await writeFile(`${outputPath}.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await buildAndroidApi34();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
