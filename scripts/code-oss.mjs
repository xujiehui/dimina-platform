import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, open, readFile, realpath, rename, rm, statfs, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { packageDesktopDebugBridge, verifyDesktopDebugBridge } from "./package-desktop-debug.mjs";
import { packageStartupLayout, verifyStartupLayout } from "./package-startup-layout.mjs";
import { packageSimulatorDock, verifySimulatorDock } from "./package-simulator-dock.mjs";

const repositoryDirectory = fileURLToPath(new URL("../", import.meta.url));
const cacheDirectory = join(repositoryDirectory, ".cache/code-oss");
const outputDirectory = join(repositoryDirectory, "out/code-oss");
const receiptFilename = "dimina-code-oss-build.json";
const isolatedTypeConfigurations = {
  "src/tsconfig.json": "./vscode-dts/vscode.d.ts",
  "extensions/tsconfig.base.json": "../src/vscode-dts/vscode.d.ts",
};

export async function readCodeOssConfiguration() {
  const lock = JSON.parse(await readFile(join(repositoryDirectory, "toolchains/code-oss.lock.json"), "utf8"));
  const productOverrides = JSON.parse(await readFile(join(repositoryDirectory, "toolchains/code-oss-product.json"), "utf8"));
  if (lock.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(lock.commit) || !/^\d+\.\d+\.\d+$/.test(lock.version) ||
      !/^npm@10\.\d+\.\d+$/.test(lock.packageManager) || lock.dependencyLockfile !== "package-lock.json" ||
      lock.postinstallScript !== "build/npm/postinstall.js" ||
      lock.repository !== "https://github.com/microsoft/vscode.git") {
    throw new Error("Invalid Code - OSS lock. Update the reviewed lock, not a moving branch or tag.");
  }
  return { lock, productOverrides };
}

export function getSourceDirectory(lock) {
  return join(cacheDirectory, `source-${lock.commit}`);
}

export function getBaseBuildCommands(lock, target) {
  if (!/^npm@10\.\d+\.\d+$/.test(lock.packageManager)) throw new Error("This baseline requires the pinned npm 10 toolchain.");
  if (!lock.buildTargets.includes(target)) throw new Error(`Unsupported build target: ${target}`);
  const runner = ["--yes", `--package=${lock.packageManager}`, "npm"];
  const buildTask = `vscode-${target}${lock.minify === false ? "" : "-min"}`;
  return [
    [...runner, "ci", "--no-audit", "--no-fund"],
    [...runner, "run", "gulp", "--", buildTask],
  ];
}

export function createSourceVerificationRequest(lock, environment = process.env) {
  const token = environment.GH_TOKEN || environment.GITHUB_TOKEN;
  return {
    commandArguments: [
      "api", ...(token ? [] : ["--header", "Authorization: none"]),
      `repos/microsoft/vscode/git/ref/tags/${lock.version}`, "--jq", ".object.sha",
    ],
    environment: { ...environment, GH_TOKEN: token || "public-source-read" },
  };
}

export function preventUpstreamGitConfigurationWrites(source) {
  const statements = [
    "cp.execSync('git config pull.rebase merges');",
    "cp.execSync('git config blame.ignoreRevsFile .git-blame-ignore-revs');",
  ];
  let patchedSource = source;
  for (const statement of statements) {
    if (source.split(statement).length - 1 !== 1) throw new Error("The reviewed upstream Git configuration statements changed; inspect the build patch before proceeding.");
    patchedSource = patchedSource.replaceAll(statement, "// Standalone product assembly does not change Git configuration.");
  }
  return patchedSource;
}

export function isolateVscodeApiTypes(configuration, declarationPath) {
  return {
    ...configuration,
    compilerOptions: {
      ...configuration.compilerOptions,
      paths: { ...configuration.compilerOptions?.paths, vscode: [declarationPath] },
    },
  };
}

export function applyProductOverrides(upstreamProduct, productOverrides, lock) {
  const product = { ...upstreamProduct, ...productOverrides };
  for (const propertyName of lock.disabledProductProperties) delete product[propertyName];
  return product;
}

