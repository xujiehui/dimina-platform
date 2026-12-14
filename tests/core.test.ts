import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { type BuildEvent, type CompilerAdapter, type CompilerInput, type Diagnostic } from "@dimina-studio/contracts";
import { DiminaCompilerAdapter } from "@dimina-studio/dimina-adapter";
import { BuildManager, WorkspaceService } from "@dimina-studio/tool-core";

function createDeferred<Value>() {
  let resolveValue: (value: Value) => void = () => { throw new Error("Deferred promise has not been initialized."); };
  const promise = new Promise<Value>((resolvePromise) => { resolveValue = resolvePromise; });
  return { promise, resolve: resolveValue };
}

async function removeTestDirectory(directoryPath: string): Promise<void> {
  const pathStatus = await lstat(directoryPath);
  if (pathStatus.isDirectory() && !pathStatus.isSymbolicLink()) {
    await chmod(directoryPath, 0o700);
    for (const directoryEntry of await readdir(directoryPath)) await removeTestDirectory(join(directoryPath, directoryEntry));
  }
  await rm(directoryPath, { recursive: true, force: true });
}

async function prepareBuildProject(testContext: TestContext) {
  const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-core-"));
  testContext.after(() => removeTestDirectory(temporaryDirectory));
  const projectDirectory = join(temporaryDirectory, "project with spaces \u4e2d\u6587");
  const dataDirectory = join(temporaryDirectory, "build data");
  await mkdir(projectDirectory);
  await writeFile(join(projectDirectory, "studio.project.json"), JSON.stringify({ schemaVersion: 1, name: "Build fixture", miniAppId: "fixture-platform-app", sourceRoot: "." }));
  await writeFile(join(projectDirectory, "app.js"), "const originalContent = 'snapshot';\n");
  const workspaceService = new WorkspaceService();
  const workspace = await workspaceService.open(projectDirectory);
  return { temporaryDirectory, projectDirectory, dataDirectory, workspaceService, workspace };
}

async function writeCompilerOutput(input: CompilerInput, label = "compiled"): Promise<void> {
  await mkdir(join(input.outputDirectory, "main"), { recursive: true });
  await writeFile(join(input.outputDirectory, "main", "app-config.json"), JSON.stringify({ appId: "fixture-app" }));
  await writeFile(join(input.outputDirectory, "main", "logic.js"), `console.log(${JSON.stringify(label)});`);
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  signal.throwIfAborted();
  return new Promise((_resolvePromise, rejectPromise) => signal.addEventListener("abort", () => rejectPromise(signal.reason), { once: true }));
}

test("builds use and retain an immutable source snapshot instead of live project files", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  const scriptsMarker = join(fixture.temporaryDirectory, "scripts-must-not-run");
  await writeFile(join(fixture.projectDirectory, "package.json"), JSON.stringify({ scripts: { prebuild: `touch ${scriptsMarker}`, build: `touch ${scriptsMarker}` } }));
  const compilerStarted = createDeferred<CompilerInput>();
  const releaseCompiler = createDeferred<void>();
  const events: BuildEvent[] = [];
  const adapter: CompilerAdapter = {
    async compile(input) {
      compilerStarted.resolve(input);
      await releaseCompiler.promise;
      await writeCompilerOutput(input, await readFile(join(input.sourceDirectory, "app.js"), "utf8"));
      return [];
    },
  };
  const buildManager = new BuildManager({ adapter, dataDirectory: fixture.dataDirectory });
  testContext.after(() => buildManager.dispose());
  buildManager.subscribe((event) => events.push(event));
  const pendingBuild = buildManager.start(fixture.workspace);
  const compilerInput = await compilerStarted.promise;
  assert.notEqual(compilerInput.sourceDirectory, fixture.workspace.rootPath);
  assert.equal((await stat(join(compilerInput.sourceDirectory, "app.js"))).mode & 0o222, 0);
  await writeFile(join(fixture.projectDirectory, "app.js"), "changed while building");
  releaseCompiler.resolve();
  const result = await pendingBuild.result;
  assert.equal(result.status, "succeeded", JSON.stringify(result.diagnostics));
  assert.ok(result.artifact);
  assert.equal(result.artifact.appId, "fixture-app");
  assert.notEqual(result.artifact.appId, fixture.workspace.project.miniAppId);
  assert.match(result.artifact.artifactDigest, /^[a-f0-9]{64}$/);
  assert.match(result.artifact.sourceDigest, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(join(fixture.dataDirectory, "sources", result.artifact.sourceDigest, "app.js"), "utf8"), "const originalContent = 'snapshot';\n");
  assert.match(await readFile(join(result.artifact.outputPath, "main", "logic.js"), "utf8"), /snapshot/);
  assert.equal((JSON.parse(await readFile(join(fixture.dataDirectory, "active", `${fixture.workspace.workspaceId}.json`), "utf8")) as { buildId: string }).buildId, result.buildId);
  assert.deepEqual(await readdir(join(fixture.dataDirectory, "staging")), []);
  await assert.rejects(lstat(scriptsMarker), { code: "ENOENT" });
  assert.equal(events.at(-1)?.artifact?.artifactDigest, result.artifact.artifactDigest);
  assert.ok(events.every((event) => event.protocolVersion === 1));
});

