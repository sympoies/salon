import { normalizeActivityTurnState } from "@agent-console/shared/activity";
import { isOutboxProvider } from "@agent-console/shared/api";
import { createHash } from "node:crypto";
import { normalizePromptReceipt, type PromptReceipt } from "@agent-console/shared/prompt-receipt";
import { CLAUDE_COMPACTION_IN_PROGRESS } from "@agent-console/shared/shared-outbox";
import type { MachineConfig, PrincipalConfig } from "./config.ts";
import { daemonFetch, type DaemonResult } from "./upstream.ts";
import { OutboxStore, type ExtensionOutboxGrant, type OutboxAttempt, type OutboxTarget } from "./outboxStore.ts";

export function outboxCredentialGeneration(principal: PrincipalConfig, machine: MachineConfig): string {
  // Never persist credentials. A reissued credential or repointed machine must
  // not silently inherit permission to submit old server-accepted text.
  return createHash("sha256").update(JSON.stringify([principal.token, machine.url, machine.token])).digest("hex");
}

export function outboxReceipt(result: DaemonResult, attempt: OutboxAttempt, lookup: boolean): PromptReceipt | null {
  const body = result.body as { ok?: unknown; data?: { receipt?: unknown; submitted?: unknown; command_dispatched?: unknown; pending?: unknown; session_incarnation?: unknown };
    error?: { details?: { receipt?: unknown } } } | undefined;
  const expected = { request_id: attempt.item.request_id!, session_id: attempt.target.sessionId,
    session_incarnation: attempt.target.incarnation };
  const receipt = normalizePromptReceipt(lookup ? body?.data?.receipt : body?.data?.receipt ?? body?.error?.details?.receipt, expected);
  const success = result.status >= 200 && result.status < 300 && body?.ok === true;
  // Only a daemon-gated delivery reports how it was gated.
  if (!receipt || (receipt.outcome === "submitted" && attempt.idleBoundary !== null && !attempt.observedIdleOnly
    && receipt.delivery_kind !== "idle_boundary")) return null;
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

const IDLE_BOUNDARY_CAPABILITY = "agent-session.reply-delivery.idle-boundary.v1";
const IDLE_BOUNDARY_TOKEN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
async function queueSessions(machine: MachineConfig): Promise<Array<Record<string, unknown>> | null> {
  const response = await daemonFetch(machine, "/sessions", { timeoutMs: 3_000 });
  const body = response.body as { ok?: unknown; data?: { sessions?: unknown } } | undefined;
  if (response.status !== 200 || body?.ok !== true || !Array.isArray(body.data?.sessions)) return null;
  const sessions = body.data.sessions;
  if (!sessions.every((value): value is Record<string, unknown> => value !== null && typeof value === "object"
    && !Array.isArray(value) && typeof (value as Record<string, unknown>).id === "string")) return null;
  if (new Set(sessions.map(session => session.id)).size !== sessions.length) return null;
  return sessions;
}
/** The daemon omits this for sessions it cannot gate, whatever the runtime. */
const offersIdleBoundary = (session: Record<string, unknown>) =>
  Array.isArray(session.capabilities) && session.capabilities.includes(IDLE_BOUNDARY_CAPABILITY);
function idleBoundary(session: Record<string, unknown>): string | null {
  const boundary = session.idle_ready_boundary as { token?: unknown; generation?: unknown } | null | undefined;
  return offersIdleBoundary(session)
    && typeof boundary?.token === "string" && IDLE_BOUNDARY_TOKEN.test(boundary.token)
    && typeof boundary.generation === "string" && /^(0|[1-9][0-9]*)$/.test(boundary.generation)
    ? boundary.token : null;
}

/**
 * agent-session v1.46.8 refuses an inner newline on a Claude pane's guarded
 * path (`send-text-multiline`); it ignores trailing line breaks.
 */
const hasInnerNewline = (text: string) => /[\r\n]/.test(text.replace(/[\r\n]+$/, ""));

/**
 * agent-session v1.46.8 can leave an idle session without a boundary for as long
 * as it stays idle. This many rounds of one idle period without one is enough.
 */
const IDLE_ROUNDS_WITHOUT_BOUNDARY = 5;
/**
 * `busy` is a running turn or its prompt. `idle` marks one idle period the daemon
 * saw rather than guessed. Neither means the state cannot be confirmed.
 */
function observedTurn(session: Record<string, unknown>): { readonly busy: boolean; readonly idle?: string } {
  const turn = normalizeActivityTurnState(session.turn_state);
  if (turn?.phase === "working" || turn?.phase === "needs_input") return { busy: true };
  return turn?.phase === "waiting" && !turn.current_turn && turn.source.confidence !== "inferred"
    ? { busy: false, idle: turn.phase_changed_at } : { busy: false };
}

/** Older than this, a reply is never sent without the idle gate unless the owner retries it. */
const UNGATED_MAX_WAIT_MS = 5 * 60_000;
/**
 * A gateable session without a boundary counts the limit above from the later of
 * admission and its idle period, so a reply can wait out a turn. This caps that
 * wait, and the wait on a state that cannot be confirmed, from admission or Retry.
 */
const NO_BOUNDARY_MAX_AGE_MS = 15 * 60_000;

// Cleanup of old rows is spread over rounds so it can never occupy the event loop.
const SWEEP_EVERY_ROUNDS = 15;
const SWEEP_TARGETS = 32;
const LOOKUPS_PER_PASS = 16;
const LOOKUP_MAX_DELAY_ROUNDS = 150;

interface DispatchAccess { readonly machine: MachineConfig; readonly principal: PrincipalConfig }
export interface OutboxDispatchOptions {
  readonly store: OutboxStore;
  /** Check machine access for observation and exact ownership for dispatch, including after I/O. */
  readonly access: (target: OutboxTarget, purpose: "observe" | "dispatch") => DispatchAccess | null;
  readonly intervalMs?: number;
  /** A public issuing-device identity is not an authorization credential. */
  readonly deviceActive?: (id: string, principal: string) => boolean;
  readonly extensionGrantActive?: (target: OutboxTarget, grant: ExtensionOutboxGrant, principal: PrincipalConfig) => boolean;
}

/** A durable claim is never re-POSTed, even if the process died before POST. */
export class SharedOutboxDispatcher {
  readonly #options: OutboxDispatchOptions;
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  #reconciling = false;
  #sweeping = false;
  #stopped = false;
  #round = 0;
  #sweepCursor = 0;
  /** Receipt lookups already made per request ID; restart simply looks up again. */
  readonly #lookups = new Map<string, { tries: number; due: number }>();
  readonly #active = new Set<string>();
  /** Consecutive rounds a target's next reply saw one idle period without a boundary; restart recounts. */
  readonly #idle = new Map<string, { mark: string; rounds: number }>();
  /** The idle period that already took one delivery on each target; a restart forgets it. */
  readonly #released = new Map<string, string>();
  constructor(options: OutboxDispatchOptions) { this.#options = options; }
  #credentialActive(attempt: OutboxAttempt): boolean {
    return attempt.deviceId === null || this.#options.deviceActive?.(attempt.deviceId, attempt.target.principalId) === true;
  }
  #extensionGrantActive(attempt: OutboxAttempt, principal: PrincipalConfig): boolean {
    return !attempt.extensionGrant || this.#options.extensionGrantActive?.(attempt.target, attempt.extensionGrant, principal) === true;
  }
  /** One listing, remembering every session it shows as gateable, with or without waiting replies. */
  async #observe(name: string, machine: MachineConfig): Promise<Array<Record<string, unknown>> | null> {
    const sessions = await queueSessions(machine);
    if (this.#stopped) return sessions;
    for (const session of sessions ?? []) {
      if (offersIdleBoundary(session) && typeof session.session_incarnation === "string" && session.session_incarnation) {
        this.#options.store.noteGateable(name, session.id as string, session.session_incarnation);
      }
    }
    return sessions;
  }
  /** Whether the next reply has now seen enough of one idle period that offers no boundary. */
  #idleWithoutBoundary(candidate: OutboxAttempt, since: string): boolean {
    const key = JSON.stringify(candidate.target);
    const mark = JSON.stringify([candidate.item.id, candidate.item.revision, since]);
    const seen = this.#idle.get(key);
    const rounds = seen?.mark === mark ? seen.rounds + 1 : 1;
    this.#idle.set(key, { mark, rounds });
    return rounds >= IDLE_ROUNDS_WITHOUT_BOUNDARY;
  }
  start(): void {
    this.#timer = setInterval(() => void this.tick(), this.#options.intervalMs ?? 2_000);
    this.#timer.unref();
  }
  stop(): void { this.#stopped = true; clearInterval(this.#timer); }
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
    try {
      store.expireCompactionRetries();
      // One observation per machine per round; every target still checks its
      // current ownership/generation again after each asynchronous boundary.
      const observations = new Map<string, Array<Record<string, unknown>> | null>();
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
        // A gateable session with no boundary is sent on the edge's own observation, so never
        // reuse a listing an earlier target's send may have outlived.
        const listed = observations.get(target.machine)?.find(session => session.id === target.sessionId);
        if (!observations.has(target.machine) || (listed && !idleBoundary(listed) && store.wasGateable(target))) {
          observations.set(target.machine, await this.#observe(target.machine, allowed.machine));
        }
        const observed = observations.get(target.machine);
        if (this.#stopped) return;
        const observer = access(target, "observe");
        if (!observer || outboxCredentialGeneration(observer.principal, observer.machine) !== generation) continue;
        if (!observed) continue;
        const session = observed.find(session => session.id === target.sessionId);
        if (!session) { store.cancelUnconfirmed(target); continue; }
        if (typeof session.session_incarnation !== "string" || !session.session_incarnation) continue;
        if (session.session_incarnation !== target.incarnation) { store.cancelUnconfirmed(target, true); continue; }
        const current = access(target, "dispatch");
        if (!current || outboxCredentialGeneration(current.principal, current.machine) !== generation
          || !this.#credentialActive(candidate) || !this.#extensionGrantActive(candidate, current.principal)) {
          store.refuse(candidate, "outbox-authorization-changed"); continue;
        }
        const provider = (session.provider_resume as { provider?: unknown } | undefined)?.provider ?? session.agent;
        if (typeof provider !== "string" || !provider) continue;
        if (!isOutboxProvider(provider)) { store.refuse(candidate, "outbox-provider-changed"); continue; }
        if (session.status !== "running") continue;
        // A session never seen with the capability cannot be gated: send once, ungated, and
        // let the daemon deliver it or refuse it visibly. One that has shown it waits for a
        // boundary while it is busy, but not for ever once it is idle.
        const gateable = store.wasGateable(target);
        const boundary = idleBoundary(session);
        const key = JSON.stringify(target);
        const turn = observedTurn(session);
        if (boundary || turn.idle === undefined) this.#idle.delete(key);
        if (!boundary) {
          // Without a gate an old reply, possibly already re-sent by hand, would go out at once.
          const admitted = store.waitingSince(candidate);
          let stale = Date.now() - admitted > UNGATED_MAX_WAIT_MS;
          if (gateable) {
            if (turn.busy) continue;
            const aged = Date.now() - admitted > NO_BOUNDARY_MAX_AGE_MS;
            if (turn.idle === undefined) {
              if (aged) store.refuse(candidate, "outbox-reply-stale");
              continue;
            }
            if (!this.#idleWithoutBoundary(candidate, turn.idle)) continue;
            stale = aged || Date.now() - Math.max(admitted, Date.parse(turn.idle)) > UNGATED_MAX_WAIT_MS;
          }
          if (stale) { store.refuse(candidate, "outbox-reply-stale"); continue; }
          // The daemon may not show the first reply's turn yet, and a second would join it.
          if (gateable && this.#released.get(key) === turn.idle) continue;
        }
        // Claude cannot take multi-line text on the gated path. Still try it first: a
        // `send-text-multiline` refusal comes only after the daemon saw the session idle
        // with an empty composer (agent-session v1.46.8), so the ungated send follows a
        // live check rather than the listed boundary, which may be stale.
        const gatedProbe = boundary !== null && provider === "claude" && hasInnerNewline(candidate.item.text);
        const attempt = store.claim(candidate, boundary, undefined, !boundary);
        if (!attempt) continue;
        this.#idle.delete(key);
        await this.#post(attempt, current.machine, generation, gatedProbe);
        if (this.#stopped) continue;
        const probed = gatedProbe ? store.candidate(target) : undefined;
        if (probed && probed.item.id === attempt.item.id && probed.item.error_code === "send-text-multiline") {
          const ungated = store.claim(probed, boundary, undefined, true);
          if (ungated) await this.#post(ungated, current.machine, generation, false);
          if (this.#stopped) continue;
        }
        // A delivery starts the queue's own turn; a refusal or retry leaves the period unused.
        const state = store.get(target, attempt.item.id)?.state;
        if (turn.idle !== undefined && state !== "refused" && state !== "queued") this.#released.set(key, turn.idle);
      }
    } catch {
      // Persistence/observation failure never acknowledges or retries a claim.
      // Do not log payloads, identities or upstream diagnostics.
    } finally {
      this.#running = false;
      this.#round++;
      // Recovery I/O must never block a distinct new user input.
      if (this.#round % SWEEP_EVERY_ROUNDS === 1) void this.#sweep();
      void this.#reconcile();
    }
  }
  /** Send one claimed attempt and record its outcome. */
  async #post(attempt: OutboxAttempt & { readonly submitDeadlineAt: number }, machine: MachineConfig, generation: string,
    gatedProbe: boolean): Promise<void> {
    const { store, access } = this.#options;
    const { target } = attempt;
    this.#active.add(attempt.item.request_id!);
    try {
      const timeoutMs = attempt.submitDeadlineAt - Date.now();
      if (timeoutMs <= 0) { store.settle(attempt, null); return; }
      // No boundary is sent when the daemon is not asked to gate.
      const result = await daemonFetch(machine, `/sessions/${encodeURIComponent(target.sessionId)}/prompt/v2`, {
        method: "POST", timeoutMs,
        body: { text: attempt.item.text, expected_session_incarnation: target.incarnation,
          request_id: attempt.item.request_id,
          ...(attempt.observedIdleOnly ? { require_idle: false } : { require_idle: true, expected_idle_ready_boundary: attempt.idleBoundary }) },
      });
      if (this.#stopped) return;
      const after = access(target, "dispatch");
      if (!after || outboxCredentialGeneration(after.principal, after.machine) !== generation
        || !this.#credentialActive(attempt) || !this.#extensionGrantActive(attempt, after.principal)) {
        store.settle(attempt, null); return;
      }
      const envelope = result.body as { ok?: unknown; error?: { code?: unknown } } | undefined;
      const errorCode = envelope?.error?.code;
      if (result.status === 409 && errorCode === "request-id-conflict") store.refuse(attempt, "request-id-conflict");
      else if (result.status === 400 && errorCode === "invalid-json-body") store.refuse(attempt, "keyed-prompt-unsupported");
      else store.settle(attempt, outboxReceipt(result, attempt, false),
        result.status === 409 && envelope?.ok === false && errorCode === CLAUDE_COMPACTION_IN_PROGRESS, gatedProbe);
    } catch {
      if (!this.#stopped) store.settle(attempt, null);
    } finally { this.#active.delete(attempt.item.request_id!); }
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
        if (!observations.has(target.machine)) observations.set(target.machine, await this.#observe(target.machine, allowed.machine));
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
  async #reconcile(): Promise<void> {
    if (this.#reconciling || this.#stopped) return;
    this.#reconciling = true;
    const { store, access } = this.#options;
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
      for (const { attempt, tries } of pending) {
        if (this.#stopped || remaining === 0) return;
        const { target } = attempt;
        const allowed = access(target, "dispatch");
        if (!allowed) continue;
        const generation = outboxCredentialGeneration(allowed.principal, allowed.machine);
        if (attempt.credentialGeneration !== generation || !this.#credentialActive(attempt)) { store.settle(attempt, null); continue; }
        remaining--;
        this.#lookups.set(attempt.item.request_id!, { tries: tries + 1, due: this.#round + Math.min(2 ** tries, LOOKUP_MAX_DELAY_ROUNDS) });
        let receipt: PromptReceipt | null = null;
        try {
          const result = await daemonFetch(allowed.machine,
            `/sessions/${encodeURIComponent(target.sessionId)}/prompt/v2/receipts/${encodeURIComponent(attempt.item.request_id!)}?expected_session_incarnation=${encodeURIComponent(target.incarnation)}`);
          receipt = outboxReceipt(result, attempt, true);
        } catch { /* Missing/unavailable claims stay unknown, never replay. */ }
        if (this.#stopped) return;
        const current = access(target, "dispatch");
        if (current && outboxCredentialGeneration(current.principal, current.machine) === generation && this.#credentialActive(attempt)) {
          store.settle(attempt, receipt, true);
        }
      }
    } catch {
      // A failed read cannot manufacture acknowledgement or another dispatch.
    } finally { this.#reconciling = false; }
  }
}
