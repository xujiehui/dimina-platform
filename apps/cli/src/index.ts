import { lstat, readFile, readdir } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOLCHAIN_ID, mobilePackageOptionsSchema, type MobilePackageOptions } from "@dimina-studio/contracts";
import { DiminaCompilerAdapter, resolveCompilerEntry } from "@dimina-studio/dimina-adapter";
import { BuildManager, WorkspaceService, exportMobilePackage, listProjectTemplates, resolveProjectTemplateDirectory } from "@dimina-studio/tool-core";

const PACKAGE_USAGE = "Usage: dimina-studio package <project> --destination <zip> --version-code <integer> [--version-name <name>] [--output <dataDir>]";

interface PackageArguments {
  projectPath: string;
  destinationPath: string;
  dataDirectory?: string;
  mobilePackageOptions: MobilePackageOptions;
}

const HELP_TEXT = `Dimina Studio CLI

Usage:
  dimina-studio help
  dimina-studio templates
  dimina-studio create <destination> [--template <id>]
  dimina-studio build <project> [--output <dataDir>]
  dimina-studio package <project> --destination <zip> --version-code <integer> [--version-name <name>] [--output <dataDir>]
  dimina-studio doctor

Builds use the official @dimina/compiler toolchain. Project scripts are not run.
create defaults to the official base example; --template selects a bundled example.
--output selects the build data directory (artifacts, sources, staging, active).
Packages are local, unsigned mobile ZIP archives; no cloud service is used.
--destination selects a new .zip file; existing files are never overwritten.
--version-code is a decimal integer from 0 to 2147483647; --version-name is optional (1-100 characters).
`;

