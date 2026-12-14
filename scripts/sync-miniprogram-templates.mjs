import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as filesystem } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { unzipSync } from "fflate";

const executeFile = promisify(execFile);
const repository = "https://github.com/didi/dimina";
const repositoryApiPath = "repos/didi/dimina";
const defaultCommit = "bbab5e96948d80e102dbbd374012f257aa00cf89";
const sourceDirectory = "examples/miniprogram";
const workspaceRoot = fileURLToPath(new URL("../", import.meta.url));
const templatesParent = path.join(workspaceRoot, "templates");
const outputDirectory = path.join(templatesParent, "miniprogram");
const licenseNoticesDirectory = path.join(workspaceRoot, "scripts/template-licenses");
const excludedDirectoryNames = new Set([
  ".git", ".cache", ".dimina", "node_modules", "dist", "out", "coverage",
]);
const excludedFileNames = new Set([
  "project.private.config.json", ".DS_Store", "Thumbs.db",
]);
const exclusionRules = [
  "**/project.private.config.json",
  ...[...excludedDirectoryNames].map((directoryName) => `**/${directoryName}/**`),
  "**/.DS_Store",
  "**/Thumbs.db",
  "**/*.log",
  "**/*.swp",
  "**/*.swo",
  "**/*~",
];
const templateDefinitions = [
  {
    id: "base",
    name: "Base Mini Program",
    description: "Official examples of mini program APIs, components, and rendering features.",
    compileType: "miniprogram",
  },
  {
    id: "host-appearance",
    name: "Host Appearance",
    description: "Demonstrates adapting a mini program to the host application's appearance.",
    compileType: "miniprogram",
  },
  {
    id: "mpx-demo",
    name: "Mpx Demo",
    description: "An official mini program example built with the Mpx framework.",
    compileType: "miniprogram",
  },
  {
    id: "subpackages",
    name: "Subpackages",
    description: "Demonstrates mini program subpackages and shared application resources.",
    compileType: "miniprogram",
  },
  {
    id: "taro-todo",
    name: "Taro Todo",
    description: "A todo application built with Taro and compiled for mini programs.",
    compileType: "miniprogram",
  },
  {
    id: "vant",
    name: "Vant Components",
    description: "Official mini program examples using the Vant component library.",
    compileType: "miniprogram",
  },
  {
    id: "weui",
    name: "WeUI Components",
    description: "Official mini program examples using WeUI styles and components.",
    compileType: "miniprogram",
  },
  {
    id: "air-battle",
    name: "Air Battle",
    description: "A Canvas 2D space shooter demonstrating the mini game runtime.",
    compileType: "game",
  },
];
const templateIds = new Set(templateDefinitions.map((template) => template.id));

function parseCommitArgument() {
  const argumentsList = process.argv.slice(2);
  if (argumentsList.length === 1 && argumentsList[0] === "--help") {
    console.log("Usage: [GH_EXECUTABLE=/path/to/gh] node scripts/sync-miniprogram-templates.mjs [--commit <40-character-SHA>]");
    return undefined;
  }
  if (argumentsList.length === 0) return defaultCommit;
  if (argumentsList.length !== 2 || argumentsList[0] !== "--commit" || !/^[a-f0-9]{40}$/.test(argumentsList[1])) {
    throw new Error("Expected --commit followed by a full lowercase 40-character commit SHA, or no arguments for the pinned commit.");
  }
  return argumentsList[1];
}

async function requestGithubApi(endpoint) {
  try {
    const { stdout } = await executeFile(process.env.GH_EXECUTABLE || "gh", [
      "api", "--hostname", "github.com", "--method", "GET", `${repositoryApiPath}/${endpoint}`,
    ], {
      encoding: "buffer",
      maxBuffer: 256 * 1024 * 1024,
      timeout: 180_000,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
    });
    return stdout;
  } catch (error) {
    // CLI stderr can contain authentication diagnostics; never echo it or its command.
    const reason = error.code === "ENOENT" ? "GitHub CLI was not found" : "GitHub CLI request failed";
    throw new Error(`${reason}. Set GH_EXECUTABLE to an installed gh executable and verify gh authentication.`, { cause: error });
  }
}

function validateRelativePath(relativePath) {
  if (typeof relativePath !== "string" || !relativePath || relativePath.includes("\\") || relativePath.includes("\0") || relativePath.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Refusing an unsafe relative path in the template payload or ownership manifest.");
  }
  return relativePath;
}

function getTemplatePath(repositoryPath) {
  const prefix = `${sourceDirectory}/`;
  if (!repositoryPath.startsWith(prefix)) return undefined;
  const relativePath = repositoryPath.slice(prefix.length);
  if (!templateIds.has(relativePath.split("/")[0])) return undefined;
  return validateRelativePath(relativePath);
}

