import { createHash } from "node:crypto";
import type { Admission, HandoverContext } from "./admission.ts";
import { recordResumes } from "./chain.ts";
import { Unfinished, type Clock } from "./clock.ts";
import { close, continueRelease } from "./close.ts";
import { RelayEffect, wireReceipt } from "./effects.ts";
import type { HandoverEvent, HandoverState, Identity } from "./events.ts";
import { COPY_MISSING, MAX_EFFECTS, type Direction, type Effect, type Ledger } from "./ledger.ts";
import { CLOSED, isRowReason, MissingCopy, missing, Refusal, RowRefusal, scanFailure, unresolved } from "./refusal.ts";
import { scanChildren, wireChildren, type Reading } from "./scan.ts";
import { assertDirection, settled, verifiedReceipt, verifyEndpoints } from "./transfer.ts";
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
  /** Tells the audit that a released handover answers again with what its journal has. */
  readonly replayed: () => void;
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
  const { handover_id, request_id, direction, source, destination } = request;
  const key = state.requestOwner(request_id);
  const stored = ledger?.requests.get(request_id);
  if ((key !== undefined && key !== handover_id) || (stored && stored.request_sha256 !== digestOf(caller, request))) throw new Refusal("handover-binding-conflict");
  // After the deletion of the predecessor, a recorded request still gets its answer.
  if (!stored || !ledger!.deletion) assertDirection(ledger, direction);
  // A released handover only answers, so its sessions can be in another one by now.
  if ((ledger && !ledger.joins(request))
    || (!ledger?.released && [...state.ledgers].some(([other, held]) => other !== handover_id && held.holds([source, destination])))) throw new Refusal("handover-binding-conflict");
  if (ledger?.released && !stored) throw new Refusal("handover-rollback-forbidden");
}

/** Applies one mail batch. Every step is in the journal first, so the same request continues after any interruption. */
export async function applyTransfer(work: Applying<TransferRequest> & Reading): Promise<object> {
  const { ctx, clock, caller, request, check } = work;
  const { handover_id, request_id, direction, source } = request;
  const { evidence } = ctx.authority;
  const { owner, machines } = check();
  await continueRelease(work);
  evidence.next(handover_id, (ledger, state) => { assertBindable(work, ledger, state); return null; });
  await reconcile(work);
  if (evidence.ledger(handover_id)?.released) return answerReleased(work);

  const observe = async (effect: RelayEffect): Promise<readonly Observation[]> => {
    const results = await Promise.allSettled(machines.map(machine => effect.observe(machine)));
    check();
    const observations = settled(results);
    verifyEndpoints(machines, observations, caller, request, ledger());
    return observations;
  };
  const sourceOf = (observations: readonly Observation[]): Observation => observations[machines.indexOf(source.machine)]!;
  const effect = (id: string): RelayEffect => new RelayEffect(ctx, clock, owner, id, caller, request);
  const ledger = (): Ledger | undefined => evidence.ledger(handover_id);

  // The pair is held before any row moves. An undecided pair effect of this request keeps its ID. Its hosts compare
  // it with what they saw then, so after a change it is given up and the pair opens once more under a new ID.
  const pair = ledger()?.pair(direction);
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
  if (!ledger()?.pair(direction) || !ledger()!.batches.has(request_id)) {
    const current = effect(newUuidV7());
    await openPair(work, current, await observe(current), sourceOf);
  }

  // Another request can have decided the pair in the meantime. Every host has to confirm it before a message moves.
  if (!ledger()!.done(ledger()!.pair(direction))) throw new Refusal("handover-reconcile-required");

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

  const batches = ledger()!.batches.size;
  const observations = await observe(effect(newUuidV7()));
  const endpoints = verifyEndpoints(machines, observations, caller, request, ledger());
  const observed = sourceOf(observations);
  if (!observed.messages!.every(row => verifiedReceipt(row, request, ledger()))) throw missing(source.machine, "missing-evidence");
  const { remaining_unread, other_incarnation_unread } = observed;
  const messages = batchRows(ledger()!, request_id, observed.messages!);
  const { apply, final } = request;
  let children: ScannedChild[] | null = null;
  let scanError: Refusal | null = null;
  if (final || direction === "rollback") {
    // Without time for a scan, the same request first has to finish its batch.
    if (clock.over && messages.some(row => row.state === "queued" || row.state === "delivery-unknown")) throw new Unfinished();
    try {
      children = await scanChildren(work, admission => {
        ctx.authority.checkParticipants(admission.owner, admission.machines);
        return ctx.authority.participants(admission.owner);
      });
    } catch (failure) {
      // The messages have moved, so only a failure that is not about evidence refuses the request.
      if (!(failure instanceof Refusal) || failure.cause === null) throw failure;
      scanError = failure;
    }
  }
  const complete = children?.length === 0 && remaining_unread === 0 && other_incarnation_unread === 0 && messages.every(row => row.state === "delivered")
    && [...ledger()!.effects.values()].every(effect => ledger()!.closed(effect));
  const scan_error = scanError && scanFailure(scanError);
  // The deletion has ended the rollback, so nothing that the scan found can delay the end. The operator moves those children.
  if (endpoints.deleted || (complete && direction === "rollback")) {
    await (endpoints.deleted ? close(work, batches, { kind: "close", reason: "predecessor-deleted", children, scan_error }, endpoints) : close(work, batches, { kind: "close", reason: "rollback-complete" }));
    check();
  }
  return { ...commonOf(request), applied: apply, final, complete, remaining_unread, other_incarnation_unread, messages,
    children: children && wireChildren(children), scan_error, rollback_available: ctx.config.handover!.stage === "reversible" };
}

