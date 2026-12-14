import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryDirectory = fileURLToPath(new URL("../", import.meta.url));
const registry = "https://registry.npmjs.org/";
export const releasePackages = [
  { name: "react-native-dimina", directory: "adapters/react-native", requiredFiles: ["lib/index.js", "lib/index.d.ts", "src/specs/NativeDimina.ts", "DiminaReactNative.podspec"] },
  { name: "expo-dimina-plugin", directory: "adapters/expo", requiredFiles: ["app.plugin.js", "plugin/index.js"] },
  { name: "dimina-wechat-navigation", directory: "adapters/wechat-navigation", requiredFiles: ["app.plugin.js", "scripts/prepare-sdk.cjs", "android/verify-navigation-sdk.gradle"] },
];

const helpText = `Usage: pnpm publish:npm [--dry-run | --publish] [--tag <tag>] [--package <name> ...]

Defaults to a dry run of all three adapter packages with the next tag.
--publish explicitly uploads the checked archives to https://registry.npmjs.org/.
--package selects an adapter by its complete npm name; it can be repeated.
Publishing requires a clean Git worktree and an authenticated npm account.
Versions are read from package.json and are never changed by this script.
`;

export function parsePublishOptions(commandArguments) {
  const options = { publish: false, tag: "next", packageNames: [], help: false };
  const seenOptions = new Set();
  for (let argumentIndex = 0; argumentIndex < commandArguments.length; argumentIndex += 1) {
    const argument = commandArguments[argumentIndex];
    if (argument === "--" && argumentIndex === 0) continue;
    if (argument === "--help" || argument === "-h") { options.help = true; continue; }
    if (argument === "--dry-run" || argument === "--publish") {
      if (seenOptions.has("mode")) throw new Error("Choose only one of --dry-run and --publish.");
      seenOptions.add("mode");
      options.publish = argument === "--publish";
      continue;
    }
    if (argument !== "--tag" && argument !== "--package") throw new Error(`Unknown option: ${argument}. Use --help.`);
    const value = commandArguments[++argumentIndex];
    if (!value || value.startsWith("-")) throw new Error(`Missing value for ${argument}.`);
    if (argument === "--tag") {
      if (seenOptions.has("tag") || !/^[a-z][a-z0-9-]*$/.test(value)) throw new Error("Specify one npm tag, such as next or latest.");
      seenOptions.add("tag");
      options.tag = value;
    } else {
      if (!releasePackages.some((releasePackage) => releasePackage.name === value) || options.packageNames.includes(value)) {
        throw new Error(`Unknown or duplicate release package: ${value}.`);
      }
      options.packageNames.push(value);
    }
  }
  return options;
}

function resolveNpmEntry() {
  const candidates = [process.env.npm_execpath, join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")];
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    candidates.push(join(directory, "npm"), join(directory, "node_modules/npm/bin/npm-cli.js"));
  }
  for (const candidate of candidates.filter(Boolean)) {
    try {
      const entry = realpathSync(candidate);
      if (basename(entry) === "npm-cli.js") return entry;
    } catch { /* npm may be available in a later PATH directory. */ }
  }
  throw new Error("Cannot locate npm-cli.js. Install npm alongside the development Node toolchain.");
}

