import { createHash } from "node:crypto";
import type { Admission, HandoverContext } from "./admission.ts";
import { Unfinished, type Clock } from "./clock.ts";
import { RelayEffect, wireReceipt } from "./effects.ts";
import type { HandoverEvent, HandoverState, Identity } from "./events.ts";
import { COPY_MISSING, MAX_EFFECTS, type Effect, type Ledger } from "./ledger.ts";
import { isRowReason, MissingCopy, missing, Refusal, RowRefusal, unresolved } from "./refusal.ts";
import { scanChildren, wireChildren, type Reading } from "./scan.ts";
import { settled, verifiedReceipt, verifyEndpoints } from "./transfer.ts";
import { newUuidV7 } from "./transport.ts";
import { commonOf, type ClientRequest, type Observation, type ScannedChild, type SourceRow, type TransferRequest } from "./wire.ts";

type ClientRow = Omit<SourceRow, "source_revision">;

export interface Applying<R extends ClientRequest = ClientRequest> {
  readonly ctx: HandoverContext;
  readonly clock: Clock;
  readonly caller: Identity;
  readonly request: R;
  /** Repeats the admission. It throws as soon as the caller, the ownership or the placement is no longer valid. */
  readonly check: () => Admission;
  /** Persists the audit intent once, before the first change. */
  readonly intend: () => void;
  /** The same before the end of a decided effect, which an audit that fails must not stop. */
  readonly recover: () => void;
}

/** Whether the journal has exactly this request. */
export const isRecorded = (ledger: Ledger | undefined, caller: Identity, request: ClientRequest): boolean =>
  ledger?.requests.get(request.request_id)?.request_sha256 === digestOf(caller, request);

/** Whether exactly this request, or another copy of it, has changed something or still can. */
export const isTouched = (ledger: Ledger | undefined, caller: Identity, request: ClientRequest): boolean =>
  isRecorded(ledger, caller, request) && ledger!.touched(request.request_id);

export const digestOf = (caller: Identity, request: ClientRequest): string =>
  createHash("sha256").update(JSON.stringify(["child" in request ? "parent" : "transfer", caller, request])).digest("hex");

/** Refuses a key or an endpoint pair that the journal already knows with other content. */
export function assertBindable({ caller, request }: Applying, ledger: Ledger | undefined, state: HandoverState): void {
  const { handover_id, request_id, source, destination } = request;
  const same = (left: Identity, right: Identity): boolean => JSON.stringify(left) === JSON.stringify(right);
  const key = state.requestOwner(request_id);
  const stored = ledger?.requests.get(request_id);
  if ((key !== undefined && key !== handover_id) || (stored && stored.request_sha256 !== digestOf(caller, request))
    || (ledger && !(same(ledger.bound.predecessor.identity, source) && same(ledger.bound.successor.identity, destination)))
    || [...state.ledgers].some(([other, held]) => other !== handover_id && held.holds([source, destination]))) throw new Refusal("handover-binding-conflict");
}

