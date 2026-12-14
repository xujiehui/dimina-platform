import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { request as requestHttp } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, TOOLCHAIN_ID, type Artifact, type BuildEvent, type CompilerAdapter, type Workspace } from "@dimina-studio/contracts";
import {
  toolBuildStartedSchema, toolPreviewSessionSchema, toolServiceRequestSchema, toolWorkspaceSchema,
  type ToolPreviewSession, type ToolServiceCommand,
} from "@dimina-studio/contracts/tool-service";
import { PreviewServer } from "../apps/tool-service/src/preview-server.js";
import { ToolService } from "../apps/tool-service/src/service.js";
import { ToolServiceClient } from "../apps/vscode-extension/src/tool-service-client.js";
import { removeOwnedDirectory } from "../packages/tool-core/src/filesystem.js";

const templateDirectory = fileURLToPath(new URL("../templates/miniprogram/base/", import.meta.url));
const templateAppId: string = JSON.parse(await readFile(join(templateDirectory, "project.config.json"), "utf8")).appid;

async function writeArtifact(outputDirectory: string, appId: string, logic = "globalThis.fixtureValue = 1;"): Promise<void> {
  await mkdir(join(outputDirectory, "main"), { recursive: true });
  await writeFile(join(outputDirectory, "main/app-config.json"), JSON.stringify({ appId, app: { entryPagePath: "pages/index/index", pages: ["pages/index/index"] } }));
  await writeFile(join(outputDirectory, "main/logic.js"), logic);
}

async function prepareFixture(testContext: TestContext) {
  const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-preview-"));
  const previewDirectory = join(temporaryDirectory, "preview assets");
  const artifactDirectory = join(temporaryDirectory, "artifact");
  const cleanupTasks: (() => Promise<void>)[] = [];
  testContext.after(async () => {
    try { await Promise.all(cleanupTasks.map((cleanup) => cleanup())); }
    finally { await removeOwnedDirectory(temporaryDirectory); }
  });
  await mkdir(join(previewDirectory, "runtime/assets"), { recursive: true });
  await writeFile(join(previewDirectory, "index.html"), '<!doctype html><link rel="stylesheet" href="./runtime/assets/index.css"><link rel="stylesheet" href="./host.css"><main id="miniapp"></main><script type="module" src="./host.js"></script>');
  await writeFile(join(previewDirectory, "host.js"), "export const fixtureHost = true;");
  await writeFile(join(previewDirectory, "host.css"), "#miniapp { position: absolute; inset: 0; }");
  await writeFile(join(previewDirectory, "runtime/assets/container.js"), 'export const workerUrl = "/assets/service.js";');
  await writeFile(join(previewDirectory, "runtime/assets/index.css"), "body { margin: 0; }");
  await writeFile(join(previewDirectory, "runtime/assets/service.js"), "self.fixtureWorker = true;");
  await writeFile(join(previewDirectory, "runtime/assets/pageFrame.js"), "globalThis.fixtureFrame = true;");
  await writeFile(join(previewDirectory, "runtime/assets/pageFrame.css"), "body { margin: 0; }");
  await writeFile(join(previewDirectory, "runtime/pageFrame.html"), '<!doctype html><script type="module" src="/assets/pageFrame.js"></script><link rel="stylesheet" href="/assets/pageFrame.css"><body></body>');
  const workspace: Workspace = { workspaceId: randomUUID(), rootPath: temporaryDirectory, project: { schemaVersion: 1, name: "Preview fixture", miniAppId: "fixture-platform", sourceRoot: "." } };
  const artifact: Artifact = { buildId: randomUUID(), artifactDigest: "a".repeat(64), sourceDigest: "b".repeat(64), toolchainId: TOOLCHAIN_ID, outputPath: artifactDirectory, appId: "fixture-runtime" };
  await writeArtifact(artifactDirectory, artifact.appId);
  async function startServer(previewArtifact = artifact): Promise<ToolPreviewSession> {
    const server = new PreviewServer({ previewDirectory, workspace, artifact: previewArtifact });
    cleanupTasks.push(() => server.close());
    return server.start();
  }
  return { temporaryDirectory, previewDirectory, artifactDirectory, workspace, artifact, cleanupTasks, startServer };
}

