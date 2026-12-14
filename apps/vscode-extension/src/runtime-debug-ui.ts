import type { DebugProperty, DebugScript, RuntimeDebugCommand, RuntimeDebugPanel, RuntimeDebugState } from "../../../packages/contracts/src/runtime-debug.js";

export const runtimeDebugTabsHtml = `<button id="sources-tab" class="tab" role="tab" aria-controls="sources-panel" aria-selected="false" tabindex="-1">Sources</button>
<button id="network-tab" class="tab" role="tab" aria-controls="network-panel" aria-selected="false" tabindex="-1">Network</button>
<button id="performance-tab" class="tab" role="tab" aria-controls="performance-panel" aria-selected="false" tabindex="-1">Performance</button>
<button id="memory-tab" class="tab" role="tab" aria-controls="memory-panel" aria-selected="false" tabindex="-1">Memory</button>
<button id="appdata-tab" class="tab" role="tab" aria-controls="appdata-panel" aria-selected="false" tabindex="-1">AppData</button>`;

export const runtimeDebugToolbarHtml = `<div id="runtime-toolbar" class="toolbar runtime-toolbar" role="toolbar" aria-label="Runtime debugger" hidden>
<label for="runtime-target">Target</label><select id="runtime-target" aria-label="Runtime target"></select>
<button id="runtime-refresh" class="runtime-button" type="button">Refresh</button>
<span id="runtime-connection" class="runtime-muted"></span><span id="runtime-message" class="runtime-muted" role="status"></span><span id="runtime-error" role="alert" hidden></span></div>`;

export const runtimeDebugStatusHtml = `<span id="runtime-status" class="status-group" hidden><span id="runtime-epoch"></span><span>Live runtime / bounded capture</span></span>`;