/** Applies one mail batch. Every step is in the journal first, so the same request continues after any interruption. */
export async function applyTransfer(work: Applying<TransferRequest> & Reading): Promise<object> {
  const { ctx, clock, caller, request, check } = work;
  const { handover_id, request_id, source, destination } = request;
  const { evidence } = ctx.authority;
  const { owner, machines } = check();
  evidence.next(handover_id, (ledger, state) => { assertBindable(work, ledger, state); return null; });
  await reconcile(work);

  const observe = async (effect: RelayEffect): Promise<readonly Observation[]> => {
    const results = await Promise.allSettled(machines.map(machine => effect.observe(machine)));
    check();
    const observations = settled(results);
    assertBound(ledger()?.bound, verifyEndpoints(machines, observations, caller, request));
    return observations;
  };
  const sourceOf = (observations: readonly Observation[]): Observation => observations[machines.indexOf(source.machine)]!;
  const effect = (id: string): RelayEffect => new RelayEffect(ctx, clock, owner, id, caller, request);
  const ledger = (): Ledger | undefined => evidence.ledger(handover_id);

  // The pair is held before any row moves. An undecided pair effect of this request keeps its ID. Its hosts compare
  // it with what they saw then, so after a change it is given up and the pair opens once more under a new ID.
  const pair = ledger()?.pair;
  if (pair && !pair.decided) {
    // Another request opened it since the recovery. Only that request may continue it.
    if (pair.opened.request_id !== request_id) throw new Refusal("handover-reconcile-required");
    const current = effect(pair.id);
    try { await openPair(work, current, await observe(current), sourceOf); }
    catch (failure) {
      const { decided } = ledger()!.effects.get(pair.id)!;
      if (!(failure instanceof Refusal && CHANGED.has(failure.code))) throw decided ? failure : unresolved(failure);
      if (!decided) {
        work.intend();
        await current.giveUp(failure.code);
      }
      if (!current.confirmed) throw failure;
    }
  }
  if (!ledger()?.pair || !ledger()!.batches.has(request_id)) {
    const current = effect(newUuidV7());
    await openPair(work, current, await observe(current), sourceOf);
  }

  // Another request can have decided the pair in the meantime. Every host has to confirm it before a message moves.
  if (!ledger()!.done(ledger()!.pair)) throw new Refusal("handover-reconcile-required");

  let moved = false;
  let missingCopy: MissingCopy | null = null;
  for (const row of ledger()!.batches.get(request_id)!) {
    try {
      assertNotRefused(ledger()!, request, row.source_message_id);
      if (ledger()!.mail(row.source_message_id)?.decided?.result === "commit") continue;
      if (await moveRow(work, effect(newUuidV7()), row, observe, sourceOf)) moved = true;
    } catch (failure) {
      check();
      if (failure instanceof RowRefusal) continue;
      if (failure instanceof MissingCopy) { missingCopy = failure; continue; }
      // A lost admission or a spent deadline ends the request. After any other failure the caller still learns
      // about the rows that this request has moved. Without one, the caller learns the failure.
      moved ||= ledger()!.mail(row.source_message_id)?.decided?.result === "commit";
      if (!moved || !(failure instanceof Refusal)) throw failure;
      break;
    }
  }

  if (missingCopy) {
    check();
    throw missingCopy;
  }

  const observed = sourceOf(await observe(effect(newUuidV7())));
  if (!observed.messages!.every(row => verifiedReceipt(row, destination))) throw missing(source.machine, "missing-evidence");
  const { remaining_unread, other_incarnation_unread } = observed;
  const messages = batchRows(ledger()!, request_id, observed.messages!);
  const { apply, final } = request;
  let children: ScannedChild[] | null = null;
  let scanError: Refusal | null = null;
  if (final) {
    // Without time for a scan, the same request first has to finish its batch.
    if (clock.over && messages.some(row => row.state === "queued" || row.state === "delivery-unknown")) throw new Unfinished();
    try {
      children = await scanChildren(work, admission => {
        ctx.authority.checkParticipants(admission.owner, admission.machines);
        return ctx.authority.participants(admission.owner);
      }, endpoints => assertBound(ledger()?.bound, endpoints));
    } catch (failure) {
      // The messages have moved, so only a failure that is not about evidence refuses the request.
      if (!(failure instanceof Refusal) || failure.cause === null) throw failure;
      scanError = failure;
    }
  }
  const complete = children?.length === 0 && remaining_unread === 0 && other_incarnation_unread === 0 && messages.every(row => row.state === "delivered")
    && [...ledger()!.effects.values()].every(effect => ledger()!.closed(effect));
  return { ...commonOf(request), applied: apply, final, complete, remaining_unread, other_incarnation_unread, messages,
    children: children && wireChildren(children), scan_error: scanError && scanError.error(true), rollback_available: false };
}

