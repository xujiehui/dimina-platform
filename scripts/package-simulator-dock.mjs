import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const bundlePath = "out/vs/workbench/workbench.desktop.main.js";
const adapterFilename = "out/vs/workbench/dimina-simulator-dock.mjs";
const adapterImport = 'import { installSimulatorDock } from "./dimina-simulator-dock.mjs";\n';
const calculateDigest = (contents) => createHash("sha256").update(contents).digest("hex");
const calculateNativeChecksum = (contents) => createHash("sha256").update(contents).digest("base64").replace(/=+$/, "");

export const simulatorDockPatches = [
  {
    name: "native-grid-host",
    original: "        this.createWorkbenchLayout();\n        this.layout();",
    replacement: `        this.createWorkbenchLayout();
        this.diminaSimulatorPart = installSimulatorDock(this, {
          Part, Emitter, CancellationTokenSource, ExtensionIdentifier, mainWindow,
          storage: accessor.get(IStorageService), theme: accessor.get(IThemeService),
          webviews: accessor.get(IWebviewService), webviewViews: accessor.get(IWebviewViewService),
          origins: new ExtensionKeyedWebviewOriginStore("webviewViews.origins", accessor.get(IStorageService)),
          commands: CommandsRegistry, log: accessor.get(ILogService),
          commandService: accessor.get(ICommandService), contextKeys: accessor.get(IContextKeyService),
          workspace: accessor.get(IWorkspaceContextService),
          webviewViewPurpose: "webviewView", invisibleSize: Sizing.Invisible, leftDirection: 2, downDirection: 1
        });
        this.layout();`,
  },
  // The locked root has title/banner, middle row, status. The toolbar inserts a
  // fifth root child, so all four absolute native middle-row moves must follow.
  {
    name: "toolbar-activity-left-row",
    original: "      this.workbenchGrid.moveViewTo(this.activityBarPartView, [2, 0]);",
    replacement: "      this.workbenchGrid.moveViewTo(this.activityBarPartView, [this.diminaSimulatorPart ? 3 : 2, 0]);",
  },
  {
    name: "toolbar-activity-right-row",
    original: "      this.workbenchGrid.moveViewTo(this.activityBarPartView, [2, -1]);",
    replacement: "      this.workbenchGrid.moveViewTo(this.activityBarPartView, [this.diminaSimulatorPart ? 3 : 2, -1]);",
  },
  {
    name: "toolbar-chat-right-row",
    original: "        this.workbenchGrid.moveViewTo(this.auxiliaryBarPartView, [2, -1]);",
    replacement: "        this.workbenchGrid.moveViewTo(this.auxiliaryBarPartView, [this.diminaSimulatorPart ? 3 : 2, -1]);",
  },
  {
    name: "toolbar-chat-left-row",
    original: "        this.workbenchGrid.moveViewTo(this.auxiliaryBarPartView, [2, 0]);",
    replacement: "        this.workbenchGrid.moveViewTo(this.auxiliaryBarPartView, [this.diminaSimulatorPart ? 3 : 2, 0]);",
  },
  {
    name: "keep-simulator-outside-code-panel",
    original: "    }\n  }\n  setPanelAlignment(alignment) {",
    replacement: "    }\n    this.diminaSimulatorPart?.restorePosition();\n  }\n  setPanelAlignment(alignment) {",
  },
  {
    name: "independent-visibility",
    original: '      case "workbench.parts.auxiliarybar":\n        return !this.stateModel.getRuntimeValue(LayoutStateKeys.AUXILIARYBAR_HIDDEN);',
    replacement: '      case "workbench.parts.diminaSimulator":\n        return this.diminaSimulatorPart?.visible ?? false;\n      case "workbench.parts.auxiliarybar":\n        return !this.stateModel.getRuntimeValue(LayoutStateKeys.AUXILIARYBAR_HIDDEN);',
  },
  {
    name: "migrate-only-the-former-simulator-container",
    original: "      resetLayout: Boolean(this.layoutOptions?.resetLayout)\n    });\n    this._register(this.stateModel.onDidChangeState",
    replacement: `      resetLayout: Boolean(this.layoutOptions?.resetLayout)
    });
    if (this.storageService.get("workbench.auxiliarybar.activepanelid", 1) === "workbench.view.extension.diminaSimulator") {
      this.stateModel.setRuntimeValue(LayoutStateKeys.AUXILIARYBAR_HIDDEN, true);
      this.storageService.remove("workbench.auxiliarybar.activepanelid", 1);
    }
    this._register(this.stateModel.onDidChangeState`,
  },
];

