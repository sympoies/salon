import { createContext, useState } from "react";
import { localStorageGetItem, localStorageSetItem } from "./storage.ts";

const KEY = "ac.headerUsage";

export interface HeaderUsagePreference {
  readonly order: readonly string[];
  readonly hidden: readonly string[];
  /** Off leaves the 5h window out of the top bar strip only. */
  readonly showFiveHour: boolean;
}

const initial: HeaderUsagePreference = { order: [], hidden: [], showFiveHour: true };

export const HeaderUsagePreferenceContext = createContext<{
  preference: HeaderUsagePreference;
  save: (next: HeaderUsagePreference) => void;
}>({ preference: initial, save: () => {} });

function load(): HeaderUsagePreference {
  const ids = (value: unknown): string[] => Array.isArray(value)
    ? value.filter(id => typeof id === "string") : [];
  try {
    const saved = JSON.parse(localStorageGetItem(KEY) ?? "null");
    return { order: ids(saved?.order), hidden: ids(saved?.hidden), showFiveHour: saved?.showFiveHour !== false };
  } catch {
    return initial;
  }
}

export function useHeaderUsagePreference() {
  const [preference, setPreference] = useState(load);
  return {
    preference,
    save(next: HeaderUsagePreference) {
      localStorageSetItem(KEY, JSON.stringify(next));
      setPreference(next);
    },
  };
}
