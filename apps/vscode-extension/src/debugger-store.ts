import { Buffer } from "node:buffer";
import type { BuildEvent } from "@dimina-studio/contracts";
import type { PreviewConsoleEntry } from "../../../packages/contracts/src/preview-console.js";

export type DebuggerChannel = "console" | "build";
export type DebuggerEntry = Readonly<PreviewConsoleEntry & { sequence: number }>;

export interface DebuggerChannelSnapshot {
  readonly entries: readonly DebuggerEntry[];
  readonly generation: number;
  readonly dropped: number;
  readonly bytes: number;
}

export interface DebuggerSnapshot {
  readonly projectName: string;
  readonly preserveLogs: boolean;
  readonly channels: Readonly<Record<DebuggerChannel, DebuggerChannelSnapshot>>;
}

export interface DebuggerStoreLimits {
  maximumEntries: number;
  maximumBytes: number;
}

interface BufferedChannel {
  entries: { entry: DebuggerEntry; bytes: number }[];
  generation: number;
  dropped: number;
  bytes: number;
}

const maximumTextLength = 4_000;
const defaultLimits: Readonly<DebuggerStoreLimits> = Object.freeze({ maximumEntries: 500, maximumBytes: 1_000_000 });
const consoleLevels = new Set(["log", "info", "warn", "error", "debug"]);
const consoleSources = new Set(["service", "render", "host"]);

// Read only data properties: logging must never execute an object's accessor or coercion hook.
function readOwnValue(value: unknown, property: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, property);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function cleanText(text: string): string {
  return text
    .slice(0, maximumTextLength * 4)
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\|$)/g, "")
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .slice(0, maximumTextLength);
}

function readConsoleEntry(value: unknown): PreviewConsoleEntry | undefined {
  const level = readOwnValue(value, "level");
  const source = readOwnValue(value, "source");
  const text = readOwnValue(value, "text");
  const timestamp = readOwnValue(value, "timestamp");
  if (typeof level !== "string" || !consoleLevels.has(level) ||
      typeof source !== "string" || !consoleSources.has(source) || typeof text !== "string" ||
      typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp < 0 || timestamp > 8.64e15) return undefined;
  return { level: level as PreviewConsoleEntry["level"], source: source as PreviewConsoleEntry["source"], text: cleanText(text), timestamp };
}

function createChannel(): BufferedChannel {
  return { entries: [], generation: 0, dropped: 0, bytes: 0 };
}

export class DebuggerStore {
  private readonly limits: Readonly<DebuggerStoreLimits>;
  private readonly channels: Record<DebuggerChannel, BufferedChannel> = { console: createChannel(), build: createChannel() };
  private readonly buildStatuses = new Map<string, BuildEvent["status"]>();
  private projectName = "";
  private projectIdentity = "";
  private preserveLogs = false;
  private sequence = 0;
  private changeRevision = 0;

  constructor(limits: Partial<DebuggerStoreLimits> = {}) {
    const maximumEntries = limits.maximumEntries ?? defaultLimits.maximumEntries;
    const maximumBytes = limits.maximumBytes ?? defaultLimits.maximumBytes;
    if (!Number.isInteger(maximumEntries) || maximumEntries < 1 || maximumEntries > defaultLimits.maximumEntries ||
        !Number.isInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > defaultLimits.maximumBytes) {
      throw new RangeError("Debugger limits must be positive integers within 500 entries and 1,000,000 bytes per channel.");
    }
    this.limits = Object.freeze({ maximumEntries, maximumBytes });
  }

  get revision(): number { return this.changeRevision; }

  setProject(projectName: string, projectIdentity = projectName): void {
    const normalizedName = typeof projectName === "string" ? cleanText(projectName).slice(0, 200) : "";
    const normalizedIdentity = typeof projectIdentity === "string" ? projectIdentity.slice(0, 8_192) : normalizedName;
    if (this.projectName === normalizedName && this.projectIdentity === normalizedIdentity) return;
    const changedProject = this.projectIdentity !== normalizedIdentity;
    this.projectName = normalizedName;
    this.projectIdentity = normalizedIdentity;
    if (changedProject) {
      this.clear("console");
      this.clear("build");
      this.buildStatuses.clear();
    }
    this.changeRevision += 1;
  }

  setPreserveLogs(enabled: boolean): void {
    if (typeof enabled !== "boolean" || this.preserveLogs === enabled) return;
    this.preserveLogs = enabled;
    this.changeRevision += 1;
  }

  beginSession(buildId: string): void {
    if (typeof buildId !== "string" || buildId.length === 0 || buildId.length > 200) return;
    if (!this.preserveLogs) this.clear("console");
  }

  appendConsole(entries: readonly PreviewConsoleEntry[], identity: { sessionId: string; buildId: string }): void {
    const buildId = readOwnValue(identity, "buildId");
    const sessionId = readOwnValue(identity, "sessionId");
    if (!Array.isArray(entries) || typeof buildId !== "string" || !buildId || buildId.length > 200 ||
        typeof sessionId !== "string" || !sessionId || sessionId.length > 200) return;
    // PreviewPanel authorizes both visible and loading sessions. Do not bind to whichever logs first.
    // Process a bounded tail even when a caller passes an unexpectedly large batch.
    const startIndex = Math.max(0, entries.length - this.limits.maximumEntries);
    if (startIndex > 0) this.noteDropped("console", startIndex);
    for (let entryIndex = startIndex; entryIndex < entries.length; entryIndex += 1) {
      const entry = readConsoleEntry(readOwnValue(entries, String(entryIndex)));
      if (entry) this.appendEntry("console", entry);
    }
  }

