import { parseSessionNotice } from "@agent-console/shared";
import { isShellReply, type SharedOutboxItem } from "@agent-console/shared/shared-outbox";
import { normalizePromptReceipt, type PromptReceipt } from "@agent-console/shared/prompt-receipt";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { lookupSessionPromptReceipt } from "./api.ts";
import { apiBase, nativeConnectionConfigGeneration, nativePrincipalIsActive } from "./runtime.ts";
import { getPrincipalStorageNamespace } from "./storage.ts";
import { parseTurnStateV1 } from "./sessionActivity.ts";
import { AUTH_QUARANTINED_CODE, AUTH_QUARANTINE_REPLY_TEXT } from "./authQuarantine.ts";
import { providerImageLabelPattern } from "./providerImageLabels.ts";
import { stripPasteWrappers } from "./pastedContent.ts";
import type { HistoryMessage, Session } from "./types.ts";

export interface QueuedReply {
  readonly id: string;
  readonly text: string;
  readonly incarnation: string;
  readonly requestId: string;
  /** "delivered" keeps a submitted reply on screen until the transcript shows it (#969). */
  readonly state: "queued" | "transferring" | "dispatching" | "refused" | "unknown" | "delivered";
  readonly error?: string;
  readonly newAttempt?: boolean;
  /** Earliest retry after a definite pre-delivery idle-guarded busy refusal (#976). */
  readonly busyRetryAt?: number;
  /** The refusal's phase_changed_at; another receipt may release consumedIdle. */
  readonly busyRetryPhaseAt?: string;
  /** Sent to a busy Claude session without the idle guard (#943). */
  readonly handoff?: boolean;
  /** When the reply was queued; a busy hand-off waits out the grace window (#953). */
  readonly queuedAt?: number;
  /** Sent while the session was idle: keyed, without the idle guard while it stays idle (#969). */
  readonly direct?: boolean;
  /** Uncertain and still missing from a later turn's transcript; it never blocks (#973). */
  readonly unconfirmed?: boolean;
  /** When the latest attempt was claimed; only a later transcript turn proves it (#969). */
  readonly attemptedAt?: number;
  /** Latest transcript timestamp eligible to prove this attempt, when bounded. */
  readonly proofBefore?: number;
  /** Stored before attempt/enqueue timestamps; preserve that provenance after observation. */
  readonly legacyUntimed?: boolean;
  /** The idle phase (phase_changed_at) the attempt was made in; its paste may sit in the input while it lasts (#994). */
  readonly idlePhaseAt?: string;
  readonly transferRequestId?: string | null;
}
interface Queue {
  readonly key: string;
  readonly namespace: string;
  readonly machine: string;
  readonly session: string;
  items: QueuedReply[];
  consumedIdle?: string;
  /** Monotonic per-incarnation observations shared by every window (#980 F1). */
  observedActivity?: { incarnation: string; revision: number };
  /** Transcript turns that already proved a reply; kept across reloads (#969). */
  provenTurns?: string[];
}
const EMPTY: readonly QueuedReply[] = [];
/**
 * How far before a text reply's recorded attempt a transcript turn may be
 * stamped and still be that reply. The provider stamps turns with its own
 * clock, and Claude Code stamps input sent during a turn when it queues it, so
 * the turn can precede the sender's clock (#110). Kept well under the gap in
 * which a person repeats a short answer. Image replies keep the strict bound.
 */
export const TRANSCRIPT_CLOCK_SKEW_MS = 10_000;
/** How many proving transcript turns a queue remembers (#969). */
const PROVEN_TURNS_KEPT = 200;
const transcriptText = (text: string) => text.replace(/\s+/g, " ").trim();
/** The command a "! cmd" reply asks Codex or Claude Code to run. */
const shellEscapeCommand = (text: string) => text.startsWith("!") ? transcriptText(text.slice(1)) || undefined : undefined;

/** The reply was accepted before the requested cancel could take effect. */
export const isLateCancel = (item: SharedOutboxItem) => item.state === "submitted" && item.cancel_requested === true;

