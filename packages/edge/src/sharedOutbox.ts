import { isActivityTurnWaitingPhase, normalizeActivityTurnState } from "@agent-console/shared/activity";
import { AGY_SHELL_CAPABILITY, CODEX_SHELL_CAPABILITY, isOutboxProvider, normalizeStartupStatus, sessionCapabilities } from "@agent-console/shared/api";
import { createHash } from "node:crypto";
import { normalizePromptReceipt, type PromptReceipt } from "@agent-console/shared/prompt-receipt";
import { CLAUDE_COMPACTION_IN_PROGRESS, isShellReply, normalizeShellReply, type SharedOutboxItem } from "@agent-console/shared/shared-outbox";
import type { MachineConfig, PrincipalConfig } from "./config.ts";
import { daemonFetch, type DaemonResult } from "./upstream.ts";
import type { DeliveredSendRefusal } from "./outboxTestRefusal.ts";
import { OutboxStore, type ExtensionOutboxGrant, type OutboxAttempt, type OutboxLookup, type OutboxTarget } from "./outboxStore.ts";

export function outboxCredentialGeneration(principal: PrincipalConfig, machine: MachineConfig): string {
  // Never persist credentials. A reissued credential or repointed machine must
  // not silently inherit permission to submit old server-accepted text.
  return createHash("sha256").update(JSON.stringify([principal.token, machine.url, machine.token])).digest("hex");
}

export function outboxReceipt(result: DaemonResult, attempt: OutboxLookup, lookup: boolean): PromptReceipt | null {
  const body = result.body as { ok?: unknown; data?: { receipt?: unknown; submitted?: unknown; command_dispatched?: unknown; pending?: unknown; session_incarnation?: unknown };
    error?: { details?: { receipt?: unknown } } } | undefined;
  const expected = { request_id: attempt.item.request_id!, session_id: attempt.target.sessionId,
    session_incarnation: attempt.target.incarnation };
  const receipt = normalizePromptReceipt(lookup ? body?.data?.receipt : body?.data?.receipt ?? body?.error?.details?.receipt, expected);
  const success = result.status >= 200 && result.status < 300 && body?.ok === true;
  // Only a daemon-gated delivery reports how it was gated.
  if (!receipt || (receipt.outcome === "submitted" && attempt.idleBoundary !== null && !attempt.observedIdleOnly
    && receipt.delivery_kind !== "idle_boundary")) return null;
  // A prompt outcome says nothing about a shell command.
  if (attempt.shell && receipt.outcome === "submitted") return null;
  if (lookup) return success ? receipt : null;
  // agent-session v1.46.5 returns 202 for a same-key attempt still waiting.
  if (receipt.outcome === "pending") return result.status === 202 && success && body?.data?.pending === true ? receipt : null;
  if (receipt.outcome === "unknown") return receipt;
  if (receipt.outcome === "refused") return !success && result.status >= 400 ? receipt : null;
  if (receipt.outcome === "command_dispatched") {
    return success && body?.data?.command_dispatched === true && body.data.submitted === false
      && body.data.session_incarnation === expected.session_incarnation ? receipt : null;
  }
  return success && body?.data?.submitted === true && body.data.session_incarnation === expected.session_incarnation ? receipt : null;
}

interface QueueObservation {
  readonly sessions: Array<Record<string, unknown>>;
  /** The daemon accepts `telegram_message_id` on a prompt. */
  readonly telegramMessageId: boolean;
  readonly requireUnblocked: boolean;
}
async function observeQueue(machine: MachineConfig, signal?: AbortSignal): Promise<QueueObservation | null> {
  const response = await daemonFetch(machine, "/sessions", { timeoutMs: 3_000, signal });
  const body = response.body as { ok?: unknown; data?: { sessions?: unknown;
    capabilities?: { telegram_message_id?: unknown; require_unblocked?: unknown } | null } } | undefined;
  if (response.status !== 200 || body?.ok !== true || !Array.isArray(body.data?.sessions)) return null;
  const sessions = body.data.sessions;
  if (!sessions.every((value): value is Record<string, unknown> => value !== null && typeof value === "object"
    && !Array.isArray(value) && typeof (value as Record<string, unknown>).id === "string")) return null;
  if (new Set(sessions.map(session => session.id)).size !== sessions.length) return null;
  const capabilities = body.data.capabilities;
  return { sessions, telegramMessageId: capabilities?.telegram_message_id === true,
    requireUnblocked: capabilities?.require_unblocked === true };
}
export async function queueSessions(machine: MachineConfig, signal?: AbortSignal): Promise<Array<Record<string, unknown>> | null> {
  return (await observeQueue(machine, signal))?.sessions ?? null;
}
const sessionProvider = (session: Record<string, unknown>) =>
  (session.provider_resume as { provider?: unknown } | undefined)?.provider ?? session.agent;
