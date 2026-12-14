const simulatorPartId = "workbench.parts.diminaSimulator";
const simulatorViewId = "dimina.previewSimulator";
const simulatorWidthKey = "dimina.simulatorDock.width.v1";
const toolbarPartId = "workbench.parts.diminaToolbar";
const toolbarHeight = 40;
const middleRowIndex = 3;
const toolbarContextKeys = new Set([
  "dimina.projectName", "dimina.buildState", "dimina.errorCount",
  "dimina.hasSuccessfulBuild", "dimina.devicePreviewState", "isWorkspaceTrusted",
]);
const buildStates = new Set(["idle", "building", "succeeded", "failed", "cancelled"]);
const devicePreviewStates = new Set(["idle", "preparing", "available", "expired", "stopping", "error"]);
const defaultSimulatorWidth = 360;
const workspaceScope = 1;
const machineTarget = 1;

// The packaging adapter supplies the locked workbench's native services. No
// service, DOM handle or privileged API is passed into the application webview.
export function installSimulatorDock(workbench, native) {
  const grid = workbench.workbenchGrid;
  const storage = native.storage;
  const storedWidth = storage.getNumber(simulatorWidthKey, workspaceScope, defaultSimulatorWidth);
  const initialWidth = Number.isFinite(storedWidth) ? Math.min(800, Math.max(220, storedWidth)) : defaultSimulatorWidth;
  let registeredInGrid = false;
  let repositioning = false;

  class SimulatorPart extends native.Part {
    minimumWidth = 220;
    maximumWidth = 800;
    minimumHeight = 0;
    maximumHeight = Number.POSITIVE_INFINITY;
    visible = false;
    disposed = false;
    rememberedWidth = initialWidth;
    webview = undefined;
    webviewLifetime = undefined;
    webviewDisposal = undefined;
    visibility = this._register(new native.Emitter());

    constructor() {
      super(simulatorPartId, { hasTitle: true }, native.theme, storage, workbench);
      this._register(native.webviewViews.onNewResolverRegistered(({ viewType }) => {
        if (viewType === simulatorViewId && this.visible) this.ensureWebview();
      }));
      this._register(storage.onWillSaveState(() => {
        storage.store(simulatorWidthKey, this.rememberedWidth, workspaceScope, machineTarget);
      }));
    }

    createTitleArea(parent) {
      const title = parent.ownerDocument.createElement("div");
      title.className = "title";
      const label = parent.ownerDocument.createElement("span");
      label.textContent = "\u6a21\u62df\u5668";
      title.appendChild(label);
      const close = parent.ownerDocument.createElement("button");
      close.className = "codicon codicon-close";
      close.type = "button";
      close.title = "\u5173\u95ed\u6a21\u62df\u5668";
      close.setAttribute("aria-label", close.title);
      close.addEventListener("click", () => this.hide());
      title.appendChild(close);
      parent.appendChild(title);
      return title;
    }

    createContentArea(parent) {
      const content = parent.ownerDocument.createElement("div");
      content.className = "content";
      parent.appendChild(content);
      return content;
    }

    layout(width, height, top, left) {
      super.layout(width, height, top, left);
      this.layoutContents(width, height);
      if (this.visible && width >= this.minimumWidth) this.rememberedWidth = width;
      this.layoutWebview();
    }

    layoutWebview() {
      if (this.visible && this.webview && this.contentArea) {
        this.webview.layoutWebviewOverElement(this.contentArea);
      }
    }

    setVisible(visible) {
      if (this.visible === visible || this.disposed) return;
      this.visible = visible;
      if (visible) {
        this.ensureWebview();
        this.webview?.claim(this, native.mainWindow, undefined);
        this.layoutWebview();
      }
      // Visibility is about this dock only. Chat open/close never releases it.
      this.visibility.fire(visible);
      if (!visible) this.webview?.release(this);
      super.setVisible(visible);
    }

    show(preserveFocus = true) {
      if (this.disposed || !registeredInGrid) return;
      grid.setViewVisible(this, true);
      this.ensureWebview();
      this.layoutWebview();
      if (!preserveFocus) this.webview?.focus();
    }

    hide() {
      if (!this.disposed && registeredInGrid) grid.setViewVisible(this, false);
    }

    ensureWebview() {
      if (this.webview || this.disposed || !this.contentArea) return;
      const lifetime = new native.CancellationTokenSource();
      const disposal = new native.Emitter();
      const webview = native.webviews.createWebviewOverlay({
        origin: native.origins.getOrigin(simulatorViewId, new native.ExtensionIdentifier("dimina-local.dimina-tools")),
        providedViewType: simulatorViewId,
        title: "\u6a21\u62df\u5668",
        options: { purpose: native.webviewViewPurpose, retainContextWhenHidden: true },
        contentOptions: {},
        extension: { id: new native.ExtensionIdentifier("dimina-local.dimina-tools") },
      });
      this.webview = webview;
      this.webviewLifetime = lifetime;
      this.webviewDisposal = disposal;
      const host = this;
      const view = {
        webview,
        title: "\u6a21\u62df\u5668",
        description: undefined,
        badge: undefined,
        onDidChangeVisibility: this.visibility.event,
        onDispose: disposal.event,
        show: (preserveFocus) => this.show(preserveFocus),
        dispose() { if (host.webview === webview) host.releaseWebview(); },
      };
      if (this.visible) webview.claim(this, native.mainWindow, undefined);
      this.layoutWebview();
      void native.webviewViews.resolve(simulatorViewId, view, lifetime.token).catch((error) => {
        if (!this.disposed && this.webview === webview) native.log.error("[Dimina simulator dock]", error);
      });
    }

    releaseWebview() {
      const webview = this.webview;
      const lifetime = this.webviewLifetime;
      const disposal = this.webviewDisposal;
      this.webview = undefined;
      this.webviewLifetime = undefined;
      this.webviewDisposal = undefined;
      lifetime?.cancel();
      disposal?.fire();
      disposal?.dispose();
      webview?.release(this);
      webview?.dispose();
      lifetime?.dispose();
    }

    restorePosition() {
      if (!registeredInGrid || repositioning || this.disposed) return;
      repositioning = true;
      try {
        const simulatorVisible = grid.isViewVisible(this);
        const chat = workbench.auxiliaryBarPartView;
        const chatVisible = grid.isViewVisible(chat);
        const chatWidth = chatVisible ? grid.getViewSize(chat).width : grid.getViewCachedVisibleSize(chat);
        // The locked vertical root is title/banner, middle, status. Inserting
        // the toolbar below title shifts middle from 2 to 3, even if banner is
        // first or hidden. Native adjustPartPositions uses the same new row.
        grid.moveViewTo(this, [middleRowIndex, -1]);
        grid.moveViewTo(chat, [middleRowIndex, -1]);
        grid.resizeView(this, { width: this.rememberedWidth });
        if (!simulatorVisible) grid.setViewVisible(this, false);
        if (chatWidth) grid.resizeView(chat, { width: chatWidth });
        if (!chatVisible) grid.setViewVisible(chat, false);
        this.layoutWebview();
      } finally { repositioning = false; }
    }

    toJSON() { return { type: simulatorPartId }; }

    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      this.releaseWebview();
      super.dispose();
    }
  }

  class ToolbarPart extends native.Part {
    minimumWidth = 0;
    maximumWidth = Number.POSITIVE_INFINITY;
    minimumHeight = toolbarHeight;
    maximumHeight = toolbarHeight;
    buttons = new Map();
    pendingCommands = new Set();
    disposed = false;
    commandFailed = false;

    constructor() {
      super(toolbarPartId, { hasTitle: false }, native.theme, storage, workbench);
      this._register(native.contextKeys.onDidChangeContext((event) => {
        if (event.affectsSome(toolbarContextKeys)) this.refreshState();
      }));
      this._register(native.workspace.onDidChangeWorkbenchState(() => this.refreshState()));
      this._register(workbench.onDidChangePartVisibility(() => this.refreshState()));
      this._register(part.onDidVisibilityChange(() => this.refreshState()));
    }

    createContentArea(parent) {
      const document = parent.ownerDocument;
      const content = document.createElement("div");
      content.className = "content";
      this.projectLabel = document.createElement("span");
      this.projectLabel.className = "dimina-project-name";
      content.appendChild(this.projectLabel);
      this.welcomeActions = document.createElement("div");
      this.welcomeActions.className = "dimina-toolbar-group";
      content.appendChild(this.welcomeActions);
      this.addButton(this.welcomeActions, "create", "\u65b0\u5efa\u9879\u76ee", "dimina.createProject");
      this.addButton(this.welcomeActions, "open", "\u5bfc\u5165\u9879\u76ee", "dimina.openProject");
      this.buildActions = document.createElement("div");
      this.buildActions.className = "dimina-toolbar-group";
      content.appendChild(this.buildActions);
      this.addButton(this.buildActions, "build", "\u7f16\u8bd1", "dimina.build", "primary");
      this.addButton(this.buildActions, "buildAndPreview", "\u7f16\u8bd1\u5e76\u771f\u673a\u9884\u89c8", "dimina.buildAndDevicePreview");
      this.addButton(this.buildActions, "preview", "\u9884\u89c8\u6210\u529f\u6784\u5efa", "dimina.devicePreview", "secondary");
      this.addButton(this.buildActions, "cancel", "\u53d6\u6d88\u7f16\u8bd1", "dimina.cancelBuild");
      this.addButton(this.buildActions, "stop", "\u505c\u6b62\u771f\u673a\u9884\u89c8", "dimina.stopDevicePreview");
      this.addButton(content, "status", "\u67e5\u770b\u65e5\u5fd7", "dimina.showOutput", "dimina-toolbar-status");
      this.statusLabel = this.buttons.get("status").button;
      this.statusLabel.setAttribute("aria-live", "polite");
      this.statusLabel.setAttribute("aria-atomic", "true");
      const regions = document.createElement("div");
      regions.className = "dimina-toolbar-group dimina-toolbar-regions";
      content.appendChild(regions);
      this.addButton(regions, "simulator", "\u6a21\u62df\u5668", "dimina.showSimulator");
      this.addButton(regions, "debugger", "\u8c03\u8bd5\u5668", "dimina.showDebugger");
      this.addButton(regions, "chat", "Chat", "workbench.action.toggleAuxiliaryBar");
      this.addButton(content, "details", "\u9879\u76ee\u4e0e\u6307\u5357", "dimina.projectDetails");
      const handleKeydown = (event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        const buttons = [...this.buttons.values()].map((action) => action.button)
          .filter((button) => !button.disabled && !button.parentElement.hidden);
        const currentIndex = buttons.indexOf(document.activeElement);
        if (currentIndex < 0) return;
        event.preventDefault();
        const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
          : (currentIndex + (event.key === "ArrowLeft" ? -1 : 1) + buttons.length) % buttons.length;
        buttons[nextIndex].focus();
      };
      content.addEventListener("keydown", handleKeydown);
      this._register({ dispose: () => content.removeEventListener("keydown", handleKeydown) });
      parent.appendChild(content);
      return content;
    }

    addButton(parent, actionId, label, command, className = "") {
      const button = parent.ownerDocument.createElement("button");
      button.type = "button";
      button.className = className;
      button.textContent = label;
      button.setAttribute("data-action", actionId);
      const handleClick = () => { void this.runAction(actionId); };
      button.addEventListener("click", handleClick);
      this._register({ dispose: () => button.removeEventListener("click", handleClick) });
      this.buttons.set(actionId, { button, command, label });
      parent.appendChild(button);
    }

    getCommand(actionId) {
      if (actionId === "simulator" && grid.isViewVisible(part)) return "dimina.simulatorDock.hide";
      if (actionId === "debugger" && grid.isViewVisible(workbench.panelPartView)) return "workbench.action.togglePanel";
      if (actionId === "status") {
        // This closed command list never accepts a command ID from context or a webview.
        if (native.contextKeys.getContextKeyValue("isWorkspaceTrusted") !== true) return "workbench.trust.manage";
        if (!this.commandFailed && (native.contextKeys.getContextKeyValue("dimina.buildState") === "failed"
          || native.contextKeys.getContextKeyValue("dimina.errorCount") > 0)) return "workbench.actions.view.problems";
        return "dimina.showOutput";
      }
      return this.buttons.get(actionId).command;
    }

    setActionState(actionId, enabled, reason = "", pressed) {
      const { button, label } = this.buttons.get(actionId);
      const pending = this.pendingCommands.has(this.getCommand(actionId));
      button.disabled = !enabled || pending;
      button.setAttribute("aria-disabled", String(button.disabled));
      const description = pressed === undefined ? label : `${pressed ? "\u9690\u85cf" : "\u663e\u793a"}${label}`;
      button.title = button.disabled ? `${description}\uff1a${reason || "\u64cd\u4f5c\u6b63\u5728\u6267\u884c"}` : description;
      button.setAttribute("aria-label", button.title);
      if (pressed !== undefined) button.setAttribute("aria-pressed", String(pressed));
    }

    refreshState() {
      if (this.disposed || !registeredInGrid || !this.contentArea) return;
      const projectName = native.contextKeys.getContextKeyValue("dimina.projectName");
      const buildState = native.contextKeys.getContextKeyValue("dimina.buildState");
      const errorCount = native.contextKeys.getContextKeyValue("dimina.errorCount");
      const hasSuccessfulBuild = native.contextKeys.getContextKeyValue("dimina.hasSuccessfulBuild");
      const devicePreviewState = native.contextKeys.getContextKeyValue("dimina.devicePreviewState");
      const trusted = native.contextKeys.getContextKeyValue("isWorkspaceTrusted") === true;
      const hasWorkspace = native.workspace.getWorkbenchState() !== 1;
      const ready = typeof projectName === "string" && buildStates.has(buildState)
        && Number.isSafeInteger(errorCount) && errorCount >= 0 && typeof hasSuccessfulBuild === "boolean"
        && devicePreviewStates.has(devicePreviewState);
      const hasProject = hasWorkspace && typeof projectName === "string" && projectName.trim().length > 0;
      const buildBusy = buildState === "building" || this.pendingCommands.has("dimina.build")
        || this.pendingCommands.has("dimina.buildAndDevicePreview");
      const previewBusy = devicePreviewState === "preparing" || devicePreviewState === "stopping"
        || this.pendingCommands.has("dimina.devicePreview");
      const blockedReason = !hasWorkspace ? "\u8bf7\u5148\u65b0\u5efa\u6216\u5bfc\u5165\u9879\u76ee"
        : !trusted ? "\u8bf7\u5148\u4fe1\u4efb\u5de5\u4f5c\u533a"
        : !ready ? "\u6269\u5c55\u6b63\u5728\u542f\u52a8\uff0c\u8bf7\u7a0d\u5019"
        : !hasProject ? "\u8bf7\u5148\u9009\u62e9\u9879\u76ee"
        : buildBusy ? "\u6b63\u5728\u7f16\u8bd1"
        : previewBusy ? "\u771f\u673a\u9884\u89c8\u64cd\u4f5c\u8fdb\u884c\u4e2d" : "";
      this.welcomeActions.hidden = hasWorkspace;
      this.buildActions.hidden = !hasWorkspace;
      const projectText = !hasWorkspace ? "\u5c1a\u672a\u6253\u5f00\u9879\u76ee"
        : hasProject ? projectName : ready ? "\u672a\u9009\u62e9\u9879\u76ee" : "\u9879\u76ee\u52a0\u8f7d\u4e2d";
      if (this.projectLabel.textContent !== projectText) this.projectLabel.textContent = projectText;
      this.projectLabel.title = projectText;
      this.setActionState("create", trusted, "\u8bf7\u70b9\u51fb\u72b6\u6001\u6309\u94ae\u7ba1\u7406\u5de5\u4f5c\u533a\u4fe1\u4efb");
      this.setActionState("open", trusted, "\u8bf7\u70b9\u51fb\u72b6\u6001\u6309\u94ae\u7ba1\u7406\u5de5\u4f5c\u533a\u4fe1\u4efb");
      this.setActionState("build", !blockedReason, blockedReason);
      this.setActionState("buildAndPreview", !blockedReason, blockedReason);
      this.setActionState("preview", !blockedReason && hasSuccessfulBuild, blockedReason || "\u8bf7\u5148\u6210\u529f\u7f16\u8bd1\u4e00\u6b21");
      this.setActionState("cancel", buildState === "building", "\u5f53\u524d\u6ca1\u6709\u8fdb\u884c\u4e2d\u7684\u7f16\u8bd1");
      this.setActionState("stop", ready && ["preparing", "available", "expired", "error"].includes(devicePreviewState),
        devicePreviewState === "stopping" ? "\u6b63\u5728\u505c\u6b62\u771f\u673a\u9884\u89c8" : "\u5f53\u524d\u6ca1\u6709\u771f\u673a\u9884\u89c8");
      this.setActionState("simulator", true, "", grid.isViewVisible(part));
      this.setActionState("debugger", true, "", grid.isViewVisible(workbench.panelPartView));
      this.setActionState("chat", true, "", grid.isViewVisible(workbench.auxiliaryBarPartView));
      this.setActionState("details", ready, "\u8bf7\u7b49\u5f85\u6269\u5c55\u542f\u52a8");
      let status = !trusted ? "\u5de5\u4f5c\u533a\u672a\u53d7\u4fe1\u4efb\uff0c\u70b9\u51fb\u7ba1\u7406\u4fe1\u4efb"
        : !hasWorkspace ? "\u65b0\u5efa\u6216\u5bfc\u5165\u9879\u76ee\uff0c\u5f00\u59cb\u5f00\u53d1"
        : !ready ? "\u6269\u5c55\u6b63\u5728\u542f\u52a8\u2026"
        : !hasProject ? "\u8bf7\u9009\u62e9\u9879\u76ee" : "\u5c31\u7eea";
      if (ready && hasWorkspace && trusted && hasProject) {
        if (buildState === "building") status = "\u6b63\u5728\u7f16\u8bd1";
        else if (devicePreviewState === "preparing") status = "\u6b63\u5728\u51c6\u5907\u771f\u673a\u9884\u89c8";
        else if (devicePreviewState === "stopping") status = "\u6b63\u5728\u505c\u6b62\u771f\u673a\u9884\u89c8";
        else if (buildState === "failed") status = "\u7f16\u8bd1\u5931\u8d25";
        else if (buildState === "cancelled") status = "\u7f16\u8bd1\u5df2\u53d6\u6d88";
        else if (devicePreviewState === "available") status = "\u4e8c\u7ef4\u7801\u53ef\u4e0b\u8f7d";
        else if (devicePreviewState === "expired") status = "\u771f\u673a\u9884\u89c8\u5df2\u8fc7\u671f";
        else if (devicePreviewState === "error") status = "\u771f\u673a\u9884\u89c8\u5931\u8d25";
        else if (buildState === "succeeded") status = "\u7f16\u8bd1\u6210\u529f";
        if (errorCount > 0) status += ` \u00b7 ${errorCount} \u4e2a\u9519\u8bef`;
      }
      if (trusted && this.commandFailed) status = "\u64cd\u4f5c\u672a\u5b8c\u6210\uff0c\u8bf7\u67e5\u770b\u65e5\u5fd7";
      if (this.statusLabel.textContent !== status) this.statusLabel.textContent = status;
      const statusCommand = this.getCommand("status");
      const statusActionLabel = statusCommand === "workbench.trust.manage" ? "\u7ba1\u7406\u5de5\u4f5c\u533a\u4fe1\u4efb"
        : statusCommand === "workbench.actions.view.problems" ? "\u67e5\u770b\u95ee\u9898" : "\u67e5\u770b\u65e5\u5fd7";
      this.buttons.get("status").label = `${status}\u3002${statusActionLabel}`;
      this.setActionState("status", !trusted || ready, "\u8bf7\u7b49\u5f85\u6269\u5c55\u542f\u52a8");
    }

    async runAction(actionId) {
      if (this.disposed) return;
      // Re-read trust/state at dispatch time, not just at the previous paint.
      this.refreshState();
      const { button } = this.buttons.get(actionId);
      if (button.disabled || button.parentElement.hidden) return;
      const command = this.getCommand(actionId);
      this.pendingCommands.add(command);
      this.commandFailed = false;
      this.refreshState();
      try {
        await native.commandService.executeCommand(command);
      } catch (error) {
        native.log.error("[Dimina toolbar]", error);
        this.commandFailed = true;
      } finally {
        this.pendingCommands.delete(command);
        this.refreshState();
      }
    }

    layout(width, height, top, left) {
      super.layout(width, height, top, left);
      this.layoutContents(width, height);
    }

    toJSON() { return { type: toolbarPartId }; }

    dispose() {
      if (this.disposed) return;
      this.disposed = true;
      super.dispose();
    }
  }

  const part = workbench._register(new SimulatorPart());
  const container = workbench.createPart(simulatorPartId, "region", ["dimina-simulator"]);
  part.element = container;
  container.setAttribute("aria-label", "\u6a21\u62df\u5668");
  part.create(container);
  const style = container.ownerDocument.createElement("style");
  style.textContent = `
.monaco-workbench .part.dimina-simulator{background:var(--vscode-sideBar-background);color:var(--vscode-sideBar-foreground);border-left:1px solid var(--vscode-sideBar-border,var(--vscode-widget-border));box-sizing:border-box}
.monaco-workbench .part.dimina-simulator>.title{height:35px;display:flex;align-items:center;justify-content:space-between;padding:0 10px;box-sizing:border-box;font-size:11px;border-bottom:1px solid var(--vscode-sideBarSectionHeader-border,transparent)}
.monaco-workbench .part.dimina-simulator>.title>button{border:0;background:transparent;color:inherit;width:24px;height:24px;border-radius:3px;cursor:pointer}
.monaco-workbench .part.dimina-simulator>.title>button:hover{background:var(--vscode-toolbar-hoverBackground)}
.monaco-workbench .part.dimina-simulator>.title>button:focus-visible{outline:1px solid var(--vscode-focusBorder)}
.monaco-workbench .part.dimina-simulator>.content{position:relative;overflow:hidden}
.monaco-workbench .part.dimina-toolbar {
  background:var(--vscode-sideBar-background);color:var(--vscode-foreground);
  box-sizing:border-box;
}
.monaco-workbench .part.dimina-toolbar>.content {
  display:flex;align-items:center;gap:8px;padding:0 10px;box-sizing:border-box;
  border-bottom:1px solid var(--vscode-sideBar-border,var(--vscode-widget-border,transparent));
  overflow-x:auto;overflow-y:hidden;white-space:nowrap;scrollbar-width:thin;font-size:12px;
}
.monaco-workbench .dimina-toolbar-group {display:flex;align-items:center;gap:4px;flex:none}
.monaco-workbench .dimina-toolbar-group[hidden] {display:none}
.monaco-workbench .dimina-toolbar-regions {margin-left:auto}
.monaco-workbench .dimina-project-name {max-width:180px;overflow:hidden;text-overflow:ellipsis;flex:none;font-weight:600}
.monaco-workbench .part.dimina-toolbar button.dimina-toolbar-status {max-width:260px;overflow:hidden;text-overflow:ellipsis;flex:none;color:var(--vscode-descriptionForeground)}
.monaco-workbench .part.dimina-toolbar button {
  height:26px;padding:0 8px;flex:none;border:1px solid var(--vscode-contrastBorder,transparent);
  border-radius:4px;background:transparent;color:inherit;font:inherit;cursor:pointer;white-space:nowrap;
}
.monaco-workbench .part.dimina-toolbar button:hover:not(:disabled) {background:var(--vscode-toolbar-hoverBackground)}
.monaco-workbench .part.dimina-toolbar button:focus-visible {outline:2px solid var(--vscode-focusBorder);outline-offset:1px}
.monaco-workbench .part.dimina-toolbar button[aria-pressed="true"] {
  background:var(--vscode-toolbar-activeBackground,var(--vscode-toolbar-hoverBackground));border-color:var(--vscode-focusBorder);
}
.monaco-workbench .part.dimina-toolbar button.secondary {
  background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);
}
.monaco-workbench .part.dimina-toolbar button.secondary:hover:not(:disabled) {background:var(--vscode-button-secondaryHoverBackground)}
.monaco-workbench .part.dimina-toolbar button.primary {background:#07a85a;color:#002812;font-weight:600}
.monaco-workbench .part.dimina-toolbar button.primary:hover:not(:disabled) {background:#21bd72}
.monaco-workbench .part.dimina-toolbar button:disabled {
  color:var(--vscode-disabledForeground);background:transparent;cursor:default;
}
.monaco-workbench.hc-black .part.dimina-toolbar button.primary:not(:disabled),
.monaco-workbench.hc-light .part.dimina-toolbar button.primary:not(:disabled) {
  background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:var(--vscode-contrastBorder);
}
@media (max-width:1000px) {
  .monaco-workbench .dimina-project-name {max-width:96px}
  .monaco-workbench .part.dimina-toolbar button.dimina-toolbar-status {max-width:150px}
}
@media (forced-colors:active) {
  .monaco-workbench .part.dimina-toolbar button.primary:not(:disabled) {background:ButtonFace;color:ButtonText;border-color:ButtonText}
}
`;
  container.appendChild(style);
  const toolbar = workbench._register(new ToolbarPart());
  const toolbarContainer = workbench.createPart(toolbarPartId, "toolbar", ["dimina-toolbar"]);
  toolbar.element = toolbarContainer;
  toolbarContainer.setAttribute("aria-label", "\u9879\u76ee\u64cd\u4f5c");
  toolbar.create(toolbarContainer);
  grid.addView(toolbar, toolbarHeight, workbench.titleBarPartView, native.downDirection);
  grid.addView(part, native.invisibleSize(part.rememberedWidth), workbench.auxiliaryBarPartView, native.leftDirection);
  registeredInGrid = true;
  part.restorePosition();
  toolbar.refreshState();
  workbench._register(native.commands.registerCommand(`${simulatorViewId}.focus`, (_accessor, options) => {
    part.show(options?.preserveFocus !== false);
  }));
  workbench._register(native.commands.registerCommand("dimina.simulatorDock.hide", () => part.hide()));
  return part;
}