function fetchResource(session: ToolPreviewSession, resourcePath = "index.html", init: RequestInit = {}): Promise<Response> {
  return fetch(new URL(resourcePath, session.url), { ...init, redirect: "error", signal: AbortSignal.timeout(3_000) });
}

function requestRaw(session: ToolPreviewSession, path: string, headers: Record<string, string> = {}): Promise<number> {
  const sessionUrl = new URL(session.url);
  return new Promise((resolveResponse, rejectResponse) => {
    const request = requestHttp({ hostname: "127.0.0.1", port: sessionUrl.port, path, headers, agent: false }, (response) => {
      response.resume();
      response.once("end", () => resolveResponse(response.statusCode ?? 0));
    });
    request.once("error", rejectResponse);
    request.setTimeout(3_000, () => request.destroy(new Error("The raw preview request timed out.")));
    request.end();
  });
}

async function sendCommand(service: ToolService, command: ToolServiceCommand) {
  const response = await service.handleRequest({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), ...command });
  assert.ok(response.kind === "response");
  return response;
}

async function requireValue(service: ToolService, command: ToolServiceCommand): Promise<unknown> {
  const response = await sendCommand(service, command);
  assert.ok(response.success, JSON.stringify(response));
  return response.value;
}

async function waitForValue<Value>(readValue: () => Value | undefined): Promise<Value> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = readValue();
    if (value !== undefined) return value;
    await delay(10);
  }
  throw new Error("Timed out waiting for the preview fixture.");
}

test("preview IPC admits only strict identifiers and generated loopback session URLs", () => {
  const request = { protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), operation: "preview.open", workspaceId: randomUUID(), buildId: randomUUID() };
  assert.equal(toolServiceRequestSchema.safeParse(request).success, true);
  assert.equal(toolServiceRequestSchema.safeParse({ ...request, artifactPath: "/untrusted" }).success, false);
  assert.equal(toolServiceRequestSchema.safeParse({ ...request, url: "https://untrusted.example" }).success, false);
  assert.equal(toolServiceRequestSchema.safeParse({ ...request, protocolVersion: 2 }).success, false);
  assert.equal(toolServiceRequestSchema.safeParse({ ...request, buildId: "not-a-build" }).success, false);
  assert.equal(toolServiceRequestSchema.safeParse({ protocolVersion: 1, requestId: randomUUID(), operation: "preview.close", sessionId: randomUUID() }).success, true);
  const session = { sessionId: randomUUID(), workspaceId: request.workspaceId, buildId: request.buildId, artifactDigest: "a".repeat(64), url: `http://127.0.0.1:43210/${"b".repeat(64)}/index.html` };
  assert.equal(toolPreviewSessionSchema.safeParse(session).success, true);
  for (const url of [session.url.replace("127.0.0.1", "localhost"), session.url.replace("http:", "https:"), session.url.replace("127.0.0.1", "user:secret@127.0.0.1"), `${session.url}?secret=1`, `${session.url}#fragment`, "http://127.0.0.1:43210/index.html"]) {
    assert.equal(toolPreviewSessionSchema.safeParse({ ...session, url }).success, false);
  }
});

