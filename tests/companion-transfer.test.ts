import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  CompanionTransferError,
  getAbsoluteLocalFilePath,
  getCompanionErrorMessage,
  parseCompanionQr,
  transferAndLaunchPreview,
  type CompanionErrorCode,
  type CompanionTransferDependencies,
  type CompanionTransferProgress,
  type DevicePreviewTicket,
  type PackageRequestOptions,
  type PackageResponse,
  type PackageStreamReader,
} from "../apps/preview-companion/src/companion-transfer.js";

const packageBytes = new Uint8Array([80, 75, 3, 4, 10, 20, 30, 40, 50]);

function createFixture() {
  const clock = { now: Date.now() };
  const lifecycle = { foreground: true };
  const controller = new AbortController();
  const ticket: DevicePreviewTicket = {
    protocolVersion: 1,
    host: "192.168.12.8",
    port: 43127,
    ticket: "a".repeat(64),
    appId: "companion-test",
    buildId: "12345678-1234-1234-1234-123456789abc",
    versionCode: 7,
    sha256: createHash("sha256").update(packageBytes).digest("hex"),
    bytes: packageBytes.byteLength,
    expiresAt: clock.now + 300_000,
  };
  const calls = {
    fetches: [] as { url: string; options: PackageRequestOptions }[],
    writes: [] as Uint8Array[],
    initializations: [] as { debugMode: false }[],
    installations: [] as { appId: string; path: string }[],
    launches: [] as { appId: string; versionCode: number }[],
    nativeLoads: 0,
    temporaryFiles: 0,
    fileOpens: 0,
    fileCloses: 0,
    fileDeletions: 0,
    readerCancellations: 0,
    readerReleases: 0,
  };
  const chunks = [packageBytes.slice(0, 4), packageBytes.slice(4)];
  let chunkIndex = 0;
  let fileIsOpen = false;
  const reader: PackageStreamReader = {
    async read() {
      const value = chunks[chunkIndex++];
      return value ? { done: false, value } : { done: true };
    },
    async cancel() { calls.readerCancellations += 1; },
    releaseLock() { calls.readerReleases += 1; },
  };
  const headers = new Map<string, string>([
    ["content-type", "application/zip"],
    ["content-length", String(ticket.bytes)],
  ]);
  const response: PackageResponse = {
    status: 200, redirected: false, url: "",
    headers: { get: (name) => headers.get(name) ?? null },
    body: { getReader: () => reader },
  };
  const file = {
    uri: "file:///private/cache/companion%20test.zip",
    open() { calls.fileOpens += 1; fileIsOpen = true; },
    async writeBytes(bytes: Uint8Array) {
      assert.equal(fileIsOpen, true);
      calls.writes.push(bytes.slice());
    },
    close() {
      if (fileIsOpen) calls.fileCloses += 1;
      fileIsOpen = false;
    },
    delete() {
      assert.equal(fileIsOpen, false, "close the ZIP before deleting it");
      calls.fileDeletions += 1;
    },
  };
  const dimina = {
    async initialize(options: { debugMode: false }) { calls.initializations.push(options); },
    async installMiniProgram(appId: string, path: string): Promise<unknown> {
      assert.equal(fileIsOpen, false, "close the verified ZIP before SDK installation");
      assert.deepEqual(Buffer.concat(calls.writes), Buffer.from(packageBytes));
      calls.installations.push({ appId, path });
      return { appId: ticket.appId, versionCode: ticket.versionCode };
    },
    async openMiniProgram(options: { appId: string; versionCode: number }) {
      calls.launches.push(options);
      return true;
    },
  };
  const dependencies: CompanionTransferDependencies = {
    now: () => clock.now,
    isForeground: () => lifecycle.foreground,
    async fetch(url, options) {
      calls.fetches.push({ url, options });
      if (!response.url) response.url = url;
      return response;
    },
    createTemporaryZip() { calls.temporaryFiles += 1; return file; },
    createHasher() {
      const hasher = createHash("sha256");
      return {
        update(bytes) { hasher.update(bytes); },
        digestHex() { return hasher.digest("hex"); },
        destroy() { hasher.destroy(); },
      };
    },
    async loadDimina() { calls.nativeLoads += 1; return dimina; },
  };
  const run = (onProgress?: (progress: CompanionTransferProgress) => void) => (
    transferAndLaunchPreview(ticket, dependencies, { signal: controller.signal, onProgress })
  );
  return { clock, lifecycle, controller, ticket, calls, reader, headers, response, chunks, file, dimina, dependencies, run };
}

function hasCode(expected: CompanionErrorCode) {
  return (error: unknown) => error instanceof CompanionTransferError && error.code === expected;
}

