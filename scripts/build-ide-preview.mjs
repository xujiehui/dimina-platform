import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";
import { preparePreviewAssets } from "./prepare-preview.mjs";

const repositoryDirectory = fileURLToPath(new URL("../", import.meta.url));

export async function buildIdePreview(destinationDirectory) {
  await mkdir(destinationDirectory, { recursive: true });
  await preparePreviewAssets(join(destinationDirectory, "runtime"));
  // Only adapt the pinned copy used by the IDE. Legacy preview assets stay unchanged.
  const containerPath = join(destinationDirectory, "runtime/assets/container.js");
  const containerSource = await readFile(containerPath, "utf8");
  const workerUrlPattern = /new URL\((["'`])\/assets\/service\.js\1,\s*(?:(["'`])\2\s*\+\s*)?import\.meta\.url\)/g;
  if ([...containerSource.matchAll(workerUrlPattern)].length !== 1) throw new Error("The pinned Dimina worker URL changed; review the IDE preview adapter.");
  const presentationWaitPattern = /\(\)=>new Promise\(([A-Za-z_$][\w$]*)=>requestAnimationFrame\(\(\)=>requestAnimationFrame\(\(\)=>\1\(\)\)\)\)/g;
  if ([...containerSource.matchAll(presentationWaitPattern)].length !== 1) throw new Error("The pinned Dimina presentation wait changed; review the IDE preview adapter.");
  const frameScheduler = await bundle({
    absWorkingDir: repositoryDirectory, entryPoints: ["packages/preview-host/src/presentation-frame.ts"],
    bundle: true, platform: "browser", format: "iife", globalName: "__diminaPreviewFrames", target: "es2022", write: false,
  });
  const portableContainer = containerSource.replace(workerUrlPattern, 'new URL("./service.js",import.meta.url)')
    .replace(presentationWaitPattern, "()=>__diminaPreviewFrames.waitForPresentationFrames()");
  const menuGeometryPattern = /getMenuButtonBoundingClientRect\(\)\{[^{}]*return\{[^{}]*\}\}/g;
  if ([...portableContainer.matchAll(menuGeometryPattern)].length !== 1) throw new Error("The pinned Dimina menu geometry changed; review the IDE navigation adapter.");
  // Report the styled capsule in mini-app coordinates, including custom navigation pages.
  const styledContainer = portableContainer.replace(menuGeometryPattern, `getMenuButtonBoundingClientRect() {
    const menuRectangle = this.el.querySelector(".dimina-mini-app-navigation__actions").getBoundingClientRect();
    const applicationRectangle = this.el.getBoundingClientRect();
    const left = menuRectangle.left - applicationRectangle.left;
    const top = menuRectangle.top - applicationRectangle.top;
    return { left, top, right: left + menuRectangle.width, bottom: top + menuRectangle.height,
      width: menuRectangle.width, height: menuRectangle.height, x: left, y: top };
  }`);
  await writeFile(containerPath, `${frameScheduler.outputFiles[0].text}\n${styledContainer}`);
  const pageFramePath = join(destinationDirectory, "runtime/pageFrame.html");
  const pageFrameSource = await readFile(pageFramePath, "utf8");
  await writeFile(pageFramePath, pageFrameSource.replaceAll('"/assets/', '"./assets/'));
  const runtimeCssDirectory = join(destinationDirectory, "runtime/assets");
  for (const filename of await readdir(runtimeCssDirectory)) {
    if (!filename.endsWith(".css")) continue;
    const stylesheetPath = join(runtimeCssDirectory, filename);
    await writeFile(stylesheetPath, (await readFile(stylesheetPath, "utf8")).replaceAll("/images/", "../images/"));
  }
  for (const [entryPoint, runtimeFile] of [["console-service.ts", "service.js"], ["console-render.ts", "pageFrame.js"]]) {
    const consoleBridge = await bundle({
      absWorkingDir: repositoryDirectory,
      entryPoints: [`packages/preview-host/src/${entryPoint}`],
      bundle: true, platform: "browser", format: "iife", target: "es2022", write: false,
    });
    const runtimePath = join(runtimeCssDirectory, runtimeFile);
    // Add a one-way observer only to the IDE's pinned copy, before application code executes.
    await writeFile(runtimePath, `${consoleBridge.outputFiles[0].text}\n${await readFile(runtimePath, "utf8")}`);
  }
  await bundle({
    absWorkingDir: repositoryDirectory,
    entryPoints: ["packages/preview-host/src/ide-main.ts"],
    outfile: join(destinationDirectory, "host.js"),
    bundle: true, platform: "browser", format: "esm", target: "es2022", logLevel: "info",
  });
  await writeFile(join(destinationDirectory, "index.html"), `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dimina isolated runtime</title><link rel="stylesheet" href="./runtime/assets/index.css"><link rel="stylesheet" href="./host.css"></head><body><main id="miniapp"></main><p id="preview-status" role="status">Loading Dimina runtime...</p><script type="module" src="./host.js"></script></body></html>\n`);
  const navigationStyles = await readFile(join(repositoryDirectory, "packages/preview-host/src/navigation.css"), "utf8");
  await writeFile(join(destinationDirectory, "host.css"), `html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#fff}#miniapp{position:absolute;inset:0}#preview-status{position:fixed;inset:auto 0 0;margin:0;padding:7px 10px;background:#fff0;font:12px system-ui;color:#666;pointer-events:none}html[data-preview-ready=true] #preview-status{display:none}\n${navigationStyles}`);
  const files = [];
  async function collectAssets(directoryPath) {
    const entries = await readdir(directoryPath, { withFileTypes: true });
    entries.sort((firstEntry, secondEntry) => firstEntry.name.localeCompare(secondEntry.name, "en"));
    for (const entry of entries) {
      const assetPath = join(directoryPath, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Preview asset must not be a symbolic link: ${assetPath}`);
      if (entry.isDirectory()) await collectAssets(assetPath);
      else if (entry.isFile() && entry.name !== "asset-manifest.json") {
        const contents = await readFile(assetPath);
        files.push({ path: relative(destinationDirectory, assetPath).replaceAll("\\", "/"), sha256: createHash("sha256").update(contents).digest("hex") });
      } else if (!(await lstat(assetPath)).isFile()) throw new Error(`Unsupported preview asset: ${assetPath}`);
    }
  }
  await collectAssets(destinationDirectory);
  const manifest = { schemaVersion: 1, sourcePackage: "@dimina-kit/devkit", version: "0.2.0", files };
  await writeFile(join(destinationDirectory, "asset-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildIdePreview(join(repositoryDirectory, "apps/vscode-extension/dist/preview"));
}
