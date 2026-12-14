import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, type BuildEvent, type CompilerAdapter } from "@dimina-studio/contracts";
import {
  toolBuildStartedSchema, toolServiceMessageSchema, toolServiceRequestSchema, toolWorkspaceSchema,
  type ToolServiceCommand, type ToolServiceMessage,
} from "@dimina-studio/contracts/tool-service";
import { ToolService } from "../apps/tool-service/src/service.js";
import { ToolServiceClient } from "../apps/vscode-extension/src/tool-service-client.js";

const templateDirectory = fileURLToPath(new URL("../templates/miniprogram/base/", import.meta.url));

function createDeferred<Value>() {
  let resolveValue: (value: Value) => void = () => { throw new Error("Deferred promise has not been initialized."); };
  const promise = new Promise<Value>((resolvePromise) => { resolveValue = resolvePromise; });
  return { promise, resolve: resolveValue };
}

function withTimeout<Value>(promise: Promise<Value>, description: string, timeoutMs = 3_000): Promise<Value> {
  return new Promise((resolveValue, rejectValue) => {
    const timer = setTimeout(() => rejectValue(new Error(`Timed out waiting for ${description}.`)), timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolveValue(value); },
      (error: unknown) => { clearTimeout(timer); rejectValue(error); },
    );
  });
}

async function waitForValue<Value>(readValue: () => Value | undefined, description: string): Promise<Value> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const value = readValue();
    if (value !== undefined) return value;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function removeTestDirectory(directoryPath: string): Promise<void> {
  const pathStatus = await lstat(directoryPath);
  if (!pathStatus.isSymbolicLink()) {
    await chmod(directoryPath, pathStatus.isDirectory() ? 0o700 : 0o600);
    if (pathStatus.isDirectory()) {
      for (const entryName of await readdir(directoryPath)) await removeTestDirectory(join(directoryPath, entryName));
    }
  }
  await rm(directoryPath, { recursive: true, force: true });
}

async function prepareServiceFixture(testContext: TestContext, adapter: CompilerAdapter) {
  const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-tool-service-"));
  const dataDirectory = join(temporaryDirectory, "build data");
  const events: BuildEvent[] = [];
  const service = new ToolService({ adapter, dataDirectory, templateDirectory, onBuildEvent: (event) => events.push(event) });
  testContext.after(async () => {
    try { await withTimeout(service.dispose(), "tool service disposal", 5_000); }
    finally { await removeTestDirectory(temporaryDirectory); }
  });
  return { temporaryDirectory, dataDirectory, events, service };
}

async function requestService(service: ToolService, command: ToolServiceCommand) {
  const requestId = randomUUID();
  const response = await withTimeout(service.handleRequest({ ...command, protocolVersion: PROTOCOL_VERSION, requestId }), command.operation);
  assert.ok(response.kind === "response");
  assert.equal(response.requestId, requestId);
  assert.equal(response.protocolVersion, PROTOCOL_VERSION);
  return response;
}

function requireServiceValue(response: Extract<ToolServiceMessage, { kind: "response" }>): unknown {
  assert.ok(response.success, JSON.stringify(response));
  return response.value;
}

// These children exercise IPC transport only; tool-service-smoke.mjs runs the official compiler.
function createFakeServiceSource(requestHandler: string): string {
  return `
const pendingRequests = [];
function respond(request, value) {
  process.send({ protocolVersion: 1, kind: "response", requestId: request.requestId, success: true, value });
}
process.stdout.write(JSON.stringify({ environment: process.env, execArgv: process.execArgv, executable: process.execPath }) + "\\n");
process.on("message", (request) => {
  if (request.operation === "service.shutdown") {
    process.stdout.write("shutdown\\n");
    process.send({ protocolVersion: 1, kind: "response", requestId: request.requestId, success: true, value: null }, () => process.disconnect());
    return;
  }
  ${requestHandler}
});
`;
}

