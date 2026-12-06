/** Text parts from runtime parts=v1. Reasoning blocks arrive with presentation "summary". */
export type HistoryTextPart = { readonly text: string; readonly presentation?: "summary" };

function bounded(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max * 2 && [...value].length <= max;
}

/** Unknown/malformed parts are dropped; each row keeps at most 256 parts and 64 KiB. */
export function normalizeHistoryTextParts(value: unknown): HistoryTextPart[] {
  if (!Array.isArray(value)) return [];
  const parts: HistoryTextPart[] = [];
  let bytes = 2;
  for (const raw of value.slice(0, 256)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    if (!bounded(item.text, 64 * 1024) || !item.text) continue;
    const part: HistoryTextPart = { text: item.text, ...(item.presentation === "summary" ? { presentation: "summary" } : {}) };
    const size = new TextEncoder().encode(JSON.stringify(part)).byteLength + (parts.length ? 1 : 0);
    if (bytes + size > 64 * 1024) break;
    parts.push(part);
    bytes += size;
  }
  return parts;
}