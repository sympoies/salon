import { AGY_SHELL_CAPABILITY, CODEX_SHELL_CAPABILITY, isOutboxProvider } from "@agent-console/shared/api";
import { extractUploadedFiles, imageUploadPaths, uploadedFilePaths, type OutgoingAttachment } from "./attachmentPaths.ts";
import { useEffect, useSyncExternalStore } from "react";
import { CLAUDE_COMPACTION_IN_PROGRESS, isShellReply, normalizeShellReply, resendPredecessor, SHARED_OUTBOX_MAX_TEXT_BYTES, validOutboxText, type RefusedOutboxAction, type SharedOutboxItem, type SharedOutboxSnapshot, type SharedQueueBlocker, type SharedQueueRetirement, type SharedQueueStatus } from "@agent-console/shared/shared-outbox";
import { listSessions, moveQueuedSharedOutbox, cancelQueuedSharedOutbox, settleSharedReply, readQueueStatus, releaseQueueBlocker, retireQueueAttempt, retireSubmittedSharedOutbox, transferSharedOutbox, actOnRefusedSharedOutbox, resendUnconfirmedSharedOutbox, admitSharedOutbox, readSharedOutbox, SharedOutboxRequestError, type SharedOutboxTarget } from "./api.ts";
import { apiBase, nativeConnectionConfigGeneration, nativePrincipalIsActive } from "./runtime.ts";
import { getPrincipalStorageNamespace } from "./storage.ts";
import { isLateCancel, provenByReceiptOnly, TRANSCRIPT_CLOCK_SKEW_MS, transcriptProof } from "./conversationOutbox.ts";
import type { HistoryMessage, Session } from "./types.ts";
import { isReadOnlySession } from "./readOnlySession.ts";
import { stripPasteWrappers } from "./pastedContent.ts";
import { sessionLabel } from "./format.ts";

export interface LocalSharedAdmission {
  readonly id: string;
  readonly text: string;
  readonly created_at: number;
  readonly attempted: boolean;
}
/** A reply taken back for editing. It leaves only with a send that contains it or an explicit discard, and never sends itself. */
export interface TakenBackReply {
  readonly id: string;
  readonly text: string;
  readonly attachments: readonly OutgoingAttachment[];
  /** The reply revision that the cancel names. An older read cannot decide this copy. */
  readonly revision: number;
  /** `pending` until the server confirms the cancel; `unconfirmed` when the server no longer has the reply. */
  readonly status: "pending" | "ready" | "unconfirmed";
}
export interface SharedClientTarget {
  readonly key: string;
  readonly namespace: string;
  readonly target: SharedOutboxTarget;
  readonly snapshot: SharedOutboxSnapshot;
  readonly admissions: readonly LocalSharedAdmission[];
  /** Local display metadata and raster blobs, never sent in server admissions. */
  readonly attachments?: Readonly<Record<string, readonly OutgoingAttachment[]>>;
  /** Original filenames by stored upload path. They outlive delivery, since a Claude transcript carries no name (#784). */
  readonly attachmentNames?: Readonly<Record<string, { readonly name: string; readonly createdAt: number; readonly intentId: string }>>;
  /** Recorded with the local intention, before any upload. Snapshots confer no ownership. */
  readonly localIntentIds?: readonly string[];
  /** Pre-ownership cached rows: preserve unresolved text without adopting new remote rows. */
  readonly unattributedIntentIds?: readonly string[];
  /** User-turn parts already observed for submitted rows; scoped by this target incarnation. */
  readonly submittedProofs?: Readonly<Record<string, string>>;
  /** Rows whose local echo the owner dismissed (#110). The server row is untouched. */
  readonly dismissedIds?: readonly string[];
  readonly takenBack?: readonly TakenBackReply[];
  /** Replies cached as waiting that a server with older state no longer has. Local only: never uploaded. */
  readonly missing?: readonly SharedOutboxItem[];
  /** The session as last listed. `current` means it still had this incarnation. */
  readonly listed?: {
    readonly title: string;
    readonly current: boolean;
    /** The replies already shown as not delivered when a list first lacked the session. Gone once it is listed again. */
    readonly told?: readonly string[];
    /** The outbox was read after that list. */
    readonly removed?: true;
  };
}
/** A reply that nothing confirmed. `pending` until the edge decides about the removed session. */
export interface LostReply {
  readonly target: SharedOutboxTarget;
  readonly id: string;
  readonly text: string;
  readonly title: string;
  readonly attachments: readonly OutgoingAttachment[];
  readonly outcome: "pending" | "not-delivered" | "unknown";
}
/** What this page knows from the last check of an unknown reply. Never stored, so a reload needs a new check. */
export interface UnknownRecovery {
  readonly running: boolean;
  /** The settle result code, or empty while running. */
  readonly code: string;
  /** The check ended without a result, so the user may accept a duplicate. */
  readonly sendAnyway: boolean;
  /** Why a confirmed resend was not accepted. */
  readonly error?: string;
}
/** What this page knows from the last Cancel of a queued reply. Never stored. */
interface QueuedCancel {
  readonly running: boolean;
  /** The attempt or revision the note describes, so a later state of the reply drops it. */
  readonly subject?: string;
  readonly note?: string;
}
const cancelSubject = (item: SharedOutboxItem) => item.request_id ?? `revision ${item.revision}`;
/** The daemon answered these checks without settling the reply. */
const INCONCLUSIVE_CHECKS: ReadonlySet<string> = new Set(["structured-prompt-outcome-unknown", "composer-not-empty",
  "prompt-receipt-not-found", "outbox-settle-unsupported"]);