function assertNoSdk(fixture: ReturnType<typeof createFixture>) {
  assert.equal(fixture.calls.nativeLoads, 0);
  assert.deepEqual(fixture.calls.initializations, []);
  assert.deepEqual(fixture.calls.installations, []);
  assert.deepEqual(fixture.calls.launches, []);
}

function assertTemporaryCleanup(fixture: ReturnType<typeof createFixture>) {
  assert.equal(fixture.calls.fileCloses, 1);
  assert.equal(fixture.calls.fileDeletions, 1);
  assert.ok(fixture.calls.readerCancellations >= 1);
  assert.equal(fixture.calls.readerReleases, 1);
}

test("streams verified chunks to an absolute local path and only reports native launch acceptance", async () => {
  const fixture = createFixture();
  fixture.headers.set("content-encoding", "identity");
  const progress: CompanionTransferProgress[] = [];
  assert.deepEqual(await fixture.run((value) => progress.push(value)), { status: "launch-accepted" });
  assert.equal(fixture.calls.writes.length, 2);
  assert.deepEqual(fixture.calls.initializations, [{ debugMode: false }]);
  assert.deepEqual(fixture.calls.installations, [{ appId: fixture.ticket.appId, path: "/private/cache/companion test.zip" }]);
  assert.deepEqual(fixture.calls.launches, [{ appId: fixture.ticket.appId, versionCode: fixture.ticket.versionCode }]);
  const request = fixture.calls.fetches[0];
  assert.equal(request.options.redirect, "error");
  assert.equal(request.options.credentials, "omit");
  assert.equal(request.options.headers["Accept-Encoding"], "identity");
  assert.equal(progress.find((value) => value.stage === "installing")?.cancellable, false);
  assertTemporaryCleanup(fixture);
});

test("an overlong body is stopped before writing the excess chunk or resolving any native module", async () => {
  const fixture = createFixture();
  fixture.chunks.push(new Uint8Array([99]));
  await assert.rejects(fixture.run(), hasCode("invalid-length"));
  assert.equal(fixture.calls.writes.reduce((total, bytes) => total + bytes.byteLength, 0), fixture.ticket.bytes);
  assertNoSdk(fixture);
  assertTemporaryCleanup(fixture);
});

test("truncated and same-length corrupted packages cannot reach initialization or install", async (context) => {
  for (const corruption of ["truncated", "hash-mismatch"] as const) {
    await context.test(corruption, async () => {
      const fixture = createFixture();
      if (corruption === "truncated") fixture.chunks.pop();
      else fixture.chunks[1][0] ^= 1;
      await assert.rejects(fixture.run(), hasCode(corruption === "truncated" ? "invalid-length" : "invalid-hash"));
      assertNoSdk(fixture);
      assertTemporaryCleanup(fixture);
    });
  }
});

test("redirects, alternate URLs, and unsafe response headers are rejected without creating a ZIP", async (context) => {
  const cases: { name: string; change(fixture: ReturnType<typeof createFixture>): void }[] = [
    { name: "redirect status", change: ({ response }) => { response.status = 302; } },
    { name: "redirected flag", change: ({ response }) => { response.redirected = true; } },
    { name: "different URL", change: ({ response }) => { response.url = "http://192.168.12.9/package.zip"; } },
    { name: "different MIME", change: ({ headers }) => { headers.set("content-type", "text/html"); } },
    { name: "missing length", change: ({ headers }) => { headers.delete("content-length"); } },
    { name: "wrong length", change: ({ headers }) => { headers.set("content-length", "10"); } },
    { name: "compressed body", change: ({ headers }) => { headers.set("content-encoding", "gzip"); } },
  ];
  for (const scenario of cases) {
    await context.test(scenario.name, async () => {
      const fixture = createFixture();
      scenario.change(fixture);
      await assert.rejects(fixture.run(), hasCode("invalid-response"));
      assert.equal(fixture.calls.temporaryFiles, 0);
      assert.equal(fixture.calls.readerReleases, 1);
      assert.ok(fixture.calls.readerCancellations >= 1);
      assertNoSdk(fixture);
    });
  }
});

test("expired, non-LAN, and oversize tickets do not send even a single request", async (context) => {
  for (const violation of ["expired", "non-LAN", "oversize"] as const) {
    await context.test(violation, async () => {
      const fixture = createFixture();
      if (violation === "expired") fixture.ticket.expiresAt = fixture.clock.now;
      if (violation === "non-LAN") fixture.ticket.host = "8.8.8.8";
      if (violation === "oversize") fixture.ticket.bytes = 144 * 1024 * 1024 + 1;
      await assert.rejects(fixture.run(), hasCode(violation === "expired" ? "expired" : "invalid-ticket"));
      assert.equal(fixture.calls.fetches.length, 0);
      assert.equal(fixture.calls.temporaryFiles, 0);
      assertNoSdk(fixture);
    });
  }
});

