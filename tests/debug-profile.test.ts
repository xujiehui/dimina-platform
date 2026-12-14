import assert from "node:assert/strict";
import test from "node:test";
import { summarizeCpuProfile, summarizeHeapProfile } from "../apps/vscode-extension/src/debug-profile.js";

interface FixtureCallFrame {
  functionName: string;
  url: string;
  lineNumber: number;
}

interface CpuFixtureNode {
  id: number;
  callFrame: FixtureCallFrame;
  children?: number[];
  hitCount?: number;
}

interface CpuFixture {
  nodes: CpuFixtureNode[];
  samples: number[];
  timeDeltas: number[];
  startTime: number;
  endTime: number;
}

interface HeapFixtureNode {
  callFrame: FixtureCallFrame;
  selfSize: number;
  children: HeapFixtureNode[];
}

const preserveUrl = (url: string) => url;
const formatWorkspaceUrl = (url: string) => url.replace("file:///workspace/", "workspace:/");

function createCpuFixture(): CpuFixture {
  return JSON.parse(`{
    "startTime": 1000000, "endTime": 1020000,
    "nodes": [
      {"id":1,"callFrame":{"functionName":"(root)","scriptId":"0","url":"","lineNumber":-1,"columnNumber":-1},"children":[2,5,6]},
      {"id":2,"callFrame":{"functionName":"parse","scriptId":"42","url":"file:///workspace/parser.js","lineNumber":10,"columnNumber":0},"children":[3,4],"hitCount":2},
      {"id":3,"callFrame":{"functionName":"tokenize","scriptId":"42","url":"file:///workspace/parser.js","lineNumber":0,"columnNumber":0},"hitCount":99999},
      {"id":4,"callFrame":{"functionName":"parse","scriptId":"42","url":"file:///workspace/parser.js","lineNumber":10,"columnNumber":0}},
      {"id":5,"callFrame":{"functionName":"(idle)","scriptId":"0","url":"","lineNumber":-1,"columnNumber":-1}},
      {"id":6,"callFrame":{"functionName":"never sampled","scriptId":"42","url":"file:///workspace/parser.js","lineNumber":99,"columnNumber":0},"hitCount":500}
    ],
    "samples": [3,2,3,4,5,2],
    "timeDeltas": [1000,2000,3000,4000,0,500]
  }`);
}

function createHeapFixture(): { head: HeapFixtureNode } {
  return JSON.parse(`{
    "head": {
      "id":1,"callFrame":{"functionName":"(root)","scriptId":"0","url":"","lineNumber":-1,"columnNumber":-1},"selfSize":0,
      "children":[
        {"id":2,"callFrame":{"functionName":"allocate","scriptId":"7","url":"file:///workspace/cache.js","lineNumber":10,"columnNumber":0},"selfSize":64,"children":[
          {"id":3,"callFrame":{"functionName":"allocate","scriptId":"7","url":"file:///workspace/cache.js","lineNumber":10,"columnNumber":0},"selfSize":16,"children":[
            {"id":4,"callFrame":{"functionName":"","scriptId":"0","url":"","lineNumber":-1,"columnNumber":-1},"selfSize":8,"children":[]}
          ]}
        ]},
        {"id":5,"callFrame":{"functionName":"allocate","scriptId":"7","url":"file:///workspace/cache.js","lineNumber":10,"columnNumber":0},"selfSize":32,"children":[]},
        {"id":6,"callFrame":{"functionName":"allocate","scriptId":"8","url":"file:///workspace/other.js","lineNumber":10,"columnNumber":0},"selfSize":128,"children":[]},
        {"id":7,"callFrame":{"functionName":"allocate","scriptId":"7","url":"file:///workspace/cache.js","lineNumber":11,"columnNumber":0},"selfSize":4,"children":[]}
      ]
    },
    "samples":[{"size":64,"nodeId":2,"ordinal":1},{"size":128,"nodeId":6,"ordinal":2}]
  }`);
}