function shouldExclude(relativePath) {
  const pathSegments = relativePath.split("/");
  const fileName = pathSegments.at(-1);
  return pathSegments.slice(1, -1).some((segment) => excludedDirectoryNames.has(segment))
    || excludedFileNames.has(fileName)
    || /\.(?:log|swp|swo)$/.test(fileName)
    || fileName.endsWith("~");
}

function calculateSha256(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

function encodeJson(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function getPathStatus(filePath) {
  try {
    return await filesystem.lstat(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function verifyOwnedOutput() {
  const outputStatus = await getPathStatus(outputDirectory);
  if (!outputStatus) return false;
  if (!outputStatus.isDirectory() || outputStatus.isSymbolicLink()) {
    throw new Error("Refusing to replace templates/miniprogram because it is not an owned regular directory.");
  }
  const manifestPath = path.join(outputDirectory, "upstream.json");
  const manifestStatus = await getPathStatus(manifestPath);
  if (!manifestStatus?.isFile() || manifestStatus.isSymbolicLink()) {
    throw new Error("Refusing to overwrite templates/miniprogram without a regular upstream.json ownership manifest.");
  }
  let manifest;
  try {
    manifest = JSON.parse(await filesystem.readFile(manifestPath, "utf8"));
  } catch {
    throw new Error("Refusing to overwrite templates/miniprogram because its ownership manifest is invalid.");
  }
  if (manifest.schemaVersion !== 1 || manifest.repository !== repository || manifest.sourceDirectory !== sourceDirectory || !/^[a-f0-9]{40}$/.test(manifest.commit) || !Array.isArray(manifest.files)) {
    throw new Error("Refusing to overwrite templates/miniprogram because its ownership manifest does not identify this sync source.");
  }
  const expectedFiles = new Map();
  const expectedDirectories = new Set();
  for (const file of manifest.files) {
    const relativePath = validateRelativePath(file.path);
    if (relativePath === "upstream.json" || expectedFiles.has(relativePath) || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error("Refusing an inconsistent template ownership manifest.");
    }
    expectedFiles.set(relativePath, file.sha256);
    const pathSegments = relativePath.split("/");
    for (let segmentCount = 1; segmentCount < pathSegments.length; segmentCount += 1) {
      expectedDirectories.add(pathSegments.slice(0, segmentCount).join("/"));
    }
  }
  async function verifyDirectory(directoryPath, prefix = "") {
    for (const entry of await filesystem.readdir(directoryPath, { withFileTypes: true })) {
      const relativePath = `${prefix}${entry.name}`;
      const entryPath = path.join(directoryPath, entry.name);
      if (entry.isDirectory() && expectedDirectories.has(relativePath)) {
        await verifyDirectory(entryPath, `${relativePath}/`);
      } else if (entry.isFile() && relativePath === "upstream.json") {
        continue;
      } else if (entry.isFile() && expectedFiles.has(relativePath)) {
        const contents = await filesystem.readFile(entryPath);
        if (calculateSha256(contents) !== expectedFiles.get(relativePath)) {
          throw new Error(`Refusing to overwrite a locally modified template file: ${relativePath}`);
        }
        expectedFiles.delete(relativePath);
      } else {
        throw new Error(`Refusing to remove an unowned template path: ${relativePath}`);
      }
    }
  }
  await verifyDirectory(outputDirectory);
  if (expectedFiles.size) throw new Error("Refusing to replace an incomplete template directory; an owned file is missing.");
  return true;
}

async function downloadSourceFiles(commit) {
  console.log(`Fetching official templates at ${commit} with GitHub CLI...`);
  const treeResponse = await requestGithubApi(`git/trees/${commit}?recursive=1`);
  const sourceTree = JSON.parse(treeResponse.toString("utf8"));
  if (sourceTree.truncated || !Array.isArray(sourceTree.tree)) {
    throw new Error("GitHub did not return a complete source tree; no templates were changed.");
  }
  const sourceEntries = new Map();
  const excludedFiles = [];
  let licenseEntry;
  for (const entry of sourceTree.tree) {
    if (entry.path === "LICENSE") licenseEntry = entry;
    const relativePath = getTemplatePath(entry.path);
    if (!relativePath || entry.type === "tree") continue;
    if (shouldExclude(relativePath)) {
      excludedFiles.push(relativePath);
      continue;
    }
    if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode)) {
      throw new Error(`Refusing a non-regular upstream template file: ${relativePath}`);
    }
    sourceEntries.set(relativePath, entry);
  }
  if (licenseEntry?.type !== "blob" || licenseEntry.mode !== "100644") {
    throw new Error("The upstream root LICENSE is missing or is not a regular file.");
  }
  for (const template of templateDefinitions) {
    if (![...sourceEntries.keys()].some((relativePath) => relativePath.startsWith(`${template.id}/`))) {
      throw new Error(`The pinned upstream source is missing template ${template.id}.`);
    }
  }
  const archive = await requestGithubApi(`zipball/${commit}`);
  const extractedFiles = unzipSync(archive, {
    filter: (entry) => {
      if (entry.name.endsWith("/")) return false;
      const repositoryPath = entry.name.slice(entry.name.indexOf("/") + 1);
      const relativePath = getTemplatePath(repositoryPath);
      return repositoryPath === "LICENSE" || (relativePath !== undefined && sourceEntries.has(relativePath));
    },
  });
  const files = new Map();
  let licenseContents;
  for (const [archivePath, bytes] of Object.entries(extractedFiles)) {
    const repositoryPath = archivePath.slice(archivePath.indexOf("/") + 1);
    const relativePath = getTemplatePath(repositoryPath);
    const entry = repositoryPath === "LICENSE" ? licenseEntry : sourceEntries.get(relativePath);
    const contents = Buffer.from(bytes);
    const blobHash = createHash("sha1").update(`blob ${contents.length}\0`).update(contents).digest("hex");
    if (!entry || blobHash !== entry.sha || contents.length !== entry.size) {
      throw new Error(`The downloaded archive does not match the pinned Git tree: ${repositoryPath}`);
    }
    if (repositoryPath === "LICENSE") {
      if (licenseContents) throw new Error("The archive contains duplicate root licenses.");
      licenseContents = contents;
    } else {
      if (files.has(relativePath)) throw new Error(`The archive contains a duplicate file: ${relativePath}`);
      files.set(relativePath, contents);
    }
  }
  if (!licenseContents || files.size !== sourceEntries.size) {
    throw new Error("The downloaded archive is incomplete; no templates were changed.");
  }
  const licenseText = licenseContents.toString("utf8");
  if (!licenseText.includes("Apache License") || !licenseText.includes("Version 2.0, January 2004")) {
    throw new Error("The upstream root license is not the expected Apache-2.0 license; review it before syncing.");
  }
  return { files, sourceEntries, licenseContents, excludedFiles: excludedFiles.sort() };
}

function addGeneratedFile(files, relativePath, contents) {
  if (files.has(relativePath)) throw new Error(`Generated metadata would overwrite upstream source: ${relativePath}`);
  files.set(relativePath, contents);
}

async function addSupplementalLicenseNotices(files) {
  const manifestContents = await filesystem.readFile(path.join(licenseNoticesDirectory, "manifest.json"));
  const manifest = JSON.parse(manifestContents.toString("utf8"));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.artifacts) || !manifest.artifacts.length ||
      !Array.isArray(manifest.components) || !manifest.components.length || !Array.isArray(manifest.limitations)) {
    throw new Error("Invalid supplemental template license manifest.");
  }
  const additions = [];
  for (const artifact of manifest.artifacts) {
    if (typeof artifact.source !== "string" || !/^[A-Za-z0-9._-]+$/.test(artifact.source) ||
        artifact.source === "." || artifact.source === ".." || !/^[a-f0-9]{64}$/.test(artifact.sha256) ||
        !Array.isArray(artifact.destinations) || !artifact.destinations.length) {
      throw new Error("Invalid supplemental template license artifact.");
    }
    const sourcePath = path.join(licenseNoticesDirectory, artifact.source);
    const sourceStatus = await filesystem.lstat(sourcePath);
    if (!sourceStatus.isFile() || sourceStatus.isSymbolicLink()) throw new Error(`Unsafe supplemental license source: ${artifact.source}`);
    const contents = await filesystem.readFile(sourcePath);
    if (calculateSha256(contents) !== artifact.sha256) throw new Error(`Supplemental license digest mismatch: ${artifact.source}`);
    for (const destination of artifact.destinations) {
      const relativePath = validateRelativePath(destination);
      if (!templateIds.has(relativePath.split("/")[0])) throw new Error(`Unknown supplemental license template: ${relativePath}`);
      addGeneratedFile(files, relativePath, contents);
      additions.push({ path: relativePath, source: `scripts/template-licenses/${artifact.source}` });
    }
  }
  return { additions, manifestSha256: calculateSha256(manifestContents) };
}

async function addMetadata(source, commit) {
  const { files, licenseContents, excludedFiles } = source;
  const supplementalLicenses = await addSupplementalLicenseNotices(files);
  for (const template of templateDefinitions) {
    const licenseFileName = files.has(`${template.id}/LICENSE`) ? "LICENSE.dimina" : "LICENSE";
    addGeneratedFile(files, `${template.id}/${licenseFileName}`, licenseContents);
    addGeneratedFile(files, `${template.id}/studio.project.json`, encodeJson({
      schemaVersion: 1,
      name: template.name,
      miniAppId: `dimina-${template.id}`,
      sourceRoot: ".",
    }));
    addGeneratedFile(files, `${template.id}/UPSTREAM.json`, encodeJson({
      schemaVersion: 1,
      repository,
      commit,
      sourceDirectory: `${sourceDirectory}/${template.id}`,
      license: "Apache-2.0",
      exclusionRules,
      excludedFiles: excludedFiles.filter((relativePath) => relativePath.startsWith(`${template.id}/`)).map((relativePath) => relativePath.slice(template.id.length + 1)),
      additions: [
        { path: licenseFileName, source: "LICENSE", description: "Unmodified repository root license; existing source licenses are preserved." },
        { path: "studio.project.json", description: "Local Studio project metadata." },
        { path: "UPSTREAM.json", description: "Source provenance and documented sync exclusions and additions." },
        ...supplementalLicenses.additions.filter((addition) => addition.path.startsWith(`${template.id}/`)).map((addition) => ({
          path: addition.path.slice(template.id.length + 1),
          source: addition.source,
          description: "Supplemental third-party copyright and license notices; not an original upstream extraction attachment.",
        })),
      ],
      sourceModifications: [],
    }));
  }
  addGeneratedFile(files, "catalog.json", encodeJson({
    schemaVersion: 1,
    defaultTemplateId: "base",
    templates: templateDefinitions,
  }));
  const distributedFiles = [...files.keys()].sort().map((relativePath) => ({
    path: relativePath,
    sha256: calculateSha256(files.get(relativePath)),
  }));
  addGeneratedFile(files, "upstream.json", encodeJson({
    schemaVersion: 1,
    repository,
    commit,
    sourceDirectory,
    license: "Apache-2.0",
    exclusionRules,
    excludedFiles,
    supplementalLicenses: {
      sourceManifest: "scripts/template-licenses/manifest.json",
      manifestSha256: supplementalLicenses.manifestSha256,
    },
    files: distributedFiles,
  }));
}

async function publishFiles(source) {
  const parentStatus = await filesystem.lstat(templatesParent);
  if (!parentStatus.isDirectory() || parentStatus.isSymbolicLink()) {
    throw new Error("The templates parent must be an existing regular directory.");
  }
  if (await verifyOwnedOutput()) {
    const previousManifest = await filesystem.readFile(path.join(outputDirectory, "upstream.json"));
    if (previousManifest.equals(source.files.get("upstream.json"))) return false;
  }
  const temporaryDirectory = await filesystem.mkdtemp(path.join(templatesParent, ".miniprogram-sync-"));
  const stagedDirectory = path.join(temporaryDirectory, "next");
  const backupDirectory = path.join(temporaryDirectory, "previous");
  let backupExists = false;
  try {
    await filesystem.mkdir(stagedDirectory);
    for (const [relativePath, contents] of source.files) {
      const destinationPath = path.join(stagedDirectory, ...relativePath.split("/"));
      await filesystem.mkdir(path.dirname(destinationPath), { recursive: true });
      const fileMode = source.sourceEntries.get(relativePath)?.mode === "100755" ? 0o755 : 0o644;
      await filesystem.writeFile(destinationPath, contents, { flag: "wx", mode: fileMode });
    }
    // Recheck immediately before swapping so local changes never get silently discarded.
    if (await verifyOwnedOutput()) {
      await filesystem.rename(outputDirectory, backupDirectory);
      backupExists = true;
    }
    try {
      await filesystem.rename(stagedDirectory, outputDirectory);
    } catch (error) {
      if (backupExists) {
        await filesystem.rename(backupDirectory, outputDirectory);
        backupExists = false;
      }
      throw error;
    }
    if (backupExists) {
      await filesystem.rm(backupDirectory, { recursive: true });
      backupExists = false;
    }
  } finally {
    // Preserve a backup if a failed rollback needs manual recovery.
    if (!backupExists) await filesystem.rm(temporaryDirectory, { recursive: true, force: true });
  }
  return true;
}

async function main() {
  const commit = parseCommitArgument();
  if (!commit) return;
  await verifyOwnedOutput();
  const source = await downloadSourceFiles(commit);
  await addMetadata(source, commit);
  const changed = await publishFiles(source);
  console.log(JSON.stringify({
    repository,
    commit,
    license: "Apache-2.0",
    changed,
    templateIds: [...templateIds],
    sourceFiles: source.sourceEntries.size,
    distributedFiles: source.files.size,
    totalBytes: [...source.files.values()].reduce((totalBytes, contents) => totalBytes + contents.length, 0),
    excludedFiles: source.excludedFiles,
    outputDirectory: "templates/miniprogram",
  }, null, 2));
}

main().catch((error) => {
  console.error(`Template sync failed: ${error.message}`);
  process.exitCode = 1;
});
