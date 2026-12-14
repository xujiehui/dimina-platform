import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { transform } from "esbuild";
import type { ProjectDetailsPanel, ProjectDetailsAction } from "../apps/vscode-extension/src/project-details-panel.js";

const moduleUrl = new URL("../apps/vscode-extension/src/project-details-panel.ts", import.meta.url);
const { code } = await transform(await readFile(moduleUrl, "utf8"), { loader: "ts", format: "cjs", target: "node22" });
const requireDependency = createRequire(moduleUrl);

test("the guide escapes project data and only admits exact nonce-bound known actions until disposed", () => {
  let receive: (message: unknown) => void = () => undefined;
  let close: () => void = () => undefined;
  let subscriptionDisposed = false;
  const actions: ProjectDetailsAction[] = [];
  const view = {
    webview: { html: "", onDidReceiveMessage: (listener: typeof receive) => {
      receive = listener;
      return { dispose: () => { subscriptionDisposed = true; } };
    } },
    onDidDispose: (listener: () => void) => { close = listener; },
    dispose: () => close(), reveal: () => undefined,
  };
  const module = { exports: {} as { ProjectDetailsPanel: typeof ProjectDetailsPanel } };
  runInNewContext(code, {
    module, exports: module.exports,
    require: (specifier: string) => specifier === "vscode"
      ? { window: { createWebviewPanel: () => view }, ViewColumn: { Active: 1 } } : requireDependency(specifier),
  });
  const panel = new module.exports.ProjectDetailsPanel({ projectName: '<script src="remote"></script>', buildState: "尚未编译", trusted: false }, (action) => actions.push(action));
  const html = view.webview.html;
  assert.match(html, /&lt;script src=&quot;remote&quot;&gt;&lt;\/script&gt;/);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /base-uri 'none'; form-action 'none'/);
  assert.doesNotMatch(html, /<iframe|<a\b|https?:\/\/|command:/);
  assert.match(html, /data-operation="device" disabled/);
  const nonce = /<script nonce="([a-f0-9]+)">/.exec(html)?.[1];
  assert.ok(nonce);
  let getters = 0;
  for (const message of [
    { nonce: "forged", operation: "build" }, { nonce, operation: "unknown" },
    { nonce, operation: "build", command: "arbitrary" }, { nonce, operation: "build", [Symbol("extra")]: true },
    { nonce, get operation() { getters += 1; return "build"; } },
  ]) receive(message);
  assert.equal(getters, 0);
  assert.deepEqual(actions, []);
  receive({ nonce, operation: "trust" });
  receive({ nonce, operation: "logs" });
  assert.deepEqual(actions, ["trust", "logs"]);
  panel.dispose();
  receive({ nonce, operation: "build" });
  assert.deepEqual(actions, ["trust", "logs"]);
  assert.equal(subscriptionDisposed, true);
});
