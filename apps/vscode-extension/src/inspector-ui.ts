import type { InspectorCommand, InspectorNode, InspectorProperty, InspectorSnapshot } from "../../../packages/contracts/src/preview-inspector.js";

export const inspectorStyles = `
.inspector-toolbar { height: 28px; min-height: 28px; flex-wrap: nowrap; padding: 2px 7px; gap: 5px; overflow-x: auto; }
.inspect-button { flex: 0 0 23px; display: inline-flex; justify-content: center; align-items: center; height: 23px; padding: 3px; border: 1px solid transparent; border-radius: 2px; background: transparent; color: var(--vscode-foreground); }
.inspect-button svg { width: 15px; height: 15px; }
.inspect-button:hover { background: var(--vscode-toolbar-hoverBackground); }
.inspect-button[aria-pressed="true"] { color: var(--vscode-focusBorder); background: var(--vscode-toolbar-activeBackground, var(--vscode-list-inactiveSelectionBackground)); border-color: var(--vscode-focusBorder); }
.inspect-button:disabled { opacity: .45; cursor: default; }
.inspector-input { height: 22px; min-width: 95px; padding: 2px 6px; border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); }
.inspector-input::placeholder { color: var(--vscode-input-placeholderForeground); }
#inspector-filter { flex: 1 0 120px; max-width: 340px; }
.inspector-kind { margin-left: auto; padding: 0 3px; color: var(--vscode-descriptionForeground); white-space: nowrap; font-size: 11px; }
.inspector-help { flex-shrink: 0; padding: 0 3px; color: var(--vscode-descriptionForeground); cursor: help; }
.inspector-panel { height: 100%; overflow-x: auto; overflow-y: hidden; }
.inspector-split { display: grid; grid-template-columns: minmax(0, 63fr) minmax(220px, 37fr); min-width: 600px; height: 100%; }
#inspector-tree { min-width: 0; min-height: 0; overflow: auto; padding: 3px 0; font: 12px/20px var(--vscode-editor-font-family, monospace); }
.inspector-node { display: block; width: max-content; min-width: 100%; min-height: 20px; padding: 0 7px; border: 0; text-align: left; white-space: pre; font: inherit; color: var(--vscode-foreground); background: transparent; }
.inspector-node:hover { background: var(--vscode-list-hoverBackground); }
.inspector-node[aria-selected="true"] { background: var(--vscode-list-inactiveSelectionBackground, var(--vscode-editor-selectionBackground)); color: var(--vscode-list-inactiveSelectionForeground, var(--vscode-foreground)); }
.inspector-node:focus-visible { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
.tree-disclosure { display: inline-block; position: relative; width: 14px; height: 14px; vertical-align: middle; color: var(--vscode-descriptionForeground); }
.tree-disclosure::before { content: ""; position: absolute; left: 3px; top: 3px; border-top: 4px solid transparent; border-bottom: 4px solid transparent; border-left: 4px solid currentColor; }
.tree-disclosure.expanded::before { transform: rotate(90deg); }
.tree-disclosure.leaf::before { display: none; }
.inspector-node-close { width: max-content; min-width: 100%; white-space: pre; color: var(--vscode-descriptionForeground); }
.syntax-punctuation { color: var(--vscode-descriptionForeground); }
.syntax-tag { color: var(--vscode-debugTokenExpression-name, var(--vscode-symbolIcon-classForeground, var(--vscode-foreground))); }
.syntax-attribute, .syntax-property { color: var(--vscode-debugTokenExpression-string, var(--vscode-symbolIcon-propertyForeground, var(--vscode-foreground))); }
.syntax-value { color: var(--vscode-debugTokenExpression-value, var(--vscode-symbolIcon-stringForeground, var(--vscode-foreground))); }
.syntax-text { color: var(--vscode-foreground); }
.inspector-details { display: flex; flex-direction: column; min-width: 220px; min-height: 0; border-left: 1px solid var(--vscode-panel-border, var(--vscode-widget-border)); }
#inspector-selection { flex-shrink: 0; min-height: 28px; max-height: 76px; padding: 5px 8px; overflow: auto; border-bottom: 1px solid var(--vscode-panel-border); font: 12px/18px var(--vscode-editor-font-family, monospace); white-space: pre-wrap; overflow-wrap: anywhere; }
.inspector-detail-tabs { display: flex; flex-shrink: 0; height: 28px; gap: 12px; padding: 0 8px; border-bottom: 1px solid var(--vscode-panel-border); }
.inspector-property-toolbar { flex-shrink: 0; padding: 3px 7px; border-bottom: 1px solid var(--vscode-panel-border); }
#inspector-property-filter { width: 100%; }
#inspector-properties { flex: 1; min-height: 0; overflow: auto; padding: 5px 8px; font: 12px/18px var(--vscode-editor-font-family, monospace); }
.inspector-rule { padding-bottom: 7px; }
.inspector-rule-selector { white-space: pre-wrap; overflow-wrap: anywhere; }
.inspector-property { padding-left: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.inspector-inline { margin: 0; padding-left: 12px; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.inspector-empty { padding: 18px 12px; color: var(--vscode-descriptionForeground); font: 12px/20px var(--vscode-font-family, sans-serif); white-space: normal; }
#inspector-properties .inspector-empty { padding: 10px 1px; }
.status-group { display: flex; align-items: center; gap: 12px; min-width: 0; }
#inspector-status { overflow-x: auto; white-space: nowrap; }
#inspector-truncated { color: var(--vscode-editorWarning-foreground); }
`;