function executeCommand(command, commandArguments, { cwd, capture = false }) {
  const executable = command === "npm" ? process.execPath : command;
  const argumentsList = command === "npm" ? [resolveNpmEntry(), ...commandArguments] : commandArguments;
  const result = spawnSync(executable, argumentsList, {
    cwd, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    shell: false, windowsHide: true, timeout: 180_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

export async function publishNpmPackages(options, { rootDirectory = repositoryDirectory, runCommand = executeCommand } = {}) {
  function run(command, commandArguments, cwd = rootDirectory, capture = false, allowFailure = false) {
    const result = runCommand(command, commandArguments, { cwd, capture });
    if (!allowFailure && result.status !== 0) {
      if (capture && result.stderr) process.stderr.write(result.stderr);
      throw new Error(`${command} ${commandArguments[0]} failed; no further packages will be published.`);
    }
    return result;
  }

  function requireCleanWorktree() {
    const result = run("git", ["status", "--porcelain", "--untracked-files=normal"], rootDirectory, true);
    if (result.stdout.trim()) throw new Error("Publishing requires a clean Git worktree. Commit the reviewed changes first.");
  }

  if (options.publish) requireCleanWorktree();
  const selectedPackages = releasePackages.filter((releasePackage) => !options.packageNames.length || options.packageNames.includes(releasePackage.name));
  const manifests = [];
  for (const releasePackage of selectedPackages) {
    const packageDirectory = join(rootDirectory, releasePackage.directory);
    const manifest = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"));
    if (manifest.name !== releasePackage.name || manifest.private === true || !manifest.version ||
        manifest.publishConfig?.access !== "public" || manifest.publishConfig?.registry !== registry) {
      throw new Error(`Invalid public release configuration: ${releasePackage.name}.`);
    }
    manifests.push({ ...releasePackage, manifest, packageDirectory });
  }

  const outputRoot = join(rootDirectory, "out/npm");
  await mkdir(outputRoot, { recursive: true });
  const outputDirectory = await mkdtemp(join(outputRoot, "release-"));
  console.log(`${options.publish ? "PUBLISH" : "DRY RUN"}: ${manifests.map(({ name, manifest }) => `${name}@${manifest.version}`).join(", ")} (tag: ${options.tag})`);

  const archives = [];
  // Finish every test, build and packaging check before uploading the first package.
  for (const releasePackage of manifests) {
    run("npm", ["test"], releasePackage.packageDirectory);
    if (releasePackage.manifest.scripts?.codegen) run("npm", ["run", "codegen"], releasePackage.packageDirectory);
    const result = run("npm", ["pack", "--json", "--ignore-scripts=false", "--pack-destination", outputDirectory], releasePackage.packageDirectory, true);
    const [packed] = JSON.parse(result.stdout);
    const requiredFiles = ["package.json", "LICENSE", "README.md", ...releasePackage.requiredFiles];
    if (packed?.name !== releasePackage.name || packed.version !== releasePackage.manifest.version ||
        typeof packed.filename !== "string" || basename(packed.filename) !== packed.filename || !packed.filename.endsWith(".tgz") ||
        !Array.isArray(packed.files) || requiredFiles.some((filename) => !packed.files.some((file) => file.path === filename))) {
      throw new Error(`Incomplete release archive: ${releasePackage.name}.`);
    }
    archives.push({ ...releasePackage, path: join(outputDirectory, packed.filename), integrity: packed.integrity });
  }

  async function publishArchive(archive, dryRun) {
    const contents = await readFile(archive.path);
    const integrity = `sha512-${createHash("sha512").update(contents).digest("base64")}`;
    if (integrity !== archive.integrity) throw new Error(`Release archive changed: ${archive.name}.`);
    run("npm", ["publish", archive.path, "--ignore-scripts", "--access", "public", "--tag", options.tag, "--registry", registry,
      ...(dryRun ? ["--dry-run"] : [])], archive.packageDirectory);
  }

  for (const archive of archives) await publishArchive(archive, true);
  if (options.publish) {
    requireCleanWorktree();
    run("npm", ["whoami", "--registry", registry], rootDirectory, true);
    for (const archive of archives) {
      const result = run("npm", ["view", `${archive.name}@${archive.manifest.version}`, "version", "--json", "--registry", registry,
        "--fetch-retries=0", "--fetch-timeout=20000"], rootDirectory, true, true);
      if (result.status === 0) throw new Error(`Version already exists: ${archive.name}@${archive.manifest.version}.`);
      let errorCode;
      try { errorCode = JSON.parse(result.stdout).error?.code; } catch { /* Non-JSON registry failures must not be treated as an unused version. */ }
      if (errorCode !== "E404") throw new Error(`Cannot verify unused npm version for ${archive.name}; check registry access before retrying.`);
    }
    for (const archive of archives) await publishArchive(archive, false);
  }
  console.log(`${options.publish ? "Published" : "Dry run complete; nothing uploaded"}. Archives: ${outputDirectory}`);
  return { outputDirectory, packages: archives.map(({ name, manifest }) => `${name}@${manifest.version}`), published: options.publish };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parsePublishOptions(process.argv.slice(2));
    if (options.help) console.log(helpText);
    else await publishNpmPackages(options);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