test("artifact runtime identity uses snapshot project appid rather than the platform identity", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  await writeFile(join(fixture.projectDirectory, "project.config.json"), JSON.stringify({ appid: "wx0000000000000001" }));
  const compilerStarted = createDeferred<void>();
  const releaseCompiler = createDeferred<void>();
  const buildManager = new BuildManager({
    adapter: {
      async compile(input) {
        compilerStarted.resolve();
        await releaseCompiler.promise;
        await writeCompilerOutput(input);
        await writeFile(join(input.outputDirectory, "main", "app-config.json"), JSON.stringify({ app: { pages: [] }, modules: {}, projectName: "Fixture" }));
        return [];
      },
    },
    dataDirectory: fixture.dataDirectory,
  });
  testContext.after(() => buildManager.dispose());
  const pendingBuild = buildManager.start(fixture.workspace);
  await compilerStarted.promise;
  await writeFile(join(fixture.projectDirectory, "project.config.json"), JSON.stringify({ appid: "wx0000000000000002" }));
  releaseCompiler.resolve();
  const result = await pendingBuild.result;
  assert.equal(result.status, "succeeded", JSON.stringify(result.diagnostics));
  assert.equal(result.artifact?.appId, "wx0000000000000001");
  assert.notEqual(result.artifact?.appId, fixture.workspace.project.miniAppId);
  const activeArtifact = JSON.parse(await readFile(join(fixture.dataDirectory, "active", `${fixture.workspace.workspaceId}.json`), "utf8")) as { appId: string };
  assert.equal(activeArtifact.appId, "wx0000000000000001");
});

test("invalid runtime identities fail without replacing the successful manifest or using miniAppId", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  let compiledAppId: unknown = "fixture-runtime-app";
  const buildManager = new BuildManager({
    adapter: {
      async compile(input) {
        await writeCompilerOutput(input);
        await writeFile(join(input.outputDirectory, "main", "app-config.json"), JSON.stringify({ appId: compiledAppId }));
        return [];
      },
    },
    dataDirectory: fixture.dataDirectory,
  });
  testContext.after(() => buildManager.dispose());
  await writeFile(join(fixture.projectDirectory, "project.config.json"), JSON.stringify({ projectname: "No appid field" }));
  const successfulResult = await buildManager.start(fixture.workspace).result;
  assert.equal(successfulResult.status, "succeeded");
  assert.equal(successfulResult.artifact?.appId, "fixture-runtime-app");
  const manifestPath = join(fixture.dataDirectory, "active", `${fixture.workspace.workspaceId}.json`);
  const successfulManifest = await readFile(manifestPath, "utf8");
  for (const invalidAppId of ["", " ", "../outside", 123, null]) {
    await writeFile(join(fixture.projectDirectory, "project.config.json"), JSON.stringify({ appid: invalidAppId }));
    const result = await buildManager.start(fixture.workspace).result;
    assert.equal(result.status, "failed");
    assert.match(result.diagnostics[0].message, /Invalid runtime appId from project\.config\.json\.appid/);
    assert.equal(await readFile(manifestPath, "utf8"), successfulManifest);
  }
  await rm(join(fixture.projectDirectory, "project.config.json"));
  for (const invalidAppId of [undefined, "", " ", "../outside", 123, null]) {
    compiledAppId = invalidAppId;
    const result = await buildManager.start(fixture.workspace).result;
    assert.equal(result.status, "failed");
    assert.match(result.diagnostics[0].message, /Invalid runtime appId from main\/app-config\.json\.appId/);
    assert.equal(await readFile(manifestPath, "utf8"), successfulManifest);
  }
  assert.deepEqual(await readdir(join(fixture.dataDirectory, "staging")), []);
});

