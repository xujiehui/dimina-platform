export interface InspectorProperty { name: string; value: string }
export interface InspectorNode {
  nodeId: number;
  parentId: number | null;
  name: string;
  attributes: InspectorProperty[];
  text: string;
}
export interface InspectorDetails {
  nodeId: number;
  styles: { selector: string; properties: InspectorProperty[] }[];
  computed: InspectorProperty[];
  dataset: InspectorProperty[];
}
export interface InspectorSnapshot {
  revision: number;
  nodes: InspectorNode[];
  selectedNodeId: number | null;
  details: InspectorDetails | null;
  picking: boolean;
  truncated: boolean;
  message: string;
}
export type InspectorCommand = { action: "refresh" | "pick" | "stop" } | { action: "select"; revision: number; nodeId: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function isIdentifier(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }

export function parseInspectorCommand(value: unknown): InspectorCommand | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.action === "string" && ["refresh", "pick", "stop"].includes(value.action) && Object.keys(value).length === 1) {
    return { action: value.action as "refresh" | "pick" | "stop" };
  }
  if (value.action === "select" && Object.keys(value).length === 3 && isIdentifier(value.revision) && isIdentifier(value.nodeId)) {
    return { action: "select", revision: value.revision, nodeId: value.nodeId };
  }
  return undefined;
}

export function parseInspectorSnapshot(value: unknown): InspectorSnapshot | undefined {
  // Keep the validator self-contained so the simulator can use the identical bounded projection.
  function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
  function isIdentifier(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }
  if (!isRecord(value) || Object.keys(value).length !== 7 || !isIdentifier(value.revision) ||
      !Array.isArray(value.nodes) || value.nodes.length > 250 || typeof value.picking !== "boolean" ||
      typeof value.truncated !== "boolean" || typeof value.message !== "string" || value.message.length > 500) return undefined;
  let textBudget = 160_000;
  const boundedText = (text: unknown, limit: number): text is string => {
    if (typeof text !== "string" || text.length > limit) return false;
    textBudget -= text.length;
    return textBudget >= 0;
  };
  function parseProperties(candidate: unknown, maximum: number): InspectorProperty[] | undefined {
    if (!Array.isArray(candidate) || candidate.length > maximum) return undefined;
    const properties: InspectorProperty[] = [];
    for (const property of candidate) {
      if (!isRecord(property) || Object.keys(property).length !== 2 || !boundedText(property.name, 200) || !boundedText(property.value, 1_000)) return undefined;
      properties.push({ name: property.name, value: property.value });
    }
    return properties;
  }
  const nodes: InspectorNode[] = [];
  const identifiers = new Set<number>();
  for (const node of value.nodes) {
    if (!isRecord(node) || Object.keys(node).length !== 5 || !isIdentifier(node.nodeId) || identifiers.has(node.nodeId) ||
        node.parentId !== null && (!isIdentifier(node.parentId) || !identifiers.has(node.parentId)) ||
        !boundedText(node.name, 200) || !boundedText(node.text, 300)) return undefined;
    const attributes = parseProperties(node.attributes, 12);
    if (!attributes) return undefined;
    identifiers.add(node.nodeId);
    nodes.push({ nodeId: node.nodeId, parentId: node.parentId as number | null, name: node.name, attributes, text: node.text });
  }
  if (value.selectedNodeId !== null && (!isIdentifier(value.selectedNodeId) || !identifiers.has(value.selectedNodeId))) return undefined;
  let details: InspectorDetails | null = null;
  if (value.details !== null) {
    const candidate = value.details;
    if (!isRecord(candidate) || Object.keys(candidate).length !== 4 || candidate.nodeId !== value.selectedNodeId ||
        !isIdentifier(candidate.nodeId) || !Array.isArray(candidate.styles) || candidate.styles.length > 30) return undefined;
    const styles: InspectorDetails["styles"] = [];
    for (const rule of candidate.styles) {
      if (!isRecord(rule) || Object.keys(rule).length !== 2 || !boundedText(rule.selector, 500)) return undefined;
      const properties = parseProperties(rule.properties, 40);
      if (!properties) return undefined;
      styles.push({ selector: rule.selector, properties });
    }
    const computed = parseProperties(candidate.computed, 100);
    const dataset = parseProperties(candidate.dataset, 40);
    if (!computed || !dataset) return undefined;
    details = { nodeId: candidate.nodeId, styles, computed, dataset };
  }
  return {
    revision: value.revision, nodes, selectedNodeId: value.selectedNodeId as number | null,
    details, picking: value.picking, truncated: value.truncated, message: value.message,
  };
}
