import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { toByteArray } from "base64-js";
import * as FileSystem from "expo-file-system";
import { Platform } from "react-native";
import type { LauncherDependencies } from "./bundled-launcher";

export function createExpoLauncherDependencies(isForeground: () => boolean): LauncherDependencies {
  return {
    isForeground,
    async copyPackage(entry) {
      if (Platform.OS !== "android" && Platform.OS !== "ios") throw new Error("请使用 Android 或 iOS 原生构建，不支持 Expo Go 和浏览器。");
      if (!FileSystem.cacheDirectory || !FileSystem.bundleDirectory) throw new Error("应用的原生存储目录不可用。");
      const directory = `${FileSystem.cacheDirectory}dimina-example-packages/`;
      await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
      const uri = `${directory}${entry.id}-${entry.sha256}.zip`;
      try {
        // These are native resources, not Metro URLs. Release builds work offline.
        await FileSystem.copyAsync({ from: `${FileSystem.bundleDirectory}DiminaMiniPrograms.bundle/${entry.id}.zip`, to: uri });
        const parsed = new URL(uri);
        if (parsed.protocol !== "file:" || parsed.host || parsed.search || parsed.hash) throw new Error("安装包必须位于应用私有本地文件目录。");
        return { uri, absolutePath: decodeURIComponent(parsed.pathname) };
      } catch (error) {
        await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
        throw error;
      }
    },
    async getSize(uri) {
      const info = await FileSystem.getInfoAsync(uri);
      if (!info.exists || info.isDirectory) throw new Error("未找到复制后的小程序 ZIP 包。");
      return info.size;
    },
    async readChunk(uri, position, length) {
      return toByteArray(await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64, position, length }));
    },
    async removePackage(uri) { await FileSystem.deleteAsync(uri, { idempotent: true }); },
    createHasher() {
      const hasher = sha256.create();
      return {
        update(bytes) { hasher.update(bytes); },
        digestHex() { return bytesToHex(hasher.digest()); },
        destroy() { hasher.destroy(); },
      };
    },
    async loadSdk() {
      // Do not access the native bridge until all package bytes have been verified.
      const { Dimina } = await import("react-native-dimina");
      return Dimina;
    },
  };
}