/** How long after a reply's first attempt a user turn may still be that reply (#181). */
const REPLY_PROOF_WINDOW_MS = 10 * 60_000;
const MAX_ATTACHMENT_NAMES = 64;
const ATTACHMENT_NAME_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const emptySnapshot: SharedOutboxSnapshot = { revision: 0, items: [], compose_holds: [] };
/** Attachment-only input is identified by its exact owned document paths and image count. */
function attachmentReplyKey(text: string, owner: string, opaqueImages = 0): string | undefined {
  const { text: remainder, files } = extractUploadedFiles(text, owner);
  const paths = files.map(file => file.path);
  const images = imageUploadPaths(paths);
  const documentPaths = [...new Set(paths.filter(path => !images.includes(path)))].sort();
  const imageCount = opaqueImages || images.length;
  if (!documentPaths.length || !imageCount) return undefined;
  if (opaqueImages) {
    const labels = /\[Image #\d+\]/g;
    if (images.length || remainder.match(labels)?.length !== opaqueImages || remainder.replace(labels, "").trim()) return undefined;
  } else if (remainder.trim()) return undefined;
  return JSON.stringify([documentPaths, imageCount]);
}
function migrateAttachmentNames(row: SharedClientTarget): SharedClientTarget {
  const names = row.attachmentNames as Readonly<Record<string, unknown>> | undefined;
  if (!names) return row;
  const now = Date.now();
  let changed = false;
  const migrated: Record<string, { name: string; createdAt: number; intentId: string }> = {};
  for (const [path, value] of Object.entries(names)) {
    if (typeof value === "string") {
      const intentId = Object.entries(row.attachments ?? {}).find(([, files]) => files.some(file => file.path === path))?.[0]
        ?? row.snapshot.items.find(item => uploadedFilePaths(item.text, row.target.id).includes(path))?.id ?? "";
      migrated[path] = { name: value, createdAt: now, intentId };
      changed = true;
    } else if (value !== null && typeof value === "object" && !Array.isArray(value)
      && typeof (value as { name?: unknown }).name === "string"
      && typeof (value as { createdAt?: unknown }).createdAt === "number"
      && typeof (value as { intentId?: unknown }).intentId === "string") {
      migrated[path] = value as { name: string; createdAt: number; intentId: string };
    } else {
      changed = true;
    }
  }
  return changed ? { ...row, attachmentNames: migrated } : row;
}
function ownership(row: SharedClientTarget) {
  const localIntentIds = [...new Set([...(row.localIntentIds ?? []), ...row.admissions.map(item => item.id)])];
  const unattributedIntentIds = row.unattributedIntentIds ?? (row.localIntentIds === undefined
    ? row.snapshot.items.filter(item => !localIntentIds.includes(item.id)).map(item => item.id) : []);
  return { localIntentIds, unattributedIntentIds };
}
/** A scoped admission or a linked resend gets its own server intent. */
function associateIntent(row: SharedClientTarget, previous: string, next: string): SharedClientTarget {
  if (previous === next) return row;
  return { ...row,
    localIntentIds: [...new Set([...(row.localIntentIds ?? []), next])],
    attachments: Object.fromEntries(Object.entries(row.attachments ?? {}).map(([id, files]) => [id === previous ? next : id, files])),
    attachmentNames: Object.fromEntries(Object.entries(row.attachmentNames ?? {})
      .map(([path, value]) => [path, value.intentId === previous ? { ...value, intentId: next } : value])) };
}
/** The cached snapshot decides each copy whose cancel is not confirmed. A reply that may have been sent keeps no copy. */
function reconcileTakenBack(row: SharedClientTarget, newer: boolean): SharedClientTarget {
  if (!row.takenBack?.length) return row;
  return { ...row, takenBack: row.takenBack.flatMap((copy): TakenBackReply[] => {
    if (copy.status === "ready") return [copy];
    const item = row.snapshot.items.find(other => other.id === copy.id);
    if (!item) return !newer ? [copy] : row.missing?.some(other => other.id === copy.id) ? [] : [{ ...copy, status: "unconfirmed" }];
    // At the same revision a held attempt has not seen the request yet.
    if (item.revision < copy.revision || (item.revision === copy.revision && item.state === "sending")) return [copy];
    if (item.cancel_requested && (item.state === "sending" || item.state === "unknown")) return [{ ...copy, status: "pending" }];
    if (item.request_id !== null) return [];
    return item.state === "cancelled" ? [{ ...copy, status: "ready" }] : item.state === "queued" ? [{ ...copy, status: "pending" }] : [];
  }) };
}
/** Replace the cached snapshot. `newer` also retires local records of rows it no longer holds. */
function adopt(row: SharedClientTarget, snapshot: SharedOutboxSnapshot, newer: boolean): SharedClientTarget {
  // Recover ownership even if the response to Resend was lost.
  for (const successor of snapshot.items) {
    if (!successor.resend_of || row.localIntentIds?.includes(successor.id)) continue;
    const previous = row.snapshot.items.find(item => resendPredecessor(item) === successor.resend_of
      || (item.state === "unknown" && item.request_id === successor.resend_of));
    if (previous && row.localIntentIds?.includes(previous.id)) row = associateIntent(row, previous.id, successor.id);
  }
  const missing = row.missing?.filter(item => !snapshot.items.some(other => other.id === item.id));
  const kept = (id: string) => row.admissions.some(item => item.id === id) || Boolean(missing?.some(item => item.id === id));
  // The conversation showed these refusals. The edge cancels them after a removal, which is not news.
  const shown = row.snapshot.items.filter(item => item.state === "refused" && (row.listed?.told?.includes(item.id) ?? true)
    && snapshot.items.some(other => other.id === item.id && other.state === "cancelled")).map(item => item.id);
  return reconcileTakenBack({ ...row, snapshot, missing,
    localIntentIds: newer
      ? row.localIntentIds!.filter(id => kept(id) || snapshot.items.some(item => item.id === id)) : row.localIntentIds,
    unattributedIntentIds: newer
      ? row.unattributedIntentIds!.filter(id => kept(id) || snapshot.items.some(item => item.id === id)) : row.unattributedIntentIds,
    admissions: row.admissions.filter(admission => !snapshot.items.some(item => item.id === admission.id)),
    attachments: newer
      ? Object.fromEntries(Object.entries(row.attachments ?? {}).filter(([id]) =>
        kept(id) || snapshot.items.some(item => item.id === id && item.state !== "cancelled" && item.state !== "command_dispatched"))) : row.attachments,
    submittedProofs: Object.fromEntries(Object.entries(row.submittedProofs ?? {}).filter(([id]) => snapshot.items.some(item => item.id === id) || row.admissions.some(item => item.id === id))),
    dismissedIds: [...(row.dismissedIds ?? []), ...shown].filter(id => snapshot.items.some(item => item.id === id)) }, newer);
}
function withoutTakenBack(row: SharedClientTarget, ids: readonly string[]): SharedClientTarget {
  return row.takenBack?.some(copy => ids.includes(copy.id)) ? { ...row, takenBack: row.takenBack.filter(copy => !ids.includes(copy.id)) } : row;
}
const listing = (session: Session, incarnation: string) =>
  ({ title: sessionLabel(session), current: session.session_incarnation === incarnation });
const databases = new WeakMap<IDBFactory, Promise<IDBDatabase>>();
function database(factory: IDBFactory | undefined): Promise<IDBDatabase> {
  if (!factory) return Promise.reject(new Error("Durable storage is unavailable. Your draft has been kept."));
  const existing = databases.get(factory);
  if (existing) return existing;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("agent-console-shared-admissions", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("targets", { keyPath: "key" }).createIndex("namespace", "namespace");
    request.onsuccess = () => resolve(request.result);
    request.onerror = request.onblocked = () => reject(new Error("Could not open shared reply storage. Your draft has been kept."));
  });
  databases.set(factory, opening);
  return opening;
}
export function sharedOutboxNamespace(): string {
  return JSON.stringify([apiBase() || (typeof window === "undefined" ? "" : window.location.origin), getPrincipalStorageNamespace()]);
}
type ReplySession = Pick<Session, "machine" | "id" | "agent" | "provider_resume" | "session_incarnation" | "capabilities">;

export function sharedOutboxTarget(session: ReplySession): SharedOutboxTarget {
  if (!session.session_incarnation) throw new Error("This session cannot confirm a safe reply target.");
  return { machine: session.machine, id: session.id, incarnation: session.session_incarnation };
}
export function usesSharedOutbox(session: ReplySession): boolean {
  return isOutboxProvider(replyProvider(session)) && Boolean(session.session_incarnation);
}
const replyProvider = (session: ReplySession) => session.provider_resume?.provider ?? session.agent;
function errorText(error: unknown): string {
  if (error instanceof SharedOutboxRequestError) {
    if (error.code === "outbox-principal-changed") return "Account changed. Sign in to the original account to reconcile this reply.";
    if (error.status === 401 || error.status === 403) return "Access changed. Sign in again to reconcile this reply.";
    if (error.code === "outbox-durability-unavailable") return "Shared replies are unavailable on this server. Your local text is kept.";
    if (error.code === "outbox-maintenance") return "The server is in maintenance. Your text is kept. Try again shortly.";
    if (error.code === "outbox-session-changed") return "This session restarted. The original reply has not been confirmed.";
    if (error.code === "outbox-retirement-capacity") return "The server has reached its limit for retired attempts. This reply is still in the queue history.";
    if (error.status === 507) return "The server reply queue is full. Your local text is kept.";
    if (error.code === "outbox-lifecycle-pending") return "This session is being stopped, archived or deleted. Try again after that finishes.";
    if (error.code === "outbox-not-refused") return "The server has no proof that this reply was not delivered, so it was not sent again.";
    if (error.code === "outbox-provider-unsupported") return "The session's current provider does not support replies.";
    if (error.code === "outbox-revision-conflict") return "The reply changed on the server. Refresh before taking another action.";
    if (error.status === 409) return "The server did not accept this action. Your text is kept.";
  }
  return "Sync unconfirmed. Your text is kept; reconnect to check the same reply.";
}