test("HTTP previews require their own ticket, exact Host, same Origin and GET", { timeout: 15_000 }, async (testContext) => {
  const fixture = await prepareFixture(testContext);
  const firstSession = await fixture.startServer();
  const secondSession = await fixture.startServer();
  const firstUrl = new URL(firstSession.url);
  const secondUrl = new URL(secondSession.url);
  const prefix = new URL(".", firstUrl).pathname;
  assert.notEqual(firstUrl.origin, secondUrl.origin);
  assert.notEqual(firstUrl.pathname, secondUrl.pathname);
  const indexResponse = await fetchResource(firstSession);
  assert.equal(indexResponse.status, 200);
  const indexSource = await indexResponse.text();
  assert.equal(indexSource, await readFile(join(fixture.previewDirectory, "index.html"), "utf8"));
  assert.match(indexSource, /src="\.\/host\.js"/);
  assert.match(indexSource, /href="\.\/runtime\/assets\/index\.css"/);
  assert.match(indexSource, /href="\.\/host\.css"/);
  const hostStyleResponse = await fetchResource(firstSession, "host.css");
  assert.equal(hostStyleResponse.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(await hostStyleResponse.text(), await readFile(join(fixture.previewDirectory, "host.css"), "utf8"));
  assert.equal(indexResponse.headers.get("access-control-allow-origin"), null);
  assert.equal(indexResponse.headers.get("set-cookie"), null);
  assert.equal(indexResponse.headers.get("referrer-policy"), "no-referrer");
  assert.equal(indexResponse.headers.get("x-content-type-options"), "nosniff");
  assert.match(indexResponse.headers.get("content-security-policy") ?? "", /connect-src 'self';/);
  assert.match(indexResponse.headers.get("content-security-policy") ?? "", /form-action 'none'/);
  assert.match(indexResponse.headers.get("permissions-policy") ?? "", /camera=\(\)/);
  const descriptor = await (await fetchResource(firstSession, "preview.json")).json();
  assert.deepEqual(descriptor, { appId: fixture.artifact.appId, name: fixture.workspace.project.name, buildId: firstSession.buildId, artifactDigest: firstSession.artifactDigest, entryPage: "pages/index/index", sessionId: firstSession.sessionId });
  assert.equal((await fetchResource(firstSession, `${fixture.artifact.appId}/main/logic.js`)).status, 200);
  assert.equal((await fetchResource(firstSession, "another-app/main/logic.js")).status, 404);
  assert.equal(await requestRaw(firstSession, firstUrl.pathname, { Host: `localhost:${firstUrl.port}` }), 403);
  assert.equal(await requestRaw(firstSession, firstUrl.pathname, { Host: `127.0.0.1:${Number(firstUrl.port) + 1}` }), 403);
  assert.equal((await fetchResource(firstSession, "index.html", { headers: { Origin: "https://untrusted.example" } })).status, 403);
  assert.equal((await fetchResource(firstSession, "index.html", { headers: { Origin: secondUrl.origin } })).status, 403);
  assert.equal((await fetchResource(firstSession, "index.html", { headers: { Origin: firstUrl.origin } })).status, 200);
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "HEAD"]) assert.equal((await fetchResource(firstSession, "index.html", { method })).status, 405);
  for (const path of [
    "/index.html", "/assets/service.js", "/preview.json", secondUrl.pathname,
    `${prefix}../host.js`, `${prefix}./host.js`, `${prefix}runtime/%2e%2e/host.js`, `${prefix}runtime%2fassets/container.js`,
    `${prefix}runtime/%252e%252e/host.js`, `${prefix}runtime\\assets/container.js`, `${prefix}runtime/%5cassets/container.js`,
    `${prefix}runtime/%00container.js`, `${prefix}runtime/%`, `${prefix}runtime//assets/container.js`,
    `http://127.0.0.1:${firstUrl.port}${firstUrl.pathname}`,
  ]) assert.equal(await requestRaw(firstSession, path), 404, "Unsafe or unticketed path must not be served");
  const pageFrame = await (await fetchResource(firstSession, "runtime/pageFrame.html")).text();
  assert.ok(pageFrame.includes(`src="${prefix}assets/pageFrame.js"`));
  assert.ok(pageFrame.includes(`href="${prefix}assets/pageFrame.css"`));
  const containerSource = await (await fetchResource(firstSession, "runtime/assets/container.js")).text();
  assert.ok(containerSource.includes(`"${prefix}assets/service.js"`));
  assert.equal((await fetchResource(firstSession, "assets/service.js")).status, 200);
  assert.equal((await fetchResource(firstSession, "assets/pageFrame.css")).status, 200);
});

