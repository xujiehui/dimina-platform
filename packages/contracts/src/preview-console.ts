export const PREVIEW_CONSOLE_TEXT_LIMIT = 4_000;
export const PREVIEW_CONSOLE_BATCH_LIMIT = 20;

export type PreviewConsoleLevel = "log" | "info" | "warn" | "error" | "debug";
export type PreviewConsoleSource = "service" | "render" | "host";

export interface PreviewConsoleEntry {
  level: PreviewConsoleLevel;
  source: PreviewConsoleSource;
  text: string;
  timestamp: number;
}

export function parsePreviewConsoleEntry(value: unknown): PreviewConsoleEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 4) return undefined;
  const entry = value as Partial<PreviewConsoleEntry>;
  if (!["log", "info", "warn", "error", "debug"].includes(entry.level ?? "") ||
      !["service", "render", "host"].includes(entry.source ?? "") ||
      typeof entry.text !== "string" || entry.text.length > PREVIEW_CONSOLE_TEXT_LIMIT ||
      typeof entry.timestamp !== "number" || !Number.isFinite(entry.timestamp) || entry.timestamp < 0 || entry.timestamp > 8_640_000_000_000_000) return undefined;
  return { level: entry.level!, source: entry.source!, text: entry.text, timestamp: entry.timestamp };
}

export function parsePreviewConsoleBatch(value: unknown): PreviewConsoleEntry[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > PREVIEW_CONSOLE_BATCH_LIMIT) return undefined;
  const entries: PreviewConsoleEntry[] = [];
  for (const candidate of value) {
    const entry = parsePreviewConsoleEntry(candidate);
    if (!entry) return undefined;
    entries.push(entry);
  }
  return entries;
}