/** A restart raises the generation, also when a session keeps its identity. */
export function assertBound(bound: Ledger["bound"] | undefined, { predecessor, successor }: ReturnType<typeof verifyEndpoints>): void {
  for (const [held, current] of bound ? [[bound.predecessor, predecessor], [bound.successor, successor]] as const : []) {
    if (held.runtime_generation !== current.runtime_generation) throw new Refusal("session-incarnation-conflict", { machine: held.identity.machine });
  }
}

/** A refused row has one result for each request key. Only a new key asks the hosts again. */
function assertNotRefused(ledger: Ledger, { request_id, destination }: TransferRequest, messageId: string): void {
  const reason = ledger.abortReason(request_id, messageId);
  if (isRowReason(reason)) throw new RowRefusal(reason);
  if (reason === COPY_MISSING) throw new MissingCopy(destination.machine);
}

/** What a daemon answers when an undecided effect no longer matches what it saw before. */
const CHANGED: ReadonlySet<string> = new Set(["lifecycle-changed", "handover-reconcile-required"]);

/** Records the handover, the request and its batch, and holds the pair unless an earlier request did. */
async function openPair(work: Applying<TransferRequest>, effect: RelayEffect, observations: readonly Observation[], sourceOf: (observations: readonly Observation[]) => Observation): Promise<void> {
  const { ctx, caller, request, check, intend } = work;
  const { handover_id, request_id } = request;
  const { evidence } = ctx.authority;
  const { predecessor, successor } = verifyEndpoints(effect.machines, observations, caller, request);
  intend();
  const { owner } = check();
  const { placement_revision, participants } = ctx.authority.participants(owner);
  const versions = { source: { identity: predecessor.identity, runtime_generation: predecessor.runtime_generation },
    destination: { identity: successor.identity, runtime_generation: successor.runtime_generation } };
  const offered = sourceOf(observations).messages!;
  const unresolved = offered.some(row => row.state === "blocked" || row.state === "rejected");
  const rows = offered.filter(row => row.state === "eligible").map(({ source_message_id, source_revision }) => ({ source_message_id, source_revision }));
  const step = (derive: (recorded: Ledger | undefined) => Pick<HandoverEvent, "kind" | "payload"> & { effect_id?: string } | null): void =>
    evidence.next(handover_id, (recorded, state) => {
      assertBindable(work, recorded, state);
      const event = derive(recorded);
      return event && { effect_id: null, ...event, handover_id } as HandoverEvent;
    });
  step(recorded => recorded ? null : { kind: "handover-bound", payload: { owner, participants: [...participants], placement_revision, predecessor: versions.source, successor: versions.destination } });
  step(recorded => recorded!.requests.has(request_id) ? null : { kind: "request-bound", payload: {
    request_id, caller, operation: "transfer", direction: "forward", final: request.final, request_sha256: digestOf(caller, request) } });
  step(recorded => recorded!.batches.has(request_id) ? null : { kind: "batch-recorded", payload: { request_id, rows, unresolved } });
  step(recorded => {
    if (recorded!.pair) return null;
    assertRoom(ctx, recorded!);
    return { kind: "effect-opened", effect_id: effect.id, payload: { request_id, direction: "forward", ...versions, target: { kind: "pair" } } };
  });
  const pair = evidence.ledger(handover_id)!.pair!;
  if (pair.decided) return;
  // Another request can have opened the pair first. Its effect is not this one.
  if (pair.id !== effect.id) throw new Refusal("handover-reconcile-required");
  await effect.prepare(check);
  await effect.settle();
}

export function assertRoom(ctx: HandoverContext, ledger: Ledger): void {
  if (ledger.effects.size >= MAX_EFFECTS) throw missing(ctx.authorityKey, "limit-exceeded");
}