async function prepareClientFixture(testContext: TestContext, sourceCode: string, requestTimeoutMs = 2_000) {
  const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-ipc-client-"));
  const serviceEntry = join(temporaryDirectory, "fake service.cjs");
  await writeFile(serviceEntry, sourceCode);
  const observations = { output: "", events: [] as BuildEvent[], failures: [] as string[] };
  const options = {
    serviceEntry, nodeExecutable: process.execPath,
    compilerEntry: join(temporaryDirectory, "unused compiler.cjs"),
    templateDirectory, dataDirectory: join(temporaryDirectory, "build data"), requestTimeoutMs,
    onBuildEvent: (event: BuildEvent) => { observations.events.push(event); },
    onOutput: (message: string) => { observations.output += message; },
    onFailure: (message: string) => { observations.failures.push(message); },
  };
  const client = new ToolServiceClient(options);
  testContext.after(async () => {
    try { await withTimeout(client.dispose(), "IPC client disposal", 8_000); }
    finally { await removeTestDirectory(temporaryDirectory); }
  });
  return { temporaryDirectory, options, observations, client };
}

test("tool IPC rejects incompatible versions, unknown fields and operations", () => {
  const request = { protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), operation: "project.open", rootPath: "/project" };
  assert.equal(toolServiceRequestSchema.safeParse(request).success, true);
  for (const invalidRequest of [
    { ...request, protocolVersion: PROTOCOL_VERSION + 1 },
    { ...request, unexpected: true },
    { ...request, operation: "file.read" },
    { ...request, operation: "build.start" },
    { protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), operation: "build.cancel", workspaceId: "not-a-session" },
    { protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), operation: "project.create", destinationPath: "/project", templateDirectory: "/untrusted-template" },
  ]) assert.equal(toolServiceRequestSchema.safeParse(invalidRequest).success, false);

  const response = { protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), kind: "response", success: true, value: null };
  const event = {
    protocolVersion: PROTOCOL_VERSION, kind: "build.event",
    event: { protocolVersion: PROTOCOL_VERSION, buildId: randomUUID(), workspaceId: randomUUID(), status: "running", diagnostics: [] },
  };
  assert.equal(toolServiceMessageSchema.safeParse(response).success, true);
  assert.equal(toolServiceMessageSchema.safeParse(event).success, true);
  for (const invalidMessage of [
    { ...response, protocolVersion: PROTOCOL_VERSION + 1 },
    { ...response, unexpected: true },
    { ...event, event: { ...event.event, protocolVersion: PROTOCOL_VERSION + 1 } },
    { ...event, event: { ...event.event, unexpected: true } },
  ]) assert.equal(toolServiceMessageSchema.safeParse(invalidMessage).success, false);
});

test("tool service authorizes sessions, requires absolute roots and never overwrites its fixed template", { timeout: 15_000 }, async (testContext) => {
  const fixture = await prepareServiceFixture(testContext, { async compile() { throw new Error("No build is authorized in this test."); } });
  for (const operation of ["build.start", "build.cancel"] as const) {
    const response = await requestService(fixture.service, { operation, workspaceId: randomUUID() });
    assert.ok(!response.success);
    assert.equal(response.error.code, "UNAUTHORIZED_WORKSPACE");
  }
  for (const command of [
    { operation: "project.open", rootPath: "relative project" },
    { operation: "project.create", destinationPath: "relative project" },
  ] satisfies ToolServiceCommand[]) {
    const response = await requestService(fixture.service, command);
    assert.ok(!response.success);
    assert.equal(response.error.code, "INVALID_PATH");
  }

  const destinationPath = join(fixture.temporaryDirectory, "project with spaces");
  const createdWorkspace = toolWorkspaceSchema.parse(requireServiceValue(await requestService(fixture.service, { operation: "project.create", destinationPath })));
  assert.equal(createdWorkspace.rootPath, destinationPath);
  for (const templateFile of ["studio.project.json", "app.js"]) {
    assert.equal(await readFile(join(destinationPath, templateFile), "utf8"), await readFile(join(templateDirectory, templateFile), "utf8"));
  }
  for (const rootPath of [destinationPath, `${destinationPath}/.`]) {
    const reopenedWorkspace = toolWorkspaceSchema.parse(requireServiceValue(await requestService(fixture.service, { operation: "project.open", rootPath })));
    assert.equal(reopenedWorkspace.workspaceId, createdWorkspace.workspaceId);
  }

  await writeFile(join(destinationPath, "app.js"), "const retainedLocalEdit = true;\n");
  const duplicateCreation = await requestService(fixture.service, { operation: "project.create", destinationPath });
  assert.ok(!duplicateCreation.success);
  assert.equal(duplicateCreation.error.code, "DESTINATION_EXISTS");
  assert.equal(await readFile(join(destinationPath, "app.js"), "utf8"), "const retainedLocalEdit = true;\n");
});

