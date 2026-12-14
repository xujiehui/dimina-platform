import type { DebugAllocation, DebugProfileFunction } from "../../../packages/contracts/src/runtime-debug.js";

const MAX_PROFILE_NODES = 10_000;
const MAX_CPU_SAMPLES = 200_000;
const MAX_CPU_DEPTH = 256;
const MAX_HEAP_DEPTH = 128;
const MAX_SUMMARY_ENTRIES = 200;

interface ProfileCallFrame {
  name: string;
  url: string;
  lineNumber: number;
}

interface CpuProfileNode {
  identifier: number;
  callFrame: ProfileCallFrame;
  children: number[];
  parent?: CpuProfileNode;
  selfMicroseconds: number;
  totalMicroseconds: number;
  selfSamples: number;
  totalSamples: number;
}

interface BoundedArray {
  values: unknown[];
  length: number;
}

function invalidProfile(detail: string): never {
  throw new Error(`Invalid debug profile: ${detail}.`);
}

function readRecord(value: unknown, label: string): object {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalidProfile(`${label} must be a JSON object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    invalidProfile(`${label} must be a JSON object`);
  }
  return value;
}

function readProperty(record: object, name: string, optional = false): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, name);
  if (!descriptor && optional) return undefined;
  if (!descriptor || !("value" in descriptor)) {
    invalidProfile(`${name} must be an own data property`);
  }
  return descriptor.value;
}

function readArray(value: unknown, maximumLength: number, label: string): BoundedArray {
  if (!Array.isArray(value)) invalidProfile(`${label} must be an array`);
  const length = readProperty(value, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length > maximumLength) {
    invalidProfile(`${label} exceeds its ${maximumLength} entry limit`);
  }
  return { values: value, length };
}

function readArrayEntry(array: BoundedArray, index: number): unknown {
  return readProperty(array.values, String(index));
}

function readFiniteNumber(value: unknown, minimum: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
    invalidProfile(`${label} must be finite and at least ${minimum}`);
  }
  return value;
}

function readInteger(value: unknown, minimum: number, label: string): number {
  const number = readFiniteNumber(value, minimum, label);
  if (!Number.isSafeInteger(number)) invalidProfile(`${label} must be a safe integer`);
  return number;
}

function readCallFrame(value: unknown): ProfileCallFrame {
  const frame = readRecord(value, "callFrame");
  const name = readProperty(frame, "functionName");
  const url = readProperty(frame, "url");
  if (typeof name !== "string" || typeof url !== "string") {
    invalidProfile("callFrame functionName and url must be strings");
  }
  return { name, url, lineNumber: readInteger(readProperty(frame, "lineNumber"), -1, "lineNumber") };
}

function addFinite(total: number, amount: number, label: string): number {
  const result = total + amount;
  if (!Number.isFinite(result)) invalidProfile(`${label} overflowed`);
  return result;
}

export function summarizeCpuProfile(
  profile: unknown,
  formatUrl: (url: string) => string,
): { durationMs: number; samples: number; functions: DebugProfileFunction[] } {
  const record = readRecord(profile, "CPU profile");
  const rawNodes = readArray(readProperty(record, "nodes"), MAX_PROFILE_NODES, "nodes");
  const samples = readArray(readProperty(record, "samples"), MAX_CPU_SAMPLES, "samples");
  const timeDeltas = readArray(readProperty(record, "timeDeltas"), MAX_CPU_SAMPLES, "timeDeltas");
  if (samples.length !== timeDeltas.length) invalidProfile("samples and timeDeltas must have matching lengths");
  const startTime = readFiniteNumber(readProperty(record, "startTime"), 0, "startTime");
  const endTime = readFiniteNumber(readProperty(record, "endTime"), startTime, "endTime");
  const nodes = new Map<number, CpuProfileNode>();
  let childCount = 0;

  for (let nodeIndex = 0; nodeIndex < rawNodes.length; nodeIndex += 1) {
    const rawNode = readRecord(readArrayEntry(rawNodes, nodeIndex), "CPU node");
    const identifier = readInteger(readProperty(rawNode, "id"), 0, "node id");
    if (nodes.has(identifier)) invalidProfile("CPU node ids must be unique");
    const callFrame = readCallFrame(readProperty(rawNode, "callFrame"));
    const rawChildren = readProperty(rawNode, "children", true);
    const children: number[] = [];
    if (rawChildren !== undefined) {
      const childIdentifiers = readArray(rawChildren, MAX_PROFILE_NODES, "CPU children");
      childCount += childIdentifiers.length;
      if (childCount > MAX_PROFILE_NODES) invalidProfile("CPU child links exceed the node limit");
      for (let childIndex = 0; childIndex < childIdentifiers.length; childIndex += 1) {
        children.push(readInteger(readArrayEntry(childIdentifiers, childIndex), 0, "child id"));
      }
    }
    nodes.set(identifier, {
      identifier, callFrame, children,
      selfMicroseconds: 0, totalMicroseconds: 0, selfSamples: 0, totalSamples: 0,
    });
  }

  for (const node of nodes.values()) {
    for (const childIdentifier of node.children) {
      const child = nodes.get(childIdentifier);
      if (!child) invalidProfile("CPU children must refer to existing nodes");
      if (child.parent) invalidProfile("CPU nodes must have only one parent and no duplicate child links");
      child.parent = node;
    }
  }

  // Validate every parent chain, including nodes that never received a sample.
  for (const node of nodes.values()) {
    const ancestors = new Set<CpuProfileNode>();
    let ancestor: CpuProfileNode | undefined = node;
    while (ancestor) {
      if (ancestors.has(ancestor)) invalidProfile("CPU parent chains must not contain cycles");
      ancestors.add(ancestor);
      if (ancestors.size > MAX_CPU_DEPTH) invalidProfile(`CPU depth exceeds ${MAX_CPU_DEPTH}`);
      ancestor = ancestor.parent;
    }
  }

  for (let sampleIndex = 0; sampleIndex < samples.length; sampleIndex += 1) {
    const identifier = readInteger(readArrayEntry(samples, sampleIndex), 0, "sample node id");
    const node = nodes.get(identifier);
    if (!node) invalidProfile("CPU samples must refer to existing nodes");
    const delta = readFiniteNumber(readArrayEntry(timeDeltas, sampleIndex), 0, "time delta");
    node.selfMicroseconds = addFinite(node.selfMicroseconds, delta, "CPU self time");
    node.selfSamples += 1;
  }

  // The unsampled tail before endTime is not attributed to any function.
  for (const node of nodes.values()) {
    if (node.selfSamples === 0) continue;
    let ancestor: CpuProfileNode | undefined = node;
    while (ancestor) {
      ancestor.totalMicroseconds = addFinite(ancestor.totalMicroseconds, node.selfMicroseconds, "CPU total time");
      ancestor.totalSamples += node.selfSamples;
      ancestor = ancestor.parent;
    }
  }

  const functions = [...nodes.values()]
    .filter((node) => node.totalSamples > 0)
    .sort((first, second) => second.selfMicroseconds - first.selfMicroseconds)
    .slice(0, MAX_SUMMARY_ENTRIES)
    .map((node): DebugProfileFunction => ({
      ...node.callFrame,
      url: formatUrl(node.callFrame.url),
      selfMs: node.selfMicroseconds / 1_000,
      totalMs: node.totalMicroseconds / 1_000,
    }));
  return { durationMs: (endTime - startTime) / 1_000, samples: samples.length, functions };
}

export function summarizeHeapProfile(
  profile: unknown,
  formatUrl: (url: string) => string,
): { sampledBytes: number; allocations: DebugAllocation[] } {
  const record = readRecord(profile, "heap profile");
  const pending = [{ value: readProperty(record, "head"), depth: 1 }];
  const visited = new WeakSet<object>();
  const allocations = new Map<string, DebugAllocation>();
  let scheduledNodes = 1;
  let sampledBytes = 0;

  while (pending.length > 0) {
    const { value, depth } = pending.pop()!;
    if (depth > MAX_HEAP_DEPTH) invalidProfile(`heap depth exceeds ${MAX_HEAP_DEPTH}`);
    const node = readRecord(value, "heap node");
    if (visited.has(node)) invalidProfile("heap nodes must form a tree without cycles or shared children");
    visited.add(node);
    const callFrame = readCallFrame(readProperty(node, "callFrame"));
    const selfSize = readFiniteNumber(readProperty(node, "selfSize"), 0, "selfSize");
    const children = readArray(readProperty(node, "children"), MAX_PROFILE_NODES, "heap children");
    scheduledNodes += children.length;
    if (scheduledNodes > MAX_PROFILE_NODES) invalidProfile(`heap nodes exceed ${MAX_PROFILE_NODES}`);
    sampledBytes = addFinite(sampledBytes, selfSize, "sampled heap bytes");

    if (selfSize > 0) {
      // Aggregate by the original location, before URL formatting can hide distinctions.
      const key = JSON.stringify([callFrame.name, callFrame.url, callFrame.lineNumber]);
      const allocation = allocations.get(key);
      if (allocation) allocation.bytes = addFinite(allocation.bytes, selfSize, "heap allocation bytes");
      else allocations.set(key, { ...callFrame, bytes: selfSize });
    }

    for (let childIndex = children.length - 1; childIndex >= 0; childIndex -= 1) {
      pending.push({ value: readArrayEntry(children, childIndex), depth: depth + 1 });
    }
  }

  return {
    sampledBytes,
    allocations: [...allocations.values()]
      .sort((first, second) => second.bytes - first.bytes)
      .slice(0, MAX_SUMMARY_ENTRIES)
      .map((allocation) => ({ ...allocation, url: formatUrl(allocation.url) })),
  };
}
