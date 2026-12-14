import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import type { ToolPreviewSession } from "@dimina-studio/contracts/tool-service";
import {
  APPDATA_SNAPSHOT_EXPRESSION, createRuntimeDebugState, parseRuntimeDebugCommand,
  type DebugBreakpoint, type DebugNetworkDetails, type DebugNetworkRequest, type DebugProperty,
  type DebugScript, type DebugStackFrame, type RuntimeDebugCommand, type RuntimeDebugState,
} from "../../../packages/contracts/src/runtime-debug.js";
import { RuntimeDebugClient, type RuntimeDebugEvent } from "./runtime-debug-client.js";
import { summarizeCpuProfile, summarizeHeapProfile } from "./debug-profile.js";

const SOURCE_LIMIT = 512 * 1024;
const BODY_LIMIT = 64 * 1024;
const PROFILE_LIMIT = 6 * 1024 * 1024;
const RECORDING_LIMIT_MS = 60_000;

type ProtocolValue = Record<string, unknown>;
type TargetType = "worker" | "iframe";

interface TargetReference {
  id: string;
  type: TargetType;
  pauseVersion: number;
  pause: RuntimeDebugState["pause"];
}

interface ScriptReference { script: DebugScript; scriptId: string; target: TargetReference }
interface BreakpointReference { breakpoint: DebugBreakpoint; breakpointId: string; script: ScriptReference }
interface ObjectReference { objectId: string; target: TargetReference; pauseVersion: number }
interface FrameReference { frame: DebugStackFrame; callFrameId: string; target: TargetReference; pauseVersion: number }
interface NetworkReference {
  key: string;
  requestId: string;
  target: TargetReference;
  startedTimestamp: number;
  entry: DebugNetworkRequest;
  details: DebugNetworkDetails;
  bodyLoaded: boolean;
}
interface RecordingReference {
  target: TargetReference;
  timer?: ReturnType<typeof setTimeout>;
  start?: Promise<void>;
  stop?: Promise<void>;
}
interface SessionReference {
  client: RuntimeDebugClient;
  session: ToolPreviewSession;
  epoch: number;
  prefix: string;
  ticket: string;
  targets: Map<string, TargetReference>;
  scripts: Map<string, ScriptReference>;
  scriptIds: Map<string, ScriptReference>;
  breakpoints: Map<string, BreakpointReference>;
  breakpointOperations: Map<string, number>;
  objects: Map<string, ObjectReference>;
  frames: Map<string, FrameReference>;
  network: Map<string, NetworkReference>;
  requestIds: Map<string, NetworkReference>;
  targetSelection: number;
  sourceSelection: number;
  scopeSelection: number;
  networkSelection: number;
  cpu?: RecordingReference;
  heap?: RecordingReference;
  cpuProfile?: ProtocolValue;
  heapProfile?: ProtocolValue;
}

class StaleRuntimeSession extends Error {}

function asRecord(value: unknown): ProtocolValue {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ProtocolValue : {};
}

function asArray(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function asString(value: unknown, fallback = ""): string { return typeof value === "string" ? value : fallback; }
function asNumber(value: unknown, fallback = 0): number { return typeof value === "number" && Number.isFinite(value) ? value : fallback; }

function boundText(value: string, limit: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= limit) return { text: value, truncated: false };
  const bytes = Buffer.from(value, "utf8");
  let endIndex = limit;
  while (endIndex > 0 && (bytes[endIndex] & 0xc0) === 0x80) endIndex -= 1;
  return { text: bytes.subarray(0, endIndex).toString("utf8"), truncated: true };
}

/** Owns a preview's debugger independently of whether the bottom view is visible. */
export class RuntimeDebugController implements vscode.Disposable {
  private state = createRuntimeDebugState();
  private active?: SessionReference;
  private disposed = false;
  private closing: Promise<void> = Promise.resolve();

  constructor(
    private readonly onState: (state: RuntimeDebugState) => void,
    private readonly onOutput: (message: string) => void = () => undefined,
  ) {
    this.emit();
  }

  async attach(session: ToolPreviewSession): Promise<void> {
    if (this.disposed) return;
    if (this.active?.session.sessionId === session.sessionId && this.active.session.buildId === session.buildId &&
        this.active.session.url === session.url) return;
    this.disconnect();
    const previewUrl = new URL(session.url);
    let reference!: SessionReference;
    const client = new RuntimeDebugClient(
      (event) => this.receive(reference, event),
      (error) => {
        if (!this.isCurrent(reference)) return;
        const message = this.redact(reference, error.message);
        this.disconnect();
        this.state.status = "Runtime debugger disconnected.";
        this.state.error = message;
        this.emit();
        this.onOutput(message);
      },
    );
    reference = {
      client, session: { ...session }, epoch: this.state.epoch,
      prefix: `${previewUrl.origin}${previewUrl.pathname.slice(0, previewUrl.pathname.lastIndexOf("/") + 1)}`,
      ticket: previewUrl.pathname.split("/")[1] ?? "",
      targets: new Map(), scripts: new Map(), scriptIds: new Map(), breakpoints: new Map(),
      breakpointOperations: new Map(), objects: new Map(), frames: new Map(), network: new Map(), requestIds: new Map(),
      targetSelection: 0, sourceSelection: 0, scopeSelection: 0, networkSelection: 0,
    };
    this.active = reference;
    this.state.status = "Connecting to the private preview runtime bridge...";
    this.emit();
    try {
      // A window has one owned Electron debugger. Release the previous owner
      // before opening the replacement, including when reloads arrive together.
      await this.closing;
      if (!this.isCurrent(reference)) return;
      await client.connect();
      if (!this.isCurrent(reference)) { void client.dispose(session.sessionId); return; }
      const result = await client.open(reference.session);
      if (!this.isCurrent(reference)) { void client.dispose(session.sessionId); return; }
      this.state.connected = true;
      this.state.status = "Connected to the preview runtime (not the IDE).";
      // Bridges may return their initial inventory as well as announcing targets.
      for (const target of asArray(result.targets)) {
        const candidate = asRecord(target);
        this.receive(reference, {
          sessionId: session.sessionId, targetId: asString(candidate.targetId), kind: "target",
          target: candidate as unknown as NonNullable<RuntimeDebugEvent["target"]>,
        });
      }
      this.emit();
    } catch (error) {
      if (!this.isCurrent(reference)) return;
      const message = this.errorMessage(reference, error);
      this.disconnect();
      this.state.status = "Runtime debugger unavailable.";
      this.state.error = message;
      this.emit();
      this.onOutput(message);
    }
  }

