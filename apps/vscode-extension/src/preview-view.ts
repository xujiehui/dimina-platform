import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import type { PreviewSurface } from "./preview-panel.js";

export class PreviewViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = "dimina.previewSimulator";
  private view?: vscode.WebviewView;
  private surface?: PreviewSurface;
  private subscriptions: vscode.Disposable[] = [];
  private placeholderNonce = "";
  private disposed = false;
  private readonly viewReadiness = new vscode.EventEmitter<void>();

  constructor(private readonly onOpen: () => void, private readonly onGuide?: () => void) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.releaseView();
    this.view = view;
    view.webview.options = { enableScripts: true, enableCommandUris: false, localResourceRoots: [] };
    this.showPlaceholder();
    this.subscriptions.push(view.onDidChangeVisibility(() => {
      // Only hiding this dock stops preview; the independent Chat sidebar does not affect it.
      if (!view.visible) this.surface?.dispose();
      this.viewReadiness.fire();
    }), view.onDidDispose(() => this.releaseView()), view.webview.onDidReceiveMessage((message: unknown) => {
      if (this.surface || !message || typeof message !== "object" || Array.isArray(message)) return;
      const properties = Object.getOwnPropertyDescriptors(message);
      if (Reflect.ownKeys(properties).length !== 2 || !properties.nonce || !properties.operation ||
          !("value" in properties.nonce) || !("value" in properties.operation) || properties.nonce.value !== this.placeholderNonce) return;
      if (properties.operation.value === "open") this.onOpen();
      if (properties.operation.value === "guide") this.onGuide?.();
    }));
    this.viewReadiness.fire();
  }

  async acquireSurface(): Promise<PreviewSurface> {
    if (this.disposed) throw new Error("The simulator view was disposed.");
    await vscode.commands.executeCommand(`${PreviewViewProvider.viewId}.focus`, { preserveFocus: true });
    const view = await this.waitForVisibleView();
    this.surface?.dispose();
    const disposal = new vscode.EventEmitter<void>();
    let closed = false;
    const surface: PreviewSurface = {
      webview: view.webview,
      onDidDispose: disposal.event,
      reveal: () => {
        void vscode.commands.executeCommand(`${PreviewViewProvider.viewId}.focus`, { preserveFocus: true });
        view.show(true);
      },
      dispose: () => {
        if (closed) return;
        closed = true;
        if (this.surface === surface) this.surface = undefined;
        disposal.fire();
        disposal.dispose();
        if (this.view === view && !this.disposed) this.showPlaceholder();
      },
    };
    this.surface = surface;
    return surface;
  }

  dispose(): void {
    this.disposed = true;
    this.releaseView();
    this.viewReadiness.fire();
    this.viewReadiness.dispose();
  }

  private waitForVisibleView(): Promise<vscode.WebviewView> {
    if (this.view?.visible) return Promise.resolve(this.view);
    return new Promise((resolveView, rejectView) => {
      const timer = setTimeout(() => {
        subscription.dispose();
        rejectView(new Error("The simulator view could not be opened."));
      }, 15_000);
      const subscription = this.viewReadiness.event(() => {
        if (!this.disposed && !this.view?.visible) return;
        clearTimeout(timer);
        subscription.dispose();
        if (this.disposed) rejectView(new Error("The simulator view was disposed."));
        else resolveView(this.view!);
      });
    });
  }

  private releaseView(): void {
    const subscriptions = this.subscriptions;
    this.subscriptions = [];
    this.view = undefined;
    this.surface?.dispose();
    for (const subscription of subscriptions) subscription.dispose();
  }

  private showPlaceholder(): void {
    if (!this.view) return;
    const nonce = randomBytes(24).toString("hex");
    this.placeholderNonce = nonce;
    this.view.webview.html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<style nonce="${nonce}">body{margin:0;min-height:100vh;display:grid;place-content:center;gap:12px;padding:24px;box-sizing:border-box;text-align:center;font:12px/1.8 var(--vscode-font-family);color:var(--vscode-descriptionForeground);background:var(--vscode-sideBar-background)}h1{font-size:15px;color:var(--vscode-foreground);margin:0}p{margin:0;max-width:280px}button{font:inherit;padding:7px 16px;border:1px solid var(--vscode-button-border,transparent);border-radius:3px;background:var(--vscode-button-background);color:var(--vscode-button-foreground);cursor:pointer}button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}</style>
</head><body><h1>&#x6A21;&#x62DF;&#x5668;&#x5C1A;&#x672A;&#x8FD0;&#x884C;</h1><p>&#x6253;&#x5F00;&#x5DE5;&#x7A0B;&#x540E;&#x70B9;&#x51FB;&#x4E0B;&#x65B9;&#x6309;&#x94AE;&#xFF0C;&#x7F16;&#x8BD1;&#x6210;&#x529F;&#x540E;&#x663E;&#x793A;&#x753B;&#x9762;&#x3002;&#x4FDD;&#x5B58;&#x4EE3;&#x7801;&#x53EF;&#x81EA;&#x52A8;&#x91CD;&#x65B0;&#x7F16;&#x8BD1;&#x3002;</p><button id="open">&#x6253;&#x5F00;&#x5B9E;&#x65F6;&#x9884;&#x89C8;</button>${this.onGuide ? '<button id="guide" class="secondary">&#x771F;&#x673A;&#x9884;&#x89C8;&#x4E0E;&#x4F7F;&#x7528;&#x6307;&#x5357;</button>' : ''}<p>&#x624B;&#x673A;&#x626B;&#x7801;&#x8BF7;&#x4F7F;&#x7528;&#x9876;&#x90E8;&#x201C;&#x7F16;&#x8BD1;&#x5E76;&#x771F;&#x673A;&#x9884;&#x89C8;&#x201D;&#xFF0C;&#x4E0D;&#x662F;&#x6B64;&#x5904;&#x7684; Web &#x6A21;&#x62DF;&#x5668;&#x3002;</p><script nonce="${nonce}">const editor=acquireVsCodeApi();for(const operation of ['open','guide'])document.getElementById(operation)?.addEventListener('click',()=>editor.postMessage({nonce:${JSON.stringify(nonce)},operation}));</script></body></html>`;
  }
}
