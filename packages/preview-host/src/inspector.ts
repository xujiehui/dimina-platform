import {
  parseInspectorCommand,
  parseInspectorSnapshot,
  type InspectorDetails,
  type InspectorNode,
  type InspectorProperty,
} from "../../contracts/src/preview-inspector.js";

interface PreviewInspectorOptions {
  mount: HTMLElement;
  sessionId: string;
  buildId: string;
}

interface InspectedPage {
  frame: HTMLIFrameElement;
  document: Document;
  body: HTMLElement;
}

interface InspectorTree {
  nodes: InspectorNode[];
  elements: Map<number, Element>;
  shadowRoots: ShadowRoot[];
  textLength: number;
  truncated: boolean;
}

const FRAME_SELECTOR = "iframe.dimina-native-webview__window";
const OVERLAY_ATTRIBUTE = "data-dimina-preview-inspector-overlay";
const DOM_DESCRIPTION = "Rendered DOM, not a WXML source AST.";
const MAXIMUM_NODES = 250;
const MAXIMUM_DEPTH = 20;
const MAXIMUM_TRAVERSED_ELEMENTS = 1_000;
const MAXIMUM_SCANNED_RULES = 2_000;
const MAXIMUM_STYLESHEETS = 64;
const PICK_EVENT_NAMES = ["mousemove", "click", "keydown", "pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend"];
const IGNORED_TAG_NAMES = new Set(["script", "style", "link", "debug-overlay", "dimina-debug-overlay"]);
const COMPUTED_PROPERTY_NAMES = [
  "display", "visibility", "opacity", "position", "z-index", "box-sizing", "width", "height",
  "min-width", "min-height", "max-width", "max-height", "top", "right", "bottom", "left",
  "margin-top", "margin-right", "margin-bottom", "margin-left", "padding-top", "padding-right",
  "padding-bottom", "padding-left", "border-top-width", "border-right-width", "border-bottom-width",
  "border-left-width", "border-top-style", "border-right-style", "border-bottom-style", "border-left-style",
  "border-top-color", "border-right-color", "border-bottom-color", "border-left-color", "border-radius",
  "background-color", "background-image", "color", "font-family", "font-size", "font-weight", "font-style",
  "line-height", "letter-spacing", "text-align", "text-decoration", "white-space", "word-break",
  "overflow", "overflow-x", "overflow-y", "flex-direction", "flex-wrap", "flex-grow", "flex-shrink",
  "flex-basis", "align-items", "align-self", "justify-content", "gap", "grid-template-columns",
  "grid-template-rows", "transform", "transform-origin", "box-shadow", "object-fit", "cursor", "pointer-events",
];

class InspectorTextBudget {
  truncated = false;

  constructor(public remaining: number) {}

  take(value: string, maximumLength: number): string {
    const allowedLength = Math.min(maximumLength, this.remaining);
    if (value.length > allowedLength) this.truncated = true;
    const projectedValue = value.slice(0, allowedLength);
    this.remaining -= projectedValue.length;
    return projectedValue;
  }
}

function isElement(value: unknown): value is Element {
  return Boolean(value && typeof value === "object" && (value as Node).nodeType === 1);
}

function isIgnoredElement(element: Element): boolean {
  if (IGNORED_TAG_NAMES.has(element.localName.toLowerCase()) || element.hasAttribute(OVERLAY_ATTRIBUTE)) return true;
  const identifier = element.getAttribute("id") ?? "";
  const className = element.getAttribute("class") ?? "";
  return /(?:^|[-_])debug-overlay(?:$|[-_])/.test(identifier.slice(0, 500)) ||
    /(?:^|\s)(?:dimina-)?debug-overlay(?:\s|$)/.test(className.slice(0, 1_000));
}

function belongsToPage(element: Element, page: InspectedPage): boolean {
  if (!element.isConnected || element.ownerDocument !== page.document) return false;
  let currentNode: Node | null = element;
  for (let ancestorIndex = 0; currentNode && ancestorIndex < 64; ancestorIndex += 1) {
    if (currentNode === page.body) return true;
    if (isElement(currentNode) && isIgnoredElement(currentNode)) return false;
    currentNode = currentNode.parentNode ?? (currentNode.nodeType === 11 ? (currentNode as ShadowRoot).host : null);
  }
  return false;
}

