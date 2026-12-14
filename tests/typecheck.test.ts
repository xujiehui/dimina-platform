import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { dirname, join, win32 } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import typescript from "typescript";
import type { Diagnostic } from "@dimina-studio/contracts";
import type { RegularFileEntry } from "../packages/tool-core/src/filesystem.js";

test("Windows snapshot typechecking reads standard libraries without allowing files outside the snapshot", async (testContext) => {
  // Exercise the real compiler host with Windows paths even on non-Windows development machines.
  const require = createRequire(import.meta.url);
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL("../packages/tool-core/src/typecheck.ts", import.meta.url))],
    bundle: true, platform: "node", format: "esm", write: false,
    plugins: [{
      name: "windows-path-semantics",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^node:path$/ }, () => ({ path: "node:path/win32", external: true }));
        pluginBuild.onResolve({ filter: /^typescript$/ }, () => ({ path: pathToFileURL(require.resolve("typescript")).href, external: true }));
      },
    }],
  });
  const { checkSnapshotTypes } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`) as {
    checkSnapshotTypes(sourceDirectory: string, sourceFiles: RegularFileEntry[]): Diagnostic[];
  };
  const actualLibraryDirectory = dirname(typescript.getDefaultLibFilePath({}));
  const windowsLibraryDirectory = "D:\\dimina-tools\\typescript\\lib";
  const sourceDirectory = "D:\\snapshots\\miniapp";
  const sourcePath = win32.join(sourceDirectory, "app.ts");
  const outsidePath = win32.resolve(sourceDirectory, "../outside.ts");
  const sourceContents = new Map([
    [sourcePath, 'export const title: string = "ready";\n'],
    [outsidePath, 'export const outside = "must not be read";\n'],
  ]);
  const accessedPaths: string[] = [];
  const readSystemFile = typescript.sys.readFile;
  const systemFileExists = typescript.sys.fileExists;
  function getLibraryPath(filename: string): string | undefined {
    const absolutePath = win32.resolve(filename);
    return win32.dirname(absolutePath) === windowsLibraryDirectory ? join(actualLibraryDirectory, win32.basename(absolutePath)) : undefined;
  }
  testContext.mock.method(typescript.sys, "getExecutingFilePath", () => win32.join(windowsLibraryDirectory, "typescript.js"));
  testContext.mock.method(typescript.sys, "readFile", (filename: string) => {
    const absolutePath = win32.resolve(filename);
    accessedPaths.push(absolutePath);
    const libraryPath = getLibraryPath(filename);
    return sourceContents.get(absolutePath) ?? (libraryPath ? readSystemFile(libraryPath) : undefined);
  });
  testContext.mock.method(typescript.sys, "fileExists", (filename: string) => {
    const libraryPath = getLibraryPath(filename);
    return sourceContents.has(win32.resolve(filename)) || Boolean(libraryPath && systemFileExists(libraryPath));
  });
  testContext.mock.method(typescript.sys, "directoryExists", (filename: string) => [sourceDirectory, windowsLibraryDirectory].includes(win32.resolve(filename)));
  testContext.mock.method(typescript.sys, "getDirectories", () => []);

  assert.deepEqual(checkSnapshotTypes(sourceDirectory, [{ path: "app.ts", size: sourceContents.get(sourcePath)!.length }]), []);
  assert.ok(accessedPaths.includes(win32.join(windowsLibraryDirectory, "lib.es2022.d.ts")));
  assert.ok(accessedPaths.includes(win32.join(windowsLibraryDirectory, "lib.dom.d.ts")));

  sourceContents.set(sourcePath, '/// <reference path="../outside.ts" />\nexport const title: string = "ready";\n');
  const diagnostics = checkSnapshotTypes(sourceDirectory, [{ path: "app.ts", size: sourceContents.get(sourcePath)!.length }]);
  assert.ok(diagnostics.some((diagnostic) => diagnostic.message.includes("TS6053") && diagnostic.message.includes("outside.ts")));
  assert.ok(!accessedPaths.includes(outsidePath), "Normalizing the standard library directory must not broaden the snapshot read allowlist.");
});