test("a superseded compiler finishing after a new success cannot overwrite its artifact manifest", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  const firstStarted = createDeferred<CompilerInput>();
  const secondStarted = createDeferred<CompilerInput>();
  const releaseFirst = createDeferred<void>();
  const releaseSecond = createDeferred<void>();
  let compilationCount = 0;
  const adapter: CompilerAdapter = {
    async compile(input) {
      compilationCount += 1;
      const compilerNumber = compilationCount;
      if (compilerNumber === 1) {
        firstStarted.resolve(input);
        await releaseFirst.promise;
      } else {
        secondStarted.resolve(input);
        await releaseSecond.promise;
      }
      // Deliberately ignore abort here to exercise the manager's stale-result guard.
      await writeCompilerOutput(input, compilerNumber === 1 ? "old" : "new");
      return [];
    },
  };
  const buildManager = new BuildManager({ adapter, dataDirectory: fixture.dataDirectory });
  testContext.after(() => buildManager.dispose());
  const firstBuild = buildManager.start(fixture.workspace);
  const firstInput = await firstStarted.promise;
  const secondBuild = buildManager.start(fixture.workspace);
  assert.equal(firstInput.signal.aborted, true);
  await secondStarted.promise;
  releaseSecond.resolve();
  const secondResult = await secondBuild.result;
  assert.equal(secondResult.status, "succeeded");
  const manifestPath = join(fixture.dataDirectory, "active", `${fixture.workspace.workspaceId}.json`);
  const successfulManifest = await readFile(manifestPath, "utf8");
  releaseFirst.resolve();
  const firstResult = await firstBuild.result;
  assert.equal(firstResult.status, "cancelled");
  assert.equal(firstResult.artifact, undefined);
  assert.equal(await readFile(manifestPath, "utf8"), successfulManifest);
  assert.match(await readFile(join(secondResult.artifact!.outputPath, "main", "logic.js"), "utf8"), /new/);
  assert.deepEqual(await readdir(join(fixture.dataDirectory, "staging")), []);
});

test("compiler failures, missing outputs, and cancellation preserve the last successful manifest", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  let compilationMode: "success" | "error" | "missing" | "cancel" = "success";
  const cancelStarted = createDeferred<void>();
  const adapter: CompilerAdapter = {
    async compile(input) {
      if (compilationMode === "error") return [{ source: "dmcc", severity: "error", message: "Expected compiler failure" }];
      if (compilationMode === "missing") return [];
      if (compilationMode === "cancel") {
        cancelStarted.resolve();
        return waitForAbort(input.signal);
      }
      await writeCompilerOutput(input);
      return [];
    },
  };
  const buildManager = new BuildManager({ adapter, dataDirectory: fixture.dataDirectory });
  testContext.after(() => buildManager.dispose());
  const successfulResult = await buildManager.start(fixture.workspace).result;
  assert.equal(successfulResult.status, "succeeded");
  const manifestPath = join(fixture.dataDirectory, "active", `${fixture.workspace.workspaceId}.json`);
  const successfulManifest = await readFile(manifestPath, "utf8");
  for (const failureMode of ["error", "missing"] as const) {
    compilationMode = failureMode;
    const failedResult = await buildManager.start(fixture.workspace).result;
    assert.equal(failedResult.status, "failed");
    assert.equal(await readFile(manifestPath, "utf8"), successfulManifest);
    assert.deepEqual(await readdir(join(fixture.dataDirectory, "staging")), []);
  }
  compilationMode = "cancel";
  const cancelledBuild = buildManager.start(fixture.workspace);
  await cancelStarted.promise;
  buildManager.cancel(fixture.workspace.workspaceId);
  assert.equal((await cancelledBuild.result).status, "cancelled");
  assert.equal(await readFile(manifestPath, "utf8"), successfulManifest);
  assert.ok((await stat(join(successfulResult.artifact!.outputPath, "main", "logic.js"))).isFile());
  assert.deepEqual(await readdir(join(fixture.dataDirectory, "staging")), []);
});