function findVisiblePage(mount: HTMLElement): InspectedPage | undefined {
  const frames = mount.querySelectorAll<HTMLIFrameElement>(FRAME_SELECTOR);
  const visiblePages: InspectedPage[] = [];
  // Prefer the most recently stacked page, but never fall back to a hidden or occluded one.
  for (let frameIndex = frames.length - 1, inspectedFrames = 0; frameIndex >= 0 && inspectedFrames < 64; frameIndex -= 1, inspectedFrames += 1) {
    const frame = frames[frameIndex];
    try {
      if (!frame.isConnected || !mount.contains(frame)) continue;
      const bounds = frame.getBoundingClientRect();
      if (!(bounds.width > 0 && bounds.height > 0)) continue;
      let ancestor: Element | null = frame;
      let visible = false;
      for (let ancestorIndex = 0; ancestor && ancestorIndex < 64; ancestorIndex += 1) {
        const style = ancestor.ownerDocument.defaultView?.getComputedStyle(ancestor);
        if (ancestor.hasAttribute("hidden") || ancestor.getAttribute("aria-hidden") === "true" ||
            style?.display === "none" || style?.visibility === "hidden" || style?.visibility === "collapse" ||
            style?.opacity === "0" || style?.getPropertyValue("content-visibility") === "hidden") break;
        if (ancestor === mount) { visible = true; break; }
        ancestor = ancestor.parentElement;
      }
      if (!visible) continue;
      const pageDocument = frame.contentDocument;
      if (pageDocument?.body) visiblePages.push({ frame, document: pageDocument, body: pageDocument.body });
    } catch {
      // Navigating or cross-origin frames are not inspectable.
    }
  }
  for (const page of visiblePages) {
    const frameBounds = page.frame.getBoundingClientRect();
    const mountBounds = mount.getBoundingClientRect();
    const viewport = mount.ownerDocument.defaultView;
    const left = Math.max(0, frameBounds.left, mountBounds.left);
    const top = Math.max(0, frameBounds.top, mountBounds.top);
    const right = Math.min(frameBounds.right, mountBounds.right, viewport?.innerWidth ?? frameBounds.right);
    const bottom = Math.min(frameBounds.bottom, mountBounds.bottom, viewport?.innerHeight ?? frameBounds.bottom);
    if (right <= left || bottom <= top) continue;
    try {
      const foregroundElement = mount.ownerDocument.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      if (foregroundElement === page.frame) return page;
    } catch {
      // An unavailable hit test must not grant access to a background page.
    }
  }
  return undefined;
}

function readDirectText(element: Element, budget: InspectorTextBudget): string {
  let text = "";
  let childNode = element.firstChild;
  let scannedChildren = 0;
  while (childNode && scannedChildren < 64 && text.length < 300) {
    if (childNode.nodeType === 3) {
      const childText = childNode.nodeValue ?? "";
      if (childText.length > 600) budget.truncated = true;
      text += childText.slice(0, 600).replace(/\s+/g, " ");
    }
    childNode = childNode.nextSibling;
    scannedChildren += 1;
  }
  if (childNode) budget.truncated = true;
  return budget.take(text.trim(), 300);
}

function readAttributes(element: Element, budget: InspectorTextBudget): InspectorProperty[] {
  const attributes: InspectorProperty[] = [];
  const elementAttributes = element.attributes;
  if (elementAttributes.length > 12) budget.truncated = true;
  for (let attributeIndex = 0; attributeIndex < Math.min(elementAttributes.length, 12) && budget.remaining > 0; attributeIndex += 1) {
    const attribute = elementAttributes.item(attributeIndex);
    if (attribute) attributes.push({ name: budget.take(attribute.name, 200), value: budget.take(attribute.value, 1_000) });
  }
  return attributes;
}

