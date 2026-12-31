// The canonical assistant CLI names. A dedicated module keeps the list
// reachable for every consumer, including shell foreground detection, without
// pulling in the api module's full surface.
export const AGENT_PROVIDERS = ["codex", "claude", "agy"] as const;
export type AgentProvider = (typeof AGENT_PROVIDERS)[number];
export function isAgentProvider(value: unknown): value is AgentProvider {
  return (AGENT_PROVIDERS as readonly unknown[]).includes(value);
}