test("abort settles a pending stream read, cleans the partial ZIP, and never calls install", { timeout: 2_000 }, async () => {
  const fixture = createFixture();
  let settleRead: ((chunk: { done: boolean }) => void) | undefined;
  let notifyReading: (() => void) | undefined;
  const reading = new Promise<void>((resolve) => { notifyReading = resolve; });
  const originalRead = fixture.reader.read.bind(fixture.reader);
  const originalCancel = fixture.reader.cancel.bind(fixture.reader);
  let reads = 0;
  fixture.reader.read = async () => {
    if (reads++ === 0) return originalRead();
    return new Promise((resolve) => { settleRead = resolve; notifyReading?.(); });
  };
  fixture.reader.cancel = async () => { settleRead?.({ done: true }); await originalCancel(); };
  const rejected = assert.rejects(fixture.run(), hasCode("cancelled"));
  await reading;
  fixture.controller.abort();
  await rejected;
  assert.equal(fixture.calls.fetches[0].options.signal.aborted, true);
  assert.equal(fixture.calls.writes.length, 1);
  assertNoSdk(fixture);
  assertTemporaryCleanup(fixture);
});

test("backgrounding during streaming permanently cancels this attempt, even after foreground resumes", async () => {
  const fixture = createFixture();
  const originalWrite = fixture.file.writeBytes;
  fixture.file.writeBytes = async (bytes) => {
    await originalWrite(bytes);
    fixture.lifecycle.foreground = false;
    fixture.controller.abort();
    fixture.lifecycle.foreground = true;
  };
  await assert.rejects(fixture.run(), hasCode("background"));
  assertNoSdk(fixture);
  assertTemporaryCleanup(fixture);
});

test("expiration and cancellation during SDK initialization are checked again before installation", async (context) => {
  for (const interruption of ["expired", "cancelled"] as const) {
    await context.test(interruption, async () => {
      const fixture = createFixture();
      fixture.dimina.initialize = async () => {
        if (interruption === "expired") fixture.clock.now = fixture.ticket.expiresAt;
        else fixture.controller.abort();
      };
      await assert.rejects(fixture.run(), hasCode(interruption));
      assert.equal(fixture.calls.nativeLoads, 1);
      assert.equal(fixture.calls.installations.length, 0);
      assert.equal(fixture.calls.launches.length, 0);
      assertTemporaryCleanup(fixture);
    });
  }
});

test("request timeout is bounded by 120 seconds and by the earlier ticket expiry", async (context) => {
  for (const deadline of ["timeout", "expired"] as const) {
    await context.test(deadline, async (subcontext) => {
      subcontext.mock.timers.enable({ apis: ["setTimeout"] });
      const fixture = createFixture();
      if (deadline === "expired") fixture.ticket.expiresAt = fixture.clock.now + 5_000;
      let notifyRequest: (() => void) | undefined;
      const requested = new Promise<void>((resolve) => { notifyRequest = resolve; });
      let requestSignal: AbortSignal | undefined;
      fixture.dependencies.fetch = async (_url, options) => new Promise((_resolve, reject) => {
        requestSignal = options.signal;
        options.signal.addEventListener("abort", () => reject(new Error("private request details")), { once: true });
        notifyRequest?.();
      });
      const rejected = assert.rejects(fixture.run(), hasCode(deadline));
      await requested;
      const duration = deadline === "expired" ? 5_000 : 120_000;
      subcontext.mock.timers.tick(duration - 1);
      assert.equal(requestSignal?.aborted, false);
      subcontext.mock.timers.tick(1);
      await rejected;
      assert.equal(requestSignal?.aborted, true);
      assertNoSdk(fixture);
    });
  }
});

test("background during an uncancellable SDK install retains the ZIP until completion and prevents auto-open", { timeout: 2_000 }, async () => {
  const fixture = createFixture();
  let notifyInstalling: (() => void) | undefined;
  const installing = new Promise<void>((resolve) => { notifyInstalling = resolve; });
  let finishInstall: ((metadata: unknown) => void) | undefined;
  fixture.dimina.installMiniProgram = async () => {
    notifyInstalling?.();
    return new Promise((resolve) => { finishInstall = resolve; });
  };
  const result = fixture.run();
  await installing;
  fixture.lifecycle.foreground = false;
  fixture.controller.abort();
  assert.equal(fixture.calls.fileDeletions, 0, "native code may still be reading this ZIP");
  fixture.lifecycle.foreground = true;
  finishInstall?.({ appId: fixture.ticket.appId, versionCode: fixture.ticket.versionCode });
  assert.deepEqual(await result, { status: "installed-not-opened" });
  assert.equal(fixture.calls.launches.length, 0);
  assertTemporaryCleanup(fixture);
});