/**
 * Answers a recorded request once the handover is released. Its hosts no longer count or scan for it, so the answer has
 * what was proved when the release began. What a scan found belongs to the request that made it, and the journal has only
 * that of the release.
 */
function answerReleased({ ctx, request, check, replayed }: Applying<TransferRequest>): object {
  const { request_id, direction, final } = request;
  const ledger = ctx.authority.evidence.ledger(request.handover_id)!;
  if (!ledger.batches.has(request_id)) throw new Refusal(direction === "forward" ? "handover-order-invalid" : "handover-rollback-forbidden");
  check();
  replayed();
  const messages = batchRows(ledger, request_id, []);
  const { deletion } = ledger;
  const { children, scan_error } = !deletion ? { children: [], scan_error: null } : deletion.requestId === request_id ? deletion.target
    : { children: null, scan_error: final ? scanFailure(missing(ctx.authorityKey, "missing-evidence", CLOSED)) : null };
  return { ...commonOf(request), applied: true, final, complete: !deletion || (children?.length === 0 && messages.every(row => row.state === "delivered")), remaining_unread: 0, other_incarnation_unread: 0,
    messages, children: children && wireChildren(children), scan_error, rollback_available: ctx.config.handover!.stage === "reversible" };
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
  const { handover_id, request_id, direction } = request;
  const { evidence } = ctx.authority;
  const { source, destination, resumes } = verifyEndpoints(effect.machines, observations, caller, request, evidence.ledger(handover_id));
  intend();
  const { owner } = check();
  const { placement_revision, participants } = ctx.authority.participants(owner);
  const versions = { source: { identity: source.identity, runtime_generation: source.runtime_generation },
    destination: { identity: destination.identity, runtime_generation: destination.runtime_generation } };
  const offered = sourceOf(observations).messages!;
  const unresolved = offered.some(row => row.state === "blocked" || row.state === "rejected");
  const rows = offered.filter(row => row.state === "eligible").map(({ source_message_id, source_revision }) => ({ source_message_id, source_revision }));
  const step = (derive: (recorded: Ledger | undefined) => Pick<HandoverEvent, "kind" | "payload"> & { effect_id?: string } | null): void =>
    evidence.next(handover_id, (recorded, state) => {
      assertBindable(work, recorded, state);
      // A batch that starts now would be missing from the proof on which the release relies.
      if (recorded?.closing) throw new Refusal("handover-reconcile-required");
      const event = derive(recorded);
      return event && { effect_id: null, ...event, handover_id } as HandoverEvent;
    });
  step(recorded => recorded ? null : { kind: "handover-bound", payload: { owner, participants: [...participants], placement_revision, predecessor: versions.source, successor: versions.destination } });
  recordResumes(resumes, step);
  step(recorded => recorded!.requests.has(request_id) ? null : { kind: "request-bound", payload: {
    request_id, caller, operation: "transfer", direction, final: request.final, request_sha256: digestOf(caller, request) } });
  step(recorded => recorded!.batches.has(request_id) ? null : { kind: "batch-recorded", payload: { request_id, rows, unresolved } });
  step(recorded => {
    if (recorded!.pair(direction)) return null;
    // Another request can have opened an effect since the recovery. The first reversal waits for the end of all of them.
    if (direction === "rollback" && ![...recorded!.effects.values()].every(other => recorded!.closed(other))) throw new Refusal("handover-reconcile-required");
    assertRoom(ctx, recorded!, direction);
    return { kind: "effect-opened", effect_id: effect.id, payload: { request_id, direction, ...versions, target: { kind: "pair" } } };
  });
  const pair = evidence.ledger(handover_id)!.pair(direction)!;
  if (pair.decided) return;
  // Another request can have opened the pair first. Its effect is not this one.
  if (pair.id !== effect.id) throw new Refusal("handover-reconcile-required");
  await effect.prepare(check);
  await effect.settle();
}