function createCpuChain(depth: number): CpuFixture {
  const nodes = Array.from({ length: depth }, (_, index): CpuFixtureNode => ({
    id: index + 1,
    callFrame: { functionName: `frame-${index + 1}`, url: "chain.js", lineNumber: index },
    children: index + 1 < depth ? [index + 2] : [],
  }));
  return { nodes, samples: [depth], timeDeltas: [1_000], startTime: 0, endTime: 1_000 };
}

function createHeapNode(name = "allocate", selfSize = 1): HeapFixtureNode {
  return { callFrame: { functionName: name, url: "heap.js", lineNumber: 0 }, selfSize, children: [] };
}

function createHeapChain(depth: number): { head: HeapFixtureNode } {
  const head = createHeapNode();
  let parent = head;
  for (let level = 1; level < depth; level += 1) {
    const child = createHeapNode();
    parent.children.push(child);
    parent = child;
  }
  return { head };
}

test("CPU summaries use sampled microsecond deltas and ancestor totals without inventing unsampled time", () => {
  const profile = createCpuFixture();
  const original = structuredClone(profile);
  assert.deepEqual(summarizeCpuProfile(profile, formatWorkspaceUrl), {
    durationMs: 20,
    samples: 6,
    functions: [
      { name: "tokenize", url: "workspace:/parser.js", lineNumber: 0, selfMs: 4, totalMs: 4 },
      { name: "parse", url: "workspace:/parser.js", lineNumber: 10, selfMs: 4, totalMs: 4 },
      { name: "parse", url: "workspace:/parser.js", lineNumber: 10, selfMs: 2.5, totalMs: 10.5 },
      { name: "(root)", url: "", lineNumber: -1, selfMs: 0, totalMs: 10.5 },
      { name: "(idle)", url: "", lineNumber: -1, selfMs: 0, totalMs: 0 },
    ],
  });
  assert.deepEqual(profile, original, "Summarization must not modify the protocol payload.");
  assert.deepEqual(summarizeCpuProfile({ ...profile, samples: [], timeDeltas: [] }, preserveUrl), {
    durationMs: 20, samples: 0, functions: [],
  }, "hitCount and elapsed time cannot substitute for real samples.");
});

test("heap summaries combine recursive and sibling locations while preserving distinct sources and lines", () => {
  const profile = createHeapFixture();
  const original = structuredClone(profile);
  assert.deepEqual(summarizeHeapProfile(profile, formatWorkspaceUrl), {
    sampledBytes: 252,
    allocations: [
      { name: "allocate", url: "workspace:/other.js", lineNumber: 10, bytes: 128 },
      { name: "allocate", url: "workspace:/cache.js", lineNumber: 10, bytes: 112 },
      { name: "", url: "", lineNumber: -1, bytes: 8 },
      { name: "allocate", url: "workspace:/cache.js", lineNumber: 11, bytes: 4 },
    ],
  });
  assert.deepEqual(profile, original);
  const collapsedUrls = summarizeHeapProfile(profile, () => "redacted");
  assert.equal(collapsedUrls.allocations.length, 4, "Formatting must not merge different original URLs.");
  assert.deepEqual(summarizeHeapProfile({ head: createHeapNode("", 0) }, preserveUrl), {
    sampledBytes: 0, allocations: [],
  });
});

