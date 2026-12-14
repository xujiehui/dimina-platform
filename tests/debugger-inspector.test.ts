import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import type { DebuggerView } from "../apps/vscode-extension/src/debugger-view.js";
import type { InspectorCommand, InspectorSnapshot } from "../packages/contracts/src/preview-inspector.js";

const nativeRequire = createRequire(import.meta.url);
const bundle = build({
  entryPoints: ["apps/vscode-extension/src/debugger-view.ts"], bundle: true, write: false,
  platform: "node", format: "cjs", target: "node22", external: ["vscode"],
});

async function createDebuggerFixture(context: TestContext) {
  let messageListener: (message: unknown) => void = () => undefined;
  let visibilityListener: () => void = () => undefined;
  let disposalListener: () => void = () => undefined;
  const messages: { kind: string; epoch?: number }[] = [];
  const commands: InspectorCommand[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const view = {
    visible: true,
    webview: {
      html: "", options: {},
      onDidReceiveMessage: (listener: typeof messageListener) => { messageListener = listener; return { dispose: () => undefined }; },
      postMessage: async (message: typeof messages[number]) => { messages.push(structuredClone(message)); return true; },
    },
    onDidChangeVisibility: (listener: () => void) => { visibilityListener = listener; return { dispose: () => undefined }; },
    onDidDispose: (listener: () => void) => { disposalListener = listener; return { dispose: () => undefined }; },
    show: () => undefined,
  };
  const debuggerModule = { exports: {} as { DebuggerView: typeof DebuggerView } };
  runInNewContext((await bundle).outputFiles[0].text, {
    module: debuggerModule, exports: debuggerModule.exports,
    require: (specifier: string) => specifier === "vscode" ? {} : nativeRequire(specifier),
    setTimeout: (callback: () => void) => { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout: (timer: number) => timers.delete(timer),
  });
  const debuggerView = new debuggerModule.exports.DebuggerView();
  debuggerView.onInspect = (command) => commands.push(structuredClone(command));
  debuggerView.resolveWebviewView(view as never);
  context.after(() => debuggerView.dispose());
  const nonce = /<script nonce="([a-f0-9]+)">/.exec(view.webview.html)?.[1];
  assert.ok(nonce);
  messageListener({ nonce, operation: "ui.ready" });
  async function flush() {
    for (const [timer, callback] of [...timers]) { timers.delete(timer); callback(); }
    await Promise.resolve();
    await Promise.resolve();
  }
  return {
    debuggerView, commands, messages, flush,
    inspect: (command: InspectorCommand, epoch: number) => messageListener({ nonce, operation: "inspect", command, epoch }),
    hide: () => { view.visible = false; visibilityListener(); },
    release: () => disposalListener(),
  };
}

test("old inspector selections cannot target reused node IDs in a replacement runtime", async (context) => {
  const fixture = await createDebuggerFixture(context);
  const snapshot: InspectorSnapshot = {
    revision: 1, nodes: [{ nodeId: 1, parentId: null, name: "view", attributes: [], text: "" }],
    selectedNodeId: null, details: null, picking: false, truncated: false, message: "",
  };
  fixture.debuggerView.setInspector(snapshot);
  await fixture.flush();
  const previousEpoch = fixture.messages.find((message) => message.kind === "inspector.update")?.epoch;
  assert.equal(typeof previousEpoch, "number");
  const selection: InspectorCommand = { action: "select", revision: 1, nodeId: 1 };
  fixture.inspect(selection, previousEpoch!);
  assert.deepEqual(fixture.commands, [selection]);
  fixture.debuggerView.resetInspector();
  fixture.debuggerView.setInspector(snapshot);
  fixture.inspect(selection, previousEpoch!);
  assert.equal(fixture.commands.length, 1, "Reject the old UI before its asynchronous reset is delivered.");
  await fixture.flush();
  const replacementEpoch = fixture.messages.filter((message) => message.kind === "inspector.update").at(-1)?.epoch;
  assert.notEqual(replacementEpoch, previousEpoch);
  fixture.inspect(selection, replacementEpoch!);
  assert.deepEqual(fixture.commands, [selection, selection]);
});

test("hiding and releasing the debugger stop preview picking without requiring another UI click", async (context) => {
  const fixture = await createDebuggerFixture(context);
  fixture.hide();
  assert.deepEqual(fixture.commands.at(-1), { action: "stop" });
  fixture.release();
  assert.deepEqual(fixture.commands.at(-1), { action: "stop" });
});