export async function runCli(commandArguments: readonly string[]): Promise<number> {
  const [command = "help", ...remainingArguments] = commandArguments;
  if (command === "help" || command === "--help" || command === "-h") {
    console.log(HELP_TEXT);
    return 0;
  }
  if (command === "doctor") {
    if (remainingArguments.length !== 0) throw new Error("Usage: dimina-studio doctor");
    const compilerEntry = resolveCompilerEntry(import.meta.url);
    const compilerPackage: unknown = JSON.parse(await readFile(resolve(dirname(compilerEntry), "..", "..", "package.json"), "utf8"));
    const compilerVersion = typeof compilerPackage === "object" && compilerPackage !== null && "version" in compilerPackage ? String(compilerPackage.version) : "unknown";
    const supportedNode = isSupportedNodeVersion(process.versions.node);
    console.log(JSON.stringify({
      node: { executable: process.execPath, version: process.versions.node, supported: supportedNode, required: ">=22.22.3" },
      compiler: { name: "@dimina/compiler", version: compilerVersion, entry: compilerEntry },
      toolchainId: TOOLCHAIN_ID,
    }, null, 2));
    return supportedNode && compilerVersion === "1.3.3" ? 0 : 1;
  }
  if (command === "templates") {
    if (remainingArguments.length !== 0) throw new Error("Usage: dimina-studio templates");
    console.log(JSON.stringify(await listProjectTemplates(await findTemplateDirectory()), null, 2));
    return 0;
  }
  if (command === "create") {
    if (!remainingArguments[0] || remainingArguments[0].startsWith("-") ||
        (remainingArguments.length !== 1 && (remainingArguments.length !== 3 || remainingArguments[1] !== "--template" || !remainingArguments[2]))) {
      throw new Error("Usage: dimina-studio create <destination> [--template <id>]");
    }
    const workspaceService = new WorkspaceService();
    try {
      const templateDirectory = await resolveProjectTemplateDirectory(await findTemplateDirectory(), remainingArguments[2]);
      const workspace = await workspaceService.create(templateDirectory, resolve(remainingArguments[0]));
      console.log(JSON.stringify(workspace, null, 2));
      return 0;
    } finally {
      workspaceService.closeAll();
    }
  }
  if (command === "package") {
    const packageArguments = parsePackageArguments(remainingArguments);
    if (!isSupportedNodeVersion(process.versions.node)) throw new Error(`Node.js >=22.22.3 is required; current version is ${process.versions.node}.`);
    await assertPackageDestinationAvailable(packageArguments.destinationPath);
    const workspaceService = new WorkspaceService();
    try {
      const workspace = await workspaceService.open(packageArguments.projectPath);
      const buildManager = new BuildManager({
        adapter: new DiminaCompilerAdapter({ nodeExecutable: process.execPath, compilerEntry: resolveCompilerEntry(import.meta.url) }),
        dataDirectory: packageArguments.dataDirectory ?? join(workspace.rootPath, ".dimina"),
      });
      const exportController = new AbortController();
      const unsubscribe = buildManager.subscribe((event) => {
        if (event.message) process.stderr.write(event.message.endsWith("\n") ? event.message : `${event.message}\n`);
      });
      const handleInterrupt = () => {
        buildManager.cancel(workspace.workspaceId);
        exportController.abort(new Error("The package command was interrupted."));
      };
      process.once("SIGINT", handleInterrupt);
      try {
        const buildResult = await buildManager.start(workspace).result;
        if (buildResult.status !== "succeeded") {
          console.log(JSON.stringify(buildResult, null, 2));
          return buildResult.status === "cancelled" ? 130 : 1;
        }
        if (!buildResult.artifact) throw new Error("The build succeeded without an artifact to package.");
        exportController.signal.throwIfAborted();
        const mobilePackage = await exportMobilePackage(workspace, buildResult.artifact, packageArguments.destinationPath, packageArguments.mobilePackageOptions, exportController.signal);
        console.log(JSON.stringify({ buildResult, mobilePackage }, null, 2));
        return 0;
      } finally {
        process.removeListener("SIGINT", handleInterrupt);
        unsubscribe();
        await buildManager.dispose();
      }
    } finally {
      workspaceService.closeAll();
    }
  }
  if (command === "build") {
    if (!isSupportedNodeVersion(process.versions.node)) throw new Error(`Node.js >=22.22.3 is required; current version is ${process.versions.node}.`);
    const projectPath = remainingArguments[0];
    if (!projectPath || projectPath.startsWith("--") || (remainingArguments.length !== 1 && (remainingArguments.length !== 3 || remainingArguments[1] !== "--output" || !remainingArguments[2]))) {
      throw new Error("Usage: dimina-studio build <project> [--output <dataDir>]");
    }
    const workspaceService = new WorkspaceService();
    const workspace = await workspaceService.open(resolve(projectPath));
    const buildManager = new BuildManager({
      adapter: new DiminaCompilerAdapter({ nodeExecutable: process.execPath, compilerEntry: resolveCompilerEntry(import.meta.url) }),
      dataDirectory: remainingArguments[2] ? resolve(remainingArguments[2]) : join(workspace.rootPath, ".dimina"),
    });
    const unsubscribe = buildManager.subscribe((event) => {
      if (event.message) process.stderr.write(event.message.endsWith("\n") ? event.message : `${event.message}\n`);
    });
    const handleInterrupt = () => buildManager.cancel(workspace.workspaceId);
    process.once("SIGINT", handleInterrupt);
    try {
      const buildResult = await buildManager.start(workspace).result;
      console.log(JSON.stringify(buildResult, null, 2));
      return buildResult.status === "succeeded" ? 0 : buildResult.status === "cancelled" ? 130 : 1;
    } finally {
      process.removeListener("SIGINT", handleInterrupt);
      unsubscribe();
      await buildManager.dispose();
      workspaceService.closeAll();
    }
  }
  throw new Error(`Unknown command: ${command}. Run dimina-studio help for usage.`);
}

