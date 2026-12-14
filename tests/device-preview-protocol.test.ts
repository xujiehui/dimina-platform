import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import {
  DEVICE_PREVIEW_TTL_MS,
  MAX_DEVICE_PACKAGE_BYTES,
  encodeDevicePreviewTicket,
  isPrivateLanAddress,
  parseDevicePreviewQr,
  validateDevicePreviewTicket,
  type DevicePreviewTicket,
} from "@dimina-studio/contracts/device-preview";

const now = 1_800_000_000_000;
const ticket: DevicePreviewTicket = {
  protocolVersion: 1, host: "192.168.10.2", port: 32123, ticket: "a".repeat(64),
  appId: "runtime-app", buildId: "2a039ce7-3e84-48c2-b8a1-761ce3b3cf32",
  versionCode: 1, sha256: "b".repeat(64), bytes: 5004, expiresAt: now + DEVICE_PREVIEW_TTL_MS,
};

test("device QR round-trips only the fixed LAN protocol and binds identity, bytes, hash and expiry", () => {
  const encoded = encodeDevicePreviewTicket(ticket, now);
  assert.ok(encoded.startsWith("dimina-preview://local?data="));
  assert.ok(encoded.length < 2048);
  assert.deepEqual(parseDevicePreviewQr(encoded, now), ticket);
  assert.throws(() => parseDevicePreviewQr(encoded, ticket.expiresAt), /expired/);
  assert.throws(() => validateDevicePreviewTicket({ ...ticket, expiresAt: now + DEVICE_PREVIEW_TTL_MS + 30_001 }, now));
  assert.throws(() => validateDevicePreviewTicket({ ...ticket, protocolVersion: 2 }, now));
});

test("device QR cannot name public endpoints, local services, hostname lookups or alternate IPv4 encodings", () => {
  for (const host of ["192.168.1.2", "10.0.0.2", "172.16.1.2", "172.31.255.254"]) assert.equal(isPrivateLanAddress(host), true);
  for (const host of ["127.0.0.1", "0.0.0.0", "8.8.8.8", "169.254.1.2", "172.32.0.2", "172.15.1.2", "192.169.1.2", "localhost", "device.local", "192.168.001.2", "0xC0A80102", "3232235778", "::1", "::ffff:192.168.1.2", "192.168.1.256", "192.168.1.2@evil.test"]) {
    assert.equal(isPrivateLanAddress(host), false, host);
    assert.throws(() => validateDevicePreviewTicket({ ...ticket, host }, now), /private LAN/, host);
  }
});

test("device QR rejects malformed, extra, noncanonical, oversized or credential-bearing input before network use", () => {
  for (const value of [
    { ...ticket, packageUrl: "http://127.0.0.1/secret" },
    { ...ticket, sha256: "C".repeat(64) }, { ...ticket, ticket: "token" },
    { ...ticket, port: 80 }, { ...ticket, appId: "../escape" },
    { ...ticket, bytes: 0 }, { ...ticket, bytes: MAX_DEVICE_PACKAGE_BYTES + 1 },
    { ...ticket, versionCode: -1 }, { ...ticket, buildId: "../build" },
  ]) assert.throws(() => validateDevicePreviewTicket(value, now));
  const valid = encodeDevicePreviewTicket(ticket, now);
  for (const code of ["http://192.168.1.2/", "dimina-preview://local?data=%", valid + "&extra=1", valid + "#fragment", valid.replace("//local", "//user:pass@local"), "x".repeat(2049)]) {
    assert.throws(() => parseDevicePreviewQr(code, now));
  }
});

test("companion configuration scopes LAN permissions to the internal host without arbitrary iOS ATS exemptions or audio scanning", () => {
  const readConfig = createRequire(import.meta.url)("../apps/preview-companion/app.config.js") as (context: { config: object }) => {
    ios: { infoPlist: { NSAppTransportSecurity: Record<string, boolean> } };
    plugins: [string, Record<string, unknown>][];
  };
  const configuration = readConfig({ config: {} });
  assert.deepEqual(configuration.ios.infoPlist.NSAppTransportSecurity, { NSAllowsLocalNetworking: true });
  const camera = configuration.plugins.find(([name]) => name === "expo-camera")?.[1];
  assert.equal(camera?.recordAudioAndroid, false);
  assert.equal(camera?.microphonePermission, false);
});