export const inspectorToolbarHtml = `<div id="inspector-toolbar" class="toolbar inspector-toolbar" role="toolbar" aria-label="Wxml \u5de5\u5177\u680f">
<button id="inspect-pick" class="inspect-button" type="button" title="\u5728\u9884\u89c8\u4e2d\u62fe\u53d6\u8282\u70b9" aria-label="\u62fe\u53d6\u8282\u70b9" aria-pressed="false"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M6 2H2v4m8-4h4v4M2 10v4h4m5-7 3 7-3-1-2 2-2-2 2-2-1-3Z"/></svg></button>
<button id="inspect-refresh" class="inspect-button" type="button" title="\u5237\u65b0 Web \u6e32\u67d3\u6811" aria-label="\u5237\u65b0\u6e32\u67d3\u6811"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M13 6a5 5 0 1 0 0 4M13 2v4H9"/></svg></button>
<input id="inspector-filter" class="inspector-input" type="search" maxlength="200" placeholder="\u7b5b\u9009\u8282\u70b9" aria-label="\u7b5b\u9009\u6807\u7b7e\u3001\u5c5e\u6027\u6216\u6587\u672c" spellcheck="false">
<span class="inspector-kind">Web \u6e32\u67d3\u6811</span></div>`;

export const inspectorPanelHtml = `<section id="wxml-panel" class="inspector-panel" role="tabpanel" aria-labelledby="wxml-tab" tabindex="0"><div class="inspector-split">
<div id="inspector-tree" role="tree" aria-label="Web \u6e32\u67d3\u6811"></div>
<aside class="inspector-details" aria-label="\u9009\u4e2d\u8282\u70b9\u8be6\u60c5"><div id="inspector-selection"></div>
<div class="inspector-detail-tabs" role="tablist" aria-label="\u8282\u70b9\u5c5e\u6027">
<button id="styles-tab" class="tab" type="button" role="tab" aria-selected="true" aria-controls="inspector-properties">Styles</button>
<button id="computed-tab" class="tab" type="button" role="tab" aria-selected="false" aria-controls="inspector-properties" tabindex="-1">Computed</button>
<button id="dataset-tab" class="tab" type="button" role="tab" aria-selected="false" aria-controls="inspector-properties" tabindex="-1">Dataset</button></div>
<div class="inspector-property-toolbar"><input id="inspector-property-filter" class="inspector-input" type="search" maxlength="200" placeholder="\u7b5b\u9009\u5c5e\u6027" aria-label="\u7b5b\u9009\u5c5e\u6027\u540d\u6216\u503c" spellcheck="false"></div>
<div id="inspector-properties" role="tabpanel" aria-labelledby="styles-tab" tabindex="0"></div></aside></div></section>`;

