import type { SessionListDisplay } from "./sessionListDisplay.ts";
import { resolveLocalStorage, safeGetItem, safeSetItem, type StorageLike } from "./storage.ts";

export const SESSION_TILE_DISPLAY_STORAGE_KEY = "ac.sessionTileDisplay";
// Oldest choices are evicted first so the stored map stays small.
const MAX_STORED_TILE_DISPLAYS = 200;

export type SessionTileDisplays = ReadonlyMap<string, SessionListDisplay>;

export function loadSessionTileDisplays(storage?: StorageLike): SessionTileDisplays {
  const displays = new Map<string, SessionListDisplay>();
  const raw = safeGetItem(resolveLocalStorage(storage), SESSION_TILE_DISPLAY_STORAGE_KEY);
  if (raw === null) return displays;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return displays;
    for (const [key, value] of Object.entries(parsed)) {
      if (value === "terminal" || value === "conversation") displays.set(key, value);
    }
  } catch {
    return new Map();
  }
  return displays;
}

function persist(displays: Map<string, SessionListDisplay>, storage?: StorageLike): SessionTileDisplays | null {
  while (displays.size > MAX_STORED_TILE_DISPLAYS) displays.delete(displays.keys().next().value as string);
  return safeSetItem(resolveLocalStorage(storage), SESSION_TILE_DISPLAY_STORAGE_KEY, JSON.stringify(Object.fromEntries(displays)))
    ? displays : null;
}

/** Returns the new map, or null when the write failed. */
export function saveSessionTileDisplay(key: string, display: SessionListDisplay, storage?: StorageLike): SessionTileDisplays | null {
  const displays = new Map(loadSessionTileDisplays(storage));
  displays.delete(key); // a write moves its key to the newest position
  displays.set(key, display);
  return persist(displays, storage);
}

/** Returns the new map, or null when the write failed. */
export function clearSessionTileDisplay(key: string, storage?: StorageLike): SessionTileDisplays | null {
  const displays = new Map(loadSessionTileDisplays(storage));
  return displays.delete(key) ? persist(displays, storage) : displays;
}
