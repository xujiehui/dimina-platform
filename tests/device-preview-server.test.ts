import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { request as requestHttp, ServerResponse, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { createConnection, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { PROTOCOL_VERSION, type BuildEvent, type CompilerAdapter } from "@dimina-studio/contracts";
import {
  DEVICE_PREVIEW_TTL_MS, MAX_DEVICE_PACKAGE_BYTES, encodeDevicePreviewTicket, getDevicePackageUrl,
  isPrivateLanAddress, parseDevicePreviewQr, validateDevicePreviewTicket, type DevicePreviewTicket,
} from "@dimina-studio/contracts/device-preview";
import {
  toolBuildStartedSchema, toolDevicePreviewAddressesSchema, toolDevicePreviewTicketSchema,
  toolServiceRequestSchema, toolWorkspaceSchema, type ToolServiceCommand,
} from "@dimina-studio/contracts/tool-service";
import {
  assertLocalDevicePreviewAddress, getDevicePackageRequestStatus, listDevicePreviewAddresses,
} from "../apps/tool-service/src/device-preview-server.js";
import { ToolService } from "../apps/tool-service/src/service.js";
import { hasFilesystemCode, removeOwnedDirectory } from "../packages/tool-core/src/filesystem.js";

const templateDirectory = fileURLToPath(new URL("../templates/miniprogram/base/", import.meta.url));

async function sendCommand(service: ToolService, command: ToolServiceCommand) {
  const response = await service.handleRequest({ protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), ...command });
  assert.equal(response.kind, "response");
  assert.ok(response.kind === "response");
  return response;
}

async function requireValue(service: ToolService, command: ToolServiceCommand): Promise<unknown> {
  const response = await sendCommand(service, command);
  assert.ok(response.success, response.success ? undefined : response.error.message);
  return response.value;
}

async function waitFor<Value>(readValue: () => Promise<Value | undefined> | Value | undefined): Promise<Value> {
  const deadline = Date.now() + 7_000;
  while (Date.now() < deadline) {
    const value = await readValue();
    if (value !== undefined) return value;
    await delay(2);
  }
  throw new Error("Timed out waiting for the local device preview fixture.");
}

async function prepareFixture(testContext: TestContext, payloadBytes = 0) {
  const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-device-preview-"));
  const dataDirectory = join(temporaryDirectory, "build data");
  const previewDirectory = join(dataDirectory, "device-previews");
  const events: BuildEvent[] = [];
  const compilation = { fail: false };
  const adapter: CompilerAdapter = {
    async compile(input) {
      if (compilation.fail) throw new Error("Fixture build intentionally failed.");
      await mkdir(join(input.outputDirectory, "main"));
      await writeFile(join(input.outputDirectory, "main/app-config.json"), JSON.stringify({ app: { pages: ["pages/index/index"] } }));
      await writeFile(join(input.outputDirectory, "main/logic.js"), "globalThis.devicePreviewFixture = true;");
      if (payloadBytes) await writeFile(join(input.outputDirectory, "main/payload.bin"), randomBytes(payloadBytes));
      return [];
    },
  };
  const service = new ToolService({ adapter, dataDirectory, templateDirectory, onBuildEvent: (event) => events.push(event) });
  testContext.after(async () => {
    try { await service.dispose(); }
    finally { await removeOwnedDirectory(temporaryDirectory); }
  });
  const workspace = toolWorkspaceSchema.parse(await requireValue(service, {
    operation: "project.create", destinationPath: join(temporaryDirectory, "fixture project"),
  }));
  async function build() {
    const { buildId } = toolBuildStartedSchema.parse(await requireValue(service, { operation: "build.start", workspaceId: workspace.workspaceId }));
    return waitFor(() => events.find((event) => event.buildId === buildId && ["succeeded", "failed", "cancelled"].includes(event.status)));
  }
  const result = await build();
  assert.equal(result.status, "succeeded");
  assert.ok(result.artifact);
  const startCommand = (address: string): Extract<ToolServiceCommand, { operation: "devicePreview.start" }> => ({
    operation: "devicePreview.start", workspaceId: workspace.workspaceId, buildId: result.buildId, address,
  });
  return { temporaryDirectory, dataDirectory, previewDirectory, service, workspace, result, compilation, build, startCommand };
}

function selectAddress(testContext: TestContext): string | undefined {
  const address = listDevicePreviewAddresses()[0]?.address;
  if (!address) testContext.skip("No local RFC1918 IPv4 interface; real LAN sessions are not replaced with loopback or mocks.");
  return address;
}

interface PackageResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

function requestPackage(
  ticket: DevicePreviewTicket,
  options: { path?: string; headers?: Record<string, string>; method?: string } = {},
): Promise<PackageResponse> {
  return new Promise((resolveResponse, rejectResponse) => {
    const request = requestHttp({
      hostname: ticket.host, localAddress: ticket.host, port: ticket.port, agent: false,
      path: options.path ?? `/v1/${ticket.ticket}/package.zip`, headers: options.headers, method: options.method ?? "GET",
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("error", rejectResponse);
      response.once("end", () => resolveResponse({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.once("error", rejectResponse);
    request.setTimeout(3_000, () => request.destroy(new Error("The device package request timed out.")));
    request.end();
  });
}

async function readSessionNames(previewDirectory: string): Promise<string[]> {
  try { return (await readdir(previewDirectory)).filter((entry) => entry.startsWith("session-")); }
  catch (error) { if (hasFilesystemCode(error, "ENOENT")) return []; throw error; }
}

async function waitForCompression(previewDirectory: string): Promise<void> {
  await waitFor(async () => {
    for (const sessionName of await readSessionNames(previewDirectory)) {
      try {
        if ((await readdir(join(previewDirectory, sessionName))).some((entry) => entry.startsWith(".dimina-zip-"))) return true;
      } catch (error) { if (!hasFilesystemCode(error, "ENOENT")) throw error; }
    }
    return undefined;
  });
}

test("device preview IPC is strict, private IPv4 only, and ticket metadata remains bound to the QR", () => {
  const request = {
    protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), operation: "devicePreview.start",
    workspaceId: randomUUID(), buildId: randomUUID(), address: "192.168.1.20",
  };
  assert.equal(toolServiceRequestSchema.safeParse(request).success, true);
  for (const address of ["0.0.0.0", "127.0.0.1", "localhost", "8.8.8.8", "172.15.1.2", "172.32.1.2", "169.254.1.2", "::1", "::ffff:192.168.1.20", "192.168.001.20"]) {
    assert.equal(toolServiceRequestSchema.safeParse({ ...request, address }).success, false);
  }
  for (const extra of [{ artifactPath: "/untrusted" }, { destinationPath: "/untrusted.zip" }, { options: { versionCode: 2 } }, { buildId: "not-a-uuid" }, { workspaceId: "not-a-uuid" }]) {
    assert.equal(toolServiceRequestSchema.safeParse({ ...request, ...extra }).success, false);
  }
  for (const operation of ["devicePreview.addresses", "devicePreview.stop"]) {
    const command = { protocolVersion: PROTOCOL_VERSION, requestId: randomUUID(), operation };
    assert.equal(toolServiceRequestSchema.safeParse(command).success, true);
    assert.equal(toolServiceRequestSchema.safeParse({ ...command, address: request.address }).success, false);
    assert.equal(toolServiceRequestSchema.safeParse({ ...command, sessionId: randomUUID() }).success, false);
  }
  const ticket: DevicePreviewTicket = {
    protocolVersion: 1, host: request.address, port: 43210, ticket: "a".repeat(64), appId: "runtime-app",
    buildId: request.buildId, versionCode: 1, sha256: "b".repeat(64), bytes: 1234, expiresAt: Date.now() + DEVICE_PREVIEW_TTL_MS,
  };
  assert.deepEqual(toolDevicePreviewTicketSchema.parse(ticket), ticket);
  assert.deepEqual(parseDevicePreviewQr(encodeDevicePreviewTicket(ticket)), ticket);
  assert.equal(getDevicePackageUrl(ticket), `http://${ticket.host}:${ticket.port}/v1/${ticket.ticket}/package.zip`);
  assert.equal(toolDevicePreviewTicketSchema.safeParse({ ...ticket, bytes: MAX_DEVICE_PACKAGE_BYTES + 1 }).success, false);
  assert.equal(toolDevicePreviewTicketSchema.safeParse({ ...ticket, expiresAt: Date.now() - 1 }).success, false);
  assert.equal(toolDevicePreviewTicketSchema.safeParse({ ...ticket, packagePath: "/never-in-a-QR.zip" }).success, false);
});

test("LAN address enumeration and startup authorization use the real local interfaces without loopback exceptions", () => {
  const addresses = toolDevicePreviewAddressesSchema.parse(listDevicePreviewAddresses());
  const actualPrivateAddresses = Object.values(networkInterfaces()).flatMap((interfaces) => interfaces ?? [])
    .filter((networkInterface) => networkInterface.family === "IPv4" && !networkInterface.internal && isPrivateLanAddress(networkInterface.address))
    .map((networkInterface) => networkInterface.address);
  assert.deepEqual(new Set(addresses.map((candidate) => candidate.address)), new Set(actualPrivateAddresses));
  for (const { address } of addresses) assert.doesNotThrow(() => assertLocalDevicePreviewAddress(address));
  const unassignedAddress = ["10.251.252.253", "172.30.254.253", "192.168.254.253"].find((address) => !actualPrivateAddresses.includes(address));
  assert.ok(unassignedAddress);
  for (const address of [unassignedAddress, "0.0.0.0", "127.0.0.1", "localhost", "8.8.8.8", "::1"]) {
    assert.throws(() => assertLocalDevicePreviewAddress(address), /private IPv4 address of this computer/);
  }
});

test("ZIP request policy requires an exact private peer, Host, ticketed GET and no browser/body/range headers", () => {
  const ticket = { host: "10.21.22.23", port: 43210, ticket: "a".repeat(64), expiresAt: Date.now() + DEVICE_PREVIEW_TTL_MS };
  const request = { method: "GET", url: `/v1/${ticket.ticket}/package.zip`, rawHeaders: ["Host", `${ticket.host}:${ticket.port}`], remoteAddress: "192.168.1.20" };
  assert.equal(getDevicePackageRequestStatus(request, ticket), 200);
  for (const remoteAddress of [undefined, "127.0.0.1", "0.0.0.0", "8.8.8.8", "169.254.1.2", "198.18.0.1", "::1", "::ffff:192.168.1.20"]) {
    assert.equal(getDevicePackageRequestStatus({ ...request, remoteAddress }, ticket), 403);
  }
  for (const rawHeaders of [[], ["Host", `localhost:${ticket.port}`], ["Host", `${ticket.host}:${ticket.port + 1}`], [...request.rawHeaders, ...request.rawHeaders]]) {
    assert.equal(getDevicePackageRequestStatus({ ...request, rawHeaders }, ticket), 403);
  }
  const excessiveHeaders = [...request.rawHeaders, ...Array.from({ length: 32 }, (_entry, index) => [`X-Padding-${index}`, "padding"]).flat(), "Origin", ""];
  assert.equal(getDevicePackageRequestStatus({ ...request, rawHeaders: excessiveHeaders }, ticket), 403);
  for (const header of ["Origin", "Referer", "Range", "Content-Length", "Transfer-Encoding", "Content-Encoding", "Expect", "Trailer", "Upgrade", "Sec-Fetch-Mode", "Sec-Fetch-Site"]) {
    assert.equal(getDevicePackageRequestStatus({ ...request, rawHeaders: [...request.rawHeaders, header, ""] }, ticket), 403);
  }
  for (const method of ["HEAD", "POST", "PUT", "DELETE", "OPTIONS"]) assert.equal(getDevicePackageRequestStatus({ ...request, method }, ticket), 405);
  for (const url of [
    "/", "/package.zip", "/preview.json", `/v1/${"b".repeat(64)}/package.zip`, `${request.url}?download=1`, `${request.url}#fragment`,
    request.url.replace("/package.zip", "/../package.zip"), request.url.replace("package.zip", "%70ackage.zip"),
    request.url.replace("/package.zip", "%2fpackage.zip"), `http://${ticket.host}:${ticket.port}${request.url}`,
  ]) assert.equal(getDevicePackageRequestStatus({ ...request, url }, ticket), 404);
  assert.equal(getDevicePackageRequestStatus(request, ticket, ticket.expiresAt), 410);
  assert.equal(getDevicePackageRequestStatus(request, ticket, ticket.expiresAt + 1), 410);
});

test("the service authorizes only its latest successful artifact and refuses an unassigned private address", { timeout: 15_000 }, async (testContext) => {
  const fixture = await prepareFixture(testContext);
  const addresses = toolDevicePreviewAddressesSchema.parse(await requireValue(fixture.service, { operation: "devicePreview.addresses" }));
  assert.deepEqual(addresses, listDevicePreviewAddresses());
  const unassignedAddress = ["10.251.252.253", "172.30.254.253", "192.168.254.253"].find((address) => !addresses.some((candidate) => candidate.address === address));
  assert.ok(unassignedAddress);
  const command = fixture.startCommand(unassignedAddress);
  const unauthorizedWorkspace = await sendCommand(fixture.service, { ...command, operation: "devicePreview.start", workspaceId: randomUUID() });
  assert.ok(!unauthorizedWorkspace.success);
  assert.equal(unauthorizedWorkspace.error.code, "UNAUTHORIZED_WORKSPACE");
  const unauthorizedBuild = await sendCommand(fixture.service, { ...command, operation: "devicePreview.start", workspaceId: fixture.workspace.workspaceId, buildId: randomUUID(), address: unassignedAddress });
  assert.ok(!unauthorizedBuild.success);
  assert.match(unauthorizedBuild.error.message, /latest successful build/);
  const unassigned = await sendCommand(fixture.service, command);
  assert.ok(!unassigned.success);
  assert.match(unassigned.error.message, /private IPv4 address of this computer/);
  assert.deepEqual(await readSessionNames(fixture.previewDirectory), []);
  assert.equal(await requireValue(fixture.service, { operation: "devicePreview.stop" }), null);
});

test("real LAN sessions serve a verified version-1 ZIP, deny other requests, bound retries and replace globally", { timeout: 20_000 }, async (testContext) => {
  const address = selectAddress(testContext);
  if (!address) return;
  const fixture = await prepareFixture(testContext);
  await mkdir(join(fixture.previewDirectory, "someone-elses-staging"), { recursive: true });
  const sentinelPath = join(fixture.previewDirectory, "someone-elses-staging/keep.txt");
  await writeFile(sentinelPath, "not owned by the LAN session");
  const ticket = validateDevicePreviewTicket(await requireValue(fixture.service, fixture.startCommand(address)));
  assert.equal(ticket.host, address);
  assert.equal(ticket.versionCode, 1);
  assert.equal(ticket.buildId, fixture.result.buildId);
  assert.equal(ticket.appId, fixture.result.artifact?.appId);
  assert.ok(ticket.expiresAt <= Date.now() + DEVICE_PREVIEW_TTL_MS && ticket.expiresAt > Date.now() + DEVICE_PREVIEW_TTL_MS - 5_000);
  const response = await requestPackage(ticket);
  assert.equal(response.status, 200);
  assert.equal(response.headers["content-type"], "application/zip");
  assert.equal(response.headers["content-length"], String(ticket.bytes));
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  for (const header of ["access-control-allow-origin", "location", "set-cookie"]) assert.equal(response.headers[header], undefined);
  assert.equal(response.body.length, ticket.bytes);
  assert.equal(createHash("sha256").update(response.body).digest("hex"), ticket.sha256);
  const packageFiles = unzipSync(response.body);
  assert.deepEqual(JSON.parse(Buffer.from(packageFiles["config.json"]).toString("utf8")), {
    appId: ticket.appId, name: fixture.workspace.project.name, path: "pages/index/index", versionCode: 1,
  });
  assert.equal(Buffer.from(packageFiles["main/logic.js"]).toString("utf8"), "globalThis.devicePreviewFixture = true;");
  const rejectedHeaders: Record<string, string>[] = [
    { Host: `localhost:${ticket.port}` }, { Host: `${address}:${ticket.port + 1}` },
    { Origin: `http://${address}:${ticket.port}` }, { Referer: `http://${address}:${ticket.port}/` },
    { Range: "bytes=0-9" }, { "Content-Length": "0" }, { "Sec-Fetch-Mode": "navigate" },
    { ...Object.fromEntries(Array.from({ length: 32 }, (_entry, index) => [`X-Padding-${index}`, "padding"])), Origin: "" },
  ];
  for (const headers of rejectedHeaders) assert.equal((await requestPackage(ticket, { headers })).status, 403);
  assert.equal((await requestPackage(ticket, { method: "HEAD" })).status, 405);
  for (const path of ["/package.zip", "/", `/v1/${"f".repeat(64)}/package.zip`, `/v1/${ticket.ticket}/package.zip?download=1`, `/v1/${ticket.ticket}/../package.zip`]) {
    assert.equal((await requestPackage(ticket, { path })).status, 404);
  }
  for (let attempt = 1; attempt < 8; attempt += 1) assert.equal((await requestPackage(ticket)).status, 200);
  assert.equal((await requestPackage(ticket)).status, 429);
  const oldSessionNames = await readSessionNames(fixture.previewDirectory);
  assert.equal(oldSessionNames.length, 1);
  const replacement = validateDevicePreviewTicket(await requireValue(fixture.service, fixture.startCommand(address)));
  assert.notEqual(replacement.ticket, ticket.ticket);
  assert.equal(replacement.sha256, ticket.sha256);
  await assert.rejects(requestPackage(ticket));
  assert.equal((await requestPackage(replacement)).status, 200);
  const newSessionNames = await readSessionNames(fixture.previewDirectory);
  assert.equal(newSessionNames.length, 1);
  assert.notDeepEqual(newSessionNames, oldSessionNames);
  assert.equal(await readFile(sentinelPath, "utf8"), "not owned by the LAN session");
  await requireValue(fixture.service, { operation: "devicePreview.stop" });
  await requireValue(fixture.service, { operation: "devicePreview.stop" });
  await assert.rejects(requestPackage(replacement));
  assert.deepEqual(await readSessionNames(fixture.previewDirectory), []);
  assert.equal(await readFile(sentinelPath, "utf8"), "not owned by the LAN session");
});

test("a failed newer build preserves explicit last-success preview and a successful build revokes older starts", { timeout: 20_000 }, async (testContext) => {
  const address = selectAddress(testContext);
  if (!address) return;
  const fixture = await prepareFixture(testContext);
  fixture.compilation.fail = true;
  const failed = await fixture.build();
  assert.equal(failed.status, "failed");
  const failedResponse = await sendCommand(fixture.service, {
    operation: "devicePreview.start", workspaceId: fixture.workspace.workspaceId, buildId: failed.buildId, address,
  });
  assert.ok(!failedResponse.success);
  const lastSuccess = validateDevicePreviewTicket(await requireValue(fixture.service, fixture.startCommand(address)));
  assert.equal((await requestPackage(lastSuccess)).status, 200);
  fixture.compilation.fail = false;
  const latest = await fixture.build();
  assert.equal(latest.status, "succeeded");
  const staleResponse = await sendCommand(fixture.service, fixture.startCommand(address));
  assert.ok(!staleResponse.success);
  // Failed authorization does not revoke an already-authorized live session.
  assert.equal((await requestPackage(lastSuccess)).status, 200);
  const latestTicket = validateDevicePreviewTicket(await requireValue(fixture.service, {
    operation: "devicePreview.start", workspaceId: fixture.workspace.workspaceId, buildId: latest.buildId, address,
  }));
  await assert.rejects(requestPackage(lastSuccess));
  assert.equal(latestTicket.buildId, latest.buildId);
  await fixture.service.dispose();
  await assert.rejects(requestPackage(latestTicket));
  assert.deepEqual(await readSessionNames(fixture.previewDirectory), []);
});

test("stop aborts an in-flight ZIP export and an overlapping replacement waits for owned cleanup", { timeout: 25_000 }, async (testContext) => {
  const address = selectAddress(testContext);
  if (!address) return;
  const fixture = await prepareFixture(testContext, 12 * 1024 * 1024);
  const pendingStart = sendCommand(fixture.service, fixture.startCommand(address));
  await waitForCompression(fixture.previewDirectory);
  const stopping = requireValue(fixture.service, { operation: "devicePreview.stop" });
  const replacementStart = requireValue(fixture.service, fixture.startCommand(address));
  await stopping;
  const cancelled = await pendingStart;
  assert.ok(!cancelled.success);
  const replacement = validateDevicePreviewTicket(await replacementStart);
  assert.equal((await requestPackage(replacement)).status, 200);
  assert.equal((await readSessionNames(fixture.previewDirectory)).length, 1);
  await requireValue(fixture.service, { operation: "devicePreview.stop" });
  assert.deepEqual(await readSessionNames(fixture.previewDirectory), []);
  const shutdownStart = sendCommand(fixture.service, fixture.startCommand(address));
  await waitForCompression(fixture.previewDirectory);
  await fixture.service.dispose();
  assert.ok(!(await shutdownStart).success);
  assert.deepEqual(await readSessionNames(fixture.previewDirectory), []);
});

test("real LAN downloads allow one active transfer and stop destroys active and idle sockets", { timeout: 25_000 }, async (testContext) => {
  const address = selectAddress(testContext);
  if (!address) return;
  const fixture = await prepareFixture(testContext);
  const ticket = validateDevicePreviewTicket(await requireValue(fixture.service, fixture.startCommand(address)));
  const packagePath = `/v1/${ticket.ticket}/package.zip`;
  const endResponse = ServerResponse.prototype.end;
  let activeResponse: ServerResponse | undefined;
  // Hold the real server response open instead of relying on platform-specific TCP buffer sizes.
  testContext.mock.method(ServerResponse.prototype, "end", function (this: ServerResponse, ...argumentsList: Parameters<ServerResponse["end"]>) {
    if (!activeResponse && this.req.url === packagePath && this.statusCode === 200) {
      activeResponse = this;
      this.flushHeaders();
      return this;
    }
    return Reflect.apply(endResponse, this, argumentsList) as ServerResponse;
  });
  const response = await new Promise<IncomingMessage>((resolveResponse, rejectResponse) => {
    const request = requestHttp({ hostname: ticket.host, localAddress: ticket.host, port: ticket.port, path: packagePath, agent: false }, (incomingResponse) => {
      incomingResponse.on("error", () => undefined);
      incomingResponse.pause();
      resolveResponse(incomingResponse);
    });
    request.once("error", rejectResponse);
    testContext.after(() => request.destroy());
    request.end();
  });
  assert.equal(response.statusCode, 200);
  assert.ok(activeResponse && !activeResponse.writableEnded);
  assert.equal((await requestPackage(ticket)).status, 429);
  const idleSocket = await new Promise<Socket>((resolveSocket, rejectSocket) => {
    const socket = createConnection({ host: ticket.host, localAddress: ticket.host, port: ticket.port });
    socket.once("connect", () => resolveSocket(socket));
    socket.once("error", rejectSocket);
    testContext.after(() => socket.destroy());
  });
  const idleClosed = new Promise<void>((resolveClosed) => idleSocket.once("close", () => resolveClosed()));
  await requireValue(fixture.service, { operation: "devicePreview.stop" });
  await idleClosed;
  assert.equal(activeResponse.destroyed, true);
  // Drain already-buffered client bytes to observe the server-side abort rather than fabricating a runtime mock.
  response.resume();
  await waitFor(() => response.destroyed ? true : undefined);
  assert.equal(response.complete, false);
  await assert.rejects(requestPackage(ticket));
  assert.deepEqual(await readSessionNames(fixture.previewDirectory), []);
});

test("cleanup does not follow a replaced staging directory into someone else's files", { timeout: 15_000 }, async (testContext) => {
  const address = selectAddress(testContext);
  if (!address) return;
  const fixture = await prepareFixture(testContext);
  const ticket = validateDevicePreviewTicket(await requireValue(fixture.service, fixture.startCommand(address)));
  const [sessionName] = await readSessionNames(fixture.previewDirectory);
  assert.ok(sessionName);
  const sessionPath = join(fixture.previewDirectory, sessionName);
  const movedSessionPath = join(fixture.previewDirectory, "moved-owned-session");
  const foreignDirectory = join(fixture.temporaryDirectory, "foreign files");
  await mkdir(foreignDirectory);
  await writeFile(join(foreignDirectory, "keep.txt"), "must survive session cleanup");
  await rename(sessionPath, movedSessionPath);
  await symlink(foreignDirectory, sessionPath, process.platform === "win32" ? "junction" : "dir");
  await requireValue(fixture.service, { operation: "devicePreview.stop" });
  await assert.rejects(requestPackage(ticket));
  assert.equal(await readFile(join(foreignDirectory, "keep.txt"), "utf8"), "must survive session cleanup");
  assert.equal((await readdir(movedSessionPath)).includes("package.zip"), true);
});
