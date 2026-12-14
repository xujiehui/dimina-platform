import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const bundlePath = "out/vs/workbench/workbench.desktop.main.js";
const upstreamDefault = [
  '"workbench.secondarySideBar.defaultVisibility": {',
  '        "type": "string",',
  '        "enum": ["hidden", "visibleInWorkspace", "visible", "maximizedInWorkspace", "maximized"],',
  '        "default": "visibleInWorkspace",',
].join("\n");
const startupDefault = upstreamDefault.replace('"default": "visibleInWorkspace"', '"default": "hidden"');
const calculateDigest = (contents) => createHash("sha256").update(contents).digest("hex");

function replaceExactlyOnce(contents, original, replacement) {
  if (contents.split(original).length !== 2) {
    throw new Error("The locked native startup visibility declaration changed; review the startup layout default before packaging.");
  }
  return contents.replace(original, replacement);
}

export async function packageStartupLayout(appDirectory) {
  const filename = join(appDirectory, bundlePath);
  const upstreamBundle = await readFile(filename, "utf8");
  // This native default is read before the first layout. Extension defaults are
  // registered later and cannot prevent the initial Chat panel from flashing.
  const bundle = replaceExactlyOnce(upstreamBundle, upstreamDefault, startupDefault);
  await writeFile(filename, bundle);
  return {
    schemaVersion: 1, bundle: bundlePath, defaultVisibility: "hidden",
    upstreamSha256: calculateDigest(upstreamBundle), bundleSha256: calculateDigest(bundle),
  };
}

export async function verifyStartupLayout(appDirectory, metadata, verifiedPriorStage) {
  if (metadata?.schemaVersion !== 1 || metadata.bundle !== bundlePath || metadata.defaultVisibility !== "hidden") {
    throw new Error("Invalid startup layout receipt.");
  }
  const bundle = verifiedPriorStage ?? await readFile(join(appDirectory, bundlePath), "utf8");
  const upstreamBundle = replaceExactlyOnce(bundle, startupDefault, upstreamDefault);
  if (calculateDigest(bundle) !== metadata.bundleSha256 || calculateDigest(upstreamBundle) !== metadata.upstreamSha256) {
    throw new Error("Startup layout integrity check failed.");
  }
}
