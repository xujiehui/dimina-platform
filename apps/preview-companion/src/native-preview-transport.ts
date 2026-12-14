import { MAX_DEVICE_PACKAGE_BYTES } from "@dimina-studio/contracts/device-preview";

import {
  CompanionTransferError,
  type PackageRequestOptions,
  type PackageResponse,
  type PackageStreamReader,
  type TemporaryZipFile,
} from "./companion-transfer";

const MAX_CHUNK_BYTES = 64 * 1024;
const MAX_BASE64_LENGTH = Math.ceil(MAX_CHUNK_BYTES / 3) * 4;

export interface NativePreviewTransportModule {
  createRequest(): string;
  openRequest(identifier: string, url: string, maximumBytes: number): Promise<{
    contentType: string;
    contentLength: string;
    contentEncoding: string | null;
  }>;
  readChunk(identifier: string): Promise<string | null>;
  cancel(identifier: string): Promise<void>;
  createFile(): { identifier: string; uri: string };
  openFile(identifier: string): void;
  writeChunk(identifier: string, base64: string): Promise<void>;
  closeFile(identifier: string): void;
  deleteFile(identifier: string): void;
}

export interface PreviewChunkCodec {
  fromByteArray(bytes: Uint8Array): string;
  toByteArray(value: string): Uint8Array;
}

function sanitizeTransportError(error: unknown): Error {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "ERR_PREVIEW_INVALID_RESPONSE") return new CompanionTransferError("invalid-response");
  if (code === "ERR_PREVIEW_INVALID_LENGTH") return new CompanionTransferError("invalid-length");
  if (code === "ERR_PREVIEW_TIMEOUT") return new CompanionTransferError("timeout");
  return error instanceof CompanionTransferError ? error : new Error("Preview transport operation failed.");
}

// The module provider is intentionally lazy: importing the app must also work in Expo Go.
export function createNativePreviewTransport(getModule: () => NativePreviewTransportModule, codec: PreviewChunkCodec) {
  return {
    async fetch(url: string, options: PackageRequestOptions): Promise<PackageResponse> {
      if (options.method !== "GET" || options.redirect !== "error" || options.credentials !== "omit") {
        throw new CompanionTransferError("invalid-response");
      }
      const nativeModule = getModule();
      if (options.signal.aborted) throw new Error("Preview request was cancelled.");
      const identifier = nativeModule.createRequest();
      let cancelled = false;
      let finished = false;
      let locked = false;
      let reading = false;
      let cancellation: Promise<void> | undefined;
      let rejectPending: ((error: Error) => void) | undefined;

      const cancel = (): Promise<void> => {
        if (cancelled || finished) return cancellation ?? Promise.resolve();
        cancelled = true;
        options.signal.removeEventListener("abort", onAbort);
        rejectPending?.(new Error("Preview request was cancelled."));
        cancellation = Promise.resolve().then(() => nativeModule.cancel(identifier)).catch((error: unknown) => {
          throw sanitizeTransportError(error);
        });
        return cancellation;
      };
      const onAbort = () => { void cancel().catch(() => {}); };
      const awaitNative = async <Result>(operation: () => Promise<Result>): Promise<Result> => {
        if (cancelled || options.signal.aborted) throw new Error("Preview request was cancelled.");
        const interrupted = new Promise<never>((_resolve, reject) => { rejectPending = reject; });
        try {
          return await Promise.race([operation(), interrupted]);
        } finally {
          rejectPending = undefined;
        }
      };

      options.signal.addEventListener("abort", onAbort);
      if (options.signal.aborted) onAbort();
      try {
        // The pure transfer boundary compares this response length to the ticket before reading.
        const response = await awaitNative(() => nativeModule.openRequest(identifier, url, MAX_DEVICE_PACKAGE_BYTES));
        const headers = new Map<string, string>([
          ["content-type", response.contentType],
          ["content-length", response.contentLength],
        ]);
        if (response.contentEncoding !== null) headers.set("content-encoding", response.contentEncoding);
        return {
          status: 200,
          redirected: false,
          url,
          headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
          body: {
            getReader(): PackageStreamReader {
              if (locked) throw new Error("Preview response already has a reader.");
              locked = true;
              let released = false;
              return {
                async read() {
                  if (released || reading) throw new Error("Preview reader is unavailable.");
                  if (finished) return { done: true };
                  reading = true;
                  try {
                    const encodedChunk = await awaitNative(() => nativeModule.readChunk(identifier));
                    if (encodedChunk === null) {
                      finished = true;
                      options.signal.removeEventListener("abort", onAbort);
                      return { done: true };
                    }
                    if (encodedChunk.length === 0 || encodedChunk.length > MAX_BASE64_LENGTH ||
                      encodedChunk.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encodedChunk)) {
                      throw new CompanionTransferError("invalid-response");
                    }
                    const bytes = codec.toByteArray(encodedChunk);
                    if (bytes.byteLength === 0 || bytes.byteLength > MAX_CHUNK_BYTES ||
                      codec.fromByteArray(bytes) !== encodedChunk) {
                      throw new CompanionTransferError("invalid-response");
                    }
                    return { done: false, value: bytes };
                  } catch (error) {
                    await cancel().catch(() => {});
                    throw sanitizeTransportError(error);
                  } finally {
                    reading = false;
                  }
                },
                cancel,
                releaseLock() {
                  if (reading) throw new Error("Cannot release a pending preview read.");
                  released = true;
                  locked = false;
                },
              };
            },
          },
        };
      } catch (error) {
        await cancel().catch(() => {});
        throw sanitizeTransportError(error);
      }
    },

    createTemporaryZip(): TemporaryZipFile {
      const nativeModule = getModule();
      const file = nativeModule.createFile();
      let opened = false;
      let closed = false;
      let deleted = false;
      let writing = false;
      return {
        uri: file.uri,
        open() {
          if (opened || closed || deleted) throw new Error("Preview file is unavailable.");
          nativeModule.openFile(file.identifier);
          opened = true;
        },
        async writeBytes(bytes) {
          if (!opened || closed || deleted || writing) throw new Error("Preview file is not writable.");
          writing = true;
          try {
            // Base64 is only a bounded legacy-bridge encoding, never a whole-package buffer.
            for (let offset = 0; offset < bytes.byteLength; offset += MAX_CHUNK_BYTES) {
              const chunk = bytes.subarray(offset, Math.min(offset + MAX_CHUNK_BYTES, bytes.byteLength));
              await nativeModule.writeChunk(file.identifier, codec.fromByteArray(chunk));
            }
          } finally {
            writing = false;
          }
        },
        close() {
          if (closed || deleted) return;
          if (writing) throw new Error("Cannot close a pending preview write.");
          nativeModule.closeFile(file.identifier);
          closed = true;
        },
        delete() {
          if (deleted) return;
          if (writing) throw new Error("Cannot delete a pending preview write.");
          nativeModule.deleteFile(file.identifier);
          deleted = true;
          closed = true;
        },
      };
    },
  };
}
