import {
  getDevicePackageUrl,
  MAX_DEVICE_PACKAGE_BYTES,
  parseDevicePreviewQr,
  validateDevicePreviewTicket,
  type DevicePreviewTicket,
} from "@dimina-studio/contracts/device-preview";

export type { DevicePreviewTicket };

const MAX_TRANSFER_DURATION_MS = 120_000;

const errorMessages = {
  "invalid-ticket": "二维码无效或已过期，请在电脑上重新生成。",
  expired: "二维码已过期，请在电脑上重新生成并扫码。",
  cancelled: "已取消，未开始安装。",
  background: "应用已离开前台，下载已停止，不会自动安装或启动。",
  timeout: "操作超时，未开始安装。请检查同一可信 WiFi 后重新扫码。",
  "download-failed": "下载失败。请检查同一可信 WiFi、电脑服务和系统局域网权限。",
  "invalid-response": "电脑返回的文件响应不符合安全要求，已停止下载。",
  "invalid-length": "文件字节数与二维码不符，已拒绝安装。",
  "invalid-hash": "文件 SHA-256 与二维码不符，已拒绝安装。",
  "file-failed": "无法写入或关闭临时文件，请检查可用空间后重试。",
  "invalid-file-path": "临时文件不是有效的本地绝对路径，已拒绝安装。",
  "native-unavailable": "未找到 Dimina 原生模块。请使用包含 Dimina SDK 的自定义原生构建，不能使用 Expo Go。",
  "initialize-failed": "Dimina 初始化失败，请检查自定义原生构建中的 SDK 配置。",
  "install-failed": "安装失败。未请求启动，不会自动卸载已有小程序。",
  "metadata-mismatch": "安装返回的 AppID 或版本与二维码不符，未请求启动。",
  "open-failed": "未能接受启动请求。请检查原生构建后重新扫码。",
} as const;

export type CompanionErrorCode = keyof typeof errorMessages;

export class CompanionTransferError extends Error {
  constructor(readonly code: CompanionErrorCode) {
    super(errorMessages[code]);
    this.name = "CompanionTransferError";
  }
}

export function getCompanionErrorMessage(error: unknown): string {
  return error instanceof CompanionTransferError
    ? errorMessages[error.code]
    : "操作失败，请重试。";
}

export function parseCompanionQr(text: string): DevicePreviewTicket {
  try {
    return parseDevicePreviewQr(text);
  } catch {
    throw new CompanionTransferError("invalid-ticket");
  }
}

export function getAbsoluteLocalFilePath(uri: string): string {
  try {
    if (!uri.startsWith("file:///") || /[?#\s\\\u0000-\u001f\u007f]/.test(uri)) {
      throw new Error();
    }
    const parsedUri = new URL(uri);
    if (
      parsedUri.protocol !== "file:" || parsedUri.host !== "" ||
      parsedUri.username !== "" || parsedUri.password !== "" ||
      parsedUri.search !== "" || parsedUri.hash !== "" || parsedUri.href !== uri
    ) {
      throw new Error();
    }
    const absolutePath = decodeURIComponent(parsedUri.pathname);
    if (
      !absolutePath.startsWith("/") || absolutePath.startsWith("//") ||
      /[\\\u0000-\u001f\u007f]/.test(absolutePath) ||
      absolutePath.split("/").some((segment) => segment === "." || segment === "..")
    ) {
      throw new Error();
    }
    return absolutePath;
  } catch {
    throw new CompanionTransferError("invalid-file-path");
  }
}

export interface PackageStreamReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<unknown>;
  releaseLock(): void;
}

export interface PackageResponse {
  status: number;
  redirected: boolean;
  url: string;
  headers: { get(name: string): string | null };
  body: { getReader(): PackageStreamReader } | null;
}

export interface PackageRequestOptions {
  method: "GET";
  redirect: "error";
  credentials: "omit";
  headers: Record<string, string>;
  signal: AbortSignal;
}

export interface TemporaryZipFile {
  readonly uri: string;
  open(): void;
  writeBytes(bytes: Uint8Array): Promise<void>;
  close(): void;
  delete(): void;
}

