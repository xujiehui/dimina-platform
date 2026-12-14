import {
  PREVIEW_CONSOLE_TEXT_LIMIT,
  type PreviewConsoleEntry,
  type PreviewConsoleLevel,
  type PreviewConsoleSource,
} from "../../contracts/src/preview-console.js";

export function formatConsoleArguments(values: readonly unknown[]): string {
  const visitedObjects = new Set<object>();
  function describe(value: unknown, depth: number): string {
    try {
      if (typeof value === "string") return value.slice(0, PREVIEW_CONSOLE_TEXT_LIMIT);
      if (value === null) return "null";
      if (typeof value === "undefined") return "undefined";
      if (typeof value === "bigint") return `${value}n`;
      if (typeof value === "symbol") return "[Symbol]";
      if (typeof value === "function") return "[Function]";
      if (typeof value !== "object") return String(value);
      if (visitedObjects.has(value)) return "[Circular]";
      if (depth >= 2) return Array.isArray(value) ? "[Array]" : "[Object]";
      visitedObjects.add(value);
      const stackDescriptor = Object.getOwnPropertyDescriptor(value, "stack");
      if (stackDescriptor && "value" in stackDescriptor && typeof stackDescriptor.value === "string") {
        return stackDescriptor.value.slice(0, PREVIEW_CONSOLE_TEXT_LIMIT);
      }
      // Never evaluate getters, toJSON, or user-defined string conversion functions.
      const propertyNames = Object.getOwnPropertyNames(value).filter((name) => name !== "length");
      const fields = propertyNames.slice(0, 8).map((name) => {
        const property = Object.getOwnPropertyDescriptor(value, name);
        const description = property && "value" in property ? describe(property.value, depth + 1) : "[Getter]";
        return Array.isArray(value) ? description : `${name.slice(0, 80)}: ${description}`;
      });
      if (propertyNames.length > 8) fields.push("...");
      return Array.isArray(value) ? `[${fields.join(", ")}]` : `{${fields.join(", ")}}`;
    } catch { return "[Uninspectable]"; }
  }
  return values.slice(0, 10).map((value) => describe(value, 0)).join(" ").slice(0, PREVIEW_CONSOLE_TEXT_LIMIT);
}

export function installConsoleCapture(source: PreviewConsoleSource, report: (entry: PreviewConsoleEntry) => void): () => void {
  const restorations: (() => void)[] = [];
  let intervalStart = Date.now();
  let capturedCount = 0;
  let droppedCount = 0;

  function capture(level: PreviewConsoleLevel, values: readonly unknown[]): void {
    try {
      const timestamp = Date.now();
      if (timestamp - intervalStart >= 1_000) {
        intervalStart = timestamp;
        capturedCount = 0;
        if (droppedCount) report({ source, level: "warn", text: `[Console] ${droppedCount} messages omitted by the rate limit.`, timestamp });
        droppedCount = 0;
      }
      if (capturedCount >= 40) { droppedCount += 1; return; }
      capturedCount += 1;
      report({ source, level, text: formatConsoleArguments(values), timestamp });
    } catch { /* Debug logging must never interrupt application execution. */ }
  }

  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const originalMethod = console[level];
    const captureMethod = (...values: unknown[]) => {
      capture(level, values);
      originalMethod.apply(console, values);
    };
    console[level] = captureMethod;
    restorations.push(() => { if (console[level] === captureMethod) console[level] = originalMethod; });
  }
  const handleError = (event: ErrorEvent) => capture("error", [event.error ?? event.message]);
  const handleRejection = (event: PromiseRejectionEvent) => capture("error", ["Unhandled promise rejection:", event.reason]);
  globalThis.addEventListener("error", handleError);
  globalThis.addEventListener("unhandledrejection", handleRejection);
  return () => {
    for (const restore of restorations) restore();
    globalThis.removeEventListener("error", handleError);
    globalThis.removeEventListener("unhandledrejection", handleRejection);
  };
}