test("metadata mismatches and native launch refusal cannot be reported as accepted", async (context) => {
  for (const failure of ["wrong-app", "wrong-version", "open-refused"] as const) {
    await context.test(failure, async () => {
      const fixture = createFixture();
      if (failure === "open-refused") fixture.dimina.openMiniProgram = async () => false;
      else fixture.dimina.installMiniProgram = async () => ({
        appId: failure === "wrong-app" ? "another-app" : fixture.ticket.appId,
        versionCode: failure === "wrong-version" ? 8 : fixture.ticket.versionCode,
      });
      await assert.rejects(fixture.run(), hasCode(failure === "open-refused" ? "open-failed" : "metadata-mismatch"));
      assert.equal(fixture.calls.launches.length, 0);
      assertTemporaryCleanup(fixture);
    });
  }
});

test("a missing native module has an actionable custom-build error, not a mock success", async () => {
  const fixture = createFixture();
  fixture.dependencies.loadDimina = async () => { throw new Error("Dimina native module is not linked"); };
  await assert.rejects(fixture.run(), (error: unknown) => {
    assert.ok(hasCode("native-unavailable")(error));
    assert.match(getCompanionErrorMessage(error), /自定义原生构建/);
    assert.match(getCompanionErrorMessage(error), /Expo Go/);
    return true;
  });
  assert.equal(fixture.calls.installations.length, 0);
  assertTemporaryCleanup(fixture);
});

test("stream and disk failures are sanitized, and cleanup failures never replace the original error", async (context) => {
  for (const source of ["network", "disk"] as const) {
    await context.test(source, async () => {
      const fixture = createFixture();
      const privateMessage = `http://${fixture.ticket.host}:${fixture.ticket.port}/v1/${fixture.ticket.ticket}/package.zip`;
      if (source === "network") fixture.reader.read = async () => { throw new Error(privateMessage); };
      else fixture.file.writeBytes = async () => { throw new Error(privateMessage); };
      fixture.file.delete = () => { fixture.calls.fileDeletions += 1; throw new Error("cleanup failed"); };
      await assert.rejects(fixture.run(), (error: unknown) => {
        assert.ok(hasCode(source === "network" ? "download-failed" : "file-failed")(error));
        assert.equal(getCompanionErrorMessage(error).includes(fixture.ticket.ticket), false);
        assert.equal(getCompanionErrorMessage(error).includes("http://"), false);
        return true;
      });
      assertNoSdk(fixture);
      assertTemporaryCleanup(fixture);
    });
  }
});

test("file URIs are decoded once, and remote hosts, query/fragment, traversal and NUL cannot reach the SDK", async () => {
  assert.equal(getAbsoluteLocalFilePath("file:///private/cache/a%20b%2520.zip"), "/private/cache/a b%20.zip");
  for (const uri of [
    "file://server/cache/a.zip", "file://localhost/cache/a.zip", "file:///cache/a.zip?secret=1",
    "file:///cache/a.zip#fragment", "file:///cache/a.zip?", "file:///cache/a.zip#",
    "file:///cache/../a.zip", "file:///cache/%2e%2e/a.zip", "file:///cache/a%00.zip",
    "file:///cache/a%ZZ.zip", "file:////server/a.zip", "https://192.168.1.1/a.zip", "/cache/a.zip",
  ]) {
    assert.throws(() => getAbsoluteLocalFilePath(uri), hasCode("invalid-file-path"));
  }
  const fixture = createFixture();
  fixture.file.uri = "file://server/cache/a.zip";
  await assert.rejects(fixture.run(), hasCode("invalid-file-path"));
  assert.equal(fixture.calls.fileOpens, 0);
  assertNoSdk(fixture);
  assert.equal(fixture.calls.fileDeletions, 1);
});

test("QR input is strictly parsed, never treated as an ordinary navigable HTTP URL", () => {
  const { ticket } = createFixture();
  const canonicalQr = `dimina-preview://local?data=${encodeURIComponent(JSON.stringify(ticket))}`;
  assert.deepEqual(parseCompanionQr(canonicalQr), ticket);
  assert.throws(() => parseCompanionQr("http://192.168.12.8:43127/package.zip"), hasCode("invalid-ticket"));
  assert.throws(() => parseCompanionQr(`${canonicalQr}&extra=1`), hasCode("invalid-ticket"));
  assert.equal(getCompanionErrorMessage(new Error(ticket.ticket)).includes(ticket.ticket), false);
});