export const inspectorStatusHtml = `<span id="inspector-status" class="status-group"><span id="inspector-node-count">0 \u4e2a\u8282\u70b9</span><span id="inspector-truncated" hidden>\u6e32\u67d3\u6811\u5df2\u622a\u65ad\uff08\u6709\u754c\u5feb\u7167\uff09</span><span id="inspector-message"></span></span>`;

// This function is serialized into the nonce-protected webview; keep it self-contained.
export function runInspectorWebview(nonce: string, sendCommand: (command: InspectorCommand) => void): { refresh(): void; stop(): void } {
  type PropertyPanel = "styles" | "computed" | "dataset";
  const element = <ElementType extends HTMLElement>(identifier: string) => document.getElementById(identifier) as ElementType;
  const tree = element("inspector-tree");
  const selection = element("inspector-selection");
  const properties = element("inspector-properties");
  const treeFilter = element<HTMLInputElement>("inspector-filter");
  const propertyFilter = element<HTMLInputElement>("inspector-property-filter");
  const picker = element<HTMLButtonElement>("inspect-pick");
  const propertyPanels: PropertyPanel[] = ["styles", "computed", "dataset"];
  const propertyTabs: Record<PropertyPanel, HTMLButtonElement> = {
    styles: element("styles-tab"), computed: element("computed-tab"), dataset: element("dataset-tab"),
  };
  const collapsedNodes = new Set<number>();
  let snapshot: InspectorSnapshot | null = null;
  let activePropertyPanel: PropertyPanel = "styles";
  let requestedPicking: boolean | undefined;
  let matchingNodeCount = 0;
  let nodesByIdentifier = new Map<number, InspectorNode>();

  function appendToken(container: Node, className: string, text: string): void {
    const token = document.createElement("span");
    token.className = className;
    token.textContent = text;
    container.appendChild(token);
  }

  function appendNodeLabel(container: HTMLElement, node: InspectorNode, collapsed = false): void {
    if (node.name === "#text") {
      appendToken(container, "syntax-punctuation", "#text ");
      appendToken(container, "syntax-text", node.text);
      return;
    }
    appendToken(container, "syntax-punctuation", "<");
    appendToken(container, "syntax-tag", node.name);
    for (const attribute of node.attributes) {
      appendToken(container, "syntax-attribute", ` ${attribute.name}`);
      appendToken(container, "syntax-punctuation", '="');
      appendToken(container, "syntax-value", attribute.value);
      appendToken(container, "syntax-punctuation", '"');
    }
    appendToken(container, "syntax-punctuation", ">");
    if (node.text) appendToken(container, "syntax-text", node.text);
    if (collapsed) appendToken(container, "syntax-punctuation", "...");
  }

  function appendEmpty(container: HTMLElement, text: string): void {
    const empty = document.createElement("div");
    empty.className = "inspector-empty";
    empty.textContent = text;
    container.append(empty);
  }

  function renderPicking(): void {
    const picking = requestedPicking ?? snapshot?.picking ?? false;
    picker.setAttribute("aria-pressed", String(picking));
    picker.title = picking ? "\u53d6\u6d88\u62fe\u53d6\u8282\u70b9" : "\u5728\u9884\u89c8\u4e2d\u62fe\u53d6\u8282\u70b9";
    picker.disabled = !snapshot?.nodes.length;
  }

  function renderStatus(): void {
    const total = snapshot?.nodes.length ?? 0;
    element("inspector-node-count").textContent = treeFilter.value
      ? `${matchingNodeCount} / ${total} \u4e2a\u8282\u70b9` : `${total} \u4e2a\u8282\u70b9`;
    element("inspector-truncated").hidden = !snapshot?.truncated;
    element("inspector-message").textContent = snapshot?.message || "Web \u6e32\u67d3\u6811\uff08\u975e WXML \u6e90\u7801 AST\uff09";
  }

  function selectNode(node: InspectorNode): void {
    if (snapshot) sendCommand({ action: "select", revision: snapshot.revision, nodeId: node.nodeId });
  }

  function renderTree(): void {
    const scrollTop = tree.scrollTop;
    const focusedNode = tree.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.nodeId : undefined;
    const nodes = snapshot?.nodes ?? [];
    nodesByIdentifier = new Map(nodes.map((node) => [node.nodeId, node]));
    const childrenByParent = new Map<number | null, InspectorNode[]>();
    for (const node of nodes) {
      const siblings = childrenByParent.get(node.parentId) ?? [];
      siblings.push(node);
      childrenByParent.set(node.parentId, siblings);
    }
    const query = treeFilter.value.trim().toLocaleLowerCase();
    const matchingNodes = nodes.filter((node) => [node.name, node.text, ...node.attributes.map((attribute) => `${attribute.name}=${attribute.value}`)]
      .some((text) => text.toLocaleLowerCase().includes(query)));
    matchingNodeCount = matchingNodes.length;
    const visibleIdentifiers = new Set<number>();
    for (const node of matchingNodes) {
      let ancestor: InspectorNode | undefined = node;
      while (ancestor && !visibleIdentifiers.has(ancestor.nodeId)) {
        visibleIdentifiers.add(ancestor.nodeId);
        ancestor = ancestor.parentId === null ? undefined : nodesByIdentifier.get(ancestor.parentId);
      }
    }
    const fragment = document.createDocumentFragment();

    function toggleNode(node: InspectorNode): void {
      if (collapsedNodes.has(node.nodeId)) collapsedNodes.delete(node.nodeId);
      else collapsedNodes.add(node.nodeId);
      renderTree();
    }

    function appendBranch(node: InspectorNode, depth: number): void {
      if (!visibleIdentifiers.has(node.nodeId)) return;
      const children = childrenByParent.get(node.nodeId) ?? [];
      const expanded = children.length !== 0 && (Boolean(query) || !collapsedNodes.has(node.nodeId));
      const button = document.createElement("button");
      button.type = "button";
      button.className = "inspector-node";
      button.dataset.nodeId = String(node.nodeId);
      button.style.paddingLeft = `${5 + depth * 12}px`;
      button.setAttribute("role", "treeitem");
      button.setAttribute("aria-level", String(depth + 1));
      button.setAttribute("aria-selected", String(snapshot?.selectedNodeId === node.nodeId));
      if (children.length) button.setAttribute("aria-expanded", String(expanded));
      button.title = children.length ? "\u9009\u62e9\u8282\u70b9\uff1b\u70b9\u51fb\u7bad\u5934\u6216\u53cc\u51fb\u53ef\u5c55\u5f00 / \u6298\u53e0" : "\u9009\u62e9\u8282\u70b9";
      const disclosure = document.createElement("span");
      disclosure.className = `tree-disclosure ${children.length ? expanded ? "expanded" : "" : "leaf"}`;
      disclosure.setAttribute("aria-hidden", "true");
      button.append(disclosure);
      appendNodeLabel(button, node, children.length !== 0 && !expanded);
      button.addEventListener("click", (event) => {
        if (children.length && (event.target as HTMLElement).closest(".tree-disclosure")) toggleNode(node);
        else selectNode(node);
      });
      button.addEventListener("dblclick", () => { if (children.length) toggleNode(node); });
      button.addEventListener("keydown", (event) => {
        if (event.key === "ArrowRight" && children.length && !expanded) {
          event.preventDefault();
          collapsedNodes.delete(node.nodeId);
          renderTree();
        } else if (event.key === "ArrowLeft") {
          event.preventDefault();
          if (children.length && expanded && !query) {
            collapsedNodes.add(node.nodeId);
            renderTree();
          } else if (node.parentId !== null) {
            tree.querySelector<HTMLButtonElement>(`button[data-node-id="${node.parentId}"]`)?.focus();
          }
        } else if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          const buttons = Array.from(tree.querySelectorAll<HTMLButtonElement>("button[data-node-id]"));
          const currentIndex = buttons.indexOf(button);
          const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
            : currentIndex + (event.key === "ArrowDown" ? 1 : -1);
          buttons[nextIndex]?.focus();
        } else if (event.key === "ArrowRight" && expanded) {
          event.preventDefault();
          tree.querySelector<HTMLButtonElement>(`button[data-node-id="${children[0]?.nodeId}"]`)?.focus();
        }
      });
      fragment.append(button);
      if (expanded) {
        for (const child of children) appendBranch(child, depth + 1);
        if (node.name !== "#text") {
          const closingTag = document.createElement("div");
          closingTag.className = "inspector-node-close";
          closingTag.style.paddingLeft = `${19 + depth * 12}px`;
          appendToken(closingTag, "syntax-punctuation", "</");
          appendToken(closingTag, "syntax-tag", node.name);
          appendToken(closingTag, "syntax-punctuation", ">");
          fragment.append(closingTag);
        }
      }
    }

    for (const root of childrenByParent.get(null) ?? []) appendBranch(root, 0);
    tree.replaceChildren(fragment);
    if (!nodes.length) appendEmpty(tree, "\u5148\u7f16\u8bd1\u5c0f\u7a0b\u5e8f\uff0c\u663e\u793aWeb\u6e32\u67d3\u6811\uff08\u975eWXML\u6e90\u7801AST\uff09");
    else if (!matchingNodeCount) appendEmpty(tree, "\u6ca1\u6709\u5339\u914d\u7684\u8282\u70b9\u3002");
    if (focusedNode !== undefined) tree.querySelector<HTMLButtonElement>(`button[data-node-id="${focusedNode}"]`)?.focus({ preventScroll: true });
    tree.scrollTop = scrollTop;
  }

  function renderProperties(): void {
    for (const panel of propertyPanels) {
      const active = panel === activePropertyPanel;
      propertyTabs[panel].setAttribute("aria-selected", String(active));
      propertyTabs[panel].tabIndex = active ? 0 : -1;
    }
    properties.setAttribute("aria-labelledby", `${activePropertyPanel}-tab`);
    properties.dataset.activeProperties = activePropertyPanel;
    selection.replaceChildren();
    properties.replaceChildren();
    const selectedNode = snapshot?.selectedNodeId === null || snapshot?.selectedNodeId === undefined
      ? undefined : nodesByIdentifier.get(snapshot.selectedNodeId);
    if (!selectedNode) {
      selection.textContent = "\u672a\u9009\u62e9\u8282\u70b9";
      appendEmpty(properties, "\u9009\u62e9\u5de6\u4fa7\u8282\u70b9\uff0c\u6216\u5728\u9884\u89c8\u4e2d\u62fe\u53d6\u8282\u70b9\u3002");
      return;
    }
    appendNodeLabel(selection, selectedNode);
    const details = snapshot?.details?.nodeId === selectedNode.nodeId ? snapshot.details : null;
    const query = propertyFilter.value.trim().toLocaleLowerCase();
    const matchesProperty = (property: InspectorProperty) => `${property.name}: ${property.value}`.toLocaleLowerCase().includes(query);

    function appendProperty(container: HTMLElement, property: InspectorProperty): void {
      const row = document.createElement("div");
      row.className = "inspector-property";
      appendToken(row, "syntax-property", property.name);
      appendToken(row, "syntax-punctuation", ": ");
      appendToken(row, "syntax-value", property.value);
      appendToken(row, "syntax-punctuation", ";");
      container.append(row);
    }

    if (activePropertyPanel === "styles") {
      for (const rule of details?.styles ?? []) {
        const selectorMatches = rule.selector.toLocaleLowerCase().includes(query);
        const visibleProperties = selectorMatches ? rule.properties : rule.properties.filter(matchesProperty);
        if (!selectorMatches && !visibleProperties.length) continue;
        const section = document.createElement("section");
        section.className = "inspector-rule";
        const selector = document.createElement("div");
        selector.className = "inspector-rule-selector";
        appendToken(selector, "syntax-tag", rule.selector);
        appendToken(selector, "syntax-punctuation", " {");
        section.append(selector);
        for (const property of visibleProperties) appendProperty(section, property);
        appendToken(section, "syntax-punctuation", "}");
        properties.append(section);
      }
      const inlineStyle = selectedNode.attributes.find((attribute) => attribute.name === "style")?.value;
      if (inlineStyle && !details?.styles.some((rule) => rule.selector === "element.style") &&
          (!query || `element.style ${inlineStyle}`.toLocaleLowerCase().includes(query))) {
        const section = document.createElement("section");
        section.className = "inspector-rule";
        appendToken(section, "syntax-tag", "element.style {");
        const declarations = document.createElement("pre");
        declarations.className = "inspector-inline";
        declarations.textContent = inlineStyle;
        section.append(declarations);
        appendToken(section, "syntax-punctuation", "}");
        properties.prepend(section);
      }
    } else {
      const values = activePropertyPanel === "computed" ? details?.computed ?? []
        : (details?.dataset ?? selectedNode.attributes).filter((property) => property.name.startsWith("data-"));
      for (const property of values.filter(matchesProperty)) appendProperty(properties, property);
    }
    if (!properties.childElementCount) appendEmpty(properties, query ? "\u6ca1\u6709\u5339\u914d\u7684\u5c5e\u6027\u3002"
      : activePropertyPanel === "dataset" ? "\u5f53\u524d\u8282\u70b9\u6ca1\u6709 data-* \u5c5e\u6027\u3002"
        : !details ? "\u7b49\u5f85\u5f53\u524d\u8282\u70b9\u7684\u771f\u5b9e\u6837\u5f0f\u8be6\u60c5\u3002" : "\u5f53\u524d\u8282\u70b9\u6ca1\u6709\u53ef\u8bfb\u53d6\u7684\u6837\u5f0f\u3002");
  }

  function activatePropertyPanel(panel: PropertyPanel): void {
    activePropertyPanel = panel;
    renderProperties();
  }

  for (const panel of propertyPanels) {
    propertyTabs[panel].addEventListener("click", () => activatePropertyPanel(panel));
    propertyTabs[panel].addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? propertyPanels.length - 1
        : (propertyPanels.indexOf(panel) + (event.key === "ArrowRight" ? 1 : -1) + propertyPanels.length) % propertyPanels.length;
      const nextPanel = propertyPanels[nextIndex]!;
      activatePropertyPanel(nextPanel);
      propertyTabs[nextPanel].focus();
    });
  }
  treeFilter.addEventListener("input", () => { renderTree(); renderStatus(); });
  propertyFilter.addEventListener("input", renderProperties);
  picker.addEventListener("click", () => {
    requestedPicking = !(requestedPicking ?? snapshot?.picking ?? false);
    sendCommand({ action: requestedPicking ? "pick" : "stop" });
    renderPicking();
  });
  element("inspect-refresh").addEventListener("click", () => sendCommand({ action: "refresh" }));
  window.addEventListener("message", (event: MessageEvent<{ kind: string; nonce: string; snapshot: InspectorSnapshot | null }>) => {
    const message = event.data;
    if (!message || message.nonce !== nonce || message.kind !== "inspector.update") return;
    const previousSelection = snapshot?.selectedNodeId;
    snapshot = message.snapshot;
    requestedPicking = undefined;
    if (!snapshot) collapsedNodes.clear();
    const nextNodes = new Map(snapshot?.nodes.map((node) => [node.nodeId, node]) ?? []);
    for (const identifier of collapsedNodes) if (!nextNodes.has(identifier)) collapsedNodes.delete(identifier);
    let selectedNode = snapshot?.selectedNodeId === null || snapshot?.selectedNodeId === undefined ? undefined : nextNodes.get(snapshot.selectedNodeId);
    while (selectedNode?.parentId !== null && selectedNode?.parentId !== undefined) {
      collapsedNodes.delete(selectedNode.parentId);
      selectedNode = nextNodes.get(selectedNode.parentId);
    }
    renderTree();
    renderProperties();
    renderPicking();
    renderStatus();
    if (snapshot?.selectedNodeId !== null && snapshot?.selectedNodeId !== undefined && snapshot.selectedNodeId !== previousSelection) {
      tree.querySelector<HTMLButtonElement>(`button[data-node-id="${snapshot.selectedNodeId}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  });
  renderTree();
  renderProperties();
  renderPicking();
  renderStatus();
  return {
    refresh: () => sendCommand({ action: "refresh" }),
    stop: () => { requestedPicking = false; renderPicking(); sendCommand({ action: "stop" }); },
  };
}
