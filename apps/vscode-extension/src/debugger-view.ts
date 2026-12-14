import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import type { BuildEvent } from "@dimina-studio/contracts";
import type { PreviewConsoleEntry } from "../../../packages/contracts/src/preview-console.js";
import { parseInspectorCommand, parseInspectorSnapshot, type InspectorCommand, type InspectorSnapshot } from "../../../packages/contracts/src/preview-inspector.js";
import { createRuntimeDebugState, parseRuntimeDebugCommand, type RuntimeDebugCommand, type RuntimeDebugPanel, type RuntimeDebugState } from "../../../packages/contracts/src/runtime-debug.js";
import { DebuggerStore, type DebuggerChannel, type DebuggerEntry } from "./debugger-store.js";
import { inspectorPanelHtml, inspectorStatusHtml, inspectorStyles, inspectorToolbarHtml, runInspectorWebview } from "./inspector-ui.js";
import { runtimeDebugPanelsHtml, runtimeDebugStatusHtml, runtimeDebugStyles, runtimeDebugTabsHtml, runtimeDebugToolbarHtml, runRuntimeDebugWebview } from "./runtime-debug-ui.js";

interface ChannelUpdate {
  reset: boolean;
  entries: readonly DebuggerEntry[];
  firstSequence: number | null;
  dropped: number;
  total: number;
}

interface DebuggerUpdate {
  kind: "debugger.update";
  nonce: string;
  projectName: string;
  preserveLogs: boolean;
  channels: Record<DebuggerChannel, ChannelUpdate>;
}

interface ChannelCursor { generation: number; sequence: number }