test("service cancellation reaches the waiting adapter and disposal settles active builds", { timeout: 15_000 }, async (testContext) => {
  const compilerStarts = [createDeferred<AbortSignal>(), createDeferred<AbortSignal>()];
  const compilerAborts = [createDeferred<void>(), createDeferred<void>()];
  let compilationCount = 0;
  const fixture = await prepareServiceFixture(testContext, {
    async compile(input) {
      const compilationIndex = compilationCount++;
      input.signal.throwIfAborted();
      return new Promise<never>((_resolveCompilation, rejectCompilation) => {
        input.signal.addEventListener("abort", () => {
          compilerAborts[compilationIndex].resolve();
          rejectCompilation(input.signal.reason);
        }, { once: true });
        compilerStarts[compilationIndex].resolve(input.signal);
      });
    },
  });
  const workspace = toolWorkspaceSchema.parse(requireServiceValue(await requestService(fixture.service, {
    operation: "project.create", destinationPath: join(fixture.temporaryDirectory, "cancel project"),
  })));
  const firstBuild = toolBuildStartedSchema.parse(requireServiceValue(await requestService(fixture.service, { operation: "build.start", workspaceId: workspace.workspaceId })));
  const firstSignal = await withTimeout(compilerStarts[0].promise, "first adapter invocation");
  requireServiceValue(await requestService(fixture.service, { operation: "build.cancel", workspaceId: workspace.workspaceId }));
  await withTimeout(compilerAborts[0].promise, "explicit cancellation reaching the adapter");
  assert.equal(firstSignal.aborted, true);
  const cancelledEvent = await waitForValue(() => fixture.events.find((event) => event.buildId === firstBuild.buildId && event.status === "cancelled"), "cancelled build event");
  assert.equal(cancelledEvent.workspaceId, workspace.workspaceId);
  assert.equal(cancelledEvent.artifact, undefined);

  const secondBuild = toolBuildStartedSchema.parse(requireServiceValue(await requestService(fixture.service, { operation: "build.start", workspaceId: workspace.workspaceId })));
  const secondSignal = await withTimeout(compilerStarts[1].promise, "second adapter invocation");
  const disposal = fixture.service.dispose();
  assert.equal(fixture.service.dispose(), disposal);
  await withTimeout(disposal, "service disposal with an active adapter");
  await withTimeout(compilerAborts[1].promise, "disposal cancellation reaching the adapter");
  assert.equal(secondSignal.aborted, true);
  assert.ok(fixture.events.some((event) => event.buildId === secondBuild.buildId && event.status === "cancelled"));
  assert.deepEqual(await readdir(join(fixture.dataDirectory, "staging")), []);
  const afterDisposal = await requestService(fixture.service, { operation: "project.open", rootPath: workspace.rootPath });
  assert.ok(!afterDisposal.success);
  assert.equal(afterDisposal.error.code, "TOOL_SERVICE_ERROR");
});