// Keep this boundary free of React Native and Expo so root Node tests need no native dependencies.
export interface CompanionDimina {
  initialize(options: { debugMode: false }): Promise<void>;
  installMiniProgram(appId: string, absolutePackagePath: string): Promise<unknown>;
  openMiniProgram(options: { appId: string; versionCode: number }): Promise<boolean>;
}

export interface CompanionHasher {
  update(bytes: Uint8Array): void;
  digestHex(): string;
  destroy(): void;
}

export interface CompanionTransferDependencies {
  fetch(url: string, options: PackageRequestOptions): Promise<PackageResponse>;
  createTemporaryZip(): TemporaryZipFile;
  createHasher(): CompanionHasher;
  loadDimina(): Promise<CompanionDimina>;
  isForeground(): boolean;
  now?(): number;
}

export type CompanionTransferStage = "downloading" | "verifying" | "initializing" | "installing" | "opening";

export interface CompanionTransferProgress {
  stage: CompanionTransferStage;
  receivedBytes: number;
  totalBytes: number;
  cancellable: boolean;
}

export type CompanionTransferResult =
  | { status: "launch-accepted" }
  | { status: "installed-not-opened" };

function checkTicket(value: unknown, now: number): DevicePreviewTicket {
  if (value && typeof value === "object" && "expiresAt" in value &&
      typeof value.expiresAt === "number" && value.expiresAt <= now) {
    throw new CompanionTransferError("expired");
  }
  try {
    return validateDevicePreviewTicket(value, now);
  } catch {
    throw new CompanionTransferError("invalid-ticket");
  }
}

function checkResponse(response: PackageResponse, expectedUrl: string, ticket: DevicePreviewTicket): void {
  const contentLength = response.headers.get("content-length")?.trim() ?? "";
  const contentEncoding = response.headers.get("content-encoding");
  if (
    response.status !== 200 || response.redirected || response.url !== expectedUrl ||
    response.headers.get("content-type")?.trim().toLowerCase() !== "application/zip" ||
    !/^[1-9]\d*$/.test(contentLength) || Number(contentLength) !== ticket.bytes ||
    (contentEncoding !== null && contentEncoding.trim().toLowerCase() !== "identity")
  ) {
    throw new CompanionTransferError("invalid-response");
  }
}

