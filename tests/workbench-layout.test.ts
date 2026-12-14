import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { transform } from "esbuild";
import type * as vscode from "vscode";
import type { initializeDevelopmentWorkbench, initializePreviewDockLayout } from "../apps/vscode-extension/src/workbench-layout.js";

const workbenchLayoutUrl = new URL("../apps/vscode-extension/src/workbench-layout.ts", import.meta.url);
const { code: compiledWorkbenchLayout } = await transform(await readFile(workbenchLayoutUrl, "utf8"), {
  loader: "ts", format: "cjs", target: "node22", sourcefile: fileURLToPath(workbenchLayoutUrl),
});
const previewDockMigrationKey = "dimina.layout.previewDock.v1";

function createLayoutFixture(uriScheme = "dimina-studio") {
  const commands: string[] = [];
  const commandArguments: unknown[][] = [];
  const workspaceValues = new Map<string, unknown>();
  const workspaceUpdates: { key: string; value: unknown }[] = [];
  const context = {
    workspaceState: {
      get: (key: string) => workspaceValues.get(key),
      update: async (key: string, value: unknown) => {
        workspaceValues.set(key, value);
        workspaceUpdates.push({ key, value });
      },
    },
  } as unknown as vscode.ExtensionContext;
  const layoutModule: { exports: {
    initializeDevelopmentWorkbench?: typeof initializeDevelopmentWorkbench;
    initializePreviewDockLayout?: typeof initializePreviewDockLayout;
  } } = { exports: {} };
  runInNewContext(compiledWorkbenchLayout, {
    module: layoutModule,
    exports: layoutModule.exports,
    require: (specifier: string) => {
      assert.equal(specifier, "vscode", "The layout fixture should only need the VS Code API.");
      return {
        env: { uriScheme },
        commands: { executeCommand: async (command: string, ...argumentsList: unknown[]) => {
          commands.push(command);
          commandArguments.push(structuredClone(argumentsList));
        } },
      };
    },
  }, { filename: fileURLToPath(workbenchLayoutUrl) });
  const initializePreviewDock = layoutModule.exports.initializePreviewDockLayout;
  assert.ok(initializePreviewDock, "The fixture must execute the real preview dock initializer.");
  return {
    initializeDevelopmentWorkbench: () => {
      assert.ok(layoutModule.exports.initializeDevelopmentWorkbench, "Execute the actual startup view initializer.");
      return layoutModule.exports.initializeDevelopmentWorkbench(context);
    },
    initializePreviewDock: () => initializePreviewDock(context),
    commands, commandArguments, workspaceValues, workspaceUpdates,
  };
}

test("startup restores the simulator and bottom debugger without toggling Chat or starting a preview", async () => {
  const fixture = createLayoutFixture();
  await fixture.initializeDevelopmentWorkbench();
  assert.deepEqual(fixture.commands, [
    "workbench.action.positionPanelBottom", "workbench.action.alignPanelCenter",
    "dimina.previewSimulator.focus", "dimina.debuggerConsole.focus",
  ]);
  assert.deepEqual(fixture.commandArguments, [[], [], [{ preserveFocus: true }], [{ preserveFocus: true }]]);
});

test("saved dock migration does not prevent restoring missing development views", async () => {
  const fixture = createLayoutFixture();
  fixture.workspaceValues.set(previewDockMigrationKey, true);
  await fixture.initializeDevelopmentWorkbench();
  assert.deepEqual(fixture.commands, ["dimina.previewSimulator.focus", "dimina.debuggerConsole.focus"]);
  assert.deepEqual(fixture.workspaceUpdates, [], "Restoring visibility must not reposition a customized panel.");
});

test("startup development views do not change VS Code or Code OSS extension-development windows", async () => {
  for (const uriScheme of ["code-oss", "vscode"]) {
    const fixture = createLayoutFixture(uriScheme);
    await fixture.initializeDevelopmentWorkbench();
    assert.deepEqual(fixture.commands, []);
    assert.deepEqual(fixture.workspaceUpdates, []);
  }
});

test("the preview dock initializes bottom then center only once without overriding later manual layout", async () => {
  const fixture = createLayoutFixture();
  await fixture.initializePreviewDock();
  const initialCommands = ["workbench.action.positionPanelBottom", "workbench.action.alignPanelCenter"];
  assert.deepEqual(fixture.commands, initialCommands);
  assert.equal(fixture.workspaceValues.get(previewDockMigrationKey), true);
  assert.deepEqual(fixture.workspaceUpdates, [{ key: previewDockMigrationKey, value: true }]);

  await fixture.initializePreviewDock();
  assert.deepEqual(fixture.commands, initialCommands, "Later activation must not reposition a panel the user has moved or aligned manually.");
  assert.deepEqual(fixture.workspaceUpdates, [{ key: previewDockMigrationKey, value: true }]);
});

test("preview dock migration leaves non-Dimina schemes and their workspace state untouched", async () => {
  for (const uriScheme of ["code-oss", "vscode"]) {
    const fixture = createLayoutFixture(uriScheme);
    await fixture.initializePreviewDock();
    assert.deepEqual(fixture.commands, []);
    assert.deepEqual(fixture.workspaceUpdates, []);
    assert.equal(fixture.workspaceValues.has(previewDockMigrationKey), false);
  }
});
