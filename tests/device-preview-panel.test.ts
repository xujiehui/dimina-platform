import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { transform } from "esbuild";
import * as qrCode from "qrcode";
import * as devicePreviewContract from "@dimina-studio/contracts/device-preview";
import type { DevicePreviewPanel, createDevicePreviewQr } from "../apps/vscode-extension/src/device-preview-panel.js";

const panelUrl = new URL("../apps/vscode-extension/src/device-preview-panel.ts", import.meta.url);
const requireDependency = createRequire(panelUrl);
const { code: compiledPanel } = await transform(await readFile(panelUrl, "utf8"), {
  loader: "ts", format: "cjs", target: "node22", sourcefile: fileURLToPath(panelUrl),
});

function createTicket(): devicePreviewContract.DevicePreviewTicket {
  return {
    protocolVersion: 1, host: "192.168.1.23", port: 43123, ticket: "a".repeat(64),
    appId: "device-preview-fixture", buildId: randomUUID(), versionCode: 1,
    sha256: "b".repeat(64), bytes: 2048, expiresAt: Date.now() + 300_000,
  };
}

async function createPanelFixture(context: TestContext, options: { withRefresh?: boolean; onOperation?: () => void } = {}) {
  let receiveMessage: (message: unknown) => void = () => undefined;
  let disposeListener: () => void = () => undefined;
  let disposed = false;
  let stopCount = 0;
  let refreshCount = 0;
  let disposalCount = 0;
  let messageDisposalCount = 0;
  const encodedPayloads: string[] = [];
  const creationArguments: unknown[][] = [];
  const revealArguments: unknown[][] = [];
  const webviewPanel = {
    webview: {
      html: "",
      onDidReceiveMessage: (listener: typeof receiveMessage) => {
        receiveMessage = listener;
        return { dispose: () => { messageDisposalCount += 1; } };
      },
    },
    onDidDispose: (listener: () => void) => { disposeListener = listener; return { dispose: () => undefined }; },
    reveal: (...argumentsList: unknown[]) => { revealArguments.push(argumentsList); },
    dispose: () => { if (!disposed) { disposed = true; disposeListener(); } },
  };
  const panelModule = { exports: {} as { DevicePreviewPanel: typeof DevicePreviewPanel; createDevicePreviewQr: typeof createDevicePreviewQr } };
  runInNewContext(compiledPanel, {
    module: panelModule, exports: panelModule.exports,
    require: (specifier: string) => specifier === "vscode"
      ? { window: { createWebviewPanel: (...argumentsList: unknown[]) => { creationArguments.push(argumentsList); return webviewPanel; } }, ViewColumn: { Beside: 2 } }
      : specifier === "@dimina-studio/contracts/device-preview" ? devicePreviewContract
        : specifier === "qrcode" ? {
          toDataURL: (payload: string, options: qrCode.QRCodeToDataURLOptions) => {
            encodedPayloads.push(payload);
            return qrCode.toDataURL(payload, options);
          },
        } : requireDependency(specifier),
  }, { filename: fileURLToPath(panelUrl) });
  const ticket = createTicket();
  const qrImage = await panelModule.exports.createDevicePreviewQr(ticket);
  const panel = new panelModule.exports.DevicePreviewPanel('<script>alert("project")</script>', ticket, qrImage, {
    onStop: () => { stopCount += 1; options.onOperation?.(); },
    onDispose: () => { disposalCount += 1; },
    ...(options.withRefresh === false ? {} : { onRefresh: () => { refreshCount += 1; options.onOperation?.(); } }),
  });
  context.after(() => panel.dispose());
  const nonce = /<script nonce="([a-f0-9]+)">/.exec(webviewPanel.webview.html)?.[1];
  assert.ok(nonce);
  return {
    panel, ticket, qrImage, nonce, creationArguments, revealArguments, encodedPayloads, webviewPanel,
    PanelConstructor: panelModule.exports.DevicePreviewPanel,
    receive: (message: unknown) => receiveMessage(message),
    get stopCount() { return stopCount; },
    get refreshCount() { return refreshCount; },
    get disposalCount() { return disposalCount; },
    get messageDisposalCount() { return messageDisposalCount; },
  };
}