test("fake IPC routes out-of-order responses and events without inheriting the editor environment", { timeout: 15_000 }, async (testContext) => {
  const firstWorkspaceId = randomUUID();
  const secondWorkspaceId = randomUUID();
  const buildEvent: BuildEvent = {
    protocolVersion: PROTOCOL_VERSION, buildId: randomUUID(), workspaceId: firstWorkspaceId,
    status: "running", diagnostics: [], message: "IPC transport fixture only",
  };
  const fixture = await prepareClientFixture(testContext, createFakeServiceSource(`
    pendingRequests.push(request);
    if (pendingRequests.length < 2) return;
    process.send(${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, kind: "build.event", event: buildEvent })});
    for (const pendingRequest of pendingRequests.reverse()) {
      respond(pendingRequest, {
        workspaceId: pendingRequest.rootPath.endsWith("first-root") ? ${JSON.stringify(firstWorkspaceId)} : ${JSON.stringify(secondWorkspaceId)},
        rootPath: pendingRequest.rootPath,
        project: { schemaVersion: 1, name: "Transport fixture", miniAppId: "transport-fixture", sourceRoot: "." },
      });
    }
  `));
  const expectedEnvironment: NodeJS.ProcessEnv = {
    DIMINA_COMPILER_ENTRY: fixture.options.compilerEntry,
    DIMINA_DATA_DIRECTORY: fixture.options.dataDirectory,
    DIMINA_TEMPLATE_DIRECTORY: fixture.options.templateDirectory,
    NO_COLOR: "1",
  };
  for (const variableName of ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TMP", "TEMP", "SYSTEMROOT", "SystemRoot", "WINDIR"]) {
    if (process.env[variableName] !== undefined) expectedEnvironment[variableName] = process.env[variableName];
  }
  // Capture OS startup additions without inheriting the rest of the parent environment.
  const expectedChildEnvironment = JSON.parse(execFileSync(fixture.options.nodeExecutable, ["-e", "process.stdout.write(JSON.stringify(process.env))"], {
    cwd: dirname(fixture.options.serviceEntry),
    env: expectedEnvironment,
    encoding: "utf8",
    timeout: 8_000,
    windowsHide: true,
  })) as NodeJS.ProcessEnv;
  const environmentOverrides = {
    NODE_OPTIONS: "--require=/must-not-run-dimina-ipc-test.cjs",
    DIMINA_IPC_TEST_CREDENTIAL: "fake-credential-must-not-reach-child",
    HTTPS_PROXY: "http://fake-user:fake-password@invalid.example:3128",
    DIMINA_COMPILER_ENTRY: "/must-not-inherit-parent-compiler.cjs",
  };
  const firstRoot = join(fixture.temporaryDirectory, "first-root");
  const secondRoot = join(fixture.temporaryDirectory, "second-root");
  const pendingRequests = (() => {
    const previousEnvironment = Object.fromEntries(Object.keys(environmentOverrides).map((variableName) => [variableName, process.env[variableName]]));
    try {
      // Fork is synchronous here; restore globals before yielding to any sibling async test.
      Object.assign(process.env, environmentOverrides);
      return [fixture.client.openProject(firstRoot), fixture.client.openProject(secondRoot)];
    } finally {
      for (const [variableName, previousValue] of Object.entries(previousEnvironment)) {
        if (previousValue === undefined) delete process.env[variableName];
        else process.env[variableName] = previousValue;
      }
    }
  })();
  const [firstWorkspace, secondWorkspace] = await withTimeout(Promise.all(pendingRequests), "reversed IPC responses", 5_000);
  assert.equal(firstWorkspace.workspaceId, firstWorkspaceId);
  assert.equal(firstWorkspace.rootPath, firstRoot);
  assert.equal(secondWorkspace.workspaceId, secondWorkspaceId);
  assert.equal(secondWorkspace.rootPath, secondRoot);
  await waitForValue(() => fixture.observations.events.length ? fixture.observations.events : undefined, "routed build event");
  assert.deepEqual(fixture.observations.events, [buildEvent]);

  const reportLine = await waitForValue(() => fixture.observations.output.includes("\n") ? fixture.observations.output.split("\n")[0] : undefined, "child environment report");
  const childReport = JSON.parse(reportLine) as { environment: NodeJS.ProcessEnv; execArgv: string[]; executable: string };
  // CoreFoundation can add this key after exec even when the supplied environment omits it.
  const runtimeEnvironmentNames = process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : [];
  const normalizeEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(
    Object.entries(environment)
      .filter(([variableName]) => !runtimeEnvironmentNames.includes(variableName))
      .map(([variableName, variableValue]) => [process.platform === "win32" ? variableName.toUpperCase() : variableName, variableValue]),
  );
  const childEnvironment = normalizeEnvironment(childReport.environment);
  const normalizedExpectedChildEnvironment = normalizeEnvironment(expectedChildEnvironment);
  // Compare keys first so a regression never prints inherited credential values in an assertion diff.
  assert.deepEqual(Object.keys(childEnvironment).sort(), Object.keys(normalizedExpectedChildEnvironment).sort());
  for (const [variableName, expectedValue] of Object.entries(normalizedExpectedChildEnvironment)) assert.equal(childEnvironment[variableName], expectedValue, variableName);
  assert.equal(childEnvironment.NODE_OPTIONS, undefined);
  assert.equal(childEnvironment.DIMINA_IPC_TEST_CREDENTIAL, undefined);
  assert.equal(childEnvironment.HTTPS_PROXY, undefined);
  assert.deepEqual(childReport.execArgv, []);
  assert.equal(childReport.executable, process.execPath);
  await withTimeout(fixture.client.dispose(), "graceful IPC shutdown", 8_000);
  assert.ok(fixture.observations.output.includes("shutdown\n"));
  assert.deepEqual(fixture.observations.failures, []);
  await assert.rejects(withTimeout(fixture.client.openProject(firstRoot), "request after disposal"), /disposed/);
});

