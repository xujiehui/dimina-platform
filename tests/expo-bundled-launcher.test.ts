import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createBundledLauncher, type BundledMiniProgram, type LauncherDependencies, type MiniProgramSdk } from "../apps/expo-examples/src/bundled-launcher.js";

function createFixture() {
  const bytes = Buffer.alloc(130000, 42);
  const entry: BundledMiniProgram = {
    id: "base", appId: "wx-real-id", name: "Base", description: "Fixture", compileType: "miniprogram",
    path: "pages/index", versionCode: 1, versionName: "0.1.0", bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const calls: string[] = [];
  let metadata: { appId: string; versionCode: number } | null = null;
  const sdk: MiniProgramSdk = {
    async initialize() { calls.push("initialize"); },
    async getAppVersionInfo() { return metadata; },
    async installMiniProgram(appId, filename) {
      calls.push("install");
      assert.equal(filename, "/private/cache/base.zip");
      metadata = { appId, versionCode: 1 };
      return metadata;
    },
    async openMiniProgram(options) {
      calls.push("open");
      assert.equal(options.appId, entry.appId);
      assert.equal(options.path, entry.path);
      return true;
    },
    async hideMiniProgram() { calls.push("hide"); return true; },
  };
  const dependencies: LauncherDependencies = {
    async copyPackage() { calls.push("copy"); return { uri: "file:///private/cache/base.zip", absolutePath: "/private/cache/base.zip" }; },
    async getSize() { return bytes.length; },
    async readChunk(_uri, position, length) { calls.push(`read:${length}`); return bytes.subarray(position, position + length); },
    async removePackage() { calls.push("remove"); },
    createHasher() {
      const hasher = createHash("sha256");
      return { update(chunk) { hasher.update(chunk); }, digestHex() { return hasher.digest("hex"); }, destroy() {} };
    },
    async loadSdk() { calls.push("load-native"); return sdk; },
    isForeground() { return true; },
  };
  return { bytes, entry, calls, sdk, dependencies, launcher: createBundledLauncher(dependencies) };
}

test("bundled packages are incrementally verified before native installation and repeated opens do not reinstall", async () => {
  const fixture = createFixture();
  await fixture.launcher.open(fixture.entry, () => undefined);
  assert.deepEqual(fixture.calls, ["copy", "read:65536", "read:64464", "load-native", "initialize", "install", "open", "remove"]);
  await fixture.launcher.open(fixture.entry, () => undefined);
  assert.equal(fixture.calls.filter((call) => call === "initialize").length, 1);
  assert.equal(fixture.calls.filter((call) => call === "install").length, 1);
  assert.equal(fixture.calls.filter((call) => call === "open").length, 2);
});

test("corrupt or truncated packages never load the native SDK and always remove their temporary ZIP", async () => {
  for (const failure of ["digest", "size", "chunk"]) {
    const fixture = createFixture();
    if (failure === "digest") fixture.bytes[0] ^= 1;
    if (failure === "size") fixture.dependencies.getSize = async () => 12;
    if (failure === "chunk") fixture.dependencies.readChunk = async () => new Uint8Array(0);
    await assert.rejects(fixture.launcher.open(fixture.entry, () => undefined), /ZIP/);
    assert.equal(fixture.calls.includes("load-native"), false);
    assert.equal(fixture.calls.at(-1), "remove");
  }
});

test("backgrounding during an uncancellable install retains the ZIP until settlement and prevents automatic opening", async () => {
  const fixture = createFixture();
  let completeInstall!: (metadata: { appId: string; versionCode: number }) => void;
  let markInstalling!: () => void;
  const installing = new Promise<void>((resolveInstalling) => { markInstalling = resolveInstalling; });
  fixture.sdk.installMiniProgram = async () => {
    markInstalling();
    return new Promise((resolveInstall) => { completeInstall = resolveInstall; });
  };
  const operation = fixture.launcher.open(fixture.entry, () => undefined);
  await installing;
  assert.equal(fixture.calls.includes("remove"), false);
  await assert.rejects(fixture.launcher.open(fixture.entry, () => undefined), /正在准备其他小程序/);
  fixture.dependencies.isForeground = () => false;
  completeInstall({ appId: fixture.entry.appId, versionCode: fixture.entry.versionCode });
  await assert.rejects(operation, /请返回应用/);
  assert.equal(fixture.calls.includes("open"), false);
  assert.equal(fixture.calls.at(-1), "remove");
});

test("mismatched install identity and native launch refusal are errors, never first-frame success", async () => {
  const wrongIdentity = createFixture();
  wrongIdentity.sdk.installMiniProgram = async () => ({ appId: "wrong", versionCode: 1 });
  await assert.rejects(wrongIdentity.launcher.open(wrongIdentity.entry, () => undefined), /不匹配/);
  assert.equal(wrongIdentity.calls.includes("open"), false);

  const refusedLaunch = createFixture();
  refusedLaunch.sdk.openMiniProgram = async () => false;
  await assert.rejects(refusedLaunch.launcher.open(refusedLaunch.entry, () => undefined), /未受理启动请求/);
  assert.equal(refusedLaunch.calls.at(-1), "remove");
});
