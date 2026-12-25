import { createContext } from "react";
import { parseRuntimeCommand } from "@agent-console/shared";
import { normalizeSessionModelSettings } from "@agent-console/shared/session-model";
import type { Session } from "./types.ts";

const UNAVAILABLE_MODEL = /^There['’]s an issue with the selected model \((.+)\)\. It may not exist or you may not have access to it\.(?: Run \/model to pick a different model\.)?$/;
// One token, so a name can never carry a second message or a hidden character.
const MODEL_NAME = /^[^\s\p{C}]{1,256}$/u;
const MAX_SUGGESTIONS = 20;

/** The model Claude Code says it cannot use, when that error is the whole message. */
export function unavailableModel(text: string): string | null {
  return UNAVAILABLE_MODEL.exec(text.trim())?.[1] ?? null;
}

const providerOf = (session: Session) => session.provider_resume?.provider ?? session.agent;

/** Codex reports a missing model outside the conversation, so only Claude Code shows this error. */
export function canSwitchModel(session: Session): boolean {
  return providerOf(session) === "claude";
}

/** The provider's own model switch, or null when `model` is not one plain name. */
export function modelSwitchCommand(model: string): string | null {
  const name = model.trim();
  return MODEL_NAME.test(name) ? `/model ${name}` : null;
}

export function isModelSwitch(text: string): boolean {
  return parseRuntimeCommand(text)?.command === "/model";
}

/**
 * Models that running sessions with the same machine, provider and launch
 * profile report. Nothing here proves that the endpoint still serves them.
 */
export function modelSuggestions(sessions: readonly Session[], session: Session, failedModel: string): readonly string[] {
  const names = sessions
    .filter(other => other.status === "running" && other.machine === session.machine
      && providerOf(other) === providerOf(session) && other.agent_profile === session.agent_profile)
    .flatMap(other => [other.model, other.context_usage?.model])
    .map(model => normalizeSessionModelSettings({ model }).model)
    .filter((model): model is string => model !== null && model !== failedModel);
  return [...new Set(names)].sort().slice(0, MAX_SUGGESTIONS);
}

/** The Dashboard supplies its sessions' models; without it the picker takes a typed name only. */
export const ModelSuggestionsContext = createContext<(session: Session, failedModel: string) => readonly string[]>(() => []);
