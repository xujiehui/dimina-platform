import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryDirectory = resolve(appDirectory, "../..");
const environmentOverrides = { DIMINA_EXAMPLES_TARGET: "android" };
const catalogArchiveEntry = "assets/DiminaMiniPrograms.bundle/catalog.json";

try {
  await new Promise((resolvePreparation, rejectPreparation) => {
    const child = spawn(process.execPath, [join(appDirectory, "scripts/prepare-mini-programs.mjs")], {
      cwd: appDirectory,
      env: { ...process.env, ...environmentOverrides },
      shell: false,
      windowsHide: true,
      stdio: "inherit",
    });
    child.once("error", rejectPreparation);
    child.once("close", (code, signal) => code === 0 ? resolvePreparation() :
      rejectPreparation(new Error(`Mini program preparation failed (${code ?? signal}). No APK is published.`)));
  });

  const catalogContent = await readFile(join(appDirectory, "assets/mini-programs/catalog.json"));
  const catalog = JSON.parse(catalogContent.toString("utf8"));
  if (catalog.schemaVersion !== 1 || !Array.isArray(catalog.entries) || catalog.entries.length !== 8) {
    throw new Error("Expected a schemaVersion 1 mini program catalog with exactly eight entries. No APK is published.");
  }
  const templateIds = new Set();
  for (const entry of catalog.entries) {
    if (typeof entry?.id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(entry.id) || templateIds.has(entry.id)) {
      throw new Error("The mini program catalog contains an invalid or duplicate template id. No APK is published.");
    }
    if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(entry.sha256) ||
        !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) {
      throw new Error(`The mini program catalog has invalid integrity metadata for ${entry.id}. No APK is published.`);
    }
    templateIds.add(entry.id);
  }
  const requiredArchiveEntries = [
    catalogArchiveEntry,
    ...catalog.entries.map((entry) => `assets/DiminaMiniPrograms.bundle/${entry.id}.zip`),
  ];
  const requiredArchiveEntrySet = new Set(requiredArchiveEntries);
  const repositoryRequire = createRequire(join(repositoryDirectory, "package.json"));
  const { unzipSync } = repositoryRequire("fflate");
  const { buildAndroidApi34 } = await import("../../preview-companion/scripts/build-android-api34.mjs");

  await buildAndroidApi34({
    appDirectory,
    outputFilename: "Dimina-Examples-api34-arm64.apk",
    environmentOverrides,
    requiredArchiveEntries,
    validateApk: ({ apkContent }) => {
      const archiveContents = unzipSync(apkContent, {
        filter: (entry) => requiredArchiveEntrySet.has(entry.name),
      });
      const packagedCatalog = archiveContents[catalogArchiveEntry];
      if (!packagedCatalog || !Buffer.from(packagedCatalog).equals(catalogContent)) {
        throw new Error("The APK mini program catalog differs from the prepared catalog. No APK is published.");
      }
      for (const entry of catalog.entries) {
        const archiveFilename = `assets/DiminaMiniPrograms.bundle/${entry.id}.zip`;
        const packagedArchive = archiveContents[archiveFilename];
        if (!packagedArchive || packagedArchive.length !== entry.bytes ||
            createHash("sha256").update(packagedArchive).digest("hex") !== entry.sha256.toLowerCase()) {
          throw new Error(`The APK mini program ZIP does not match its catalog size or SHA-256: ${entry.id}. No APK is published.`);
        }
      }
      console.log(`Verified ${catalog.entries.length} bundled mini program ZIP sizes and SHA-256 hashes against catalog.json.`);
    },
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