function collectPageTree(page: InspectedPage | undefined): InspectorTree {
  const tree: InspectorTree = { nodes: [], elements: new Map(), shadowRoots: [], textLength: 0, truncated: false };
  if (!page) return tree;
  // Reserve transport space for selected-element properties and the status message.
  const budget = new InspectorTextBudget(100_000);
  let traversedElements = 0;
  function visitChildren(parent: Element | ShadowRoot, parentId: number | null, depth: number): void {
    let element = parent.firstElementChild;
    while (element) {
      if (depth > MAXIMUM_DEPTH || tree.nodes.length >= MAXIMUM_NODES || traversedElements >= MAXIMUM_TRAVERSED_ELEMENTS || budget.remaining < 500) {
        tree.truncated = true;
        return;
      }
      traversedElements += 1;
      if (!isIgnoredElement(element)) {
        const nodeId = tree.nodes.length + 1;
        tree.nodes.push({
          nodeId, parentId, name: budget.take(element.localName.toLowerCase(), 200),
          attributes: readAttributes(element, budget), text: readDirectText(element, budget),
        });
        tree.elements.set(nodeId, element);
        visitChildren(element, nodeId, depth + 1);
        if (element.shadowRoot) {
          tree.shadowRoots.push(element.shadowRoot);
          visitChildren(element.shadowRoot, nodeId, depth + 1);
        }
      }
      element = element.nextElementSibling;
    }
  }
  visitChildren(page.body, null, 1);
  tree.textLength = 100_000 - budget.remaining;
  tree.truncated ||= budget.truncated;
  return tree;
}

function readDeclaration(style: CSSStyleDeclaration, budget: InspectorTextBudget): InspectorProperty[] {
  const properties: InspectorProperty[] = [];
  if (style.length > 40) budget.truncated = true;
  for (let propertyIndex = 0; propertyIndex < Math.min(style.length, 40); propertyIndex += 1) {
    if (budget.remaining <= 0) { budget.truncated = true; break; }
    const propertyName = style.item(propertyIndex);
    if (!propertyName) continue;
    const priority = style.getPropertyPriority(propertyName) ? " !important" : "";
    properties.push({ name: budget.take(propertyName, 200), value: budget.take(style.getPropertyValue(propertyName) + priority, 1_000) });
  }
  return properties;
}

function readMatchedStyles(element: Element, budget: InspectorTextBudget): InspectorDetails["styles"] {
  const styles: InspectorDetails["styles"] = [];
  const inlineStyle = (element as HTMLElement).style;
  if (inlineStyle?.length) styles.push({ selector: budget.take("element.style", 500), properties: readDeclaration(inlineStyle, budget) });
  let scannedRules = 0;
  let scannedSheets = 0;
  const visitedSheets = new Set<CSSStyleSheet>();
  const pageWindow = element.ownerDocument.defaultView;

  function readSheet(sheet: CSSStyleSheet, depth: number): void {
    if (visitedSheets.has(sheet)) return;
    if (scannedSheets >= MAXIMUM_STYLESHEETS || depth > MAXIMUM_DEPTH) { budget.truncated = true; return; }
    scannedSheets += 1;
    visitedSheets.add(sheet);
    try {
      if (sheet.disabled || sheet.media?.mediaText && !pageWindow?.matchMedia(sheet.media.mediaText).matches) return;
      readRules(sheet.cssRules, depth);
    } catch {
      budget.truncated = true;
    }
  }

  function readRules(rules: CSSRuleList, depth: number): void {
    if (depth > MAXIMUM_DEPTH) { budget.truncated = true; return; }
    for (let ruleIndex = 0; ruleIndex < rules.length; ruleIndex += 1) {
      if (scannedRules >= MAXIMUM_SCANNED_RULES || styles.length >= 30 || budget.remaining <= 0) { budget.truncated = true; return; }
      scannedRules += 1;
      const rule = rules.item(ruleIndex);
      if (!rule) continue;
      if (rule.type === 1) {
        const styleRule = rule as CSSStyleRule;
        if (styleRule.selectorText.length > 2_000) { budget.truncated = true; continue; }
        try {
          if (element.matches(styleRule.selectorText)) {
            styles.push({ selector: budget.take(styleRule.selectorText, 500), properties: readDeclaration(styleRule.style, budget) });
          }
        } catch {
          budget.truncated = true;
        }
      } else if (rule.type === 3) {
        const importRule = rule as CSSImportRule;
        if (importRule.styleSheet && (!importRule.media.mediaText || pageWindow?.matchMedia(importRule.media.mediaText).matches)) {
          readSheet(importRule.styleSheet, depth + 1);
        }
      } else if (rule.type === 4) {
        const mediaRule = rule as CSSMediaRule;
        if (pageWindow?.matchMedia(mediaRule.conditionText).matches) readRules(mediaRule.cssRules, depth + 1);
      } else if (rule.type === 12) {
        const supportsRule = rule as CSSSupportsRule;
        if (pageWindow?.CSS.supports(supportsRule.conditionText)) readRules(supportsRule.cssRules, depth + 1);
      } else if ("cssRules" in rule && rule.type !== 7) {
        // Do not claim that unverified container/scope/layer conditions are active.
        budget.truncated = true;
      }
    }
  }

  const root = element.getRootNode() as Document | ShadowRoot;
  const sheets = root.nodeType === 9 ? (root as Document).styleSheets : undefined;
  if (sheets) {
    for (let sheetIndex = 0; sheetIndex < Math.min(sheets.length, MAXIMUM_STYLESHEETS); sheetIndex += 1) readSheet(sheets[sheetIndex], 0);
    if (sheets.length > MAXIMUM_STYLESHEETS) budget.truncated = true;
  } else {
    let scannedElements = 0;
    function readShadowSheets(parent: Element | ShadowRoot, depth: number): void {
      let child = parent.firstElementChild;
      while (child) {
        if (scannedElements >= MAXIMUM_TRAVERSED_ELEMENTS || depth > MAXIMUM_DEPTH || scannedSheets >= MAXIMUM_STYLESHEETS) {
          budget.truncated = true;
          return;
        }
        scannedElements += 1;
        if (child.localName === "style" || child.localName === "link") {
          const sheet = (child as HTMLStyleElement | HTMLLinkElement).sheet;
          if (sheet) readSheet(sheet as CSSStyleSheet, 0);
        }
        readShadowSheets(child, depth + 1);
        child = child.nextElementSibling;
      }
    }
    readShadowSheets(root as ShadowRoot, 1);
  }
  const adoptedSheets = root.adoptedStyleSheets;
  for (let sheetIndex = 0; adoptedSheets && sheetIndex < Math.min(adoptedSheets.length, MAXIMUM_STYLESHEETS); sheetIndex += 1) {
    readSheet(adoptedSheets[sheetIndex], 0);
  }
  if (adoptedSheets?.length > MAXIMUM_STYLESHEETS) budget.truncated = true;
  return styles;
}