const observedCreatedAt = (session: Record<string, unknown> | undefined): string | undefined =>
  typeof session?.created_at === "string" ? session.created_at : undefined;
/** A reply that could not be sent for this long goes out only after an explicit Retry. */
const SEND_MAX_WAIT_MS = 5 * 60_000;
/** The same limit for a reply that has waited behind a permission prompt. */
const PROMPT_MAX_WAIT_MS = 15 * 60_000;

/** How long a round waits for one send before it goes on to other sessions. */
const SEND_SHARED_WAIT_MS = 1_000;
/** Attempts that may be open at once, each in its own session. A further session waits for a later round. */
const MAX_OPEN_SENDS = 8;

// Cleanup of old rows is spread over rounds so it can never occupy the event loop.
const SWEEP_EVERY_ROUNDS = 15;
const SWEEP_TARGETS = 32;
const LOOKUPS_PER_PASS = 16;
const LOOKUP_MAX_DELAY_ROUNDS = 150;
/** A command that waits for a turn can finish at any moment, so its result is looked up more often. */
const SHELL_PENDING_LOOKUP_MAX_DELAY_ROUNDS = 8;

interface DispatchAccess { readonly machine: MachineConfig; readonly principal: PrincipalConfig }
export interface OutboxDispatchOptions {
  readonly store: OutboxStore;
  /**
   * Check machine access for observation and exact ownership for dispatch, including after I/O.
   * `observedCreatedAt` is the creation time of the live row that carries the target's incarnation.
   */
  readonly access: (target: OutboxTarget, purpose: "observe" | "dispatch", observedCreatedAt?: string) => DispatchAccess | null;
  /** Whether dispatch access depends on that live row, so a receipt lookup must read it first. */
  readonly accessNeedsObservation?: (target: OutboxTarget) => boolean;
  /**
   * Whether this principal may run a shell in the session. Stricter than `access`: only root or the
   * exact owner of the incarnation. Without this check every shell reply is refused.
   */
  readonly shellAllowed?: (target: OutboxTarget, principal: PrincipalConfig) => boolean;
  readonly intervalMs?: number;
  /** A public issuing-device identity is not an authorization credential. */
  readonly deviceActive?: (id: string, principal: string) => boolean;
  readonly extensionGrantActive?: (target: OutboxTarget, grant: ExtensionOutboxGrant, principal: PrincipalConfig) => boolean;
  /**
   * Opt-in dynamic submission scope for extension-owned unattempted work. Resolved right
   * before a durable claim and only for a candidate an extension grant owns; only a strict
   * `true` authorizes the dispatch, so a changed or unavailable scope refuses the queued
   * work in place instead of submitting it or choosing a replacement target. Already-claimed
   * uncertain attempts still reconcile against their original receipt; this gate never runs
   * there. The option is always wired; it resolves to `true` for an extension without a
   * scope hook, which keeps the static checks alone.
   */
  readonly extensionScopeActive?: (target: OutboxTarget, grant: ExtensionOutboxGrant, principal: PrincipalConfig) => Promise<boolean>;
  /** Test-only, operator-configured one-shot conversion of a delivered send into a refusal. */
  readonly deliveredSendRefusal?: DeliveredSendRefusal;
}