export async function transferAndLaunchPreview(
  value: unknown,
  dependencies: CompanionTransferDependencies,
  options: {
    signal: AbortSignal;
    onProgress?(progress: CompanionTransferProgress): void;
  },
): Promise<CompanionTransferResult> {
  const now = dependencies.now ?? Date.now;
  const ticket = checkTicket(value, now());
  const startedAt = now();
  const deadline = Math.min(startedAt + MAX_TRANSFER_DURATION_MS, ticket.expiresAt);
  const controller = new AbortController();
  let abortCode: CompanionErrorCode = "cancelled";
  let failureCode: CompanionErrorCode = "download-failed";
  let reader: PackageStreamReader | undefined;
  let temporaryZip: TemporaryZipFile | undefined;
  let hasher: CompanionHasher | undefined;
  let receivedBytes = 0;
  let installationStarted = false;

  const cancelReader = () => {
    // A pending read must also settle when cancellation happens between native stream events.
    try { void reader?.cancel().catch(() => {}); } catch { /* Already closed. */ }
  };
  const abortFromCaller = () => {
    abortCode = dependencies.isForeground() ? "cancelled" : "background";
    controller.abort();
  };
  options.signal.addEventListener("abort", abortFromCaller);
  controller.signal.addEventListener("abort", cancelReader);
  if (options.signal.aborted) abortFromCaller();
  const timeout = setTimeout(() => {
    abortCode = deadline === ticket.expiresAt ? "expired" : "timeout";
    controller.abort();
  }, Math.max(0, deadline - now()));

  const checkActive = () => {
    if (controller.signal.aborted) throw new CompanionTransferError(abortCode);
    if (!dependencies.isForeground()) throw new CompanionTransferError("background");
    if (now() >= ticket.expiresAt) throw new CompanionTransferError("expired");
    if (now() >= deadline) throw new CompanionTransferError("timeout");
  };
  const reportProgress = (stage: CompanionTransferStage) => {
    options.onProgress?.({
      stage, receivedBytes, totalBytes: ticket.bytes,
      cancellable: stage !== "installing" && stage !== "opening",
    });
  };
  const canOpenInstalledPackage = () => {
    try { checkActive(); return true; } catch { return false; }
  };

  try {
    checkActive();
    const packageUrl = getDevicePackageUrl(ticket);
    reportProgress("downloading");
    checkActive();
    const response = await dependencies.fetch(packageUrl, {
      method: "GET", redirect: "error", credentials: "omit",
      headers: { Accept: "application/zip", "Accept-Encoding": "identity" },
      signal: controller.signal,
    });
    reader = response.body?.getReader();
    checkActive();
    checkResponse(response, packageUrl, ticket);
    if (!reader) throw new CompanionTransferError("invalid-response");

    failureCode = "file-failed";
    temporaryZip = dependencies.createTemporaryZip();
    const absolutePackagePath = getAbsoluteLocalFilePath(temporaryZip.uri);
    temporaryZip.open();
    hasher = dependencies.createHasher();
    while (true) {
      checkActive();
      failureCode = "download-failed";
      const chunk = await reader.read();
      checkActive();
      if (chunk.done) break;
      if (!(chunk.value instanceof Uint8Array)) throw new CompanionTransferError("invalid-response");
      const nextByteCount = receivedBytes + chunk.value.byteLength;
      if (nextByteCount > ticket.bytes || nextByteCount > MAX_DEVICE_PACKAGE_BYTES) {
        throw new CompanionTransferError("invalid-length");
      }
      hasher.update(chunk.value);
      failureCode = "file-failed";
      await temporaryZip.writeBytes(chunk.value);
      receivedBytes = nextByteCount;
      checkActive();
      reportProgress("downloading");
    }

    reportProgress("verifying");
    checkActive();
    if (receivedBytes !== ticket.bytes) throw new CompanionTransferError("invalid-length");
    if (hasher.digestHex() !== ticket.sha256) throw new CompanionTransferError("invalid-hash");
    failureCode = "file-failed";
    temporaryZip.close();
    checkActive();

    reportProgress("initializing");
    checkActive();
    failureCode = "native-unavailable";
    const dimina = await dependencies.loadDimina();
    checkActive();
    failureCode = "initialize-failed";
    await dimina.initialize({ debugMode: false });
    checkActive();
    checkTicket(ticket, now());
    reportProgress("installing");
    checkActive();
    failureCode = "install-failed";
    // The SDK has no cancellation API. Keep the ZIP until installation resolves, even in background.
    installationStarted = true;
    const metadata = await dimina.installMiniProgram(ticket.appId, absolutePackagePath);
    if (!metadata || typeof metadata !== "object" ||
        !("appId" in metadata) || metadata.appId !== ticket.appId ||
        !("versionCode" in metadata) || metadata.versionCode !== ticket.versionCode) {
      throw new CompanionTransferError("metadata-mismatch");
    }
    if (!canOpenInstalledPackage()) return { status: "installed-not-opened" };
    reportProgress("opening");
    if (!canOpenInstalledPackage()) return { status: "installed-not-opened" };
    failureCode = "open-failed";
    const accepted = await dimina.openMiniProgram({ appId: ticket.appId, versionCode: ticket.versionCode });
    if (accepted !== true) throw new CompanionTransferError("open-failed");
    return { status: "launch-accepted" };
  } catch (error) {
    if (error instanceof CompanionTransferError) throw error;
    if (!installationStarted) checkActive();
    // Never expose native/network error messages: they can contain the ticket-bearing URL.
    throw new CompanionTransferError(failureCode);
  } finally {
    clearTimeout(timeout);
    options.signal.removeEventListener("abort", abortFromCaller);
    controller.signal.removeEventListener("abort", cancelReader);
    controller.abort();
    try { await reader?.cancel(); } catch { /* Preserve the original outcome. */ }
    try { reader?.releaseLock(); } catch { /* Preserve the original outcome. */ }
    try { temporaryZip?.close(); } catch { /* Still attempt deletion. */ }
    try { temporaryZip?.delete(); } catch { /* Only this attempt's private cache ZIP is touched. */ }
    try { hasher?.destroy(); } catch { /* Preserve the original outcome. */ }
  }
}