export function getBuildPrerequisiteProblems(lock, host) {
  const problems = [];
  const target = `${host.platform}-${host.architecture}`;
  if (!lock.buildTargets.includes(target)) problems.push(`Unsupported build target: ${target}. Implemented pipeline targets: ${lock.buildTargets.join(", ")}.`);
  if (host.nodeVersion !== lock.nodeVersion) problems.push(`Build Node must be ${lock.nodeVersion}; current version is ${host.nodeVersion}. The compiler service has a separate Node baseline.`);
  if (host.platform === "darwin") {
    const [majorVersion, minorVersion = 0] = host.macOSVersion.split(".").map(Number);
    const [requiredMajor, requiredMinor] = lock.macOSBuildMinimum.split(".").map(Number);
    if (majorVersion < requiredMajor || majorVersion === requiredMajor && minorVersion < requiredMinor) {
      problems.push(`The locked Code - OSS toolchain requires macOS >=${lock.macOSBuildMinimum}; this Mac runs ${host.macOSVersion}. Use a supported build machine; do not bypass the locked baseline.`);
    }
  }
  return problems;
}

async function runCommand(executable, commandArguments, options = {}) {
  console.log(`[code-oss] ${executable} ${commandArguments.join(" ")}`);
  return new Promise((resolveCommand, rejectCommand) => {
    const child = spawn(executable, commandArguments, {
      cwd: options.cwd ?? repositoryDirectory,
      env: options.env ?? process.env,
      stdio: options.capture ? ["ignore", "pipe", "inherit"] : "inherit",
      shell: false,
    });
    let output = "";
    child.stdout?.on("data", (chunk) => { output += chunk.toString("utf8"); });
    child.once("error", rejectCommand);
    child.once("close", (exitCode, signal) => {
      if (exitCode === 0) resolveCommand(output.trim());
      else rejectCommand(new Error(`${executable} failed (${exitCode ?? signal}).`));
    });
  });
}

