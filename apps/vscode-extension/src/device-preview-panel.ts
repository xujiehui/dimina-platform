import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { toDataURL } from "qrcode";
import { encodeDevicePreviewTicket, validateDevicePreviewTicket, type DevicePreviewTicket } from "@dimina-studio/contracts/device-preview";

export interface DevicePreviewPanelHandlers {
  onStop: () => void;
  onDispose: () => void;
  onRefresh?: () => void;
}

export async function createDevicePreviewQr(ticket: DevicePreviewTicket): Promise<string> {
  return toDataURL(encodeDevicePreviewTicket(ticket), {
    type: "image/png", errorCorrectionLevel: "M", margin: 4, width: 480,
  });
}

export class DevicePreviewPanel {
  readonly panel: vscode.WebviewPanel;
  private readonly nonce = randomBytes(24).toString("hex");
  private disposed = false;
  private operationRequested = false;

  constructor(projectName: string, ticket: DevicePreviewTicket, qrImage: string, handlers: DevicePreviewPanelHandlers) {
    const checkedTicket = validateDevicePreviewTicket(ticket);
    if (!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(qrImage) || qrImage.length > 2_000_000) {
      throw new Error("The device preview QR image is invalid.");
    }
    this.panel = vscode.window.createWebviewPanel("dimina.devicePreview", "Dimina \u771f\u673a\u9884\u89c8 (LAN)", {
      viewColumn: vscode.ViewColumn.Beside, preserveFocus: false,
    }, { enableScripts: true, enableCommandUris: false, localResourceRoots: [], retainContextWhenHidden: true });
    this.panel.webview.html = renderDevicePreviewHtml(projectName, checkedTicket, qrImage, this.nonce, typeof handlers.onRefresh === "function");
    // This listener belongs only to this panel; no page/window message bridge is accepted.
    const messageSubscription = this.panel.webview.onDidReceiveMessage((message: unknown) => {
      if (this.disposed || this.operationRequested || !message || typeof message !== "object" || Array.isArray(message)) return;
      const properties = Object.getOwnPropertyDescriptors(message);
      if (Reflect.ownKeys(properties).length !== 2 || !Object.hasOwn(properties, "nonce") || !Object.hasOwn(properties, "operation") ||
          !Object.hasOwn(properties.nonce, "value") || !Object.hasOwn(properties.operation, "value") ||
          properties.nonce.value !== this.nonce) return;
      const operationHandler = properties.operation.value === "stop" ? handlers.onStop
        : properties.operation.value === "refresh" ? handlers.onRefresh : undefined;
      if (typeof operationHandler !== "function") return;
      // Stop and refresh both retire this ticket; lock before invoking a possibly reentrant callback.
      this.operationRequested = true;
      operationHandler();
    });
    this.panel.onDidDispose(() => {
      if (this.disposed) return;
      this.disposed = true;
      messageSubscription.dispose();
      handlers.onDispose();
    });
  }

  reveal(): void { if (!this.disposed) this.panel.reveal(vscode.ViewColumn.Beside); }

  dispose(): void { this.panel.dispose(); }
}

declare function acquireVsCodeApi(): { postMessage: (message: unknown) => void };