test("CPU summaries reject malformed protocol shapes, broken references, nonfinite values, and overflow", () => {
  const valid = createCpuFixture();
  const invalidCases: Array<[string, unknown]> = [
    ["null", null],
    ["array profile", []],
    ["missing nodes", {}],
    ["non-array nodes", { ...valid, nodes: {} }],
    ["sparse nodes", { ...valid, nodes: new Array(1) }],
    ["sparse samples", { ...valid, samples: new Array(valid.samples.length) }],
    ["sparse deltas", { ...valid, timeDeltas: new Array(valid.timeDeltas.length) }],
    ["missing deltas", { ...valid, timeDeltas: undefined }],
    ["unequal sample and delta counts", { ...valid, timeDeltas: [1] }],
    ["unknown sample", { ...valid, samples: [999], timeDeltas: [1] }],
    ["fractional sample id", { ...valid, samples: [2.5], timeDeltas: [1] }],
    ["duplicate ids", { ...valid, nodes: [valid.nodes[0], valid.nodes[0]] }],
    ["unknown child", { ...valid, nodes: [{ ...valid.nodes[0], children: [999] }] }],
    ["duplicate child", { ...valid, nodes: [{ ...valid.nodes[0], children: [2, 2] }, valid.nodes[1]] }],
    ["multiple parents", { ...valid, nodes: [valid.nodes[0], valid.nodes[1], { ...valid.nodes[2], children: [4] }, ...valid.nodes.slice(3)] }],
    ["invalid call frame", { ...valid, nodes: [{ id: 1, callFrame: null }] }],
    ["non-string name", { ...valid, nodes: [{ id: 1, callFrame: { functionName: 42, url: "", lineNumber: 0 } }] }],
    ["non-string URL", { ...valid, nodes: [{ id: 1, callFrame: { functionName: "", url: {}, lineNumber: 0 } }] }],
    ["fractional line", { ...valid, nodes: [{ id: 1, callFrame: { functionName: "", url: "", lineNumber: 0.5 } }] }],
    ["reversed timestamps", { ...valid, endTime: valid.startTime - 1 }],
    ["self time overflow", { ...valid, samples: [3, 3], timeDeltas: [Number.MAX_VALUE, Number.MAX_VALUE] }],
    ["parent time overflow", { ...valid, samples: [3, 4], timeDeltas: [Number.MAX_VALUE, Number.MAX_VALUE] }],
  ];
  for (const invalidNumber of [NaN, Infinity, -Infinity, -1]) {
    invalidCases.push(
      ["invalid startTime", { ...valid, startTime: invalidNumber }],
      ["invalid endTime", { ...valid, endTime: invalidNumber }],
      ["invalid delta", { ...valid, samples: [3], timeDeltas: [invalidNumber] }],
      ["invalid node id", { ...valid, nodes: [{ ...valid.nodes[0], id: invalidNumber }] }],
    );
  }
  for (const [description, profile] of invalidCases) {
    assert.throws(() => summarizeCpuProfile(profile, preserveUrl), /Invalid debug profile/, description);
  }
});

test("heap summaries reject malformed trees, nonfinite sizes, and accumulated overflow", () => {
  const valid = createHeapNode();
  const invalidCases: Array<[string, unknown]> = [
    ["missing head", {}],
    ["array head", { head: [] }],
    ["missing children", { head: { callFrame: valid.callFrame, selfSize: 1 } }],
    ["non-array children", { head: { ...valid, children: {} } }],
    ["sparse children", { head: { ...valid, children: new Array(1) } }],
    ["invalid child", { head: { ...valid, children: [null] } }],
    ["invalid call frame", { head: { ...valid, callFrame: { ...valid.callFrame, lineNumber: -2 } } }],
    ["overflow", { head: { ...valid, selfSize: Number.MAX_VALUE, children: [createHeapNode("child", Number.MAX_VALUE)] } }],
  ];
  for (const selfSize of [NaN, Infinity, -Infinity, -1, "64"]) {
    invalidCases.push(["invalid selfSize", { head: { ...valid, selfSize } }]);
  }
  for (const [description, profile] of invalidCases) {
    assert.throws(() => summarizeHeapProfile(profile, preserveUrl), /Invalid debug profile/, description);
  }
});