/** This browser only uploads intentions. Provider dispatch belongs to the edge. */
export class SharedOutboxClient {
  readonly namespace: string;
  readonly ready: Promise<void>;
  private readonly generation = nativeConnectionConfigGeneration();
  private readonly db: Promise<IDBDatabase>;
  private rows = new Map<string, SharedClientTarget>();
  private errors = new Map<string, string>();
  /** Why the server refused the last Resend or Discard. It applies while the reply keeps that revision. */
  private refusals = new Map<string, { readonly id: string; readonly revision: number; readonly text: string }>();
  private queueStatuses = new Map<string, SharedQueueStatus>();
  private blockerErrors = new Set<string>();
  private recoveries = new Map<string, UnknownRecovery>();
  private moving = new Set<string>();
  private cancels = new Map<string, QueuedCancel>();
  private listeners = new Set<() => void>();
  private version = 0;
  private loaded = false;
  private working = new Map<string, Promise<void>>();
  private watched = new Map<string, { target: SharedOutboxTarget; count: number }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private users = 0;
  private stopped = false;
  private currentSessions: readonly Session[] | undefined;
  constructor(namespace = sharedOutboxNamespace(), factory = globalThis.indexedDB) {
    this.namespace = namespace;
    this.db = database(factory);
    this.ready = this.reload().catch(() => { this.changed(); });
  }
  /** Targets whose last synced read was older than the cache. */
  private readonly behind = new Set<string>();
  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  readonly snapshot = () => this.version;
  private changed() { this.version++; for (const listener of this.listeners) listener(); }
  private active(): boolean {
    return !this.stopped && this.namespace === sharedOutboxNamespace() && this.generation === nativeConnectionConfigGeneration() && nativePrincipalIsActive();
  }
  private requireActive() { if (!this.active()) throw new Error("Connection or account changed. Return to the original account to reconcile this reply."); }
  private key(target: SharedOutboxTarget) { return JSON.stringify([this.namespace, target.machine, target.id, target.incarnation]); }
  private initial(target: SharedOutboxTarget): SharedClientTarget {
    const session = this.currentSessions?.find(session => session.machine === target.machine && session.id === target.id);
    return { key: this.key(target), namespace: this.namespace, target, snapshot: emptySnapshot, admissions: [], localIntentIds: [], unattributedIntentIds: [],
      ...(session ? { listed: listing(session, target.incarnation) } : {}) };
  }
  state(target: SharedOutboxTarget): SharedClientTarget { return this.rows.get(this.key(target)) ?? this.initial(target); }
  error(target: SharedOutboxTarget): string | undefined {
    const refusal = this.refusals.get(this.key(target));
    return this.errors.get(this.key(target)) ?? (refusal && this.state(target).snapshot.items
      .some(item => item.id === refusal.id && item.revision === refusal.revision) ? refusal.text : undefined);
  }
  blockers(target: SharedOutboxTarget): readonly SharedQueueBlocker[] { return this.queueStatuses.get(this.key(target))?.blockers ?? []; }
  retirements(target: SharedOutboxTarget): readonly SharedQueueRetirement[] { return this.queueStatuses.get(this.key(target))?.retirements ?? []; }
  blockerError(target: SharedOutboxTarget): boolean { return this.blockerErrors.has(this.key(target)); }
  targets(session: Session): readonly SharedClientTarget[] {
    return [...this.rows.values()].filter(row => row.target.machine === session.machine && row.target.id === session.id);
  }
  /** A managed upload path identifies the sending row even when standalone History has no live session. */
  attachmentName(session: { readonly machine: string; readonly id?: string; readonly session_incarnation?: string }, path: string | undefined, turnId?: string): string | undefined {
    if (path === undefined && (session.id === undefined || turnId === undefined)) return undefined;
    for (const row of this.rows.values()) {
      const incarnation = session.session_incarnation ?? this.currentSessions?.find(candidate =>
        candidate.machine === row.target.machine && candidate.id === row.target.id)?.session_incarnation;
      if (row.target.machine !== session.machine || (session.id !== undefined && row.target.id !== session.id)
        || (incarnation && row.target.incarnation && row.target.incarnation !== incarnation) || !row.attachmentNames) continue;
      const nameFor = (key: string) => {
        const entry = row.attachmentNames?.[key];
        return entry && typeof entry === "object" && Date.now() - entry.createdAt < ATTACHMENT_NAME_MAX_AGE_MS ? entry.name : undefined;
      };
      if (path !== undefined) {
        const name = nameFor(path);
        if (name !== undefined) return name;
        continue;
      }
      if (!row.submittedProofs) continue;
      const replies = row.snapshot.items.filter(item => row.submittedProofs![item.id] === turnId);
      if (replies.length !== 1) continue;
      const paths = imageUploadPaths(uploadedFilePaths(replies[0]!.text, row.target.id));
      const name = paths.length === 1 ? nameFor(paths[0]!) : undefined;
      if (name !== undefined) return name;
    }
    return undefined;
  }
  outgoingItems(row: SharedClientTarget): readonly SharedOutboxItem[] {
    const { localIntentIds, unattributedIntentIds } = ownership(row);
    return row.snapshot.items.filter(item => localIntentIds.includes(item.id)
      || (unattributedIntentIds.includes(item.id) && item.state !== "submitted"));
  }
  /** Allow local dismissal when the delivery outcome is unknown, or of the late-cancel note once the transcript has the text. */
  canDismiss(row: SharedClientTarget, item: SharedOutboxItem): boolean {
    return (item.state === "unknown" || (isLateCancel(item) && Object.hasOwn(row.submittedProofs ?? {}, item.id)))
      && !row.dismissedIds?.includes(item.id);
  }
  isDismissed(row: SharedClientTarget, item: SharedOutboxItem): boolean { return Boolean(row.dismissedIds?.includes(item.id)); }
  /** Hide this device's echo of a reply. Never sends, cancels or edits the server row. */
  async dismiss(target: SharedOutboxTarget, id: string): Promise<boolean> {
    let dismissed = false;
    await this.update(target, row => {
      const item = row.snapshot.items.find(candidate => candidate.id === id);
      if (!item || !this.canDismiss(row, item)) return row;
      dismissed = true;
      return { ...row, dismissedIds: [...(row.dismissedIds ?? []), id],
        attachments: Object.fromEntries(Object.entries(row.attachments ?? {}).filter(([key]) => key !== id)),
        attachmentNames: Object.fromEntries(Object.entries(row.attachmentNames ?? {}).filter(([, value]) => value.intentId !== id)) };
    });
    return dismissed;
  }
  /** Only a delivered reply may hand its echo to an unbound transcript turn.
   * Incoming mail can contain the same text as an outstanding user reply. */
  submittedProof(session: ReplySession, row: SharedClientTarget, messages: readonly HistoryMessage[], ambiguous?: Set<string>): Readonly<Record<string, string>> {
    const settled = row.submittedProofs ?? {};
    const outgoing = this.outgoingItems(row).filter(item => !Object.hasOwn(settled, item.id) && !provenByReceiptOnly(session, item));
    const matches = new Map<string, string>();
    for (const message of messages) {
      const binding = message.prompt_request;
      if (message.role !== "user" || message.row_class || !binding
        || binding.session_id !== row.target.id || binding.session_incarnation !== row.target.incarnation) continue;
      const item = outgoing.find(item => item.session_incarnation === binding.session_incarnation
        && (binding.outbox_intent_id ? item.id === binding.outbox_intent_id : item.request_id === binding.request_id)
        && (item.request_id === null || item.request_id === binding.request_id));
      const admission = binding.outbox_intent_id && !row.snapshot.items.some(item => item.id === binding.outbox_intent_id)
        && row.admissions.find(item => item.id === binding.outbox_intent_id);
      const id = item?.id ?? (admission ? admission.id : undefined);
      if (id && !Object.hasOwn(settled, id)) matches.set(id, message.id);
    }
    const attachmentReplies = new Map<string, SharedOutboxItem[]>();
    for (const item of outgoing) {
      if (matches.has(item.id) || (item.state !== "submitted" && item.state !== "unknown")) continue;
      const key = attachmentReplyKey(item.text, row.target.id);
      if (key !== undefined) {
        const replies = attachmentReplies.get(key) ?? [];
        replies.push(item);
        attachmentReplies.set(key, replies);
      }
    }
    const usedTurns = new Set(Object.values(settled).map(proof => proof.split("\u0000", 1)[0]));
    // A bound row cannot prove a different request by equal text or image count.
    const unbound = messages.filter(message => {
      if (message.prompt_request) return false;
      const images = message.images;
      if (!attachmentReplies.size || message.role !== "user" || message.row_class || !images?.length
        || images.some(image => image.origin !== "user_attachment")) return true;
      // Claude can regroup opaque image markers around the quoted documents.
      const key = attachmentReplyKey(stripPasteWrappers(message.text), row.target.id, images.length);
      const at = Date.parse(message.timestamp ?? "");
      const candidates = key === undefined ? [] : (attachmentReplies.get(key) ?? []).filter(item =>
        !matches.has(item.id) && item.created_at <= at
        && (item.state === "submitted" || at <= item.created_at + REPLY_PROOF_WINDOW_MS));
      if (!candidates.length) return true;
      if (candidates.length > 1) for (const candidate of candidates) ambiguous?.add(candidate.id);
      if (candidates.length === 1 && candidates[0]!.state === "submitted" && !usedTurns.has(message.id)) {
        matches.set(candidates[0]!.id, message.id);
        usedTurns.add(message.id);
      }
      // Keep the positional matcher from claiming a turn that is ambiguous.
      return false;
    });
    const submitted = outgoing.filter(item => item.state === "submitted" && !matches.has(item.id));
    for (const [id, proof] of transcriptProof(submitted.map(item => ({ id: item.id, text: item.text,
      incarnation: item.session_incarnation, requestId: item.request_id!, state: "delivered" as const, attemptedAt: item.created_at })),
      unbound, [...Object.values(settled), ...matches.values()])) matches.set(id, proof);
    return matches.size ? { ...settled, ...Object.fromEntries(matches) } : settled;
  }
  /** Use the same live and persisted matches as the outgoing bubbles. */
  composerNoticeIds(machine: string, id: string, messages: readonly HistoryMessage[]): Set<string> {
    const session = this.currentSessions?.find(candidate => candidate.machine === machine && candidate.id === id);
    if (!session?.session_incarnation) return new Set();
    const row = this.state(sharedOutboxTarget(session));
    const proof = this.submittedProof(session, row, messages);
    return new Set(this.outgoingItems(row).flatMap(item =>
      item.state === "submitted" && proof[item.id] ? [proof[item.id]!] : []));
  }
  async confirmSubmitted(session: ReplySession, target: SharedOutboxTarget, messages: readonly HistoryMessage[]): Promise<void> {
    const row = this.state(target), proof = this.submittedProof(session, row, messages);
    if (Object.keys(proof).length === Object.keys(row.submittedProofs ?? {}).length) return;
    // Merge under the journal transaction, so another pane/tab cannot undo a
    // handover or spend the same transcript part on two identical replies.
    await this.update(target, current => {
      const submittedProofs = this.submittedProof(session, current, messages);
      return { ...current, submittedProofs,
        attachments: Object.fromEntries(Object.entries(current.attachments ?? {}).filter(([id]) => !Object.hasOwn(submittedProofs, id))) };
    });
  }
  private unconfirmed(row: SharedClientTarget): readonly LostReply[] {
    const reply = ({ id, text }: { readonly id: string; readonly text: string }, outcome: LostReply["outcome"]): LostReply =>
      ({ target: row.target, id, text, title: row.listed?.title ?? row.target.id, attachments: row.attachments?.[id] ?? [], outcome });
    return [
      ...this.outgoingItems(row).filter(item => !item.cancel_requested && !this.isDismissed(row, item)
        && !row.listed?.told?.includes(item.id) && !Object.hasOwn(row.submittedProofs ?? {}, item.id)).flatMap(item => {
        switch (item.state) {
          case "queued": return [reply(item, "pending")];
          // The deletion also removes the receipt of an attempt that the daemon still held, so the edge never decides it.
          case "sending": return [reply(item, item.receipt?.outcome === "pending" ? "unknown" : "pending")];
          case "unknown": return [reply(item, "unknown")];
          case "refused": return [reply(item, "not-delivered")];
          // The edge uses this code only when it cancels the reply itself. A restart also does that, before any removal.
          case "cancelled": return item.error_code === "outbox-session-changed" && row.listed?.current ? [reply(item, "not-delivered")] : [];
          default: return [];
        }
      }),
      ...row.admissions.map(item => reply(item, item.attempted ? "unknown" : "not-delivered")),
      ...(row.missing ?? []).map(item => reply(item, "unknown")),
    ];
  }
  private countRows(count: (row: SharedClientTarget) => number): number | null {
    if (!this.loaded) return null;
    let total = 0;
    for (const row of this.rows.values()) total += count(row);
    return total;
  }
  /** This device's replies without a confirmed result, over all targets. `null` before the first successful read. */
  unresolvedCount(): number | null { return this.countRows(row => this.unconfirmed(row).length); }
  /** Replies taken back for editing, over all targets. `null` before the first successful read. */
  takenBackCount(): number | null { return this.countRows(row => row.takenBack?.length ?? 0); }
  /** This device's replies that were not confirmed before their session left the session list. */
  lostReplies(): readonly LostReply[] {
    return [...this.rows.values()].filter(row => row.listed?.removed)
      .flatMap(row => this.unconfirmed(row)).filter(reply => reply.outcome !== "pending");
  }
  async dismissLost(target: SharedOutboxTarget, id: string): Promise<void> {
    await this.update(target, row => ({ ...row, dismissedIds: [...(row.dismissedIds ?? []), id],
      admissions: row.admissions.filter(item => item.id !== id), missing: row.missing?.filter(item => item.id !== id) }));
  }
  /**
   * Compare each reply target with a session list. Only `machines` answered it, so other hosts prove nothing.
   * A session must have been listed before: a list requested before its creation also lacks it.
   */
  async observeList(sessions: readonly Session[], machines: ReadonlySet<string>): Promise<void> {
    // A round during the reads below must not upload to a session that this list lacks.
    this.observe(sessions);
    const key = (machine: string, id: string) => JSON.stringify([machine, id]);
    const live = new Map(sessions.map(session => [key(session.machine, session.id), session]));
    await this.ready;
    for (const row of [...this.rows.values()]) {
      const { machine, id, incarnation } = row.target;
      if (!this.active() || !machines.has(machine)) continue;
      const session = live.get(key(machine, id));
      if (session) {
        const listed = listing(session, incarnation);
        if (row.listed?.title === listed.title && row.listed.current === listed.current && !row.listed.told) continue;
        await this.update(row.target, current => ({ ...current, listed })).catch(() => {});
      } else if (row.listed && !row.listed.removed && this.unconfirmed(row).length) {
        const told = row.snapshot.items.filter(item => item.state === "refused").map(item => item.id);
        try {
          // Later lists and other reads can already hold a new refusal, so only the first list decides what was shown.
          await this.update(row.target, current => ({ ...current,
            listed: current.listed && { ...current.listed, told: current.listed.told ?? told } }));
          // The cache can predate the outcome. After a failed read, the next list tries again.
          // Without `told`, the session was listed again meanwhile.
          await this.acceptSnapshot(row.target, await readSharedOutbox(row.target), current => ({ ...current,
            listed: current.listed?.told ? { ...current.listed, removed: true } : current.listed }));
        } catch { /* Not reported yet. */ }
      }
    }
  }
  /** Read-only recovery of text left by the retired editor. Never replay it. */
  retainedEdits(session: Session): readonly { id: string; text: string }[] {
    return this.targets(session).flatMap(row => {
      const legacy = row as SharedClientTarget & { mutation?: { id?: unknown; body?: { operation?: unknown; text?: unknown } } };
      const pending = legacy.mutation;
      if (typeof pending?.id !== "string" || pending.body?.operation !== "save_edit" || !validOutboxText(pending.body.text)
        || row.snapshot.items.some(item => item.id === pending.id && item.text === pending.body?.text)) return [];
      return [{ id: `${row.key}:${pending.id}`, text: pending.body.text }];
    });
  }
  private async reload(): Promise<void> {
    const db = await this.db;
    const rows = await new Promise<SharedClientTarget[]>((resolve, reject) => {
      const tx = db.transaction("targets", "readwrite"), store = tx.objectStore("targets");
      const request = store.index("namespace").getAll(this.namespace);
      let migrated: SharedClientTarget[] = [];
      request.onsuccess = () => { migrated = request.result.map((row: SharedClientTarget) => {
        const next = migrateAttachmentNames(row);
        if (next !== row) store.put(next);
        return next;
      }); };
      tx.oncomplete = () => resolve(migrated);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
    if (!this.active()) return;
    this.rows = new Map(rows.map(row => [row.key, row])); this.loaded = true; this.changed();
  }
  private async update(target: SharedOutboxTarget, change: (row: SharedClientTarget) => SharedClientTarget): Promise<SharedClientTarget> {
    const value = await this.commit(target, change);
    this.requireActive(); this.rows.set(value.key, value); this.changed(); return value;
  }
  private async commit(target: SharedOutboxTarget, change: (row: SharedClientTarget) => SharedClientTarget): Promise<SharedClientTarget> {
    this.requireActive();
    const db = await this.db;
    this.requireActive();
    const value = await new Promise<SharedClientTarget>((resolve, reject) => {
      const tx = db.transaction("targets", "readwrite"), store = tx.objectStore("targets");
      const request = store.get(this.key(target)); let next: SharedClientTarget;
      request.onsuccess = () => {
        try {
          this.requireActive();
          const current = migrateAttachmentNames(request.result ?? this.initial(target));
          next = change({ ...current, ...ownership(current) }); store.put(next);
        }
        catch (error) { tx.abort(); reject(error); }
      };
      tx.oncomplete = () => resolve(next);
      tx.onerror = tx.onabort = () => reject(new Error("Could not save shared reply state. Your draft has been kept."));
    });
    return value;
  }
  private async acceptSnapshot(target: SharedOutboxTarget, snapshot: SharedOutboxSnapshot,
    before = (row: SharedClientTarget): SharedClientTarget => row) {
    // PUT can acknowledge an item before the local snapshot revision advances.
    // An equal-revision delayed read cannot revoke that known ownership.
    const row = await this.update(target, current => {
      const row = before(current);
      return snapshot.revision < row.snapshot.revision ? row : adopt(row, snapshot, snapshot.revision > row.snapshot.revision);
    });
    if (snapshot.revision >= row.snapshot.revision) this.behind.delete(this.key(target));
    return row;
  }
  /**
   * A second consecutive lower revision means the server's state moved back, for
   * example after a restore, rather than one delayed read. Follow the server, and
   * keep each waiting reply it lacks where the owner can see and discard it.
   */
  private async acceptRegression(target: SharedOutboxTarget, snapshot: SharedOutboxSnapshot) {
    return this.update(target, row => {
      if (snapshot.revision >= row.snapshot.revision) return adopt(row, snapshot, snapshot.revision > row.snapshot.revision);
      const lost = this.outgoingItems(row).filter(item => (item.state === "queued" || item.state === "sending")
        && !Object.hasOwn(row.submittedProofs ?? {}, item.id) && !snapshot.items.some(other => other.id === item.id));
      return adopt({ ...row, missing: [...(row.missing ?? []), ...lost] }, snapshot, true);
    });
  }
  /** Forget a reply the server does not have. Nothing is sent or changed on the server. */
  async discardMissing(target: SharedOutboxTarget, id: string): Promise<void> {
    await this.update(target, row => ({ ...row, missing: row.missing?.filter(item => item.id !== id),
      attachments: Object.fromEntries(Object.entries(row.attachments ?? {}).filter(([key]) => key !== id)),
      attachmentNames: Object.fromEntries(Object.entries(row.attachmentNames ?? {}).filter(([, value]) => value.intentId !== id)) }));
  }
  /** `takenBack` names the taken-back replies this text contains; their copies go once the text is saved. */
  async enqueue(session: ReplySession, text: string, attachments: readonly OutgoingAttachment[] = [], takenBack: readonly string[] = []): Promise<string> {
    this.requireActive();
    text = text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
    if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text)) throw new Error("The reply contains unsupported control characters. Your draft has been kept.");
    if (new TextEncoder().encode(text).length > SHARED_OUTBOX_MAX_TEXT_BYTES) throw new Error("The reply exceeds the 16 KiB limit. Your draft has been kept.");
    if (!usesSharedOutbox(session) || !validOutboxText(text)) throw new Error("This reply cannot be queued. Keep the draft and check the target and text.");
    const provider = replyProvider(session);
    // The composer puts attachment paths before the typed text.
    const shellReply = provider !== "claude" && isShellReply(attachments.length ? extractUploadedFiles(text, session.id).text : text);
    if (provider === "codex" && shellReply && !session.capabilities?.includes(CODEX_SHELL_CAPABILITY)) {
      const fresh = attachments.length ? null : await listSessions([session.machine]).catch(() => null);
      this.requireActive();
      if (!fresh?.ok || !fresh.machines.some(machine => machine.name === session.machine && machine.ok)
        || !fresh.sessions.some(row => row.machine === session.machine && row.id === session.id
          && row.session_incarnation === session.session_incarnation && replyProvider(row) === "codex"
          && row.status === "running" && row.capabilities?.includes(CODEX_SHELL_CAPABILITY))) {
        throw new Error("Codex cannot run shell commands from a reply. Shell commands are available in the terminal view. Your draft was kept.");
      }
    }
    if (attachments.length && (provider === "agy" || shellReply)) throw new Error("Remove attachments before sending this reply.");
    if (provider === "agy" && shellReply && !session.capabilities?.includes(AGY_SHELL_CAPABILITY)) {
      throw new Error("Antigravity cannot run shell commands in this conversation. Your draft was kept.");
    }
    if (shellReply) {
      const shell = normalizeShellReply(text);
      if (shell === null) throw new Error("This shell command is empty or too long. Your draft was kept.");
      text = shell;
    }
    const target = sharedOutboxTarget(session), id = crypto.randomUUID();
    const paths = uploadedFilePaths(text, session.id);
    const attached = attachments.filter(file => paths.includes(file.path));
    const saved = await this.commit(target, row => {
      if (row.admissions.length >= 256) throw new Error("This device's reply queue is full. Your draft has been kept.");
      const names = attached.flatMap(file => file.original_name ? [[file.path, { name: file.original_name, createdAt: Date.now(), intentId: id }] as const] : []);
      return { ...withoutTakenBack(row, takenBack), attachments: { ...row.attachments, ...(attached.length ? { [id]: attached } : {}) },
        attachmentNames: Object.fromEntries([...Object.entries(row.attachmentNames ?? {}).filter(([, value]) => typeof value === "object" && Date.now() - value.createdAt < ATTACHMENT_NAME_MAX_AGE_MS), ...names].slice(-MAX_ATTACHMENT_NAMES)), localIntentIds: [...row.localIntentIds!, id],
        admissions: [...row.admissions, { id, text, created_at: Date.now(), attempted: false }] };
    });
    // Once committed the intent is owned by the journal under this id. Rejecting
    // now, or hiding it until a reload, would invite a second intent (#181). This
    // client's rows stay in its own namespace; an inactive one neither notifies nor syncs.
    this.rows.set(saved.key, saved);
    if (!this.active()) return id;
    this.changed();
    // A copy from before a restart belongs to the earlier incarnation's row.
    for (const row of this.rows.values()) if (row.target.machine === session.machine && row.target.id === session.id
      && row.takenBack?.some(copy => takenBack.includes(copy.id)))
      void this.update(row.target, current => withoutTakenBack(current, takenBack)).catch(() => {});
    void this.sync(target).then(() => this.sync(target)); return id;
  }
  /** Transfer one durable local batch; the server confirms before local removal. */
  async transferAdmissions(session: Session, items: readonly { id: string; text: string; request_id: string | null }[]): Promise<void> {
    this.requireActive();
    if (!usesSharedOutbox(session)) throw new Error("The local replies cannot be transferred yet.");
    const target = sharedOutboxTarget(session);
    await transferSharedOutbox(target, items); this.requireActive();
    const saved = await this.commit(target, row => ({ ...row,
      localIntentIds: [...new Set([...(row.localIntentIds ?? []), ...items.map(item => item.id)])] }));
    this.requireActive(); this.rows.set(saved.key, saved); this.changed();
    void this.sync(target);
  }
  async actOnRefused(session: Session, target: SharedOutboxTarget, item: SharedOutboxItem,
    operation: RefusedOutboxAction["operation"]): Promise<void> {
    const key = this.key(target);
    this.refusals.delete(key);
    try {
      this.requireActive();
      if (item.state !== "refused" || target.machine !== session.machine || target.id !== session.id
        || (operation === "retry_refused" && target.incarnation !== session.session_incarnation)) {
        throw new SharedOutboxRequestError(409, "outbox-session-changed");
      }
      // Server revision CAS arbitrates concurrent viewers and repeated clicks.
      // Never persist/replay a mutation whose acknowledgement may be lost.
      const result = await actOnRefusedSharedOutbox(target, item, operation); this.requireActive();
      if (result.id !== item.id) await this.update(target, row => associateIntent(row, item.id, result.id));
      await this.working.get(key)?.catch(() => {});
      await this.sync(target);
    } catch (error) {
      if (!this.active()) return;
      if (!(error instanceof SharedOutboxRequestError && error.status === 409)) { this.errors.set(key, errorText(error)); this.changed(); return; }
      // The reply itself shows a changed state. An unchanged reply needs the reason.
      this.refusals.set(key, { id: item.id, revision: item.revision, text: errorText(error) });
      await this.working.get(key)?.catch(() => {});
      await this.sync(target);
      this.changed();
    }
  }
  private cancelKey(target: SharedOutboxTarget, id: string) { return JSON.stringify([this.key(target), id]); }
  cancelRunning(target: SharedOutboxTarget, id: string): boolean { return this.cancels.get(this.cancelKey(target, id))?.running === true; }
  /** Why the last Cancel did not take the reply back, while the reply is still as that Cancel left it. */
  cancelNote(target: SharedOutboxTarget, item: SharedOutboxItem): string | undefined {
    // The edge keeps this request, so the note survives a reload.
    if (item.cancel_requested) switch (item.state) {
      case "sending": return this.state(target).takenBack?.some(copy => copy.id === item.id)
        ? "Edit requested. The text comes back here unless Claude accepts the reply first."
        : "Cancel requested. The reply is cancelled unless Claude accepts it first.";
      case "submitted": return "Too late to take this reply back. Claude already accepted it.";
      case "unknown": return "You asked to take this reply back, but it may have been sent.";
    }
    const cancel = this.cancels.get(this.cancelKey(target, item.id));
    return item.state !== "refused" && cancel?.subject === cancelSubject(item) ? cancel.note : undefined;
  }
  /** An unclaimed reply of the current session, or one that waits for a compaction, can be taken back. The edge decides again. */
  mayCancelQueued(session: Session, row: SharedClientTarget, item: SharedOutboxItem): boolean {
    return (item.state === "queued" ? item.request_id === null
      : item.state === "sending" && item.error_code === CLAUDE_COMPACTION_IN_PROGRESS && !item.cancel_requested)
      && row.target.incarnation === session.session_incarnation && !isReadOnlySession(session);
  }
  moveRunning(target: SharedOutboxTarget): boolean { return this.moving.has(this.key(target)); }
  async moveQueued(session: Session, row: SharedClientTarget, item: SharedOutboxItem, beforeId: string | null): Promise<string | undefined> {
    const { target, key, snapshot } = row;
    const live = this.currentSessions?.find(value => value.machine === target.machine && value.id === target.id);
    if (this.currentSessions && (!live || live.session_incarnation !== target.incarnation || isReadOnlySession(live))) return;
    if (!this.active() || this.moving.has(key) || !this.mayCancelQueued(session, row, item)
      || item.state !== "queued" || item.edit_hold || item.cancel_requested || this.cancelRunning(target, item.id)) return;
    this.moving.add(key);
    this.changed();
    let note: string | undefined;
    try {
      const current = this.state(target);
      if (current.snapshot.revision !== snapshot.revision ||
        !this.outgoingItems(current).some(value => value.id === item.id && value.revision === item.revision)) {
        note = "The queue changed. Your reply was not moved.";
      } else {
        try {
          await moveQueuedSharedOutbox(target, item, snapshot.revision, beforeId);
        } catch (error) {
          if (error instanceof SharedOutboxRequestError && error.code === "outbox-cross-principal-order")
            note = "Your reply was not moved. It cannot pass another user’s waiting reply.";
          else if (error instanceof SharedOutboxRequestError && error.status === 409)
            note = "The queue changed. Your reply was not moved.";
          else note = "Salon could not confirm the move. Check the order before trying again.";
        }
      }
      // A sync already in flight can predate the move. Read the order again, even after a lost acknowledgement.
      if (this.active()) await this.acceptSnapshot(target, await readSharedOutbox(target));
    } catch {
      note = (note ? note + " " : "") + "Could not refresh the queue. Reconnect to check the order.";
    } finally {
      this.moving.delete(key);
      if (this.active()) this.changed();
    }
    return this.active() ? note : undefined;
  }
  /** Replies taken back for editing, in every incarnation of the session. A pending one still shows as queued. */
  takenBack(session: Session): readonly { readonly target: SharedOutboxTarget; readonly copy: TakenBackReply }[] {
    return this.targets(session).flatMap(row => (row.takenBack ?? []).filter(copy => copy.status !== "pending").map(copy => ({ target: row.target, copy })));
  }
  async discardTakenBack(target: SharedOutboxTarget, id: string): Promise<void> {
    await this.update(target, row => withoutTakenBack(row, [id]));
  }
  /** Cancel a reply to edit it. Returns its copy only when the edge already confirmed that the reply was not sent. */
  async takeBack(session: Session, target: SharedOutboxTarget, id: string): Promise<TakenBackReply | undefined> {
    await this.cancelQueued(session, target, id, true);
    return this.state(target).takenBack?.find(copy => copy.id === id && copy.status === "ready");
  }
  /** Cancel a reply that waits, or ask for it while an attempt is held. The refreshed reply, not the error, says who won. */
  async cancelQueued(session: Session, target: SharedOutboxTarget, id: string, edit = false): Promise<void> {
    const key = this.cancelKey(target, id);
    if (this.cancels.get(key)?.running) return;
    this.cancels.set(key, { running: true }); this.changed();
    const find = () => this.state(target).snapshot.items.find(item => item.id === id);
    const pressed = find();
    let failure: unknown, saved = true;
    try {
      // The edge can put a claimed reply back in the queue, which only changes its revision. Try that once more.
      for (let item = pressed, attempt = 0; item && attempt < 2; attempt++) {
        if (item.text !== pressed!.text || !this.mayCancelQueued(session, this.state(target), item)) break;
        // Save the text before each request, so a reload or a lost response cannot lose it.
        // A read that saw the claim before a retry has dropped the copy.
        if (edit || this.state(target).takenBack?.some(copy => copy.id === id)) {
          saved = false;
          const { revision } = item;
          await this.update(target, row => {
            const other = withoutTakenBack(row, [id]);
            return edit ? { ...other, takenBack: [...(other.takenBack ?? []), { id, text: pressed!.text, attachments: row.attachments?.[id] ?? [], revision, status: "pending" }] } : other;
          });
          saved = true;
        }
        failure = undefined;
        try {
          this.requireActive();
          const cancelled = await cancelQueuedSharedOutbox(target, item); this.requireActive();
          await this.update(target, row => reconcileTakenBack({ ...row, snapshot: { ...row.snapshot,
            items: row.snapshot.items.map(other => other.id === id ? cancelled : other) } }, false));
        } catch (error) { failure = error; }
        // A read already in flight began before the change; read again once it ends.
        await this.working.get(this.key(target))?.catch(() => {});
        await this.sync(target);
        if (!(failure instanceof SharedOutboxRequestError && failure.code === "outbox-revision-conflict")) break;
        const current = find();
        if (current?.revision === item.revision) break;
        item = current;
      }
    } catch { /* Without the saved copy this attempt requested nothing; the note says so. */ } finally {
      const item = find();
      if (!item || item.cancel_requested || item.state === "cancelled" || item.state === "refused") this.cancels.delete(key);
      else this.cancels.set(key, { running: false, subject: cancelSubject(item),
        note: !saved ? "Could not save the text on this device, so the reply was not changed."
          : item.state !== "queued" ? `This reply was already being sent, so it ${edit ? "cannot be edited" : "was not cancelled"}.`
          : failure instanceof SharedOutboxRequestError && (failure.status === 401 || failure.status === 403)
            ? `Your access to change this reply changed. It was not ${edit ? "taken back" : "cancelled"}.`
            : `Could not confirm the ${edit ? "edit" : "cancel"}, so the reply may still be sent. Try again.` });
      this.changed();
    }
  }
  /**
   * Replies this device shows as Sent that the transcript does not prove delivered (#994).
   * Only the sending device can tell a stuck reply from a delivered one, so other devices' rows are left
   * to Repair there. A reply inside its proof window, counted from when it was sent (its last update as
   * `submitted`) plus clock skew, may still be on its way, so it is never a candidate. `readTranscript` returns the transcript back to the given time, or null when it
   * cannot; then nothing is planned and the caller reports the session as not checked.
   */
  async stuckSentReplies(session: Session, readTranscript: (since: number) => Promise<readonly HistoryMessage[] | null>):
    Promise<readonly SharedOutboxItem[] | null> {
    if (!usesSharedOutbox(session) || isReadOnlySession(session)) return [];
    await this.ready; this.requireActive();
    const target = sharedOutboxTarget(session);
    const waiting = (row: SharedClientTarget) => this.outgoingItems(row).filter(item => item.state === "submitted"
      && item.session_incarnation === target.incarnation && item.edit_hold === null
      && Date.now() - item.updated_at > REPLY_PROOF_WINDOW_MS + TRANSCRIPT_CLOCK_SKEW_MS
      && !Object.hasOwn(row.submittedProofs ?? {}, item.id) && !this.isDismissed(row, item));
    const candidates = waiting(this.state(target));
    if (!candidates.length) return [];
    const messages = await readTranscript(Math.min(...candidates.map(item => item.created_at)));
    if (!messages) return null;
    this.requireActive();
    await this.confirmSubmitted(session, target, messages);
    const ids = new Set(candidates.map(item => item.id));
    return waiting(this.state(target)).filter(item => ids.has(item.id));
  }
  /**
   * Check delivery again at confirm and retire only the planned replies that are still stuck at the same
   * revision. A reply proven since planning is skipped; an unreadable transcript retires nothing.
   * Accepted residual risk: a turn written between this confirm-time read and the retire request is not seen.
   */
  async clearStuckSentReplies(session: Session, planned: readonly SharedOutboxItem[],
    readTranscript: (since: number) => Promise<readonly HistoryMessage[] | null>): Promise<{ cleared: number; failed: number; unchecked: boolean }> {
    const current = await this.stuckSentReplies(session, readTranscript).catch(() => null);
    if (!current) return { cleared: 0, failed: 0, unchecked: true };
    const still = planned.filter(item => current.some(other => other.id === item.id && other.revision === item.revision));
    return { ...await this.clearSubmittedReplies(session, still), unchecked: false };
  }
  /**
   * Retire submitted replies on the server so every device of the owner stops showing them.
   * A failure leaves the reply as it is; a conflict counts as cleared once the server row left `submitted`.
   */
  async clearSubmittedReplies(session: Session, items: readonly SharedOutboxItem[]): Promise<{ cleared: number; failed: number }> {
    if (!usesSharedOutbox(session) || isReadOnlySession(session)) return { cleared: 0, failed: items.length };
    const target = sharedOutboxTarget(session);
    let cleared = 0, failed = 0, conflicted = false;
    for (const item of items) {
      try {
        this.requireActive();
        await retireSubmittedSharedOutbox(target, item);
        cleared++;
      } catch (error) {
        // A changed account also answers 409; it must not re-read and count the reply as cleared.
        if (!(error instanceof SharedOutboxRequestError && error.status === 409) || error.code === "outbox-principal-changed"
          || !this.active()) { failed++; continue; }
        conflicted = true;
        const current = await readSharedOutbox(target).then(snapshot => this.active() ? snapshot : null, () => null);
        const row = current?.items.find(candidate => candidate.id === item.id);
        if (current && (!row || row.state !== "submitted")) cleared++; else failed++;
      }
    }
    if (cleared > 0 || conflicted) {
      // A read already in flight began before the change; read again once it ends.
      await this.working.get(this.key(target))?.catch(() => {});
      await this.sync(target);
    }
    return { cleared, failed };
  }
  async releaseBlocker(session: Session, target: SharedOutboxTarget, blocker: SharedQueueBlocker): Promise<void> {
    const key = this.key(target);
    try {
      this.requireActive();
      if (!blocker.can_release || target.machine !== session.machine || target.id !== session.id
        || target.incarnation !== session.session_incarnation) throw new SharedOutboxRequestError(409, "outbox-session-changed");
      await releaseQueueBlocker(target, blocker); this.requireActive();
      this.queueStatuses.set(key, { blockers: this.blockers(target).filter(item => item.id !== blocker.id), retirements: this.retirements(target) });
      this.changed();
      await this.sync(target);
    } catch (error) {
      if (this.active()) { this.errors.set(key, errorText(error)); this.changed(); }
    }
  }
  async checkDelivery(target: SharedOutboxTarget, requestId: string): Promise<string> {
    this.requireActive();
    let code = "";
    try {
      await settleSharedReply(target, requestId);
    } catch (error) {
      code = error instanceof SharedOutboxRequestError ? error.code : "outbox-request-failed";
    }
    // A refusal is an HTTP error too. Only the refreshed outbox can authorize Resend.
    await this.working.get(this.key(target))?.catch(() => {});
    await this.sync(target);
    return code;
  }
  private recoveryKey(target: SharedOutboxTarget, requestId: string) { return JSON.stringify([this.key(target), requestId]); }
  recovery(target: SharedOutboxTarget, requestId: string): UnknownRecovery | undefined { return this.recoveries.get(this.recoveryKey(target, requestId)); }
  /** A shell command may have run, a hidden or proven reply no longer shows its text, and a cancelled one is unwanted, so none of them is resent. */
  mayResendUnknown(session: ReplySession, row: SharedClientTarget, item: SharedOutboxItem): boolean {
    return row.target.incarnation === session.session_incarnation && !item.cancel_requested && !provenByReceiptOnly(session, item)
      && !this.isDismissed(row, item) && !Object.hasOwn(row.submittedProofs ?? {}, item.id);
  }
  /** One recovery of a reply runs at a time, whichever pane started it. */
  private async recover(target: SharedOutboxTarget, requestId: string,
    run: (previous: UnknownRecovery | undefined) => Promise<Omit<UnknownRecovery, "running"> | undefined>): Promise<void> {
    const key = this.recoveryKey(target, requestId), previous = this.recoveries.get(key);
    if (previous?.running) return;
    this.recoveries.set(key, { running: true, code: "", sendAnyway: false }); this.changed();
    let result: Omit<UnknownRecovery, "running"> | undefined;
    try { result = await run(previous); } catch { result = { code: "outbox-request-failed", sendAnyway: false }; }
    if (result) this.recoveries.set(key, { ...result, running: false }); else this.recoveries.delete(key);
    this.changed();
  }
  private attempted(target: SharedOutboxTarget, requestId: string) {
    const row = this.state(target);
    return { row, item: row.snapshot.items.find(item => item.request_id === requestId) };
  }
  /** Settle an unknown reply first, then resend it once only if the refreshed outbox proves it was refused. */
  recoverUnknown(session: Session, target: SharedOutboxTarget, requestId: string): Promise<void> {
    return this.recover(target, requestId, async () => {
      const code = await this.checkDelivery(target, requestId);
      const { row, item } = this.attempted(target, requestId);
      if (!item) return undefined;
      const mayResend = this.mayResendUnknown(session, row, item);
      if (item.state === "unknown") return { code, sendAnyway: mayResend && INCONCLUSIVE_CHECKS.has(code) };
      if (mayResend && resendPredecessor(item) === requestId) await this.actOnRefused(session, target, item, "retry_refused");
      return undefined;
    });
  }
  /** The user accepted a possible duplicate. The reply may have settled meanwhile, so its state decides again. */
  sendUnconfirmed(session: Session, target: SharedOutboxTarget, requestId: string): Promise<void> {
    return this.recover(target, requestId, async previous => {
      const { row, item } = this.attempted(target, requestId);
      if (!item || !this.mayResendUnknown(session, row, item)) return previous;
      if (resendPredecessor(item) === requestId) { await this.actOnRefused(session, target, item, "retry_refused"); return undefined; }
      if (item.state !== "unknown" || !previous?.sendAnyway) return previous;
      let error: string | undefined;
      try {
        this.requireActive();
        const next = await resendUnconfirmedSharedOutbox(target, item); this.requireActive();
        await this.update(target, current => associateIntent(current, item.id, next.id));
      } catch (failure) { error = errorText(failure); }
      await this.working.get(this.key(target))?.catch(() => {});
      await this.sync(target);
      // A lost response can hide a resend that succeeded. Only a reply that is still unknown needs another check.
      return error !== undefined && this.attempted(target, requestId).item?.state === "unknown" ? { code: "", sendAnyway: false, error } : undefined;
    });
  }
  async retireAttempt(session: Session, target: SharedOutboxTarget, attempt: SharedQueueRetirement): Promise<void> {
    const key = this.key(target);
    try {
      this.requireActive();
      if (target.machine !== session.machine || target.id !== session.id || target.incarnation !== session.session_incarnation)
        throw new SharedOutboxRequestError(409, "outbox-session-changed");
      await retireQueueAttempt(target, attempt); this.requireActive();
      this.queueStatuses.set(key, { blockers: this.blockers(target).filter(item => item.id !== attempt.id), retirements: this.retirements(target).filter(item => item.id !== attempt.id) });
      this.changed();
      for (const row of this.targets(session)) await this.sync(row.target);
    } catch (error) {
      if (this.active()) { this.errors.set(key, errorText(error)); this.changed(); }
    }
  }
  /** Refresh only this device's confirmed echoes; never admit or mutate server replies. */
  async refreshConversation(session: Session): Promise<void> {
    if (!usesSharedOutbox(session)) return;
    const target = sharedOutboxTarget(session);
    try {
      await this.ready;
      const snapshot = await readSharedOutbox(target);
      const row = await this.acceptSnapshot(target, snapshot);
      await this.update(target, current => {
        const submitted = new Set(row.snapshot.items.filter(item => item.state === "submitted").map(item => item.id));
        return { ...current, dismissedIds: [...new Set([...(current.dismissedIds ?? []), ...submitted])],
          attachments: Object.fromEntries(Object.entries(current.attachments ?? {}).filter(([id]) => !submitted.has(id))) };
      });
    } catch { /* A failed read keeps all local replies. */ }
  }
  async sync(target: SharedOutboxTarget): Promise<void> {
    const key = this.key(target);
    const running = this.working.get(key);
    if (running) return running;
    if (!this.active() || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
    const operation = this.synchronize(target).catch(error => {
      if (this.active()) {
        if (this.state(target).admissions.length) this.errors.set(key, errorText(error));
        else this.errors.delete(key);
        this.changed();
      }
    }).finally(() => this.working.delete(key));
    this.working.set(key, operation); return operation;
  }
  private async synchronize(target: SharedOutboxTarget): Promise<void> {
    // A write-capable queue must be able to retain the authoritative response
    // before contacting the server; ready also resolves after a storage failure.
    await this.ready; await this.db; this.requireActive();
    const read = await readSharedOutbox(target); this.requireActive();
    const key = this.key(target);
    let row = this.behind.has(key) ? await this.acceptRegression(target, read) : await this.acceptSnapshot(target, read);
    this.requireActive();
    if (read.revision < row.snapshot.revision) this.behind.add(key); else this.behind.delete(key);
    try {
      const status = await readQueueStatus(target); this.requireActive();
      this.queueStatuses.set(this.key(target), status); this.blockerErrors.delete(this.key(target));
    } catch {
      this.requireActive(); this.blockerErrors.add(this.key(target));
    }
    if (!row.admissions.length && this.errors.delete(this.key(target))) this.changed();
    // The active host snapshot can disprove this target. Never upload an old
    // local intention to a replacement; historical server reads remain useful.
    const live = this.currentSessions?.find(session => session.machine === target.machine && session.id === target.id);
    const changedTarget = this.currentSessions !== undefined && (!live || live.session_incarnation !== target.incarnation);
    if (changedTarget && row.admissions.length) throw new SharedOutboxRequestError(409, "outbox-session-changed");
    for (const admission of row.admissions) {
      this.requireActive();
      // Persist uncertainty before the network call. Every replay uses this
      // original immutable intent ID and text, including crash-before-PUT.
      row = await this.update(target, current => ({ ...current, admissions: current.admissions.map(item => item.id === admission.id ? { ...item, attempted: true } : item) }));
      if (!row.admissions.some(item => item.id === admission.id)) continue;
      let item: SharedOutboxItem;
      try { item = await admitSharedOutbox(target, admission.id, admission.text); }
      catch (error) {
        this.requireActive();
        if (!(error instanceof SharedOutboxRequestError) || error.status !== 409 || error.code !== "outbox-admission-replay-pruned") throw error;
        await this.update(target, current => ({ ...current,
          admissions: current.admissions.filter(value => value.id !== admission.id),
          localIntentIds: current.localIntentIds?.filter(id => id !== admission.id),
          attachments: Object.fromEntries(Object.entries(current.attachments ?? {}).filter(([id]) => id !== admission.id)),
          submittedProofs: Object.fromEntries(Object.entries(current.submittedProofs ?? {}).filter(([id]) => id !== admission.id)),
          dismissedIds: current.dismissedIds?.filter(id => id !== admission.id) }));
        continue;
      }
      this.requireActive();
      await this.update(target, current => {
        const owned = associateIntent(current, admission.id, item.id);
        return { ...owned,
          admissions: owned.admissions.filter(value => value.id !== admission.id),
          snapshot: { ...owned.snapshot, items: [...owned.snapshot.items.filter(value => value.id !== item.id), item] } };
      });
    }
    await this.acceptSnapshot(target, await readSharedOutbox(target)); this.requireActive();
    this.errors.delete(this.key(target)); this.changed();
  }
  private async tick() {
    if (!this.active()) return;
    await this.ready;
    await this.reload().catch(() => {});
    // Hidden panes retain their inputs. Their watched targets can wait until the
    // document returns, while queued admissions still need reconciliation.
    const watched = globalThis.document?.visibilityState === "hidden" ? [] : [...this.watched];
    const targets = new Map(watched.map(([key, value]) => [key, value.target]));
    for (const row of this.rows.values()) {
      // A replacement view must learn when the server retires its cached echo.
      const previous = watched.some(([, { target }]) => target.machine === row.target.machine
        && target.id === row.target.id && target.incarnation !== row.target.incarnation);
      const undecided = row.listed?.removed && this.unconfirmed(row).some(reply => reply.outcome === "pending");
      if (row.admissions.length || undecided || (previous && this.outgoingItems(row).some(item =>
        !["submitted", "command_dispatched", "cancelled"].includes(item.state) && !this.isDismissed(row, item)))) targets.set(row.key, row.target);
    }
    // Serial target polling bounds outstanding native requests on reconnect.
    for (const target of targets.values()) { if (!this.active()) return; await this.sync(target); }
  }
  start(): () => void {
    this.users++;
    if (!this.timer) {
      this.timer = setInterval(() => { void this.tick(); }, 3_000);
      window.addEventListener("online", this.wake); window.addEventListener("focus", this.wake);
      document.addEventListener("visibilitychange", this.wake);
      void this.tick();
    }
    return () => {
      this.users--;
      if (this.users <= 0 && this.timer) {
        clearInterval(this.timer); this.timer = undefined;
        window.removeEventListener("online", this.wake); window.removeEventListener("focus", this.wake);
        document.removeEventListener("visibilitychange", this.wake);
      }
    };
  }
  private readonly wake = () => { void this.tick(); };
  watch(target: SharedOutboxTarget): () => void {
    const key = this.key(target), existing = this.watched.get(key);
    this.watched.set(key, { target, count: (existing?.count ?? 0) + 1 });
    const stop = this.start();
    if (globalThis.document?.visibilityState !== "hidden") void this.sync(target);
    return () => { const current = this.watched.get(key); if (current && current.count > 1) current.count--; else this.watched.delete(key); stop(); };
  }
  observe(sessions: readonly Session[]) { this.currentSessions = sessions; }
  close() { this.stopped = true; if (this.timer) clearInterval(this.timer); window.removeEventListener("online", this.wake); window.removeEventListener("focus", this.wake); document.removeEventListener("visibilitychange", this.wake); }
}
const clients = new Map<string, SharedOutboxClient>();
export function sharedOutboxClient(): SharedOutboxClient {
  const namespace = sharedOutboxNamespace(), key = JSON.stringify([namespace, nativeConnectionConfigGeneration()]);
  let client = clients.get(key);
  if (!client) { client = new SharedOutboxClient(namespace); clients.set(key, client); }
  return client;
}
export function useSharedOutbox(session?: Session): SharedOutboxClient {
  const client = sharedOutboxClient();
  useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  const machine = session?.machine, id = session?.id, incarnation = session?.session_incarnation;
  const enabled = session && usesSharedOutbox(session);
  useEffect(() => enabled && machine && id && incarnation ? client.watch({ machine, id, incarnation }) : undefined, [client, enabled, machine, id, incarnation]);
  return client;
}
/** Subscribes a view to the filenames this browser sent, which the provider transcript may not carry (#784). */
export function useSentAttachmentName(): SharedOutboxClient["attachmentName"] {
  const client = sharedOutboxClient();
  useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  return client.attachmentName.bind(client);
}
export function useSharedOutboxSync(sessions: readonly Session[]) {
  const client = sharedOutboxClient(); client.observe(sessions);
  useEffect(() => client.start(), [client]);
}