export class DebuggerView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = "dimina.debuggerConsole";
  static readonly containerId = "diminaDebugger";
  public onInspect?: (command: InspectorCommand) => void;
  public onRuntimeCommand?: (command: RuntimeDebugCommand, epoch: number) => void;
  private readonly store = new DebuggerStore();
  private view?: vscode.WebviewView;
  private nonce?: string;
  private viewSubscriptions: vscode.Disposable[] = [];
  private flushTimer?: ReturnType<typeof setTimeout>;
  private cursors?: Record<DebuggerChannel, ChannelCursor>;
  private ready = false;
  private allowReady = true;
  private dirty = true;
  private forceSnapshot = true;
  private posting = false;
  private disposed = false;
  private inspector: InspectorSnapshot | null = null;
  private inspectorDirty = true;
  private inspectorFlushTimer?: ReturnType<typeof setTimeout>;
  private inspectorPosting = false;
  private inspectorEpoch = 0;
  private runtimeState = createRuntimeDebugState();
  private runtimeDirty = true;
  private runtimeFlushTimer?: ReturnType<typeof setTimeout>;
  private runtimePosting = false;

  setProject(projectName: string, projectIdentity?: string): void { this.update(() => this.store.setProject(projectName, projectIdentity)); }
  beginSession(buildId: string): void { this.update(() => this.store.beginSession(buildId)); }
  appendConsole(entries: readonly PreviewConsoleEntry[], identity: { sessionId: string; buildId: string }): void {
    this.update(() => this.store.appendConsole(entries, identity));
  }
  appendBuild(event: BuildEvent): void { this.update(() => this.store.appendBuild(event)); }
  reportError(message: string): void { this.update(() => this.store.reportError(message)); }

  public setInspector(snapshot: InspectorSnapshot | null): void {
    if (this.disposed) return;
    // The shared parser copies and bounds data before it enters this view's cache.
    this.inspector = snapshot === null ? null : parseInspectorSnapshot(snapshot) ?? null;
    this.inspectorDirty = true;
    this.scheduleInspectorFlush();
  }

  public resetInspector(): void { this.inspectorEpoch += 1; this.setInspector(null); }

  public setRuntimeState(state: RuntimeDebugState): void {
    if (this.disposed) return;
    // Runtime producers own the bounded state copy; it never travels with log deltas.
    this.runtimeState = state;
    this.runtimeDirty = true;
    this.scheduleRuntimeFlush();
  }

  async show(): Promise<void> {
    if (this.disposed) return;
    await vscode.commands.executeCommand(`${DebuggerView.viewId}.focus`, { preserveFocus: true });
    this.view?.show(true);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    if (this.disposed) return;
    this.releaseView();
    this.view = view;
    this.ready = false;
    this.allowReady = true;
    this.dirty = true;
    this.forceSnapshot = true;
    this.inspectorDirty = true;
    this.runtimeDirty = true;
    this.cursors = undefined;
    const nonce = randomBytes(24).toString("hex");
    this.nonce = nonce;
    view.webview.options = { enableScripts: true, enableCommandUris: false, localResourceRoots: [] };
    this.viewSubscriptions.push(view.webview.onDidReceiveMessage((message: unknown) => {
      if (this.disposed || this.view !== view || !message || typeof message !== "object" || Array.isArray(message)) return;
      const descriptors = Object.getOwnPropertyDescriptors(message);
      const values = Object.values(descriptors);
      if (values.some((descriptor) => !("value" in descriptor)) || descriptors.nonce?.value !== nonce) return;
      const operation = descriptors.operation?.value;
      if (operation === "ui.ready" && values.length === 2 && this.allowReady) {
        this.allowReady = false;
        this.ready = true;
        this.forceSnapshot = true;
        this.dirty = true;
        this.inspectorDirty = true;
        this.runtimeDirty = true;
        this.scheduleFlush();
        this.scheduleInspectorFlush();
        this.scheduleRuntimeFlush();
      } else if (this.ready && operation === "clear" && values.length === 3 &&
          (descriptors.channel?.value === "console" || descriptors.channel?.value === "build")) {
        this.update(() => this.store.clear(descriptors.channel.value));
      } else if (this.ready && operation === "preserve" && values.length === 3 && typeof descriptors.enabled?.value === "boolean") {
        this.update(() => this.store.setPreserveLogs(descriptors.enabled.value));
      } else if (this.ready && operation === "inspect" && values.length === 4) {
        const command = parseInspectorCommand(descriptors.command?.value);
        if (command && ((command.action !== "select" && command.action !== "pick") || descriptors.epoch?.value === this.inspectorEpoch)) this.onInspect?.(command);
      } else if (this.ready && operation === "runtime-debug" && Reflect.ownKeys(descriptors).length === 4) {
        const command = parseRuntimeDebugCommand(descriptors.command?.value);
        if (command?.action === "breakpoint" && command.condition !== "") return;
        const epoch = descriptors.epoch?.value;
        if (command && Number.isSafeInteger(epoch) && epoch === this.runtimeState.epoch) this.onRuntimeCommand?.(command, epoch);
      }
    }));
    this.viewSubscriptions.push(view.onDidChangeVisibility(() => {
      if (this.view !== view) return;
      if (!view.visible) {
        this.onInspect?.({ action: "stop" });
        this.allowReady = true;
        this.cancelFlush();
        this.cancelInspectorFlush();
        this.cancelRuntimeFlush();
        return;
      }
      this.forceSnapshot = true;
      this.dirty = true;
      this.inspectorDirty = true;
      this.runtimeDirty = true;
      this.scheduleFlush();
      this.scheduleInspectorFlush();
      this.scheduleRuntimeFlush();
    }));
    this.viewSubscriptions.push(view.onDidDispose(() => {
      if (this.view === view) this.releaseView();
    }));
    view.webview.html = renderDebuggerHtml(nonce);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseView();
  }

  private update(change: () => void): void {
    if (this.disposed) return;
    const previousRevision = this.store.revision;
    change();
    if (previousRevision === this.store.revision) return;
    this.dirty = true;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.disposed || this.flushTimer || this.posting || !this.ready || !this.view?.visible || !this.dirty) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, 75);
  }

  private async flush(): Promise<void> {
    const view = this.view;
    const nonce = this.nonce;
    if (this.disposed || !view?.visible || !nonce || !this.ready || !this.dirty || this.posting) return;
    const snapshot = this.store.snapshot();
    const nextCursors = {} as Record<DebuggerChannel, ChannelCursor>;
    const channels = {} as Record<DebuggerChannel, ChannelUpdate>;
    for (const channel of ["console", "build"] as const) {
      const state = snapshot.channels[channel];
      const cursor = this.cursors?.[channel];
      const reset = this.forceSnapshot || !cursor || cursor.generation !== state.generation;
      channels[channel] = {
        reset, entries: reset ? state.entries : state.entries.filter((entry) => entry.sequence > cursor.sequence),
        firstSequence: state.entries[0]?.sequence ?? null, dropped: state.dropped, total: state.entries.length,
      };
      nextCursors[channel] = { generation: state.generation, sequence: state.entries.at(-1)?.sequence ?? 0 };
    }
    this.dirty = false;
    this.forceSnapshot = false;
    this.posting = true;
    let delivered = false;
    try {
      // The nonce belongs to this resolved document, not to preview/runtime log producers.
      delivered = await view.webview.postMessage({
        kind: "debugger.update", nonce, projectName: snapshot.projectName,
        preserveLogs: snapshot.preserveLogs, channels,
      } satisfies DebuggerUpdate);
      if (this.view === view) {
        if (delivered) this.cursors = nextCursors;
        else { this.forceSnapshot = true; this.dirty = true; }
      }
    } catch {
      if (this.view === view) { this.forceSnapshot = true; this.dirty = true; }
    } finally {
      this.posting = false;
      // A rejected/hidden document is retried only after visibility, readiness, or new data changes.
      if (delivered || this.view !== view) this.scheduleFlush();
    }
  }

  private cancelFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }

  private scheduleInspectorFlush(): void {
    if (this.disposed || this.inspectorFlushTimer || this.inspectorPosting || !this.ready || !this.view?.visible || !this.inspectorDirty) return;
    this.inspectorFlushTimer = setTimeout(() => {
      this.inspectorFlushTimer = undefined;
      void this.flushInspector();
    }, 75);
  }

  private async flushInspector(): Promise<void> {
    const view = this.view;
    const nonce = this.nonce;
    if (this.disposed || !view?.visible || !nonce || !this.ready || !this.inspectorDirty || this.inspectorPosting) return;
    this.inspectorDirty = false;
    this.inspectorPosting = true;
    let delivered = false;
    try {
      // Inspector delivery is independent: log deltas never resend the tree.
      delivered = await view.webview.postMessage({ kind: "inspector.update", nonce, snapshot: this.inspector, epoch: this.inspectorEpoch });
      if (!delivered && this.view === view) this.inspectorDirty = true;
    } catch {
      if (this.view === view) this.inspectorDirty = true;
    } finally {
      this.inspectorPosting = false;
      if (delivered || this.view !== view) this.scheduleInspectorFlush();
    }
  }

  private cancelInspectorFlush(): void {
    if (this.inspectorFlushTimer) clearTimeout(this.inspectorFlushTimer);
    this.inspectorFlushTimer = undefined;
  }

  private scheduleRuntimeFlush(): void {
    if (this.disposed || this.runtimeFlushTimer || this.runtimePosting || !this.ready || !this.view?.visible || !this.runtimeDirty) return;
    this.runtimeFlushTimer = setTimeout(() => {
      this.runtimeFlushTimer = undefined;
      void this.flushRuntime();
    }, 100);
  }

  private async flushRuntime(): Promise<void> {
    const view = this.view;
    const nonce = this.nonce;
    if (this.disposed || !view?.visible || !nonce || !this.ready || !this.runtimeDirty || this.runtimePosting) return;
    const state = this.runtimeState;
    this.runtimeDirty = false;
    this.runtimePosting = true;
    let delivered = false;
    try {
      delivered = await view.webview.postMessage({ kind: "runtime-debug.update", nonce, state });
      if (!delivered && this.view === view) this.runtimeDirty = true;
    } catch {
      if (this.view === view) this.runtimeDirty = true;
    } finally {
      this.runtimePosting = false;
      if (delivered || this.view !== view) this.scheduleRuntimeFlush();
    }
  }

  private cancelRuntimeFlush(): void {
    if (this.runtimeFlushTimer) clearTimeout(this.runtimeFlushTimer);
    this.runtimeFlushTimer = undefined;
  }

  private releaseView(): void {
    if (this.view) this.onInspect?.({ action: "stop" });
    this.cancelFlush();
    this.cancelInspectorFlush();
    this.cancelRuntimeFlush();
    this.view = undefined;
    this.nonce = undefined;
    this.ready = false;
    this.cursors = undefined;
    const subscriptions = this.viewSubscriptions;
    this.viewSubscriptions = [];
    for (const subscription of subscriptions) subscription.dispose();
  }
}

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

