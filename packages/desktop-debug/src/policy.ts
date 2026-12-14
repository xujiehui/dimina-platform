import { Buffer } from "node:buffer";
import { APPDATA_SNAPSHOT_EXPRESSION } from "../../contracts/src/runtime-debug.js";

export const MAX_JSON_BYTES = 6 * 1024 * 1024;
export const MAX_SOURCE_BYTES = 1024 * 1024;
export const MAX_RESPONSE_BODY_BYTES = 256 * 1024;
export const MAX_PROFILE_NODES = 10_000;
export const MAX_PROFILE_SAMPLES = 200_000;
const MAX_SCRIPT_IDS = 4096;
const MAX_REQUEST_IDS = 2048;
const MAX_OBJECT_IDS = 2048;
const MAX_CONTEXT_IDS = 64;
const MAX_BREAKPOINT_IDS = 1024;

// Keep these byte-for-byte constants shared with the extension. No caller-supplied
// fragments, property paths, or function bodies are ever evaluated by the bridge.
export const APP_DATA_EXPRESSION = APPDATA_SNAPSHOT_EXPRESSION;

export const RENDER_METRICS_EXPRESSION = `(() => {
  const clock = typeof performance === "object" ? performance : undefined;
  const documentValue = typeof document === "object" ? document : undefined;
  return { timestamp: Date.now(), uptimeMs: clock ? clock.now() : 0,
    timeOrigin: clock ? clock.timeOrigin : 0,
    elementCount: documentValue ? documentValue.getElementsByTagName("*").length : 0,
    resourceCount: clock ? clock.getEntriesByType("resource").length : 0 };
})()`;

export type RuntimeTargetType = "iframe" | "worker";
export type ProtocolRecord = Record<string, unknown>;

export interface RuntimeScope {
  readonly origin: string;
  readonly prefix: string;
  readonly pathname: string;
  readonly url: string;
}

interface RegisteredScript {
  executionContextId: number;
  url: string;
}

export interface TargetPolicy {
  readonly scope: RuntimeScope;
  readonly type: RuntimeTargetType;
  readonly targetId: string;
  readonly scripts: Map<string, RegisteredScript>;
  readonly requestIds: Set<string>;
  readonly objectIds: Set<string>;
  readonly breakpointIds: Set<string>;
  readonly contextIds: Set<number>;
  paused: boolean;
  objectGeneration: number;
}

export function readProtocolRecord(value: unknown): ProtocolRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.values(descriptors).some((descriptor) => !("value" in descriptor))) throw new Error("Accessors are not permitted.");
  return Object.fromEntries(Object.entries(descriptors).map(([name, descriptor]) => [name, descriptor.value]));
}

export function requireOnlyKeys(record: ProtocolRecord, keys: readonly string[]): void {
  if (Object.keys(record).some((name) => !keys.includes(name))) throw new Error("Unsupported command parameter.");
}

export function requireIdentifier(value: unknown, description = "identifier"): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(value)) throw new Error(`Invalid ${description}.`);
  return value;
}