function runDevicePreview(nonce: string, expiresAt: number): void {
  const editor = acquireVsCodeApi();
  const countdown = document.getElementById("countdown")!;
  const status = document.getElementById("preview-status")!;
  const qrImage = document.getElementById("preview-qr")!;
  const qrPlaceholder = document.getElementById("qr-placeholder")!;
  const expiryTime = document.getElementById("expires-at")!;
  const stopButton = document.getElementById("stop-preview") as HTMLButtonElement;
  const refreshButton = document.getElementById("refresh-preview") as HTMLButtonElement | null;
  let operationRequested = false;
  let expiryTimer: ReturnType<typeof setInterval> | undefined;

  expiryTime.textContent = new Date(expiresAt).toLocaleString(undefined, { hour12: false });

  function clearExpiryTimer(): void {
    if (expiryTimer !== undefined) clearInterval(expiryTimer);
    expiryTimer = undefined;
  }

  function updateExpiry(): void {
    if (operationRequested) return;
    const remainingSeconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1_000));
    if (remainingSeconds === 0) {
      document.body.dataset.state = "expired";
      qrImage.hidden = true;
      qrPlaceholder.hidden = false;
      qrPlaceholder.textContent = "\u4e8c\u7ef4\u7801\u5df2\u8fc7\u671f";
      status.textContent = "\u9884\u89c8\u5df2\u8fc7\u671f\uff0c\u5305\u4e0b\u8f7d\u5df2\u5173\u95ed";
      countdown.textContent = refreshButton
        ? "\u8bf7\u70b9\u51fb\u201c\u91cd\u65b0\u751f\u6210\u201d\u83b7\u53d6\u65b0\u4e8c\u7ef4\u7801\u3002"
        : "\u8bf7\u91cd\u65b0\u8fd0\u884c\u771f\u673a\u9884\u89c8\uff0c\u83b7\u53d6\u65b0\u4e8c\u7ef4\u7801\u3002";
      clearExpiryTimer();
      return;
    }
    const remainingMinutes = Math.floor(remainingSeconds / 60);
    countdown.textContent = `\u6709\u6548\u671f\u5269\u4f59 ${remainingMinutes}:${String(remainingSeconds % 60).padStart(2, "0")}`;
  }

  function requestOperation(operation: "stop" | "refresh"): void {
    if (operationRequested || (operation === "refresh" && !refreshButton)) return;
    operationRequested = true;
    clearExpiryTimer();
    stopButton.disabled = true;
    if (refreshButton) refreshButton.disabled = true;
    qrImage.hidden = true;
    qrPlaceholder.hidden = false;
    if (operation === "refresh") {
      document.body.dataset.state = "refreshing";
      refreshButton!.textContent = "\u6b63\u5728\u91cd\u65b0\u751f\u6210...";
      qrPlaceholder.textContent = "\u65e7\u4e8c\u7ef4\u7801\u5df2\u9690\u85cf";
      status.textContent = "\u6b63\u5728\u91cd\u65b0\u751f\u6210\u9884\u89c8";
      countdown.textContent = "\u6b63\u5728\u64a4\u9500\u65e7\u4e0b\u8f7d\u5165\u53e3\uff0c\u8bf7\u5728\u7f16\u8f91\u5668\u4e2d\u91cd\u65b0\u786e\u8ba4\u9884\u89c8\u3002";
    } else {
      document.body.dataset.state = "stopping";
      stopButton.textContent = "\u6b63\u5728\u505c\u6b62...";
      qrPlaceholder.textContent = "\u4e8c\u7ef4\u7801\u5df2\u9690\u85cf";
      status.textContent = "\u6b63\u5728\u505c\u6b62\u9884\u89c8";
      countdown.textContent = "\u6b63\u5728\u64a4\u9500\u540e\u7eed\u4e0b\u8f7d\uff1b\u624b\u673a\u4e0a\u5df2\u5bfc\u5165\u7684\u5185\u5bb9\u4f1a\u4fdd\u7559\u3002";
    }
    editor.postMessage({ nonce, operation });
  }

  stopButton.addEventListener("click", () => requestOperation("stop"));
  refreshButton?.addEventListener("click", () => requestOperation("refresh"));
  expiryTimer = setInterval(updateExpiry, 1_000);
  updateExpiry();
  window.addEventListener("pagehide", clearExpiryTimer);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

function renderDevicePreviewHtml(projectName: string, ticket: DevicePreviewTicket, qrImage: string, nonce: string, canRefresh: boolean): string {
  const expiry = new Date(ticket.expiresAt).toISOString();
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-src 'none'; connect-src 'none';">
  <title>Dimina \u771f\u673a\u9884\u89c8 (LAN)</title>
  <style nonce="${nonce}">
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body { margin: 0; padding: 24px; color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); line-height: 1.6; }
    main { max-width: 920px; margin: 0 auto; }
    h1 { margin: 0 0 4px; font-size: 24px; font-weight: 600; }
    h2 { margin: 0 0 12px; font-size: 16px; }
    p { margin: 8px 0; }
    .muted { color: var(--vscode-descriptionForeground); }
    .project { overflow-wrap: anywhere; }
    .preview { display: grid; grid-template-columns: minmax(240px, 320px) minmax(0, 1fr); gap: 24px; margin: 24px 0; }
    .card { min-width: 0; padding: 20px; border: 1px solid var(--vscode-panel-border); border-radius: 4px; background: var(--vscode-sideBar-background, var(--vscode-editor-background)); }
    .qr-card { text-align: center; }
    #preview-qr { display: block; width: 100%; max-width: 280px; height: auto; margin: 0 auto 16px; background: #fff; }
    .qr-placeholder { display: grid; place-content: center; width: 100%; max-width: 280px; aspect-ratio: 1; margin: 0 auto 16px; padding: 24px; border: 1px dashed var(--vscode-panel-border); color: var(--vscode-descriptionForeground); background: var(--vscode-editor-background); }
    #preview-status { font-weight: 600; }
    #countdown, time { font-variant-numeric: tabular-nums; }
    dl { display: grid; grid-template-columns: 88px minmax(0, 1fr); gap: 12px 16px; margin: 16px 0 0; }
    dt { color: var(--vscode-descriptionForeground); }
    dd { margin: 0; overflow-wrap: anywhere; font-family: var(--vscode-editor-font-family); }
    ol, ul { padding-left: 24px; }
    li { margin: 8px 0; }
    .notice { margin: 16px 0 0; padding-top: 16px; border-top: 1px solid var(--vscode-panel-border); }
    .warning { margin: 16px 0; padding: 12px 16px; border-left: 4px solid var(--vscode-editorWarning-foreground); background: var(--vscode-textBlockQuote-background); }
    .actions { display: flex; justify-content: center; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
    button { padding: 8px 16px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); font: inherit; cursor: pointer; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
    button:disabled { opacity: .6; cursor: default; }
    summary { cursor: pointer; font-weight: 600; }
    summary:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 4px; }
    body[data-state="expired"] #preview-status { color: var(--vscode-editorWarning-foreground); }
    @media (max-width: 720px) { body { padding: 16px; } .preview { grid-template-columns: 1fr; gap: 16px; } }
  </style>