/** A durable claim is never re-POSTed, even if the process died before POST. */
export class SharedOutboxDispatcher {
  readonly #options: OutboxDispatchOptions;
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  #reconciling = false;
  #reconcilingRetired = false;
  #sweeping = false;
  #stopped = false;
  readonly #reads = new AbortController();
  #round = 0;
  #sweepCursor = 0;
  /** Receipt lookups already made per request ID; restart simply looks up again. */
  readonly #lookups = new Map<string, { tries: number; due: number }>();
  readonly #active = new Set<string>();
  /** Replies seen behind a prompt while still in time, by admission time; a restart forgets them. */
  readonly #prompted = new Map<string, number>();
  /** Only a recent observation of an active agy turn extends a queued reply's lifetime. */
  readonly #working = new Map<string, number>();
  constructor(options: OutboxDispatchOptions) { this.#options = options; }
  #credentialActive(attempt: OutboxLookup): boolean {
    return attempt.deviceId === null || this.#options.deviceActive?.(attempt.deviceId, attempt.target.principalId) === true;
  }
  #extensionGrantActive(attempt: OutboxAttempt, principal: PrincipalConfig): boolean {
    return !attempt.extensionGrant || this.#options.extensionGrantActive?.(attempt.target, attempt.extensionGrant, principal) === true;
  }
  #waiting(target: OutboxTarget, item: SharedOutboxItem): { key: string; since: number } {
    const since = this.#options.store.waitingSince({ target, item });
    return { key: JSON.stringify([target, item.id, since]), since };
  }
  // Work belongs to the session, even when multiple principals share its FIFO.
  #turnKey(target: OutboxTarget): string {
    return JSON.stringify([target.machine, target.sessionId, target.incarnation]);
  }
  #overdue(target: OutboxTarget, item: SharedOutboxItem, now = Date.now()): boolean {
    // Nothing can be claimed during a pause, so that time never makes a reply stale.
    if (this.#options.store.paused(now)) return false;
    const { key, since } = this.#waiting(target, item);
    const lastWork = this.#working.get(this.#turnKey(target)) ?? 0;
    return now - Math.max(since, lastWork) > (this.#prompted.has(key) ? PROMPT_MAX_WAIT_MS : SEND_MAX_WAIT_MS);
  }
  /** Age out unclaimed replies, whether or not the session can be listed or claimed now. */
  #expire(target: OutboxTarget, now: number): void {
    const { store } = this.#options;
    for (const item of store.queued(target)) {
      if (!item.edit_hold && this.#overdue(target, item, now)) store.refuse({ target, item }, "outbox-reply-stale");
    }
  }
  /** Only a reply that meets a prompt within the ordinary limit may wait the longer one. */
  #notePrompt(target: OutboxTarget): void {
    for (const item of this.#options.store.queued(target)) {
      const { key, since } = this.#waiting(target, item);
      if (Date.now() - since <= SEND_MAX_WAIT_MS) this.#prompted.set(key, since);
    }
  }
  start(): void {
    if (this.#stopped) return;
    this.#timer = setInterval(() => void this.tick(), this.#options.intervalMs ?? 2_000);
    this.#timer.unref();
  }
  stop(): void { this.#stopped = true; clearInterval(this.#timer); this.#reads.abort(); }
  sweepHolds(target: OutboxTarget): void {
    const { store, access } = this.#options;
    const holder = access(target, "dispatch");
    for (const held of store.held(target)) {
      if (!holder || held.credentialGeneration !== outboxCredentialGeneration(holder.principal, holder.machine)
        || !this.#credentialActive(held) || !this.#extensionGrantActive(held, holder.principal)) store.orphanHold(held);
    }
  }
  async tick(): Promise<void> {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    const { store, access } = this.#options;
    const submissions: Promise<void>[] = [];
    try {
      const now = Date.now();
      store.expireCompactionRetries(now);
      for (const [key, since] of this.#prompted) if (now - since > PROMPT_MAX_WAIT_MS) this.#prompted.delete(key);
      for (const [key, seen] of this.#working) if (now - seen > SEND_MAX_WAIT_MS) this.#working.delete(key);
      // Classify expiry and release blockers at the same cutoff, before any daemon I/O.
      for (const target of store.targetsWith(["queued"])) {
        if (access(target, "observe")) this.#expire(target, now);
      }
      store.acknowledgeExpiredBlockers(now);
      if (store.paused(now)) return;
      // Share the initial observation per machine; every target still checks its
      // current ownership/generation again after each asynchronous boundary.
      const observations = new Map<string, QueueObservation | null>();
      for (const target of store.targetsWith(["queued", "sending", "unknown"])) {
        if (this.#stopped) return;
        this.sweepHolds(target);
        const allowed = access(target, "observe");
        if (!allowed) {
          for (const attempt of store.uncertain(target)) store.settle(attempt, null);
          const pending = store.candidate(target);
          if (pending) store.refuse(pending, "outbox-authorization-changed");
          continue;
        }
        const generation = outboxCredentialGeneration(allowed.principal, allowed.machine);
        if (this.#stopped) return;
        const candidate = store.candidate(target);
        if (!candidate) continue;
        if (candidate.credentialGeneration !== generation || !this.#credentialActive(candidate)
          || !this.#extensionGrantActive(candidate, allowed.principal)) {
          store.refuse(candidate, "outbox-authorization-changed"); continue;
        }
        // A failed observation holds back only that machine's replies.
        if (!observations.has(target.machine)) {
          observations.set(target.machine, await observeQueue(allowed.machine, this.#reads.signal).catch(() => null));
        }
        const observed = observations.get(target.machine);
        if (this.#stopped) return;
        const observer = access(target, "observe");
        if (!observer || outboxCredentialGeneration(observer.principal, observer.machine) !== generation) continue;
        if (!observed) continue;
        let session = observed.sessions.find(session => session.id === target.sessionId);
        // Codex may advertise its shell only after the control connection is ready.
        if (session && session.session_incarnation === target.incarnation && session.status === "running"
          && sessionProvider(session) === "codex" && isShellReply(candidate.item.text) && !candidate.extensionGrant
          && !sessionCapabilities(session.capabilities).includes(CODEX_SHELL_CAPABILITY)) {
          const fresh = await queueSessions(observer.machine, this.#reads.signal).catch(() => null);
          if (this.#stopped) return;
          const rechecked = access(target, "observe");
          if (!fresh || !rechecked || outboxCredentialGeneration(rechecked.principal, rechecked.machine) !== generation) continue;
          session = fresh.find(row => row.id === target.sessionId);
          if (session && sessionProvider(session) !== "codex") {
            store.refuse(candidate, "outbox-provider-changed"); continue;
          }
        }
        if (!session) { store.cancelUnconfirmed(target); continue; }
        if (typeof session.session_incarnation !== "string" || !session.session_incarnation) continue;
        if (session.session_incarnation !== target.incarnation) { store.cancelUnconfirmed(target, true); continue; }
        const createdAt = observedCreatedAt(session);
        const current = access(target, "dispatch", createdAt);
        if (!current || outboxCredentialGeneration(current.principal, current.machine) !== generation
          || !this.#credentialActive(candidate) || !this.#extensionGrantActive(candidate, current.principal)) {
          store.refuse(candidate, "outbox-authorization-changed"); continue;
        }
        const provider = sessionProvider(session);
        if (typeof provider !== "string" || !provider) continue;
        if (!isOutboxProvider(provider)) { store.refuse(candidate, "outbox-provider-changed"); continue; }
        if (session.status !== "running") continue;
        const requireIdle = provider === "agy";
        // agy and Codex "!" text goes to the daemon's shell route or nowhere: as a prompt it would start or join a model turn.
        const shell = provider !== "claude" && isShellReply(candidate.item.text);
        const shellCapability = provider === "codex" ? CODEX_SHELL_CAPABILITY : AGY_SHELL_CAPABILITY;
        const shellText = shell && !candidate.extensionGrant && sessionCapabilities(session.capabilities).includes(shellCapability)
          && this.#options.shellAllowed?.(target, current.principal) === true ? normalizeShellReply(candidate.item.text) : null;
        if (shell && shellText === null) { store.refuse(candidate, "outbox-shell-unavailable"); continue; }
        const phase = normalizeActivityTurnState(session.turn_state)?.phase;
        if (phase === "needs_input") this.#notePrompt(target);
        if (this.#overdue(target, candidate.item)) { store.refuse(candidate, "outbox-reply-stale"); continue; }
        if (phase === "needs_input") continue;
        // Only agy must wait for idle. Refresh the whole FIFO while work is observed,
        // so the next round's pre-observation expiry still catches stale outages.
        // A new session stays in `starting` until its first turn, which only this queue can begin.
        // Once its startup is ready the daemon can answer require_idle, so let it decide.
        const awaitsFirstTurn = phase === "starting" && normalizeStartupStatus(session.startup)?.state === "ready";
        if (requireIdle && !isActivityTurnWaitingPhase(phase) && !awaitsFirstTurn) {
          if (phase === "working" || phase === "starting") {
            this.#working.set(this.#turnKey(target), Date.now());
          }
          continue;
        }
        // Resolve the opt-in dynamic scope after every static fence and immediately before
        // the durable claim. Unattempted extension work is refused in place, never submitted
        // against a replacement target; an already-claimed attempt reconciles unchanged.
        if (candidate.extensionGrant && this.#options.extensionScopeActive) {
          const active = await this.#options.extensionScopeActive(target, candidate.extensionGrant, current.principal);
          if (this.#stopped) return;
          if (active !== true) { store.refuse(candidate, "outbox-authorization-changed"); continue; }
          // The scope await is an asynchronous boundary: re-verify the static dispatch fences
          // before the durable claim, exactly as every other await in this loop does.
          const rechecked = access(target, "dispatch", createdAt);
          if (!rechecked || outboxCredentialGeneration(rechecked.principal, rechecked.machine) !== generation
            || !this.#credentialActive(candidate) || !this.#extensionGrantActive(candidate, rechecked.principal)) {
            store.refuse(candidate, "outbox-authorization-changed"); continue;
          }
        }
        const telegramMessageId = observed.telegramMessageId ? store.telegramMessageIdFor(target, candidate.item.id) : undefined;
        if (this.#active.size >= MAX_OPEN_SENDS) continue;
        // Recheck inside the SQLite write transaction shared with credential revocation.
        const authorized = current.principal.interactiveTest ? () => {
          const active = access(target, "dispatch", createdAt);
          return !!active && outboxCredentialGeneration(active.principal, active.machine) === generation;
        } : undefined;
        const requireUnblocked = provider === "codex" && !shell && observed.requireUnblocked;
        const attempt = store.claim(candidate, null, undefined, !requireIdle && !shell, { authorized, requireUnblocked });
        if (!attempt) continue;
        // Nothing awaits a held attempt until the round ends, so a store error must not become an unhandled rejection.
        const submission = this.#submit(attempt, current.machine, generation, createdAt, shellText, {
          require_idle: requireIdle,
          ...(requireUnblocked && { require_unblocked: true }),
          ...(telegramMessageId !== undefined && { telegram_message_id: telegramMessageId }),
        }).catch(() => {});
        submissions.push(submission);
        // The daemon can hold one attempt for its whole deadline, for example while Claude compacts. Other sessions
        // go on after a short wait; the claim keeps this session's later replies in the queue.
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([submission, new Promise<void>(resolve => { timer = setTimeout(resolve, SEND_SHARED_WAIT_MS); })]);
        clearTimeout(timer);
        // A send can take long enough for any session to reach a prompt; list again.
        // A machine whose lookup failed waits for the next round.
        for (const [machine, sessions] of observations) if (sessions) observations.delete(machine);
      }
    } catch {
      // Persistence/observation failure never acknowledges or retries a claim.
      // Do not log payloads, identities or upstream diagnostics.
    } finally {
      this.#running = false;
      this.#round++;
      // Recovery I/O must never block a distinct new user input.
      if (!this.#stopped) {
        if (this.#round % SWEEP_EVERY_ROUNDS === 1) void this.#sweep();
        void this.#reconcile();
        void this.#reconcileRetired();
      }
    }
    // A later round can already run while this one's held attempts finish.
    await Promise.all(submissions);
  }
  /** Post one claimed attempt and settle it from the daemon's answer. */
  async #submit(attempt: OutboxAttempt & { readonly submitDeadlineAt: number }, machine: MachineConfig, generation: string,
    createdAt: string | undefined, shellText: string | null,
    prompt: { require_idle: boolean; require_unblocked?: boolean; telegram_message_id?: string }): Promise<void> {
    const { store, access } = this.#options;
    const { target } = attempt;
    this.#active.add(attempt.item.request_id!);
    try {
      const timeoutMs = attempt.submitDeadlineAt - Date.now();
      if (timeoutMs <= 0) { store.settle(attempt, null); return; }
      const identity = { expected_session_incarnation: target.incarnation, request_id: attempt.item.request_id };
      const result = await daemonFetch(machine,
        `/sessions/${encodeURIComponent(target.sessionId)}/${shellText !== null ? "shell/v1" : "prompt/v2"}`, {
          method: "POST", timeoutMs,
          body: shellText !== null ? { text: shellText, ...identity } : { text: attempt.item.text, ...identity, ...prompt },
        });
      if (this.#stopped) return;
      const after = access(target, "dispatch", createdAt);
      if (!after || outboxCredentialGeneration(after.principal, after.machine) !== generation
        || !this.#credentialActive(attempt) || !this.#extensionGrantActive(attempt, after.principal)) {
        store.settle(attempt, null); return;
      }
      const observed = this.#options.deliveredSendRefusal?.convert(result, attempt) ?? result;
      const envelope = observed.body as { ok?: unknown; error?: { code?: unknown } } | undefined;
      const errorCode = envelope?.error?.code;
      if (observed.status === 409 && errorCode === "request-id-conflict") store.refuse(attempt, "request-id-conflict");
      else if (observed.status === 400 && errorCode === "invalid-json-body") store.refuse(attempt, "keyed-prompt-unsupported");
      else {
        const conflict = observed.status === 409 && envelope?.ok === false;
        store.settle(attempt, outboxReceipt(observed, attempt, false), {
          compaction: conflict && errorCode === CLAUDE_COMPACTION_IN_PROGRESS,
          controlTimeout: conflict && prompt.require_unblocked && errorCode === "structured-prompt-unavailable",
        });
      }
    } catch {
      if (!this.#stopped) store.settle(attempt, null);
    } finally {
      this.#active.delete(attempt.item.request_id!);
      store.endSend(attempt.item.request_id!);
      if (!this.#stopped && store.get(target, attempt.item.id)?.error_code === "agent-blocked") this.#notePrompt(target);
    }
  }
  /** Historical cleanup has its own bounded probes and never holds the dispatch guard. */
  async #sweep(): Promise<void> {
    if (this.#sweeping || this.#stopped) return;
    this.#sweeping = true;
    const { store, access } = this.#options;
    try {
      const observations = new Map<string, Array<Record<string, unknown>> | null>();
      const open = store.targetsWith(["queued", "sending", "unknown", "refused"]);
      const start = this.#sweepCursor < open.length ? this.#sweepCursor : 0;
      this.#sweepCursor = start + SWEEP_TARGETS;
      for (const target of open.slice(start, this.#sweepCursor)) {
        if (this.#stopped) return;
        if (store.candidate(target)) continue;
        const allowed = access(target, "observe");
        if (!allowed) continue;
        const generation = outboxCredentialGeneration(allowed.principal, allowed.machine);
        // A failed lookup skips only that machine's targets in this pass.
        if (!observations.has(target.machine)) {
          observations.set(target.machine, await queueSessions(allowed.machine, this.#reads.signal).catch(() => null));
        }
        const observed = observations.get(target.machine);
        if (this.#stopped) return;
        const current = access(target, "observe");
        if (!current || outboxCredentialGeneration(current.principal, current.machine) !== generation) continue;
        if (!observed) continue;
        const session = observed.find(session => session.id === target.sessionId);
        if (!session) store.cancelUnconfirmed(target);
        else if (typeof session.session_incarnation === "string" && session.session_incarnation
          && session.session_incarnation !== target.incarnation) store.cancelUnconfirmed(target, true);
      }
    } catch {
      // Failed cleanup leaves durable rows for a later successful observation.
    } finally { this.#sweeping = false; }
  }
  async #reconcileRetired(): Promise<void> {
    if (this.#reconcilingRetired || this.#stopped) return;
    this.#reconcilingRetired = true;
    try {
      const observations = new Map<string, Array<Record<string, unknown>> | null>();
      for (const attempt of this.#options.store.reserveRetiredLookups(Date.now(), 4)) {
        if (this.#stopped) return;
        const receipt = await this.#lookupReceipt(attempt, observations);
        if (!this.#stopped && receipt && receipt.outcome !== "pending" && receipt.outcome !== "unknown")
          this.#options.store.settle(attempt, receipt);
      }
    } catch {
      // Leave unresolved evidence intact for the next scheduled check.
    } finally { this.#reconcilingRetired = false; }
  }
  async #lookupReceipt(attempt: OutboxLookup, observations: Map<string, Array<Record<string, unknown>> | null>,
    live?: { backOff(): void; charge(): void }): Promise<PromptReceipt | null | undefined> {
    if (this.#stopped) return;
    const { target } = attempt;
    const { access } = this.#options;
    let createdAt: string | undefined;
    if (this.#options.accessNeedsObservation?.(target)) {
      const observer = access(target, "observe");
      if (!observer) return;
      live?.backOff();
      if (!observations.has(target.machine)) {
        observations.set(target.machine, await queueSessions(observer.machine, this.#reads.signal).catch(() => null));
        if (this.#stopped) return;
      }
      const session = observations.get(target.machine)?.find(session => session.id === target.sessionId
        && session.session_incarnation === target.incarnation);
      if (!session && !live) return;
      createdAt = observedCreatedAt(session);
    }
    const allowed = access(target, "dispatch", createdAt);
    if (!allowed) return;
    const generation = outboxCredentialGeneration(allowed.principal, allowed.machine);
    if (attempt.credentialGeneration !== generation || !this.#credentialActive(attempt)) return null;
    if (this.#stopped) return;
    live?.charge();
    live?.backOff();
    let receipt: PromptReceipt | null = null;
    try {
      const result = await daemonFetch(allowed.machine,
        `/sessions/${encodeURIComponent(target.sessionId)}/prompt/v2/receipts/${encodeURIComponent(attempt.item.request_id!)}?expected_session_incarnation=${encodeURIComponent(target.incarnation)}`,
        { signal: this.#reads.signal });
      receipt = outboxReceipt(result, attempt, true);
    } catch { /* Missing/unavailable claims stay unknown, never replay. */ }
    if (this.#stopped) return;
    const current = access(target, "dispatch", createdAt);
    if (current && outboxCredentialGeneration(current.principal, current.machine) === generation && this.#credentialActive(attempt))
      return receipt;
  }
  async #reconcile(): Promise<void> {
    if (this.#reconciling || this.#stopped) return;
    this.#reconciling = true;
    const { store } = this.#options;
    try {
      const pending: { attempt: OutboxAttempt; tries: number }[] = [];
      const open = new Set<string>();
      for (const target of store.targetsWith(["sending", "unknown"])) {
        for (const attempt of store.uncertain(target)) {
          const requestId = attempt.item.request_id!;
          open.add(requestId);
          const made = this.#lookups.get(requestId);
          if (!this.#active.has(requestId) && (!made || made.due <= this.#round)) pending.push({ attempt, tries: made?.tries ?? 0 });
        }
      }
      for (const requestId of this.#lookups.keys()) if (!open.has(requestId)) this.#lookups.delete(requestId);
      // Fresh claims go first, so old unanswerable ones cannot delay them.
      pending.sort((left, right) => left.tries - right.tries);
      let remaining = LOOKUPS_PER_PASS;
      const observations = new Map<string, Array<Record<string, unknown>> | null>();
      for (const { attempt, tries } of pending) {
        if (this.#stopped || remaining === 0) return;
        const maxDelay = attempt.shell && attempt.item.receipt?.outcome === "pending"
          ? SHELL_PENDING_LOOKUP_MAX_DELAY_ROUNDS : LOOKUP_MAX_DELAY_ROUNDS;
        const backOff = () => this.#lookups.set(attempt.item.request_id!, { tries: tries + 1, due: this.#round + Math.min(2 ** tries, maxDelay) });
        const receipt = await this.#lookupReceipt(attempt, observations, { backOff, charge: () => remaining-- });
        if (!this.#stopped && receipt !== undefined) {
          const wait = store.settle(attempt, receipt, { compaction: true, lookup: true });
          if (wait === "agent-blocked") this.#notePrompt(attempt.target);
        }
      }
    } catch {
      // A failed read cannot manufacture acknowledgement or another dispatch.
    } finally { this.#reconciling = false; }
  }
}
