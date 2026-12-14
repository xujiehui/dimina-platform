import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";
import { buildIdePreview } from "./build-ide-preview.mjs";

const repositoryDirectory = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const rootRequire = createRequire(new URL("../package.json", import.meta.url));
const requiredNodeVersion = "22.23.5";
const requiredPnpmVersion = "10.34.9";
const ownerName = "scripts/assemble-code-oss-extension.mjs";
const ownerFilename = ".dimina-code-oss-extension-owned.json";
const nodeLicenseUrl = `https://nodejs.org/dist/v${requiredNodeVersion}/LICENSE`;
const distributionWarning = "Internal technical validation build only. Repository-authored code is MIT-licensed; official Dimina example templates retain their upstream Apache-2.0 license and third-party components retain their original licenses. This payload has not completed SBOM, third-party license review, signing, notarization, or security acceptance and is not approved as an official release.";

function isInside(directoryPath, filePath) {
  const relativePath = relative(directoryPath, filePath);
  return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

function assertSafeDestination(directoryPath) {
  const sourceDirectories = ["apps", "packages", "templates", "scripts", "tests", "node_modules", ".git"];
  if (isInside(directoryPath, repositoryDirectory) || sourceDirectories.some((sourcePath) => isInside(join(repositoryDirectory, sourcePath), directoryPath))) {
    throw new Error(`Refusing a payload target that would replace or modify repository source inputs: ${directoryPath}`);
  }
}

async function getPathStatus(filePath) {
  try { return await lstat(filePath); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

function calculateSha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function inspectOwnedDirectory(directoryPath) {
  const pathStatus = await getPathStatus(directoryPath);
  if (!pathStatus) return undefined;
  if (pathStatus.isSymbolicLink() || !pathStatus.isDirectory()) throw new Error(`Refusing a symlink or non-directory payload target: ${directoryPath}`);
  const markerPath = join(directoryPath, ownerFilename);
  const markerStatus = await getPathStatus(markerPath);
  if (!markerStatus?.isFile() || markerStatus.isSymbolicLink()) throw new Error(`Refusing to overwrite an unowned directory: ${directoryPath}`);
  let marker;
  try { marker = await readJson(markerPath); } catch { throw new Error(`Invalid payload ownership marker: ${markerPath}`); }
  if (marker.schemaVersion !== 1 || marker.owner !== ownerName || typeof marker.assemblyId !== "string" || !marker.assemblyId) {
    throw new Error(`Refusing to overwrite a directory not owned by ${ownerName}: ${directoryPath}`);
  }
  return { device: pathStatus.dev, inode: pathStatus.ino, assemblyId: marker.assemblyId };
}

async function removeOwnedDirectory(directoryPath) {
  if (!await inspectOwnedDirectory(directoryPath)) return;
  async function makeDirectoriesWritable(currentDirectory) {
    await chmod(currentDirectory, 0o755);
    for (const entry of await readdir(currentDirectory, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) await makeDirectoriesWritable(join(currentDirectory, entry.name));
    }
  }
  await makeDirectoriesWritable(directoryPath);
  await rm(directoryPath, { recursive: true, force: true });
}

function readRuntimeIdentity(nodeExecutable) {
  const environment = {};
  for (const variableName of ["SYSTEMROOT", "SystemRoot", "WINDIR", "TMPDIR", "TMP", "TEMP"]) {
    if (process.env[variableName] !== undefined) environment[variableName] = process.env[variableName];
  }
  return JSON.parse(execFileSync(nodeExecutable, ["-p", "JSON.stringify({nodeVersion:process.versions.node,platform:process.platform,arch:process.arch})"], {
    encoding: "utf8", env: environment, timeout: 15_000, windowsHide: true,
  }));
}

function assertRuntimeIdentity(identity) {
  if (identity.nodeVersion !== requiredNodeVersion || identity.platform !== process.platform || identity.arch !== process.arch) {
    throw new Error(`Assembly requires current-process Node ${requiredNodeVersion} for ${process.platform}/${process.arch}; got ${JSON.stringify(identity)}.`);
  }
  if (!["darwin", "linux", "win32"].includes(identity.platform) || !["x64", "arm64"].includes(identity.arch)) {
    throw new Error(`Unsupported payload platform/arch: ${identity.platform}/${identity.arch}.`);
  }
}

async function resolvePnpmEntry() {
  const candidates = new Set([
    process.env.npm_execpath,
    resolve(dirname(process.execPath), "../../pnpm/bin/pnpm.cjs"),
  ].filter(Boolean));
  try { candidates.add(join(dirname(rootRequire.resolve("pnpm/package.json")), "bin/pnpm.cjs")); } catch { /* pnpm may be supplied by the invoking isolated toolchain. */ }
  for (const searchDirectory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    candidates.add(join(searchDirectory, "pnpm"));
    candidates.add(resolve(searchDirectory, "../pnpm/bin/pnpm.cjs"));
    candidates.add(resolve(searchDirectory, "../lib/node_modules/pnpm/bin/pnpm.cjs"));
  }
  for (const candidate of candidates) {
    let actualEntry;
    let packageManifest;
    try {
      actualEntry = await realpath(candidate);
      packageManifest = await readJson(resolve(dirname(actualEntry), "../package.json"));
    } catch { continue; }
    if (packageManifest.name !== "pnpm" || packageManifest.version !== requiredPnpmVersion || basename(actualEntry) !== "pnpm.cjs") continue;
    const reportedVersion = execFileSync(process.execPath, [actualEntry, "--version"], { cwd: repositoryDirectory, encoding: "utf8", timeout: 15_000 }).trim();
    if (reportedVersion === requiredPnpmVersion) return actualEntry;
  }
  throw new Error(`Cannot find pinned pnpm ${requiredPnpmVersion}. Invoke assembly with the repository's isolated Node ${requiredNodeVersion}/pnpm ${requiredPnpmVersion} toolchain; no packages will be installed automatically.`);
}

function isCompleteNodeLicense(contents) {
  return contents.length >= 50_000 && contents.length <= 5_000_000 &&
    contents.includes("Node.js is licensed for use as follows:") && contents.includes("externally maintained libraries") &&
    !/<(?:!doctype\s+html|html|head|body)(?:\s|>)/i.test(contents);
}

async function findNodeLicense() {
  const executablePaths = new Set([process.execPath, await realpath(process.execPath)]);
  const candidates = new Set();
  for (const executablePath of executablePaths) {
    const executableDirectory = dirname(executablePath);
    for (const relativePath of [
      "LICENSE", "../LICENSE", "../share/doc/node/LICENSE",
      `../node_modules/node-${process.platform}-${process.arch}/LICENSE`,
    ]) candidates.add(resolve(executableDirectory, relativePath));
  }
  for (const candidate of candidates) {
    let contents;
    try { contents = await readFile(candidate, "utf8"); } catch { continue; }
    if (isCompleteNodeLicense(contents)) return { contents, source: `Node.js ${requiredNodeVersion} local distribution LICENSE` };
  }
  const response = await fetch(nodeLicenseUrl, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok || /html/i.test(response.headers.get("content-type") ?? "")) throw new Error(`Cannot retrieve the complete Node LICENSE: ${nodeLicenseUrl} (${response.status}).`);
  const contents = await response.text();
  if (!isCompleteNodeLicense(contents)) throw new Error(`The Node LICENSE response is incomplete or HTML: ${nodeLicenseUrl}`);
  return { contents, source: nodeLicenseUrl };
}

async function prepareTemplate(payloadDirectory) {
  const sourceDirectory = join(repositoryDirectory, "templates/miniprogram");
  const destinationDirectory = join(payloadDirectory, "runtime/templates/miniprogram");
  const sourceRoot = await realpath(sourceDirectory);
  const upstream = await readJson(join(sourceDirectory, "upstream.json"));
  if (upstream.schemaVersion !== 1 || upstream.repository !== "https://github.com/didi/dimina" ||
      upstream.sourceDirectory !== "examples/miniprogram" || !/^[a-f0-9]{40}$/.test(upstream.commit) ||
      upstream.license !== "Apache-2.0" || !Array.isArray(upstream.files) || !upstream.files.length) {
    throw new Error("Invalid official template provenance. Run scripts/sync-miniprogram-templates.mjs.");
  }
  const files = [];
  // The pinned import allowlist excludes local credentials, caches and installed dependencies.
  for (const sourceFile of [...upstream.files, { path: "upstream.json" }]) {
    const relativePath = sourceFile.path;
    if (typeof relativePath !== "string" || isAbsolute(relativePath) || win32.isAbsolute(relativePath) || /[\\:\0]/.test(relativePath) ||
        relativePath.split("/").some((segment) => !segment || [".", "..", ".git", ".dimina", "node_modules", "project.private.config.json"].includes(segment))) {
      throw new Error(`Invalid official template path: ${String(relativePath)}`);
    }
    const sourcePath = join(sourceDirectory, relativePath);
    const actualPath = await realpath(sourcePath);
    const sourceStatus = await lstat(sourcePath);
    if (!sourceStatus.isFile() || sourceStatus.isSymbolicLink() || !isInside(sourceRoot, actualPath)) throw new Error(`Unsafe fixed template resource: ${sourcePath}`);
    const contents = await readFile(sourcePath);
    if (relativePath !== "upstream.json" && calculateSha256(contents) !== sourceFile.sha256) {
      throw new Error(`Official template source changed after import: ${relativePath}. Review and resync its provenance before packaging.`);
    }
    const destinationPath = join(destinationDirectory, relativePath);
    await mkdir(dirname(destinationPath), { recursive: true });
    await writeFile(destinationPath, contents, { flag: "wx" });
    files.push({ path: relativePath, sha256: calculateSha256(contents) });
  }
  await writeFile(join(payloadDirectory, "runtime/templates/SOURCE.json"), `${JSON.stringify({
    schemaVersion: 1,
    sourceDirectory: "templates/miniprogram",
    origin: `${upstream.repository}/tree/${upstream.commit}/${upstream.sourceDirectory}`,
    commit: upstream.commit,
    license: upstream.license,
    distributionWarning,
    files,
  }, null, 2)}\n`, { flag: "wx" });
}

async function removeDeploymentOnlyMetadata(compilerDirectory) {
  // The adapter is bundled into the service. Only its production dependency container is deployed.
  for (const entryName of await readdir(compilerDirectory)) {
    if (!["package.json", "node_modules"].includes(entryName)) await rm(join(compilerDirectory, entryName), { recursive: true, force: true });
  }
  // Legacy deploy also links the workspace package itself back to its source directory.
  // That package is already in tool-service.cjs; it is not a runtime dependency.
  const workspaceSelfLink = join(compilerDirectory, "node_modules/.pnpm/node_modules/@dimina-studio/dimina-adapter");
  const workspaceLinkStatus = await getPathStatus(workspaceSelfLink);
  if (workspaceLinkStatus?.isSymbolicLink()) await rm(workspaceSelfLink);
  else if (workspaceLinkStatus) throw new Error(`Unexpected non-link workspace alias in deployment: ${workspaceSelfLink}`);
  async function visit(directoryPath) {
    for (const entry of await readdir(directoryPath, { withFileTypes: true })) {
      const entryPath = join(directoryPath, entry.name);
      if (entry.name === ".bin" || (basename(directoryPath) === "node_modules" && [".modules.yaml", ".pnpm-workspace-state-v1.json"].includes(entry.name))) {
        // pnpm's generated shell shims contain absolute assembly-time NODE_PATH values.
        // The service invokes Node and the compiler by absolute paths, never these shims.
        await rm(entryPath, { recursive: true, force: true });
      } else if (entry.isDirectory() && !entry.isSymbolicLink()) await visit(entryPath);
    }
  }
  await visit(join(compilerDirectory, "node_modules"));
}

async function assertRelocatableTree(directoryPath) {
  const rootPath = await realpath(directoryPath);
  async function visit(currentDirectory) {
    for (const entry of await readdir(currentDirectory, { withFileTypes: true })) {
      const entryPath = join(currentDirectory, entry.name);
      if (entry.isSymbolicLink()) {
        const linkTarget = await readlink(entryPath);
        if (isAbsolute(linkTarget) || win32.isAbsolute(linkTarget) || !isInside(rootPath, await realpath(entryPath))) {
          throw new Error(`Deployment is not relocatable; dependency symlink escapes the payload: ${entryPath}`);
        }
      } else if (entry.isDirectory()) await visit(entryPath);
      else if (!entry.isFile()) throw new Error(`Unsupported payload filesystem resource: ${entryPath}`);
    }
  }
  await visit(rootPath);
}

async function validateDeployedCompiler(compilerDirectory, adapterManifest) {
  const compilerManifest = await readJson(join(compilerDirectory, "node_modules/@dimina/compiler/package.json"));
  const typescriptManifest = await readJson(join(compilerDirectory, "node_modules/typescript/package.json"));
  if (compilerManifest.version !== adapterManifest.dependencies["@dimina/compiler"] || typescriptManifest.version !== adapterManifest.dependencies.typescript) {
    throw new Error("The deployed compiler/TypeScript versions do not match the repository's pinned adapter production dependencies.");
  }
  const deployedRequire = createRequire(join(compilerDirectory, "package.json"));
  const expectedEntries = {
    "@dimina/compiler": join(compilerDirectory, "node_modules/@dimina/compiler/dist/index.js"),
    typescript: join(compilerDirectory, "node_modules/typescript/lib/typescript.js"),
  };
  for (const [packageName, expectedEntry] of Object.entries(expectedEntries)) {
    const resolvedEntry = await realpath(deployedRequire.resolve(packageName));
    if (!isInside(compilerDirectory, resolvedEntry) || resolvedEntry !== await realpath(expectedEntry)) {
      throw new Error(`Production dependency ${packageName} resolves outside its isolated deployment.`);
    }
  }
  return { compilerVersion: compilerManifest.version, typescriptVersion: typescriptManifest.version };
}

async function replaceOwnedTarget(stagingDirectory, destinationDirectory, previousOwner) {
  const currentOwner = await inspectOwnedDirectory(destinationDirectory);
  if (JSON.stringify(currentOwner) !== JSON.stringify(previousOwner)) throw new Error(`Payload target changed during assembly; refusing replacement: ${destinationDirectory}`);
  const backupDirectory = `${destinationDirectory}.previous-${randomUUID()}`;
  if (previousOwner) await rename(destinationDirectory, backupDirectory);
  try { await rename(stagingDirectory, destinationDirectory); }
  catch (error) {
    if (previousOwner && !await getPathStatus(destinationDirectory)) await rename(backupDirectory, destinationDirectory);
    else if (previousOwner) throw new Error(`Payload replacement failed; the previous owned payload remains at ${backupDirectory}. ${error.message}`, { cause: error });
    throw error;
  }
  if (previousOwner) await removeOwnedDirectory(backupDirectory);
}

/**
 * Explicit repository assembly, not a project-import install hook.
 * @param {{ destinationDirectory?: string }} [options]
 * @returns {Promise<{ payloadDirectory: string, manifest: import('../apps/vscode-extension/src/resources.ts').DiminaRuntimeManifest }>}
 */
export async function assembleCodeOssExtension(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      (options.destinationDirectory !== undefined && (typeof options.destinationDirectory !== "string" || !options.destinationDirectory))) {
    throw new Error("assembleCodeOssExtension expects { destinationDirectory?: string }.");
  }
  assertRuntimeIdentity({ nodeVersion: process.versions.node, platform: process.platform, arch: process.arch });
  assertRuntimeIdentity(readRuntimeIdentity(process.execPath));
  const rootManifest = await readJson(join(repositoryDirectory, "package.json"));
  if (rootManifest.packageManager !== `pnpm@${requiredPnpmVersion}`) throw new Error(`Repository assembly requires packageManager pnpm@${requiredPnpmVersion}.`);
  const pnpmEntry = await resolvePnpmEntry();
  const requestedDirectory = resolve(repositoryDirectory, options.destinationDirectory ?? ".cache/code-oss/dimina-extension");
  assertSafeDestination(requestedDirectory);
  await inspectOwnedDirectory(requestedDirectory);
  await mkdir(dirname(requestedDirectory), { recursive: true });
  const destinationDirectory = join(await realpath(dirname(requestedDirectory)), basename(requestedDirectory));
  assertSafeDestination(destinationDirectory);
  const previousOwner = await inspectOwnedDirectory(destinationDirectory);
  const assemblyId = randomUUID();
  const lockPath = join(dirname(destinationDirectory), `.${basename(destinationDirectory)}.assembly-lock`);
  let lockHandle;
  try { lockHandle = await open(lockPath, "wx", 0o600); }
  catch (error) { throw new Error(`Another assembly or an existing lock blocks this payload: ${lockPath}. Inspect it before retrying.`, { cause: error }); }
  let stagingDirectory;
  try {
    await lockHandle.writeFile(`${assemblyId}\n`);
    stagingDirectory = await mkdtemp(join(dirname(destinationDirectory), `.${basename(destinationDirectory)}.staging-`));
    await writeFile(join(stagingDirectory, ownerFilename), `${JSON.stringify({ schemaVersion: 1, owner: ownerName, assemblyId }, null, 2)}\n`, { flag: "wx" });
    await chmod(stagingDirectory, 0o755);
    const paths = {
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
    const compilerDirectory = join(stagingDirectory, paths.compilerDirectory);
    await mkdir(join(stagingDirectory, "runtime/licenses"), { recursive: true });
    await copyFile(process.execPath, join(stagingDirectory, paths.nodeExecutable));
    await chmod(join(stagingDirectory, paths.nodeExecutable), 0o755);
    assertRuntimeIdentity(readRuntimeIdentity(join(stagingDirectory, paths.nodeExecutable)));
    const lockfileContents = await readFile(join(repositoryDirectory, "pnpm-lock.yaml"));
    await writeFile(join(stagingDirectory, paths.lockfile), lockfileContents, { flag: "wx" });
    const deploymentEnvironment = {
      ...process.env,
      PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
      npm_config_ignore_scripts: "true",
      NPM_CONFIG_IGNORE_SCRIPTS: "true",
    };
    delete deploymentEnvironment.NODE_OPTIONS;
    delete deploymentEnvironment.NODE_PATH;
    console.log(`Deploying pinned production compiler dependencies with pnpm ${requiredPnpmVersion}...`);
    execFileSync(process.execPath, [pnpmEntry, "--filter", "@dimina-studio/dimina-adapter", "deploy", "--legacy", "--prod", compilerDirectory], {
      cwd: repositoryDirectory, env: deploymentEnvironment, stdio: "inherit", windowsHide: true,
    });
    await removeDeploymentOnlyMetadata(compilerDirectory);
    const adapterManifest = await readJson(join(repositoryDirectory, "packages/dimina-adapter/package.json"));
    const versions = await validateDeployedCompiler(compilerDirectory, adapterManifest);
    const [extensionBuild] = await Promise.all([
      bundle({
        absWorkingDir: repositoryDirectory,
        entryPoints: ["apps/vscode-extension/src/extension.ts"],
        outfile: join(stagingDirectory, paths.extensionEntry),
        bundle: true, platform: "node", format: "cjs", target: "node18",
        tsconfig: join(repositoryDirectory, "tsconfig.json"),
        external: ["vscode"], metafile: true, logLevel: "info",
      }),
      bundle({
        absWorkingDir: repositoryDirectory,
        entryPoints: ["apps/tool-service/src/main.ts"],
        outfile: join(stagingDirectory, paths.serviceEntry),
        bundle: true, platform: "node", format: "cjs", target: "node22",
        tsconfig: join(repositoryDirectory, "tsconfig.json"),
        external: ["typescript"], logLevel: "info",
      }),
    ]);
    for (const inputPath of Object.keys(extensionBuild.metafile.inputs)) {
      if (/(?:^|[\\/])packages[\\/](?:tool-core|dimina-adapter)[\\/]|(?:^|[\\/])node_modules[\\/](?:@dimina[\\/]compiler|typescript)[\\/]/.test(inputPath)) {
        throw new Error(`Compiler execution code must not enter the extension host bundle: ${inputPath}`);
      }
    }
    await prepareTemplate(stagingDirectory);
    const previewDirectory = join(stagingDirectory, "runtime/preview");
    await buildIdePreview(previewDirectory);
    const nodeLicense = await findNodeLicense();
    await writeFile(join(stagingDirectory, paths.nodeLicense), nodeLicense.contents, { flag: "wx" });
    await copyFile(join(repositoryDirectory, "LICENSE"), join(stagingDirectory, "LICENSE"));
    await copyFile(join(repositoryDirectory, "THIRD_PARTY_NOTICES.md"), join(stagingDirectory, paths.notices));
    await writeFile(join(stagingDirectory, "DISTRIBUTION_WARNING.txt"), `${distributionWarning}\n`, { flag: "wx" });
    const extensionManifest = await readJson(join(repositoryDirectory, "apps/vscode-extension/package.json"));
    if (extensionManifest.private !== true || extensionManifest.license !== "MIT" || extensionManifest.publisher !== "dimina-local") {
      throw new Error("The built-in extension must retain its MIT license, private publication guard and local publisher.");
    }
    await writeFile(join(stagingDirectory, "package.json"), `${JSON.stringify(extensionManifest, null, 2)}\n`, { flag: "wx" });
    await mkdir(join(stagingDirectory, "media"), { recursive: true });
    await copyFile(join(repositoryDirectory, "apps/vscode-extension/media/debugger.svg"), join(stagingDirectory, "media/debugger.svg"));
    await copyFile(join(repositoryDirectory, "apps/vscode-extension/media/simulator.svg"), join(stagingDirectory, "media/simulator.svg"));
    const integrity = {};
    for (const [digestName, resourceName] of Object.entries({
      nodeSha256: "nodeExecutable", compilerEntrySha256: "compilerEntry", typescriptEntrySha256: "typescriptEntry",
      serviceBundleSha256: "serviceEntry", extensionBundleSha256: "extensionEntry", lockfileSha256: "lockfile",
      nodeLicenseSha256: "nodeLicense", noticesSha256: "notices", templateSourceSha256: "templateSource",
    })) integrity[digestName] = calculateSha256(await readFile(join(stagingDirectory, paths[resourceName])));
    if (integrity.lockfileSha256 !== calculateSha256(await readFile(join(repositoryDirectory, "pnpm-lock.yaml")))) throw new Error("The repository lockfile changed during assembly; no payload was replaced.");
    const manifest = {
      schemaVersion: 1, kind: "dimina-code-oss-extension",
      nodeVersion: requiredNodeVersion, platform: process.platform, arch: process.arch,
      packageManager: `pnpm@${requiredPnpmVersion}`, ...versions,
      paths, integrity, nodeLicenseSource: nodeLicense.source,
      distribution: "private-internal-validation-only",
      preview: {
        directory: "runtime/preview",
        manifestSha256: calculateSha256(await readFile(join(previewDirectory, "asset-manifest.json"))),
      },
    };
    await writeFile(join(stagingDirectory, "dimina-runtime.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
    await assertRelocatableTree(stagingDirectory);
    await replaceOwnedTarget(stagingDirectory, destinationDirectory, previousOwner);
    stagingDirectory = undefined;
    console.log(`Assembled self-contained Dimina built-in extension: ${destinationDirectory}`);
    console.warn(distributionWarning);
    return { payloadDirectory: destinationDirectory, manifest };
  } finally {
    try { if (stagingDirectory) await removeOwnedDirectory(stagingDirectory); }
    finally {
      await lockHandle.close();
      if (await readFile(lockPath, "utf8").catch(() => "") === `${assemblyId}\n`) await rm(lockPath);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argumentsList = process.argv.slice(2);
  if (argumentsList.length && (argumentsList.length !== 2 || argumentsList[0] !== "--dest" || !argumentsList[1])) {
    throw new Error("Usage: node scripts/assemble-code-oss-extension.mjs [--dest payload-directory]");
  }
  await assembleCodeOssExtension({ destinationDirectory: argumentsList[1] });
}
