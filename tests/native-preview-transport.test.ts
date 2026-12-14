import assert from "node:assert/strict";
import test from "node:test";

import { CompanionTransferError, type PackageRequestOptions } from "../apps/preview-companion/src/companion-transfer.js";
import {
  createNativePreviewTransport,
  type NativePreviewTransportModule,
} from "../apps/preview-companion/src/native-preview-transport.js";

const requestIdentifier = "12345678-1234-4123-8123-123456789abc";
const fileIdentifier = "abcdef12-1234-4123-8123-123456789abc";
const packageUrl = `http://192.168.12.8:43127/v1/${"a".repeat(64)}/package.zip`;
const maxChunkBytes = 64 * 1024;

function createFixture() {
  const controller = new AbortController();
  const options: PackageRequestOptions = {
    method: "GET", redirect: "error", credentials: "omit",
    headers: { Accept: "application/zip", "Accept-Encoding": "identity" },
    signal: controller.signal,
  };
  const calls = {
    loads: 0,
    opens: [] as { identifier: string; url: string; maximumBytes: number }[],
    cancellations: [] as string[],
    writes: [] as { identifier: string; base64: string }[],
    fileOpens: [] as string[],
    fileCloses: [] as string[],
    fileDeletions: [] as string[],
  };
  const chunks: (string | null)[] = [Buffer.from([80, 75, 3, 4]).toString("base64"), null];
  const nativeModule: NativePreviewTransportModule = {
    createRequest: () => requestIdentifier,
    async openRequest(identifier, url, maximumBytes) {
      calls.opens.push({ identifier, url, maximumBytes });
      return { contentType: "application/zip", contentLength: "4", contentEncoding: null };
    },
    async readChunk() { return chunks.shift() ?? null; },
    async cancel(identifier) { calls.cancellations.push(identifier); },
    createFile: () => ({ identifier: fileIdentifier, uri: `file:///private/cache/${fileIdentifier}.zip` }),
    openFile(identifier) { calls.fileOpens.push(identifier); },
    async writeChunk(identifier, base64) { calls.writes.push({ identifier, base64 }); },
    closeFile(identifier) { calls.fileCloses.push(identifier); },
    deleteFile(identifier) { calls.fileDeletions.push(identifier); },
  };
  const transport = createNativePreviewTransport(() => { calls.loads += 1; return nativeModule; }, {
    fromByteArray: (bytes) => Buffer.from(bytes).toString("base64"),
    toByteArray: (value) => new Uint8Array(Buffer.from(value, "base64")),
  });
  return { controller, options, calls, chunks, nativeModule, transport };
}

test("native transport is lazy and exposes a bounded Uint8Array reader without global fetch/atob", async () => {
  const fixture = createFixture();
  assert.equal(fixture.calls.loads, 0);
  const response = await fixture.transport.fetch(packageUrl, fixture.options);
  assert.deepEqual(fixture.calls.opens, [{ identifier: requestIdentifier, url: packageUrl, maximumBytes: 144 * 1024 * 1024 }]);
  assert.equal(response.redirected, false);
  assert.equal(response.url, packageUrl);
  assert.equal(response.headers.get("Content-Type"), "application/zip");
  const reader = response.body!.getReader();
  assert.throws(() => response.body!.getReader(), /already has a reader/);
  assert.deepEqual(await reader.read(), { done: false, value: new Uint8Array([80, 75, 3, 4]) });
  assert.deepEqual(await reader.read(), { done: true });
  await reader.cancel();
  reader.releaseLock();
  assert.deepEqual(fixture.calls.cancellations, []);
});