test("HTTP resource reads reject symlinks, directories, unlisted extensions and files larger than 32 MiB", { timeout: 15_000 }, async (testContext) => {
  const fixture = await prepareFixture(testContext);
  const session = await fixture.startServer();
  const outsideDirectory = join(fixture.temporaryDirectory, "outside");
  await mkdir(outsideDirectory);
  await writeFile(join(outsideDirectory, "secret.js"), "must not be served");
  await symlink(join(outsideDirectory, "secret.js"), join(fixture.previewDirectory, "runtime/assets/linked.js"));
  await symlink(outsideDirectory, join(fixture.previewDirectory, "runtime/assets/linked-directory"));
  await symlink(join(outsideDirectory, "secret.js"), join(fixture.artifactDirectory, "main/linked.js"));
  await writeFile(join(fixture.previewDirectory, "runtime/assets/private.txt"), "must not be served");
  const oversizedFile = await open(join(fixture.previewDirectory, "runtime/assets/oversized.js"), "w");
  try { await oversizedFile.truncate(32 * 1024 * 1024 + 1); }
  finally { await oversizedFile.close(); }
  for (const resourcePath of ["runtime/assets/linked.js", "runtime/assets/linked-directory/secret.js", `${fixture.artifact.appId}/main/linked.js`, "runtime/assets/private.txt", "runtime/assets/oversized.js", "runtime/assets", "runtime/absent.js"]) {
    const response = await fetchResource(session, resourcePath);
    assert.equal(response.status, 404, resourcePath);
    assert.equal(await response.text(), "Resource not authorized or not found");
  }
});

