import { resolveLocalStorage, safeRemoveItem } from "./storage.ts";

const OLD_HOST_LIST_KEY = "ac.enabledMachines.optIn";

/** Drop the retired per-device host list. Account preferences alone decide which hosts are enabled. */
export function removeOldHostList(): void {
  const storage = resolveLocalStorage();
  safeRemoveItem(storage, OLD_HOST_LIST_KEY);
  // Builds before per-account storage wrote the list without a principal prefix.
  try { storage?.removeItem?.(OLD_HOST_LIST_KEY); } catch { /* Unavailable storage holds no list to remove. */ }
}