export const runtimeDebugPanelsHtml = `<section id="sources-panel" class="runtime-panel" role="tabpanel" aria-labelledby="sources-tab" tabindex="0" hidden>
<div class="runtime-note">Runtime JavaScript only / \u8fd0\u884c\u4e2d\u7684 JS\uff0c\u975e\u6e90\u7801\u6620\u5c04\u3002Unconditional breakpoints only / \u4ec5\u652f\u6301\u65e0\u6761\u4ef6\u65ad\u70b9\uff0c\u70b9\u51fb\u884c\u53f7\u8bbe\u7f6e\u3002</div>
<div class="sources-split">
<aside class="runtime-column" aria-label="Scripts"><div class="runtime-heading">Scripts <span id="source-count" class="runtime-muted"></span></div>
<div class="runtime-filterbar"><input id="source-script-filter" class="runtime-input" type="search" maxlength="200" placeholder="Filter scripts" aria-label="Filter scripts" spellcheck="false"></div>
<div id="source-scripts" class="runtime-scroll" role="listbox" aria-label="Runtime scripts"></div></aside>
<div class="runtime-column source-editor"><div id="source-url" class="runtime-heading runtime-mono"></div><div id="source-truncated" class="runtime-warning runtime-note" hidden>Source text is truncated / \u6e90\u7801\u5df2\u622a\u65ad\u3002</div>
<div id="source-code" class="runtime-scroll runtime-mono" role="region" aria-label="Read-only runtime JavaScript" tabindex="0"></div></div>
<aside class="runtime-column source-debugger" aria-label="Debugger controls"><div class="runtime-subtoolbar" role="toolbar" aria-label="Execution controls">
<button id="source-pause" class="runtime-button" type="button">Pause</button><button id="source-resume" class="runtime-button" type="button">Resume</button>
<button id="source-step-over" class="runtime-button" type="button" title="Step over">Over</button><button id="source-step-into" class="runtime-button" type="button" title="Step into">Into</button><button id="source-step-out" class="runtime-button" type="button" title="Step out">Out</button></div>
<div class="runtime-filterbar"><label class="check"><input id="source-exceptions" type="checkbox">Pause on exceptions</label></div>
<div id="source-pause-reason" class="runtime-note"></div><div class="runtime-heading">Call stack</div><div id="source-frames" class="runtime-debug-list" role="listbox" aria-label="Call stack"></div>
<div class="runtime-heading">Scope <span id="source-scope-title" class="runtime-muted"></span></div><div class="runtime-filterbar"><select id="source-scope" aria-label="Select scope"></select><button id="source-scope-load" class="runtime-button" type="button">Load</button></div>
<div id="source-variables" class="runtime-debug-list" aria-label="Read-only scope variables"></div><div class="runtime-heading">Breakpoints (actual locations)</div>
<div id="source-breakpoints" class="runtime-debug-list" aria-label="Unconditional breakpoints"></div></aside>
</div></section>
<section id="network-panel" class="runtime-panel" role="tabpanel" aria-labelledby="network-tab" tabindex="0" hidden>
<div class="runtime-subtoolbar" role="toolbar" aria-label="Network controls"><label class="check"><input id="network-record" type="checkbox" checked>Record</label><button id="network-clear" class="runtime-button" type="button">Clear</button>
<input id="network-filter" class="runtime-input" type="search" maxlength="200" placeholder="Filter requests" aria-label="Filter network requests" spellcheck="false"><select id="network-type" aria-label="Filter request type"><option value="all">All types</option></select>
<select id="network-target-filter" aria-label="Filter request target"><option value="current">Current target</option><option value="all">All targets</option></select><button id="network-export" class="runtime-button" type="button">Export network</button><span id="network-summary" class="runtime-muted"></span></div>
<div class="network-split"><div class="runtime-scroll"><table class="runtime-table network-table" aria-label="Network requests"><thead><tr><th>Method</th><th>Status</th><th>Type</th><th>URL</th><th>Duration</th><th>Size</th></tr></thead><tbody id="network-requests"></tbody></table><div id="network-empty" class="runtime-empty"></div></div>
<aside id="network-details" class="runtime-scroll runtime-details" aria-label="Request details"></aside></div></section>
<section id="performance-panel" class="runtime-panel" role="tabpanel" aria-labelledby="performance-tab" tabindex="0" hidden>
<div class="runtime-subtoolbar" role="toolbar" aria-label="CPU profiling"><button id="performance-start" class="runtime-button" type="button">Start CPU</button><button id="performance-stop" class="runtime-button" type="button">Stop CPU</button><button id="performance-export" class="runtime-button" type="button">Export .cpuprofile</button>
<label for="performance-sort">Sort</label><select id="performance-sort" aria-label="Sort CPU functions"><option value="self">Self time</option><option value="total">Total time</option></select><span id="performance-summary" class="runtime-muted"></span></div>
<div class="runtime-scroll"><div class="runtime-note">Real target CPU sampling. Start and stop a recording to inspect function timings.</div><div class="runtime-heading">Runtime metrics</div><div id="performance-metrics" class="runtime-metrics"></div>
<div class="runtime-heading">Functions</div><table class="runtime-table" aria-label="CPU function timings"><thead><tr><th>Function</th><th>Location</th><th>Self (ms)</th><th>Total (ms)</th></tr></thead><tbody id="performance-functions"></tbody></table><div id="performance-empty" class="runtime-empty"></div></div></section>
<section id="memory-panel" class="runtime-panel" role="tabpanel" aria-labelledby="memory-tab" tabindex="0" hidden>
<div class="runtime-subtoolbar" role="toolbar" aria-label="Memory controls"><button id="memory-refresh" class="runtime-button" type="button">Refresh heap</button><button id="memory-start" class="runtime-button" type="button">Start sampling</button><button id="memory-stop" class="runtime-button" type="button">Stop sampling</button><button id="memory-export" class="runtime-button" type="button">Export .heapprofile</button><span id="memory-summary" class="runtime-muted"></span></div>
<div class="runtime-scroll"><div class="runtime-note">Actual JS heap usage and allocation sampling / \u975e Heap Snapshot\u3002</div><div id="memory-heap" class="runtime-metrics"></div><div class="runtime-heading">Heap history</div>
<table class="runtime-table" aria-label="Heap history"><thead><tr><th>Captured</th><th>Used</th><th>Total</th></tr></thead><tbody id="memory-history"></tbody></table>
<div class="runtime-heading">Top sampled allocations</div><table class="runtime-table" aria-label="Sampled allocations"><thead><tr><th>Function</th><th>Location</th><th>Allocated</th></tr></thead><tbody id="memory-allocations"></tbody></table><div id="memory-empty" class="runtime-empty"></div></div></section>
<section id="appdata-panel" class="runtime-panel" role="tabpanel" aria-labelledby="appdata-tab" tabindex="0" hidden>
<div class="runtime-subtoolbar" role="toolbar" aria-label="AppData controls"><button id="appdata-refresh" class="runtime-button" type="button">Refresh AppData</button><input id="appdata-filter" class="runtime-input" type="search" maxlength="200" placeholder="Find in captured JSON" aria-label="Find in AppData" spellcheck="false"><span id="appdata-summary" class="runtime-muted"></span></div>
<div class="runtime-note">Read-only globalData / pages.data\uff0c\u4e0d\u542b\u79c1\u6709\u7ec4\u4ef6\u5b9e\u4f8b\u3002\u641c\u7d22\u53ea\u7b5b\u9009\u5df2\u6355\u83b7\u7684 JSON\uff0c\u4e0d\u6267\u884c\u5176\u4e2d\u5185\u5bb9\u3002</div><div id="appdata-truncated" class="runtime-warning runtime-note" hidden>AppData is truncated / \u6570\u636e\u5df2\u622a\u65ad\u3002</div><div id="appdata-content" class="runtime-scroll runtime-details"></div></section>`;

