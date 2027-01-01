// The daemon wake-status contract, published in the agent-session
// coordination-federation-v1 spec. Only these fixed codes cross the relay.
const REASONS: Readonly<Record<string, readonly string[]>> = {
  queued: ["notification-pending", "recipient-working", "provider-not-ready", "recipient-coordination-not-quiescent"],
  attempting: ["notification-attempting"],
  attempt_unknown: ["agy-no-provider-work", "agy-quota-exhausted", "mailbox-drained", "submission-outcome-unknown", "notification-attempt-deadline-exceeded", "recipient-runtime-unavailable"],
  prompt_submitted: ["prompt-accepted"],
  undeliverable: ["recipient-incarnation-replaced", "coordination-disabled", "provider-unsupported", "notification-state-invalid"],
  unavailable: ["wake-status-unsupported", "wake-status-unavailable"],
};
const ANY_REASON_DETAILS = ["notice-writers-disabled", "notice-provider-unsupported", "notice-receiver-not-attached", "notice-runtime-unavailable"];
const REASON_DETAILS: Readonly<Record<string, readonly string[]>> = {
  "provider-not-ready": [
    "notice-module-binding-mismatch", "notice-baseline-missing", "notice-baseline-unprovable", "notice-idle-unsettled",
    "notice-recipient-attached", "notice-attachment-unobservable", "notice-coordination-unobservable", "agy-bridge-unavailable",
    "agy-login-expired", "agy-worker-unsettled",
    "mailbox-notice-not-ready", "send-identity-mismatch", "send-identity-unobservable", "send-composer-not-empty",
    "send-composer-unobservable", "send-session-not-idle", "send-idle-unobservable", "send-provider-event-pending",
    "send-completion-evidence-missing", "completion-evidence-stalled", "send-guard-observation-timeout", "notice-not-prepared",
    "prompt-control-unavailable", "notice-attempt-not-admitted", "authorization-timeout", "prompt-submission-refused",
    ...["auth-quarantined", "codex-account-binding-invalid", "codex-account-binding-missing", "codex-account-binding-superseded",
      "codex-account-next-pending", "codex-account-not-bound", "codex-account-unsupported", "coordination-notification-superseded",
      "serve-task-failed", "session-incarnation-conflict", "structured-prompt-outcome-unknown"].map(code => `prompt-submission-refused:${code}`),
    ...["runtime_construction_failed", "connect_failed", "initialize_failed", "observation_deadline_expired", "loaded_list_rpc_failed",
      "thread_read_rpc_failed", "thread_not_loaded", "thread_status_missing", "thread_status_unknown"].map(reason => `send-idle-unobservable:${reason}`),
  ],
  "recipient-coordination-not-quiescent": [
    "active-claim", "active-operation", "uncertain-operation", "broker-not-authoritative", "auth-quarantined",
    "restart-fenced", "wake-deferred", "clear-fenced", "resume-fenced",
  ],
};

export interface WakeStatus { state: string; reason: string; detail: string | null }

export function wakeUnavailable(reason: "wake-status-unsupported" | "wake-status-unavailable"): WakeStatus {
  return { state: "unavailable", reason, detail: null };
}

/** Rebuild the projection from known codes; an unknown state or reason is unavailable, an unknown detail is null. */
export function projectWakeStatus(value: unknown): WakeStatus {
  const { state, reason, detail } = (value ?? {}) as Record<string, unknown>;
  if (typeof state !== "string" || typeof reason !== "string"
    || !Object.hasOwn(REASONS, state) || !REASONS[state]!.includes(reason)) return wakeUnavailable("wake-status-unavailable");
  const known = typeof detail === "string"
    && (ANY_REASON_DETAILS.includes(detail) || (Object.hasOwn(REASON_DETAILS, reason) && REASON_DETAILS[reason]!.includes(detail)));
  return { state, reason, detail: known ? detail : null };
}