function parsePackageArguments(commandArguments: readonly string[]): PackageArguments {
  const projectArgument = commandArguments[0];
  if (!projectArgument || projectArgument.startsWith("-")) throw new Error(PACKAGE_USAGE);
  const supportedOptions = new Set(["--destination", "--version-code", "--version-name", "--output"]);
  const optionValues = new Map<string, string>();
  for (let argumentIndex = 1; argumentIndex < commandArguments.length; argumentIndex += 2) {
    const optionName = commandArguments[argumentIndex];
    if (!supportedOptions.has(optionName)) throw new Error(`Unknown package option: ${optionName}. ${PACKAGE_USAGE}`);
    if (optionValues.has(optionName)) throw new Error(`Duplicate package option: ${optionName}. ${PACKAGE_USAGE}`);
    const optionValue = commandArguments[argumentIndex + 1];
    if (!optionValue || optionValue.startsWith("--")) throw new Error(`Missing value for package option: ${optionName}. ${PACKAGE_USAGE}`);
    optionValues.set(optionName, optionValue);
  }
  const destinationArgument = optionValues.get("--destination");
  const versionCodeArgument = optionValues.get("--version-code");
  if (!destinationArgument || versionCodeArgument === undefined) throw new Error(PACKAGE_USAGE);
  if (/[^0-9]/.test(versionCodeArgument) || Number(versionCodeArgument) > 2_147_483_647) {
    throw new Error("--version-code must be a decimal integer from 0 to 2147483647.");
  }
  const versionName = optionValues.get("--version-name");
  const parsedOptions = mobilePackageOptionsSchema.safeParse({
    versionCode: Number(versionCodeArgument),
    ...(versionName === undefined ? {} : { versionName }),
  });
  if (!parsedOptions.success) throw new Error(`Invalid package options: ${parsedOptions.error.message}`);
  const projectPath = resolve(projectArgument);
  const destinationPath = resolve(destinationArgument);
  if (destinationPath.includes("\0") || extname(destinationPath).toLowerCase() !== ".zip") {
    throw new Error("--destination must be a valid .zip file path.");
  }
  const relativeDestination = relative(projectPath, destinationPath);
  const isInsideProject = relativeDestination === "" || (!isAbsolute(relativeDestination) && relativeDestination !== ".." && !relativeDestination.startsWith(`..${sep}`));
  // Match the build manager's excluded top-level directories, not arbitrary source folders.
  const excludedDirectories = new Set([".git", "node_modules", ".dimina", "dist", "out"]);
  if (isInsideProject && !excludedDirectories.has(relativeDestination.split(sep)[0])) {
    throw new Error("--destination must be outside the project or inside an excluded directory such as .dimina.");
  }
  const outputArgument = optionValues.get("--output");
  return {
    projectPath,
    destinationPath,
    dataDirectory: outputArgument === undefined ? undefined : resolve(outputArgument),
    mobilePackageOptions: parsedOptions.data,
  };
}

async function assertPackageDestinationAvailable(destinationPath: string): Promise<void> {
  try {
    await lstat(destinationPath);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  throw new Error(`The destination already exists; it will not be overwritten: ${destinationPath}`);
}

function isSupportedNodeVersion(version: string): boolean {
  const [majorVersion, minorVersion, patchVersion] = version.split(".").map(Number);
  return majorVersion > 22 || majorVersion === 22 && (minorVersion > 22 || minorVersion === 22 && patchVersion >= 3);
}

async function findTemplateDirectory(): Promise<string> {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const templateRoots = [
    resolve(moduleDirectory, "..", "..", "..", "templates"),
    resolve(moduleDirectory, "..", "templates"),
    join(moduleDirectory, "templates"),
    resolve(process.cwd(), "templates"),
  ];
  for (const templateRoot of new Set(templateRoots)) {
    try {
      if ((await lstat(join(templateRoot, "miniprogram/catalog.json"))).isFile()) return join(templateRoot, "miniprogram");
    } catch (error) {
      if (!isMissingPath(error)) throw error;
    }
    if (await containsProjectConfig(templateRoot)) return templateRoot;
    if (await containsProjectConfig(join(templateRoot, "minimal"))) return join(templateRoot, "minimal");
    let templateEntries;
    try {
      templateEntries = await readdir(templateRoot, { withFileTypes: true });
    } catch (error) {
      if (isMissingPath(error)) continue;
      throw error;
    }
    const matchingTemplates: string[] = [];
    for (const templateEntry of templateEntries) {
      const candidateDirectory = join(templateRoot, templateEntry.name);
      if (templateEntry.isDirectory() && await containsProjectConfig(candidateDirectory)) matchingTemplates.push(candidateDirectory);
    }
    if (matchingTemplates.length === 1) return matchingTemplates[0];
  }
  throw new Error("Cannot find the bundled project templates. Expected templates/miniprogram/catalog.json or a standalone template with studio.project.json.");
}

async function containsProjectConfig(directoryPath: string): Promise<boolean> {
  try {
    return (await lstat(join(directoryPath, "studio.project.json"))).isFile();
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw error;
  }
}

function isMissingPath(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}
