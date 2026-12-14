export interface BundledMiniProgram {
  id: string;
  appId: string;
  name: string;
  description: string;
  compileType: string;
  path: string;
  versionCode: number;
  versionName: string;
  bytes: number;
  sha256: string;
}

export type LaunchStage = "copying" | "verifying" | "initializing" | "installing" | "opening";

interface PackageMetadata { appId: string; versionCode: number }

export interface MiniProgramSdk {
  initialize(options: { debugMode: boolean }): Promise<void>;
  getAppVersionInfo(appId: string): Promise<PackageMetadata | null>;
  installMiniProgram(appId: string, absolutePath: string): Promise<PackageMetadata>;
  openMiniProgram(options: { appId: string; name: string; path: string; versionCode: number; versionName: string }): Promise<boolean>;
  hideMiniProgram(appId: string): Promise<boolean>;
}

export interface LauncherDependencies {
  copyPackage(entry: BundledMiniProgram): Promise<{ uri: string; absolutePath: string }>;
  getSize(uri: string): Promise<number>;
  readChunk(uri: string, position: number, length: number): Promise<Uint8Array>;
  removePackage(uri: string): Promise<void>;
  createHasher(): { update(bytes: Uint8Array): void; digestHex(): string; destroy(): void };
  loadSdk(): Promise<MiniProgramSdk>;
  isForeground(): boolean;
}

export function createBundledLauncher(dependencies: LauncherDependencies) {
  let busy = false;
  let initialization: Promise<MiniProgramSdk> | undefined;
  let previousAppId: string | undefined;
  const installedDigests = new Map<string, string>();

  function assertForeground() {
    if (!dependencies.isForeground()) throw new Error("请返回应用后重新点击打开。已开始的安装无法取消。");
  }

  async function getSdk() {
    initialization ??= dependencies.loadSdk().then(async (sdk) => {
      await sdk.initialize({ debugMode: false });
      return sdk;
    }).catch((error) => { initialization = undefined; throw error; });
    return initialization;
  }

  return {
    async open(entry: BundledMiniProgram, onStage: (stage: LaunchStage) => void): Promise<void> {
      if (busy) throw new Error("正在准备其他小程序，请稍候。");
      if (!/^[a-z0-9-]+$/.test(entry.id) || !/^[A-Za-z0-9_-]+$/.test(entry.appId) ||
          !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || entry.bytes > 128 * 1024 * 1024) {
        throw new Error("内置小程序清单无效，请重新构建应用。");
      }
      busy = true;
      let localPackage: { uri: string; absolutePath: string } | undefined;
      try {
        assertForeground();
        onStage("copying");
        localPackage = await dependencies.copyPackage(entry);
        if (!localPackage.absolutePath.startsWith("/") || localPackage.absolutePath.includes("\0")) throw new Error("原生安装器需要本地文件的绝对路径。");
        onStage("verifying");
        if (await dependencies.getSize(localPackage.uri) !== entry.bytes) throw new Error("内置 ZIP 包不完整，请重新构建应用。");
        const hasher = dependencies.createHasher();
        try {
          for (let position = 0; position < entry.bytes; position += 64 * 1024) {
            assertForeground();
            const length = Math.min(64 * 1024, entry.bytes - position);
            const chunk = await dependencies.readChunk(localPackage.uri, position, length);
            if (chunk.length !== length) throw new Error("读取内置 ZIP 包时发现数据不完整。");
            hasher.update(chunk);
          }
          if (hasher.digestHex() !== entry.sha256) throw new Error("内置 ZIP 包未通过 SHA-256 校验，未执行安装。");
        } finally { hasher.destroy(); }

        assertForeground();
        onStage("initializing");
        const sdk = await getSdk();
        assertForeground();
        if (previousAppId && previousAppId !== entry.appId) await sdk.hideMiniProgram(previousAppId);
        const installed = await sdk.getAppVersionInfo(entry.appId);
        if (installedDigests.get(entry.appId) !== entry.sha256 || installed?.appId !== entry.appId || installed.versionCode !== entry.versionCode) {
          assertForeground();
          onStage("installing");
          const metadata = await sdk.installMiniProgram(entry.appId, localPackage.absolutePath);
          if (metadata.appId !== entry.appId || metadata.versionCode !== entry.versionCode) throw new Error("原生安装器返回的小程序标识或版本不匹配。");
          installedDigests.set(entry.appId, entry.sha256);
        }
        assertForeground();
        onStage("opening");
        const accepted = await sdk.openMiniProgram({
          appId: entry.appId, name: entry.name, path: entry.path,
          versionCode: entry.versionCode, versionName: entry.versionName,
        });
        if (!accepted) throw new Error("原生 SDK 未受理启动请求，请重试。");
        previousAppId = entry.appId;
      } finally {
        // Never remove the source ZIP while the uncancellable installer is running.
        if (localPackage) await dependencies.removePackage(localPackage.uri).catch(() => undefined);
        busy = false;
      }
    },
  };
}
