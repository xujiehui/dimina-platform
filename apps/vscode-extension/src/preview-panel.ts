import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import type { ToolPreviewSession } from "@dimina-studio/contracts/tool-service";
import { parsePreviewConsoleBatch, type PreviewConsoleEntry } from "../../../packages/contracts/src/preview-console.js";
import { parseInspectorSnapshot, type InspectorCommand, type InspectorSnapshot } from "../../../packages/contracts/src/preview-inspector.js";

export interface PreviewSurface {
  webview: vscode.Webview;
  onDidDispose: vscode.Event<void>;
  reveal(viewColumn?: vscode.ViewColumn, preserveFocus?: boolean): void;
  dispose(): void;
}

export interface PreviewPanelHandlers {
  onBuild: () => void;
  onReload: () => void;
  onAutomaticChange: (enabled: boolean) => void;
  onShowDebugger: () => void;
  onConsoleEntries: (entries: readonly PreviewConsoleEntry[], session: ToolPreviewSession) => void;
  onInspectorSnapshot?: (snapshot: InspectorSnapshot) => void;
  onSessionReady?: (session: ToolPreviewSession) => void;
  onReleaseSession: (sessionId: string) => Promise<void>;
  onDispose: () => void;
}

export class PreviewPanel {
  readonly panel: PreviewSurface;
  private readonly nonce = randomBytes(24).toString("hex");
  private currentSession?: ToolPreviewSession;
  private pendingSession?: ToolPreviewSession;
  private releasingSessions: Promise<void> = Promise.resolve();
  private disposed = false;
  private ready = false;
  private consoleIntervalStart = 0;
  private consoleEntryCount = 0;
  private inspectorIntervalStart = 0;
  private inspectorSnapshotCount = 0;
  private state: { kind: "state"; state: "idle" | "building" | "ready" | "error"; message: string; automatic: boolean };