test("fake IPC protocol errors, exits and timeouts reject every pending request and allow disposal", { timeout: 20_000 }, async (testContext) => {
  for (const scenario of [
    {
      name: "invalid protocol", expectedError: /invalid or incompatible IPC message/, requestTimeoutMs: 2_000,
      handler: 'pendingRequests.push(request); if (pendingRequests.length === 2) process.send({ protocolVersion: 2, kind: "response", requestId: request.requestId, success: true, value: null });',
    },
    {
      name: "process exit", expectedError: /Tool service exited \(23\)/, requestTimeoutMs: 2_000,
      handler: "pendingRequests.push(request); if (pendingRequests.length === 2) process.exit(23);",
    },
    {
      name: "request timeout", expectedError: /request timed out: project.open/, requestTimeoutMs: 1_000,
      handler: 'process.stdout.write("received request\\n");',
    },
  ]) {
    const fixture = await prepareClientFixture(testContext, createFakeServiceSource(scenario.handler), scenario.requestTimeoutMs);
    const pendingRequests = [
      fixture.client.openProject(join(fixture.temporaryDirectory, "first-root")),
      fixture.client.openProject(join(fixture.temporaryDirectory, "second-root")),
    ];
    const results = await withTimeout(Promise.allSettled(pendingRequests), scenario.name, 5_000);
    for (const result of results) {
      assert.ok(result.status === "rejected", scenario.name);
      assert.ok(result.reason instanceof Error);
      assert.match(result.reason.message, scenario.expectedError);
    }
    assert.equal(fixture.observations.failures.length, 1, scenario.name);
    assert.match(fixture.observations.failures[0], scenario.expectedError);
    if (scenario.name === "request timeout") assert.ok(fixture.observations.output.includes("received request\n"));
    await withTimeout(fixture.client.dispose(), `${scenario.name} disposal`, 8_000);
    await assert.rejects(withTimeout(fixture.client.openProject(join(fixture.temporaryDirectory, "after-disposal")), "request after failed client disposal"), /disposed/);
  }
});