test("timeouts abort the compiler and clean staging", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  let compilerSignal: AbortSignal | undefined;
  const buildManager = new BuildManager({
    adapter: { async compile(input) { compilerSignal = input.signal; return waitForAbort(input.signal); } },
    dataDirectory: fixture.dataDirectory,
    timeoutMs: 200,
  });
  testContext.after(() => buildManager.dispose());
  const result = await buildManager.start(fixture.workspace).result;
  assert.equal(result.status, "failed");
  assert.match(result.diagnostics[0].message, /timeout/);
  if (compilerSignal) assert.equal(compilerSignal.aborted, true);
  assert.deepEqual(await readdir(join(fixture.dataDirectory, "staging")), []);
});

test("independent TypeScript noEmit checking reports source locations and ignores project config hooks", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  await writeFile(join(fixture.projectDirectory, "app.ts"), 'export const pageTitle: string = 42;\n');
  await writeFile(join(fixture.projectDirectory, "tsconfig.json"), JSON.stringify({ extends: "./does-not-exist.json", compilerOptions: { plugins: [{ name: "never-load-project-plugins" }] } }));
  let compilerInvocations = 0;
  const buildManager = new BuildManager({
    adapter: { async compile(input) { compilerInvocations += 1; await writeCompilerOutput(input); return []; } },
    dataDirectory: fixture.dataDirectory,
  });
  testContext.after(() => buildManager.dispose());
  const result = await buildManager.start(fixture.workspace).result;
  assert.equal(result.status, "failed");
  assert.equal(compilerInvocations, 0);
  const typeDiagnostic = result.diagnostics.find((diagnostic) => diagnostic.source === "typescript" && diagnostic.message.includes("TS2322"));
  assert.ok(typeDiagnostic, JSON.stringify(result.diagnostics));
  assert.equal(typeDiagnostic.file, "app.ts");
  assert.equal(typeDiagnostic.line, 1);
  assert.equal(typeDiagnostic.column, 14);
  await writeFile(join(fixture.projectDirectory, "app.ts"), 'export const pageTitle: string = "fixed";\n');
  const fixedResult = await buildManager.start(fixture.workspace).result;
  assert.equal(fixedResult.status, "succeeded", JSON.stringify(fixedResult.diagnostics));
  assert.equal(compilerInvocations, 1);
});

test("artifact hashing includes every output file and retains stable source digests", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  let extraAssetContent = "first asset";
  const buildManager = new BuildManager({
    adapter: { async compile(input) { await writeCompilerOutput(input); await writeFile(join(input.outputDirectory, "extra.txt"), extraAssetContent); return []; } },
    dataDirectory: fixture.dataDirectory,
  });
  testContext.after(() => buildManager.dispose());
  const firstResult = await buildManager.start(fixture.workspace).result;
  extraAssetContent = "different asset";
  const secondResult = await buildManager.start(fixture.workspace).result;
  assert.equal(firstResult.status, "succeeded");
  assert.equal(secondResult.status, "succeeded");
  assert.equal(firstResult.artifact?.sourceDigest, secondResult.artifact?.sourceDigest);
  assert.notEqual(firstResult.artifact?.artifactDigest, secondResult.artifact?.artifactDigest);
});

test("source and output symlinks fail builds without publishing a manifest", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  const outsideFile = join(fixture.temporaryDirectory, "outside.txt");
  await writeFile(outsideFile, "outside");
  let addOutputLink = false;
  const buildManager = new BuildManager({
    adapter: { async compile(input) { await writeCompilerOutput(input); if (addOutputLink) await symlink(outsideFile, join(input.outputDirectory, "linked.txt")); return []; } },
    dataDirectory: fixture.dataDirectory,
  });
  testContext.after(() => buildManager.dispose());
  await symlink(outsideFile, join(fixture.projectDirectory, "linked.txt"));
  assert.equal((await buildManager.start(fixture.workspace).result).status, "failed");
  await rm(join(fixture.projectDirectory, "linked.txt"));
  addOutputLink = true;
  const outputResult = await buildManager.start(fixture.workspace).result;
  assert.equal(outputResult.status, "failed");
  assert.match(outputResult.diagnostics[0].message, /Symbolic links/);
  await assert.rejects(lstat(join(fixture.dataDirectory, "active", `${fixture.workspace.workspaceId}.json`)), { code: "ENOENT" });
  assert.deepEqual(await readdir(join(fixture.dataDirectory, "staging")), []);
});

