import { isPromptIncarnation, isPromptRequestId, type PromptReceipt } from "./promptReceipt.ts";

/**
 * A reply starting with "/" is a provider slash command. It never enters the
 * provider transcript, so transcript proof cannot confirm it: it is neither
 * echoed as a pending reply nor held for confirmation (#952).
 */
export const isSlashCommandReply = (text: string): boolean => text.startsWith("/");

/** An owner reply that asks a session to run a shell command instead of starting a turn. */
export const isShellReply = (text: string): boolean => text.trimStart().startsWith("!");

/** Server admission is distinct from the daemon's provider submission receipt. */
export type SharedOutboxState = "queued" | "sending" | "submitted" | "command_dispatched" | "refused" | "unknown" | "cancelled";
export const deliveryState = {
  queued: "sending", sending: "sending", submitted: "delivered", command_dispatched: "delivered",
  refused: "not delivered", unknown: "unknown", cancelled: null,
} as const satisfies Record<SharedOutboxState, string | null>;

export interface SharedOutboxItem {
  readonly delivery_state?: typeof deliveryState[SharedOutboxState];
  readonly resend_of?: string;
  readonly id: string;
  readonly text: string;
  readonly session_incarnation: string;
  readonly state: SharedOutboxState;
  readonly revision: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly request_id: string | null;
  readonly receipt: PromptReceipt | null;
  readonly edit_hold: string | null;
  /** The owner asked to cancel while an attempt was held. A refusal of that attempt cancels the reply. */
  readonly cancel_requested?: true;
  /** Edge admission/identity failures are not fabricated daemon receipts. */
  readonly error_code: string | null;
}
/** A rejected keyed body never reached dispatch, even though it has no daemon receipt. */
export function resendPredecessor(item: SharedOutboxItem): string | undefined {
  if (item.state !== "refused" || item.error_code === "request-id-conflict") return undefined;
  if (item.receipt?.outcome === "refused") return item.receipt.request_id;
  return !item.receipt && item.error_code === "keyed-prompt-unsupported" ? item.request_id ?? undefined : undefined;
}

export interface SharedOutboxSnapshot {
  readonly revision: number;
  readonly items: readonly SharedOutboxItem[];
  readonly compose_holds: readonly string[];
}
export interface OutboxAdmission {
  readonly expected_session_incarnation: string;
  readonly text: string;
}
export const SHARED_OUTBOX_MAX_TEXT_BYTES = 16 * 1024;
export const SHARED_OUTBOX_MAX_ITEMS = 256;
export const CLAUDE_COMPACTION_IN_PROGRESS = "claude-compaction-in-progress";
export const OUTBOX_COMPACTION_RETRY_EXHAUSTED = "outbox-compaction-retry-exhausted";
export const SHARED_OUTBOX_MAX_HOLDS = 16;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
export function validStoredOutboxText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
    && !/[\u0000-\u0009\u000b-\u001f\u007f]/.test(value);
}
export function validOutboxText(value: unknown): value is string {
  return validStoredOutboxText(value) && new TextEncoder().encode(value).length <= SHARED_OUTBOX_MAX_TEXT_BYTES;
}
/**
 * The one form agent-session v1.47.15 accepts on its agy shell route: "!", one space, the command.
 * Null when there is no command to run or the result is not valid reply text.
 */
export function normalizeShellReply(text: string): string | null {
  if (!isShellReply(text)) return null;
  const command = text.trimStart().slice(1).replace(/^ /, "");
  const reply = `! ${command}`;
  return command.trim() && validOutboxText(reply) ? reply : null;
}
function only(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}
export function normalizeOutboxAdmission(value: unknown): OutboxAdmission | null {
  const raw = record(value);
  return raw && only(raw, ["text", "expected_session_incarnation"])
    && isPromptIncarnation(raw.expected_session_incarnation) && validOutboxText(raw.text)
    ? { text: raw.text, expected_session_incarnation: raw.expected_session_incarnation } : null;
}

/** Only definitely refused replies can be discarded or explicitly retried. */
export interface RefusedOutboxAction {
  readonly resend_of?: string;
  readonly operation: "discard_refused" | "retry_refused";
  readonly expected_session_incarnation: string;
  readonly base_revision: number;
}
export function normalizeRefusedOutboxAction(value: unknown): RefusedOutboxAction | null {
  const raw = record(value);
  return raw && only(raw, ["operation", "expected_session_incarnation", "base_revision", "resend_of"])
    && (raw.resend_of === undefined || (raw.operation === "retry_refused" && isPromptRequestId(raw.resend_of)))
    && (raw.operation === "discard_refused" || raw.operation === "retry_refused")
    && isPromptIncarnation(raw.expected_session_incarnation)
    && Number.isSafeInteger(raw.base_revision) && Number(raw.base_revision) > 0
    ? { ...(raw.resend_of ? { resend_of: raw.resend_of } : {}), operation: raw.operation, expected_session_incarnation: raw.expected_session_incarnation, base_revision: Number(raw.base_revision) } : null;
}