  disconnect(): void {
    const previous = this.active;
    this.active = undefined;
    this.state = createRuntimeDebugState(this.state.epoch + 1);
    if (previous) {
      this.clearRecordingTimer(previous.cpu);
      this.clearRecordingTimer(previous.heap);
    }
    this.emit();
    if (previous) this.closing = Promise.all([this.closing, this.close(previous)]).then(() => undefined);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disconnect();
    this.disposed = true;
  }

  async execute(command: RuntimeDebugCommand, epoch: number): Promise<void> {
    const reference = this.active;
    if (!reference || !this.isCurrent(reference) || epoch !== reference.epoch || !this.state.connected) return;
    const validated = parseRuntimeDebugCommand(command);
    if (!validated) return;
    this.state.error = "";
    try {
      switch (validated.action) {
        case "target": this.selectTarget(reference, validated.targetId); break;
        case "source": await this.selectSource(reference, validated.scriptKey); break;
        case "breakpoint": await this.setBreakpoint(reference, validated); break;
        case "debug": {
          const target = this.selectedTarget(reference);
          if (validated.control !== "pause" && !target.pause) throw new Error("The selected runtime is not paused.");
          await this.send(reference, target, `Debugger.${validated.control}`);
          break;
        }
        case "exceptions": {
          for (const target of reference.targets.values()) {
            await this.send(reference, target, "Debugger.setPauseOnExceptions", { state: validated.enabled ? "uncaught" : "none" });
          }
          if (!this.isCurrent(reference)) return;
          this.state.pauseOnExceptions = validated.enabled;
          this.emit();
          break;
        }
        case "frame": await this.selectFrame(reference, validated.frameKey); break;
        case "scope": await this.selectScope(reference, validated.objectKey); break;
        case "network.record": this.state.network.recording = validated.enabled; this.emit(); break;
        case "network.clear":
          reference.networkSelection += 1;
          reference.network.clear();
          reference.requestIds.clear();
          this.state.network.requests = [];
          this.state.network.details = null;
          this.state.network.dropped = 0;
          this.emit();
          break;
        case "network.select": await this.selectNetwork(reference, validated.requestKey); break;
        case "profile.start": await this.startCpu(reference); break;
        case "profile.stop": await this.stopCpu(reference); break;
        case "memory.refresh": await this.refreshHeap(reference); break;
        case "memory.start": await this.startHeap(reference); break;
        case "memory.stop": await this.stopHeap(reference); break;
        case "appdata.refresh": await this.refreshAppData(reference); break;
        case "refresh": await this.refreshMetrics(reference); break;
        case "export": await this.exportArtifact(reference, validated.artifact); break;
      }
    } catch (error) {
      this.report(reference, error);
    }
  }

  private isCurrent(reference: SessionReference): boolean {
    return !this.disposed && this.active === reference && this.state.epoch === reference.epoch;
  }

  private isTargetCurrent(reference: SessionReference, target: TargetReference): boolean {
    return this.isCurrent(reference) && reference.targets.get(target.id) === target;
  }

  private async send(
    reference: SessionReference, target: TargetReference, method: string, params: ProtocolValue = {},
    isSelectionCurrent: () => boolean = () => true,
  ): Promise<ProtocolValue> {
    const isOperationCurrent = () => this.isTargetCurrent(reference, target) && isSelectionCurrent();
    if (!isOperationCurrent()) throw new StaleRuntimeSession();
    try {
      const result = await reference.client.command(reference.session.sessionId, target.id, method, params);
      if (!isOperationCurrent()) throw new StaleRuntimeSession();
      return result;
    } catch (error) {
      if (!isOperationCurrent()) throw new StaleRuntimeSession();
      throw error;
    }
  }

  private emit(): void {
    // The view coalesces updates at 100 ms; never hand it mutable controller state.
    this.onState(structuredClone(this.state));
  }

