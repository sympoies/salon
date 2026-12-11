import { useSyncExternalStore } from "react";
import { getPrincipalStorageNamespace, resolveLocalStorage, safeGetItem, safeSetItem } from "./storage.ts";

const KEY = "ac.showPageRail";
const CHANGE = "salon-page-rail-preference";
// Keep an immediate client choice even when the browser refuses persistence.
const unsavedValues = new Map<string | null, boolean>();

function loadShowPageRail(): boolean {
  return unsavedValues.get(getPrincipalStorageNamespace()) ?? (safeGetItem(resolveLocalStorage(), KEY) === "1");
}

function subscribe(listener: () => void): () => void {
  window.addEventListener(CHANGE, listener);
  return () => window.removeEventListener(CHANGE, listener);
}

export function saveShowPageRail(shown: boolean): void {
  const principal = getPrincipalStorageNamespace();
  if (safeSetItem(resolveLocalStorage(), KEY, shown ? "1" : "0")) unsavedValues.delete(principal);
  else unsavedValues.set(principal, shown);
  window.dispatchEvent(new Event(CHANGE));
}

/** Shared by settings and the dashboard so toggling shows or hides the rail immediately. */
export function useShowPageRail(): boolean {
  return useSyncExternalStore(subscribe, loadShowPageRail, () => false);
}