/**
 * Only its receipt settles an Antigravity or Codex shell reply. The daemon writes Antigravity's command
 * row before the command runs, and a refusal keeps that row. A Codex row can come from the terminal.
 * A `submitted` Codex reply was a prompt, because the shell route never answers that.
 */
export function provenByReceiptOnly(session: Pick<Session, "agent" | "provider_resume">, item: Pick<SharedOutboxItem, "text" | "state">): boolean {
  const provider = session.provider_resume?.provider ?? session.agent;
  return (provider === "agy" || (provider === "codex" && item.state !== "submitted")) && isShellReply(item.text);
}

/** When a reply was attempted. Rows stored before #971 fall back to their queue time (#973). */
const attemptTime = (item: QueuedReply) => item.attemptedAt ?? item.queuedAt ?? 0;
// A reply is never merged into an owner draft; the daemon refuses it before
// dispatch (#995, nils-cli#2622). Console sends no keys to clear the draft:
// the daemon's key route has no idle or incarnation fence (#1000 review F1).
const TERMINAL_DRAFT_ERRORS: Readonly<Record<string, string>> = {
  "composer-not-empty": "Terminal has a draft, so this reply was not sent. Clear it in the terminal, then Retry.",
  "composer-unobservable": "Console cannot read the terminal input, so this reply was not sent. Check the terminal, then Retry.",
  [AUTH_QUARANTINED_CODE]: AUTH_QUARANTINE_REPLY_TEXT,
};
/** The refusal explanation shown by the per-browser outbox. */
const refusalReason = (code: string, observation?: string): string =>
  code === "composer-unobservable" && observation === "region-not-single-row"
    ? "The terminal input holds a multi-row draft, so this reply was not sent. Send or clear it in the terminal, then Retry." :
  Object.hasOwn(TERMINAL_DRAFT_ERRORS, code) ? TERMINAL_DRAFT_ERRORS[code]!
    : `Not sent (code: ${code}). Retry when the session is idle.`;
const provable = (item: QueuedReply) => item.state === "unknown" || item.state === "dispatching" || item.state === "delivered"
  || (item.state === "refused" && item.unconfirmed === true)
  || (item.state === "queued" && imageOnly(item.text));

/** A proven part of a transcript turn: the turn and the reply text it held. */
const provenKey = (turnId: string, text: string) => `${turnId}\u0000${text}`;

/** The daemon's mailbox nudge, which Claude Code may join with queued replies. */
const MAILBOX_NUDGE = /^Mailbox: (?:\S+|[1-9]\d* unread); agent-session message inbox/;

/**
 * Which attempted replies a transcript proves delivered, as reply id -> proven
 * key. A user turn at or after a reply's attempt proves it when the whole turn
 * is made of known pieces: this browser's attempted replies, parts already
 * spent on other replies, and the daemon's mailbox nudge. Claude Code joins
 * inputs queued during a turn into one user turn without a separator, so one
 * turn can prove several replies; a turn with any other text proves none, so a
 * short reply is never proven by an unrelated message that starts with it. A
 * bare turn id in `proven` (as stored by 0.3.50) spends the whole turn (#969,
 * #973). Commands and notice envelopes only hand over exact echoes already acknowledged
 * by their send receipt, spending that entire row once.
 */