/** Moves one message. False means that its source no longer offers exactly this row. */
async function moveRow({ ctx, request, check, intend }: Applying<TransferRequest>, effect: RelayEffect, row: { source_message_id: string; source_revision: string },
  observe: (effect: RelayEffect) => Promise<readonly Observation[]>, sourceOf: (observations: readonly Observation[]) => Observation): Promise<boolean> {
  const { handover_id, request_id } = request;
  const offered = sourceOf(await observe(effect)).messages!.find(({ source_message_id }) => source_message_id === row.source_message_id);
  if (offered?.state !== "eligible" || offered.source_revision !== row.source_revision) return false;
  intend();
  let opened = false;
  ctx.authority.evidence.next(handover_id, recorded => {
    // The same request can run twice at the same time.
    assertNotRefused(recorded!, request, row.source_message_id);
    const other = recorded!.mail(row.source_message_id);
    if (other && other.decided?.result !== "abort") return null;
    assertRoom(ctx, recorded!);
    opened = true;
    const { predecessor, successor } = recorded!.bound;
    return { kind: "effect-opened", handover_id, effect_id: effect.id, payload: {
      request_id, direction: "forward", source: predecessor, destination: successor, target: { kind: "mail", ...row } } };
  });
  // The same message is already on its way for another request.
  if (!opened) throw new Refusal("handover-reconcile-required");
  await effect.prepare(check);
  await effect.settle();
  return true;
}

/**
 * Finishes what earlier attempts left. A recorded decision is sent again to every host that has not confirmed it.
 * An undecided effect is aborted, except the pair effect of the same request, which continues under its ID.
 */
export async function reconcile({ ctx, clock, request, intend, recover }: Applying): Promise<void> {
  const ledger = ctx.authority.evidence.ledger(request.handover_id);
  for (const effect of ledger?.effects.values() ?? []) {
    const current = RelayEffect.recorded(ctx, clock, request.handover_id, ledger!, effect);
    if (effect.decided) {
      if (effect.settled.size === current.machines.length) continue;
      recover();
      await current.settle();
    } else if (effect.opened.target.kind !== "pair" || effect.opened.request_id !== request.request_id) {
      intend();
      await current.abort("handover-reconcile-required", true);
    }
  }
}

/** The batch of this request in its recorded order, then the rows that this source cannot move. */
function batchRows(ledger: Ledger, requestId: string, current: readonly SourceRow[]): ClientRow[] {
  const batch = ledger.batches.get(requestId)!;
  const visible = new Map(current.map(({ source_revision, ...row }) => [row.source_message_id, { revision: source_revision, row }]));
  const rows = batch.flatMap(({ source_message_id, source_revision }): ClientRow[] => {
    const row = { source_message_id, destination_message_id: null, state: "queued" as const, reason: null, receipt: null };
    const reason = ledger.abortReason(requestId, source_message_id);
    if (isRowReason(reason)) return [{ ...row, state: new RowRefusal(reason).state, reason }];
    const effect = ledger.mail(source_message_id);
    const copy = effect?.reserved?.delivery?.destination_message_id ?? null;
    const receipt = effect && receiptOf(effect, ledger);
    if (receipt) return [{ ...row, destination_message_id: receipt.message_id, state: "delivered", reason: effect.reserved?.delivery?.already_forwarded ? "already-forwarded" : null, receipt: wireReceipt(receipt) }];
    if (effect?.decided?.result === "commit") return [{ ...row, destination_message_id: copy, state: "delivery-unknown", reason: "delivery-unknown" }];
    const shown = visible.get(source_message_id);
    // A row that is gone has expired, and a changed one needs a new batch. The unread count still has the latter.
    return shown?.revision === source_revision ? [shown.row.state === "eligible" ? row : shown.row] : [];
  });
  const batched = new Set(batch.map(row => row.source_message_id));
  return [...rows, ...[...visible.values()].map(({ row }) => row).filter(row => !batched.has(row.source_message_id) && (row.state === "blocked" || row.state === "rejected"))];
}

const receiptOf = (effect: Effect, ledger: Ledger) => effect.settled.get(ledger.bound.successor.identity.machine)?.receipt ?? null;