async function assertNotSymbolicLink(filePath) {
  try {
    if ((await lstat(filePath)).isSymbolicLink()) throw new Error(`Refusing a symbolic link in a managed build path: ${filePath}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function ensureManagedDirectory(directoryPath) {
  const relativePath = relative(repositoryDirectory, directoryPath);
  if (relativePath.startsWith("..") || relativePath === "") throw new Error("Build directories must be below the product repository.");
  let parentDirectory = repositoryDirectory;
  for (const segment of relativePath.split(/[\\/]/)) {
    parentDirectory = join(parentDirectory, segment);
    await assertNotSymbolicLink(parentDirectory);
    await mkdir(parentDirectory, { recursive: true });
  }
}

async function withBuildLock(operation) {
  await ensureManagedDirectory(cacheDirectory);
  const lockPath = join(cacheDirectory, "operation.lock");
  const lockHandle = await open(lockPath, "wx").catch((error) => {
    if (error.code === "EEXIST") throw new Error(`Another Code - OSS operation may be running. Inspect ${lockPath} before removing a stale lock.`);
    throw error;
  });
  try {
    await lockHandle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    return await operation();
  } finally {
    await lockHandle.close();
    await rm(lockPath);
  }
}

async function validateSource(lock, productOverrides) {
  const sourceDirectory = getSourceDirectory(lock);
  await assertNotSymbolicLink(sourceDirectory);
  const actualCommit = await runCommand("git", ["rev-parse", "HEAD"], { cwd: sourceDirectory, capture: true });
  if (actualCommit !== lock.commit) throw new Error(`Cached source is ${actualCommit}, not locked commit ${lock.commit}. It will not be reset or overwritten.`);
  const changedFiles = await runCommand("git", ["diff", "HEAD", "--name-only"], { cwd: sourceDirectory, capture: true });
  const postinstallPath = lock.postinstallScript;
  const allowedSourceChanges = new Set(["product.json", postinstallPath, ...Object.keys(isolatedTypeConfigurations)]);
  if (changedFiles.split("\n").some((filePath) => filePath && !allowedSourceChanges.has(filePath))) {
    throw new Error(`Unexpected upstream source changes; refusing to build: ${changedFiles}`);
  }
  const untrackedFiles = await runCommand("git", ["ls-files", "--others", "--exclude-standard"], { cwd: sourceDirectory, capture: true });
  if (untrackedFiles) throw new Error(`Unexpected untracked upstream inputs; refusing to build: ${untrackedFiles}`);
  const upstreamPackage = JSON.parse(await readFile(join(sourceDirectory, "package.json"), "utf8"));
  const nodeVersion = (await readFile(join(sourceDirectory, ".nvmrc"), "utf8")).trim();
  const nativeConfiguration = await readFile(join(sourceDirectory, ".npmrc"), "utf8");
  const electronVersion = /^target\s*=\s*"?([^"\r\n]+)"?\s*$/m.exec(nativeConfiguration)?.[1];
  if (upstreamPackage.version !== lock.version || upstreamPackage.devDependencies?.electron !== lock.electronVersion ||
      electronVersion !== lock.electronVersion || nodeVersion !== lock.nodeVersion) {
    throw new Error("Locked source metadata does not match the reviewed Code - OSS toolchain.");
  }
  const upstreamProduct = JSON.parse(await runCommand("git", ["show", "HEAD:product.json"], { cwd: sourceDirectory, capture: true }));
  const product = applyProductOverrides(upstreamProduct, productOverrides, lock);
  const actualProduct = JSON.parse(await readFile(join(sourceDirectory, "product.json"), "utf8"));
  if (changedFiles.split("\n").includes("product.json") && JSON.stringify(actualProduct) !== JSON.stringify(product)) {
    throw new Error("Cached product.json has unexpected edits. The source will not be overwritten.");
  }
  const upstreamPostinstall = await runCommand("git", ["show", `HEAD:${postinstallPath}`], { cwd: sourceDirectory, capture: true });
  const patchedPostinstall = preventUpstreamGitConfigurationWrites(upstreamPostinstall);
  const actualPostinstall = (await readFile(join(sourceDirectory, postinstallPath), "utf8")).trim();
  if (actualPostinstall !== upstreamPostinstall && actualPostinstall !== patchedPostinstall) {
    throw new Error("Cached postinstall script has unexpected edits; refusing to overwrite it.");
  }
  const typeConfigurationPatches = [];
  for (const [configurationPath, declarationPath] of Object.entries(isolatedTypeConfigurations)) {
    const upstreamConfiguration = JSON.parse(await runCommand("git", ["show", `HEAD:${configurationPath}`], { cwd: sourceDirectory, capture: true }));
    const patchedConfiguration = isolateVscodeApiTypes(upstreamConfiguration, declarationPath);
    const actualConfiguration = JSON.parse(await readFile(join(sourceDirectory, configurationPath), "utf8"));
    if (JSON.stringify(actualConfiguration) !== JSON.stringify(upstreamConfiguration) &&
        JSON.stringify(actualConfiguration) !== JSON.stringify(patchedConfiguration)) {
      throw new Error(`Unexpected changes in ${configurationPath}; refusing to overwrite them.`);
    }
    typeConfigurationPatches.push({ path: configurationPath, contents: `${JSON.stringify(patchedConfiguration, null, 2)}\n` });
  }
  return { product, upstreamPackage, patchedPostinstall, typeConfigurationPatches };
}

async function prepareSource(lock, productOverrides) {
  const sourceDirectory = getSourceDirectory(lock);
  try {
    await lstat(sourceDirectory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const temporarySource = join(cacheDirectory, `source-${randomUUID()}.staging`);
    const githubExecutable = process.env.DIMINA_GH || "gh";
    const verificationRequest = createSourceVerificationRequest(lock);
    const remoteCommit = await runCommand(githubExecutable, verificationRequest.commandArguments, {
      env: verificationRequest.environment, capture: true,
    });
    if (remoteCommit !== lock.commit) throw new Error(`Remote tag no longer matches the reviewed commit: ${remoteCommit}`);
    // Git handles the public source transfer; gh verifies the repository's pinned release ref first.
    await runCommand("git", [
      "-c", "http.version=HTTP/1.1", "-c", "http.lowSpeedLimit=1024", "-c", "http.lowSpeedTime=90",
      "clone", "--progress", "--depth", "1", "--branch", lock.version, lock.repository, temporarySource,
    ]);
    const clonedCommit = await runCommand("git", ["rev-parse", "HEAD"], { cwd: temporarySource, capture: true });
    if (clonedCommit !== lock.commit) throw new Error(`Tag resolved to ${clonedCommit}, not locked ${lock.commit}. Staging source retained for inspection.`);
    await rename(temporarySource, sourceDirectory);
  }
  const { product, patchedPostinstall, typeConfigurationPatches } = await validateSource(lock, productOverrides);
  await writeFile(join(sourceDirectory, "product.json"), `${JSON.stringify(product, null, 2)}\n`);
  await writeFile(join(sourceDirectory, lock.postinstallScript), `${patchedPostinstall}\n`);
  for (const configurationPatch of typeConfigurationPatches) {
    await writeFile(join(sourceDirectory, configurationPatch.path), configurationPatch.contents);
  }
  await writeFile(join(cacheDirectory, `source-${lock.commit}.json`), `${JSON.stringify({
    schemaVersion: 1, repository: lock.repository, version: lock.version, commit: lock.commit,
    nodeVersion: lock.nodeVersion, packageManager: lock.packageManager, electronVersion: lock.electronVersion,
    upstreamLockSha256: digest(await readFile(join(sourceDirectory, lock.dependencyLockfile))),
    productSha256: digest(JSON.stringify(product)),
    buildOnlyPatch: { path: lock.postinstallScript, reason: "Remove two upstream Git configuration writes; preserve all dependency installation and checks.", sha256: digest(patchedPostinstall) },
    typeResolutionPatches: typeConfigurationPatches.map((configurationPatch) => ({
      path: configurationPatch.path, sha256: digest(configurationPatch.contents),
      reason: "Bind vscode imports to this locked source's API declaration, not ancestor workspace @types/vscode; retain all existing type checks.",
    })),
    scope: "Source prepared and product configuration applied; not a built or runnable IDE.",
  }, null, 2)}\n`);
  console.log(`[code-oss] Fixed source prepared: ${sourceDirectory}`);
}

async function inspectBuildHost(lock, minimumFreeDiskGiB = lock.minimumFreeDiskGiB) {
  const macOSVersion = process.platform === "darwin"
    ? await runCommand("sw_vers", ["-productVersion"], { capture: true }) : "";
  const host = { platform: process.platform, architecture: process.arch, nodeVersion: process.versions.node, macOSVersion };
  const problems = getBuildPrerequisiteProblems(lock, host);
  const filesystem = await statfs(repositoryDirectory);
  const availableGiB = Number(filesystem.bavail) * Number(filesystem.bsize) / 1024 ** 3;
  if (availableGiB < minimumFreeDiskGiB) problems.push(`At least ${minimumFreeDiskGiB} GiB free disk is required; available: ${availableGiB.toFixed(1)} GiB.`);
  return { host, availableGiB: Math.round(availableGiB * 10) / 10, problems };
}

export function getPackagedPaths(productRoot, platform, product) {
  return platform === "darwin" ? {
    appDirectory: join(productRoot, `${product.nameLong}.app`, "Contents/Resources/app"),
    // The locked 1.106 build brands the bundle but keeps Electron's executable name.
    executable: join(productRoot, `${product.nameLong}.app`, "Contents/MacOS/Electron"),
  } : {
    appDirectory: join(productRoot, "resources/app"),
    executable: join(productRoot, product.applicationName),
  };
}

export async function verifyPackagedProduct(productRoot, lock, productOverrides) {
  await assertNotSymbolicLink(productRoot);
  const receipt = JSON.parse(await readFile(join(productRoot, receiptFilename), "utf8"));
  if (receipt.schemaVersion !== 1 || receipt.commit !== lock.commit || receipt.version !== lock.version ||
      receipt.productOverridesSha256 !== digest(JSON.stringify(productOverrides)) || !lock.buildTargets.includes(receipt.target)) {
    throw new Error("Product receipt does not match the locked base and product configuration. Build the Code - OSS product first.");
  }
  const [platform, architecture] = receipt.target.split("-");
  const paths = getPackagedPaths(productRoot, platform, productOverrides);
  const packagedProduct = JSON.parse(await readFile(join(paths.appDirectory, "product.json"), "utf8"));
  const packagedPackage = JSON.parse(await readFile(join(paths.appDirectory, "package.json"), "utf8"));
  if (packagedProduct.commit !== lock.commit || packagedProduct.applicationName !== productOverrides.applicationName || packagedPackage.version !== lock.version) {
    throw new Error("Packaged application identity does not match the fixed Code - OSS product.");
  }
  if (receipt.desktopDebug) await verifyDesktopDebugBridge(paths.appDirectory, receipt.desktopDebug);
  const priorWorkbenchStage = receipt.simulatorDock ? await verifySimulatorDock(paths.appDirectory, receipt.simulatorDock) : undefined;
  if (receipt.startupLayout) await verifyStartupLayout(paths.appDirectory, receipt.startupLayout, priorWorkbenchStage);
  for (const propertyName of lock.disabledProductProperties) {
    if (packagedProduct[propertyName]) throw new Error(`Disabled Microsoft product integration remains: ${propertyName}`);
  }
  const extensionDirectory = join(paths.appDirectory, "extensions/dimina-tools");
  const extensionManifest = JSON.parse(await readFile(join(extensionDirectory, "package.json"), "utf8"));
  if (extensionManifest.name !== "dimina-tools" || !extensionManifest.publisher) throw new Error("Dimina is not installed as a built-in extension.");
  const manifestContents = await readFile(join(extensionDirectory, "dimina-runtime.json"));
  if (receipt.runtimeManifestSha256 !== digest(manifestContents)) throw new Error("The bundled runtime manifest does not match the product receipt.");
  const runtimeManifest = JSON.parse(manifestContents.toString("utf8"));
  if (runtimeManifest.schemaVersion !== 1 || runtimeManifest.kind !== "dimina-code-oss-extension" ||
      runtimeManifest.nodeVersion !== lock.toolNodeVersion || runtimeManifest.platform !== platform || runtimeManifest.arch !== architecture) {
    throw new Error("The bundled compiler runtime identity does not match the product target.");
  }
  const payloadRoot = await realpath(extensionDirectory);
  const integrityPaths = {
    nodeSha256: "nodeExecutable", compilerEntrySha256: "compilerEntry", typescriptEntrySha256: "typescriptEntry",
    serviceBundleSha256: "serviceEntry", extensionBundleSha256: "extensionEntry", lockfileSha256: "lockfile",
    nodeLicenseSha256: "nodeLicense", noticesSha256: "notices", templateSourceSha256: "templateSource",
  };
  for (const [integrityName, resourceName] of Object.entries(integrityPaths)) {
    const resourcePath = runtimeManifest.paths?.[resourceName];
    if (typeof resourcePath !== "string" || !resourcePath || /[\\:\0]/.test(resourcePath) ||
        isAbsolute(resourcePath) || resourcePath.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
      throw new Error(`Invalid bundled runtime path: ${resourceName}`);
    }
    const actualPath = await realpath(join(payloadRoot, resourcePath));
    const relativePath = relative(payloadRoot, actualPath);
    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) throw new Error(`Bundled runtime resource escapes its payload: ${resourceName}`);
    if (runtimeManifest.integrity?.[integrityName] !== digest(await readFile(actualPath))) throw new Error(`Bundled runtime integrity check failed: ${resourceName}`);
  }
  if (runtimeManifest.preview) {
    if (runtimeManifest.preview.directory !== "runtime/preview") throw new Error("Invalid bundled preview directory.");
    const previewRoot = await realpath(join(payloadRoot, "runtime/preview"));
    const previewRelativePath = relative(payloadRoot, previewRoot);
    if (previewRelativePath === ".." || previewRelativePath.startsWith(`..${sep}`) || isAbsolute(previewRelativePath)) throw new Error("Bundled preview directory escapes its payload.");
    const assetManifestContents = await readFile(join(previewRoot, "asset-manifest.json"));
    if (digest(assetManifestContents) !== runtimeManifest.preview.manifestSha256) throw new Error("Bundled preview manifest integrity check failed.");
    const assetManifest = JSON.parse(assetManifestContents.toString("utf8"));
    if (assetManifest.schemaVersion !== 1 || !Array.isArray(assetManifest.files) || !assetManifest.files.length) throw new Error("Invalid bundled preview manifest.");
    for (const asset of assetManifest.files) {
      if (typeof asset.path !== "string" || isAbsolute(asset.path) || /[\\:\0]/.test(asset.path) ||
          asset.path.split("/").some((segment) => !segment || segment === "." || segment === "..")) throw new Error("Invalid bundled preview asset path.");
      const assetPath = await realpath(join(previewRoot, asset.path));
      const assetRelativePath = relative(previewRoot, assetPath);
      if (assetRelativePath === ".." || assetRelativePath.startsWith(`..${sep}`) || isAbsolute(assetRelativePath) ||
          digest(await readFile(assetPath)) !== asset.sha256) throw new Error("Bundled preview asset integrity check failed.");
    }
  }
  await Promise.all([
    lstat(paths.executable),
    lstat(join(extensionDirectory, "dist/extension.cjs")),
    lstat(join(extensionDirectory, "dimina-runtime.json")),
    lstat(join(paths.appDirectory, "LICENSE.txt")),
  ]);
  return { ...paths, extensionDirectory, receipt };
}

async function buildProduct(lock, productOverrides, compileOnly = false) {
  const inspection = await inspectBuildHost(lock, compileOnly ? lock.minimumCompileFreeDiskGiB : lock.minimumFreeDiskGiB);
  if (inspection.problems.length) throw new Error(inspection.problems.join("\n"));
  await prepareSource(lock, productOverrides);
  const sourceDirectory = getSourceDirectory(lock);
  if (compileOnly) {
    for (const installedFile of ["node_modules/.package-lock.json", "node_modules/gulp/bin/gulp.js", "build/node_modules/.package-lock.json", "extensions/node_modules/.package-lock.json", "remote/node_modules/.package-lock.json"]) {
      await lstat(join(sourceDirectory, installedFile)).catch(() => {
        throw new Error(`The compile-only command requires completed dependency installation: missing ${installedFile}. Run the full build first.`);
      });
    }
  }
  const target = `${process.platform}-${process.arch}`;
  const payloadDirectory = join(cacheDirectory, "dimina-extension");
  const runtimeManifest = JSON.parse(await readFile(join(payloadDirectory, "dimina-runtime.json"), "utf8").catch(() => {
    throw new Error("Assemble the independent Dimina payload first with Node 22.23.5: pnpm code-oss:assemble");
  }));
  if (runtimeManifest.platform !== process.platform || runtimeManifest.arch !== process.arch || runtimeManifest.nodeVersion !== lock.toolNodeVersion) {
    throw new Error("The Dimina tool payload was assembled for a different platform or architecture.");
  }
  const npmCacheDirectory = join(cacheDirectory, "npm-cache");
  await ensureManagedDirectory(npmCacheDirectory);
  const environment = {
    ...process.env, BUILD_SOURCEVERSION: lock.commit,
    npm_config_cache: npmCacheDirectory, NPM_CONFIG_CACHE: npmCacheDirectory,
  };
  delete environment.VSCODE_SKIP_NODE_VERSION_CHECK;
  delete environment.ELECTRON_RUN_AS_NODE;
  if (process.platform === "darwin" && lock.darwinCxxFlags) {
    environment.CXXFLAGS = [environment.CXXFLAGS, lock.darwinCxxFlags].filter(Boolean).join(" ");
  }
  const buildCommands = getBaseBuildCommands(lock, target);
  for (const commandArguments of compileOnly ? buildCommands.slice(1) : buildCommands) {
    await runCommand("npx", commandArguments, { cwd: sourceDirectory, env: environment });
  }
  await packageBuiltProduct(lock, productOverrides);
}

export async function packageBuiltProduct(lock, productOverrides) {
  await validateSource(lock, productOverrides);
  const target = `${process.platform}-${process.arch}`;
  if (!lock.buildTargets.includes(target)) throw new Error(`Unsupported product target: ${target}`);
  const payloadDirectory = join(cacheDirectory, "dimina-extension");
  const packagedPaths = getPackagedPaths(join(cacheDirectory, `VSCode-${target}`), process.platform, productOverrides);
  const compiledProduct = JSON.parse(await readFile(join(packagedPaths.appDirectory, "product.json"), "utf8"));
  if (compiledProduct.commit !== lock.commit || compiledProduct.version !== lock.version ||
      compiledProduct.applicationName !== productOverrides.applicationName) {
    throw new Error("The cached compiled product does not match the locked source. A full build is required.");
  }

  await ensureManagedDirectory(outputDirectory);
  const temporaryOutput = join(outputDirectory, `${target}-${randomUUID()}.staging`);
  const productRoot = join(outputDirectory, target);
  await cp(join(cacheDirectory, `VSCode-${target}`), temporaryOutput, { recursive: true, verbatimSymlinks: true });
  const paths = getPackagedPaths(temporaryOutput, process.platform, productOverrides);
  await cp(payloadDirectory, join(paths.appDirectory, "extensions/dimina-tools"), { recursive: true, verbatimSymlinks: true });
  await cp(join(repositoryDirectory, "LICENSE"), join(paths.appDirectory, "DIMINA_LICENSE.txt"));
  await cp(join(repositoryDirectory, "THIRD_PARTY_NOTICES.md"), join(paths.appDirectory, "DIMINA_THIRD_PARTY_NOTICES.md"));
  const desktopDebug = await packageDesktopDebugBridge(repositoryDirectory, paths.appDirectory);
  const startupLayout = await packageStartupLayout(paths.appDirectory);
  const simulatorDock = await packageSimulatorDock(repositoryDirectory, paths.appDirectory);
  await writeFile(join(temporaryOutput, receiptFilename), `${JSON.stringify({
    schemaVersion: 1, target, version: lock.version, commit: lock.commit,
    buildNodeVersion: process.versions.node, packageManager: lock.packageManager, electronVersion: lock.electronVersion,
    nativeCxxFlags: process.platform === "darwin" ? lock.darwinCxxFlags : undefined,
    minified: lock.minify !== false,
    productOverridesSha256: digest(JSON.stringify(productOverrides)),
    runtimeManifestSha256: digest(await readFile(join(payloadDirectory, "dimina-runtime.json"))),
    desktopDebug, startupLayout, simulatorDock,
    status: "unsigned-internal-build", builtAt: new Date().toISOString(),
  }, null, 2)}\n`);
  await verifyPackagedProduct(temporaryOutput, lock, productOverrides);
  await assertNotSymbolicLink(productRoot);
  try {
    await lstat(productRoot);
    await verifyPackagedProduct(productRoot, lock, productOverrides);
    await rm(productRoot, { recursive: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await rename(temporaryOutput, productRoot);
  console.log(`[code-oss] Unsigned standalone product: ${productRoot}`);
}

function digest(content) {
  return createHash("sha256").update(content).digest("hex");
}

async function main(commandArguments) {
  const [command = "help", ...remainingArguments] = commandArguments;
  const { lock, productOverrides } = await readCodeOssConfiguration();
  if (command === "help") {
    console.log("Code - OSS product commands: prepare | doctor | build | compile | package-built | verify | start [-- <editor arguments>]\nprepare fetches fixed source only; build installs dependencies and compiles. compile reuses completed dependencies without skipping type checks. package-built only assembles an already compiled product with a matching commit.");
    return;
  }
  if (command !== "start" && remainingArguments.length) throw new Error(`Unexpected arguments for ${command}.`);
  if (command === "prepare") return withBuildLock(() => prepareSource(lock, productOverrides));
  if (command === "doctor") {
    const inspection = await inspectBuildHost(lock);
    console.log(JSON.stringify({ version: lock.version, commit: lock.commit, ...inspection }, null, 2));
    process.exitCode = inspection.problems.length ? 1 : 0;
    return;
  }
  if (command === "build") return withBuildLock(() => buildProduct(lock, productOverrides));
  if (command === "compile") return withBuildLock(() => buildProduct(lock, productOverrides, true));
  if (command === "package-built") return withBuildLock(() => packageBuiltProduct(lock, productOverrides));
  const productRoot = join(outputDirectory, `${process.platform}-${process.arch}`);
  if (command === "verify" || command === "start") {
    const product = await verifyPackagedProduct(productRoot, lock, productOverrides).catch((error) => {
      throw new Error(`No verified standalone Code - OSS product is available at ${productRoot}. Run pnpm code-oss:doctor, prepare/assemble/build first. The old Studio and installed VS Code will not be launched.\n${error.message}`);
    });
    if (command === "verify") { console.log(JSON.stringify({ success: true, productRoot, ...product.receipt }, null, 2)); return; }
    const environment = { ...process.env };
    delete environment.ELECTRON_RUN_AS_NODE;
    await runCommand(product.executable, remainingArguments[0] === "--" ? remainingArguments.slice(1) : remainingArguments, { env: environment });
    return;
  }
  throw new Error(`Unknown Code - OSS command: ${command}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error) => { console.error(`[code-oss] ${error.message}`); process.exitCode = 1; });
}
