import { isUsageProvider, type UsageProvider } from "@agent-console/shared/api";
import type { ProviderUsage } from "./api.ts";
import { headerUsageOrder, orderUsageProviders } from "./headerUsageModel.ts";
import type { HeaderUsagePreference } from "./headerUsagePreference.ts";
import { resolveLocalStorage, safeGetItem, safeSetItem, type StorageLike } from "./storage.ts";

export type UsageHarnessFilter = "all" | UsageProvider;

const KEY = "ac.usageHarnessFilter";

// Harnesses in the per-device Header usage order; unchecked ones follow the checked ones.
export function usageHarnessOptions(
  providers: readonly ProviderUsage[],
  preference: HeaderUsagePreference,
): UsageProvider[] {
  const order = headerUsageOrder(providers, preference.order);
  return [
    ...order.filter(id => !preference.hidden.includes(id)),
    ...order.filter(id => preference.hidden.includes(id)),
  ];
}

// Cards grouped by harness order; each harness keeps the usual account order. A
// selected harness without cards falls back to every card.
export function usageHarnessCards(
  providers: readonly ProviderUsage[],
  preference: HeaderUsagePreference,
  filter: UsageHarnessFilter,
): ProviderUsage[] {
  const options = usageHarnessOptions(providers, preference);
  const shown = filter !== "all" && options.includes(filter) ? [filter] : options;
  return shown.flatMap(id => orderUsageProviders(providers.filter(entry => entry.provider === id)));
}

export function loadUsageHarnessFilter(storage: StorageLike | null = resolveLocalStorage()): UsageHarnessFilter {
  const saved = safeGetItem(storage, KEY);
  return saved !== null && isUsageProvider(saved) ? saved : "all";
}

export function saveUsageHarnessFilter(
  filter: UsageHarnessFilter,
  storage: StorageLike | null = resolveLocalStorage(),
): void {
  safeSetItem(storage, KEY, filter);
}