  constructor(projectName: string, private readonly handlers: PreviewPanelHandlers, surface?: PreviewSurface) {
    this.state = { kind: "state", state: "idle", message: `${projectName} \u00b7 \u6b63\u5728\u7f16\u8bd1\u9996\u5e27`, automatic: true };
    this.panel = surface ?? vscode.window.createWebviewPanel("dimina.previewSimulator", "Dimina \u6a21\u62df\u5668", {
      viewColumn: vscode.ViewColumn.Beside, preserveFocus: true,
    }, { enableScripts: true, enableCommandUris: false, localResourceRoots: [], retainContextWhenHidden: true });
    this.panel.webview.html = renderSimulatorHtml(this.nonce);
    const messageSubscription = this.panel.webview.onDidReceiveMessage((message: unknown) => {
      if (this.disposed || !message || typeof message !== "object" || !("nonce" in message) || message.nonce !== this.nonce || !("operation" in message)) return;
      const operation = message.operation;
      if (operation === "ui.ready" && Object.keys(message).length === 2 && !this.ready) {
        this.ready = true;
        void this.panel.webview.postMessage({ ...this.state, nonce: this.nonce });
        if (this.pendingSession) void this.panel.webview.postMessage({ kind: "session", nonce: this.nonce, session: this.pendingSession });
      }
      if (operation === "build" && Object.keys(message).length === 2) handlers.onBuild();
      if (operation === "reload" && Object.keys(message).length === 2) handlers.onReload();
      if (operation === "debugger" && Object.keys(message).length === 2) handlers.onShowDebugger();
      if (operation === "automatic" && Object.keys(message).length === 3 && "enabled" in message && typeof message.enabled === "boolean") handlers.onAutomaticChange(message.enabled);
      if (operation === "runtime.inspector" && Object.keys(message).length === 5 && "sessionId" in message && "buildId" in message && "snapshot" in message &&
          this.currentSession && message.sessionId === this.currentSession.sessionId && message.buildId === this.currentSession.buildId) {
        if (Date.now() - this.inspectorIntervalStart >= 1_000) { this.inspectorIntervalStart = Date.now(); this.inspectorSnapshotCount = 0; }
        if (++this.inspectorSnapshotCount > 10) return;
        const snapshot = parseInspectorSnapshot(message.snapshot);
        if (snapshot) handlers.onInspectorSnapshot?.(snapshot);
      }
      if (operation === "runtime.console" && Object.keys(message).length === 5 && "sessionId" in message && "buildId" in message && "entries" in message) {
        const session = [this.currentSession, this.pendingSession].find((candidate) => candidate &&
          candidate.sessionId === message.sessionId && candidate.buildId === message.buildId);
        const entries = parsePreviewConsoleBatch(message.entries);
        if (!session || !entries) return;
        if (Date.now() - this.consoleIntervalStart >= 1_000) { this.consoleIntervalStart = Date.now(); this.consoleEntryCount = 0; }
        this.consoleEntryCount += entries.length;
        if (this.consoleEntryCount <= 200) handlers.onConsoleEntries(entries, session);
      }
      if ((operation === "runtime.ready" || operation === "runtime.error") && Object.keys(message).length === 3 &&
          this.pendingSession && "sessionId" in message && message.sessionId === this.pendingSession.sessionId) {
        const pendingSession = this.pendingSession;
        this.pendingSession = undefined;
        if (operation === "runtime.ready") {
          void this.panel.webview.postMessage({ kind: "commit", nonce: this.nonce, sessionId: pendingSession.sessionId });
          if (this.currentSession) this.releaseSession(this.currentSession.sessionId);
          this.currentSession = pendingSession;
          handlers.onSessionReady?.(pendingSession);
          this.update("ready", this.state.automatic ? "\u5b9e\u65f6\u9884\u89c8 \u00b7 \u4fdd\u5b58\u540e\u81ea\u52a8\u5237\u65b0" : "\u9884\u89c8\u5df2\u5c31\u7eea \u00b7 \u81ea\u52a8\u7f16\u8bd1\u5df2\u6682\u505c", this.state.automatic);
        } else this.releaseSession(pendingSession.sessionId);
      }
    });
    this.panel.onDidDispose(() => {
      this.disposed = true;
      messageSubscription.dispose();
      if (this.currentSession) this.releaseSession(this.currentSession.sessionId);
      if (this.pendingSession) this.releaseSession(this.pendingSession.sessionId);
      this.currentSession = undefined;
      this.pendingSession = undefined;
      handlers.onDispose();
    });
  }

  update(state: "idle" | "building" | "ready" | "error", message: string, automatic: boolean): void {
    this.state = { kind: "state", state, message, automatic };
    if (!this.disposed && this.ready) void this.panel.webview.postMessage({ ...this.state, nonce: this.nonce });
  }

  showSession(session: ToolPreviewSession): void {
    if (this.disposed) { this.releaseSession(session.sessionId); return; }
    void this.invalidatePending().catch(() => undefined);
    this.pendingSession = session;
    if (this.ready) void this.panel.webview.postMessage({ kind: "session", nonce: this.nonce, session });
  }

  invalidatePending(): Promise<void> {
    if (this.pendingSession) {
      const sessionId = this.pendingSession.sessionId;
      this.pendingSession = undefined;
      this.releaseSession(sessionId);
      if (this.ready && !this.disposed) void this.panel.webview.postMessage({ kind: "invalidate", nonce: this.nonce, sessionId });
    }
    return this.releasingSessions;
  }

  private releaseSession(sessionId: string): void {
    // A new listener needs a free slot, including when the old frame has just committed.
    this.releasingSessions = Promise.all([this.releasingSessions, this.handlers.onReleaseSession(sessionId)]).then(() => undefined);
    void this.releasingSessions.catch(() => undefined);
  }

  reveal(): void { this.panel.reveal(undefined, true); }
  dispose(): void { this.panel.dispose(); }

