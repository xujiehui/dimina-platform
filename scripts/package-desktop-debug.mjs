import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build as bundle } from "esbuild";

const bootstrapFilename = "dimina-desktop.mjs";
const bridgeFilename = "dimina-debug-bridge.mjs";
const originalEntry = "./out/main.js";
const calculateDigest = (contents) => createHash("sha256").update(contents).digest("hex");

export async function packageDesktopDebugBridge(repositoryDirectory, appDirectory) {
  const manifestPath = join(appDirectory, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest.main !== originalEntry || manifest.type !== "module") {
    throw new Error("The locked Electron application entry changed; review the desktop debugging bootstrap.");
  }
  await bundle({
    absWorkingDir: repositoryDirectory, entryPoints: ["packages/desktop-debug/src/bridge.ts"],
    outfile: join(appDirectory, bridgeFilename), platform: "node", format: "esm", target: "node22",
    bundle: true, external: ["electron"], logLevel: "info",
  });
  // Leave the upstream entry and its startup/sandbox logic intact. The additive
  // bootstrap supplies a private, runtime-scoped transport before hosts inherit env.
  const bootstrap = `import { startDesktopDebugBridge } from "./${bridgeFilename}";
import "${originalEntry}";
void startDesktopDebugBridge().catch((error) => console.error("[Dimina runtime debugger]", error.message));
`;
  await writeFile(join(appDirectory, bootstrapFilename), bootstrap, { flag: "wx" });
  await writeFile(manifestPath, `${JSON.stringify({ ...manifest, main: `./${bootstrapFilename}` }, null, 2)}\n`);
  return {
    schemaVersion: 1, bootstrap: bootstrapFilename, bridge: bridgeFilename, upstreamEntry: originalEntry,
    bootstrapSha256: calculateDigest(bootstrap), bridgeSha256: calculateDigest(await readFile(join(appDirectory, bridgeFilename))),
    upstreamEntrySha256: calculateDigest(await readFile(join(appDirectory, originalEntry))),
  };
}

export async function verifyDesktopDebugBridge(appDirectory, metadata) {
  if (metadata?.schemaVersion !== 1 || metadata.bootstrap !== bootstrapFilename || metadata.bridge !== bridgeFilename || metadata.upstreamEntry !== originalEntry) {
    throw new Error("Invalid desktop debug bridge receipt.");
  }
  const manifest = JSON.parse(await readFile(join(appDirectory, "package.json"), "utf8"));
  if (manifest.main !== `./${bootstrapFilename}`) throw new Error("The desktop debugging bootstrap entry was changed.");
  for (const [filename, expectedDigest] of [
    [bootstrapFilename, metadata.bootstrapSha256], [bridgeFilename, metadata.bridgeSha256], [originalEntry, metadata.upstreamEntrySha256],
  ]) {
    if (calculateDigest(await readFile(join(appDirectory, filename))) !== expectedDigest) throw new Error(`Desktop debug bridge integrity check failed: ${filename}`);
  }
}