export const runtimeDebugStyles = `
.tabs-bar { min-width: 0; }
.tabs { min-width: 0; flex-shrink: 1; overflow-x: auto; }
.tab { flex-shrink: 0; min-height: 28px; }
.runtime-toolbar { min-height: 28px; padding: 2px 7px; flex-wrap: nowrap; }
#runtime-target { max-width: 280px; min-width: 120px; }
#runtime-connection { flex-shrink: 0; }
#runtime-message, #runtime-error { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#runtime-status { min-width: 0; overflow: auto; white-space: nowrap; }
#runtime-error { color: var(--vscode-errorForeground); }
.runtime-panel { height: 100%; min-height: 0; display: flex; flex-direction: column; overflow: auto; }
.runtime-column { display: flex; flex-direction: column; min-height: 0; min-width: 0; overflow: hidden; }
.runtime-column + .runtime-column, .runtime-details { border-left: 1px solid var(--vscode-panel-border); }
.runtime-heading { flex-shrink: 0; display: flex; gap: 6px; min-height: 25px; align-items: center; padding: 3px 7px; border-bottom: 1px solid var(--vscode-panel-border); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
.runtime-note { flex-shrink: 0; padding: 4px 7px; color: var(--vscode-descriptionForeground); font-size: 11px; overflow-wrap: anywhere; }
.runtime-warning { color: var(--vscode-editorWarning-foreground); }
.runtime-muted { color: var(--vscode-descriptionForeground); font-size: 11px; }
.runtime-mono { font: 11px/19px var(--vscode-editor-font-family, monospace); }
.runtime-subtoolbar, .runtime-filterbar { display: flex; align-items: center; flex-shrink: 0; flex-wrap: wrap; gap: 4px 6px; padding: 3px 7px; border-bottom: 1px solid var(--vscode-panel-border); }
.runtime-filterbar .runtime-input { width: 100%; }
.runtime-input { min-width: 90px; height: 22px; max-width: 330px; flex: 1 1 120px; padding: 2px 5px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; }
.runtime-input::placeholder { color: var(--vscode-input-placeholderForeground); }
.runtime-button { flex-shrink: 0; min-height: 22px; padding: 2px 5px; color: var(--vscode-foreground); background: transparent; border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px; }
.runtime-button:hover:not(:disabled), .runtime-list-item:hover { background: var(--vscode-toolbar-hoverBackground); }
.runtime-button:disabled, .source-gutter:disabled { opacity: .45; cursor: default; }
.runtime-scroll { flex: 1; min-height: 0; min-width: 0; overflow: auto; }
.runtime-empty { padding: 12px 8px; color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
.runtime-list-item { display: block; width: 100%; border: 0; padding: 3px 7px; background: transparent; color: var(--vscode-foreground); text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 11px/19px var(--vscode-editor-font-family, monospace); }
.runtime-list-item[aria-selected="true"], .runtime-table tr[aria-selected="true"] { background: var(--vscode-list-inactiveSelectionBackground); color: var(--vscode-list-inactiveSelectionForeground, var(--vscode-foreground)); }
.sources-split { display: grid; grid-template-columns: minmax(150px, 22fr) minmax(260px, 50fr) minmax(220px, 28fr); flex: 1; min-height: 0; min-width: 740px; }
.source-debugger { overflow: auto; }
.runtime-debug-list { flex-shrink: 0; min-height: 24px; max-height: 180px; overflow: auto; }
#source-url { display: block; }
#source-scope { flex: 1; max-width: none; min-width: 95px; }
.source-line { display: grid; grid-template-columns: 55px minmax(0, 1fr); width: max-content; min-width: 100%; min-height: 19px; }
.source-line pre { margin: 0; padding: 0 7px; font: inherit; white-space: pre; tab-size: 2; }
.source-gutter { position: sticky; left: 0; height: 19px; padding: 0 6px; border: 0; border-right: 1px solid var(--vscode-panel-border); background: var(--vscode-editor-background); color: var(--vscode-editorLineNumber-foreground, var(--vscode-descriptionForeground)); text-align: right; font: inherit; }
.source-gutter[aria-pressed="true"] { background: var(--vscode-debugIcon-breakpointForeground, #b34c4c); color: var(--vscode-editor-background); }
.source-line[data-paused="true"] { background: var(--vscode-debuggerStackFrameHighlightBackground, var(--vscode-editor-findMatchHighlightBackground)); }
.source-line[data-paused="true"] .source-gutter { outline: 1px solid var(--vscode-debugIcon-startForeground, var(--vscode-focusBorder)); outline-offset: -1px; }
.runtime-variable, .runtime-property { display: flex; gap: 7px; padding: 2px 7px; font: 11px/18px var(--vscode-editor-font-family, monospace); overflow-wrap: anywhere; }
.runtime-property-name { color: var(--vscode-debugTokenExpression-name, var(--vscode-foreground)); flex-shrink: 0; }
.runtime-property-value { white-space: pre-wrap; min-width: 0; }
.network-split { display: grid; grid-template-columns: minmax(430px, 60fr) minmax(270px, 40fr); flex: 1; min-height: 0; min-width: 710px; }
.runtime-table { width: 100%; border-collapse: collapse; font: 11px/19px var(--vscode-editor-font-family, monospace); }
.runtime-table th { position: sticky; top: 0; z-index: 1; text-align: left; color: var(--vscode-descriptionForeground); background: var(--vscode-editor-background); font-weight: normal; }
.runtime-table th, .runtime-table td { border-bottom: 1px solid var(--vscode-panel-border); padding: 2px 7px; vertical-align: top; overflow-wrap: anywhere; }
.runtime-table tr[data-request-key] { cursor: pointer; }
.runtime-table tr[data-request-key]:hover { background: var(--vscode-list-hoverBackground); }
.network-table td:nth-child(4) { min-width: 150px; max-width: 380px; word-break: break-all; }
.runtime-details pre { margin: 0; padding: 5px 7px 10px; white-space: pre-wrap; overflow-wrap: anywhere; font: 11px/18px var(--vscode-editor-font-family, monospace); }
.runtime-metrics { display: flex; flex-wrap: wrap; gap: 3px 14px; padding: 5px 0; }
.runtime-details summary { padding: 5px 7px; cursor: pointer; overflow-wrap: anywhere; }
.runtime-failed { color: var(--vscode-errorForeground); }
`;