test("device preview generates a real local PNG QR and a theme-aware, nonce-only webview", async (context) => {
  const fixture = await createPanelFixture(context);
  assert.deepEqual(fixture.encodedPayloads, [devicePreviewContract.encodeDevicePreviewTicket(fixture.ticket)]);
  const pngImage = Buffer.from(fixture.qrImage.slice("data:image/png;base64,".length), "base64");
  assert.equal(pngImage.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(pngImage.readUInt32BE(16), 480);
  assert.equal(pngImage.readUInt32BE(20), 480);
  const html = fixture.webviewPanel.webview.html;
  assert.match(html, /default-src 'none'; img-src data:; style-src 'nonce-[a-f0-9]+'; script-src 'nonce-[a-f0-9]+';/);
  assert.match(html, /base-uri 'none'; form-action 'none'; frame-src 'none'; connect-src 'none';/);
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /var\(--vscode-editor-background\)/);
  assert.match(html, /&lt;script&gt;alert\(&quot;project&quot;\)&lt;\/script&gt;/);
  for (const metadata of [fixture.ticket.appId, fixture.ticket.buildId, fixture.ticket.sha256, `${fixture.ticket.host}:${fixture.ticket.port}`]) {
    assert.ok(html.includes(metadata));
  }
  assert.match(html, /\u6700\u8fd1\u4e00\u6b21\u6210\u529f\u6784\u5efa/);
  assert.match(html, /\u5c1a\u672a\u6784\u5efa\u7684\u6539\u52a8\u4e0d\u4f1a\u51fa\u73b0/);
  assert.match(html, /Dimina Preview/);
  assert.match(html, /\u4e0d\u662f Expo Go/);
  assert.match(html, /\u540c\u4e00\u53ef\u4fe1\u5c40\u57df\u7f51/);
  assert.match(html, /\u5728\u624b\u673a\u4e0a\u786e\u8ba4\u4e0b\u8f7d\u4e0e\u5bfc\u5165/);
  assert.match(html, /\u4e8c\u7ef4\u7801\u6709\u6548\u4ec5\u8868\u793a\u5305\u53ef\u4e0b\u8f7d\uff0c\u4e0d\u4ee3\u8868\u624b\u673a\u5df2\u8fde\u63a5\u6216\u4e1a\u52a1\u9996\u5c4f\u5df2\u52a0\u8f7d/);
  assert.match(html, /\u672a\u52a0\u5bc6 HTTP/);
  assert.match(html, /5 \u5206\u949f/);
  assert.match(html, /\u6301\u7801\u8005\u5728\u6709\u6548\u671f\u5185\u53ef\u4e0b\u8f7d/);
  assert.match(html, /\u4e0d\u4f1a\u5378\u8f7d/);
  assert.match(html, /\u624b\u673a\u4e0a\u5df2\u5bfc\u5165\u7684\u5185\u5bb9\u4f1a\u4fdd\u7559/);
  assert.match(html, /iOS \u76ee\u524d\u5c1a\u65e0\u53ef\u5206\u53d1\u7684 IPA/);
  assert.match(html, /<details class="card">\s*<summary>/);
  assert.match(html, /Wi-Fi \/ AP \u9694\u79bb/);
  assert.match(html, /\u9632\u706b\u5899/);
  assert.match(html, /VPN/);
  assert.ok(!html.includes(fixture.ticket.ticket), "The bearer ticket must appear only inside the QR pixels, not in HTML or script data.");
  assert.doesNotMatch(html, /https?:\/\/|dimina-preview:\/\/|<iframe|<a\b|fetch\(|clipboard|window\.addEventListener\("message"/);
  const creation = structuredClone(fixture.creationArguments[0]);
  assert.equal(creation[0], "dimina.devicePreview");
  assert.deepEqual(creation[3], { enableScripts: true, enableCommandUris: false, localResourceRoots: [], retainContextWhenHidden: true });
});

for (const operation of ["stop", "refresh"] as const) {
  test(`only an exact nonce-bound ${operation} from the owning live panel is accepted once without reentry`, async (context) => {
    let requestAgain: () => void = () => undefined;
    const fixture = await createPanelFixture(context, { onOperation: () => requestAgain() });
    let getterCalls = 0;
    for (const message of [
      null, [], operation, { operation }, { nonce: "forged", operation },
      { nonce: fixture.nonce, operation: "start" }, { nonce: fixture.nonce, operation, extra: true },
      { nonce: fixture.nonce, operation, [Symbol("extra")]: true },
      { nonce: fixture.nonce, get operation() { getterCalls += 1; return operation; } },
      { get nonce() { getterCalls += 1; return fixture.nonce; }, operation },
      Object.create({ nonce: fixture.nonce, operation }),
      Object.assign(Object.create({ nonce: fixture.nonce }), { operation }),
      Object.defineProperty({ nonce: fixture.nonce, operation }, "extra", { value: true, enumerable: false }),
      Object.defineProperty({ nonce: fixture.nonce, operation }, "extra", { get: () => { getterCalls += 1; return true; } }),
    ]) fixture.receive(message);
    assert.equal(getterCalls, 0);
    assert.equal(fixture.stopCount, 0);
    assert.equal(fixture.refreshCount, 0);
    requestAgain = () => {
      fixture.receive({ nonce: fixture.nonce, operation: "stop" });
      fixture.receive({ nonce: fixture.nonce, operation: "refresh" });
    };
    fixture.receive({ nonce: fixture.nonce, operation });
    fixture.receive({ nonce: fixture.nonce, operation: "stop" });
    fixture.receive({ nonce: fixture.nonce, operation: "refresh" });
    assert.equal(fixture.stopCount, operation === "stop" ? 1 : 0);
    assert.equal(fixture.refreshCount, operation === "refresh" ? 1 : 0);
    fixture.panel.dispose();
    fixture.panel.dispose();
    fixture.receive({ nonce: fixture.nonce, operation });
    assert.equal(fixture.stopCount, operation === "stop" ? 1 : 0);
    assert.equal(fixture.refreshCount, operation === "refresh" ? 1 : 0);
    assert.equal(fixture.disposalCount, 1);
    assert.equal(fixture.messageDisposalCount, 1);
  });
}

test("disposing an unused panel rejects both operations and reveal does not create or renew a ticket", async (context) => {
  const fixture = await createPanelFixture(context);
  const originalHtml = fixture.webviewPanel.webview.html;
  fixture.panel.reveal();
  assert.deepEqual(fixture.revealArguments, [[2]]);
  assert.equal(fixture.webviewPanel.webview.html, originalHtml);
  assert.equal(fixture.encodedPayloads.length, 1);
  fixture.panel.dispose();
  fixture.panel.dispose();
  fixture.receive({ nonce: fixture.nonce, operation: "stop" });
  fixture.receive({ nonce: fixture.nonce, operation: "refresh" });
  fixture.panel.reveal();
  assert.equal(fixture.stopCount, 0);
  assert.equal(fixture.refreshCount, 0);
  assert.deepEqual(fixture.revealArguments, [[2]]);
  assert.equal(fixture.disposalCount, 1);
  assert.equal(fixture.messageDisposalCount, 1);
});

test("refresh is neither rendered nor accepted without its optional handler", async (context) => {
  const fixture = await createPanelFixture(context, { withRefresh: false });
  assert.doesNotMatch(fixture.webviewPanel.webview.html, /id="refresh-preview"/);
  fixture.receive({ nonce: fixture.nonce, operation: "refresh" });
  assert.equal(fixture.refreshCount, 0);
  fixture.receive({ nonce: fixture.nonce, operation: "stop" });
  assert.equal(fixture.stopCount, 1);
  const webview = runWebview(fixture.webviewPanel.webview.html, fixture.ticket.expiresAt);
  assert.equal(webview.element("preview-qr").hidden, true);
  assert.equal(webview.element("countdown").textContent, "\u8bf7\u91cd\u65b0\u8fd0\u884c\u771f\u673a\u9884\u89c8\uff0c\u83b7\u53d6\u65b0\u4e8c\u7ef4\u7801\u3002");
  webview.clickStop();
  assert.deepEqual(webview.messages, [{ nonce: fixture.nonce, operation: "stop" }]);
});

test("device preview rejects expired tickets and non-PNG or injected image sources before creating a panel", async (context) => {
  const fixture = await createPanelFixture(context);
  const handlers = { onStop: () => undefined, onDispose: () => undefined };
  const creationCount = fixture.creationArguments.length;
  for (const image of ["https://example.com/qr.png", "data:image/svg+xml;base64,PHN2Zz4=", `${fixture.qrImage}\" onload=\"alert(1)`]) {
    assert.throws(() => new fixture.PanelConstructor("Invalid image", fixture.ticket, image, handlers), /QR image is invalid/);
  }
  assert.throws(() => new fixture.PanelConstructor("Expired ticket", { ...fixture.ticket, expiresAt: Date.now() - 1 }, fixture.qrImage, handlers), /expired/);
  assert.equal(fixture.creationArguments.length, creationCount);
});

function runWebview(html: string, initialTime: number, onPostMessage?: () => void) {
  const elements = new Map<string, {
    textContent: string; hidden: boolean; disabled: boolean; listeners: Map<string, () => void>;
    addEventListener: (event: string, listener: () => void) => void;
  }>();
  for (const identifier of ["countdown", "preview-status", "preview-qr", "qr-placeholder", "expires-at", "stop-preview", "refresh-preview"]) {
    const markup = new RegExp(`<[^>]+id="${identifier}"[^>]*>`).exec(html)?.[0];
    if (!markup) continue;
    const listeners = new Map<string, () => void>();
    const initialText = new RegExp(`<([a-z]+)[^>]+id="${identifier}"[^>]*>([^<]*)</\\1>`).exec(html)?.[2] ?? "";
    elements.set(identifier, { textContent: initialText, hidden: /\shidden(?:\s|>)/.test(markup), disabled: /\sdisabled(?:\s|>)/.test(markup), listeners,
      addEventListener: (event, listener) => { listeners.set(event, listener); } });
  }
  const body = { dataset: { state: "available" } };
  const messages: unknown[] = [];
  const timers = new Map<number, () => void>();
  const windowListeners = new Map<string, () => void>();
  let currentTime = initialTime;
  let timerSequence = 0;
  class WebviewDate extends Date {
    constructor(timestamp: number = currentTime) { super(timestamp); }
    static now(): number { return currentTime; }
  }
  const script = /<script nonce="[a-f0-9]+">([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(script);
  runInNewContext(script, {
    document: { body, getElementById: (identifier: string) => elements.get(identifier) },
    window: { addEventListener: (event: string, listener: () => void) => { windowListeners.set(event, listener); } },
    Date: WebviewDate,
    setInterval: (callback: () => void) => { timers.set(++timerSequence, callback); return timerSequence; },
    clearInterval: (identifier: number) => timers.delete(identifier),
    acquireVsCodeApi: () => ({ postMessage: (message: unknown) => { messages.push(structuredClone(message)); onPostMessage?.(); } }),
  });
  return {
    body, messages, timers,
    element: (identifier: string) => elements.get(identifier)!,
    advanceTo: (timestamp: number) => { currentTime = timestamp; for (const callback of [...timers.values()]) callback(); },
    clickStop: () => elements.get("stop-preview")!.listeners.get("click")!(),
    clickRefresh: () => elements.get("refresh-preview")!.listeners.get("click")!(),
    hide: () => windowListeners.get("pagehide")!(),
  };
}

test("the Chinese local countdown hides expired QR codes without remote traffic and leaves refresh and revoke available", async (context) => {
  const fixture = await createPanelFixture(context);
  const webview = runWebview(fixture.webviewPanel.webview.html, fixture.ticket.expiresAt - 300_000);
  assert.equal(webview.element("preview-status").textContent, "\u4e8c\u7ef4\u7801\u6709\u6548\uff0c\u5305\u53ef\u4e0b\u8f7d");
  assert.equal(webview.element("countdown").textContent, "\u6709\u6548\u671f\u5269\u4f59 5:00");
  assert.equal(webview.element("expires-at").textContent, new Date(fixture.ticket.expiresAt).toLocaleString(undefined, { hour12: false }));
  assert.equal(webview.element("preview-qr").hidden, false);
  assert.equal(webview.element("qr-placeholder").hidden, true);
  webview.advanceTo(fixture.ticket.expiresAt - 1_000);
  assert.equal(webview.element("countdown").textContent, "\u6709\u6548\u671f\u5269\u4f59 0:01");
  webview.advanceTo(fixture.ticket.expiresAt);
  assert.equal(webview.body.dataset.state, "expired");
  assert.equal(webview.element("preview-qr").hidden, true);
  assert.equal(webview.element("qr-placeholder").hidden, false);
  assert.equal(webview.element("qr-placeholder").textContent, "\u4e8c\u7ef4\u7801\u5df2\u8fc7\u671f");
  assert.equal(webview.element("preview-status").textContent, "\u9884\u89c8\u5df2\u8fc7\u671f\uff0c\u5305\u4e0b\u8f7d\u5df2\u5173\u95ed");
  assert.equal(webview.element("countdown").textContent, "\u8bf7\u70b9\u51fb\u201c\u91cd\u65b0\u751f\u6210\u201d\u83b7\u53d6\u65b0\u4e8c\u7ef4\u7801\u3002");
  assert.equal(webview.element("stop-preview").disabled, false);
  assert.equal(webview.element("refresh-preview").disabled, false);
  assert.equal(webview.timers.size, 0);
  assert.deepEqual(webview.messages, []);
  webview.clickStop();
  webview.clickStop();
  webview.clickRefresh();
  assert.deepEqual(webview.messages, [{ nonce: fixture.nonce, operation: "stop" }]);
  assert.equal(webview.element("stop-preview").disabled, true);
  assert.equal(webview.element("refresh-preview").disabled, true);
  assert.equal(webview.body.dataset.state, "stopping");
  assert.equal(webview.element("preview-status").textContent, "\u6b63\u5728\u505c\u6b62\u9884\u89c8");
  const hiddenWebview = runWebview(fixture.webviewPanel.webview.html, Date.now());
  hiddenWebview.hide();
  assert.equal(hiddenWebview.timers.size, 0);
  const alreadyExpiredWebview = runWebview(fixture.webviewPanel.webview.html, fixture.ticket.expiresAt + 1);
  assert.equal(alreadyExpiredWebview.element("preview-qr").hidden, true);
  assert.equal(alreadyExpiredWebview.timers.size, 0);
  alreadyExpiredWebview.clickRefresh();
  assert.deepEqual(alreadyExpiredWebview.messages, [{ nonce: fixture.nonce, operation: "refresh" }]);
});

for (const operation of ["stop", "refresh"] as const) {
  test(`${operation} masks the old QR and locks both buttons before posting once, without a false device acknowledgement`, async (context) => {
    const fixture = await createPanelFixture(context);
    let observeRequest: () => void = () => undefined;
    const webview = runWebview(fixture.webviewPanel.webview.html, fixture.ticket.expiresAt - 300_000, () => observeRequest());
    observeRequest = () => {
      assert.equal(webview.element("preview-qr").hidden, true);
      assert.equal(webview.element("qr-placeholder").hidden, false);
      assert.equal(webview.element("stop-preview").disabled, true);
      assert.equal(webview.element("refresh-preview").disabled, true);
      assert.equal(webview.timers.size, 0);
      webview.clickStop();
      webview.clickRefresh();
    };
    if (operation === "stop") webview.clickStop(); else webview.clickRefresh();
    webview.clickRefresh();
    webview.clickStop();
    assert.deepEqual(webview.messages, [{ nonce: fixture.nonce, operation }]);
    assert.equal(webview.body.dataset.state, operation === "stop" ? "stopping" : "refreshing");
    const expectedStatus = operation === "stop" ? "\u6b63\u5728\u505c\u6b62\u9884\u89c8" : "\u6b63\u5728\u91cd\u65b0\u751f\u6210\u9884\u89c8";
    assert.equal(webview.element("preview-status").textContent, expectedStatus);
    assert.doesNotMatch(webview.element("preview-status").textContent, /\u5df2\u8fde\u63a5|\u5df2\u52a0\u8f7d/);
    if (operation === "refresh") {
      assert.equal(webview.element("qr-placeholder").textContent, "\u65e7\u4e8c\u7ef4\u7801\u5df2\u9690\u85cf");
      assert.match(webview.element("countdown").textContent, /\u5728\u7f16\u8f91\u5668\u4e2d\u91cd\u65b0\u786e\u8ba4\u9884\u89c8/);
    }
    webview.advanceTo(fixture.ticket.expiresAt + 1);
    assert.equal(webview.element("preview-status").textContent, expectedStatus);
    assert.equal(webview.element("preview-qr").hidden, true);
    webview.hide();
    assert.equal(webview.timers.size, 0);
  });
}
