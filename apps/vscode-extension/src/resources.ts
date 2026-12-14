import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";

export const DIMINA_NODE_VERSION = "22.23.5";

export function resolveDiminaStorageDirectory(
  storageUri: { scheme: string; authority: string; fsPath: string },
  isLocalDesktop: boolean,
): string {
  // Native Code - OSS wraps the same local profile path in its userdata scheme.
  const isNativeProfile = storageUri.scheme === "file" || storageUri.scheme === "vscode-userdata" && isLocalDesktop;
  if (!isNativeProfile || storageUri.authority || !isAbsolute(storageUri.fsPath) || storageUri.fsPath.includes("\0")) {
    throw new Error("Dimina requires absolute local filesystem profile storage without a remote authority.");
  }
  return resolve(storageUri.fsPath);
}

export interface DiminaRuntimeManifest {
  schemaVersion: 1;
  kind: "dimina-code-oss-extension";
  nodeVersion: string;
  platform: string;
  arch: string;
  packageManager: "pnpm@10.34.9";
  compilerVersion: string;
  typescriptVersion: string;
  paths: {
    nodeExecutable: string;
    compilerDirectory: string;
    compilerEntry: string;
    typescriptEntry: string;
    serviceEntry: string;
    templateDirectory: string;
    extensionEntry: string;
    lockfile: string;
    nodeLicense: string;
    notices: string;
    templateSource: string;
  };
  integrity: {
    nodeSha256: string;
    compilerEntrySha256: string;
    typescriptEntrySha256: string;
    serviceBundleSha256: string;
    extensionBundleSha256: string;
    lockfileSha256: string;
    nodeLicenseSha256: string;
    noticesSha256: string;
    templateSourceSha256: string;
  };
  nodeLicenseSource: string;
  distribution: "private-internal-validation-only";
  preview?: { directory: "runtime/preview"; manifestSha256: string };
}

export interface DiminaResources {
  source: "bundled" | "development";
  nodeExecutable: string;
  compilerEntry: string;
  serviceEntry: string;
  templateDirectory: string;
  toolchainDirectory: string;
  previewDirectory?: string;
  manifest?: DiminaRuntimeManifest;
}

