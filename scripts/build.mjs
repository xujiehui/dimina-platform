import { chmod, cp, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";
import { build as buildWeb } from "vite";
import { preparePreviewAssets } from "./prepare-preview.mjs";
import { buildExtension } from "./build-extension.mjs";

const repositoryDirectory = fileURLToPath(new URL("../", import.meta.url));
const nodeOptions = {
  bundle: true,
  platform: "node",
  target: "node22",
  sourcemap: true,
  tsconfig: "tsconfig.json",
  external: ["electron", "typescript"],
  logLevel: "info",
};

await mkdir("apps/studio/dist", { recursive: true });
await Promise.all([
  bundle({ ...nodeOptions, entryPoints: ["apps/studio/src/main/index.ts"], outfile: "apps/studio/dist/main.cjs", format: "cjs" }),
  bundle({ ...nodeOptions, entryPoints: ["apps/studio/src/preload/index.ts"], outfile: "apps/studio/dist/preload.cjs", format: "cjs" }),
  bundle({ ...nodeOptions, entryPoints: ["apps/studio/src/utility/index.ts"], outfile: "apps/studio/dist/utility.cjs", format: "cjs" }),
  bundle({
    ...nodeOptions, entryPoints: ["apps/cli/src/main.ts"], outfile: "apps/cli/dist/main.mjs", format: "esm",
    banner: { js: 'import { createRequire as createBundledRequire } from "node:module"; const require = createBundledRequire(import.meta.url);' },
  }),
]);

await buildWeb({
  configFile: false,
  root: "apps/studio",
  base: "./",
  resolve: { alias: { "@dimina-studio/contracts": `${repositoryDirectory}packages/contracts/src/index.ts` } },
  build: { outDir: "dist/renderer", emptyOutDir: true, target: "es2022", chunkSizeWarningLimit: 2000 },
});
await buildWeb({
  configFile: false,
  root: "packages/preview-host",
  base: "./",
  build: { outDir: `${repositoryDirectory}apps/studio/dist/preview`, emptyOutDir: true, target: "es2022" },
});
await preparePreviewAssets("apps/studio/dist/preview/runtime");
const bundledTemplatesDirectory = "apps/studio/resources/templates";
async function removeGeneratedTemplates(directoryPath) {
  let status;
  try { status = await lstat(directoryPath); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (!status.isSymbolicLink()) {
    await chmod(directoryPath, status.isDirectory() ? 0o755 : 0o644);
    if (status.isDirectory()) {
      for (const filename of await readdir(directoryPath)) await removeGeneratedTemplates(join(directoryPath, filename));
    }
  }
  await rm(directoryPath, { recursive: true, force: true });
}
await removeGeneratedTemplates(bundledTemplatesDirectory);
await cp("templates", bundledTemplatesDirectory, {
  recursive: true,
  filter: (sourcePath) => !relative("templates", sourcePath).split(sep).some((segment) => [".dimina", "node_modules", ".git"].includes(segment)),
});
await buildExtension();
console.log("Built CLI, isolated tool process, workbench, local Monaco workers and preview host");