export function transcriptProof(items: readonly QueuedReply[], messages: readonly HistoryMessage[],
  proven: readonly string[] = []): Map<string, string> {
  const spent = new Map<string, string[]>();
  for (const key of proven) {
    const split = key.indexOf("\u0000");
    const id = split < 0 ? key : key.slice(0, split);
    spent.set(id, [...(spent.get(id) ?? []), split < 0 ? "" : key.slice(split + 1)]);
  }
  const pending = items.filter(provable);
  const matched = new Map<string, string>();
  for (const message of messages) {
    const at = Date.parse(message.timestamp ?? "");
    const parts = spent.get(message.id) ?? [];
    // The runtime can classify a user envelope by its header. Only an exact
    // acknowledged send can claim it. Native notices have their own role.
    if (message.role === "user" && Number.isFinite(at) && parts.length === 0 &&
      (message.row_class === "runtime_command" || (message.row_class === "notice" && parseSessionNotice(message.text)))) {
      const echo = pending.find(item => item.state === "delivered" && !matched.has(item.id)
        && attemptTime(item) > 0 && attemptTime(item) <= at && item.text === message.text);
      if (echo) matched.set(echo.id, message.id);
      continue;
    }
    // Only the shell input row proves a "! cmd" reply within the usual timing bounds.
    if (message.row_class === "shell_command") {
      const command = message.shell_command?.phase === "input" ? transcriptText(message.shell_command.command) : undefined;
      const reply = command && Number.isFinite(at) && parts.length === 0 ? pending.find(item => !matched.has(item.id)
        && (item.proofBefore === undefined || at <= item.proofBefore) && attemptTime(item) > 0
        && attemptTime(item) <= at + TRANSCRIPT_CLOCK_SKEW_MS && shellEscapeCommand(item.text) === command) : undefined;
      if (reply) matched.set(reply.id, message.id);
      continue;
    }
    if (message.row_class || message.role !== "user" || !Number.isFinite(at) || parts.includes("")) continue;
    const candidates = pending.filter(item => !matched.has(item.id) && (item.proofBefore === undefined || at <= item.proofBefore) && (untimedImage(item)
      ? Boolean(message.images?.length) : attemptTime(item) > 0
        && attemptTime(item) <= at + (imagePaths(item.text).length === 0 ? TRANSCRIPT_CLOCK_SKEW_MS : 0)));
    const text = transcriptText(stripPasteWrappers(message.text));
    // Untimed image-only echoes use whole image turns below, one row per turn.
    const used = candidates.length > 0 ? coverTurn(text, candidates.filter(item => !untimedImage(item)), parts) : undefined;
    if (!used && parts.length === 0 && message.images?.length) {
      // Providers may replace paths with labels (Claude) or omit them (Codex).
      // Require one complete, unambiguous reply and matching image count. Spend
      // the whole turn so it cannot later confirm another pending reply.
      const images = candidates.filter(item => {
        const paths = imagePaths(item.text);
        if (paths.length !== message.images!.length) return false;
        return replyPart(text, item.text, true) === text
          || transcriptText(item.text.replace(IMAGE_PATH, "")) === text;
      });
      // Untimed rows predate timestamped storage. Match them in stored order;
      // timed attempts retain the existing ambiguity guard (#54).
      if (images.length === 1 || (images.length > 1 && images.every(untimedImage))) {
        matched.set(images[0]!.id, message.id);
      }
    }
    // Spend the transcript text a reply used, which may show its images as
    // "[Image #N]", so the turn can still cover it as it grows (#1005 F2).
    for (const {item, part} of used ?? []) matched.set(item.id, provenKey(message.id, part));
  }
  return matched;
}