export interface DiminaResourceOptions {
  extensionPath: string;
  nodeExecutable?: string;
  toolchainDirectory?: string;
  developmentMode?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInside(directoryPath: string, filePath: string): boolean {
  const relativePath = relative(directoryPath, filePath);
  return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

function hasPath(filePath: string): boolean {
  try { lstatSync(filePath); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function readJson(filePath: string): unknown {
  try { return JSON.parse(readFileSync(filePath, "utf8")); }
  catch { throw new Error(`Cannot read Dimina resource JSON: ${filePath}. Reassemble the extension payload.`); }
}

function resolveRequiredPath(rootPath: string, relativePath: string, directory = false): string {
  if (!relativePath || isAbsolute(relativePath) || win32.isAbsolute(relativePath) || /[\\:\0]/.test(relativePath) ||
      relativePath.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Invalid Dimina relative resource path: ${relativePath}.`);
  }
  const resourcePath = join(rootPath, ...relativePath.split("/"));
  let actualPath: string;
  try {
    actualPath = realpathSync(resourcePath);
    const resourceStatus = statSync(actualPath);
    if (directory ? !resourceStatus.isDirectory() : !resourceStatus.isFile()) throw new Error("Unexpected resource type.");
  } catch {
    throw new Error(`Missing or invalid bundled Dimina resource: ${resourcePath}. Reassemble the extension payload; source fallback is disabled.`);
  }
  if (!isInside(rootPath, actualPath)) throw new Error(`Dimina resource escapes its payload: ${resourcePath}.`);
  return actualPath;
}

function verifySha256(filePath: string, expectedDigest: unknown, resourceName: string): void {
  if (typeof expectedDigest !== "string" || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error(`Invalid Dimina SHA-256 metadata: ${resourceName}.`);
  const actualDigest = createHash("sha256").update(readFileSync(filePath)).digest("hex");
  if (actualDigest !== expectedDigest) throw new Error(`Dimina resource SHA-256 mismatch: ${resourceName}. Reassemble the extension payload.`);
}

function resolveBundledPreview(rootPath: string, previewMetadata: unknown): string | undefined {
  if (previewMetadata === undefined) return undefined;
  if (!isRecord(previewMetadata) || previewMetadata.directory !== "runtime/preview") throw new Error("Unsupported Dimina preview resource layout.");
  const previewDirectory = resolveRequiredPath(rootPath, previewMetadata.directory, true);
  const manifestPath = resolveRequiredPath(rootPath, "runtime/preview/asset-manifest.json");
  verifySha256(manifestPath, previewMetadata.manifestSha256, "preview/asset-manifest.json");
  const manifest = readJson(manifestPath);
  if (!isRecord(manifest) || manifest.schemaVersion !== 1 || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw new Error("Invalid Dimina preview asset manifest.");
  }
  for (const asset of manifest.files) {
    if (!isRecord(asset) || typeof asset.path !== "string") throw new Error("Invalid Dimina preview asset entry.");
    const assetPath = resolveRequiredPath(previewDirectory, asset.path);
    verifySha256(assetPath, asset.sha256, `preview/${asset.path}`);
  }
  for (const assetPath of ["index.html", "host.js", "host.css", "runtime/assets/container.js", "runtime/assets/index.css", "runtime/pageFrame.html"]) resolveRequiredPath(previewDirectory, assetPath);
  return previewDirectory;
}

function resolveBundledResources(extensionPath: string): DiminaResources {
  const rootPath = realpathSync(extensionPath);
  const manifestPath = resolveRequiredPath(rootPath, "dimina-runtime.json");
  const manifestValue = readJson(manifestPath);
  if (!isRecord(manifestValue) || manifestValue.schemaVersion !== 1 || manifestValue.kind !== "dimina-code-oss-extension") {
    throw new Error("Unsupported Dimina runtime manifest version or kind. Reassemble the extension payload.");
  }
  if (manifestValue.nodeVersion !== DIMINA_NODE_VERSION || manifestValue.packageManager !== "pnpm@10.34.9") {
    throw new Error(`Dimina runtime requires the pinned Node ${DIMINA_NODE_VERSION} and pnpm 10.34.9 payload.`);
  }
  if (manifestValue.platform !== process.platform || manifestValue.arch !== process.arch) {
    throw new Error(`Dimina runtime platform/arch mismatch: payload ${String(manifestValue.platform)}/${String(manifestValue.arch)}, editor ${process.platform}/${process.arch}. Install a matching payload.`);
  }
  if (!isRecord(manifestValue.paths) || !isRecord(manifestValue.integrity) ||
      typeof manifestValue.compilerVersion !== "string" || !manifestValue.compilerVersion ||
      typeof manifestValue.typescriptVersion !== "string" || !manifestValue.typescriptVersion ||
      typeof manifestValue.nodeLicenseSource !== "string" || !manifestValue.nodeLicenseSource ||
      manifestValue.distribution !== "private-internal-validation-only") {
    throw new Error("Invalid Dimina runtime manifest metadata. Reassemble the extension payload.");
  }

  const expectedPaths: DiminaRuntimeManifest["paths"] = {
    nodeExecutable: process.platform === "win32" ? "runtime/node.exe" : "runtime/node",
    compilerDirectory: "runtime/compiler",
    compilerEntry: "runtime/compiler/node_modules/@dimina/compiler/dist/bin/index.js",
    typescriptEntry: "runtime/compiler/node_modules/typescript/lib/typescript.js",
    serviceEntry: "runtime/compiler/tool-service.cjs",
    templateDirectory: "runtime/templates/miniprogram",
    extensionEntry: "dist/extension.cjs",
    lockfile: "runtime/pnpm-lock.yaml",
    nodeLicense: "runtime/licenses/NODE_LICENSE",
    notices: "THIRD_PARTY_NOTICES.md",
    templateSource: "runtime/templates/SOURCE.json",
  };
  const resolvedPaths = {} as Record<keyof DiminaRuntimeManifest["paths"], string>;
  for (const pathName of Object.keys(expectedPaths) as (keyof DiminaRuntimeManifest["paths"])[]) {
    const manifestResourcePath = manifestValue.paths[pathName];
    if (typeof manifestResourcePath !== "string") throw new Error(`Missing Dimina runtime path: ${pathName}.`);
    // Schema 1 has one fixed, relative layout, including when a machine override is set.
    resolvedPaths[pathName] = resolveRequiredPath(rootPath, manifestResourcePath, pathName === "compilerDirectory" || pathName === "templateDirectory");
    if (manifestResourcePath !== expectedPaths[pathName]) throw new Error(`Unexpected Dimina runtime layout for ${pathName}: ${manifestResourcePath}.`);
  }
  resolveRequiredPath(rootPath, `${expectedPaths.compilerDirectory}/package.json`);
  resolveRequiredPath(rootPath, `${expectedPaths.templateDirectory}/catalog.json`);
  for (const [packageName, expectedVersion] of [["@dimina/compiler", manifestValue.compilerVersion], ["typescript", manifestValue.typescriptVersion]]) {
    const packageManifest = readJson(resolveRequiredPath(rootPath, `${expectedPaths.compilerDirectory}/node_modules/${packageName}/package.json`));
    if (!isRecord(packageManifest) || packageManifest.version !== expectedVersion) throw new Error(`Dimina deployed ${packageName} version mismatch. Reassemble the extension payload.`);
  }

  const integrityPaths: Record<keyof DiminaRuntimeManifest["integrity"], keyof DiminaRuntimeManifest["paths"]> = {
    nodeSha256: "nodeExecutable",
    compilerEntrySha256: "compilerEntry",
    typescriptEntrySha256: "typescriptEntry",
    serviceBundleSha256: "serviceEntry",
    extensionBundleSha256: "extensionEntry",
    lockfileSha256: "lockfile",
    nodeLicenseSha256: "nodeLicense",
    noticesSha256: "notices",
    templateSourceSha256: "templateSource",
  };
  for (const digestName of Object.keys(integrityPaths) as (keyof DiminaRuntimeManifest["integrity"])[]) {
    verifySha256(resolvedPaths[integrityPaths[digestName]], manifestValue.integrity[digestName], integrityPaths[digestName]);
  }
  const templateSource = readJson(resolvedPaths.templateSource);
  if (!isRecord(templateSource) || templateSource.schemaVersion !== 1 || templateSource.sourceDirectory !== "templates/miniprogram" ||
      !Array.isArray(templateSource.files) || !templateSource.files.length) throw new Error("Invalid Dimina fixed template provenance. Reassemble the extension payload.");
  for (const templateFile of templateSource.files) {
    if (!isRecord(templateFile) || typeof templateFile.path !== "string") throw new Error("Invalid Dimina fixed template file metadata.");
    const templatePath = resolveRequiredPath(rootPath, `${expectedPaths.templateDirectory}/${templateFile.path}`);
    verifySha256(templatePath, templateFile.sha256, `template/${templateFile.path}`);
  }
  return {
    source: "bundled",
    nodeExecutable: resolvedPaths.nodeExecutable,
    compilerEntry: resolvedPaths.compilerEntry,
    serviceEntry: resolvedPaths.serviceEntry,
    templateDirectory: resolvedPaths.templateDirectory,
    toolchainDirectory: dirname(resolvedPaths.compilerDirectory),
    previewDirectory: resolveBundledPreview(rootPath, manifestValue.preview),
    manifest: manifestValue as unknown as DiminaRuntimeManifest,
  };
}

function resolveConfiguredFile(filePath: string, description: string, directory = false): string {
  if (!isAbsolute(filePath)) throw new Error(`Dimina ${description} must be an absolute path: ${filePath}.`);
  try {
    const actualPath = realpathSync(filePath);
    const pathStatus = statSync(actualPath);
    if (directory ? !pathStatus.isDirectory() : !pathStatus.isFile()) throw new Error("Unexpected resource type.");
    return actualPath;
  } catch { throw new Error(`Missing Dimina ${description}: ${filePath}. Prepare the development toolchain or correct the machine setting.`); }
}

function resolveConfiguredCompiler(toolchainDirectory: string): string {
  const compilerDirectory = resolveConfiguredFile(join(toolchainDirectory, "compiler"), "compiler directory", true);
  resolveConfiguredFile(join(compilerDirectory, "package.json"), "compiler/package.json");
  let compilerPackageEntry: string;
  try { compilerPackageEntry = createRequire(join(compilerDirectory, "package.json")).resolve("@dimina/compiler"); }
  catch { throw new Error(`Cannot resolve @dimina/compiler inside ${compilerDirectory}. Deploy the production compiler dependencies first.`); }
  const compilerEntry = resolveConfiguredFile(join(dirname(compilerPackageEntry), "bin/index.js"), "compiler entry");
  if (!isInside(compilerDirectory, compilerEntry)) throw new Error("The configured compiler resolves outside its deployed toolchain; repository dependency fallback is not supported.");
  return compilerEntry;
}

function isSourceExtension(extensionPath: string): boolean {
  const repositoryDirectory = resolve(extensionPath, "../..");
  return basename(extensionPath) === "vscode-extension" && basename(dirname(extensionPath)) === "apps" &&
    ["src/extension.ts", "src/tool-service-client.ts"].every((sourcePath) => existsSync(join(extensionPath, sourcePath))) &&
    ["package.json", "scripts/build-extension.mjs", "apps/tool-service/src/main.ts"].every((sourcePath) => existsSync(join(repositoryDirectory, sourcePath)));
}

export function resolveDiminaResources(options: DiminaResourceOptions): DiminaResources {
  if (!isAbsolute(options.extensionPath)) throw new Error("Dimina extensionPath must be an absolute path.");
  let resources: DiminaResources;
  if (hasPath(join(options.extensionPath, "dimina-runtime.json"))) {
    resources = resolveBundledResources(options.extensionPath);
  } else {
    if (!options.developmentMode && !isSourceExtension(options.extensionPath)) {
      throw new Error("Missing bundled dimina-runtime.json. Reinstall or assemble the Dimina built-in extension; source repository fallback is disabled outside extension development.");
    }
    const repositoryDirectory = resolve(options.extensionPath, "../..");
    const toolchainDirectory = resolveConfiguredFile(options.toolchainDirectory || join(repositoryDirectory, "apps/studio/resources/toolchain"), "development toolchain directory", true);
    const nodeExecutable = resolveConfiguredFile(options.nodeExecutable || join(toolchainDirectory, process.platform === "win32" ? "node.exe" : "node"), "Node executable");
    resources = {
      source: "development", toolchainDirectory, nodeExecutable,
      compilerEntry: resolveConfiguredCompiler(toolchainDirectory),
      serviceEntry: resolveConfiguredFile(join(repositoryDirectory, "apps/tool-service/dist/main.cjs"), "development tool service (run pnpm build:extension)"),
      templateDirectory: resolveConfiguredFile(join(repositoryDirectory, "templates/miniprogram"), "development template directory", true),
      previewDirectory: existsSync(join(options.extensionPath, "dist/preview/index.html")) ? resolveConfiguredFile(join(options.extensionPath, "dist/preview"), "development preview directory", true) : undefined,
    };
    resolveConfiguredFile(join(resources.templateDirectory, "catalog.json"), "development template catalog");
  }
  if (options.toolchainDirectory && resources.source === "bundled") {
    const toolchainDirectory = resolveConfiguredFile(options.toolchainDirectory, "toolchain directory machine setting", true);
    resources = {
      ...resources, toolchainDirectory,
      nodeExecutable: options.nodeExecutable || resolveConfiguredFile(join(toolchainDirectory, process.platform === "win32" ? "node.exe" : "node"), "configured toolchain Node executable"),
      compilerEntry: resolveConfiguredCompiler(toolchainDirectory),
    };
  }
  if (options.nodeExecutable) resources.nodeExecutable = resolveConfiguredFile(options.nodeExecutable, "Node executable machine setting");
  return resources;
}
