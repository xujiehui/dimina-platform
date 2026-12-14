import * as vscode from "vscode";
import { randomBytes } from "node:crypto";

export interface ProjectDetails {
  projectName?: string;
  appId?: string;
  buildId?: string;
  builtAt?: number;
  buildState: string;
  trusted: boolean;
}

export type ProjectDetailsAction = "create" | "open" | "trust" | "build" | "simulator" | "device" | "logs" | "problems" | "configuration";
const allowedActions = new Set<ProjectDetailsAction>(["create", "open", "trust", "build", "simulator", "device", "logs", "problems", "configuration"]);

export class ProjectDetailsPanel implements vscode.Disposable {
  private readonly panel: vscode.WebviewPanel;
  private readonly nonce = randomBytes(24).toString("hex");
  private disposed = false;

  constructor(details: ProjectDetails, onAction: (action: ProjectDetailsAction) => void) {
    this.panel = vscode.window.createWebviewPanel("dimina.projectDetails", "Dimina \u9879\u76ee\u4e0e\u9884\u89c8\u6307\u5357", {
      viewColumn: vscode.ViewColumn.Active, preserveFocus: false,
    }, { enableScripts: true, enableCommandUris: false, localResourceRoots: [] });
    const subscription = this.panel.webview.onDidReceiveMessage((message: unknown) => {
      if (this.disposed || !message || typeof message !== "object" || Array.isArray(message)) return;
      const properties = Object.getOwnPropertyDescriptors(message);
      if (Reflect.ownKeys(properties).length !== 2 || !properties.nonce || !properties.operation ||
          !("value" in properties.nonce) || !("value" in properties.operation) || properties.nonce.value !== this.nonce ||
          !allowedActions.has(properties.operation.value)) return;
      onAction(properties.operation.value as ProjectDetailsAction);
    });
    this.panel.onDidDispose(() => { this.disposed = true; subscription.dispose(); });
    this.update(details);
  }

  update(details: ProjectDetails): void {
    if (!this.disposed) this.panel.webview.html = renderProjectDetails(details, this.nonce);
  }

