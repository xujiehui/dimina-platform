export type RuntimeDebugPanel = "sources" | "network" | "performance" | "memory" | "appdata";
export const APPDATA_SNAPSHOT_EXPRESSION = "globalThis.__diminaDebugSnapshot?.() ?? null";

export type RuntimeDebugCommand =
  | { action: "refresh" | "network.clear" | "profile.start" | "profile.stop" | "memory.refresh" | "memory.start" | "memory.stop" | "appdata.refresh" }
  | { action: "target"; targetId: string }
  | { action: "source"; scriptKey: string }
  | { action: "breakpoint"; scriptKey: string; lineNumber: number; enabled: boolean; condition: string }
  | { action: "debug"; control: "pause" | "resume" | "stepOver" | "stepInto" | "stepOut" }
  | { action: "exceptions" | "network.record"; enabled: boolean }
  | { action: "scope"; objectKey: string }
  | { action: "frame"; frameKey: string }
  | { action: "network.select"; requestKey: string }
  | { action: "export"; artifact: "cpu" | "heap" | "network" };

export interface DebugProperty { name: string; value: string; objectKey?: string }
export interface DebugScript { key: string; targetId: string; url: string; startLine: number }
export interface DebugBreakpoint {
  key: string;
  scriptKey: string;
  lineNumber: number;
  actualLineNumber: number;
  condition: string;
}
export interface DebugStackFrame {
  key: string;
  name: string;
  url: string;
  lineNumber: number;
  scriptKey: string | null;
  scopes: { name: string; objectKey: string }[];
}
export interface DebugNetworkRequest {
  key: string;
  targetId: string;
  method: string;
  url: string;
  type: string;
  status: number | null;
  mimeType: string;
  startedAt: number;
  durationMs: number;
  transferBytes: number;
  finished: boolean;
  failed: boolean;
  error: string;
}
export interface DebugNetworkDetails {
  requestKey: string;
  requestHeaders: DebugProperty[];
  responseHeaders: DebugProperty[];
  requestBody: string;
  body: string;
  bodyTruncated: boolean;
}
export interface DebugProfileFunction { name: string; url: string; lineNumber: number; selfMs: number; totalMs: number }
export interface DebugAllocation { name: string; url: string; lineNumber: number; bytes: number }
export interface DebugAppData {
  capturedAt: number;
  globalData: string;
  pages: { id: string; route: string; data: string }[];
  truncated: boolean;
}

export interface RuntimeDebugState {
  epoch: number;
  connected: boolean;
  status: string;
  error: string;
  targets: { id: string; label: string; type: "worker" | "iframe"; paused: boolean }[];
  selectedTargetId: string | null;
  scripts: DebugScript[];
  source: { scriptKey: string; text: string; truncated: boolean } | null;
  breakpoints: DebugBreakpoint[];
  pause: { targetId: string; reason: string; frames: DebugStackFrame[] } | null;
  selectedFrameKey: string | null;
  scopeTitle: string;
  variables: DebugProperty[];
  pauseOnExceptions: boolean;
  network: {
    recording: boolean;
    dropped: number;
    requests: DebugNetworkRequest[];
    details: DebugNetworkDetails | null;
  };
  performance: {
    recording: boolean;
    startedAt: number | null;
    durationMs: number;
    samples: number;
    functions: DebugProfileFunction[];
    metrics: DebugProperty[];
    canExport: boolean;
  };
  memory: {
    sampling: boolean;
    heapUsedBytes: number;
    heapTotalBytes: number;
    history: { timestamp: number; usedBytes: number; totalBytes: number }[];
    allocations: DebugAllocation[];
    sampledBytes: number;
    canExport: boolean;
  };
  appdata: DebugAppData | null;
}

export function createRuntimeDebugState(epoch = 0): RuntimeDebugState {
  return {
    epoch, connected: false, status: "Open a live preview to connect the runtime debugger.", error: "",
    targets: [], selectedTargetId: null, scripts: [], source: null, breakpoints: [], pause: null,
    selectedFrameKey: null, scopeTitle: "", variables: [], pauseOnExceptions: false,
    network: { recording: true, dropped: 0, requests: [], details: null },
    performance: { recording: false, startedAt: null, durationMs: 0, samples: 0, functions: [], metrics: [], canExport: false },
    memory: { sampling: false, heapUsedBytes: 0, heapTotalBytes: 0, history: [], allocations: [], sampledBytes: 0, canExport: false },
    appdata: null,
  };
}

export function parseRuntimeDebugCommand(value: unknown): RuntimeDebugCommand | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.values(descriptors).some((descriptor) => !("value" in descriptor))) return;
  const candidate = Object.fromEntries(Object.entries(descriptors).map(([name, descriptor]) => [name, descriptor.value]));
  const action = candidate.action;
  const keysMatch = (...keys: string[]) => Object.keys(candidate).length === keys.length + 1 && keys.every((key) => Object.hasOwn(candidate, key));
  const isKey = (key: unknown): key is string => typeof key === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(key);
  if (["refresh", "network.clear", "profile.start", "profile.stop", "memory.refresh", "memory.start", "memory.stop", "appdata.refresh"].includes(action) && keysMatch()) {
    return { action } as RuntimeDebugCommand;
  }
  if (action === "target" && keysMatch("targetId") && isKey(candidate.targetId)) return { action, targetId: candidate.targetId };
  if (action === "source" && keysMatch("scriptKey") && isKey(candidate.scriptKey)) return { action, scriptKey: candidate.scriptKey };
  if (action === "breakpoint" && keysMatch("scriptKey", "lineNumber", "enabled", "condition") && isKey(candidate.scriptKey) &&
      Number.isSafeInteger(candidate.lineNumber) && candidate.lineNumber >= 0 && candidate.lineNumber <= 1_000_000 &&
      typeof candidate.enabled === "boolean" && typeof candidate.condition === "string" && candidate.condition.length <= 500) {
    return { action, scriptKey: candidate.scriptKey, lineNumber: candidate.lineNumber, enabled: candidate.enabled, condition: candidate.condition };
  }
  if (action === "debug" && keysMatch("control") && ["pause", "resume", "stepOver", "stepInto", "stepOut"].includes(candidate.control)) {
    return { action, control: candidate.control } as RuntimeDebugCommand;
  }
  if ((action === "exceptions" || action === "network.record") && keysMatch("enabled") && typeof candidate.enabled === "boolean") return { action, enabled: candidate.enabled };
  if (action === "scope" && keysMatch("objectKey") && isKey(candidate.objectKey)) return { action, objectKey: candidate.objectKey };
  if (action === "frame" && keysMatch("frameKey") && isKey(candidate.frameKey)) return { action, frameKey: candidate.frameKey };
  if (action === "network.select" && keysMatch("requestKey") && isKey(candidate.requestKey)) return { action, requestKey: candidate.requestKey };
  if (action === "export" && keysMatch("artifact") && ["cpu", "heap", "network"].includes(candidate.artifact)) return { action, artifact: candidate.artifact } as RuntimeDebugCommand;
  return;
}