</head>
<body data-state="available">
  <main>
    <h1>\u771f\u673a\u9884\u89c8 <span class="muted">/ \u5c40\u57df\u7f51 LAN</span></h1>
    <p class="project">\u9879\u76ee\uff1a<strong>${escapeHtml(projectName)}</strong></p>
    <p class="muted">\u4f7f\u7528\u6700\u8fd1\u4e00\u6b21\u6210\u529f\u6784\u5efa\uff1b\u5c1a\u672a\u6784\u5efa\u7684\u6539\u52a8\u4e0d\u4f1a\u51fa\u73b0\u5728\u672c\u6b21\u9884\u89c8\u4e2d\u3002</p>
    <section class="preview" aria-label="\u626b\u7801\u4e0e\u6784\u5efa\u4fe1\u606f">
      <div class="card qr-card">
        <h2>\u626b\u7801\u5bfc\u5165</h2>
        <img id="preview-qr" src="${qrImage}" alt="\u4f7f\u7528\u72ec\u7acb Dimina Preview \u5ba2\u6237\u7aef\u626b\u7801\uff0c\u5728\u624b\u673a\u4e0a\u786e\u8ba4\u4e0b\u8f7d\u672c\u6b21\u6784\u5efa">
        <div id="qr-placeholder" class="qr-placeholder" hidden aria-hidden="true"></div>
        <p id="preview-status" role="status" aria-atomic="true">\u4e8c\u7ef4\u7801\u6709\u6548\uff0c\u5305\u53ef\u4e0b\u8f7d</p>
        <p id="countdown" aria-live="off">\u6b63\u5728\u8ba1\u7b97\u5269\u4f59\u6709\u6548\u671f...</p>
        <p class="muted">\u672c\u5730\u5230\u671f\u65f6\u95f4\uff1a<br><time id="expires-at" datetime="${expiry}">--:--:--</time></p>
        <div class="actions">
          ${canRefresh ? '<button id="refresh-preview" type="button">\u91cd\u65b0\u751f\u6210</button>' : ""}
          <button id="stop-preview" class="secondary" type="button">\u505c\u6b62\u9884\u89c8</button>
        </div>
      </div>
      <div class="card">
        <h2>\u672c\u6b21\u6210\u529f\u6784\u5efa</h2>
        <dl>
          <dt>\u5c40\u57df\u7f51\u5730\u5740</dt><dd>${escapeHtml(ticket.host)}:${ticket.port}</dd>
          <dt>\u5e94\u7528 ID</dt><dd>${escapeHtml(ticket.appId)}</dd>
          <dt>\u7248\u672c\u53f7</dt><dd>${ticket.versionCode}</dd>
          <dt>\u6784\u5efa ID</dt><dd>${escapeHtml(ticket.buildId)}</dd>
          <dt>\u5305\u5927\u5c0f</dt><dd>${ticket.bytes} B</dd>
          <dt>SHA-256 \u6458\u8981</dt><dd>${escapeHtml(ticket.sha256)}</dd>
        </dl>
        <p class="notice">\u4e8c\u7ef4\u7801\u6709\u6548\u4ec5\u8868\u793a\u5305\u53ef\u4e0b\u8f7d\uff0c\u4e0d\u4ee3\u8868\u624b\u673a\u5df2\u8fde\u63a5\u6216\u4e1a\u52a1\u9996\u5c4f\u5df2\u52a0\u8f7d\u3002</p>
      </div>
    </section>
    <section class="card" aria-label="\u626b\u7801\u4e09\u6b65">
      <h2>\u626b\u7801\u4e09\u6b65</h2>
      <ol>
        <li>\u5b89\u88c5\u72ec\u7acb\u7684 <strong>Dimina Preview</strong> \u5ba2\u6237\u7aef\uff08\u4e0d\u662f Expo Go\uff09\u3002Expo Go \u65e0\u6cd5\u5bfc\u5165\u6b64\u9884\u89c8\u5305\u3002</li>
        <li>\u624b\u673a\u4e0e\u7535\u8111\u63a5\u5165<strong>\u540c\u4e00\u53ef\u4fe1\u5c40\u57df\u7f51</strong>\uff08LAN\uff09\uff0c\u786e\u4fdd\u624b\u673a\u53ef\u8bbf\u95ee\u4e0a\u65b9\u5730\u5740\u3002</li>
        <li>\u6253\u5f00 Dimina Preview \u626b\u63cf\u4e8c\u7ef4\u7801\uff0c<strong>\u5728\u624b\u673a\u4e0a\u786e\u8ba4\u4e0b\u8f7d\u4e0e\u5bfc\u5165</strong>\uff0c\u518d\u67e5\u770b\u4e1a\u52a1\u9996\u5c4f\u3002</li>
      </ol>
      <p class="muted">iOS \u76ee\u524d\u5c1a\u65e0\u53ef\u5206\u53d1\u7684 IPA\uff1b\u672c\u9875\u4e0d\u63d0\u4f9b IPA \u4e0b\u8f7d\u3002</p>
    </section>
    <aside class="warning" aria-label="\u5b89\u5168\u4e0e\u4fdd\u7559\u63d0\u793a">
      <p>\u4e0b\u8f7d\u4f7f\u7528\u672a\u52a0\u5bc6 HTTP\u3002\u4e8c\u7ef4\u7801\u6700\u957f\u6709\u6548 <strong>5 \u5206\u949f</strong>\uff0c\u6301\u7801\u8005\u5728\u6709\u6548\u671f\u5185\u53ef\u4e0b\u8f7d\u6b64\u6784\u5efa\uff1b\u53ea\u5728\u53ef\u4fe1\u5c40\u57df\u7f51\u4e2d\u4f7f\u7528\uff0c\u4e0d\u8981\u8f6c\u53d1\u4e8c\u7ef4\u7801\u6216\u622a\u56fe\u3002</p>
      <p>\u505c\u6b62\u9884\u89c8\u3001\u5173\u95ed\u9762\u677f\u6216\u5230\u671f\u53ea\u4f1a\u64a4\u9500\u540e\u7eed\u4e0b\u8f7d\uff0c<strong>\u4e0d\u4f1a\u5378\u8f7d</strong>\u624b\u673a\u4e0a\u5df2\u5b89\u88c5\u7684\u5305\uff1b\u624b\u673a\u4e0a\u5df2\u5bfc\u5165\u7684\u5185\u5bb9\u4f1a\u4fdd\u7559\u3002</p>
    </aside>
    <details class="card">
      <summary>\u626b\u7801\u6216\u4e0b\u8f7d\u5931\u8d25\uff1f\u5c55\u5f00\u6392\u67e5</summary>
      <ul>
        <li><strong>Wi-Fi / AP \u9694\u79bb\uff1a</strong>\u907f\u514d\u8bbf\u5ba2\u7f51\u7edc\uff0c\u68c0\u67e5\u8def\u7531\u5668\u662f\u5426\u7981\u6b62\u8bbe\u5907\u4e92\u8bbf\u3002</li>
        <li><strong>\u9632\u706b\u5899\uff1a</strong>\u68c0\u67e5\u7535\u8111\u9632\u706b\u5899\u662f\u5426\u5141\u8bb8\u5f53\u524d\u5c40\u57df\u7f51\u5730\u5740\u4e0e\u7aef\u53e3\u7684\u5165\u7ad9\u8fde\u63a5\u3002</li>
        <li><strong>VPN / \u4ee3\u7406\uff1a</strong>\u68c0\u67e5\u624b\u673a\u6216\u7535\u8111\u7684\u8def\u7531\u662f\u5426\u7ed5\u8fc7\u5c40\u57df\u7f51\u3002</li>
        <li><strong>\u4e8c\u7ef4\u7801\u8fc7\u671f\uff1a</strong>\u91cd\u65b0\u751f\u6210\u9884\u89c8\u540e\u518d\u626b\u7801\uff0c\u65e7\u4e8c\u7ef4\u7801\u4e0d\u4f1a\u6062\u590d\u3002</li>
      </ul>
    </details>
  </main>
  <script nonce="${nonce}">(${runDevicePreview.toString()})(${JSON.stringify(nonce)}, ${ticket.expiresAt});</script>
</body>
</html>`;
}