function readDetails(element: Element, nodeId: number, budget: InspectorTextBudget): InspectorDetails {
  const styles = readMatchedStyles(element, budget);
  const computed: InspectorProperty[] = [];
  try {
    const computedStyle = element.ownerDocument.defaultView?.getComputedStyle(element);
    if (computedStyle) {
      for (const propertyName of COMPUTED_PROPERTY_NAMES) {
        if (budget.remaining <= 0) { budget.truncated = true; break; }
        computed.push({ name: budget.take(propertyName, 200), value: budget.take(computedStyle.getPropertyValue(propertyName), 1_000) });
      }
    }
  } catch {
    budget.truncated = true;
  }
  const dataset: InspectorProperty[] = [];
  const attributes = element.attributes;
  for (let attributeIndex = 0; attributeIndex < Math.min(attributes.length, 256); attributeIndex += 1) {
    const attribute = attributes.item(attributeIndex);
    if (!attribute?.name.startsWith("data-")) continue;
    if (dataset.length >= 40 || budget.remaining <= 0) { budget.truncated = true; break; }
    dataset.push({ name: budget.take(attribute.name, 200), value: budget.take(attribute.value, 1_000) });
  }
  if (attributes.length > 256) budget.truncated = true;
  return { nodeId, styles, computed, dataset };
}