test("service previews authorize latest successful builds, retain last-good on failure or cancellation and close every listener", { timeout: 25_000 }, async (testContext) => {
  const fixture = await prepareFixture(testContext);
  const events: BuildEvent[] = [];
  let compileMode: "succeed" | "fail" | "wait" | "superseded" = "succeed";
  let compilationCount = 0;
  let waitingSignal: AbortSignal | undefined;
  let releaseSupersededCompilation: (() => void) | undefined;
  fixture.cleanupTasks.push(async () => releaseSupersededCompilation?.());
  const adapter: CompilerAdapter = {
    async compile(input) {
      const currentCompilation = ++compilationCount;
      if (compileMode === "fail") return [{ severity: "error", source: "dmcc", message: "Expected fixture compilation failure" }];
      if (compileMode === "wait") {
        input.signal.throwIfAborted();
        return new Promise<never>((_resolveCompilation, rejectCompilation) => {
          input.signal.addEventListener("abort", () => rejectCompilation(input.signal.reason), { once: true });
          waitingSignal = input.signal;
        });
      }
      if (compileMode === "superseded") {
        // Model a compiler that finishes after cancellation; its stale output must never become previewable.
        await new Promise<void>((resolveCompilation) => { releaseSupersededCompilation = resolveCompilation; });
      }
      await writeArtifact(input.outputDirectory, templateAppId, `globalThis.fixtureValue = ${currentCompilation};`);
      return [];
    },
  };
  const service = new ToolService({ adapter, dataDirectory: join(fixture.temporaryDirectory, "build data"), templateDirectory, previewDirectory: fixture.previewDirectory, onBuildEvent: (event) => events.push(event) });
  fixture.cleanupTasks.push(() => service.dispose());
  const workspace = toolWorkspaceSchema.parse(await requireValue(service, { operation: "project.create", destinationPath: join(fixture.temporaryDirectory, "project") }));
  async function startBuild(status: "succeeded" | "failed" | "cancelled") {
    const started = toolBuildStartedSchema.parse(await requireValue(service, { operation: "build.start", workspaceId: workspace.workspaceId }));
    return { started, terminal: () => waitForValue(() => events.find((event) => event.buildId === started.buildId && event.status === status)) };
  }
  const unauthorized = await sendCommand(service, { operation: "preview.open", workspaceId: randomUUID(), buildId: randomUUID() });
  assert.ok(!unauthorized.success);
  assert.equal(unauthorized.error.code, "UNAUTHORIZED_WORKSPACE");
  assert.equal((await sendCommand(service, { operation: "preview.open", workspaceId: workspace.workspaceId, buildId: randomUUID() })).success, false);
  const firstBuild = await startBuild("succeeded");
  await firstBuild.terminal();
  const firstSession = toolPreviewSessionSchema.parse(await requireValue(service, { operation: "preview.open", workspaceId: workspace.workspaceId, buildId: firstBuild.started.buildId }));
  const oldLogic = await (await fetchResource(firstSession, `${templateAppId}/main/logic.js`)).text();
  compileMode = "fail";
  const failedBuild = await startBuild("failed");
  await failedBuild.terminal();
  assert.equal((await sendCommand(service, { operation: "preview.open", workspaceId: workspace.workspaceId, buildId: failedBuild.started.buildId })).success, false);
  const retainedSession = toolPreviewSessionSchema.parse(await requireValue(service, { operation: "preview.open", workspaceId: workspace.workspaceId, buildId: firstBuild.started.buildId }));
  assert.equal((await sendCommand(service, { operation: "preview.open", workspaceId: workspace.workspaceId, buildId: firstBuild.started.buildId })).success, false);
  await requireValue(service, { operation: "preview.close", sessionId: retainedSession.sessionId });
  await requireValue(service, { operation: "preview.close", sessionId: retainedSession.sessionId });
  await assert.rejects(fetchResource(retainedSession));
  compileMode = "wait";
  const cancelledBuild = await startBuild("cancelled");
  await waitForValue(() => waitingSignal);
  await requireValue(service, { operation: "build.cancel", workspaceId: workspace.workspaceId });
  await cancelledBuild.terminal();
  const afterCancellation = toolPreviewSessionSchema.parse(await requireValue(service, { operation: "preview.open", workspaceId: workspace.workspaceId, buildId: firstBuild.started.buildId }));
  await requireValue(service, { operation: "preview.close", sessionId: afterCancellation.sessionId });
  compileMode = "superseded";
  const supersededBuild = await startBuild("cancelled");
  const finishSupersededCompilation = await waitForValue(() => releaseSupersededCompilation);
  compileMode = "succeed";
  const latestBuild = await startBuild("succeeded");
  await latestBuild.terminal();
  finishSupersededCompilation();
  await supersededBuild.terminal();
  assert.equal((await sendCommand(service, { operation: "preview.open", workspaceId: workspace.workspaceId, buildId: supersededBuild.started.buildId })).success, false);
  assert.equal((await sendCommand(service, { operation: "preview.open", workspaceId: workspace.workspaceId, buildId: firstBuild.started.buildId })).success, false);
  const latestSession = toolPreviewSessionSchema.parse(await requireValue(service, { operation: "preview.open", workspaceId: workspace.workspaceId, buildId: latestBuild.started.buildId }));
  assert.notEqual(latestSession.artifactDigest, firstSession.artifactDigest);
  assert.equal(await (await fetchResource(firstSession, `${templateAppId}/main/logic.js`)).text(), oldLogic);
  await requireValue(service, { operation: "preview.close", sessionId: randomUUID() });
  assert.equal((await fetchResource(firstSession)).status, 200);
  assert.equal((await fetchResource(latestSession)).status, 200);
  await requireValue(service, { operation: "preview.close", sessionId: firstSession.sessionId });
  await assert.rejects(fetchResource(firstSession));
  assert.equal((await fetchResource(latestSession)).status, 200);
  compileMode = "wait";
  waitingSignal = undefined;
  const disposalBuild = await startBuild("cancelled");
  const signalAtDisposal = await waitForValue(() => waitingSignal);
  await service.dispose();
  assert.equal(signalAtDisposal.aborted, true);
  await disposalBuild.terminal();
  await assert.rejects(fetchResource(latestSession));
  assert.equal((await sendCommand(service, { operation: "preview.open", workspaceId: workspace.workspaceId, buildId: latestBuild.started.buildId })).success, false);

  const unconfiguredService = new ToolService({ adapter, dataDirectory: join(fixture.temporaryDirectory, "unconfigured builds"), templateDirectory, onBuildEvent() {} });
  fixture.cleanupTasks.push(() => unconfiguredService.dispose());
  const unconfiguredWorkspace = toolWorkspaceSchema.parse(await requireValue(unconfiguredService, { operation: "project.open", rootPath: workspace.rootPath }));
  const unconfiguredResponse = await sendCommand(unconfiguredService, { operation: "preview.open", workspaceId: unconfiguredWorkspace.workspaceId, buildId: randomUUID() });
  assert.ok(!unconfiguredResponse.success);
  assert.match(unconfiguredResponse.error.message, /DIMINA_PREVIEW_DIRECTORY/);
});