test("DMCC subprocess arguments are literal and credential-bearing environment variables are omitted", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  const compilerEntry = join(fixture.temporaryDirectory, "inspect compiler.mjs");
  await writeFile(compilerEntry, 'console.log(JSON.stringify({ arguments: process.argv.slice(2), secret: process.env.DIMINA_SIGNING_SECRET, nodeOptions: process.env.NODE_OPTIONS }));\n');
  const previousSecret = process.env.DIMINA_SIGNING_SECRET;
  const previousNodeOptions = process.env.NODE_OPTIONS;
  process.env.DIMINA_SIGNING_SECRET = "must-not-reach-child";
  process.env.NODE_OPTIONS = "--require=/must-not-run.cjs";
  let compilerLog = "";
  try {
    const adapter = new DiminaCompilerAdapter({ nodeExecutable: process.execPath, compilerEntry });
    const diagnostics = await adapter.compile({ sourceDirectory: fixture.projectDirectory, outputDirectory: fixture.dataDirectory, signal: new AbortController().signal, onLog: (message) => { compilerLog += message; } });
    assert.deepEqual(diagnostics, []);
    const childReport = JSON.parse(compilerLog) as { arguments: string[]; secret?: string; nodeOptions?: string };
    assert.deepEqual(childReport.arguments, ["build", "-c", fixture.projectDirectory, "-s", fixture.dataDirectory, "--no-app-id-dir", "--sourcemap", "--compatibility-report"]);
    assert.equal(childReport.secret, undefined);
    assert.equal(childReport.nodeOptions, undefined);
  } finally {
    if (previousSecret === undefined) delete process.env.DIMINA_SIGNING_SECRET;
    else process.env.DIMINA_SIGNING_SECRET = previousSecret;
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousNodeOptions;
  }
});

test("DMCC nonzero exits and excessive output become error diagnostics", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  const compilerEntry = join(fixture.temporaryDirectory, "failing compiler.mjs");
  await writeFile(compilerEntry, 'process.stderr.write("specific compiler failure\\n"); process.exitCode = 7;\n');
  const adapter = new DiminaCompilerAdapter({ nodeExecutable: process.execPath, compilerEntry });
  const input: CompilerInput = { sourceDirectory: fixture.projectDirectory, outputDirectory: fixture.dataDirectory, signal: new AbortController().signal, onLog: () => undefined };
  const diagnostics: Diagnostic[] = await adapter.compile(input);
  assert.equal(diagnostics[0].severity, "error");
  assert.match(diagnostics[0].message, /code 7/);
  assert.match(diagnostics[0].message, /specific compiler failure/);
  await writeFile(compilerEntry, 'process.stdout.write("x".repeat(1_100_000)); setInterval(() => {}, 1000);\n');
  const excessiveOutput = await adapter.compile(input);
  assert.equal(excessiveOutput[0].severity, "error");
  assert.match(excessiveOutput[0].message, /logging limit/);
});

test("DMCC abort waits for the process close before settling", async (testContext) => {
  const fixture = await prepareBuildProject(testContext);
  const closedMarker = join(fixture.temporaryDirectory, "closed-marker");
  const compilerEntry = join(fixture.temporaryDirectory, "slow exit compiler.mjs");
  await writeFile(compilerEntry, `import { writeFileSync } from 'node:fs';\nprocess.on('SIGTERM', () => setTimeout(() => { writeFileSync(${JSON.stringify(closedMarker)}, 'closed'); process.exit(0); }, 100));\nconsole.log('compiler-ready:' + process.pid);\nsetInterval(() => {}, 1000);\n`);
  const adapter = new DiminaCompilerAdapter({ nodeExecutable: process.execPath, compilerEntry });
  const controller = new AbortController();
  const compilerReady = createDeferred<number>();
  let compilerOutput = "";
  const pendingCompilation = adapter.compile({
    sourceDirectory: fixture.projectDirectory, outputDirectory: fixture.dataDirectory, signal: controller.signal,
    onLog: (message) => {
      compilerOutput += message;
      const readyMatch = /compiler-ready:(\d+)\r?\n/.exec(compilerOutput);
      if (readyMatch) compilerReady.resolve(Number(readyMatch[1]));
    },
  });
  const rejectedCompilation = assert.rejects(pendingCompilation, { name: "AbortError" });
  const compilerProcessId = await compilerReady.promise;
  controller.abort();
  await rejectedCompilation;
  assert.throws(() => process.kill(compilerProcessId, 0), { code: "ESRCH" }, "Cancellation must not settle while the compiler process is still alive.");
  // Windows terminates the process without running its POSIX-style SIGTERM handler.
  if (process.platform !== "win32") assert.equal(await readFile(closedMarker, "utf8"), "closed");
});