export function installPreviewInspector(options: PreviewInspectorOptions): () => void {
  let disposed = false;
  let activated = false;
  let revision = 0;
  let page: InspectedPage | undefined;
  let tree = collectPageTree(undefined);
  let selectedElement: Element | undefined;
  let picking = false;
  let overlay: HTMLDivElement | undefined;
  let removePickListeners: (() => void) | undefined;
  let removeFrameListener: (() => void) | undefined;
  let documentObserver: MutationObserver | undefined;
  let mountObserver: MutationObserver | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;

  function stopPicking(): void {
    picking = false;
    removePickListeners?.();
    removePickListeners = undefined;
    overlay?.remove();
    overlay = undefined;
  }

  function synchronizePage(): boolean {
    const nextPage = findVisiblePage(options.mount);
    if (nextPage?.frame === page?.frame && nextPage?.document === page?.document && nextPage?.body === page?.body) return false;
    stopPicking();
    documentObserver?.disconnect();
    removeFrameListener?.();
    removeFrameListener = undefined;
    selectedElement = undefined;
    page = nextPage;
    if (page) {
      const currentFrame = page.frame;
      const handleLoad = () => {
        stopPicking();
        documentObserver?.disconnect();
        scheduleRefresh();
      };
      currentFrame.addEventListener("load", handleLoad);
      removeFrameListener = () => currentFrame.removeEventListener("load", handleLoad);
    }
    return true;
  }

  function postSnapshot(message = ""): void {
    const selectedNodeId = [...tree.elements].find(([, element]) => element === selectedElement)?.[0] ?? null;
    const budget = new InspectorTextBudget(159_500 - tree.textLength);
    const details = selectedNodeId !== null && selectedElement && page && belongsToPage(selectedElement, page)
      ? readDetails(selectedElement, selectedNodeId, budget) : null;
    const truncated = tree.truncated || budget.truncated;
    const status = !page ? "No visible foreground application page is available." : message;
    const snapshot = parseInspectorSnapshot({
      revision, nodes: tree.nodes, selectedNodeId: details ? selectedNodeId : null, details, picking, truncated,
      message: `${DOM_DESCRIPTION} ${status}${truncated ? " Limits reached; some DOM or style data was omitted." : ""}`.trim().slice(0, 500),
    }) ?? parseInspectorSnapshot({
      revision, nodes: [], selectedNodeId: null, details: null, picking, truncated: true,
      message: `${DOM_DESCRIPTION} Inspector data exceeded the display limits. Refresh to retry.`,
    });
    if (snapshot) window.parent.postMessage({
      kind: "dimina.preview.inspector", sessionId: options.sessionId, buildId: options.buildId, snapshot,
    }, "*");
  }

  function scheduleRefresh(): void {
    if (!activated || disposed || refreshTimer !== undefined) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      if (!disposed) refresh("The application DOM changed.");
    }, 500);
  }

  function observePage(): void {
    documentObserver?.disconnect();
    if (!page) return;
    documentObserver = new MutationObserver((mutations) => {
      const applicationChanged = mutations.some((mutation) => {
        if (isElement(mutation.target) && mutation.target.hasAttribute(OVERLAY_ATTRIBUTE)) return false;
        if (mutation.type !== "childList") return true;
        const changedNodes = [...mutation.addedNodes, ...mutation.removedNodes];
        return changedNodes.some((node) => !isElement(node) || !node.hasAttribute(OVERLAY_ATTRIBUTE));
      });
      if (applicationChanged) scheduleRefresh();
    });
    documentObserver.observe(page.document.documentElement, { childList: true });
    documentObserver.observe(page.body, { subtree: true, childList: true, attributes: true, characterData: true });
    for (const shadowRoot of tree.shadowRoots) documentObserver.observe(shadowRoot, { subtree: true, childList: true, attributes: true, characterData: true });
  }

  function refresh(message = "", allowDefaultSelection = true): void {
    if (refreshTimer !== undefined) clearTimeout(refreshTimer);
    refreshTimer = undefined;
    const pageChanged = synchronizePage();
    const resumePicking = picking;
    stopPicking();
    revision += 1;
    tree = collectPageTree(page);
    if (!page || !selectedElement || !belongsToPage(selectedElement, page) || ![...tree.elements.values()].includes(selectedElement)) {
      selectedElement = allowDefaultSelection ? tree.elements.values().next().value : undefined;
    }
    observePage();
    if (resumePicking && page) startPicking();
    postSnapshot(pageChanged && page ? "The foreground page changed; the DOM tree was refreshed." : message);
  }

  function startPicking(): void {
    if (!page || picking) return;
    picking = true;
    const pickingPage = page;
    const listenerTargets: (Document | ShadowRoot)[] = [pickingPage.document, ...tree.shadowRoots];
    const handledEvents = new WeakSet<Event>();
    overlay = pickingPage.document.createElement("div");
    overlay.setAttribute(OVERLAY_ATTRIBUTE, "");
    overlay.setAttribute("aria-hidden", "true");
    overlay.style.cssText = "position:fixed;display:none;pointer-events:none;box-sizing:border-box;border:2px solid #1688ff;background:rgba(22,136,255,0.12);z-index:2147483647;margin:0;padding:0;";
    pickingPage.document.documentElement.appendChild(overlay);

    function eventElement(event: Event): Element | undefined {
      const eventPath = event.composedPath();
      for (let pathIndex = 0; pathIndex < Math.min(eventPath.length, 64); pathIndex += 1) {
        const candidate = eventPath[pathIndex];
        if (isElement(candidate) && candidate.ownerDocument === pickingPage.document) {
          return candidate !== pickingPage.body && belongsToPage(candidate, pickingPage) ? candidate : undefined;
        }
      }
      return undefined;
    }

    function handlePickingEvent(event: Event): void {
      if (handledEvents.has(event) || !picking || disposed) return;
      handledEvents.add(event);
      if (synchronizePage()) { refresh("The page changed; element picking was stopped.", false); return; }
      if (event.type === "keydown") {
        if ((event as KeyboardEvent).key === "Escape") {
          event.preventDefault();
          event.stopImmediatePropagation();
          stopPicking();
          postSnapshot("Element picking stopped.");
        }
        return;
      }
      if (event.type !== "mousemove" && event.type !== "click") {
        // Prevent focus/touch side effects before the later click selects the inspected element.
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const element = eventElement(event);
      if (event.type === "mousemove") {
        if (!overlay) return;
        if (!element) { overlay.style.display = "none"; return; }
        const bounds = element.getBoundingClientRect();
        if (![bounds.left, bounds.top, bounds.width, bounds.height].every(Number.isFinite)) { overlay.style.display = "none"; return; }
        overlay.style.left = `${bounds.left}px`;
        overlay.style.top = `${bounds.top}px`;
        overlay.style.width = `${Math.max(0, bounds.width)}px`;
        overlay.style.height = `${Math.max(0, bounds.height)}px`;
        overlay.style.display = "block";
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      stopPicking();
      if (!element || ![...tree.elements.values()].includes(element)) {
        selectedElement = undefined;
        refresh("The picked element is outside the current bounded DOM tree; select an available node.", false);
        return;
      }
      selectedElement = element;
      postSnapshot("Element selected. Styles are read-only selector matches, not source links.");
    }

    for (const target of listenerTargets) {
      for (const eventName of PICK_EVENT_NAMES) target.addEventListener(eventName, handlePickingEvent, { capture: true, passive: false });
    }
    removePickListeners = () => {
      for (const target of listenerTargets) {
        for (const eventName of PICK_EVENT_NAMES) target.removeEventListener(eventName, handlePickingEvent, true);
      }
    };
  }

  function handleCommand(event: MessageEvent): void {
    if (disposed || event.source !== window.parent || !event.data || typeof event.data !== "object" || Array.isArray(event.data)) return;
    const envelope = event.data as Record<string, unknown>;
    if (Object.keys(envelope).length !== 4 || envelope.kind !== "dimina.preview.inspect" ||
        envelope.sessionId !== options.sessionId || envelope.buildId !== options.buildId) return;
    const command = parseInspectorCommand(envelope.command);
    if (!command) return;
    if (!activated) {
      activated = true;
      mountObserver = new MutationObserver(scheduleRefresh);
      mountObserver.observe(options.mount, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style", "hidden", "aria-hidden"] });
    }
    const pageChanged = synchronizePage();
    if (command.action === "select") {
      const element = tree.elements.get(command.nodeId);
      stopPicking();
      if (pageChanged || command.revision !== revision || !element || !page || !belongsToPage(element, page)) {
        selectedElement = undefined;
        refresh("That selection expired. The DOM tree was refreshed; select a node from the new revision.", false);
        return;
      }
      selectedElement = element;
      postSnapshot("Styles are read-only selector matches, not source links.");
    } else if (command.action === "refresh") {
      refresh();
    } else if (command.action === "pick") {
      if (pageChanged || !revision) refresh();
      startPicking();
      postSnapshot("Pick an element in the preview; press Escape to cancel.");
    } else {
      stopPicking();
      if (pageChanged || !revision) refresh("Element picking stopped.");
      else postSnapshot("Element picking stopped.");
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stopPicking();
    documentObserver?.disconnect();
    mountObserver?.disconnect();
    removeFrameListener?.();
    if (refreshTimer !== undefined) clearTimeout(refreshTimer);
    window.removeEventListener("message", handleCommand);
    window.removeEventListener("pagehide", dispose);
  }

  window.addEventListener("message", handleCommand);
  window.addEventListener("pagehide", dispose);
  return dispose;
}