test("cycles and shared heap nodes are rejected, including unsampled CPU cycles", () => {
  const cpu = createCpuChain(3);
  cpu.nodes[0].children = [];
  cpu.nodes[2].children = [2];
  cpu.samples = [];
  cpu.timeDeltas = [];
  assert.throws(() => summarizeCpuProfile(cpu, preserveUrl), /cycles/);
  const selfReferencingCpu = createCpuChain(1);
  selfReferencingCpu.nodes[0].children = [1];
  assert.throws(() => summarizeCpuProfile(selfReferencingCpu, preserveUrl), /cycles/);

  const cyclicHeap = createHeapChain(2);
  cyclicHeap.head.children[0].children.push(cyclicHeap.head);
  assert.throws(() => summarizeHeapProfile(cyclicHeap, preserveUrl), /cycles/);
  const sharedChild = createHeapNode();
  assert.throws(() => summarizeHeapProfile({ head: { ...createHeapNode(), children: [sharedChild, sharedChild] } }, preserveUrl), /shared children/);
});

test("depth limits accept their boundaries and reject the next level without recursive traversal", () => {
  const cpu = summarizeCpuProfile(createCpuChain(256), preserveUrl);
  assert.equal(cpu.functions.find((entry) => entry.name === "frame-1")?.totalMs, 1);
  assert.throws(() => summarizeCpuProfile(createCpuChain(257), preserveUrl), /depth/);
  assert.deepEqual(summarizeHeapProfile(createHeapChain(128), preserveUrl), {
    sampledBytes: 128,
    allocations: [{ name: "allocate", url: "heap.js", lineNumber: 0, bytes: 128 }],
  });
  assert.throws(() => summarizeHeapProfile(createHeapChain(129), preserveUrl), /depth/);
});

test("node and sample limits retain valid boundary data and reject oversized payloads", () => {
  const nodes = Array.from({ length: 10_000 }, (_, index): CpuFixtureNode => ({
    id: index + 1,
    callFrame: { functionName: `frame-${index + 1}`, url: "wide.js", lineNumber: index },
    children: index === 0 ? Array.from({ length: 9_999 }, (_, childIndex) => childIndex + 2) : [],
  }));
  const profile = { nodes, samples: Array<number>(200_000).fill(2), timeDeltas: Array<number>(200_000).fill(1), startTime: 0, endTime: 200_000 };
  const cpu = summarizeCpuProfile(profile, preserveUrl);
  assert.equal(cpu.samples, 200_000);
  assert.equal(cpu.functions[0].selfMs, 200);
  assert.equal(cpu.functions[1].totalMs, 200);
  assert.throws(() => summarizeCpuProfile({ ...profile, nodes: [...nodes, nodes[0]] }, preserveUrl), /10000/);
  assert.throws(() => summarizeCpuProfile({ ...profile, samples: new Array(200_001) }, preserveUrl), /200000/);
  assert.throws(() => summarizeCpuProfile({ ...profile, timeDeltas: new Array(200_001) }, preserveUrl), /200000/);

  const head = createHeapNode("root", 0);
  head.children = Array.from({ length: 9_999 }, () => createHeapNode());
  assert.equal(summarizeHeapProfile({ head }, preserveUrl).sampledBytes, 9_999);
  head.children.push(createHeapNode());
  assert.throws(() => summarizeHeapProfile({ head }, preserveUrl), /10000/);
});

