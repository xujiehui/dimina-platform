export const DEVICE_PREVIEW_TTL_MS = 5 * 60 * 1000;
export const MAX_DEVICE_PACKAGE_BYTES = 144 * 1024 * 1024;

export interface DevicePreviewTicket {
  protocolVersion: 1;
  host: string;
  port: number;
  ticket: string;
  appId: string;
  buildId: string;
  versionCode: number;
  sha256: string;
  bytes: number;
  expiresAt: number;
}

export function isPrivateLanAddress(address: string): boolean {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(address)) return false;
  const octets = address.split(".").map(Number);
  return octets.every((octet) => octet <= 255) &&
    (octets[0] === 10 || octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31 || octets[0] === 192 && octets[1] === 168);
}

export function validateDevicePreviewTicket(value: unknown, now = Date.now()): DevicePreviewTicket {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Dimina preview ticket.");
  const fields = value as Record<string, unknown>;
  const expectedFields = ["protocolVersion", "host", "port", "ticket", "appId", "buildId", "versionCode", "sha256", "bytes", "expiresAt"];
  if (Object.keys(fields).length !== expectedFields.length || expectedFields.some((field) => !Object.hasOwn(fields, field))) {
    throw new Error("Unexpected or missing preview ticket fields.");
  }
  const isIntegerInRange = (candidate: unknown, minimum: number, maximum: number): candidate is number =>
    typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= minimum && candidate <= maximum;
  if (fields.protocolVersion !== 1 || typeof fields.host !== "string" || !isPrivateLanAddress(fields.host) ||
      !isIntegerInRange(fields.port, 1024, 65535) || typeof fields.ticket !== "string" || !/^[a-f0-9]{64}$/.test(fields.ticket) ||
      typeof fields.appId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(fields.appId) ||
      typeof fields.buildId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(fields.buildId) ||
      !isIntegerInRange(fields.versionCode, 0, 2_147_483_647) || typeof fields.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(fields.sha256) ||
      !isIntegerInRange(fields.bytes, 1, MAX_DEVICE_PACKAGE_BYTES) ||
      !isIntegerInRange(fields.expiresAt, now + 1, now + DEVICE_PREVIEW_TTL_MS + 30_000)) {
    throw new Error("The preview QR is invalid, expired, or not a supported private LAN address.");
  }
  return {
    protocolVersion: 1, host: fields.host, port: fields.port, ticket: fields.ticket,
    appId: fields.appId, buildId: fields.buildId, versionCode: fields.versionCode,
    sha256: fields.sha256, bytes: fields.bytes, expiresAt: fields.expiresAt,
  };
}

export function encodeDevicePreviewTicket(ticket: DevicePreviewTicket, now = Date.now()): string {
  return `dimina-preview://local?data=${encodeURIComponent(JSON.stringify(validateDevicePreviewTicket(ticket, now)))}`;
}

export function parseDevicePreviewQr(code: string, now = Date.now()): DevicePreviewTicket {
  if (typeof code !== "string" || code.length > 2048 || !code.startsWith("dimina-preview://local?data=")) {
    throw new Error("Scan a Dimina Studio local device preview QR code.");
  }
  const payload = code.slice("dimina-preview://local?data=".length);
  const ticket = validateDevicePreviewTicket(JSON.parse(decodeURIComponent(payload)), now);
  if (encodeDevicePreviewTicket(ticket, now) !== code) throw new Error("Noncanonical preview QR code.");
  return ticket;
}

export function getDevicePackageUrl(ticket: DevicePreviewTicket): string {
  const checkedTicket = validateDevicePreviewTicket(ticket);
  return `http://${checkedTicket.host}:${checkedTicket.port}/v1/${checkedTicket.ticket}/package.zip`;
}
