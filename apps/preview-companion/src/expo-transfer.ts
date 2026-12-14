import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { fromByteArray, toByteArray } from "base64-js";
import { requireNativeModule } from "expo-modules-core";
import { Platform } from "react-native";

import { CompanionTransferError, type CompanionTransferDependencies } from "./companion-transfer";
import { createNativePreviewTransport, type NativePreviewTransportModule } from "./native-preview-transport";

let nativeTransport: NativePreviewTransportModule | undefined;

function getNativeTransport(): NativePreviewTransportModule {
  // Only native Android/iOS transports are supported; never fall back to redirecting downloads.
  if (Platform.OS !== "android" && Platform.OS !== "ios") throw new CompanionTransferError("native-unavailable");
  if (nativeTransport) return nativeTransport;
  try {
    const resolvedModule = requireNativeModule<NativePreviewTransportModule>("PreviewTransport");
    const requiredMethods = ["createRequest", "openRequest", "readChunk", "cancel", "createFile",
      "openFile", "writeChunk", "closeFile", "deleteFile"] as const;
    if (requiredMethods.some((method) => typeof resolvedModule[method] !== "function")) {
      throw new Error("Preview transport is unavailable in this native build.");
    }
    nativeTransport = resolvedModule;
    return nativeTransport;
  } catch {
    throw new CompanionTransferError("native-unavailable");
  }
}

export function createExpoTransferDependencies(isForeground: () => boolean): CompanionTransferDependencies {
  const transport = createNativePreviewTransport(getNativeTransport, { fromByteArray, toByteArray });
  return {
    fetch: transport.fetch,
    createTemporaryZip: transport.createTemporaryZip,
    createHasher() {
      const hasher = sha256.create();
      return {
        update(bytes) { hasher.update(bytes); },
        digestHex() { return bytesToHex(hasher.digest()); },
        destroy() { hasher.destroy(); },
      };
    },
    isForeground,
    async loadDimina() {
      // Do not resolve the native adapter until the complete ZIP has passed SHA-256 verification.
      const { Dimina } = await import("react-native-dimina");
      return Dimina;
    },
  };
}