test("top 200 summaries keep complete sampled totals and select the largest measured entries", () => {
  const cpu = createCpuChain(1);
  cpu.nodes[0].children = [];
  cpu.samples = [];
  cpu.timeDeltas = [];
  const head = createHeapNode("root", 0);
  for (let entryIndex = 1; entryIndex <= 250; entryIndex += 1) {
    cpu.nodes.push({ id: entryIndex + 1, callFrame: { functionName: `work-${entryIndex}`, url: "top.js", lineNumber: entryIndex } });
    cpu.nodes[0].children!.push(entryIndex + 1);
    cpu.samples.push(entryIndex + 1);
    cpu.timeDeltas.push(entryIndex * 1_000);
    head.children.push(createHeapNode(`allocate-${entryIndex}`, entryIndex));
  }
  cpu.endTime = 31_375_000;
  const cpuSummary = summarizeCpuProfile(cpu, preserveUrl);
  assert.equal(cpuSummary.samples, 250);
  assert.equal(cpuSummary.durationMs, 31_375);
  assert.equal(cpuSummary.functions.length, 200);
  assert.equal(cpuSummary.functions[0].name, "work-250");
  assert.equal(cpuSummary.functions.at(-1)?.selfMs, 51);
  const heapSummary = summarizeHeapProfile({ head }, preserveUrl);
  assert.equal(heapSummary.sampledBytes, 31_375);
  assert.equal(heapSummary.allocations.length, 200);
  assert.equal(heapSummary.allocations[0].name, "allocate-250");
  assert.equal(heapSummary.allocations.at(-1)?.bytes, 51);
});

test("profile validation never invokes payload getters, array iterators, or inherited properties", () => {
  let getterCalls = 0;
  const unexpectedGetter = () => { getterCalls += 1; throw new Error("Payload getter executed"); };
  const accessorCpuProfile = createCpuFixture();
  Object.defineProperty(accessorCpuProfile, "nodes", { get: unexpectedGetter });
  assert.throws(() => summarizeCpuProfile(accessorCpuProfile, preserveUrl), /own data property/);

  const accessorCpuFrame = createCpuFixture();
  Object.defineProperty(accessorCpuFrame.nodes[1].callFrame, "functionName", { get: unexpectedGetter });
  assert.throws(() => summarizeCpuProfile(accessorCpuFrame, preserveUrl), /own data property/);
  const accessorCpuSample = createCpuFixture();
  Object.defineProperty(accessorCpuSample.samples, "0", { get: unexpectedGetter });
  assert.throws(() => summarizeCpuProfile(accessorCpuSample, preserveUrl), /own data property/);
  const accessorCpuChildren = createCpuFixture();
  Object.defineProperty(accessorCpuChildren.nodes[0], "children", { get: unexpectedGetter });
  assert.throws(() => summarizeCpuProfile(accessorCpuChildren, preserveUrl), /own data property/);

  const accessorHeap = createHeapFixture();
  Object.defineProperty(accessorHeap.head, "selfSize", { get: unexpectedGetter });
  assert.throws(() => summarizeHeapProfile(accessorHeap, preserveUrl), /own data property/);
  const accessorHeapChild = createHeapFixture();
  Object.defineProperty(accessorHeapChild.head.children, "0", { get: unexpectedGetter });
  assert.throws(() => summarizeHeapProfile(accessorHeapChild, preserveUrl), /own data property/);

  const inheritedCpu = Object.create(createCpuFixture()) as unknown;
  const inheritedHeap = { head: Object.create(createHeapNode()) as unknown };
  assert.throws(() => summarizeCpuProfile(inheritedCpu, preserveUrl), /JSON object/);
  assert.throws(() => summarizeHeapProfile(inheritedHeap, preserveUrl), /JSON object/);

  const dataOnlyCpu = createCpuFixture();
  Object.defineProperty(dataOnlyCpu.samples, Symbol.iterator, { get: unexpectedGetter });
  Object.defineProperty(dataOnlyCpu, "toJSON", { get: unexpectedGetter });
  Object.defineProperty(dataOnlyCpu.nodes[1], "hitCount", { get: unexpectedGetter });
  assert.equal(summarizeCpuProfile(dataOnlyCpu, preserveUrl).samples, 6);
  const dataOnlyHeap = createHeapFixture();
  Object.defineProperty(dataOnlyHeap.head.children, Symbol.iterator, { get: unexpectedGetter });
  assert.equal(summarizeHeapProfile(dataOnlyHeap, preserveUrl).sampledBytes, 252);
  assert.equal(getterCalls, 0);
});