test("temporary ZIP writes split into at most 64 KiB bridge payloads and never pass a path", async () => {
  const fixture = createFixture();
  const file = fixture.transport.createTemporaryZip();
  assert.equal(file.uri, `file:///private/cache/${fileIdentifier}.zip`);
  const bytes = Uint8Array.from({ length: maxChunkBytes * 2 + 1 }, (_, index) => index % 256);
  await assert.rejects(file.writeBytes(bytes), /not writable/);
  file.open();
  await file.writeBytes(bytes);
  assert.deepEqual(fixture.calls.writes.map((write) => Buffer.from(write.base64, "base64").byteLength), [maxChunkBytes, maxChunkBytes, 1]);
  assert.deepEqual(Buffer.concat(fixture.calls.writes.map((write) => Buffer.from(write.base64, "base64"))), Buffer.from(bytes));
  assert.ok(fixture.calls.writes.every((write) => write.identifier === fileIdentifier));
  file.close();
  file.close();
  file.delete();
  file.delete();
  assert.deepEqual(fixture.calls.fileOpens, [fileIdentifier]);
  assert.deepEqual(fixture.calls.fileCloses, [fileIdentifier]);
  assert.deepEqual(fixture.calls.fileDeletions, [fileIdentifier]);
});

test("abort settles both pending native open and pending read exactly once", { timeout: 2_000 }, async (context) => {
  for (const stage of ["open", "read"] as const) {
    await context.test(stage, async () => {
      const fixture = createFixture();
      let notifyPending: (() => void) | undefined;
      const pending = new Promise<void>((resolve) => { notifyPending = resolve; });
      if (stage === "open") fixture.nativeModule.openRequest = () => {
        notifyPending?.();
        return new Promise(() => {});
      };
      else fixture.nativeModule.readChunk = () => {
        notifyPending?.();
        return new Promise(() => {});
      };
      const operation = stage === "open"
        ? fixture.transport.fetch(packageUrl, fixture.options)
        : (await fixture.transport.fetch(packageUrl, fixture.options)).body!.getReader().read();
      const rejected = assert.rejects(operation, /Preview transport operation failed/);
      await pending;
      fixture.controller.abort();
      fixture.controller.abort();
      await rejected;
      assert.deepEqual(fixture.calls.cancellations, [requestIdentifier]);
    });
  }
});

test("native reader rejects concurrent reads without issuing another native read", async () => {
  const fixture = createFixture();
  let reads = 0;
  fixture.nativeModule.readChunk = () => { reads += 1; return new Promise(() => {}); };
  const reader = (await fixture.transport.fetch(packageUrl, fixture.options)).body!.getReader();
  const firstRead = assert.rejects(reader.read(), /Preview transport operation failed/);
  await assert.rejects(reader.read(), /unavailable/);
  assert.equal(reads, 1);
  fixture.controller.abort();
  await firstRead;
});

test("malformed or oversized native bridge chunks are cancelled before being returned", async (context) => {
  for (const encoded of ["", "!!!!", "AAAA=", "AB==", Buffer.alloc(maxChunkBytes + 1).toString("base64")]) {
    await context.test(`payload length ${encoded.length}`, async () => {
      const fixture = createFixture();
      fixture.chunks[0] = encoded;
      const reader = (await fixture.transport.fetch(packageUrl, fixture.options)).body!.getReader();
      await assert.rejects(reader.read(), (error: unknown) => error instanceof CompanionTransferError && error.code === "invalid-response");
      assert.deepEqual(fixture.calls.cancellations, [requestIdentifier]);
    });
  }
});

test("native failures preserve safe error codes but never expose the ticket-bearing URL", async (context) => {
  for (const [nativeCode, expectedCode] of [
    ["ERR_PREVIEW_INVALID_RESPONSE", "invalid-response"],
    ["ERR_PREVIEW_INVALID_LENGTH", "invalid-length"],
    ["ERR_PREVIEW_TIMEOUT", "timeout"],
    ["ERR_PREVIEW_TRANSPORT", undefined],
  ] as const) {
    await context.test(nativeCode, async () => {
      const fixture = createFixture();
      fixture.nativeModule.openRequest = async () => { throw Object.assign(new Error(packageUrl), { code: nativeCode }); };
      await assert.rejects(fixture.transport.fetch(packageUrl, fixture.options), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes(packageUrl), false);
        if (expectedCode) assert.ok(error instanceof CompanionTransferError && error.code === expectedCode);
        return true;
      });
      assert.deepEqual(fixture.calls.cancellations, [requestIdentifier]);
    });
  }
});
