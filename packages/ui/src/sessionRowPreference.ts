import { useMemo, useSyncExternalStore } from "react";
import { getPrincipalStorageNamespace, localStorageGetItem, localStorageSetItem } from "./storage.ts";

const KEY = "ac.sessionRow";
const CHANGE = "salon-session-row-preference";
const unsavedValues = new Map<string | null, string>();

const MOVABLE = ["status", "agent", "role", "repo"] as const;
type Movable = typeof MOVABLE[number];
export type RowElement = Movable | "title";

interface SessionRow {
  readonly order: readonly RowElement[];
  readonly hidden: readonly Movable[];
}

export function normalizeSessionRow(value: unknown): SessionRow {
  const saved = value && typeof value === "object" ? value : {};
  const elements = (ids: unknown): Movable[] => Array.isArray(ids)
    ? ids.filter((id): id is Movable => MOVABLE.includes(id)) : [];
  const order = elements("order" in saved && saved.order);
  const hidden = elements("hidden" in saved && saved.hidden);
  return { order: [...new Set([...order, ...MOVABLE]), "title"], hidden: [...new Set(hidden)] };
}

function snapshot() {
  return unsavedValues.get(getPrincipalStorageNamespace()) ?? localStorageGetItem(KEY);
}

function subscribe(listener: () => void) {
  window.addEventListener(CHANGE, listener);
  return () => window.removeEventListener(CHANGE, listener);
}

export function saveSessionRow(row: SessionRow) {
  const principal = getPrincipalStorageNamespace();
  const value = JSON.stringify(row);
  if (localStorageSetItem(KEY, value)) unsavedValues.delete(principal);
  else unsavedValues.set(principal, value);
  window.dispatchEvent(new Event(CHANGE));
}

export function useSessionRow(): SessionRow {
  const value = useSyncExternalStore(subscribe, snapshot, () => null);
  return useMemo(() => {
    try {
      return normalizeSessionRow(value && JSON.parse(value));
    } catch {
      return normalizeSessionRow(null);
    }
  }, [value]);
}
