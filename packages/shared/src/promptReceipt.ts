const deliveryProofs = ["native_ack", "bridge_ack", "hook_turn", "queue_sighting", "transcript_match"] as const;

/**
 * Public keyed prompt delivery receipt from agent-session prompt/v2.
 * `command_dispatched` means an owner slash command opened its own UI; it is
 * terminal and is not model input.
 */
export interface PromptReceipt {
  readonly delivery_proof?: typeof deliveryProofs[number];
  readonly request_id: string;
  readonly session_id: string;
  readonly session_incarnation: string;
  readonly outcome: "submitted" | "command_dispatched" | "refused" | "unknown" | "pending";
  readonly code: string | null;
  readonly observation?: string;
  readonly delivery_kind?: "idle_boundary";
}
export interface PromptReceiptIdentity {
  readonly request_id: string;
  readonly session_id: string;
  readonly session_incarnation: string;
}
export function isPromptRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}
export function isPromptIncarnation(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value);
}
export function normalizePromptObservation(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z-]{1,40}$/.test(value) ? value : undefined;
}
export function normalizePromptReceipt(value: unknown, expected: PromptReceiptIdentity): PromptReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!isPromptRequestId(raw.request_id) || raw.request_id !== expected.request_id
    || raw.session_id !== expected.session_id || raw.session_incarnation !== expected.session_incarnation
    || !isPromptIncarnation(raw.session_incarnation)) return null;
  if (raw.outcome === "submitted" || raw.outcome === "command_dispatched" || raw.outcome === "pending" ? raw.code !== null
    : raw.outcome === "unknown" ? raw.code !== "structured-prompt-outcome-unknown" && raw.code !== "composer-not-empty"
    : raw.outcome === "refused" ? typeof raw.code !== "string" || !/^[a-z][a-z0-9-]{0,127}$/.test(raw.code)
    : true) return null;
  const observation = raw.outcome === "refused" ? normalizePromptObservation(raw.observation) : undefined;
  const deliveryKind = raw.outcome === "submitted" && raw.delivery_kind === "idle_boundary" ? "idle_boundary" : undefined;
  const proof = raw.outcome === "submitted" && deliveryProofs.find(value => value === raw.delivery_proof);
  return { ...(proof ? { delivery_proof: proof } : {}), ...(observation ? { observation } : {}),
    ...(deliveryKind ? { delivery_kind: deliveryKind } : {}), request_id: raw.request_id, session_id: expected.session_id, session_incarnation: raw.session_incarnation,
    outcome: raw.outcome as PromptReceipt["outcome"], code: raw.code as string | null };
}

/** Authoritative accepted-input association supplied on supported user history rows. */
export interface PromptRequestBinding extends PromptReceiptIdentity {
  /** Added by the edge only for an attempt owned by the current reader. */
  readonly outbox_intent_id?: string;
}
export function normalizePromptRequestBinding(value: unknown): PromptRequestBinding | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!isPromptRequestId(raw.request_id) || !isPromptRequestId(raw.session_id)
    || !isPromptIncarnation(raw.session_incarnation)) return undefined;
  return { request_id: raw.request_id, session_id: raw.session_id, session_incarnation: raw.session_incarnation,
    ...(isPromptRequestId(raw.outbox_intent_id) ? { outbox_intent_id: raw.outbox_intent_id } : {}) };
}