function runDebuggerWebview(nonce: string, createInspector: typeof runInspectorWebview, createRuntime: typeof runRuntimeDebugWebview): void {
  type DebuggerPanel = "wxml" | DebuggerChannel | RuntimeDebugPanel;
  const editor = acquireVsCodeApi();
  const element = <ElementType extends HTMLElement>(identifier: string) => document.getElementById(identifier) as ElementType;
  let inspectorEpoch = 0;
  window.addEventListener("message", (event) => {
    if (event.data?.nonce === nonce && event.data.kind === "inspector.update" && Number.isSafeInteger(event.data.epoch)) inspectorEpoch = event.data.epoch;
  });
  const inspector = createInspector(nonce, (command) => editor.postMessage({ nonce, operation: "inspect", command, epoch: inspectorEpoch }));
  const runtime = createRuntime(nonce, (command, epoch) => editor.postMessage({ nonce, operation: "runtime-debug", command, epoch }));
  const panelNames: DebuggerPanel[] = ["wxml", "console", "sources", "network", "performance", "memory", "appdata", "build"];
  const tabs = Object.fromEntries(panelNames.map((panel) => [panel, element<HTMLButtonElement>(`${panel}-tab`)])) as Record<DebuggerPanel, HTMLButtonElement>;
  const panels = Object.fromEntries(panelNames.map((panel) => [panel, element(`${panel}-panel`)])) as Record<DebuggerPanel, HTMLElement>;
  const lists: Record<DebuggerChannel, HTMLElement> = { console: element("console-rows"), build: element("build-rows") };
  const emptyStates: Record<DebuggerChannel, HTMLElement> = { console: element("console-empty"), build: element("build-empty") };
  const channels: Record<DebuggerChannel, { entries: DebuggerEntry[]; dropped: number; total: number }> = {
    console: { entries: [], dropped: 0, total: 0 }, build: { entries: [], dropped: 0, total: 0 },
  };
  const filter = element<HTMLInputElement>("text-filter");
  const level = element<HTMLSelectElement>("level-filter");
  const source = element<HTMLSelectElement>("source-filter");
  const preserve = element<HTMLInputElement>("preserve");
  const automaticScroll = element<HTMLInputElement>("automatic-scroll");
  let activeChannel: DebuggerChannel = "console";
  let activePanel: DebuggerPanel = "wxml";
  const savedState = editor.getState();
  if (savedState && typeof savedState === "object") {
    const saved = savedState as Record<string, unknown>;
    if (saved.channel === "build") activeChannel = "build";
    if (typeof saved.panel === "string" && panelNames.includes(saved.panel as DebuggerPanel)) {
      activePanel = saved.panel as DebuggerPanel;
      if (saved.panel === "console" || saved.panel === "build") activeChannel = saved.panel;
    }
    if (typeof saved.text === "string") filter.value = saved.text.slice(0, 200);
    if (typeof saved.level === "string" && ["all", "log", "info", "warn", "error", "debug"].includes(saved.level)) level.value = saved.level;
    if (typeof saved.source === "string" && ["all", "service", "render", "host"].includes(saved.source)) source.value = saved.source;
    if (typeof saved.automaticScroll === "boolean") automaticScroll.checked = saved.automaticScroll;
  }

  function saveState(): void {
    editor.setState({ panel: activePanel, channel: activeChannel, text: filter.value, level: level.value, source: source.value, automaticScroll: automaticScroll.checked });
  }

  function createRow(entry: DebuggerEntry): HTMLElement {
    const row = document.createElement("div");
    row.className = `log-row level-${entry.level}`;
    const time = document.createElement("time");
    const timestamp = new Date(entry.timestamp);
    time.dateTime = timestamp.toISOString();
    time.textContent = `${timestamp.toLocaleTimeString("zh-CN", { hour12: false })}.${String(timestamp.getMilliseconds()).padStart(3, "0")}`;
    const severity = document.createElement("span");
    severity.className = "severity";
    severity.textContent = entry.level;
    const origin = document.createElement("span");
    origin.className = "origin";
    origin.textContent = entry.source;
    const text = document.createElement("pre");
    text.textContent = entry.text;
    row.append(time, severity, origin, text);
    return row;
  }

  function render(): void {
    for (const panel of panelNames) {
      const active = panel === activePanel;
      tabs[panel].setAttribute("aria-selected", String(active));
      tabs[panel].tabIndex = active ? 0 : -1;
      panels[panel].hidden = !active;
    }
    document.body.dataset.activePanel = activePanel;
    element("inspector-toolbar").hidden = activePanel !== "wxml";
    element("inspector-status").hidden = activePanel !== "wxml";
    const logPanel = activePanel === "console" || activePanel === "build";
    element("log-toolbar").hidden = !logPanel;
    element("log-status").hidden = !logPanel;
    runtime.activate(activePanel === "wxml" || activePanel === "console" || activePanel === "build" ? null : activePanel);
    for (const channel of ["console", "build"] as const) {
      element(`${channel}-count`).textContent = String(channels[channel].total);
    }
    if (!logPanel) return;
    const current = channels[activeChannel];
    const query = filter.value.toLocaleLowerCase();
    const visibleEntries = current.entries.filter((entry) =>
      (level.value === "all" || entry.level === level.value) &&
      (source.value === "all" || entry.source === source.value) && entry.text.toLocaleLowerCase().includes(query));
    const fragment = document.createDocumentFragment();
    for (const entry of visibleEntries) fragment.append(createRow(entry));
    lists[activeChannel].replaceChildren(fragment);
    emptyStates[activeChannel].hidden = visibleEntries.length !== 0;
    emptyStates[activeChannel].textContent = current.total === 0
      ? activeChannel === "console" ? "\u6682\u65e0 Console \u65e5\u5fd7\uff0c\u8fd0\u884c\u5c0f\u7a0b\u5e8f\u540e\u5c06\u5728\u6b64\u663e\u793a\u3002" : "\u6682\u65e0\u7f16\u8bd1\u65e5\u5fd7\uff0c\u7f16\u8bd1\u9879\u76ee\u540e\u5c06\u5728\u6b64\u663e\u793a\u3002"
      : "\u6ca1\u6709\u5339\u914d\u5f53\u524d\u7b5b\u9009\u6761\u4ef6\u7684\u65e5\u5fd7\u3002";
    element("entry-count").textContent = `\u663e\u793a ${visibleEntries.length} / ${current.total} \u6761`;
    const dropped = element("dropped");
    dropped.hidden = current.dropped === 0;
    dropped.textContent = `\u5df2\u4e22\u5f03 ${current.dropped} \u6761\u65e9\u671f\u65e5\u5fd7\uff08\u6709\u754c\u7f13\u5b58\uff09`;
    element("clear").title = activeChannel === "console" ? "\u6e05\u7a7a Console" : "\u6e05\u7a7a\u7f16\u8bd1\u65e5\u5fd7";
    if (automaticScroll.checked) panels[activeChannel].scrollTop = panels[activeChannel].scrollHeight;
  }

  function activatePanel(panel: DebuggerPanel): void {
    if (activePanel === panel) return;
    if (activePanel === "wxml") inspector.stop();
    activePanel = panel;
    if (panel === "console" || panel === "build") activeChannel = panel;
    saveState();
    render();
    if (panel === "wxml") inspector.refresh();
  }

  for (const panel of panelNames) {
    tabs[panel].addEventListener("click", () => activatePanel(panel));
    tabs[panel].addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? panelNames.length - 1
        : (panelNames.indexOf(panel) + (event.key === "ArrowRight" ? 1 : -1) + panelNames.length) % panelNames.length;
      const nextPanel = panelNames[nextIndex]!;
      activatePanel(nextPanel);
      tabs[nextPanel].focus();
    });
  }
  filter.addEventListener("input", () => { saveState(); render(); });
  for (const control of [level, source, automaticScroll]) control.addEventListener("change", () => { saveState(); render(); });
  preserve.addEventListener("change", () => editor.postMessage({ nonce, operation: "preserve", enabled: preserve.checked }));
  element("clear").addEventListener("click", () => editor.postMessage({ nonce, operation: "clear", channel: activeChannel }));
  window.addEventListener("message", (event: MessageEvent<DebuggerUpdate>) => {
    const message = event.data;
    if (!message || message.nonce !== nonce || message.kind !== "debugger.update") return;
    element("project-name").textContent = message.projectName || "\u5c1a\u672a\u6253\u5f00\u9879\u76ee";
    preserve.checked = message.preserveLogs;
    for (const channel of ["console", "build"] as const) {
      const update = message.channels[channel];
      const current = channels[channel];
      current.entries = update.reset || update.firstSequence === null ? [] : current.entries.filter((entry) => entry.sequence >= update.firstSequence!);
      current.entries.push(...update.entries);
      current.dropped = update.dropped;
      current.total = update.total;
    }
    render();
  });
  render();
  editor.postMessage({ nonce, operation: "ui.ready" });
  if (activePanel === "wxml") inspector.refresh();
}

