import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const repositoryDirectory = fileURLToPath(new URL("../../../", import.meta.url));
const require = createRequire(new URL("../../../package.json", import.meta.url));
const result = spawnSync(process.execPath, ["--import", require.resolve("tsx"), "scripts/prepare-expo-examples.ts"], {
  cwd: repositoryDirectory, stdio: "inherit", shell: false,
});
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(`Mini program preparation failed (${result.status ?? result.signal}).`);