  appendBuild(event: BuildEvent): void {
    const buildId = readOwnValue(event, "buildId");
    const status = readOwnValue(event, "status");
    if (typeof buildId !== "string" || buildId.length === 0 || buildId.length > 200 ||
        (status !== "queued" && status !== "running" && status !== "succeeded" && status !== "failed" && status !== "cancelled")) return;
    const previousStatus = this.buildStatuses.get(buildId);
    const terminal = status === "succeeded" || status === "failed" || status === "cancelled";
    if (terminal && previousStatus === status) return;
    this.buildStatuses.delete(buildId);
    this.buildStatuses.set(buildId, status);
    if (this.buildStatuses.size > 100) this.buildStatuses.delete(this.buildStatuses.keys().next().value!);

    const message = readOwnValue(event, "message");
    if (typeof message === "string" && cleanText(message).trim()) {
      this.appendHostEntry("build", status === "failed" ? "error" : "info", message);
    }
    if (status === "queued" && previousStatus === undefined) {
      this.appendHostEntry("build", "info", `\u7b49\u5f85\u7f16\u8bd1 [${buildId.slice(0, 8)}]`);
    } else if (status === "running" && previousStatus !== "running" && !(typeof message === "string" && cleanText(message).trim())) {
      this.appendHostEntry("build", "info", `\u5f00\u59cb\u7f16\u8bd1 [${buildId.slice(0, 8)}]`);
    }
    if (!terminal) return;

    const diagnostics = readOwnValue(event, "diagnostics");
    if (Array.isArray(diagnostics)) {
      const diagnosticCount = Math.min(diagnostics.length, this.limits.maximumEntries);
      for (let diagnosticIndex = 0; diagnosticIndex < diagnosticCount; diagnosticIndex += 1) {
        this.appendDiagnostic(readOwnValue(diagnostics, String(diagnosticIndex)));
      }
      if (diagnostics.length > diagnosticCount) this.noteDropped("build", diagnostics.length - diagnosticCount);
    }
    const summary = status === "succeeded" ? "\u7f16\u8bd1\u6210\u529f" : status === "failed" ? "\u7f16\u8bd1\u5931\u8d25" : "\u7f16\u8bd1\u5df2\u53d6\u6d88";
    this.appendHostEntry("build", status === "failed" ? "error" : status === "cancelled" ? "warn" : "info", `${summary} [${buildId.slice(0, 8)}]`);
  }

  reportError(message: string): void {
    if (typeof message === "string") this.appendHostEntry("console", "error", message);
  }

  clear(channel: DebuggerChannel): void {
    if (channel !== "console" && channel !== "build") return;
    const buffer = this.channels[channel];
    buffer.entries = [];
    buffer.bytes = 0;
    buffer.dropped = 0;
    buffer.generation += 1;
    this.changeRevision += 1;
  }

  snapshot(): DebuggerSnapshot {
    const snapshotChannel = (channel: DebuggerChannel): DebuggerChannelSnapshot => {
      const buffer = this.channels[channel];
      return Object.freeze({
        entries: Object.freeze(buffer.entries.map((buffered) => buffered.entry)),
        generation: buffer.generation, dropped: buffer.dropped, bytes: buffer.bytes,
      });
    };
    return Object.freeze({
      projectName: this.projectName, preserveLogs: this.preserveLogs,
      channels: Object.freeze({ console: snapshotChannel("console"), build: snapshotChannel("build") }),
    });
  }

  private appendDiagnostic(diagnostic: unknown): void {
    const message = readOwnValue(diagnostic, "message");
    const severity = readOwnValue(diagnostic, "severity");
    if (typeof message !== "string" || (severity !== "error" && severity !== "warning" && severity !== "info")) return;
    const file = readOwnValue(diagnostic, "file");
    const line = readOwnValue(diagnostic, "line");
    const column = readOwnValue(diagnostic, "column");
    let location = typeof file === "string" ? cleanText(file).slice(0, 1_024) : "";
    if (location && typeof line === "number" && Number.isSafeInteger(line) && line > 0) {
      location += `:${line}`;
      if (typeof column === "number" && Number.isSafeInteger(column) && column > 0) location += `:${column}`;
    }
    this.appendHostEntry("build", severity === "warning" ? "warn" : severity, location ? `${location} ${message}` : message);
  }

  private appendHostEntry(channel: DebuggerChannel, level: PreviewConsoleEntry["level"], text: string): void {
    this.appendEntry(channel, { level, source: "host", text: cleanText(text), timestamp: Date.now() });
  }

  private appendEntry(channel: DebuggerChannel, value: PreviewConsoleEntry): void {
    const buffer = this.channels[channel];
    const entry = Object.freeze({ ...value, sequence: ++this.sequence });
    const bytes = Buffer.byteLength(entry.text, "utf8") + 128;
    buffer.entries.push({ entry, bytes });
    buffer.bytes += bytes;
    while (buffer.entries.length > this.limits.maximumEntries || buffer.bytes > this.limits.maximumBytes) {
      const removed = buffer.entries.shift()!;
      buffer.bytes -= removed.bytes;
      buffer.dropped = Math.min(Number.MAX_SAFE_INTEGER, buffer.dropped + 1);
    }
    this.changeRevision += 1;
  }

  private noteDropped(channel: DebuggerChannel, count: number): void {
    this.channels[channel].dropped = Math.min(Number.MAX_SAFE_INTEGER, this.channels[channel].dropped + count);
    this.changeRevision += 1;
  }
}