function renderDebuggerHtml(nonce: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<style nonce="${nonce}">
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { margin: 0; height: 100%; overflow: hidden; }
body { display: grid; grid-template-rows: auto auto minmax(0, 1fr) auto; font: 12px var(--vscode-font-family, sans-serif); color: var(--vscode-foreground); background: var(--vscode-panel-background, var(--vscode-editor-background)); }
button, select, input { font: inherit; }
button, select { cursor: pointer; }
button:focus-visible, input:focus-visible, select:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
.tabs-bar { display: flex; align-items: center; gap: 12px; min-height: 29px; padding: 0 10px; border-bottom: 1px solid var(--vscode-panel-border); }
.tabs { display: flex; align-self: stretch; gap: 15px; flex-shrink: 0; }
.tab { display: flex; align-items: center; gap: 5px; border: 0; border-bottom: 1px solid transparent; padding: 0 1px; color: var(--vscode-panelTitle-inactiveForeground); background: transparent; white-space: nowrap; }
.tab[aria-selected="true"] { color: var(--vscode-panelTitle-activeForeground); border-bottom-color: var(--vscode-panelTitle-activeBorder, var(--vscode-focusBorder)); }
.badge { font-size: 10px; color: var(--vscode-descriptionForeground); }
#project-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--vscode-descriptionForeground); margin-left: auto; font-size: 11px; }
.toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 8px; padding: 4px 10px; min-height: 32px; border-bottom: 1px solid var(--vscode-panel-border); }
#clear { display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 23px; padding: 0 5px; border: 0; border-radius: 2px; color: var(--vscode-foreground); background: transparent; }
#clear:hover { background: var(--vscode-toolbar-hoverBackground); }
#clear svg { width: 13px; height: 13px; }
#text-filter { flex: 1 1 145px; min-width: 100px; max-width: 360px; height: 23px; padding: 2px 6px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; }
#text-filter::placeholder { color: var(--vscode-input-placeholderForeground); }
select { height: 23px; max-width: 110px; padding: 0 4px; color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background); border: 1px solid var(--vscode-dropdown-border, transparent); border-radius: 2px; }
.check { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; color: var(--vscode-descriptionForeground); cursor: pointer; }
.check input { margin: 0; width: 12px; height: 12px; accent-color: var(--vscode-focusBorder); }
.panels { min-height: 0; overflow: hidden; }
.log-panel { height: 100%; overflow: auto; padding: 3px 0; }
.log-row { display: grid; grid-template-columns: 92px 37px 48px minmax(0, 1fr); gap: 7px; padding: 2px 10px; border-bottom: 1px solid var(--vscode-panel-border, transparent); font: 11px/17px var(--vscode-editor-font-family, monospace); }
.log-row time, .origin { color: var(--vscode-descriptionForeground); }
.severity { font-size: 10px; }
.log-row pre { margin: 0; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; min-width: 0; tab-size: 2; }
.level-error { color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground, transparent); }
.level-warn { color: var(--vscode-editorWarning-foreground); background: var(--vscode-inputValidation-warningBackground, transparent); }
.level-debug .severity { color: var(--vscode-descriptionForeground); }
.empty { padding: 22px 14px; color: var(--vscode-descriptionForeground); text-align: center; }
footer { display: flex; gap: 12px; min-height: 22px; align-items: center; overflow: hidden; padding: 2px 10px; border-top: 1px solid var(--vscode-panel-border); color: var(--vscode-descriptionForeground); font-size: 10px; }
#dropped { color: var(--vscode-editorWarning-foreground); }
@media (max-width: 580px) { .toolbar { gap: 4px 6px; } #text-filter { max-width: none; } .log-row { grid-template-columns: 87px 32px 42px minmax(0, 1fr); gap: 5px; padding: 2px 6px; } }
${inspectorStyles}
${runtimeDebugStyles}
</style></head><body data-active-panel="wxml">
<header class="tabs-bar"><div class="tabs" role="tablist" aria-label="\u8c03\u8bd5\u5de5\u5177">
<button id="wxml-tab" class="tab" role="tab" aria-controls="wxml-panel" aria-selected="true">Wxml</button>
<button id="console-tab" class="tab" role="tab" aria-controls="console-panel" aria-selected="false" tabindex="-1">Console <span id="console-count" class="badge">0</span></button>
${runtimeDebugTabsHtml}
<button id="build-tab" class="tab" role="tab" aria-controls="build-panel" aria-selected="false" tabindex="-1">\u7f16\u8bd1\u65e5\u5fd7 <span id="build-count" class="badge">0</span></button>
</div><span id="project-name">\u5c1a\u672a\u6253\u5f00\u9879\u76ee</span><span id="inspector-help" class="inspector-help" tabindex="0" title="Web \u6e32\u67d3\u6811\uff08\u975e WXML \u6e90\u7801 AST\uff09\u3001Console\u3001\u8fd0\u884c\u65f6 JS \u65ad\u70b9\u3001Network\u3001CPU / \u5185\u5b58\u91c7\u6837\u3001\u53ea\u8bfb AppData \u548c\u7f16\u8bd1\u65e5\u5fd7\u3002" aria-label="\u5df2\u652f\u6301\u7684\u8c03\u8bd5\u80fd\u529b">?</span></header>
${inspectorToolbarHtml}
<div id="log-toolbar" class="toolbar" role="toolbar" aria-label="\u65e5\u5fd7\u5de5\u5177\u680f" hidden>
<button id="clear" type="button" title="\u6e05\u7a7a Console" aria-label="\u6e05\u7a7a\u5f53\u524d\u65e5\u5fd7"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m3 3 10 10M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13Z"/></svg>\u6e05\u7a7a</button>
<input id="text-filter" type="search" maxlength="200" placeholder="\u7b5b\u9009\u65e5\u5fd7" aria-label="\u7b5b\u9009\u65e5\u5fd7\u6587\u672c" spellcheck="false">
<select id="level-filter" aria-label="\u65e5\u5fd7\u7ea7\u522b"><option value="all">\u5168\u90e8\u7ea7\u522b</option><option value="log">Log</option><option value="info">Info</option><option value="warn">Warning</option><option value="error">Error</option><option value="debug">Debug</option></select>
<select id="source-filter" aria-label="\u65e5\u5fd7\u6765\u6e90"><option value="all">\u5168\u90e8\u6765\u6e90</option><option value="service">Service</option><option value="render">Render</option><option value="host">Host</option></select>
<label class="check" title="\u65b0\u9884\u89c8\u4f1a\u8bdd\u5f00\u59cb\u65f6\u4fdd\u7559 Console \u65e5\u5fd7"><input id="preserve" type="checkbox">\u4fdd\u7559\u65e5\u5fd7</label>
<label class="check"><input id="automatic-scroll" type="checkbox" checked>\u81ea\u52a8\u6eda\u52a8</label>
</div>
${runtimeDebugToolbarHtml}
<main class="panels">${inspectorPanelHtml}<section id="console-panel" class="log-panel" role="tabpanel" aria-labelledby="console-tab" tabindex="0" hidden><div id="console-rows"></div><div id="console-empty" class="empty"></div></section>
${runtimeDebugPanelsHtml}
<section id="build-panel" class="log-panel" role="tabpanel" aria-labelledby="build-tab" tabindex="0" hidden><div id="build-rows"></div><div id="build-empty" class="empty"></div></section></main>
<footer>${inspectorStatusHtml}<span id="log-status" class="status-group" hidden><span id="entry-count">\u663e\u793a 0 / 0 \u6761</span><span id="dropped" hidden></span>${runtimeDebugStatusHtml}</footer>
<script nonce="${nonce}">(${runDebuggerWebview.toString()})(${JSON.stringify(nonce)}, (${runInspectorWebview.toString()}), (${runRuntimeDebugWebview.toString()}));</script>
</body></html>`;
}
