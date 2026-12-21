import { useMemo, useSyncExternalStore } from "react";
import { getPrincipalStorageNamespace, localStorageGetItem, localStorageSetItem } from "./storage.ts";

const KEY = "ac.messageButtons";
const CHANGE = "salon-message-buttons-preference";
const unsavedValues = new Map<string | null, string>();

/** What a button's availability check can see; extend it when a later button needs more. */
export interface MessageButtonContext {
  readonly speechAvailable: boolean;
  /** The view has an editable composer to append a quote to; the History viewer does not. */
  readonly quoteAvailable: boolean;
}

/**
 * The button contract. A later button is one more entry here:
 * the Settings editor and the saved order pick it up, and a saved order that does
 * not list it yet gets it appended at the end.
 */
export const MESSAGE_BUTTON_DEFS = [
  { id: "copy", label: "Copy", defaultOn: true, available: () => true },
  { id: "copy-plain", label: "Copy as plain text", defaultOn: true, available: () => true },
  { id: "quote", label: "Quote", defaultOn: true, available: (context: MessageButtonContext) => context.quoteAvailable },
  { id: "read-aloud", label: "Read aloud", defaultOn: false, available: (context: MessageButtonContext) => context.speechAvailable },
] as const;
export type MessageButton = typeof MESSAGE_BUTTON_DEFS[number]["id"];
export const MESSAGE_BUTTONS: readonly MessageButton[] = MESSAGE_BUTTON_DEFS.map(def => def.id);
export const messageButtonDef = (id: MessageButton) => MESSAGE_BUTTON_DEFS.find(def => def.id === id)!;

/** "always" shows the row under every assistant message; "on-demand" shows it for one message when asked. */
export const MESSAGE_BUTTON_MODES = ["always", "on-demand"] as const;
export type MessageButtonMode = typeof MESSAGE_BUTTON_MODES[number];

export interface MessageButtonsPreference {
  readonly enabled: boolean;
  readonly mode: MessageButtonMode;
  readonly order: readonly MessageButton[];
  readonly hidden: readonly MessageButton[];
}

export function normalizeMessageButtons(value: unknown): MessageButtonsPreference {
  const saved = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const buttons = (ids: unknown): MessageButton[] => Array.isArray(ids)
    ? ids.filter((id): id is MessageButton => MESSAGE_BUTTONS.includes(id)) : [];
  return {
    enabled: saved.enabled !== false,
    mode: saved.mode === "always" ? "always" : "on-demand",
    order: [...new Set([...buttons(saved.order), ...MESSAGE_BUTTONS])],
    hidden: Array.isArray(saved.hidden) ? [...new Set(buttons(saved.hidden))] : MESSAGE_BUTTON_DEFS.filter(def => !def.defaultOn).map(def => def.id),
  };
}

/** The buttons a message shows, in order; empty when the master toggle is off. */
export function visibleMessageButtons(preference: MessageButtonsPreference): MessageButton[] {
  return preference.enabled ? preference.order.filter(id => !preference.hidden.includes(id)) : [];
}

/** The buttons a message can actually show: visible in Settings and available for this message and view. */
export function availableMessageButtons(preference: MessageButtonsPreference, context: MessageButtonContext): MessageButton[] {
  return visibleMessageButtons(preference).filter(id => messageButtonDef(id).available(context));
}

function snapshot() {
  return unsavedValues.get(getPrincipalStorageNamespace()) ?? localStorageGetItem(KEY);
}

function subscribe(listener: () => void) {
  window.addEventListener(CHANGE, listener);
  return () => window.removeEventListener(CHANGE, listener);
}

export function saveMessageButtons(preference: MessageButtonsPreference) {
  const principal = getPrincipalStorageNamespace();
  const value = JSON.stringify(preference);
  if (localStorageSetItem(KEY, value)) unsavedValues.delete(principal);
  else unsavedValues.set(principal, value);
  window.dispatchEvent(new Event(CHANGE));
}

export function useMessageButtons(): MessageButtonsPreference {
  const value = useSyncExternalStore(subscribe, snapshot, () => null);
  return useMemo(() => {
    try {
      return normalizeMessageButtons(value && JSON.parse(value));
    } catch {
      return normalizeMessageButtons(null);
    }
  }, [value]);
}
