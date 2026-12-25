import type { AgentLaunchProfileSummary, AgentProvider, SessionMode, SessionModeChoice } from "@agent-console/shared/api";

export type SessionModesByAgent = Readonly<Partial<Record<AgentProvider, SessionModeChoice>>>;

export const SESSION_MODE_LABELS: Readonly<Record<SessionMode, string>> = { terminal: "Terminal", structured: "Structured" };

/** The modes to offer. A launch profile has its own and never uses the harness entry. */
export function sessionModeChoiceFor(
  modes: SessionModesByAgent | undefined,
  agent: AgentProvider,
  profile: AgentLaunchProfileSummary | undefined,
): SessionModeChoice | undefined {
  return profile ? profile.session_modes : modes?.[agent];
}

/** The user's pick, else the host's default. A pick that is no longer supported selects nothing. */
export function selectedSessionMode(choice: SessionModeChoice, pick: SessionMode | null): SessionMode | null {
  if (pick === null) return choice.default;
  return choice.modes.some(mode => mode.id === pick && mode.supported) ? pick : null;
}

const REASONS: Readonly<Record<string, string>> = {
  "terminal-not-supported": "This agent does not run in a terminal.",
  "profile-not-supported": "Launch profiles run in a terminal only.",
  "structured-not-available": "This machine does not offer structured sessions.",
  "provider-cli-missing": "The agent's command-line tool was not found on this machine.",
  "provider-cli-unsupported-version": "The agent's command-line tool on this machine is too old.",
  "provider-cli-check-failed": "The agent's command-line tool did not pass the launch checks.",
};

export function sessionModeReason(code: unknown): string {
  return typeof code === "string" && Object.hasOwn(REASONS, code) ? REASONS[code]! : "This mode is not available on this machine.";
}