  reveal(): void { if (!this.disposed) this.panel.reveal(); }
  get isDisposed(): boolean { return this.disposed; }
  dispose(): void { this.panel.dispose(); }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

function renderProjectDetails(details: ProjectDetails, nonce: string): string {
  const disabled = !details.projectName || !details.trusted ? " disabled" : "";
  const builtAt = details.builtAt ? new Date(details.builtAt).toLocaleString("zh-CN", { hour12: false }) : "\u5c1a\u65e0\u6210\u529f\u6784\u5efa";
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<title>Dimina &#x9879;&#x76EE;&#x4E0E;&#x9884;&#x89C8;&#x6307;&#x5357;</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;padding:28px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font:13px/1.7 var(--vscode-font-family)}main{max-width:920px;margin:auto}h1{margin:0 0 8px;font-size:22px}h2{margin:0 0 12px;font-size:15px}p{margin:8px 0}.muted{color:var(--vscode-descriptionForeground)}.section{padding:20px 0;border-top:1px solid var(--vscode-panel-border)}.actions{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0}button{font:inherit;border:1px solid var(--vscode-button-border,transparent);border-radius:3px;padding:6px 12px;cursor:pointer;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}button:hover{background:var(--vscode-button-secondaryHoverBackground)}button.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}button.primary:hover{background:var(--vscode-button-hoverBackground)}button:disabled{opacity:.5;cursor:default}button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}dl{display:grid;grid-template-columns:120px minmax(0,1fr);gap:8px 16px;margin:16px 0}dt{color:var(--vscode-descriptionForeground)}dd{margin:0;overflow-wrap:anywhere}code{font:12px var(--vscode-editor-font-family);overflow-wrap:anywhere}.notice{padding:12px 16px;background:var(--vscode-textBlockQuote-background);border-left:3px solid var(--vscode-editorWarning-foreground)}li{margin:8px 0}@media(max-width:600px){body{padding:16px}dl{grid-template-columns:1fr;gap:4px}dd{margin-bottom:10px}}
</style></head><body><main>
<p class="muted">DIMINA STUDIO / &#x672C;&#x5730;&#x5F00;&#x53D1;</p>
<h1>${escapeHtml(details.projectName ?? "\u4ece\u4e00\u4e2a\u5c0f\u7a0b\u5e8f\u5de5\u7a0b\u5f00\u59cb")}</h1>
<p class="muted">&#x7F16;&#x8F91;&#x3001;&#x7F16;&#x8BD1;&#x3001;&#x6A21;&#x62DF;&#x5668;&#x4E0E;&#x5C40;&#x57DF;&#x7F51;&#x771F;&#x673A;&#x9884;&#x89C8;&#xFF0C;&#x4E0D;&#x9700;&#x8981;&#x4E91;&#x8D26;&#x53F7;&#x3002;</p>
${!details.trusted ? '<p class="notice">&#x5F53;&#x524D;&#x5DE5;&#x4F5C;&#x533A;&#x672A;&#x4FE1;&#x4EFB;&#xFF0C;&#x7F16;&#x8BD1;&#x4E0E;&#x5206;&#x4EAB;&#x4E0D;&#x4F1A;&#x542F;&#x52A8;&#x3002;&#x53EA;&#x4FE1;&#x4EFB;&#x81EA;&#x5DF1;&#x786E;&#x8BA4;&#x6765;&#x6E90;&#x7684;&#x5DE5;&#x7A0B;&#x3002;</p><button data-operation="trust">&#x7BA1;&#x7406;&#x5DE5;&#x4F5C;&#x533A;&#x4FE1;&#x4EFB;</button>' : ''}
<div class="actions"><button data-operation="create">&#x65B0;&#x5EFA;&#x5DE5;&#x7A0B;</button><button data-operation="open">&#x5BFC;&#x5165;&#x5DE5;&#x7A0B;</button><button class="primary" data-operation="simulator"${disabled}>&#x6253;&#x5F00;&#x6A21;&#x62DF;&#x5668;&#x5E76;&#x7F16;&#x8BD1;</button></div>
<section class="section"><h2>&#x5F53;&#x524D;&#x5DE5;&#x7A0B;&#x4E0E;&#x6784;&#x5EFA;</h2>
<dl><dt>&#x7F16;&#x8BD1;&#x72B6;&#x6001;</dt><dd>${escapeHtml(details.buildState)}</dd><dt>App ID</dt><dd>${escapeHtml(details.appId ?? "\u9996\u6b21\u6210\u529f\u7f16\u8bd1\u540e\u663e\u793a")}</dd><dt>&#x6210;&#x529F;&#x6784;&#x5EFA;</dt><dd><code>${escapeHtml(details.buildId ?? "\u5c1a\u65e0")}</code></dd><dt>&#x6784;&#x5EFA;&#x65F6;&#x95F4;</dt><dd>${escapeHtml(builtAt)}</dd></dl>
<p class="muted">&#x6210;&#x529F;&#x6784;&#x5EFA;&#x662F;&#x5F53;&#x524D;&#x5DE5;&#x5177;&#x4F1A;&#x8BDD;&#x7684;&#x5DF2;&#x9A8C;&#x8BC1;&#x5236;&#x54C1;&#xFF0C;&#x4E0D;&#x4EE3;&#x8868;&#x672A;&#x4FDD;&#x5B58;&#x6216;&#x5C1A;&#x672A;&#x7F16;&#x8BD1;&#x7684;&#x4FEE;&#x6539;&#x3002;</p>
<div class="actions"><button data-operation="build"${disabled}>&#x4FDD;&#x5B58;&#x5E76;&#x7F16;&#x8BD1;</button><button data-operation="configuration"${disabled}>&#x6253;&#x5F00;&#x5DE5;&#x7A0B;&#x914D;&#x7F6E;</button><button data-operation="problems">&#x67E5;&#x770B;&#x95EE;&#x9898;</button><button data-operation="logs">&#x7F16;&#x8BD1;&#x65E5;&#x5FD7;</button></div></section>
<section class="section"><h2>&#x771F;&#x673A;&#x9884;&#x89C8;&#xFF1A;&#x4ECE;&#x7535;&#x8111;&#x5230;&#x624B;&#x673A;</h2>
<ol><li>&#x5B89;&#x88C5;&#x72EC;&#x7ACB;&#x7684; <strong>Dimina Preview</strong> App&#xFF0C;&#x4E0D;&#x662F;&#x5FAE;&#x4FE1;&#x626B;&#x4E00;&#x626B;&#x6216; Expo Go&#x3002;</li><li>&#x624B;&#x673A;&#x4E0E;&#x7535;&#x8111;&#x8FDE;&#x63A5;&#x540C;&#x4E00;&#x4E2A;&#x53EF;&#x4E92;&#x8BBF;&#x7684;&#x53EF;&#x4FE1;&#x5C40;&#x57DF;&#x7F51;&#x3002;</li><li>&#x70B9;&#x51FB;&#x201C;&#x7F16;&#x8BD1;&#x5E76;&#x771F;&#x673A;&#x9884;&#x89C8;&#x201D;&#xFF0C;&#x7F16;&#x8BD1;&#x6210;&#x529F;&#x540E;&#x9009;&#x62E9;&#x7F51;&#x5361;&#x5E76;&#x786E;&#x8BA4;&#x5206;&#x4EAB;&#xFF0C;&#x518D;&#x7528; App &#x626B;&#x7801;&#x3002;</li></ol>
<button class="primary" data-operation="device"${disabled}>&#x7F16;&#x8BD1;&#x5E76;&#x771F;&#x673A;&#x9884;&#x89C8;</button>
<p class="muted">Android &#x5B89;&#x88C5;&#x5305;&#xFF1A;<code>Dimina-Preview-api34-arm64.apk</code>&#xFF0C;&#x4EC5; ARM64 / Android 8.0+&#x3002;&#x5F53;&#x524D;&#x684C;&#x9762;&#x5BA2;&#x6237;&#x7AEF;&#x4E0D;&#x81EA;&#x52A8;&#x4E0B;&#x8F7D;&#x6216;&#x968F;&#x5305;&#x5206;&#x53D1; APK&#xFF0C;&#x8BF7;&#x5411;&#x5F00;&#x53D1;&#x8005;&#x83B7;&#x53D6;&#x5DF2;&#x6821;&#x9A8C;&#x7684;&#x5B89;&#x88C5;&#x6587;&#x4EF6;&#x3002;iOS &#x5B89;&#x88C5;&#x5305;&#x5C1A;&#x672A;&#x4EA4;&#x4ED8;&#x3002;</p></section>
<section class="section"><h2>&#x8FDE;&#x4E0D;&#x4E0A;&#x65F6;&#xFF0C;&#x4F18;&#x5148;&#x68C0;&#x67E5;</h2>
<ul><li>&#x4E0D;&#x8981;&#x9009;&#x5230; VPN / &#x865A;&#x62DF;&#x7F51;&#x5361;&#xFF1B;&#x9009;&#x624B;&#x673A;&#x53EF;&#x8FBE;&#x7684;&#x7535;&#x8111; IPv4&#x3002;</li><li>&#x8BBF;&#x5BA2; Wi-Fi&#x3001;AP &#x9694;&#x79BB;&#x6216;&#x7535;&#x8111;&#x9632;&#x706B;&#x5899;&#x53EF;&#x80FD;&#x62D2;&#x7EDD;&#x5C40;&#x57DF;&#x7F51;&#x8FDE;&#x63A5;&#xFF1B;&#x4EC5;&#x6309;&#x9700;&#x6388;&#x6743;&#xFF0C;&#x4E0D;&#x5EFA;&#x8BAE;&#x5173;&#x95ED;&#x5168;&#x90E8;&#x9632;&#x62A4;&#x3002;</li><li>&#x4E8C;&#x7EF4;&#x7801; 5 &#x5206;&#x949F;&#x6709;&#x6548;&#xFF1B;&#x66F4;&#x65B0;&#x4EE3;&#x7801;&#x9700;&#x8981;&#x91CD;&#x65B0;&#x7F16;&#x8BD1;&#x548C;&#x626B;&#x7801;&#xFF0C;&#x4E0D;&#x662F;&#x771F;&#x673A;&#x70ED;&#x66F4;&#x65B0;&#x3002;</li></ul>
<p class="notice">HTTP &#x672A;&#x52A0;&#x5BC6;&#xFF0C;&#x6301;&#x6709;&#x4E8C;&#x7EF4;&#x7801;&#x8005;&#x53EF;&#x4E0B;&#x8F7D;&#x6D4B;&#x8BD5;&#x5305;&#x3002;&#x4E8C;&#x7EF4;&#x7801;&#x6709;&#x6548;&#x4E0D;&#x7B49;&#x4E8E;&#x8BBE;&#x5907;&#x5DF2;&#x8FDE;&#x63A5;&#x6216;&#x4E1A;&#x52A1;&#x9996;&#x5C4F;&#x5DF2;&#x6253;&#x5F00;&#x3002;</p></section>
</main><script nonce="${nonce}">const editor=acquireVsCodeApi();for(const button of document.querySelectorAll('button[data-operation]')){button.addEventListener('click',()=>{if(!button.disabled)editor.postMessage({nonce:${JSON.stringify(nonce)},operation:button.dataset.operation});});}</script></body></html>`;
}
