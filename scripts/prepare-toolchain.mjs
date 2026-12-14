import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryDirectory = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const nodeVersion = process.versions.node.split(".").map(Number);
if (nodeVersion[0] < 22 || (nodeVersion[0] === 22 && nodeVersion[1] < 22) ||
    (nodeVersion[0] === 22 && nodeVersion[1] === 22 && nodeVersion[2] < 3)) {
  throw new Error("Preparing the bundled DMCC toolchain requires Node >=22.22.3");
}
const targetDirectory = join(repositoryDirectory, "apps/studio/resources/toolchain");
const deploymentDirectory = join(targetDirectory, "compiler");
await mkdir(targetDirectory, { recursive: true });
const nodeFilename = process.platform === "win32" ? "node.exe" : "node";
await copyFile(process.execPath, join(targetDirectory, nodeFilename));
await chmod(join(targetDirectory, nodeFilename), 0o755);
const lockDigest = createHash("sha256").update(await readFile(join(repositoryDirectory, "pnpm-lock.yaml"))).digest("hex");
let previousManifest;
try { previousManifest = JSON.parse(await readFile(join(targetDirectory, "manifest.json"), "utf8")); } catch { /* First assembly. */ }
if (previousManifest?.lockDigest !== lockDigest) {
  await rm(deploymentDirectory, { recursive: true, force: true });
  const pnpmArguments = ["--filter", "@dimina-studio/dimina-adapter", "deploy", "--legacy", "--prod", deploymentDirectory];
  if (process.env.npm_execpath) {
    execFileSync(process.execPath, [process.env.npm_execpath, ...pnpmArguments], { cwd: repositoryDirectory, stdio: "inherit" });
  } else {
    execFileSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", pnpmArguments, { cwd: repositoryDirectory, stdio: "inherit", shell: process.platform === "win32" });
  }
}
await copyFile(join(repositoryDirectory, "apps/studio/dist/utility.cjs"), join(deploymentDirectory, "utility.cjs"));
const compilerPackage = JSON.parse(await readFile(join(dirname(require.resolve("@dimina/compiler")), "../package.json"), "utf8"));
await writeFile(join(targetDirectory, "manifest.json"), JSON.stringify({
  nodeVersion: process.versions.node,
  nodeSha256: createHash("sha256").update(await readFile(process.execPath)).digest("hex"),
  compilerVersion: compilerPackage.version,
  platform: process.platform,
  architecture: process.arch,
  lockDigest,
}, null, 2));
console.log(`Bundled Node ${process.versions.node} + DMCC ${compilerPackage.version} (${process.platform}/${process.arch})`);