  inspect(command: InspectorCommand): void {
    if (this.disposed || !this.ready || !this.currentSession) return;
    void this.panel.webview.postMessage({ kind: "inspect", nonce: this.nonce,
      sessionId: this.currentSession.sessionId, buildId: this.currentSession.buildId, command });
  }
}

declare function acquireVsCodeApi(): { postMessage: (message: unknown) => void };

function runSimulator(nonce: string, validateSnapshot: typeof parseInspectorSnapshot): void {
  const editor = acquireVsCodeApi();
  const element = <ElementType extends HTMLElement>(identifier: string) => document.getElementById(identifier) as ElementType;
  const viewport = element("viewport");
  const device = element<HTMLSelectElement>("device");
  const zoom = element<HTMLSelectElement>("zoom");
  const automatic = element<HTMLInputElement>("automatic");
  const status = element("status");
  const statusText = element("status-text");
  const stage = element("stage");
  const frameStack = element("frames");
  const placeholder = element("placeholder");
  const timestamp = element("timestamp");
  let visibleFrame: HTMLIFrameElement | undefined;
  let visibleSession: { sessionId: string; buildId: string; url: string } | undefined;
  let loadingFrame: HTMLIFrameElement | undefined;
  let loadingSession: { sessionId: string; buildId: string; url: string } | undefined;
  let loadingReady = false;
  let loadTimer: ReturnType<typeof setTimeout> | undefined;
  let lastBuildId: string | undefined;
  let consoleIntervalStart = 0;
  let consoleEntryCount = 0;
  let inspectorIntervalStart = 0;
  let inspectorSnapshotCount = 0;

  function post(operation: string, details: object = {}): void { editor.postMessage({ nonce, operation, ...details }); }
  function setStatus(state: string, message: string): void {
    status.dataset.state = state;
    statusText.textContent = message;
    document.body.dataset.previewState = state;
  }
  function resizeDevice(): void {
    const [deviceWidth, deviceHeight] = device.value.split("x").map(Number);
    const viewportStyle = getComputedStyle(viewport);
    const stageStyle = getComputedStyle(stage);
    const horizontalBorderWidth = parseFloat(viewportStyle.borderLeftWidth) + parseFloat(viewportStyle.borderRightWidth);
    const verticalBorderHeight = parseFloat(viewportStyle.borderTopWidth) + parseFloat(viewportStyle.borderBottomWidth);
    const deviceFrameWidth = deviceWidth + horizontalBorderWidth;
    const deviceFrameHeight = deviceHeight + element("phone-bar").offsetHeight + element("phone-home").offsetHeight + verticalBorderHeight;
    const availableWidth = Math.max(1, stage.clientWidth - parseFloat(stageStyle.paddingLeft) - parseFloat(stageStyle.paddingRight));
    const availableHeight = Math.max(1, stage.clientHeight - parseFloat(stageStyle.paddingTop) - parseFloat(stageStyle.paddingBottom));
    const fitScale = Math.min(1, availableWidth / deviceFrameWidth, availableHeight / deviceFrameHeight);
    const scale = zoom.value === "fit" ? fitScale : Number(zoom.value);
    viewport.style.width = `${deviceFrameWidth}px`;
    viewport.style.height = `${deviceFrameHeight}px`;
    viewport.style.transform = `scale(${scale})`;
    viewport.dataset.device = device.value;
    element("device-space").style.width = `${deviceFrameWidth * scale}px`;
    element("device-space").style.height = `${deviceFrameHeight * scale}px`;
    frameStack.style.height = `${deviceHeight}px`;
    element("resolution").textContent = `${deviceWidth} \u00d7 ${deviceHeight} \u00b7 ${Math.round(scale * 100)}%`;
  }
  function rejectLoading(message: string): void {
    if (loadTimer) clearTimeout(loadTimer);
    loadingFrame?.remove();
    loadingFrame = undefined;
    if (loadingSession) post("runtime.error", { sessionId: loadingSession.sessionId });
    loadingSession = undefined;
    setStatus("error", message);
  }
  element("build").addEventListener("click", () => post("build"));
  element("reload").addEventListener("click", () => post("reload"));
  element("debugger").addEventListener("click", () => post("debugger"));
  automatic.addEventListener("change", () => post("automatic", { enabled: automatic.checked }));
  device.addEventListener("change", resizeDevice);
  zoom.addEventListener("change", resizeDevice);
  new ResizeObserver(resizeDevice).observe(stage);
  window.addEventListener("message", (event: MessageEvent) => {
    if (visibleSession && event.source === visibleFrame?.contentWindow && event.origin === new URL(visibleSession.url).origin &&
        event.data?.kind === "dimina.preview.inspector" && event.data.sessionId === visibleSession.sessionId && event.data.buildId === visibleSession.buildId) {
      if (Date.now() - inspectorIntervalStart >= 1_000) { inspectorIntervalStart = Date.now(); inspectorSnapshotCount = 0; }
      if (++inspectorSnapshotCount > 10) return;
      const snapshot = validateSnapshot(event.data.snapshot);
      if (snapshot) post("runtime.inspector", { sessionId: visibleSession.sessionId, buildId: visibleSession.buildId, snapshot });
      return;
    }
    const consoleSession = event.source === loadingFrame?.contentWindow ? loadingSession
      : event.source === visibleFrame?.contentWindow ? visibleSession : undefined;
    const consoleMessage = event.data;
    if (consoleSession && event.origin === new URL(consoleSession.url).origin && consoleMessage?.kind === "dimina.preview.console") {
      if (consoleMessage.sessionId !== consoleSession.sessionId || consoleMessage.buildId !== consoleSession.buildId ||
          !Array.isArray(consoleMessage.entries) || !consoleMessage.entries.length || consoleMessage.entries.length > 20) return;
      const entries: PreviewConsoleEntry[] = [];
      for (const entry of consoleMessage.entries) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).length !== 4 ||
            !["log", "info", "warn", "error", "debug"].includes(entry.level) || !["service", "render", "host"].includes(entry.source) ||
            typeof entry.text !== "string" || entry.text.length > 4_000 || typeof entry.timestamp !== "number" ||
            !Number.isFinite(entry.timestamp) || entry.timestamp < 0 || entry.timestamp > 8_640_000_000_000_000) return;
        // Project only bounded fields before crossing into the extension host's IPC channel.
        entries.push({ level: entry.level, source: entry.source, text: entry.text, timestamp: entry.timestamp });
      }
      if (Date.now() - consoleIntervalStart >= 1_000) { consoleIntervalStart = Date.now(); consoleEntryCount = 0; }
      consoleEntryCount += entries.length;
      if (consoleEntryCount <= 200) post("runtime.console", { sessionId: consoleSession.sessionId, buildId: consoleSession.buildId, entries });
      return;
    }
    if (event.source === loadingFrame?.contentWindow && loadingSession) {
      const message = event.data;
      if (event.origin !== new URL(loadingSession.url).origin || !message || message.kind !== "dimina.preview.runtime" ||
          message.sessionId !== loadingSession.sessionId || message.buildId !== loadingSession.buildId) return;
      // Once rendered, only editor commit/invalidate may tear down this candidate.
      if (loadingReady) return;
      if (message.state === "error") {
        rejectLoading(`\u8fd0\u884c\u5931\u8d25\uff0c\u4fdd\u7559\u4e0a\u6b21\u753b\u9762\uff1a${String(message.message ?? "").slice(0, 300)}`);
      } else if (message.state === "ready") {
        loadingReady = true;
        if (loadTimer) clearTimeout(loadTimer);
        // Only the extension can commit: a newer build may have revoked this frame.
        post("runtime.ready", { sessionId: loadingSession.sessionId });
      }
      return;
    }
    // The editor source differs across Webview versions. The private nonce authenticates chrome updates.
    const message = event.data;
    if (!message || typeof message !== "object" || message.nonce !== nonce) return;
    if (message.kind === "inspect" && visibleSession && message.sessionId === visibleSession.sessionId && message.buildId === visibleSession.buildId) {
      visibleFrame?.contentWindow?.postMessage({ kind: "dimina.preview.inspect", sessionId: visibleSession.sessionId,
        buildId: visibleSession.buildId, command: message.command }, new URL(visibleSession.url).origin);
    }
    if (message.kind === "invalidate" && loadingSession?.sessionId === message.sessionId) {
      if (loadTimer) clearTimeout(loadTimer);
      loadingFrame?.remove();
      loadingFrame = undefined;
      loadingSession = undefined;
    }
    if (message.kind === "commit" && loadingFrame && loadingSession && loadingSession.sessionId === message.sessionId) {
      if (loadTimer) clearTimeout(loadTimer);
      visibleFrame?.remove();
      visibleFrame = loadingFrame;
      visibleSession = loadingSession;
      loadingFrame = undefined;
      visibleFrame.classList.add("visible");
      visibleFrame.setAttribute("aria-hidden", "false");
      placeholder.hidden = true;
      lastBuildId = loadingSession.buildId;
      document.body.dataset.buildId = lastBuildId;
      document.body.dataset.sessionId = loadingSession.sessionId;
      timestamp.textContent = `\u66f4\u65b0\u4e8e ${new Date().toLocaleTimeString()}`;
      timestamp.title = `Build ${lastBuildId}`;
      setStatus("ready", automatic.checked ? "\u5b9e\u65f6\u9884\u89c8 \u00b7 \u4fdd\u5b58\u540e\u81ea\u52a8\u5237\u65b0" : "\u9884\u89c8\u5df2\u5c31\u7eea \u00b7 \u81ea\u52a8\u7f16\u8bd1\u5df2\u6682\u505c");
      loadingSession = undefined;
    }
    if (message.kind === "state") {
      automatic.checked = message.automatic;
      setStatus(message.state, message.message);
    }
    if (message.kind === "session") {
      const session = message.session;
      if (!session || typeof session.url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/index\.html$/.test(session.url)) return;
      if (loadingSession) rejectLoading("\u6b63\u5728\u88c5\u8f7d\u6700\u65b0\u6784\u5efa");
      loadingSession = session;
      loadingReady = false;
      loadingFrame = document.createElement("iframe");
      loadingFrame.title = "Dimina isolated miniapp runtime";
      loadingFrame.setAttribute("sandbox", "allow-scripts allow-same-origin");
      loadingFrame.setAttribute("referrerpolicy", "no-referrer");
      loadingFrame.setAttribute("allow", "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; usb 'none'; serial 'none'; bluetooth 'none'");
      loadingFrame.setAttribute("aria-hidden", "true");
      loadingFrame.src = session.url;
      frameStack.append(loadingFrame);
      setStatus("building", "\u6b63\u5728\u88c5\u8f7d\u6700\u65b0\u753b\u9762\u2026");
      loadTimer = setTimeout(() => rejectLoading("\u9884\u89c8\u88c5\u8f7d\u8d85\u65f6\uff0c\u8bf7\u91cd\u8f7d\u6216\u67e5\u770b Dimina \u65e5\u5fd7"), 35_000);
    }
  });
  resizeDevice();
  post("ui.ready");
}