/** The user accepts a possible duplicate of a reply that a settle attempt could not resolve. */
export interface UnconfirmedResendAction {
  readonly operation: "resend_unconfirmed";
  readonly resend_of: string;
  readonly confirm_duplicate: true;
  readonly expected_session_incarnation: string;
  readonly base_revision: number;
}
export function normalizeUnconfirmedResendAction(value: unknown): UnconfirmedResendAction | null {
  const raw = record(value);
  return raw && only(raw, ["operation", "resend_of", "confirm_duplicate", "expected_session_incarnation", "base_revision"])
    && raw.operation === "resend_unconfirmed" && raw.confirm_duplicate === true && isPromptRequestId(raw.resend_of)
    && isPromptIncarnation(raw.expected_session_incarnation)
    && Number.isSafeInteger(raw.base_revision) && Number(raw.base_revision) > 0
    ? { operation: "resend_unconfirmed", resend_of: raw.resend_of, confirm_duplicate: true,
      expected_session_incarnation: raw.expected_session_incarnation, base_revision: Number(raw.base_revision) } : null;
}

/** The owner retires a submitted reply whose delivery was never proven. */
export interface SubmittedOutboxAction {
  readonly operation: "retire_submitted";
  readonly expected_session_incarnation: string;
  readonly base_revision: number;
}
export function normalizeSubmittedOutboxAction(value: unknown): SubmittedOutboxAction | null {
  const raw = record(value);
  return raw && only(raw, ["operation", "expected_session_incarnation", "base_revision"])
    && raw.operation === "retire_submitted" && isPromptIncarnation(raw.expected_session_incarnation)
    && Number.isSafeInteger(raw.base_revision) && Number(raw.base_revision) > 0
    ? { operation: "retire_submitted", expected_session_incarnation: raw.expected_session_incarnation, base_revision: Number(raw.base_revision) } : null;
}

export type QueueOutboxAction =
  | { readonly operation: "hold" | "release_hold"; readonly expected_session_incarnation: string; readonly base_revision: number; readonly hold: string }
  | { readonly operation: "edit"; readonly expected_session_incarnation: string; readonly base_revision: number; readonly hold: string; readonly text: string }
  | { readonly operation: "cancel"; readonly expected_session_incarnation: string; readonly base_revision: number; readonly hold: string | null }
  | { readonly operation: "move_before"; readonly expected_session_incarnation: string; readonly base_revision: number; readonly queue_revision: number; readonly before_id: string | null };

export function normalizeQueueOutboxAction(value: unknown): QueueOutboxAction | null {
  const raw = record(value);
  if (!raw || !isPromptIncarnation(raw.expected_session_incarnation) || !Number.isSafeInteger(raw.base_revision) || Number(raw.base_revision) < 1) return null;
  const base = { expected_session_incarnation: raw.expected_session_incarnation, base_revision: Number(raw.base_revision) };
  const validHold = (input: unknown): input is string => typeof input === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(input);
  if ((raw.operation === "hold" || raw.operation === "release_hold") && only(raw, ["operation", "expected_session_incarnation", "base_revision", "hold"]) && validHold(raw.hold))
    return { ...base, operation: raw.operation, hold: raw.hold };
  if (raw.operation === "edit" && only(raw, ["operation", "expected_session_incarnation", "base_revision", "hold", "text"]) && validHold(raw.hold) && validOutboxText(raw.text))
    return { ...base, operation: "edit", hold: raw.hold, text: raw.text };
  if (raw.operation === "cancel" && only(raw, ["operation", "expected_session_incarnation", "base_revision", "hold"]) && (raw.hold === null || validHold(raw.hold)))
    return { ...base, operation: "cancel", hold: raw.hold };
  if (raw.operation === "move_before" && only(raw, ["operation", "expected_session_incarnation", "base_revision", "queue_revision", "before_id"])
    && Number.isSafeInteger(raw.queue_revision) && Number(raw.queue_revision) >= 0 && (raw.before_id === null || validHold(raw.before_id)))
    return { ...base, operation: "move_before", queue_revision: Number(raw.queue_revision), before_id: raw.before_id };
  return null;
}

export interface OutboxTransfer {
  readonly expected_session_incarnation: string;
  readonly items: readonly { readonly id: string; readonly text: string; readonly request_id: string | null }[];
}
export function normalizeOutboxTransfer(value: unknown): OutboxTransfer | null {
  const raw = record(value);
  if (!raw || !only(raw, ["expected_session_incarnation", "items"]) || !isPromptIncarnation(raw.expected_session_incarnation)
    || !Array.isArray(raw.items) || raw.items.length < 1) return null;
  const items: { id: string; text: string; request_id: string | null }[] = [];
  for (const value of raw.items) {
    const item = record(value);
    if (!item || !only(item, ["id", "text", "request_id"]) || !isPromptRequestId(item.id) || !validStoredOutboxText(item.text)
      || (item.request_id !== null && !isPromptRequestId(item.request_id))) return null;
    items.push({ id: item.id, text: item.text, request_id: item.request_id as string | null });
  }
  if (new Set(items.map(item => item.id)).size !== items.length
    || new Set(items.flatMap(item => item.request_id === null ? [] : [item.request_id])).size !== items.filter(item => item.request_id !== null).length) return null;
  return { expected_session_incarnation: raw.expected_session_incarnation, items };
}

export interface SharedQueueBlocker {
  readonly id: string;
  readonly kind: "hold" | "unconfirmed";
  readonly since: number;
  readonly revision: number;
  readonly own: boolean;
  readonly can_release: boolean;
}

export interface SharedQueueRetirement {
  readonly id: string;
  /** The sender's own reply this attempt belongs to; never sent for another sender's attempt. */
  readonly intent_id?: string;
  readonly since: number;
  readonly revision: number;
  readonly own: boolean;
}

export interface SharedQueueStatus {
  readonly blockers: readonly SharedQueueBlocker[];
  readonly retirements: readonly SharedQueueRetirement[];
}