// Serialized into the nonce-protected webview. Keep all runtime dependencies inside this function.
export function runRuntimeDebugWebview(nonce: string, sendCommand: (command: RuntimeDebugCommand, epoch: number) => void): { activate(panel: RuntimeDebugPanel | null): void } {
  const element = <ElementType extends HTMLElement>(identifier: string) => document.getElementById(identifier) as ElementType;
  const targetSelect = element<HTMLSelectElement>("runtime-target");
  const scriptFilter = element<HTMLInputElement>("source-script-filter");
  const sourceCode = element("source-code");
  const scopeSelect = element<HTMLSelectElement>("source-scope");
  const networkFilter = element<HTMLInputElement>("network-filter");
  const networkType = element<HTMLSelectElement>("network-type");
  const networkTargetFilter = element<HTMLSelectElement>("network-target-filter");
  const performanceSort = element<HTMLSelectElement>("performance-sort");
  const appdataFilter = element<HTMLInputElement>("appdata-filter");
  const renderKeys = new Map<string, string>();
  const sourceRows = new Map<number, { row: HTMLElement; gutter: HTMLButtonElement }>();
  let state: RuntimeDebugState | null = null;
  let activePanel: RuntimeDebugPanel | null = null;
  let requestedScriptKey: string | null = null;
  let requestedRequestKey: string | null = null;
  let selectedScopeKey = "";
  let previousSourceText: string | null = null;
  let previousSourceKey = "";

  function send(command: RuntimeDebugCommand): void {
    if (state) sendCommand(command, state.epoch);
  }

  function setDisabled(identifier: string, disabled: boolean): void {
    element<HTMLButtonElement>(identifier).disabled = disabled;
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes.toFixed(0)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }

  function formatDuration(duration: number): string { return `${duration.toFixed(1)} ms`; }
  function formatTime(timestamp: number): string { return new Date(timestamp).toLocaleTimeString("zh-CN", { hour12: false }); }
  function scriptName(script: DebugScript): string { return script.url || `(anonymous: ${script.key})`; }

  function appendText(container: Node, tagName: string, text: string, className = ""): HTMLElement {
    const child = document.createElement(tagName);
    child.className = className;
    child.textContent = text;
    container.appendChild(child);
    return child;
  }

  function appendEmpty(container: HTMLElement, text: string): void { appendText(container, "div", text, "runtime-empty"); }

  function appendProperties(container: HTMLElement, properties: DebugProperty[]): void {
    for (const property of properties) {
      const row = document.createElement("div");
      row.className = "runtime-property";
      appendText(row, "span", property.name, "runtime-property-name");
      appendText(row, "span", property.value, "runtime-property-value");
      container.append(row);
    }
    if (!properties.length) appendEmpty(container, "No captured properties.");
  }

  function appendTableRow(container: HTMLElement, values: string[]): HTMLTableRowElement {
    const row = document.createElement("tr");
    for (const value of values) appendText(row, "td", value);
    container.append(row);
    return row;
  }

  function replaceOptions(select: HTMLSelectElement, options: { value: string; text: string }[], value: string): void {
    const fragment = document.createDocumentFragment();
    for (const option of options) {
      const child = document.createElement("option");
      child.value = option.value;
      child.textContent = option.text;
      fragment.append(child);
    }
    select.replaceChildren(fragment);
    select.value = value;
  }

  function renderChanged(key: string, value: unknown, render: () => void): void {
    const signature = JSON.stringify(value);
    if (renderKeys.get(key) === signature) return;
    renderKeys.set(key, signature);
    render();
  }

  function renderShared(): void {
    const targets = state?.targets ?? [];
    renderChanged("targets", [targets, state?.selectedTargetId], () => {
      replaceOptions(targetSelect, targets.length ? targets.map((target) => ({
        value: target.id, text: `${target.label} [${target.type}]${target.paused ? " - paused" : ""}`,
      })) : [{ value: "", text: "No live target" }], state?.selectedTargetId ?? "");
    });
    targetSelect.disabled = !state?.connected || !targets.length;
    setDisabled("runtime-refresh", !state?.connected);
    element("runtime-connection").textContent = state?.connected ? `${targets.length} target(s)` : "Disconnected";
    element("runtime-message").textContent = state?.status || "Open a live preview to connect the runtime debugger.";
    element("runtime-message").title = element("runtime-message").textContent ?? "";
    element("runtime-error").hidden = !state?.error;
    element("runtime-error").textContent = state?.error ?? "";
    element("runtime-error").title = state?.error ?? "";
    element("runtime-epoch").textContent = state ? `Session ${state.epoch}` : "No runtime session";
  }

  function renderSourceCode(script: DebugScript | undefined): void {
    const source = state?.source?.scriptKey === script?.key ? state?.source : null;
    const waiting = requestedScriptKey !== null && requestedScriptKey !== source?.scriptKey;
    const sourceText = waiting ? null : source?.text ?? null;
    const sourceKey = script ? `${script.key}:${script.startLine}` : "";
    element("source-url").textContent = script ? scriptName(script) : "Select a runtime script";
    element("source-url").title = script ? scriptName(script) : "";
    element("source-truncated").hidden = waiting || !source?.truncated;
    if (sourceText !== previousSourceText || sourceKey !== previousSourceKey || !sourceCode.childNodes.length) {
      previousSourceText = sourceText;
      previousSourceKey = sourceKey;
      sourceRows.clear();
      sourceCode.replaceChildren();
      renderKeys.delete("source-decorations");
      if (!script || sourceText === null) {
        appendEmpty(sourceCode, waiting ? "Loading runtime JavaScript..." : "Select a script to load its running JavaScript. No source maps are applied.");
      } else {
        const fragment = document.createDocumentFragment();
        for (const [index, text] of sourceText.split(/\r?\n/).entries()) {
          const lineNumber = script.startLine + index;
          const row = document.createElement("div");
          row.className = "source-line";
          row.dataset.lineNumber = String(lineNumber);
          const gutter = document.createElement("button");
          gutter.type = "button";
          gutter.className = "source-gutter";
          gutter.textContent = String(lineNumber + 1);
          gutter.addEventListener("click", () => {
            const breakpoint = state?.breakpoints.find((entry) => entry.scriptKey === script.key && entry.actualLineNumber === lineNumber);
            send({ action: "breakpoint", scriptKey: script.key, lineNumber: breakpoint?.lineNumber ?? lineNumber,
              enabled: !breakpoint, condition: "" });
          });
          row.append(gutter);
          appendText(row, "pre", text);
          fragment.append(row);
          sourceRows.set(lineNumber, { row, gutter });
        }
        sourceCode.append(fragment);
        sourceCode.scrollTop = 0;
      }
    }
    const selectedFrame = state?.pause?.frames.find((frame) => frame.key === state?.selectedFrameKey) ?? state?.pause?.frames[0];
    const pausedLine = selectedFrame?.scriptKey === script?.key ? selectedFrame?.lineNumber : undefined;
    const breakpoints = state?.breakpoints.filter((breakpoint) => breakpoint.scriptKey === script?.key) ?? [];
    renderChanged("source-decorations", [sourceKey, pausedLine, breakpoints, state?.connected], () => {
      for (const [lineNumber, { row, gutter }] of sourceRows) {
        const breakpoint = breakpoints.find((entry) => entry.actualLineNumber === lineNumber);
        row.dataset.paused = String(pausedLine === lineNumber);
        gutter.setAttribute("aria-pressed", String(!!breakpoint));
        gutter.setAttribute("aria-label", `${breakpoint ? "Remove breakpoint at" : "Set breakpoint at"} line ${lineNumber + 1}${pausedLine === lineNumber ? ", paused here" : ""}`);
        gutter.title = breakpoint ? `Actual line ${breakpoint.actualLineNumber + 1}; requested ${breakpoint.lineNumber + 1}` : `Set unconditional breakpoint at line ${lineNumber + 1}`;
        gutter.disabled = !state?.connected;
      }
      if (pausedLine !== undefined) {
        const pausedRow = sourceRows.get(pausedLine)?.row;
        if (pausedRow && activePanel === "sources") {
          const rowTop = pausedRow.offsetTop - sourceCode.offsetTop;
          if (rowTop < sourceCode.scrollTop || rowTop + pausedRow.offsetHeight > sourceCode.scrollTop + sourceCode.clientHeight) sourceCode.scrollTop = Math.max(0, rowTop - sourceCode.clientHeight / 3);
        }
      }
    });
  }

  function renderSources(): void {
    const currentState = state;
    const scripts = currentState?.scripts.filter((script) => script.targetId === currentState.selectedTargetId) ?? [];
    const query = scriptFilter.value.toLocaleLowerCase();
    const visibleScripts = scripts.filter((script) => scriptName(script).toLocaleLowerCase().includes(query));
    const selectedScriptKey = requestedScriptKey ?? currentState?.source?.scriptKey;
    const selectedScript = scripts.find((script) => script.key === selectedScriptKey);
    element("source-count").textContent = `${visibleScripts.length} / ${scripts.length}`;
    renderChanged("scripts", [visibleScripts, selectedScriptKey], () => {
      const container = element("source-scripts");
      const scrollTop = container.scrollTop;
      container.replaceChildren();
      for (const script of visibleScripts) {
        const button = appendText(container, "button", scriptName(script), "runtime-list-item") as HTMLButtonElement;
        button.type = "button";
        button.title = scriptName(script);
        button.dataset.scriptKey = script.key;
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", String(selectedScriptKey === script.key));
        button.addEventListener("click", () => { requestedScriptKey = script.key; send({ action: "source", scriptKey: script.key }); renderSources(); });
      }
      if (!visibleScripts.length) appendEmpty(container, scripts.length ? "No matching scripts." : "No runtime scripts for this target.");
      container.scrollTop = scrollTop;
    });
    renderSourceCode(selectedScript);
    const paused = !!currentState?.pause && currentState.pause.targetId === currentState.selectedTargetId;
    const connected = !!currentState?.connected && !!currentState.selectedTargetId;
    setDisabled("source-pause", !connected || paused);
    for (const control of ["source-resume", "source-step-over", "source-step-into", "source-step-out"]) setDisabled(control, !connected || !paused);
    const exceptions = element<HTMLInputElement>("source-exceptions");
    exceptions.checked = currentState?.pauseOnExceptions ?? false;
    exceptions.disabled = !connected;
    element("source-pause-reason").textContent = paused ? `Paused: ${currentState!.pause!.reason}` : connected ? "Running" : "No live runtime";
    renderChanged("frames", [paused ? currentState?.pause : null, currentState?.selectedFrameKey], () => {
      const container = element("source-frames");
      container.replaceChildren();
      const frames = paused ? currentState?.pause?.frames ?? [] : [];
      for (const frame of frames) {
        const button = appendText(container, "button", `${frame.name || "(anonymous)"} - ${frame.url || "(runtime)"}:${frame.lineNumber + 1}`, "runtime-list-item") as HTMLButtonElement;
        button.type = "button";
        button.title = button.textContent ?? "";
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", String(frame.key === (currentState?.selectedFrameKey ?? frames[0]?.key)));
        button.addEventListener("click", () => { selectedScopeKey = ""; send({ action: "frame", frameKey: frame.key }); });
      }
      if (!frames.length) appendEmpty(container, "Pause execution to inspect the call stack.");
    });
    const frame = paused ? currentState?.pause?.frames.find((entry) => entry.key === currentState.selectedFrameKey) ?? currentState?.pause?.frames[0] : undefined;
    const scopes = frame?.scopes ?? [];
    if (!scopes.some((scope) => scope.objectKey === selectedScopeKey)) selectedScopeKey = scopes[0]?.objectKey ?? "";
    renderChanged("scopes", [frame?.key, scopes, selectedScopeKey], () => replaceOptions(scopeSelect, scopes.length ? scopes.map((scope) => ({ value: scope.objectKey, text: scope.name })) : [{ value: "", text: "No scope" }], selectedScopeKey));
    scopeSelect.disabled = !connected || !paused || !scopes.length;
    setDisabled("source-scope-load", scopeSelect.disabled);
    element("source-scope-title").textContent = paused ? currentState?.scopeTitle ?? "" : "";
    renderChanged("variables", [paused, currentState?.variables], () => {
      const container = element("source-variables");
      container.replaceChildren();
      const variables = paused ? currentState?.variables ?? [] : [];
      for (const variable of variables) {
        if (variable.objectKey) {
          const button = appendText(container, "button", `> ${variable.name}: ${variable.value}`, "runtime-list-item") as HTMLButtonElement;
          button.type = "button";
          button.title = "Expand read-only object";
          button.addEventListener("click", () => send({ action: "scope", objectKey: variable.objectKey! }));
        } else {
          appendProperties(container, [variable]);
        }
      }
      if (!variables.length) appendEmpty(container, paused ? "Select or load a scope to inspect its values." : "Scope values are available while paused.");
    });
    const breakpoints = currentState?.breakpoints.filter((breakpoint) => scripts.some((script) => script.key === breakpoint.scriptKey)) ?? [];
    renderChanged("breakpoints", [breakpoints, scripts], () => {
      const container = element("source-breakpoints");
      container.replaceChildren();
      for (const breakpoint of breakpoints) {
        const script = scripts.find((entry) => entry.key === breakpoint.scriptKey)!;
        const button = appendText(container, "button", `${scriptName(script)}:${breakpoint.actualLineNumber + 1}${breakpoint.actualLineNumber !== breakpoint.lineNumber ? ` (requested ${breakpoint.lineNumber + 1})` : ""}`, "runtime-list-item") as HTMLButtonElement;
        button.type = "button";
        button.title = `Remove breakpoint: ${button.textContent}`;
        button.addEventListener("click", () => send({ action: "breakpoint", scriptKey: breakpoint.scriptKey, lineNumber: breakpoint.lineNumber, enabled: false, condition: "" }));
      }
      if (!breakpoints.length) appendEmpty(container, "No breakpoints. Click a line number to add one.");
    });
  }

  function renderNetworkDetails(): void {
    const requestKey = requestedRequestKey ?? state?.network.details?.requestKey;
    const capturedDetails = state?.network.details;
    const details = capturedDetails?.requestKey === requestKey ? capturedDetails : null;
    const request = state?.network.requests.find((entry) => entry.key === requestKey);
    renderChanged("network-details", [request, details], () => {
      const container = element("network-details");
      const scrollTop = container.scrollTop;
      container.replaceChildren();
      if (!request || !details) { appendEmpty(container, request ? "Loading captured request details..." : "Select a request to inspect headers and text bodies."); return; }
      appendText(container, "div", `${request.method} ${request.url}`, "runtime-heading");
      if (request.error) appendText(container, "div", request.error, "runtime-note runtime-failed");
      appendText(container, "div", "Request Headers", "runtime-heading");
      appendProperties(container, details.requestHeaders);
      appendText(container, "div", "Response Headers", "runtime-heading");
      appendProperties(container, details.responseHeaders);
      appendText(container, "div", "Request body", "runtime-heading");
      appendText(container, "pre", details.requestBody || "(empty or unavailable)");
      appendText(container, "div", "Response text", "runtime-heading");
      if (details.bodyTruncated) appendText(container, "div", "Response text is truncated / \u54cd\u5e94\u6587\u672c\u5df2\u622a\u65ad\u3002", "runtime-note runtime-warning");
      appendText(container, "pre", details.body || "(empty or unavailable)");
      container.scrollTop = scrollTop;
    });
  }

  function renderNetwork(): void {
    const network = state?.network;
    const recording = element<HTMLInputElement>("network-record");
    recording.checked = network?.recording ?? true;
    recording.disabled = !state?.connected;
    setDisabled("network-clear", !network?.requests.length);
    setDisabled("network-export", !network?.requests.length);
    const types = [...new Set(network?.requests.map((request) => request.type) ?? [])].sort();
    renderChanged("network-types", types, () => {
      const selectedType = types.includes(networkType.value) ? networkType.value : "all";
      replaceOptions(networkType, [{ value: "all", text: "All types" }, ...types.map((type) => ({ value: type, text: type || "(unknown)" }))], selectedType);
    });
    const query = networkFilter.value.toLocaleLowerCase();
    const requests = (network?.requests ?? []).filter((request) =>
      (networkTargetFilter.value === "all" || request.targetId === state?.selectedTargetId) &&
      (networkType.value === "all" || request.type === networkType.value) &&
      `${request.method} ${request.url} ${request.status ?? ""} ${request.type} ${request.mimeType} ${request.error}`.toLocaleLowerCase().includes(query));
    const requestKey = requestedRequestKey ?? network?.details?.requestKey;
    renderChanged("network-requests", [requests, requestKey], () => {
      const container = element("network-requests");
      const scrollContainer = container.parentElement!.parentElement!;
      const scrollTop = scrollContainer.scrollTop;
      container.replaceChildren();
      for (const request of requests) {
        const row = appendTableRow(container, [request.method, request.failed ? "Failed" : request.status === null ? "Pending" : String(request.status), request.type, request.url,
          formatDuration(request.durationMs), formatBytes(request.transferBytes)]);
        row.dataset.requestKey = request.key;
        row.tabIndex = 0;
        row.title = `${request.url}${request.error ? `\n${request.error}` : ""}${request.finished ? "" : "\nIn progress"}`;
        row.setAttribute("aria-selected", String(request.key === requestKey));
        if (request.failed) row.className = "runtime-failed";
        const select = () => { requestedRequestKey = request.key; send({ action: "network.select", requestKey: request.key }); renderNetwork(); };
        row.addEventListener("click", select);
        row.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(); } });
      }
      scrollContainer.scrollTop = scrollTop;
    });
    element("network-empty").hidden = requests.length !== 0;
    element("network-empty").textContent = network?.requests.length ? "No requests match the current filters." : "No captured requests. Recording applies to live runtime targets.";
    element("network-summary").textContent = `${requests.length} / ${network?.requests.length ?? 0} requests${network?.dropped ? `; ${network.dropped} older requests dropped (bounded capture)` : ""}`;
    renderNetworkDetails();
  }

  function renderPerformance(): void {
    const performance = state?.performance;
    const connected = !!state?.connected && !!state.selectedTargetId;
    setDisabled("performance-start", !connected || !!performance?.recording);
    setDisabled("performance-stop", !connected || !performance?.recording);
    setDisabled("performance-export", !performance?.canExport);
    element("performance-summary").textContent = `${performance?.recording ? "Recording" : "Stopped"} | ${formatDuration(performance?.durationMs ?? 0)} | ${performance?.samples ?? 0} samples`;
    renderChanged("performance-metrics", performance?.metrics, () => {
      const container = element("performance-metrics");
      container.replaceChildren();
      appendProperties(container, performance?.metrics ?? []);
    });
    renderChanged("performance-functions", [performance?.functions, performance?.recording, performanceSort.value], () => {
      const container = element("performance-functions");
      container.replaceChildren();
      const functions = [...performance?.functions ?? []].sort((first, second) => performanceSort.value === "total" ? second.totalMs - first.totalMs : second.selfMs - first.selfMs);
      for (const entry of functions) appendTableRow(container, [entry.name || "(anonymous)", `${entry.url || "(runtime)"}:${entry.lineNumber + 1}`, entry.selfMs.toFixed(2), entry.totalMs.toFixed(2)]);
      element("performance-empty").hidden = functions.length !== 0;
      element("performance-empty").textContent = performance?.recording ? "Recording CPU samples. Stop to inspect the profile." : "No recorded CPU profile. Start a recording on the current target.";
    });
  }

  function renderMemory(): void {
    const memory = state?.memory;
    const connected = !!state?.connected && !!state.selectedTargetId;
    setDisabled("memory-refresh", !connected);
    setDisabled("memory-start", !connected || !!memory?.sampling);
    setDisabled("memory-stop", !connected || !memory?.sampling);
    setDisabled("memory-export", !memory?.canExport);
    element("memory-summary").textContent = `${memory?.sampling ? "Sampling" : "Sampling stopped"} | ${formatBytes(memory?.sampledBytes ?? 0)} sampled`;
    renderChanged("memory-heap", [memory?.heapUsedBytes, memory?.heapTotalBytes], () => {
      const container = element("memory-heap");
      container.replaceChildren();
      appendProperties(container, [{ name: "JS heap used", value: formatBytes(memory?.heapUsedBytes ?? 0) }, { name: "JS heap total", value: formatBytes(memory?.heapTotalBytes ?? 0) }]);
    });
    renderChanged("memory-history", memory?.history, () => {
      const container = element("memory-history");
      container.replaceChildren();
      for (const entry of memory?.history ?? []) appendTableRow(container, [formatTime(entry.timestamp), formatBytes(entry.usedBytes), formatBytes(entry.totalBytes)]);
    });
    renderChanged("memory-allocations", [memory?.allocations, memory?.sampling, memory?.canExport], () => {
      const container = element("memory-allocations");
      container.replaceChildren();
      const allocations = [...memory?.allocations ?? []].sort((first, second) => second.bytes - first.bytes);
      for (const entry of allocations) appendTableRow(container, [entry.name || "(anonymous)", `${entry.url || "(runtime)"}:${entry.lineNumber + 1}`, formatBytes(entry.bytes)]);
      element("memory-empty").hidden = allocations.length !== 0;
      element("memory-empty").textContent = memory?.sampling ? "Sampling allocations. Stop to inspect the allocation profile."
        : memory?.canExport ? "Sampling completed with no retained allocation samples. The captured profile is available for export."
        : "No allocation profile. Start sampling to capture real allocations.";
    });
  }

  function renderAppData(): void {
    const appdata = state?.appdata;
    setDisabled("appdata-refresh", !state?.connected);
    element("appdata-summary").textContent = appdata ? `Captured ${formatTime(appdata.capturedAt)} | ${appdata.pages.length} page(s)` : "Not captured";
    element("appdata-truncated").hidden = !appdata?.truncated;
    const query = appdataFilter.value.toLocaleLowerCase();
    renderChanged("appdata-content", [appdata, query], () => {
      const container = element("appdata-content");
      const scrollTop = container.scrollTop;
      container.replaceChildren();
      if (!appdata) { appendEmpty(container, "Refresh to read the live application's globalData and page.data as JSON."); return; }
      let matches = 0;
      if (!query || `globaldata ${appdata.globalData}`.toLocaleLowerCase().includes(query)) {
        appendText(container, "div", "globalData", "runtime-heading");
        appendText(container, "pre", appdata.globalData);
        matches += 1;
      }
      for (const page of appdata.pages) {
        if (query && !`${page.id} ${page.route} ${page.data}`.toLocaleLowerCase().includes(query)) continue;
        const details = document.createElement("details");
        details.open = true;
        appendText(details, "summary", `${page.route || "(unknown route)"} [${page.id}] - page.data`);
        appendText(details, "pre", page.data);
        container.append(details);
        matches += 1;
      }
      if (!matches) appendEmpty(container, "No captured JSON documents match the search.");
      container.scrollTop = scrollTop;
    });
  }

  function renderActivePanel(): void {
    if (activePanel === "sources") renderSources();
    else if (activePanel === "network") renderNetwork();
    else if (activePanel === "performance") renderPerformance();
    else if (activePanel === "memory") renderMemory();
    else if (activePanel === "appdata") renderAppData();
  }

  targetSelect.addEventListener("change", () => { if (targetSelect.value) send({ action: "target", targetId: targetSelect.value }); });
  element("runtime-refresh").addEventListener("click", () => send({ action: "refresh" }));
  scriptFilter.addEventListener("input", renderSources);
  const executionControls = { "source-pause": "pause", "source-resume": "resume", "source-step-over": "stepOver", "source-step-into": "stepInto", "source-step-out": "stepOut" } as const;
  for (const [identifier, control] of Object.entries(executionControls)) element(identifier).addEventListener("click", () => send({ action: "debug", control }));
  element<HTMLInputElement>("source-exceptions").addEventListener("change", (event) => send({ action: "exceptions", enabled: (event.currentTarget as HTMLInputElement).checked }));
  scopeSelect.addEventListener("change", () => { selectedScopeKey = scopeSelect.value; if (selectedScopeKey) send({ action: "scope", objectKey: selectedScopeKey }); });
  element("source-scope-load").addEventListener("click", () => { if (scopeSelect.value) send({ action: "scope", objectKey: scopeSelect.value }); });
  element<HTMLInputElement>("network-record").addEventListener("change", (event) => send({ action: "network.record", enabled: (event.currentTarget as HTMLInputElement).checked }));
  element("network-clear").addEventListener("click", () => { requestedRequestKey = null; send({ action: "network.clear" }); });
  networkFilter.addEventListener("input", renderNetwork);
  networkType.addEventListener("change", renderNetwork);
  networkTargetFilter.addEventListener("change", renderNetwork);
  performanceSort.addEventListener("change", renderPerformance);
  appdataFilter.addEventListener("input", renderAppData);
  const actions = { "performance-start": "profile.start", "performance-stop": "profile.stop", "memory-refresh": "memory.refresh", "memory-start": "memory.start", "memory-stop": "memory.stop", "appdata-refresh": "appdata.refresh" } as const;
  for (const [identifier, action] of Object.entries(actions)) element(identifier).addEventListener("click", () => send({ action }));
  const exportControls = { "performance-export": "cpu", "memory-export": "heap", "network-export": "network" } as const;
  for (const [identifier, artifact] of Object.entries(exportControls)) element(identifier).addEventListener("click", () => send({ action: "export", artifact }));

  window.addEventListener("message", (event: MessageEvent<{ kind: string; nonce: string; state: RuntimeDebugState }>) => {
    const message = event.data;
    if (!message || message.nonce !== nonce || message.kind !== "runtime-debug.update") return;
    const nextState = message.state;
    if (state?.epoch !== nextState.epoch || state.selectedTargetId !== nextState.selectedTargetId) {
      requestedScriptKey = null;
      requestedRequestKey = null;
      selectedScopeKey = "";
      renderKeys.clear();
    }
    state = nextState;
    if (requestedScriptKey === state.source?.scriptKey) requestedScriptKey = null;
    if (requestedRequestKey && !state.network.requests.some((request) => request.key === requestedRequestKey)) requestedRequestKey = null;
    renderShared();
    renderActivePanel();
  });
  renderShared();
  return {
    activate(panel): void {
      if (activePanel === panel) return;
      activePanel = panel;
      element("runtime-toolbar").hidden = panel === null;
      element("runtime-status").hidden = panel === null;
      renderActivePanel();
    },
  };
}