test("preview client transports typed sessions and only explicitly configured preview assets enter the child environment", { timeout: 15_000 }, async (testContext) => {
  const fixture = await prepareFixture(testContext);
  const session: ToolPreviewSession = { sessionId: randomUUID(), workspaceId: randomUUID(), buildId: randomUUID(), artifactDigest: "a".repeat(64), url: `http://127.0.0.1:43210/${"b".repeat(64)}/index.html` };
  const serviceEntry = join(fixture.temporaryDirectory, "fake service.cjs");
  await writeFile(serviceEntry, `
process.stdout.write(JSON.stringify({ previewDirectory: process.env.DIMINA_PREVIEW_DIRECTORY ?? null, inheritedCredential: process.env.DIMINA_PREVIEW_TEST_SECRET !== undefined }) + "\\n");
process.on("message", (request) => {
  const response = { protocolVersion: 1, kind: "response", requestId: request.requestId, success: true, value: request.operation === "preview.open" ? ${JSON.stringify(session)} : null };
  process.send(response, () => { if (request.operation === "service.shutdown") process.disconnect(); });
});
`);
  for (const previewDirectory of [undefined, fixture.previewDirectory]) {
    let output = "";
    const failures: string[] = [];
    const options = { serviceEntry, nodeExecutable: process.execPath, compilerEntry: join(fixture.temporaryDirectory, "unused compiler.cjs"), templateDirectory, dataDirectory: join(fixture.temporaryDirectory, "build data"), previewDirectory, onBuildEvent() {}, onOutput: (message: string) => { output += message; }, onFailure: (message: string) => failures.push(message) };
    const client = new ToolServiceClient(options);
    fixture.cleanupTasks.push(() => client.dispose());
    const previousDirectory = process.env.DIMINA_PREVIEW_DIRECTORY;
    const previousSecret = process.env.DIMINA_PREVIEW_TEST_SECRET;
    let opening: Promise<ToolPreviewSession>;
    try {
      process.env.DIMINA_PREVIEW_DIRECTORY = "/must-not-inherit";
      process.env.DIMINA_PREVIEW_TEST_SECRET = "must-not-inherit";
      opening = client.openPreview(session.workspaceId, session.buildId);
    } finally {
      if (previousDirectory === undefined) delete process.env.DIMINA_PREVIEW_DIRECTORY;
      else process.env.DIMINA_PREVIEW_DIRECTORY = previousDirectory;
      if (previousSecret === undefined) delete process.env.DIMINA_PREVIEW_TEST_SECRET;
      else process.env.DIMINA_PREVIEW_TEST_SECRET = previousSecret;
    }
    assert.deepEqual(await opening, session);
    await client.closePreview(session.sessionId);
    const report = JSON.parse(await waitForValue(() => output.includes("\n") ? output.split("\n")[0] : undefined));
    assert.deepEqual(report, { previewDirectory: previewDirectory ?? null, inheritedCredential: false });
    await client.dispose();
    assert.deepEqual(failures, []);
  }
  assert.throws(() => new ToolServiceClient({ serviceEntry, nodeExecutable: process.execPath, compilerEntry: serviceEntry, templateDirectory, dataDirectory: fixture.temporaryDirectory, previewDirectory: "relative", onBuildEvent() {}, onOutput() {}, onFailure() {} }), /absolute/);
});