// Claude Code shows an image path it attached as "[Image #N]" in the user
// turn, and a non-queued turn adds "[Image: source: <path>]" (#1004). Uploads
// insert single-quoted paths; a bare path also counts.
const IMAGE_PATH = /'(?:[^']|'\\'')*\.(?:png|jpe?g|gif|webp)'|(?<![\w'])\/\S*\.(?:png|jpe?g|gif|webp)(?!\S)/gi;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A shell-quoted upload path as the file path Claude Code names. */
const unquotePath = (path: string) => path.startsWith("'") ? path.slice(1, -1).replaceAll("'\\''", "'") : path;

/**
 * The start of the turn that is this reply, literally or with its images shown
 * as "[Image #N]". A named source must be that image, in order. A reply with
 * no text of its own needs named sources unless the turn carries images.
 */
function replyPart(rest: string, text: string, hasImages = false): string | undefined {
  const reply = transcriptText(text);
  if (!reply) return undefined;
  if (rest.startsWith(reply)) return reply;
  const parts = reply.split(IMAGE_PATH);
  if (parts.length === 1) return undefined;
  const paths = reply.match(IMAGE_PATH)!.map(unquotePath);
  const sourceNeeded = !hasImages && parts.every(part => !part.trim());
  const pattern = parts.map(part => escapeRegExp(part.trim())).reduce((joined, part, index) => {
    return `${joined}\\s*${providerImageLabelPattern(escapeRegExp(paths[index - 1]!), sourceNeeded)}\\s*${part}`;
  });
  return new RegExp(`^${pattern}`).exec(rest)?.[0].trim();
}

/** The upload paths a reply carries, in order. */
const imagePaths = (text: string) => (transcriptText(text).match(IMAGE_PATH) ?? []).map(unquotePath);
const imageOnly = (text: string) => imagePaths(text).length > 0 && !transcriptText(text.replace(IMAGE_PATH, ""));
const untimed = (item: QueuedReply) => item.legacyUntimed === true || (item.queuedAt === undefined && item.attemptedAt === undefined);
const untimedImage = (item: QueuedReply) => untimed(item) && imageOnly(item.text);


/** The replies, with the transcript text each used, that with spent parts and nudges make up the whole turn. */
function coverTurn(text: string, candidates: readonly QueuedReply[], spentParts: readonly string[]): { item: QueuedReply; part: string }[] | undefined {
  const search = (rest: string, available: readonly QueuedReply[], parts: readonly string[]): { item: QueuedReply; part: string }[] | undefined => {
    if (!rest) return [];
    // Parts already spent on other replies come first: they are in this turn.
    for (const part of new Set(parts)) {
      if (!rest.startsWith(part)) continue;
      const left = [...parts]; left.splice(left.indexOf(part), 1);
      const tail = search(rest.slice(part.length).trim(), available, left);
      if (tail) return tail;
    }
    for (const item of available) {
      const part = replyPart(rest, item.text);
      if (part === undefined) continue;
      // A placeholder without a named source cannot tell different images
      // apart: when another pending reply with other images matches the same
      // part, it proves neither (#1005 review F1).
      const paths = imagePaths(item.text);
      if (paths.length > (part.match(/\[Image: source: /g)?.length ?? 0)
        && available.some(other => other !== item && imagePaths(other.text).join("\u0000") !== paths.join("\u0000")
          && replyPart(rest, other.text) === part)) continue;
      const tail = search(rest.slice(part.length).trim(), available.filter(other => other !== item), parts);
      if (tail) return [{ item, part }, ...tail];
    }
    const nudge = MAILBOX_NUDGE.exec(rest);
    return nudge ? search(rest.slice(nudge[0].length).trim(), available, parts) : undefined;
  };
  const used = search(text, candidates, spentParts);
  return used && used.length > 0 ? used : undefined;
}
const stores = new Map<string, ConversationOutbox>();
const databases = new WeakMap<IDBFactory, Promise<IDBDatabase>>();

function database(): Promise<IDBDatabase> {
  const factory = globalThis.indexedDB;
  if (!factory) return Promise.reject(new Error("Durable queued replies are unavailable in this browser."));
  const saved = databases.get(factory);
  if (saved) return saved;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("agent-console-conversation-outbox", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("queues", {keyPath:"key"}).createIndex("namespace","namespace");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error("Could not open queued reply storage."));
    request.onblocked = () => reject(new Error("Queued reply storage is blocked. Close older Console windows and try again."));
  });
  databases.set(factory, opening);
  return opening;
}

export class ConversationOutbox {
  private readonly queues = new Map<string, Queue>();
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private loaded = false;
  private readonly sending = new Set<string>();
  private readonly checking = new Set<string>();
  private readonly transferRetries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly checked = new Set<string>();
  private readonly acknowledged = new Map<string, string>();
  private readonly channel: BroadcastChannel | undefined;
  readonly ready: Promise<void>;
  readonly namespace: string;
  constructor(namespace: string) {
    this.namespace = namespace;
    try {
      if (typeof window !== "undefined" && typeof window.BroadcastChannel === "function") {
        this.channel = new window.BroadcastChannel(`conversation-outbox:${namespace}`);
        this.channel.onmessage = () => { void this.refresh().catch(() => {}); };
      }
    } catch { /* IndexedDB still provides cross-window atomic claims. */ }
    this.ready = this.refresh();
    // Renderers can show a draft even when storage is unavailable. Destructive
    // actions verify storage separately and must not treat a failed load as empty.
    void this.ready.catch(() => {});
  }
  readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  readonly snapshot = () => this.version;
  isSending(id: string) { return this.sending.has(id); }
  lastAcknowledgement(session: Session) { return this.acknowledged.get(this.key(session)); }
  /** Spent transcript parts, one entry per proven reply, duplicates kept (#973). */
  provenTurnIds(session: Session): readonly string[] { return this.queues.get(this.key(session))?.provenTurns ?? []; }
  wake() { this.version++; for (const listener of this.listeners) listener(); }
  /** Replies Archive or Delete would lose: all but those proven delivered (#969, #973). */
  hasQueuedReplies(machine: string, id: string) {
    return Boolean(this.queues.get(JSON.stringify([this.namespace,machine,id]))?.items
      .some(item => item.state !== "delivered"));
  }
  /** Replies in every queue that are not proven delivered, or `null` before the first successful read. */
  unresolvedCount(): number | null {
    if (!this.loaded) return null;
    let count = 0;
    for (const queue of this.queues.values()) count += queue.items.filter(item => item.state !== "delivered").length;
    return count;
  }
  async verifyQueuedReplies(machine: string, id: string): Promise<boolean> {
    await this.refresh();
    return this.hasQueuedReplies(machine,id);
  }
  private key(session: Session): string { return JSON.stringify([this.namespace, session.machine, session.id]); }
  items(session: Session): readonly QueuedReply[] { return this.queues.get(this.key(session))?.items ?? EMPTY; }
  private async refresh() {
    const db = await database();
    const rows = await new Promise<Queue[]>((resolve, reject) => {
      const request = db.transaction("queues").objectStore("queues").index("namespace").getAll(this.namespace);
      request.onsuccess = () => resolve(request.result as Queue[]);
      request.onerror = () => reject(new Error("Could not read queued replies."));
    });
    const before = JSON.stringify([...this.queues]);
    this.queues.clear();
    for (const row of rows) if (row.namespace === this.namespace) this.queues.set(row.key, row);
    this.loaded = true;
    if (JSON.stringify([...this.queues]) !== before) this.wake();
  }
  // The read, claim and write share one IDB transaction across all windows.
  // No lease expires: a persisted dispatch claim is never automatically replayed.
  private async change<T>(session: Session, edit: (queue: Queue) => T): Promise<T> {
    const db = await database();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction("queues", "readwrite"), store = tx.objectStore("queues");
      let queue: Queue, result: T, changed = false;
      const request = store.get(this.key(session));
      request.onsuccess = () => {
        queue = request.result as Queue | undefined ?? { key: this.key(session), namespace: this.namespace,
          machine: session.machine, session: session.id, items: [] };
        const before = JSON.stringify(queue);
        result = edit(queue);
        changed = JSON.stringify(queue) !== before;
        if (changed) store.put(queue);
      };
      tx.oncomplete = () => {
        const stale = JSON.stringify(this.queues.get(queue.key)) !== JSON.stringify(queue);
        this.queues.set(queue.key, queue);
        if (changed || stale) this.wake();
        if (changed) this.channel?.postMessage("changed");
        resolve(result);
      };
      tx.onabort = tx.onerror = () => reject(new Error("Could not save the queued reply. Your draft has been kept."));
    });
  }
  private locks(): LockManager {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (!locks) throw new Error("Queued delivery requires browser locking support. Your draft has been kept.");
    return locks;
  }
  private async exclusively<T>(session: Session, action: () => Promise<T>): Promise<T | undefined> {
    return this.locks().request(`conversation-outbox:${this.key(session)}`, {mode:"exclusive",ifAvailable:true}, async lock => {
      if (!lock) return;
      await this.refresh();
      return action();
    });
  }
  async retry(session: Session, id: string) {
    await this.change(session, queue => {
      queue.items = queue.items.map(item => item.id === id && item.state === "refused" && item.unconfirmed !== true
        ? { ...item, state: "transferring", transferRequestId: null, error: undefined } : item);
    });
  }
  /** Remove one uniquely identified definite refusal from this local queue. */
  async discardRefused(session: Session, id: string, incarnation: string): Promise<boolean> {
    return this.change(session, queue => {
      const matches = queue.items.filter(item => item.id === id);
      if (matches.length !== 1) return false;
      const [item] = matches;
      if (item!.incarnation !== incarnation || item!.state !== "refused" || item!.unconfirmed === true) return false;
      queue.items = queue.items.filter(candidate => candidate !== item);
      return true;
    });
  }
  /**
   * Any echo of a reply that was handed to the session, or may have been, and
   * that the transcript has not shown. An unsent reply and a definite refusal
   * have their own actions. Dismissal never proves or refuses delivery.
   */
  canDismiss(item: QueuedReply, session: Session): boolean {
    const prior = item.incarnation !== session.session_incarnation;
    return (item.state === "delivered" || (item.state === "transferring" && Boolean(item.error)) || (prior && item.state !== "queued" && item.state !== "transferring"
      && (item.state !== "refused" || item.unconfirmed === true))) && !this.sending.has(item.id) && !this.checking.has(item.id);
  }
  /** Remove only this local echo, under the same cross-window lock as delivery. */
  async dismiss(session: Session, id: string, incarnation: string, messages: readonly HistoryMessage[]): Promise<boolean> {
    return await this.exclusively(session, () => this.change(session, queue => {
      const matches = queue.items.filter(item => item.id === id);
      if (matches.length !== 1) return false;
      const item = matches[0]!;
      if (item.incarnation !== incarnation || !this.canDismiss(item, session)
        || transcriptProof(queue.items, messages, queue.provenTurns).has(id)) return false;
      queue.items = queue.items.filter(candidate => candidate !== item);
      return true;
    })) ?? false;
  }
  private needsTransfer(session: Session): boolean {
    return this.items(session).some(item => item.incarnation === session.session_incarnation
      && (["queued", "transferring", "unknown", "dispatching"].includes(item.state)
        || (item.state === "refused" && item.unconfirmed === true)));
  }
  /** Transfer a whole durable local batch; ambiguous attempts stay lookup-only. */
  async transfer(session: Session, admit: (items: readonly { id: string; text: string; request_id: string | null }[]) => Promise<void>) {
    if (!this.needsTransfer(session)) return;
    await this.exclusively(session, async () => {
      const selected = await this.change(session, queue => {
        const batch = queue.items.filter(item => item.incarnation === session.session_incarnation
          && (["queued", "transferring", "unknown", "dispatching"].includes(item.state)
            || (item.state === "refused" && item.unconfirmed === true)));
        queue.items = queue.items.map(item => {
          if (!batch.includes(item) || item.state === "transferring") return item;
          const provenWaiting = item.state === "queued" && item.queuedAt !== undefined && item.attemptedAt === undefined
            && !item.legacyUntimed && !item.newAttempt && !item.handoff && item.busyRetryAt === undefined;
          return { ...item, state: "transferring" as const, transferRequestId: provenWaiting ? null : item.requestId };
        });
        return queue.items.filter(item => item.state === "transferring" && item.incarnation === session.session_incarnation)
          .map(item => ({ id: item.id, text: item.text, request_id: item.transferRequestId! }));
      });
      if (!selected.length) return;
      try { await admit(selected); }
      catch (error) {
        await this.change(session, queue => {
          queue.items = queue.items.map(item => item.state === "transferring" && item.incarnation === session.session_incarnation && selected.some(entry => entry.id === item.id)
            ? { ...item, error: "Could not transfer this reply. Its text is kept on this device. Copy and dismiss individual replies to reduce the batch; a previous attempt may already have been sent." } : item);
        });
        const key = this.key(session);
        if (!this.transferRetries.has(key)) {
          const timer = setTimeout(() => { this.transferRetries.delete(key); this.wake(); }, 5_000);
          (timer as unknown as { unref?: () => void }).unref?.(); this.transferRetries.set(key, timer);
        }
        throw error;
      }
      const retry = this.transferRetries.get(this.key(session));
      if (retry !== undefined) { clearTimeout(retry); this.transferRetries.delete(this.key(session)); }
      await this.change(session, queue => {
        queue.items = queue.items.filter(item => !selected.some(entry => entry.id === item.id
          && item.incarnation === session.session_incarnation && item.state === "transferring"
          && item.transferRequestId === entry.request_id && item.text === entry.text));
      });
    });
  }
  private async settle(session: Session, item: QueuedReply, value: PromptReceipt | undefined, error?: string, refusalCode?: string) {
    const receipt = normalizePromptReceipt(value, {session_id:session.id,session_incarnation:item.incarnation,request_id:item.requestId});
    const completed = await this.change(session, queue => {
      const current = queue.items.find(candidate => candidate.id === item.id && candidate.requestId === item.requestId);
      if (!current) return false;
      if (receipt?.outcome === "submitted") {
        queue.items = queue.items.map(candidate => candidate.id !== item.id ? candidate
          : { ...candidate, state: "delivered", error: undefined, newAttempt: undefined });
        return true;
      }
      if (receipt?.outcome === "command_dispatched") {
        // A command opens its own UI and starts no model turn: nothing to prove from the transcript.
        queue.items = queue.items.filter(candidate => candidate.id !== item.id);
        queue.consumedIdle = undefined;
        return true;
      }
      const refused = receipt?.outcome === "refused" || refusalCode === "request-id-conflict" || refusalCode === "keyed-prompt-unsupported";
      const terminalDraft = receipt?.outcome === "refused" && receipt.code && Object.hasOwn(TERMINAL_DRAFT_ERRORS, receipt.code)
        ? refusalReason(receipt.code, receipt.observation) : undefined;
      queue.items = queue.items.map(candidate => candidate.id !== item.id ? candidate : {
        ...candidate, state: refused ? "refused" : "unknown",
        error: terminalDraft ?? error ?? (refused ? "The queued reply was refused."
          : "Delivery may have happened. Check its receipt; this item will not be sent again."),
      });
      return false;
    });
    if (completed) { this.acknowledged.set(this.key(session), item.id); this.wake(); }
  }
  /** Retire local echoes only when the transcript proves their delivery. */
  async confirmFromTranscript(session: Session, messages: readonly HistoryMessage[]) {
    const attempted = (item: QueuedReply) => provable(item) && !this.sending.has(item.id);
    if (!this.items(session).some(attempted)) return;
    // Match inside the transaction, against the turns this queue already spent,
    // so a reload or another window never lets one turn prove two replies.
    const settled = await this.change(session, queue => {
      // A list, not a set: a turn that proved two identical replies keeps both parts (#973).
      const proven = queue.provenTurns ?? [];
      // Preserve untimed provenance: image-only legacy rows can use older
      // image turns; other text still needs a turn after first observation (#973 N3).
      const now = Date.now();
      queue.items = queue.items.map(item => attempted(item) && item.attemptedAt === undefined && item.queuedAt === undefined
        ? { ...item, attemptedAt: now, legacyUntimed: true } : item);
      const delivered = transcriptProof(queue.items.filter(attempted), messages, proven);
      // Uncertain local claims must reach the edge before their echoes can be retired.
      const retired = queue.items.filter(item => delivered.has(item.id) && (item.incarnation !== session.session_incarnation
        || (item.state !== "unknown" && item.state !== "dispatching")));
      queue.items = queue.items.filter(item => !retired.includes(item));
      if (!retired.length) return [];
      queue.provenTurns = [...proven, ...retired.map(item => delivered.get(item.id)!)].slice(-PROVEN_TURNS_KEPT);
      return retired.map(item => item.id);
    });
    if (settled.length === 0) return;
    this.acknowledged.set(this.key(session), settled.at(-1)!); this.wake();
  }
  /** Retire delivered echoes once a later turn is complete. */
  async expire(session: Session) {
    const last = parseTurnStateV1(session.turn_state)?.last_turn;
    const started = Date.parse(last?.started_at ?? ""), completed = Date.parse(last?.completed_at ?? "");
    if (!Number.isFinite(started) || !Number.isFinite(completed)) return;
    const stale = (item: QueuedReply) => item.state === "delivered" && started >= attemptTime(item);
    if (!this.items(session).some(stale) || outboxNamespace() !== this.namespace) return;
    await this.change(session, queue => { queue.items = queue.items.filter(item => !stale(item)); });
  }
  async reconcile(session: Session, reachable: boolean) {
    if (!reachable) {
      for (const item of this.items(session)) {
        for (const observation of this.checked) if (observation.startsWith(`${item.requestId}:`)) this.checked.delete(observation);
      }
      return;
    }
    if (!nativePrincipalIsActive() || outboxNamespace() !== this.namespace) return;
    // A receipt already checked in this phase needs no lock; holding it would
    // keep delivery of the replies behind it from running (#957).
    if (!this.pendingReceipt(session)) return;
    const generation = nativeConnectionConfigGeneration();
    // Delivery woken during the lookup found the lock taken; wake it again.
    if (await this.exclusively(session, () => this.reconcileClaim(session,generation))) this.wake();
  }
  // The receipt to look up next: one not yet checked in this phase, a
  // dispatching claim first. An uncertain hand-off can sit in front of a later
  // one, which must still be looked up (#957).
  private pendingReceipt(session: Session): QueuedReply | undefined {
    const pending = this.items(session).filter(item => (item.state === "unknown" || item.state === "dispatching")
      && !this.sending.has(item.id) && !this.checking.has(item.id)
      && !this.checked.has(receiptObservation(session, item)));
    return pending.find(item => item.state === "dispatching") ?? pending[0];
  }
  private async reconcileClaim(session: Session, generation: number) {
    if (generation !== nativeConnectionConfigGeneration() || !nativePrincipalIsActive() || outboxNamespace() !== this.namespace) return;
    const item = this.pendingReceipt(session);
    if (!item) return;
    this.checked.add(receiptObservation(session, item)); this.checking.add(item.id); this.wake();
    try {
      const result = await lookupSessionPromptReceipt(session.machine, session.id, item.requestId, item.incarnation);
      await this.settle(session, item, result.ok ? result.receipt : undefined, result.error);
    } finally { this.checking.delete(item.id); this.wake(); }
    return true;
  }

}