// An upgrade verifies the already-installed four-seam layout before replacing
// it. Retain that exact transformation, not a fallback that skips integrity.
export const previousSimulatorDockPatches = simulatorDockPatches
  .filter((patch) => !patch.name.startsWith("toolbar-"))
  .map((patch) => patch.name === "native-grid-host" ? {
    ...patch,
    replacement: `        this.createWorkbenchLayout();
        this.diminaSimulatorPart = installSimulatorDock(this, {
          Part, Emitter, CancellationTokenSource, ExtensionIdentifier, mainWindow,
          storage: accessor.get(IStorageService), theme: accessor.get(IThemeService),
          webviews: accessor.get(IWebviewService), webviewViews: accessor.get(IWebviewViewService),
          origins: new ExtensionKeyedWebviewOriginStore("webviewViews.origins", accessor.get(IStorageService)),
          commands: CommandsRegistry, log: accessor.get(ILogService),
          webviewViewPurpose: "webviewView", invisibleSize: Sizing.Invisible, leftDirection: 2
        });
        this.layout();`,
  } : patch);

function replaceExactlyOnce(contents, original, replacement, name) {
  if (contents.split(original).length !== 2) throw new Error(`The locked simulator dock seam changed (${name}); review the workbench adapter.`);
  return contents.replace(original, replacement);
}

export async function packageSimulatorDock(repositoryDirectory, appDirectory) {
  const filename = join(appDirectory, bundlePath);
  const upstreamBundle = await readFile(filename, "utf8");
  let bundle = upstreamBundle;
  for (const patch of simulatorDockPatches) bundle = replaceExactlyOnce(bundle, patch.original, patch.replacement, patch.name);
  bundle = `${adapterImport}${bundle}`;
  const adapter = await readFile(join(repositoryDirectory, "packages/workbench-layout/src/simulator-dock.mjs"), "utf8");
  const productPath = join(appDirectory, "product.json");
  const product = JSON.parse(await readFile(productPath, "utf8"));
  const checksumKeys = [bundlePath.slice(4), adapterFilename.slice(4)];
  if (typeof product.checksums?.[checksumKeys[0]] !== "string" || Object.hasOwn(product.checksums, checksumKeys[1])) {
    throw new Error("The locked product checksum manifest changed; review simulator dock packaging.");
  }
  const originalChecksum = product.checksums[checksumKeys[0]];
  const upstreamProductSha256 = calculateDigest(JSON.stringify(product));
  product.checksums[checksumKeys[0]] = calculateNativeChecksum(bundle);
  product.checksums[checksumKeys[1]] = calculateNativeChecksum(adapter);
  await writeFile(join(appDirectory, adapterFilename), adapter, { flag: "wx" });
  await writeFile(filename, bundle);
  await writeFile(productPath, `${JSON.stringify(product, null, 2)}\n`);
  return {
    schemaVersion: 1, bundle: bundlePath, adapter: adapterFilename,
    upstreamSha256: calculateDigest(upstreamBundle), bundleSha256: calculateDigest(bundle), adapterSha256: calculateDigest(adapter),
    originalChecksum, upstreamProductSha256, productSha256: calculateDigest(JSON.stringify(product)),
    seams: simulatorDockPatches.map((patch) => patch.name),
  };
}

// Return the authenticated prior stage so the startup-default receipt can be
// checked too; both transformations affect the same native workbench bundle.
export async function verifySimulatorDock(appDirectory, metadata) {
  const patches = [simulatorDockPatches, previousSimulatorDockPatches].find((candidate) =>
    JSON.stringify(metadata?.seams) === JSON.stringify(candidate.map((patch) => patch.name)));
  if (metadata?.schemaVersion !== 1 || metadata.bundle !== bundlePath || metadata.adapter !== adapterFilename || !patches) {
    throw new Error("Invalid simulator dock receipt.");
  }
  let bundle = await readFile(join(appDirectory, bundlePath), "utf8");
  const adapter = await readFile(join(appDirectory, metadata.adapter), "utf8");
  if (calculateDigest(bundle) !== metadata.bundleSha256 || calculateDigest(adapter) !== metadata.adapterSha256) {
    throw new Error("Simulator dock integrity check failed.");
  }
  const product = JSON.parse(await readFile(join(appDirectory, "product.json"), "utf8"));
  if (calculateDigest(JSON.stringify(product)) !== metadata.productSha256 ||
      product.checksums?.[bundlePath.slice(4)] !== calculateNativeChecksum(bundle) ||
      product.checksums?.[adapterFilename.slice(4)] !== calculateNativeChecksum(adapter)) {
    throw new Error("Simulator dock product checksum integrity check failed.");
  }
  product.checksums[bundlePath.slice(4)] = metadata.originalChecksum;
  delete product.checksums[adapterFilename.slice(4)];
  if (calculateDigest(JSON.stringify(product)) !== metadata.upstreamProductSha256) {
    throw new Error("Simulator dock upstream product integrity check failed.");
  }
  bundle = replaceExactlyOnce(bundle, adapterImport, "", "adapter-import");
  for (const patch of [...patches].reverse()) bundle = replaceExactlyOnce(bundle, patch.replacement, patch.original, patch.name);
  if (calculateDigest(bundle) !== metadata.upstreamSha256) throw new Error("Simulator dock upstream integrity check failed.");
  return bundle;
}
