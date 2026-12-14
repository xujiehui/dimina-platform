import { PREVIEW_CONSOLE_BATCH_LIMIT, parsePreviewConsoleEntry, type PreviewConsoleEntry } from "../../contracts/src/preview-console.js";
import { installConsoleCapture } from "./console-capture.js";

interface ConsoleRelayOptions {
  mount: HTMLElement;
  prefixUrl: URL;
  sessionId: string;
  buildId: string;
}

export function installPreviewConsoleRelay(options: ConsoleRelayOptions): () => void {
  const pendingEntries: PreviewConsoleEntry[] = [];
  const serviceUrl = new URL("runtime/assets/service.js", options.prefixUrl).href;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let droppedCount = 0;

  function flush(): void {
    flushTimer = undefined;
    if (disposed) return;
    const entries = pendingEntries.splice(0, PREVIEW_CONSOLE_BATCH_LIMIT);
    if (droppedCount && entries.length < PREVIEW_CONSOLE_BATCH_LIMIT) {
      entries.push({ source: "host", level: "warn", text: `[Console] ${droppedCount} messages omitted while the console was busy.`, timestamp: Date.now() });
      droppedCount = 0;
    }
    if (entries.length) window.parent.postMessage({
      kind: "dimina.preview.console", sessionId: options.sessionId, buildId: options.buildId, entries,
    }, "*");
    if (pendingEntries.length || droppedCount) flushTimer = setTimeout(flush, 100);
  }

  function enqueue(entry: PreviewConsoleEntry): void {
    if (disposed) return;
    if (pendingEntries.length >= 100) { droppedCount += 1; return; }
    const redactedText = entry.text.split(options.prefixUrl.href).join("[preview]/")
      .split(options.prefixUrl.pathname).join("[preview]/");
    pendingEntries.push({ ...entry, text: redactedText });
    flushTimer ??= setTimeout(flush, 100);
  }

  const restoreHostConsole = installConsoleCapture("host", enqueue);
  const OriginalWorker = window.Worker;
  class ConsoleObservedWorker extends OriginalWorker {
    constructor(scriptUrl: string | URL, workerOptions?: WorkerOptions) {
      super(scriptUrl, workerOptions);
      if (new URL(scriptUrl, window.location.href).href !== serviceUrl) return;
      // Observe only the pinned service Worker before the container installs its business listener.
      this.addEventListener("message", (event: MessageEvent) => {
        if (disposed || !event.data || event.data.kind !== "dimina.console.capture") return;
        event.stopImmediatePropagation();
        if (Object.keys(event.data).length !== 2) return;
        const entry = parsePreviewConsoleEntry(event.data.entry);
        if (entry?.source === "service") enqueue(entry);
      });
    }
  }
  window.Worker = ConsoleObservedWorker;
  const handleRenderMessage = (event: MessageEvent) => {
    if (disposed || event.origin !== window.location.origin || !event.data || event.data.kind !== "dimina.console.capture" ||
        Object.keys(event.data).length !== 2) return;
    const authorizedFrame = [...options.mount.querySelectorAll<HTMLIFrameElement>("iframe.dimina-native-webview__window")]
      .some((frame) => frame.contentWindow === event.source);
    if (!authorizedFrame) return;
    const entry = parsePreviewConsoleEntry(event.data.entry);
    if (entry?.source === "render") enqueue(entry);
  };
  window.addEventListener("message", handleRenderMessage);

  return () => {
    disposed = true;
    if (flushTimer) clearTimeout(flushTimer);
    pendingEntries.length = 0;
    restoreHostConsole();
    if (window.Worker === ConsoleObservedWorker) window.Worker = OriginalWorker;
    window.removeEventListener("message", handleRenderMessage);
  };
}
