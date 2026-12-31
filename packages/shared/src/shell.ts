import { AGENT_PROVIDERS, type AgentProvider } from "./providers.ts";

export interface EmergencyShell {
  readonly schema_version: "agent-session.shell.v1";
  readonly owner: string;
  readonly status: "running" | "stopped";
  readonly incarnation: string | null;
  readonly tmux_name: string;
  /**
   * The tmux `pane_current_command` the daemon reported for a running shell:
   * the foreground program's name, or null when the shell is stopped, the
   * daemon could not read it, or the daemon is older and omits the field.
   */
  readonly foreground_command: string | null;
}

export function normalizeEmergencyShell(value: unknown): EmergencyShell | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.schema_version !== "agent-session.shell.v1"
    || typeof raw.owner !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw.owner)
    || typeof raw.tmux_name !== "string" || !raw.tmux_name.startsWith("ac-shell-")
    || !["running", "stopped"].includes(String(raw.status))
    || (raw.status === "running" && (typeof raw.incarnation !== "string" || !/^[a-z0-9-]{1,64}$/.test(raw.incarnation)))
    || (raw.status === "stopped" && raw.incarnation !== null)) return null;
  // An older daemon omits the field and a corrupt value never invalidates the
  // rest of the response: both normalize to null.
  const foreground = typeof raw.foreground_command === "string"
    && raw.foreground_command.trim() !== "" && raw.foreground_command.length <= 128
    ? raw.foreground_command : null;
  return { schema_version: "agent-session.shell.v1", owner: raw.owner,
    status: raw.status as EmergencyShell["status"], incarnation: raw.incarnation as string | null,
    tmux_name: raw.tmux_name, foreground_command: foreground };
}

// A tmux `pane_current_command` for one of the assistant CLIs matches the
// provider name exactly or with a version suffix (`claude-2.1.354`,
// `codex-0.180.0`, `agy-1.2.3`). Bare interpreters (`sh`, `node`, ...) stay
// undetected on purpose: they are indistinguishable from ordinary scripts.
const ASSISTANT_FOREGROUND_PATTERNS = AGENT_PROVIDERS.map(provider =>
  [provider, new RegExp(`^${provider}(?:[-_.@]v?)?[0-9][0-9A-Za-z.+-]*$`)] as const);

/** Names the assistant CLI running in a shell's tmux foreground, if any. */
export function detectShellForegroundAssistant(value: string | null | undefined): AgentProvider | null {
  if (typeof value !== "string") return null;
  for (const [provider, pattern] of ASSISTANT_FOREGROUND_PATTERNS) {
    if (value === provider || pattern.test(value)) return provider;
  }
  return null;
}
