import type {
  SessionStartupFailureDiagnostic,
  StartupCleanupState,
  StartupCleanupStatus,
  StartupFailureCode,
  StartupStage,
} from "@agent-console/shared/api";
import type { Session } from "./types.ts";

const STAGE_LABELS: Readonly<Record<StartupStage, string>> = {
  record: "Session record",
  tmux: "Terminal runtime",
  runtime: "Agent runtime",
  app_server: "Agent control server",
  proxy: "Runtime connection",
  provider_client: "Agent client",
  initial_connection: "Initial connection",
};

const FAILURE_ACTIONS: Readonly<Record<StartupFailureCode, string>> = {
  "runtime-helper-unavailable": "Update or restart the session runtime, then retry.",
  "agent-binary-unavailable": "Check that the selected agent is installed and configured.",
  "working-directory-unavailable": "Restore the working directory or create a new session elsewhere.",
  "terminal-runtime-create-failed": "Retry the session.",
  "app-server-start-failed": "Retry the session.",
  "proxy-start-failed": "Retry the session.",
  "provider-client-exited": "Retry the session.",
  "provider-configuration-rejected": "Configure or sign in to the agent on this machine.",
  "startup-timeout": "Inspect the machine before trying again.",
  "startup-exited": "Retry the session.",
};

/**
 * Advice for a failure whose default copy asks for a retry, used when the panel
 * shows no Retry button. A session the viewer cannot resume, such as one this
 * product does not resume at all, has no Retry button however safe the retry is,
 * so naming one would send the user to a control that is not there. Every code
 * listed here has retry-dependent default copy; the codes left out never point
 * at the button and keep their advice either way.
 */
const FAILURE_ACTIONS_WITHOUT_RETRY: Partial<Record<StartupFailureCode, string>> = {
  "runtime-helper-unavailable": "Update or restart the session runtime.",
  "terminal-runtime-create-failed": "Start a new session.",
  "app-server-start-failed": "Start a new session.",
  "proxy-start-failed": "Start a new session.",
  "provider-client-exited": "Start a new session.",
  "startup-exited": "Start a new session.",
};

/**
 * Allowlisted copy for the secondary cleanup state. The primary startup failure
 * message stays as it is; this only adds what the producer could not finish.
 */
const CLEANUP_CAVEATS: Readonly<Record<StartupCleanupState, string>> = {
  pending: "Cleanup after the failed launch has not finished. An unverified process may still be"
    + " running, so the session record was kept.",
  blocked: "Cleanup after the failed launch could not complete. An unverified process may still be"
    + " running, so the session record was kept; recover it from session maintenance.",
};

const DIAGNOSTIC_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function startupStageLabel(stage: StartupStage): string {
  return STAGE_LABELS[stage];
}

/** `retryOffered` must stay equal to the condition that renders the Retry button. */
export function startupFailureAction(code: StartupFailureCode, retryOffered: boolean): string {
  if (retryOffered) return FAILURE_ACTIONS[code];
  return FAILURE_ACTIONS_WITHOUT_RETRY[code] ?? FAILURE_ACTIONS[code];
}

export function startupCleanupCaveat(cleanup: StartupCleanupStatus | undefined): string | null {
  return cleanup ? CLEANUP_CAVEATS[cleanup.state] : null;
}

export function startupFailureDiagnostic(session: Session): SessionStartupFailureDiagnostic | null {
  if (session.startup?.state !== "failed") return null;
  return {
    machine: DIAGNOSTIC_IDENTIFIER.test(session.machine) ? session.machine : "unknown",
    session_id: DIAGNOSTIC_IDENTIFIER.test(session.id) ? session.id : "unknown",
    startup: session.startup,
  };
}