function receiptObservation(session: Session, item: QueuedReply): string {
  return `${item.requestId}:${parseTurnStateV1(session.turn_state)?.phase_changed_at ?? "unavailable"}`;
}
function outboxNamespace(): string {
  return JSON.stringify([apiBase() || (typeof window === "undefined" ? "" : window.location.origin), getPrincipalStorageNamespace()]);
}
export function conversationOutbox(): ConversationOutbox {
  const namespace = outboxNamespace();
  let store = stores.get(namespace);
  if (!store) { store = new ConversationOutbox(namespace); stores.set(namespace, store); }
  return store;
}
export function useConversationOutbox(): ConversationOutbox {
  const store = conversationOutbox();
  useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return store;
}
export function useConversationOutboxDelivery(sessions: readonly Session[], reachable: ReadonlySet<string>,
  admit: (session: Session, items: readonly { id: string; text: string; request_id: string | null }[]) => Promise<void>) {
  const store = useConversationOutbox();
  const version = store.snapshot();
  const latestAdmit = useRef(admit); latestAdmit.current = admit;
  useEffect(() => {
    for (const session of sessions) {
      void store.reconcile(session, reachable.has(session.machine)).catch(() => {});
      void store.expire(session).catch(() => {});
      const provider = session.provider_resume?.provider ?? session.agent;
      if ((provider === "codex" || provider === "claude") && session.session_incarnation) {
        void store.transfer(session, items => latestAdmit.current(session, items)).catch(() => {});
      }
    }
  }, [store, version, sessions, reachable]);
}
