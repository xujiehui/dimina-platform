import { createHash } from "node:crypto";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

export async function preparePreviewAssets(destinationDirectory) {
  const packageDirectory = join(dirname(require.resolve("@dimina-kit/devkit")), "..");
  const packageMetadata = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"));
  if (packageMetadata.version !== "0.2.0") {
    throw new Error("Preview asset adapter must be reviewed before changing @dimina-kit/devkit 0.2.0");
  }
  const runtimeDirectory = join(packageDirectory, "fe/dimina-fe-container");
  await mkdir(destinationDirectory, { recursive: true });
  await cp(runtimeDirectory, destinationDirectory, { recursive: true });
  const sourceBundle = await readFile(join(runtimeDirectory, "assets/index.js"), "utf8");
  const bootstrapOffset = sourceBundle.indexOf("window.onload=function(){");
  const factoryMatch = sourceBundle.slice(bootstrapOffset).match(/^window\.onload=function\(\)\{let [^,]+,[\w$]+=([\w$]+)\(\{mount:/);
  if (bootstrapOffset < 0 || !factoryMatch) {
    throw new Error("Pinned preview bundle no longer matches the reviewed demo bootstrap");
  }
  // Keep the bundled container, but replace the demo's UI/proxy bootstrap with our own restricted host.
  const containerModule = `${sourceBundle.slice(0, bootstrapOffset)}\nexport { ${factoryMatch[1]} as createContainer };\n`;
  await writeFile(join(destinationDirectory, "assets/container.js"), containerModule);
  const provenance = JSON.parse(await readFile(join(runtimeDirectory, "dimina-version.json"), "utf8"));
  const metadata = {
    sourcePackage: "@dimina-kit/devkit",
    packageVersion: packageMetadata.version,
    ...provenance,
    sourceBundleSha256: createHash("sha256").update(sourceBundle).digest("hex"),
    adaptation: "Replace demo bootstrap with exported container factory; do not use its server or proxy",
  };
  await writeFile(join(destinationDirectory, "provenance.json"), JSON.stringify(metadata, null, 2));
  console.log(`Prepared pinned Web runtime (${provenance.diminaGitHash})`);
}
