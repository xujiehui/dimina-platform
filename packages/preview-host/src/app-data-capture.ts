import type { DebugAppData } from "../../contracts/src/runtime-debug.js";

interface RuntimePage { route?: unknown; is?: unknown; bridgeId?: unknown; __id__?: unknown; data?: unknown }

export function captureAppData(runtime: object = globalThis): DebugAppData {
  let truncated = false;
  let remainingCharacters = 120_000;
  let remainingProperties = 2_000;
  const visited = new WeakSet<object>();

  function readDataProperty(value: unknown, name: string): unknown {
    if (!value || (typeof value !== "object" && typeof value !== "function")) return undefined;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, name);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    } catch { return undefined; }
  }

  function copyValue(value: unknown, depth: number): unknown {
    if (remainingCharacters <= 0 || remainingProperties-- <= 0 || depth > 8) { truncated = true; return "[Truncated]"; }
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
    if (typeof value === "string") {
      const length = Math.min(value.length, 8_000, Math.max(0, remainingCharacters));
      remainingCharacters -= length;
      if (length !== value.length) truncated = true;
      return length === value.length ? value : `${value.slice(0, length)}[Truncated]`;
    }
    if (typeof value === "undefined") return "[undefined]";
    if (typeof value === "function") return "[Function]";
    if (typeof value === "bigint") return `${value}n`;
    if (typeof value === "symbol") return "[Symbol]";
    if (typeof value !== "object") return "[Unavailable]";
    if (visited.has(value)) return "[Circular]";
    visited.add(value);
    try {
      const isArray = Array.isArray(value);
      const copied: Record<string, unknown> | unknown[] = isArray ? [] : Object.create(null);
      if (isArray) Object.setPrototypeOf(copied, null);
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const names = Object.keys(descriptors).filter((name) => descriptors[name]!.enumerable && (!isArray || /^(?:0|[1-9]\d?)$/.test(name)));
      if (isArray && Number(descriptors.length?.value) > 100) truncated = true;
      if (names.length > 100) truncated = true;
      for (const name of names.slice(0, 100)) {
        if (remainingCharacters <= 0 || remainingProperties <= 0) { truncated = true; break; }
        remainingCharacters -= name.length;
        const descriptor = descriptors[name]!;
        const propertyValue = "value" in descriptor ? copyValue(descriptor.value, depth + 1) : "[Accessor not evaluated]";
        Object.defineProperty(copied, name.slice(0, 200), { value: propertyValue, enumerable: true, configurable: true, writable: true });
      }
      return copied;
    } catch { return "[Uninspectable]"; }
    finally { visited.delete(value); }
  }

  function formatValue(value: unknown): string {
    try {
      const serialized = JSON.stringify(copyValue(value, 0), null, 2);
      if (serialized.length <= 100_000) return serialized;
      truncated = true;
      return '"[Truncated: JSON value exceeds 100,000 characters]"';
    }
    catch { return '"[Uninspectable]"'; }
  }

  const getApp = readDataProperty(runtime, "getApp");
  const getCurrentPages = readDataProperty(runtime, "getCurrentPages");
  let application: unknown;
  let currentPages: unknown;
  try { application = typeof getApp === "function" ? getApp() : undefined; } catch { application = undefined; }
  try { currentPages = typeof getCurrentPages === "function" ? getCurrentPages() : []; } catch { currentPages = []; }
  const globalData = formatValue(readDataProperty(application, "globalData"));
  const pages: DebugAppData["pages"] = [];
  if (Array.isArray(currentPages)) {
    if (currentPages.length > 30) truncated = true;
    for (let pageIndex = 0; pageIndex < Math.min(currentPages.length, 30); pageIndex += 1) {
      const page = readDataProperty(currentPages, String(pageIndex)) as RuntimePage | undefined;
      const bridgeId = readDataProperty(page, "bridgeId");
      const moduleId = readDataProperty(page, "__id__");
      const route = readDataProperty(page, "route") ?? readDataProperty(page, "is");
      pages.push({
        id: [bridgeId, moduleId].filter((identifier) => typeof identifier === "string" || typeof identifier === "number").join(":").slice(0, 200) || `page-${pageIndex}`,
        route: typeof route === "string" ? route.slice(0, 500) : "[Unknown page]",
        data: formatValue(readDataProperty(page, "data")),
      });
    }
  }
  return { capturedAt: Date.now(), globalData, pages, truncated };
}

export function installAppDataCapture(): void {
  Object.defineProperty(globalThis, "__diminaDebugSnapshot", {
    value: () => captureAppData(), enumerable: false, configurable: false, writable: false,
  });
}