export function parseRuntimeScope(value: unknown): RuntimeScope {
  if (typeof value !== "string" || value.length > 4096 || !/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/[a-fA-F0-9]{64}\/index\.html(?:\?[^#\r\n]*)?$/.test(value)) {
    throw new Error("A ticket-scoped loopback runtime URL is required.");
  }
  const parsed = new URL(value);
  return { origin: parsed.origin, prefix: `${parsed.origin}${parsed.pathname.slice(0, -"index.html".length)}`, pathname: parsed.pathname, url: value };
}

export function isRuntimeResource(scope: RuntimeScope, value: unknown): value is string {
  if (typeof value !== "string" || value.length > 16_384 || value.includes("\\") || /%(?:2f|5c|00)/i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return !parsed.username && !parsed.password && parsed.origin === scope.origin && `${parsed.origin}${parsed.pathname}`.startsWith(scope.prefix);
  } catch { return false; }
}

export function isRuntimeDocument(scope: RuntimeScope, value: unknown): value is string {
  if (!isRuntimeResource(scope, value)) return false;
  const parsed = new URL(value);
  return parsed.pathname === scope.pathname && !parsed.hash;
}

export function createTargetPolicy(scope: RuntimeScope, type: RuntimeTargetType, targetId: string): TargetPolicy {
  return { scope, type, targetId, scripts: new Map(), requestIds: new Set(), objectIds: new Set(), breakpointIds: new Set(),
    contextIds: new Set(), paused: false, objectGeneration: 0 };
}

function rememberValue<Value>(values: Set<Value>, value: Value, maximum: number): void {
  values.delete(value);
  values.add(value);
  if (values.size > maximum) values.delete(values.values().next().value!);
}

function isCdpIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 2048;
}

function requireRegisteredIdentifier(values: ReadonlySet<string> | ReadonlyMap<string, unknown>, value: unknown): string {
  if (!isCdpIdentifier(value) || !values.has(value)) throw new Error("The CDP identifier does not belong to this runtime target.");
  return value;
}

function requireInteger(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error("Invalid numeric command parameter.");
  return value;
}

function optionalBoolean(record: ProtocolRecord, name: string): void {
  if (record[name] !== undefined && typeof record[name] !== "boolean") throw new Error("Invalid boolean command parameter.");
}

const PARAMETERLESS_METHODS = new Set([
  "Runtime.enable", "Runtime.getHeapUsage", "Debugger.enable", "Debugger.disable", "Debugger.pause", "Debugger.resume",
  "Debugger.stepOver", "Debugger.stepInto", "Debugger.stepOut", "Profiler.enable", "Profiler.disable", "Profiler.start", "Profiler.stop",
  "HeapProfiler.enable", "HeapProfiler.disable", "HeapProfiler.stopSampling", "Performance.disable", "Performance.getMetrics", "Network.disable",
]);

export function validateCommand(policy: TargetPolicy, method: unknown, value: unknown = {}): ProtocolRecord {
  if (typeof method !== "string") throw new Error("A CDP method is required.");
  const params = readProtocolRecord(value);
  if (PARAMETERLESS_METHODS.has(method)) {
    // Debugger.enable's cache limit is controlled by the bridge rather than callers.
    requireOnlyKeys(params, []);
    return method === "Debugger.enable" ? { maxScriptsCacheSize: MAX_SOURCE_BYTES * 4 } : {};
  }
  switch (method) {
    case "Runtime.evaluate": {
      requireOnlyKeys(params, ["expression", "returnByValue", "silent", "awaitPromise", "contextId", "timeout", "objectGroup"]);
      if (params.expression !== APP_DATA_EXPRESSION && params.expression !== RENDER_METRICS_EXPRESSION) throw new Error("Only the fixed read-only runtime snapshots may be evaluated.");
      if (params.returnByValue !== undefined && params.returnByValue !== true || params.awaitPromise !== undefined && params.awaitPromise !== false) throw new Error("Only immediate by-value snapshots are permitted.");
      if (params.timeout !== undefined && params.timeout !== 1000 || params.objectGroup !== undefined && params.objectGroup !== "dimina-appdata") throw new Error("Only the fixed snapshot timeout and object group are permitted.");
      optionalBoolean(params, "silent");
      const contextId = params.contextId === undefined ? policy.contextIds.values().next().value : params.contextId;
      if (typeof contextId !== "number" || !policy.contextIds.has(contextId)) throw new Error("No authorized runtime execution context is available.");
      // V8 rejects even local snapshot serialization with throwOnSideEffect. The
      // read-only boundary is the exact fixed expression, not arbitrary JS input.
      return { expression: params.expression, contextId, returnByValue: true, silent: true, awaitPromise: false,
        disableBreaks: true, timeout: 1000, objectGroup: "dimina-appdata", allowUnsafeEvalBlockedByCSP: false };
    }
    case "Runtime.getProperties":
      requireOnlyKeys(params, ["objectId", "ownProperties", "accessorPropertiesOnly", "generatePreview"]);
      if (params.ownProperties !== true || params.accessorPropertiesOnly === true || params.generatePreview === true) throw new Error("Only own data properties without getter evaluation or previews are permitted.");
      optionalBoolean(params, "accessorPropertiesOnly");
      optionalBoolean(params, "generatePreview");
      return { objectId: requireRegisteredIdentifier(policy.objectIds, params.objectId), ownProperties: true, accessorPropertiesOnly: false, generatePreview: false };
    case "Debugger.getScriptSource":
      requireOnlyKeys(params, ["scriptId"]);
      return { scriptId: requireRegisteredIdentifier(policy.scripts, params.scriptId) };
    case "Debugger.setBreakpoint": {
      requireOnlyKeys(params, ["location", "condition"]);
      // Conditional breakpoints execute arbitrary JavaScript, even without evaluate.
      if (params.condition !== undefined && params.condition !== "") throw new Error("Executable breakpoint conditions are not permitted.");
      if (policy.breakpointIds.size >= MAX_BREAKPOINT_IDS) throw new Error("The runtime breakpoint limit was reached.");
      const location = readProtocolRecord(params.location);
      requireOnlyKeys(location, ["scriptId", "lineNumber", "columnNumber"]);
      const normalizedLocation: ProtocolRecord = { scriptId: requireRegisteredIdentifier(policy.scripts, location.scriptId), lineNumber: requireInteger(location.lineNumber, 0, 10_000_000) };
      if (location.columnNumber !== undefined) normalizedLocation.columnNumber = requireInteger(location.columnNumber, 0, 10_000_000);
      return { location: normalizedLocation };
    }
    case "Debugger.removeBreakpoint":
      requireOnlyKeys(params, ["breakpointId"]);
      return { breakpointId: requireRegisteredIdentifier(policy.breakpointIds, params.breakpointId) };
    case "Debugger.setPauseOnExceptions":
      requireOnlyKeys(params, ["state"]);
      if (!["none", "uncaught", "all"].includes(params.state as string)) throw new Error("Invalid pause-on-exceptions state.");
      return { state: params.state };
    case "Profiler.setSamplingInterval":
      requireOnlyKeys(params, ["interval"]);
      return { interval: requireInteger(params.interval, 100, 1_000_000) };
    case "HeapProfiler.startSampling":
      requireOnlyKeys(params, ["samplingInterval", "includeObjectsCollectedByMajorGC", "includeObjectsCollectedByMinorGC"]);
      optionalBoolean(params, "includeObjectsCollectedByMajorGC");
      optionalBoolean(params, "includeObjectsCollectedByMinorGC");
      return { samplingInterval: params.samplingInterval === undefined ? 32768 : requireInteger(params.samplingInterval, 16384, 16 * 1024 * 1024),
        includeObjectsCollectedByMajorGC: params.includeObjectsCollectedByMajorGC === true, includeObjectsCollectedByMinorGC: params.includeObjectsCollectedByMinorGC === true };
    case "Performance.enable":
      requireOnlyKeys(params, ["timeDomain"]);
      if (params.timeDomain !== undefined && params.timeDomain !== "timeTicks" && params.timeDomain !== "threadTicks") throw new Error("Invalid performance time domain.");
      return params.timeDomain === undefined ? {} : { timeDomain: params.timeDomain };
    case "Network.enable":
      requireOnlyKeys(params, ["maxTotalBufferSize", "maxResourceBufferSize", "maxPostDataSize"]);
      return { maxTotalBufferSize: 4 * MAX_RESPONSE_BODY_BYTES, maxResourceBufferSize: MAX_RESPONSE_BODY_BYTES, maxPostDataSize: 64 * 1024 };
    case "Network.getResponseBody":
      requireOnlyKeys(params, ["requestId"]);
      return { requestId: requireRegisteredIdentifier(policy.requestIds, params.requestId) };
    default: throw new Error("This CDP method is not permitted by the runtime-only bridge.");
  }
}

function copyFields(record: ProtocolRecord, names: readonly string[]): ProtocolRecord {
  return Object.fromEntries(names.filter((name) => Object.hasOwn(record, name)).map((name) => [name, record[name]]));
}

function clearPausedObjects(policy: TargetPolicy): void {
  policy.objectIds.clear();
  policy.objectGeneration += 1;
  policy.paused = false;
}

function registerObject(policy: TargetPolicy, value: unknown): void {
  if (!value || typeof value !== "object") return;
  const object = readProtocolRecord(value);
  if (isCdpIdentifier(object.objectId)) rememberValue(policy.objectIds, object.objectId, MAX_OBJECT_IDS);
}

export function filterTargetEvent(policy: TargetPolicy, method: string, value: unknown): ProtocolRecord | undefined {
  const params = readProtocolRecord(value);
  switch (method) {
    case "Runtime.executionContextCreated": {
      const context = readProtocolRecord(params.context);
      const auxiliary = context.auxData ? readProtocolRecord(context.auxData) : {};
      const allowed = policy.type === "worker"
        ? context.origin === "" || context.origin === policy.scope.origin || isRuntimeResource(policy.scope, context.origin)
        : context.origin === policy.scope.origin && auxiliary.isDefault === true && auxiliary.frameId === policy.targetId;
      if (!allowed || typeof context.id !== "number" || !Number.isSafeInteger(context.id)) return;
      rememberValue(policy.contextIds, context.id, MAX_CONTEXT_IDS);
      return { context: { ...copyFields(context, ["id", "origin", "name", "uniqueId"]), auxData: copyFields(auxiliary, ["isDefault", "frameId"]) } };
    }
    case "Runtime.executionContextDestroyed": {
      if (typeof params.executionContextId !== "number" || !policy.contextIds.delete(params.executionContextId)) return;
      for (const [scriptId, script] of policy.scripts) if (script.executionContextId === params.executionContextId) policy.scripts.delete(scriptId);
      clearPausedObjects(policy);
      return copyFields(params, ["executionContextId", "executionContextUniqueId"]);
    }
    case "Runtime.executionContextsCleared":
      policy.contextIds.clear();
      policy.scripts.clear();
      clearPausedObjects(policy);
      return {};
    case "Debugger.scriptParsed": {
      if (!isCdpIdentifier(params.scriptId) || typeof params.url !== "string" || typeof params.executionContextId !== "number") return;
      const authorizedContext = policy.contextIds.has(params.executionContextId);
      if (policy.type === "iframe" && (!authorizedContext || params.url !== "" && !isRuntimeResource(policy.scope, params.url))) return;
      if (policy.type === "worker" && !authorizedContext) return;
      policy.scripts.delete(params.scriptId);
      policy.scripts.set(params.scriptId, { executionContextId: params.executionContextId, url: params.url });
      if (policy.scripts.size > MAX_SCRIPT_IDS) policy.scripts.delete(policy.scripts.keys().next().value!);
      return copyFields(params, ["scriptId", "url", "startLine", "startColumn", "endLine", "endColumn", "executionContextId", "hash", "length", "isModule", "hasSourceURL"]);
    }
    case "Debugger.paused": {
      clearPausedObjects(policy);
      if (!Array.isArray(params.callFrames)) return;
      const callFrames: ProtocolRecord[] = [];
      for (const value of params.callFrames.slice(0, 128)) {
        const frame = readProtocolRecord(value);
        const location = readProtocolRecord(frame.location);
        if (!policy.scripts.has(location.scriptId as string)) continue;
        const scopeChain: ProtocolRecord[] = [];
        if (Array.isArray(frame.scopeChain)) for (const scopeValue of frame.scopeChain.slice(0, 32)) {
          const scope = readProtocolRecord(scopeValue);
          if (scope.object) registerObject(policy, scope.object);
          scopeChain.push(copyFields(scope, ["type", "name", "object", "startLocation", "endLocation"]));
        }
        callFrames.push({ ...copyFields(frame, ["callFrameId", "functionName", "location", "url"]), scopeChain });
      }
      if (callFrames.length === 0) return;
      policy.paused = true;
      return { callFrames, reason: typeof params.reason === "string" ? params.reason : "other", hitBreakpoints: Array.isArray(params.hitBreakpoints) ? params.hitBreakpoints.filter((identifier) => typeof identifier === "string" && policy.breakpointIds.has(identifier)) : [] };
    }
    case "Debugger.resumed":
      clearPausedObjects(policy);
      return {};
    case "Debugger.breakpointResolved": {
      if (!isCdpIdentifier(params.breakpointId) || !policy.breakpointIds.has(params.breakpointId)) return;
      const location = readProtocolRecord(params.location);
      return policy.scripts.has(location.scriptId as string) ? copyFields(params, ["breakpointId", "location"]) : undefined;
    }
    case "Network.requestWillBeSent": {
      if (!isCdpIdentifier(params.requestId)) return;
      rememberValue(policy.requestIds, params.requestId, MAX_REQUEST_IDS);
      const request = readProtocolRecord(params.request);
      const safeRequest = copyFields(request, ["url", "method", "headers", "postData", "hasPostData", "initialPriority", "referrerPolicy"]);
      if (typeof safeRequest.postData === "string") {
        const limited = truncateUtf8(safeRequest.postData, 64 * 1024);
        safeRequest.postData = limited.text;
        if (limited.truncated) safeRequest.postDataTruncated = true;
      }
      return { ...copyFields(params, ["requestId", "loaderId", "documentURL", "timestamp", "wallTime", "type", "redirectResponse"]), request: safeRequest };
    }
    case "Network.responseReceived":
    case "Network.loadingFinished":
    case "Network.loadingFailed":
      return isCdpIdentifier(params.requestId) && policy.requestIds.has(params.requestId) ? copyFields(params, ["requestId", "timestamp", "type", "response", "encodedDataLength", "errorText", "canceled", "blockedReason"]) : undefined;
    default: return;
  }
}

export function truncateUtf8(value: string, maximumBytes: number): { text: string; truncated: boolean } {
  const prefix = value.slice(0, maximumBytes);
  const bytes = Buffer.from(prefix, "utf8");
  if (prefix.length === value.length && bytes.length <= maximumBytes) return { text: value, truncated: false };
  let end = Math.min(bytes.length, maximumBytes);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

function validateProfile(method: string, result: ProtocolRecord): void {
  const profile = readProtocolRecord(result.profile);
  if (method === "Profiler.stop") {
    if (!Array.isArray(profile.nodes) || profile.nodes.length > MAX_PROFILE_NODES ||
        profile.samples !== undefined && (!Array.isArray(profile.samples) || profile.samples.length > MAX_PROFILE_SAMPLES) ||
        profile.timeDeltas !== undefined && (!Array.isArray(profile.timeDeltas) || profile.timeDeltas.length > MAX_PROFILE_SAMPLES)) throw new Error("The CPU profile exceeded the runtime export limits.");
  } else {
    if (Array.isArray(profile.samples) && profile.samples.length > MAX_PROFILE_SAMPLES) throw new Error("The allocation profile exceeded the runtime export limits.");
    const pending: unknown[] = [profile.head];
    let nodeCount = 0;
    while (pending.length) {
      const node = readProtocolRecord(pending.pop());
      nodeCount += 1;
      if (nodeCount > MAX_PROFILE_NODES) throw new Error("The allocation profile exceeded the runtime export limits.");
      if (Array.isArray(node.children)) {
        if (pending.length + node.children.length + nodeCount > MAX_PROFILE_NODES) throw new Error("The allocation profile exceeded the runtime export limits.");
        pending.push(...node.children);
      }
    }
  }
}

// Check the size before stringify: a large CPU/sampling response must fail rather
// than allocate an unbounded serialized copy or return a silently partial profile.
export function assertBoundedJson(value: unknown, maximumBytes = MAX_JSON_BYTES): void {
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  const visited = new Set<object>();
  let bytes = 0;
  let itemCount = 0;
  while (pending.length) {
    const entry = pending.pop()!;
    itemCount += 1;
    if (itemCount > 750_000 || entry.depth > 128) throw new Error("The JSON response exceeded the runtime limits.");
    if (typeof entry.value === "string") {
      if (entry.value.length > maximumBytes) throw new Error("The JSON response exceeded the runtime size limit.");
      bytes += Buffer.byteLength(JSON.stringify(entry.value));
    } else if (entry.value !== null && typeof entry.value === "object") {
      if (visited.has(entry.value)) throw new Error("A cyclic JSON response is not permitted.");
      visited.add(entry.value);
      const record = Array.isArray(entry.value) ? entry.value : readProtocolRecord(entry.value);
      const entries = Object.entries(record);
      bytes += 2 + Math.max(0, entries.length - 1);
      if (pending.length + entries.length + itemCount > 750_000) throw new Error("The JSON response exceeded the runtime limits.");
      for (const [name, child] of entries) {
        if (!Array.isArray(record)) bytes += Buffer.byteLength(JSON.stringify(name)) + 1;
        pending.push({ value: child, depth: entry.depth + 1 });
      }
    } else bytes += typeof entry.value === "number" ? String(entry.value).length : entry.value === true ? 4 : entry.value === false ? 5 : 4;
    if (bytes > maximumBytes) throw new Error("The JSON response exceeded the runtime size limit.");
  }
}

export function acceptCommandResult(policy: TargetPolicy, method: string, params: ProtocolRecord, value: unknown, objectGeneration = policy.objectGeneration): ProtocolRecord {
  const result = readProtocolRecord(value);
  if (method === "Debugger.getScriptSource") {
    const source = truncateUtf8(typeof result.scriptSource === "string" ? result.scriptSource : "", MAX_SOURCE_BYTES);
    return { scriptSource: source.text, truncated: source.truncated };
  }
  if (method === "Network.getResponseBody") {
    const body = typeof result.body === "string" ? result.body : "";
    if (result.base64Encoded === true) {
      const prefixLength = Math.ceil(MAX_RESPONSE_BODY_BYTES / 3) * 4;
      const bytes = Buffer.from(body.slice(0, prefixLength), "base64");
      return { body: bytes.subarray(0, MAX_RESPONSE_BODY_BYTES).toString("base64"), base64Encoded: true, truncated: body.length > prefixLength || bytes.length > MAX_RESPONSE_BODY_BYTES };
    }
    const limited = truncateUtf8(body, MAX_RESPONSE_BODY_BYTES);
    return { body: limited.text, base64Encoded: false, truncated: limited.truncated };
  }
  if (method === "Profiler.stop" || method === "HeapProfiler.stopSampling") validateProfile(method, result);
  assertBoundedJson(result);
  if (method === "Debugger.setBreakpoint" && isCdpIdentifier(result.breakpointId)) rememberValue(policy.breakpointIds, result.breakpointId, MAX_BREAKPOINT_IDS);
  if (method === "Debugger.removeBreakpoint") policy.breakpointIds.delete(params.breakpointId as string);
  if (method === "Debugger.disable") { policy.scripts.clear(); policy.breakpointIds.clear(); clearPausedObjects(policy); }
  if (method === "Runtime.getProperties") {
    if (!policy.paused || objectGeneration !== policy.objectGeneration || !policy.objectIds.has(params.objectId as string)) throw new Error("The paused scope is no longer current.");
    const properties: ProtocolRecord[] = [];
    if (Array.isArray(result.result)) for (const entry of result.result.slice(0, MAX_OBJECT_IDS)) {
      const property = readProtocolRecord(entry);
      if (property.isOwn === false || !Object.hasOwn(property, "value") || Object.hasOwn(property, "get") || Object.hasOwn(property, "set")) continue;
      registerObject(policy, property.value);
      properties.push(copyFields(property, ["name", "value", "writable", "configurable", "enumerable", "isOwn", "wasThrown"]));
    }
    return { result: properties, truncated: Array.isArray(result.result) && result.result.length > MAX_OBJECT_IDS };
  }
  return result;
}