  private redact(reference: SessionReference, value: string): string {
    let text = value.split(reference.prefix).join("[preview]/");
    if (reference.ticket) text = text.split(reference.ticket).join("[redacted]");
    return text.replace(/\/[a-f0-9]{64}(?=\/|[?#\s"']|$)/gi, "/[redacted]");
  }

  private formatUrl(reference: SessionReference, value: string): string {
    return boundText(this.redact(reference, value), 2_000).text;
  }

  private errorMessage(reference: SessionReference, error: unknown): string {
    return boundText(this.redact(reference, error instanceof Error ? error.message : String(error)), 2_000).text;
  }

  private report(reference: SessionReference, error: unknown): void {
    if (!this.isCurrent(reference) || error instanceof StaleRuntimeSession) return;
    this.state.error = this.errorMessage(reference, error);
    this.emit();
    this.onOutput(this.state.error);
  }

  private selectedTarget(reference: SessionReference): TargetReference {
    const target = reference.targets.get(this.state.selectedTargetId ?? "");
    if (!target) throw new Error("No authorized preview runtime target is available.");
    return target;
  }

  private receive(reference: SessionReference, event: RuntimeDebugEvent): void {
    if (!this.isCurrent(reference) || event.sessionId !== reference.session.sessionId) return;
    if (event.kind === "target") {
      const candidate = event.target;
      if (!candidate || !candidate.targetId || candidate.targetId !== event.targetId ||
          !["worker", "iframe"].includes(candidate.type) || reference.targets.has(candidate.targetId) || reference.targets.size >= 8) return;
      const target: TargetReference = { id: candidate.targetId, type: candidate.type, pauseVersion: 0, pause: null };
      reference.targets.set(target.id, target);
      this.state.targets.push({ id: target.id, type: target.type, label: target.type === "worker" ? "Service (Dedicated Worker)" : "Render Runtime", paused: false });
      const selected = reference.targets.get(this.state.selectedTargetId ?? "");
      if (!selected || (target.type === "worker" && selected.type !== "worker" && !reference.cpu && !reference.heap)) {
        this.selectTarget(reference, target.id);
      } else this.emit();
      void this.initializeTarget(reference, target).catch((error) => this.report(reference, error));
      return;
    }
    const target = reference.targets.get(event.targetId);
    if (!target) return;
    if (event.kind === "removed") { this.removeTarget(reference, target); return; }
    if (event.kind !== "event") return;
    const params = asRecord(event.params);
    switch (event.method) {
      case "Debugger.scriptParsed": this.registerScript(reference, target, params); break;
      case "Debugger.paused": this.pauseTarget(reference, target, params); break;
      case "Debugger.resumed":
        this.clearPause(reference, target);
        if (this.state.selectedTargetId === target.id) this.showPause(target);
        this.emit();
        break;
      case "Debugger.breakpointResolved": {
        const breakpoint = [...reference.breakpoints.values()].find((candidate) => candidate.script.target === target && candidate.breakpointId === params.breakpointId);
        if (breakpoint) { breakpoint.breakpoint.actualLineNumber = asNumber(asRecord(params.location).lineNumber); this.emit(); }
        break;
      }
      case "Network.requestWillBeSent": this.beginRequest(reference, target, params); break;
      case "Network.responseReceived": this.receiveResponse(reference, target, params); break;
      case "Network.loadingFinished": this.finishRequest(reference, target, params, false); break;
      case "Network.loadingFailed": this.finishRequest(reference, target, params, true); break;
    }
  }

  private async initializeTarget(reference: SessionReference, target: TargetReference): Promise<void> {
    for (const method of ["Runtime.enable", "Debugger.enable", "Network.enable", "Profiler.enable", "HeapProfiler.enable"]) {
      await this.send(reference, target, method);
    }
    if (target.type === "iframe") {
      try { await this.send(reference, target, "Performance.enable"); }
      catch (error) { if (!this.isTargetCurrent(reference, target)) throw error; }
    }
    await this.send(reference, target, "Debugger.setPauseOnExceptions", { state: this.state.pauseOnExceptions ? "uncaught" : "none" });
  }

  private selectTarget(reference: SessionReference, targetId: string): void {
    const target = reference.targets.get(targetId);
    if (!target) throw new Error("Unknown preview runtime target.");
    if (this.state.selectedTargetId === targetId) return;
    if (reference.cpu || reference.heap) throw new Error("Stop CPU and heap sampling before switching runtime targets.");
    reference.targetSelection += 1;
    reference.sourceSelection += 1;
    reference.scopeSelection += 1;
    this.state.selectedTargetId = targetId;
    this.state.source = null;
    this.state.appdata = null;
    reference.cpuProfile = undefined;
    reference.heapProfile = undefined;
    const empty = createRuntimeDebugState(reference.epoch);
    this.state.performance = empty.performance;
    this.state.memory = empty.memory;
    this.showPause(target);
    this.emit();
    if (target.pause?.frames[0]) void this.selectFrame(reference, target.pause.frames[0].key).catch((error) => this.report(reference, error));
  }

  private removeTarget(reference: SessionReference, target: TargetReference): void {
    this.clearPause(reference, target);
    reference.targets.delete(target.id);
    this.state.targets = this.state.targets.filter((candidate) => candidate.id !== target.id);
    for (const [key, script] of reference.scripts) {
      if (script.target !== target) continue;
      reference.scripts.delete(key);
      reference.scriptIds.delete(this.protocolKey(target, script.scriptId));
      for (const operationKey of reference.breakpointOperations.keys()) {
        if (operationKey.startsWith(`${key}:`)) reference.breakpointOperations.delete(operationKey);
      }
      if (this.state.source?.scriptKey === key) { this.state.source = null; reference.sourceSelection += 1; }
    }
    this.state.scripts = this.state.scripts.filter((script) => script.targetId !== target.id);
    for (const [key, breakpoint] of reference.breakpoints) if (breakpoint.script.target === target) reference.breakpoints.delete(key);
    this.state.breakpoints = [...reference.breakpoints.values()].map((entry) => entry.breakpoint);
    for (const entry of [...reference.network.values()]) if (entry.target === target) this.forgetRequest(reference, entry);
    this.state.network.requests = this.state.network.requests.filter((entry) => entry.targetId !== target.id);
    if (reference.cpu?.target === target) {
      this.clearRecordingTimer(reference.cpu); reference.cpu = undefined;
      this.state.performance.recording = false; this.state.performance.startedAt = null;
    }
    if (reference.heap?.target === target) {
      this.clearRecordingTimer(reference.heap); reference.heap = undefined;
      this.state.memory.sampling = false;
    }
    if (this.state.selectedTargetId === target.id) {
      this.state.selectedTargetId = null;
      this.state.appdata = null;
      this.showPause(undefined);
      const replacement = [...reference.targets.values()].find((entry) => entry.type === "worker") ?? reference.targets.values().next().value;
      if (replacement) this.selectTarget(reference, replacement.id);
    }
    this.emit();
  }

  private protocolKey(target: TargetReference, identifier: string): string { return JSON.stringify([target.id, identifier]); }

  private registerScript(reference: SessionReference, target: TargetReference, params: ProtocolValue): void {
    const scriptId = asString(params.scriptId);
    const identifier = this.protocolKey(target, scriptId);
    if (!scriptId || reference.scriptIds.has(identifier) || reference.scripts.size >= 300) return;
    const script: DebugScript = {
      key: randomUUID(), targetId: target.id,
      url: this.formatUrl(reference, asString(params.url) || `eval-${scriptId}.js`),
      startLine: Math.max(0, asNumber(params.startLine)),
    };
    const entry = { script, scriptId, target };
    reference.scripts.set(script.key, entry);
    reference.scriptIds.set(identifier, entry);
    this.state.scripts.push(script);
    this.emit();
  }

  private async selectSource(reference: SessionReference, scriptKey: string): Promise<void> {
    const script = reference.scripts.get(scriptKey);
    if (!script || script.target.id !== this.state.selectedTargetId) throw new Error("Unknown source in the selected runtime.");
    const selection = ++reference.sourceSelection;
    this.state.source = { scriptKey, text: "", truncated: false };
    this.emit();
    const result = await this.send(reference, script.target, "Debugger.getScriptSource", { scriptId: script.scriptId },
      () => reference.sourceSelection === selection && reference.scripts.get(scriptKey) === script && this.state.selectedTargetId === script.target.id);
    if (!this.isTargetCurrent(reference, script.target) || reference.sourceSelection !== selection || reference.scripts.get(scriptKey) !== script || this.state.selectedTargetId !== script.target.id) return;
    const source = boundText(this.redact(reference, asString(result.scriptSource)), SOURCE_LIMIT);
    this.state.source = { scriptKey, text: source.text, truncated: source.truncated || result.truncated === true };
    this.emit();
  }

  private async setBreakpoint(reference: SessionReference, command: Extract<RuntimeDebugCommand, { action: "breakpoint" }>): Promise<void> {
    const script = reference.scripts.get(command.scriptKey);
    if (!script || script.target.id !== this.state.selectedTargetId) throw new Error("Unknown breakpoint source in the selected runtime.");
    const locationKey = `${command.scriptKey}:${command.lineNumber}`;
    const operation = (reference.breakpointOperations.get(locationKey) ?? 0) + 1;
    reference.breakpointOperations.set(locationKey, operation);
    const previous = [...reference.breakpoints.values()].find((entry) => entry.script === script && entry.breakpoint.lineNumber === command.lineNumber);
    if (previous) {
      await this.send(reference, script.target, "Debugger.removeBreakpoint", { breakpointId: previous.breakpointId });
      if (!this.isTargetCurrent(reference, script.target)) return;
      reference.breakpoints.delete(previous.breakpoint.key);
      this.state.breakpoints = [...reference.breakpoints.values()].map((entry) => entry.breakpoint);
      this.emit();
    }
    if (!command.enabled || reference.breakpointOperations.get(locationKey) !== operation) return;
    const result = await this.send(reference, script.target, "Debugger.setBreakpoint", {
      location: { scriptId: script.scriptId, lineNumber: command.lineNumber, columnNumber: 0 }, condition: command.condition,
    });
    if (!this.isTargetCurrent(reference, script.target)) return;
    const breakpointId = asString(result.breakpointId);
    if (!breakpointId) throw new Error("The runtime did not return a breakpoint identifier.");
    if (reference.breakpointOperations.get(locationKey) !== operation || reference.scripts.get(command.scriptKey) !== script) {
      await this.send(reference, script.target, "Debugger.removeBreakpoint", { breakpointId });
      return;
    }
    const breakpoint: DebugBreakpoint = {
      key: randomUUID(), scriptKey: command.scriptKey, lineNumber: command.lineNumber,
      actualLineNumber: asNumber(asRecord(result.actualLocation).lineNumber, command.lineNumber), condition: this.redact(reference, command.condition),
    };
    reference.breakpoints.set(breakpoint.key, { breakpoint, breakpointId, script });
    this.state.breakpoints = [...reference.breakpoints.values()].map((entry) => entry.breakpoint);
    this.emit();
  }

  private clearPause(reference: SessionReference, target: TargetReference): void {
    target.pauseVersion += 1;
    target.pause = null;
    for (const [key, object] of reference.objects) if (object.target === target) reference.objects.delete(key);
    for (const [key, frame] of reference.frames) if (frame.target === target) reference.frames.delete(key);
    const summary = this.state.targets.find((entry) => entry.id === target.id);
    if (summary) summary.paused = false;
    if (this.state.selectedTargetId === target.id) reference.scopeSelection += 1;
  }

  private registerObject(reference: SessionReference, target: TargetReference, objectId: string): string | undefined {
    if (!objectId) return;
    for (const [key, entry] of reference.objects) {
      if (entry.target === target && entry.pauseVersion === target.pauseVersion && entry.objectId === objectId) return key;
    }
    if (reference.objects.size >= 2_000) return;
    const key = randomUUID();
    reference.objects.set(key, { objectId, target, pauseVersion: target.pauseVersion });
    return key;
  }

  private pauseTarget(reference: SessionReference, target: TargetReference, params: ProtocolValue): void {
    this.clearPause(reference, target);
    const frames: DebugStackFrame[] = [];
    for (const rawFrame of asArray(params.callFrames).slice(0, 30)) {
      const candidate = asRecord(rawFrame);
      const location = asRecord(candidate.location);
      const script = reference.scriptIds.get(this.protocolKey(target, asString(location.scriptId)));
      const frame: DebugStackFrame = {
        key: randomUUID(), name: boundText(this.redact(reference, asString(candidate.functionName, "(anonymous)")), 2_000).text,
        url: script?.script.url ?? this.formatUrl(reference, asString(candidate.url)),
        lineNumber: Math.max(0, asNumber(location.lineNumber)), scriptKey: script?.script.key ?? null, scopes: [],
      };
      for (const rawScope of asArray(candidate.scopeChain).slice(0, 10)) {
        const scope = asRecord(rawScope);
        const objectKey = this.registerObject(reference, target, asString(asRecord(scope.object).objectId));
        if (objectKey) frame.scopes.push({ name: boundText(this.redact(reference, asString(scope.name) || asString(scope.type, "scope")), 2_000).text, objectKey });
      }
      frames.push(frame);
      reference.frames.set(frame.key, { frame, callFrameId: asString(candidate.callFrameId), target, pauseVersion: target.pauseVersion });
    }
    target.pause = { targetId: target.id, reason: boundText(this.redact(reference, asString(params.reason, "paused")), 2_000).text, frames };
    const summary = this.state.targets.find((entry) => entry.id === target.id);
    if (summary) summary.paused = true;
    if (this.state.selectedTargetId === target.id) {
      this.showPause(target);
      if (frames[0]) void this.selectFrame(reference, frames[0].key).catch((error) => this.report(reference, error));
    }
    this.emit();
  }

  private showPause(target: TargetReference | undefined): void {
    this.state.pause = target?.pause ?? null;
    this.state.selectedFrameKey = null;
    this.state.scopeTitle = "";
    this.state.variables = [];
  }

  private async selectFrame(reference: SessionReference, frameKey: string): Promise<void> {
    const entry = reference.frames.get(frameKey);
    if (!entry || entry.target.id !== this.state.selectedTargetId || entry.pauseVersion !== entry.target.pauseVersion || !entry.target.pause) {
      throw new Error("The paused stack frame is no longer available.");
    }
    this.state.selectedFrameKey = frameKey;
    reference.scopeSelection += 1;
    this.state.variables = [];
    this.state.scopeTitle = "";
    this.emit();
    if (entry.frame.scriptKey) await this.selectSource(reference, entry.frame.scriptKey);
    if (!this.isTargetCurrent(reference, entry.target) || reference.frames.get(frameKey) !== entry || this.state.selectedFrameKey !== frameKey) return;
    const firstScope = entry.frame.scopes[0];
    if (firstScope) await this.selectScope(reference, firstScope.objectKey, firstScope.name);
  }

  private async selectScope(reference: SessionReference, objectKey: string, title = "Object properties"): Promise<void> {
    const object = reference.objects.get(objectKey);
    if (!object || object.target.id !== this.state.selectedTargetId || object.pauseVersion !== object.target.pauseVersion || !object.target.pause) {
      throw new Error("The scope object is not part of the current paused runtime.");
    }
    const selection = ++reference.scopeSelection;
    this.state.scopeTitle = title;
    this.state.variables = [];
    this.emit();
    const result = await this.send(reference, object.target, "Runtime.getProperties", {
      objectId: object.objectId, ownProperties: true, accessorPropertiesOnly: false, generatePreview: false,
    }, () => reference.scopeSelection === selection && reference.objects.get(objectKey) === object && object.pauseVersion === object.target.pauseVersion);
    if (!this.isTargetCurrent(reference, object.target) || reference.scopeSelection !== selection || reference.objects.get(objectKey) !== object || object.pauseVersion !== object.target.pauseVersion) return;
    const properties: DebugProperty[] = [];
    for (const rawProperty of asArray(result.result)) {
      const descriptor = asRecord(rawProperty);
      // Accessors have no value descriptor. Never evaluate a getter to populate the UI.
      if (!Object.hasOwn(descriptor, "value") || descriptor.get || descriptor.set || descriptor.isOwn === false) continue;
      const remote = asRecord(descriptor.value);
      const property: DebugProperty = {
        name: boundText(this.redact(reference, asString(descriptor.name)), 2_000).text,
        value: this.projectRemoteObject(reference, remote),
      };
      const childKey = this.registerObject(reference, object.target, asString(remote.objectId));
      if (childKey) property.objectKey = childKey;
      properties.push(property);
      if (properties.length >= 100) break;
    }
    this.state.variables = properties;
    this.emit();
  }

  private projectRemoteObject(reference: SessionReference, remote: ProtocolValue): string {
    let value: string;
    if (Object.hasOwn(remote, "value")) {
      value = typeof remote.value === "string" ? remote.value : JSON.stringify(remote.value) ?? asString(remote.type, "undefined");
    } else value = asString(remote.unserializableValue) || asString(remote.description) || asString(remote.type, "undefined");
    return boundText(this.redact(reference, value), 2_000).text;
  }

  private headers(reference: SessionReference, value: unknown): DebugProperty[] {
    return Object.entries(asRecord(value)).slice(0, 60).map(([name, header]) => ({
      name: boundText(this.redact(reference, name), 1_000).text,
      value: /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key)$/i.test(name)
        ? "[redacted]" : boundText(this.redact(reference, String(header)), 1_000).text,
    }));
  }

  private beginRequest(reference: SessionReference, target: TargetReference, params: ProtocolValue): void {
    const requestId = asString(params.requestId);
    if (!requestId) return;
    const identifier = this.protocolKey(target, requestId);
    const previous = reference.requestIds.get(identifier);
    if (previous) {
      if (params.redirectResponse) this.updateResponse(reference, previous, asRecord(params.redirectResponse));
      if (!previous.entry.finished) this.endRequest(previous, params, false);
      reference.requestIds.delete(identifier);
    }
    if (!this.state.network.recording) { if (previous) this.emit(); return; }
    const request = asRecord(params.request);
    const key = randomUUID();
    const entry: DebugNetworkRequest = {
      key, targetId: target.id, method: boundText(asString(request.method, "GET"), 100).text,
      url: this.formatUrl(reference, asString(request.url)), type: boundText(asString(params.type), 100).text,
      status: null, mimeType: "", startedAt: asNumber(params.wallTime, Date.now() / 1_000) * 1_000,
      durationMs: 0, transferBytes: 0, finished: false, failed: false, error: "",
    };
    const record: NetworkReference = {
      key, requestId, target, startedTimestamp: asNumber(params.timestamp), entry, bodyLoaded: false,
      details: { requestKey: key, requestHeaders: this.headers(reference, request.headers), responseHeaders: [],
        requestBody: boundText(this.redact(reference, asString(request.postData)), BODY_LIMIT).text, body: "", bodyTruncated: false },
    };
    while (reference.network.size >= 300) {
      const oldest = reference.network.values().next().value;
      if (!oldest) break;
      this.forgetRequest(reference, oldest);
      this.state.network.requests = this.state.network.requests.filter((candidate) => candidate.key !== oldest.key);
      this.state.network.dropped += 1;
    }
    reference.network.set(key, record);
    reference.requestIds.set(identifier, record);
    this.state.network.requests.push(entry);
    this.emit();
  }

  private receiveResponse(reference: SessionReference, target: TargetReference, params: ProtocolValue): void {
    const request = reference.requestIds.get(this.protocolKey(target, asString(params.requestId)));
    if (!request) return;
    this.updateResponse(reference, request, asRecord(params.response));
    if (params.type) request.entry.type = boundText(asString(params.type), 100).text;
    if (this.state.network.details?.requestKey === request.key) this.state.network.details = { ...request.details };
    this.emit();
  }

  private updateResponse(reference: SessionReference, request: NetworkReference, response: ProtocolValue): void {
    request.entry.status = asNumber(response.status);
    request.entry.mimeType = boundText(this.redact(reference, asString(response.mimeType)), 1_000).text;
    request.details.responseHeaders = this.headers(reference, response.headers);
    if (typeof response.url === "string") request.entry.url = this.formatUrl(reference, response.url);
  }

  private endRequest(request: NetworkReference, params: ProtocolValue, failed: boolean): void {
    request.entry.finished = true;
    request.entry.failed = failed;
    request.entry.durationMs = Math.max(0, (asNumber(params.timestamp, request.startedTimestamp) - request.startedTimestamp) * 1_000);
    request.entry.transferBytes = Math.max(0, asNumber(params.encodedDataLength, asNumber(asRecord(params.redirectResponse).encodedDataLength)));
  }

  private finishRequest(reference: SessionReference, target: TargetReference, params: ProtocolValue, failed: boolean): void {
    const request = reference.requestIds.get(this.protocolKey(target, asString(params.requestId)));
    if (!request) return;
    this.endRequest(request, params, failed);
    request.entry.error = failed ? boundText(this.redact(reference, asString(params.errorText, "Request failed")), 2_000).text : "";
    this.emit();
  }

  private forgetRequest(reference: SessionReference, request: NetworkReference): void {
    reference.network.delete(request.key);
    const identifier = this.protocolKey(request.target, request.requestId);
    if (reference.requestIds.get(identifier) === request) reference.requestIds.delete(identifier);
    if (this.state.network.details?.requestKey === request.key) {
      reference.networkSelection += 1;
      this.state.network.details = null;
    }
  }

  private async selectNetwork(reference: SessionReference, requestKey: string): Promise<void> {
    const request = reference.network.get(requestKey);
    if (!request) throw new Error("The network request is no longer available.");
    const selection = ++reference.networkSelection;
    this.state.network.details = { ...request.details };
    this.emit();
    if (!request.entry.finished || request.entry.failed || request.bodyLoaded) return;
    // Redirect hops share a CDP requestId; its body belongs only to the final hop.
    if (reference.requestIds.get(this.protocolKey(request.target, request.requestId)) !== request) return;
    const result = await this.send(reference, request.target, "Network.getResponseBody", { requestId: request.requestId },
      () => reference.networkSelection === selection && reference.network.get(requestKey) === request &&
        this.state.network.details?.requestKey === requestKey && reference.requestIds.get(this.protocolKey(request.target, request.requestId)) === request);
    if (!this.isTargetCurrent(reference, request.target) || reference.networkSelection !== selection || reference.network.get(requestKey) !== request ||
        this.state.network.details?.requestKey !== requestKey || reference.requestIds.get(this.protocolKey(request.target, request.requestId)) !== request) return;
    const mimeType = request.entry.mimeType.toLowerCase();
    const binary = result.base64Encoded === true || /^(image\/|audio\/|video\/|font\/)|application\/(octet-stream|pdf|zip|wasm)/.test(mimeType);
    const body = binary ? { text: "[Binary/base64 response body is not displayed as text.]", truncated: false }
      : boundText(this.redact(reference, asString(result.body)), BODY_LIMIT);
    request.details.body = body.text;
    request.details.bodyTruncated = body.truncated || result.truncated === true;
    request.bodyLoaded = true;
    this.state.network.details = { ...request.details };
    this.emit();
  }

  private clearRecordingTimer(recording: RecordingReference | undefined): void {
    if (recording?.timer) clearTimeout(recording.timer);
    if (recording) recording.timer = undefined;
  }

  private async startCpu(reference: SessionReference): Promise<void> {
    if (reference.cpu) return;
    const recording: RecordingReference = { target: this.selectedTarget(reference) };
    reference.cpu = recording;
    reference.cpuProfile = undefined;
    this.state.performance = { ...this.state.performance, recording: true, startedAt: Date.now(), durationMs: 0, samples: 0, functions: [], canExport: false };
    recording.timer = setTimeout(() => { void this.stopCpu(reference).catch((error) => this.report(reference, error)); }, RECORDING_LIMIT_MS);
    this.emit();
    recording.start = (async () => {
      await this.send(reference, recording.target, "Profiler.setSamplingInterval", { interval: 1_000 });
      await this.send(reference, recording.target, "Profiler.start");
    })();
    try { await recording.start; }
    catch (error) {
      if (this.isCurrent(reference) && reference.cpu === recording) {
        this.clearRecordingTimer(recording); reference.cpu = undefined;
        this.state.performance.recording = false; this.state.performance.startedAt = null; this.emit();
        void reference.client.command(reference.session.sessionId, recording.target.id, "Profiler.stop").catch(() => undefined);
      }
      throw error;
    }
  }

  private async stopCpu(reference: SessionReference): Promise<void> {
    const recording = reference.cpu;
    if (!recording || !this.isCurrent(reference)) return;
    if (recording.stop) { await recording.stop; return; }
    this.clearRecordingTimer(recording);
    recording.stop = (async () => {
      try {
        await recording.start;
        if (!this.isCurrent(reference) || reference.cpu !== recording) return;
        const result = await this.send(reference, recording.target, "Profiler.stop");
        if (!this.isTargetCurrent(reference, recording.target) || reference.cpu !== recording) return;
        const profile = this.captureProfile(reference, result.profile);
        const summary = summarizeCpuProfile(profile, (url: string) => this.formatUrl(reference, url));
        reference.cpuProfile = profile;
        this.state.performance.durationMs = summary.durationMs;
        this.state.performance.samples = summary.samples;
        this.state.performance.functions = summary.functions.map((entry) => ({ ...entry, name: boundText(entry.name, 2_000).text }));
        this.state.performance.canExport = true;
      } finally {
        if (this.isCurrent(reference) && reference.cpu === recording) {
          reference.cpu = undefined;
          this.state.performance.recording = false;
          this.state.performance.startedAt = null;
          this.emit();
        }
      }
    })();
    await recording.stop;
  }

  private async refreshMetrics(reference: SessionReference): Promise<void> {
    const selected = reference.targets.get(this.state.selectedTargetId ?? "");
    const target = selected?.type === "iframe" ? selected : [...reference.targets.values()].find((entry) => entry.type === "iframe");
    if (!target) throw new Error("No preview iframe is available for Performance metrics.");
    const selection = reference.targetSelection;
    const result = await this.send(reference, target, "Performance.getMetrics", {}, () => reference.targetSelection === selection);
    if (!this.isTargetCurrent(reference, target)) return;
    this.state.performance.metrics = [
      { name: "Scope", value: "Preview Render Runtime iframe only; not the whole IDE." },
      ...asArray(result.metrics).slice(0, 60).map((rawMetric) => {
        const metric = asRecord(rawMetric);
        return { name: boundText(this.redact(reference, asString(metric.name)), 2_000).text, value: String(asNumber(metric.value)) };
      }),
    ];
    this.emit();
  }

  private async refreshHeap(reference: SessionReference): Promise<void> {
    const target = this.selectedTarget(reference);
    const selection = reference.targetSelection;
    const result = await this.send(reference, target, "Runtime.getHeapUsage", {}, () => reference.targetSelection === selection);
    if (!this.isTargetCurrent(reference, target) || this.state.selectedTargetId !== target.id) return;
    const usedBytes = Math.max(0, asNumber(result.usedSize));
    const totalBytes = Math.max(0, asNumber(result.totalSize));
    this.state.memory.heapUsedBytes = usedBytes;
    this.state.memory.heapTotalBytes = totalBytes;
    this.state.memory.history = [...this.state.memory.history, { timestamp: Date.now(), usedBytes, totalBytes }].slice(-60);
    this.emit();
  }

  private async startHeap(reference: SessionReference): Promise<void> {
    if (reference.heap) return;
    const recording: RecordingReference = { target: this.selectedTarget(reference) };
    reference.heap = recording;
    reference.heapProfile = undefined;
    this.state.memory.sampling = true;
    this.state.memory.allocations = [];
    this.state.memory.sampledBytes = 0;
    this.state.memory.canExport = false;
    recording.timer = setTimeout(() => { void this.stopHeap(reference).catch((error) => this.report(reference, error)); }, RECORDING_LIMIT_MS);
    this.emit();
    recording.start = (async () => {
      await this.send(reference, recording.target, "HeapProfiler.startSampling", {
        samplingInterval: 32_768, includeObjectsCollectedByMajorGC: false, includeObjectsCollectedByMinorGC: false,
      });
    })();
    try { await recording.start; }
    catch (error) {
      if (this.isCurrent(reference) && reference.heap === recording) {
        this.clearRecordingTimer(recording); reference.heap = undefined; this.state.memory.sampling = false; this.emit();
        void reference.client.command(reference.session.sessionId, recording.target.id, "HeapProfiler.stopSampling").catch(() => undefined);
      }
      throw error;
    }
  }

  private async stopHeap(reference: SessionReference): Promise<void> {
    const recording = reference.heap;
    if (!recording || !this.isCurrent(reference)) return;
    if (recording.stop) { await recording.stop; return; }
    this.clearRecordingTimer(recording);
    recording.stop = (async () => {
      try {
        await recording.start;
        if (!this.isCurrent(reference) || reference.heap !== recording) return;
        const result = await this.send(reference, recording.target, "HeapProfiler.stopSampling");
        if (!this.isTargetCurrent(reference, recording.target) || reference.heap !== recording) return;
        const profile = this.captureProfile(reference, result.profile);
        const summary = summarizeHeapProfile(profile, (url: string) => this.formatUrl(reference, url));
        reference.heapProfile = profile;
        this.state.memory.sampledBytes = summary.sampledBytes;
        this.state.memory.allocations = summary.allocations.map((entry) => ({ ...entry, name: boundText(entry.name, 2_000).text }));
        this.state.memory.canExport = true;
      } finally {
        if (this.isCurrent(reference) && reference.heap === recording) {
          reference.heap = undefined; this.state.memory.sampling = false; this.emit();
        }
      }
    })();
    await recording.stop;
  }

  private captureProfile(reference: SessionReference, value: unknown): ProtocolValue {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The runtime did not return a sampling profile.");
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized, "utf8") > PROFILE_LIMIT) throw new Error("The sampling profile exceeds the 6 MB export limit. Record a shorter sample.");
    return JSON.parse(this.redact(reference, serialized)) as ProtocolValue;
  }