/** The effects of one direction never take the room of the other one, and a close takes none. Nothing starts beside a close. */
export function assertRoom(ctx: HandoverContext, ledger: Ledger, direction: Direction): void {
  if (ledger.closing) throw new Refusal("handover-reconcile-required");
  if ([...ledger.effects.values()].filter(({ opened }) => opened.direction === direction && opened.target.kind !== "close").length >= MAX_EFFECTS) throw missing(ctx.authorityKey, "limit-exceeded");
}

/** Moves one message. False means that its source no longer offers exactly this row. */
async function moveRow({ ctx, request, check, intend }: Applying<TransferRequest>, effect: RelayEffect, row: { source_message_id: string; source_revision: string },
  observe: (effect: RelayEffect) => Promise<readonly Observation[]>, sourceOf: (observations: readonly Observation[]) => Observation): Promise<boolean> {
  const { handover_id, request_id, direction } = request;
  const offered = sourceOf(await observe(effect)).messages!.find(({ source_message_id }) => source_message_id === row.source_message_id);
  if (offered?.state !== "eligible" || offered.source_revision !== row.source_revision) return false;
  intend();
  let opened = false;
  ctx.authority.evidence.next(handover_id, recorded => {
    assertDirection(recorded, direction);
    // The same request can run twice at the same time.
    assertNotRefused(recorded!, request, row.source_message_id);
    const other = recorded!.mail(row.source_message_id);
    if (other && other.decided?.result !== "abort") return null;
    assertRoom(ctx, recorded!, direction);
    opened = true;
    return { kind: "effect-opened", handover_id, effect_id: effect.id, payload: {
      request_id, direction, ...recorded!.current(direction), target: { kind: "mail", ...row } } };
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
export async function reconcile(work: Applying): Promise<void> {
  const { ctx, clock, request, intend, recover } = work;
  const ledger = ctx.authority.evidence.ledger(request.handover_id);
  // Every other effect was closed before the release began, and that one has been sent by now.
  if (ledger?.released) return;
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
    const receipt = effect && receiptOf(effect);
    if (receipt) return [{ ...row, destination_message_id: receipt.message_id, state: "delivered", reason: effect.reserved?.delivery?.already_forwarded ? "already-forwarded" : null, receipt: wireReceipt(receipt) }];
    if (effect?.decided?.result === "commit") return [{ ...row, destination_message_id: copy, state: "delivery-unknown", reason: "delivery-unknown" }];
    const shown = visible.get(source_message_id);
    // A row that is gone has expired, and a changed one needs a new batch. The unread count still has the latter.
    return shown?.revision === source_revision ? [shown.row.state === "eligible" ? row : shown.row] : [];
  });
  const batched = new Set(batch.map(row => row.source_message_id));
  return [...rows, ...[...visible.values()].map(({ row }) => row).filter(row => !batched.has(row.source_message_id) && (row.state === "blocked" || row.state === "rejected"))];
}

const receiptOf = ({ opened, settled }: Effect) => settled.get(opened.destination.identity.machine)?.receipt ?? null;
