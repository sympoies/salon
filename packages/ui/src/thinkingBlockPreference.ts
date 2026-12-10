import { useSyncExternalStore } from "react";
import { resolveLocalStorage, safeGetItem, safeSetItem, type StorageLike } from "./storage.ts";

const KEY = "ac.thinkingBlocks";
const CHANGE = "salon-thinking-block-preference";

/** How thinking (reasoning) blocks start when a conversation renders on this device. */
export type ThinkingBlockMode = "expanded" | "collapse-long" | "collapsed";

/** Blocks longer than this fold under the default Collapse long mode. */
export const THINKING_COLLAPSE_THRESHOLD = 300;

const DEFAULT_MODE: ThinkingBlockMode = "collapse-long";

export function parseThinkingBlockMode(value: string | null | undefined): ThinkingBlockMode {
  return value === "expanded" || value === "collapse-long" || value === "collapsed" ? value : DEFAULT_MODE;
}

export function loadThinkingBlockMode(storage?: StorageLike): ThinkingBlockMode {
  return parseThinkingBlockMode(safeGetItem(resolveLocalStorage(storage), KEY));
}

export function saveThinkingBlockMode(mode: ThinkingBlockMode, storage?: StorageLike): boolean {
  const saved = safeSetItem(resolveLocalStorage(storage), KEY, mode);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE));
  return saved;
}

function subscribe(listener: () => void): () => void {
  window.addEventListener(CHANGE, listener);
  return () => window.removeEventListener(CHANGE, listener);
}

/** Shared by settings and mounted conversation views so a new choice never reloads history. */
export function useThinkingBlockMode(): ThinkingBlockMode {
  return useSyncExternalStore(subscribe, loadThinkingBlockMode, () => DEFAULT_MODE);
}