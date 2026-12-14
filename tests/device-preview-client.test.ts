import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { transform } from "esbuild";
import * as contracts from "@dimina-studio/contracts";
import * as devicePreviewContract from "@dimina-studio/contracts/device-preview";
import * as toolServiceContract from "@dimina-studio/contracts/tool-service";
import type { ToolServiceClient } from "../apps/vscode-extension/src/tool-service-client.js";

const clientUrl = new URL("../apps/vscode-extension/src/tool-service-client.ts", import.meta.url);
const requireDependency = createRequire(clientUrl);
const { code: compiledClient } = await transform(await readFile(clientUrl, "utf8"), {
  loader: "ts", format: "cjs", target: "node22", sourcefile: fileURLToPath(clientUrl),
});

function createClientFixture(context: TestContext) {
  const requests: toolServiceContract.ToolServiceRequest[] = [];
  const timeouts: number[] = [];
  const failures: string[] = [];
  let responseValue: unknown = [];
  let forkCount = 0;
  let disconnected = false;
  class FakeChild extends EventEmitter {
    connected = true;
    readonly exitCode = null;
    readonly signalCode = null;
    send(request: toolServiceContract.ToolServiceRequest, callback: (error: Error | null) => void): void {
      requests.push(structuredClone(request));
      this.emit("message", {
        protocolVersion: 1, kind: "response", requestId: request.requestId, success: true,
        value: request.operation === "service.shutdown" ? null : responseValue,
      });
      callback(null);
      if (request.operation === "service.shutdown") {
        this.connected = false;
        disconnected = true;
        this.emit("close", 0, null);
      }
    }
    kill(): boolean { this.connected = false; disconnected = true; this.emit("close", 0, null); return true; }
  }
  const clientModule = { exports: {} as { ToolServiceClient: typeof ToolServiceClient } };
  runInNewContext(compiledClient, {
    module: clientModule, exports: clientModule.exports, process,
    setTimeout: (_callback: () => void, delay: number) => { timeouts.push(delay); return { unref: () => undefined }; },
    clearTimeout: () => undefined,
    require: (specifier: string) => specifier === "node:child_process" ? { fork: () => { forkCount += 1; return new FakeChild(); } }
      : specifier === "@dimina-studio/contracts" ? contracts
        : specifier === "@dimina-studio/contracts/tool-service" ? toolServiceContract
          : specifier === "@dimina-studio/contracts/device-preview" ? devicePreviewContract : requireDependency(specifier),
  }, { filename: fileURLToPath(clientUrl) });
  const client = new clientModule.exports.ToolServiceClient({
    serviceEntry: "/fixture/service.cjs", nodeExecutable: process.execPath,
    compilerEntry: "/fixture/compiler.cjs", templateDirectory: "/fixture/template", dataDirectory: "/fixture/data",
    onBuildEvent: () => undefined, onOutput: () => undefined, onFailure: (message) => { failures.push(message); },
  });
  context.after(() => client.dispose());
  return {
    client, requests, timeouts, failures,
    respondWith: (value: unknown) => { responseValue = value; },
    get forkCount() { return forkCount; },
    get disconnected() { return disconnected; },
  };
}

function createTicket(): devicePreviewContract.DevicePreviewTicket {
  return {
    protocolVersion: 1, host: "192.168.1.23", port: 43123, ticket: "a".repeat(64),
    appId: "device-preview-client", buildId: randomUUID(), versionCode: 1,
    sha256: "b".repeat(64), bytes: 2048, expiresAt: Date.now() + 300_000,
  };
}

test("device preview client uses exact IPC commands and reserves 120 seconds only for start", async (context) => {
  const fixture = createClientFixture(context);
  await fixture.client.stopDevicePreview();
  assert.equal(fixture.forkCount, 0, "Cleanup must not spawn a tool service.");
  const addresses = [{ address: "192.168.1.23", label: "en0 (Wi-Fi)" }];
  fixture.respondWith(addresses);
  assert.deepEqual(await fixture.client.listDevicePreviewAddresses(), addresses);
  assert.equal(fixture.timeouts.at(-1), 15_000);
  const ticket = createTicket();
  const workspaceId = randomUUID();
  fixture.respondWith(ticket);
  assert.deepEqual(await fixture.client.startDevicePreview(workspaceId, ticket.buildId, ticket.host), ticket);
  assert.equal(fixture.timeouts.at(-1), 120_000);
  fixture.respondWith(null);
  await fixture.client.stopDevicePreview();
  assert.equal(fixture.timeouts.at(-1), 15_000);
  assert.deepEqual(fixture.requests.map(({ requestId, protocolVersion, ...command }) => {
    assert.match(requestId, /^[a-f0-9-]{36}$/);
    assert.equal(protocolVersion, 1);
    return command;
  }), [
    { operation: "devicePreview.addresses" },
    { operation: "devicePreview.start", workspaceId, buildId: ticket.buildId, address: ticket.host },
    { operation: "devicePreview.stop" },
  ]);
  await fixture.client.dispose();
  await fixture.client.stopDevicePreview();
  assert.equal(fixture.forkCount, 1);
  assert.equal(fixture.disconnected, true);
});

test("device preview client rejects nonprivate interfaces, response extras and non-null stop replies", async (context) => {
  const fixture = createClientFixture(context);
  for (const response of [
    null, {}, [{ address: "127.0.0.1", label: "loopback" }], [{ address: "8.8.8.8", label: "public" }],
    [{ address: "fe80::1", label: "IPv6" }], [{ address: "192.168.1.23", label: "" }],
    [{ address: "192.168.1.23", label: "en0", unexpected: true }],
  ]) {
    fixture.respondWith(response);
    await assert.rejects(fixture.client.listDevicePreviewAddresses());
  }
  fixture.respondWith({ stopped: true });
  await assert.rejects(fixture.client.stopDevicePreview());
  assert.deepEqual(fixture.failures, [], "A bad operation value must not alter the existing IPC transport behavior.");
});

test("device preview client validates every ticket field and binds the ticket to the requested build and interface", async (context) => {
  const fixture = createClientFixture(context);
  const ticket = createTicket();
  const workspaceId = randomUUID();
  for (const response of [
    { ...ticket, extra: true }, { ...ticket, protocolVersion: 2 }, { ...ticket, ticket: "not-a-ticket" },
    { ...ticket, host: "127.0.0.1" }, { ...ticket, host: "192.168.1.24" }, { ...ticket, buildId: randomUUID() },
    { ...ticket, sha256: "wrong" }, { ...ticket, bytes: 0 }, { ...ticket, versionCode: -1 },
    { ...ticket, expiresAt: Date.now() - 1 }, { ...ticket, expiresAt: Date.now() + 600_000 },
  ]) {
    fixture.respondWith(response);
    await assert.rejects(fixture.client.startDevicePreview(workspaceId, ticket.buildId, ticket.host));
  }
  const requestCount = fixture.requests.length;
  await assert.rejects(fixture.client.startDevicePreview(workspaceId, ticket.buildId, "8.8.8.8"));
  await assert.rejects(fixture.client.startDevicePreview("invalid-workspace", ticket.buildId, ticket.host));
  assert.equal(fixture.requests.length, requestCount, "Invalid requests must fail before reaching the service.");
});
