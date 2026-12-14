import { useSyncExternalStore } from "react";
import { isResumeProvider, type AgentProvider } from "@agent-console/shared/api";
import { getPrincipalStorageNamespace, resolveLocalStorage, safeGetItem, safeSetItem } from "./storage.ts";

/** The harnesses Settings offers as the default, in the order it lists them. */
export const DEFAULT_HARNESSES = ["claude", "agy", "codex"] as const satisfies readonly AgentProvider[];
export type DefaultHarness = (typeof DEFAULT_HARNESSES)[number];
export const FALLBACK_DEFAULT_HARNESS: DefaultHarness = "claude";

const KEY = "ac.defaultHarness";
const CHANGE = "salon-default-harness-preference";
// Keep an immediate client choice even when the browser refuses persistence.
const unsavedValues = new Map<string | null, DefaultHarness>();

function isDefaultHarness(value: unknown): value is DefaultHarness {
  return (DEFAULT_HARNESSES as readonly unknown[]).includes(value);
}

function loadDefaultHarness(): DefaultHarness {
  const unsaved = unsavedValues.get(getPrincipalStorageNamespace());
  if (unsaved) return unsaved;
  const stored = safeGetItem(resolveLocalStorage(), KEY);
  return isDefaultHarness(stored) ? stored : FALLBACK_DEFAULT_HARNESS;
}

function subscribe(listener: () => void): () => void {
  window.addEventListener(CHANGE, listener);
  return () => window.removeEventListener(CHANGE, listener);
}

export function saveDefaultHarness(harness: DefaultHarness): void {
  const principal = getPrincipalStorageNamespace();
  if (safeSetItem(resolveLocalStorage(), KEY, harness)) unsavedValues.delete(principal);
  else unsavedValues.set(principal, harness);
  window.dispatchEvent(new Event(CHANGE));
}

/** Shared by Settings and the New session dialog so a change applies to the next dialog. */
export function useDefaultHarness(): DefaultHarness {
  return useSyncExternalStore(subscribe, loadDefaultHarness, () => FALLBACK_DEFAULT_HARNESS);
}

/**
 * The built-in agents the New session dialog lists, the default harness first
 * and the rest alphabetical. Agy is listed only on a machine that reports it
 * can launch one, and never for Resume by ID, which lists only resumable providers.
 */
export function createAgentKinds(
  defaultHarness: DefaultHarness,
  options: { readonly agyCreate: boolean; readonly resumeOnly: boolean },
): AgentProvider[] {
  const available = DEFAULT_HARNESSES.filter((harness) =>
    (harness !== "agy" || options.agyCreate) && (!options.resumeOnly || isResumeProvider(harness)));
  const rest = available.filter((harness) => harness !== defaultHarness).sort();
  return available.includes(defaultHarness) ? [defaultHarness, ...rest] : rest;
}