  private async refreshAppData(reference: SessionReference): Promise<void> {
    const selected = reference.targets.get(this.state.selectedTargetId ?? "");
    const target = selected?.type === "worker" ? selected : [...reference.targets.values()].find((entry) => entry.type === "worker");
    if (!target) throw new Error("AppData requires the preview Service (Dedicated Worker).");
    const selection = reference.targetSelection;
    const result = await this.send(reference, target, "Runtime.evaluate", {
      expression: APPDATA_SNAPSHOT_EXPRESSION, returnByValue: true, silent: true, timeout: 1_000, awaitPromise: false, objectGroup: "dimina-appdata",
    }, () => reference.targetSelection === selection);
    if (!this.isTargetCurrent(reference, target)) return;
    if (result.exceptionDetails) throw new Error("The preview AppData snapshot hook failed.");
    const snapshot = asRecord(asRecord(result.result).value);
    if (typeof snapshot.capturedAt !== "number" || !Number.isFinite(snapshot.capturedAt) || typeof snapshot.globalData !== "string" || !Array.isArray(snapshot.pages)) {
      throw new Error("This preview does not expose the read-only __diminaDebugSnapshot hook. Rebuild the preview runtime to inspect AppData.");
    }
    const globalData = boundText(this.redact(reference, snapshot.globalData), BODY_LIMIT);
    let truncated = snapshot.truncated === true || globalData.truncated || snapshot.pages.length > 50;
    let remainingBytes = 256 * 1024 - Buffer.byteLength(globalData.text, "utf8");
    const pages: NonNullable<RuntimeDebugState["appdata"]>["pages"] = [];
    for (const rawPage of snapshot.pages.slice(0, 50)) {
      const page = asRecord(rawPage);
      if (typeof page.id !== "string" || typeof page.route !== "string" || typeof page.data !== "string") { truncated = true; continue; }
      const data = boundText(this.redact(reference, page.data), Math.max(0, Math.min(BODY_LIMIT, remainingBytes)));
      pages.push({ id: boundText(this.redact(reference, page.id), 2_000).text, route: this.formatUrl(reference, page.route), data: data.text });
      remainingBytes -= Buffer.byteLength(data.text, "utf8");
      truncated ||= data.truncated;
      if (remainingBytes <= 0) { truncated = true; break; }
    }
    this.state.appdata = { capturedAt: snapshot.capturedAt, globalData: globalData.text, pages, truncated };
    this.emit();
  }