export function renderSimulatorHtml(nonce: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-src http://127.0.0.1:*; img-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<style nonce="${nonce}">
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; overflow: hidden; }
body {
  --simulator-accent: #07a85a;
  --simulator-border: var(--vscode-panel-border, #e5e5e5);
  --simulator-muted: var(--vscode-descriptionForeground, #767676);
  font: 12px var(--vscode-font-family, system-ui, sans-serif);
  color: var(--vscode-foreground, #333);
  background: var(--vscode-editor-background, #fff);
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr) auto;
}
button, select, input { font: inherit; }
button, select { color: inherit; }
button { cursor: pointer; }
button:focus-visible, select:focus-visible, input:focus-visible {
  outline: 1px solid var(--vscode-focusBorder, #07a85a);
  outline-offset: 2px;
}
svg { display: block; flex-shrink: 0; }
.simulator-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 38px;
  padding: 4px 10px;
  border-bottom: 1px solid var(--simulator-border);
  background: var(--vscode-editor-background, #fff);
}
.device-control { display: flex; align-items: center; flex: 1; min-width: 0; gap: 6px; }
.device-control > svg { color: var(--simulator-muted); }
select {
  height: 28px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: 3px;
  background: transparent;
  cursor: pointer;
}
select:hover, .icon-button:hover { background: var(--vscode-toolbar-hoverBackground, #eeeeee); }
select:focus { border-color: var(--vscode-focusBorder, #07a85a); }
select option { color: var(--vscode-dropdown-foreground, #333); background: var(--vscode-dropdown-background, #fff); }
#device { width: 100%; min-width: 0; max-width: 210px; }
#zoom { width: 88px; }
.toolbar-divider { width: 1px; height: 16px; background: var(--simulator-border); }
.icon-button {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 3px;
  background: transparent;
}
.icon-button:active, .compile-button:active { transform: translateY(1px); }
.compile-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 34px;
  padding: 3px 10px;
  border-bottom: 1px solid var(--simulator-border);
}
.automatic { display: flex; align-items: center; gap: 6px; min-height: 26px; color: var(--simulator-muted); cursor: pointer; }
#automatic { margin: 0; width: 13px; height: 13px; accent-color: var(--simulator-accent); cursor: pointer; }
.compile-button {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 26px;
  padding: 0 10px;
  border: 1px solid var(--vscode-button-border, transparent);
  border-radius: 3px;
  background: var(--simulator-accent);
  color: #fff;
}
.compile-button:hover { background: #07944f; }
#stage {
  display: flex;
  align-items: flex-start;
  min-height: 0;
  min-width: 0;
  padding: 20px 18px;
  overflow: auto;
  background: var(--vscode-sideBar-background, #f4f4f4);
}
#device-space { position: relative; flex-shrink: 0; margin: 0 auto; }
#viewport {
  position: absolute;
  inset: 0 auto auto 0;
  transform-origin: top left;
  border: 1px solid #d8d8d8;
  border-radius: 28px;
  overflow: hidden;
  background: #fff;
  color: #252525;
  box-shadow: 0 6px 20px #00000026;
}
.phone-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 38px;
  padding: 0 14px;
  background: #fff;
  font: 600 12px system-ui, sans-serif;
}
.phone-indicators { display: flex; align-items: center; gap: 5px; }
#viewport[data-device="390x844"] .phone-bar { position: relative; }
#viewport[data-device="390x844"] .phone-bar::after { content: ""; position: absolute; top: 0; left: 50%; width: 43%; height: 23px; transform: translateX(-50%); border-radius: 0 0 14px 14px; background: #171717; }
#phone-home { height: 24px; display: grid; place-items: center; background: #fff; }
#phone-home::after { content: ""; width: 30%; height: 4px; border-radius: 4px; background: #262626; }
#frames { position: relative; width: 100%; background: #fff; }
iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; opacity: 0; pointer-events: none; background: #fff; }
iframe.visible { opacity: 1; pointer-events: auto; }
#placeholder { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: 12px; padding: 28px; text-align: center; color: #969696; line-height: 1.8; }
#placeholder[hidden] { display: none; }
.placeholder-icon { color: #b6b6b6; margin-bottom: 2px; }
#placeholder strong { color: #595959; font-size: 14px; font-weight: 500; }
#placeholder p { margin: 0; font-size: 12px; }
footer { min-width: 0; border-top: 1px solid var(--simulator-border); background: var(--vscode-editor-background, #fff); }
#status { display: flex; align-items: flex-start; gap: 7px; min-height: 27px; padding: 6px 10px 4px; color: var(--simulator-muted); }
#status::before { content: ""; width: 6px; height: 6px; margin-top: 5px; border-radius: 50%; background: var(--simulator-muted); flex-shrink: 0; }
#status[data-state=ready]::before { background: var(--simulator-accent); }
#status[data-state=error] { color: var(--vscode-errorForeground, #c93f36); }
#status[data-state=error]::before { background: currentColor; }
#status[data-state=building]::before { background: var(--simulator-accent); animation: pulse 1s infinite; }
#status-text { min-width: 0; font-size: 11px; line-height: 16px; overflow-wrap: anywhere; }
.preview-metadata { display: flex; align-items: center; gap: 10px; min-height: 25px; padding: 2px 10px 6px; color: var(--simulator-muted); font-size: 11px; }
#resolution { white-space: nowrap; font-variant-numeric: tabular-nums; }
#timestamp { margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.runtime-note { flex-shrink: 0; padding-left: 9px; border-left: 1px solid var(--simulator-border); cursor: help; }
body.vscode-high-contrast #viewport, body.vscode-high-contrast-light #viewport { border-color: var(--vscode-contrastBorder, #767676); }
body.vscode-high-contrast button, body.vscode-high-contrast select, body.vscode-high-contrast-light button, body.vscode-high-contrast-light select { border-color: var(--vscode-contrastBorder, #767676); }
@keyframes pulse { 50% { opacity: .35; } }
@media (max-width: 320px) {
  .simulator-toolbar, .compile-toolbar { padding-left: 8px; padding-right: 8px; }
  .device-control { gap: 2px; }
  #zoom { width: 78px; }
  #stage { padding: 14px 10px; }
}
@media (prefers-reduced-motion: reduce) { #status::before { animation: none !important; } }
</style></head>
<body data-preview-state="idle">
  <header class="simulator-toolbar" aria-label="&#x6A21;&#x62DF;&#x5668;&#x5DE5;&#x5177;&#x680F;">
    <label class="device-control" title="&#x5207;&#x6362;&#x6A21;&#x62DF;&#x5668;&#x89C6;&#x53E3;">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="4" y="1.5" width="8" height="13" rx="1.5" stroke="currentColor"/><path d="M7 12.5h2" stroke="currentColor" stroke-linecap="round"/></svg>
      <select id="device" aria-label="&#x6A21;&#x62DF;&#x5668;&#x673A;&#x578B;"><option value="375x667">iPhone SE</option><option value="390x844" selected>iPhone 13</option><option value="414x896">iPhone 11</option></select>
    </label>
    <span class="toolbar-divider" aria-hidden="true"></span>
    <select id="zoom" aria-label="&#x9884;&#x89C8;&#x7F29;&#x653E;" title="&#x9884;&#x89C8;&#x7F29;&#x653E;"><option value="fit">&#x81EA;&#x9002;&#x5E94;</option><option value="0.5">50%</option><option value="0.75">75%</option><option value="1">100%</option></select>
    <span class="toolbar-divider" aria-hidden="true"></span>
    <button id="reload" class="icon-button" aria-label="&#x91CD;&#x8F7D;&#x9884;&#x89C8;" title="&#x91CD;&#x8F7D;&#x9884;&#x89C8;&#xFF08;&#x4E0D;&#x91CD;&#x65B0;&#x7F16;&#x8BD1;&#xFF09;"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M12.5 5.5A5 5 0 1 0 13 9M9.5 5.5h3.5V2" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
    <button id="debugger" class="icon-button" aria-label="&#x6253;&#x5F00;&#x8C03;&#x8BD5;&#x5668;" title="&#x6253;&#x5F00;&#x5E95;&#x90E8;&#x8C03;&#x8BD5;&#x5668;"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1" stroke="currentColor"/><path d="m4 6 2 2-2 2m4 0h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
  </header>
  <div class="compile-toolbar">
    <label class="automatic"><input type="checkbox" id="automatic" checked>&#x4FDD;&#x5B58;&#x81EA;&#x52A8;&#x7F16;&#x8BD1;</label>
    <button id="build" class="compile-button" title="&#x4FDD;&#x5B58;&#x5E76;&#x7F16;&#x8BD1;&#x5F53;&#x524D;&#x5DE5;&#x7A0B;"><svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><path d="M3 1.8 9 6l-6 4.2z"/></svg>&#x7F16;&#x8BD1;</button>
  </div>
  <main id="stage" aria-label="&#x5C0F;&#x7A0B;&#x5E8F;&#x9884;&#x89C8;">
    <div id="device-space">
      <section id="viewport">
        <div id="phone-bar" class="phone-bar" aria-hidden="true">
          <span>9:41</span>
          <div class="phone-indicators">
            <svg width="16" height="12" viewBox="0 0 16 12" fill="currentColor"><rect x="1" y="8" width="2.5" height="3" rx=".5"/><rect x="5" y="6" width="2.5" height="5" rx=".5"/><rect x="9" y="3" width="2.5" height="8" rx=".5"/><rect x="13" y="1" width="2.5" height="10" rx=".5"/></svg>
            <svg width="16" height="12" viewBox="0 0 16 12" fill="none"><path d="M1.5 4a10 10 0 0 1 13 0M4 6.5a6 6 0 0 1 8 0M6.5 9a2.4 2.4 0 0 1 3 0" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11" r=".75" fill="currentColor"/></svg>
            <svg width="24" height="12" viewBox="0 0 24 12" fill="none"><rect x=".5" y="1.5" width="20" height="9" rx="2" stroke="currentColor" opacity=".45"/><rect x="2" y="3" width="17" height="6" rx="1" fill="currentColor"/><path d="M22 4v4" stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity=".45"/></svg>
          </div>
        </div>
        <div id="frames">
          <div id="placeholder">
            <svg class="placeholder-icon" width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true"><rect x="10" y="3" width="16" height="30" rx="3" stroke="currentColor" stroke-width="1.5"/><path d="M16 28.5h4M15 7.5h6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
            <strong>&#x6B63;&#x5728;&#x51C6;&#x5907;&#x9884;&#x89C8;</strong>
            <p>&#x9996;&#x6B21;&#x7F16;&#x8BD1;&#x5B8C;&#x6210;&#x540E;<br>&#x5C06;&#x5728;&#x6B64;&#x663E;&#x793A;&#x5C0F;&#x7A0B;&#x5E8F;</p>
          </div>
        </div>
        <div id="phone-home" aria-hidden="true"></div>
      </section>
    </div>
  </main>
  <footer>
    <div id="status" data-state="idle" role="status" aria-live="polite"><span id="status-text">&#x6B63;&#x5728;&#x51C6;&#x5907;&#x5B9E;&#x65F6;&#x9884;&#x89C8;&#x2026;</span></div>
    <div class="preview-metadata"><span id="resolution"></span><span id="timestamp"></span><span class="runtime-note" title="Web &#x8FD0;&#x884C;&#x65F6;&#xFF1A;&#x4FDD;&#x5B58;&#x540E;&#x91CD;&#x542F;&#x9884;&#x89C8;&#xFF0C;&#x4E0D;&#x4FDD;&#x7559;&#x5185;&#x5B58;&#x72B6;&#x6001;&#xFF1B;&#x975E;&#x771F;&#x673A;&#x73AF;&#x5883;&#xFF0C;&#x539F;&#x751F;&#x80FD;&#x529B;&#x672A;&#x9A8C;&#x8BC1;">Web</span></div>
  </footer>
  <script nonce="${nonce}">(${runSimulator.toString()})(${JSON.stringify(nonce)}, (${parseInspectorSnapshot.toString()}));</script>
</body></html>`;
}
