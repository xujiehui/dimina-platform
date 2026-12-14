import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";
import { buildIdePreview } from "./build-ide-preview.mjs";

export async function buildExtension() {
  await Promise.all([
    buildIdePreview("apps/vscode-extension/dist/preview"),
    bundle({
      entryPoints: ["apps/vscode-extension/src/extension.ts"],
      outfile: "apps/vscode-extension/dist/extension.cjs",
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node18",
      sourcemap: true,
      tsconfig: "tsconfig.json",
      external: ["vscode"],
      logLevel: "info",
    }),
    bundle({
      entryPoints: ["apps/tool-service/src/main.ts"],
      outfile: "apps/tool-service/dist/main.cjs",
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      sourcemap: true,
      tsconfig: "tsconfig.json",
      external: ["typescript"],
      logLevel: "info",
    }),
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildExtension();