  private async exportArtifact(reference: SessionReference, artifact: "cpu" | "heap" | "network"): Promise<void> {
    const value = artifact === "cpu" ? reference.cpuProfile : artifact === "heap" ? reference.heapProfile : {
      scope: "Authorized preview runtimes only", requests: [...reference.network.values()].map((entry) => ({ ...entry.entry, details: entry.details })),
      dropped: this.state.network.dropped,
    };
    if (!value) throw new Error("Record and stop a sampling profile before exporting it.");
    const serialized = this.redact(reference, JSON.stringify(value, null, 2));
    const extension = artifact === "cpu" ? "cpuprofile" : artifact === "heap" ? "heapprofile" : "json";
    const destination = await vscode.window.showSaveDialog({
      title: artifact === "network" ? "Export redacted preview network data" : `Export preview ${extension}`,
      filters: { [extension]: [extension] }, saveLabel: "Export",
    });
    if (!this.isCurrent(reference) || !destination) return;
    await vscode.workspace.fs.writeFile(destination, Buffer.from(serialized, "utf8"));
    if (!this.isCurrent(reference)) return;
    this.state.status = `Exported preview ${extension}.`;
    this.emit();
  }

  private async close(reference: SessionReference): Promise<void> {
    const cleanup: Promise<unknown>[] = [];
    const stopRecording = async (recording: RecordingReference | undefined, method: string) => {
      if (!recording) return;
      await recording.start?.catch(() => undefined);
      await recording.stop?.catch(() => undefined);
      await reference.client.command(reference.session.sessionId, recording.target.id, method).catch(() => undefined);
    };
    cleanup.push(stopRecording(reference.cpu, "Profiler.stop"), stopRecording(reference.heap, "HeapProfiler.stopSampling"));
    for (const target of reference.targets.values()) {
      if (target.pause) cleanup.push(reference.client.command(reference.session.sessionId, target.id, "Debugger.resume").catch(() => undefined));
    }
    try { await Promise.all(cleanup); }
    finally { await reference.client.dispose(reference.session.sessionId).catch(() => undefined); }
  }
}
