import { verifyChain, verifyDeleted } from "./chain.ts";
import type { Identity } from "./events.ts";
import { endpointsOf, sameSession, sinceCreation, type Direction, type Endpoint, type Launch, type Ledger, type Resume } from "./ledger.ts";
import { missing, Refusal } from "./refusal.ts";
import { scanChildren, wireChildren, type Reading } from "./scan.ts";
import { callDaemon, newUuidV7 } from "./transport.ts";
import { commonOf, parseTransferObservation, ROLE, sameIdentity, type Attested, type ClientRequest, type Observation, type ParentRequest, type Runtime, type SourceRow } from "./wire.ts";

/** Throws the first evidence failure in machine order, then the first other refusal. A lost proof of the coordinator comes before both. */
export function settled<T>(results: readonly PromiseSettledResult<T>[]): T[] {
  const refusals = results.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
  const unproved = refusals.find(reason => !(reason instanceof Refusal) || reason.code === "coordination-unauthorized")
    ?? refusals.find(reason => (reason as Refusal).cause !== null) ?? refusals[0];
  if (unproved) throw unproved;
  return results.map(result => (result as PromiseFulfilledResult<T>).value);
}

/** A rollback needs the handover that it reverses. The first one closes the forward direction for good, and so does the end of the handover. */
export function assertDirection(ledger: Ledger | undefined, direction: Direction): void {
  const reversal = ledger?.pair("rollback");
  if (direction === "forward" && (reversal || ledger?.released)) throw new Refusal(!reversal || reversal.decided ? "handover-order-invalid" : "handover-reconcile-required");
  const held = ledger?.pair("forward");
  if (direction === "rollback" && !held?.decided) throw new Refusal(held ? "handover-reconcile-required" : "handover-rollback-forbidden");
}

/** The two sessions of a request as their hosts proved them. */
export interface Endpoints {
  readonly source: Launch;
  readonly destination: Launch;
  readonly resumes: Readonly<Record<Endpoint, readonly Resume[]>>;
  /** The source is the predecessor, and its host proved that it was deleted. */
  readonly deleted: boolean;
}

/**
 * What the answers must prove together: a live coordinator, a stopped source and a ready destination, both whole
 * chains of resumes since the handover was bound, and the exact runtime of a child that moves. A deleted predecessor
 * has no runtime. The proof of its deletion takes its place once the handover holds both sessions.
 */
export function verifyEndpoints(machines: readonly string[], observations: readonly (Attested & Partial<Pick<Observation, "messages" | "remaining_unread" | "other_incarnation_unread">>)[], caller: Identity,
  request: ClientRequest, ledger: Ledger | undefined): Endpoints {
  const { direction, source, destination } = request;
  const child = "child" in request ? request.child : null;
  const entry = (identity: Identity): Runtime | undefined =>
    observations[machines.indexOf(identity.machine)]!.runtimes.find(runtime => sameIdentity(runtime.identity, identity));
  const at = ({ machine }: Identity) => observations[machines.indexOf(machine)]!;
  const { predecessor_deleted: deleted, runtimes: beside, messages = [], remaining_unread = 0, other_incarnation_unread = 0 } = at(source);
  if (deleted && (!sameSession(deleted, source) || beside.some(({ identity }) => sameSession(identity, source)) || !ledger?.done(ledger.pair("forward"))
    || messages.length + remaining_unread + other_incarnation_unread > 0)) throw missing(source.machine, "missing-evidence");
  for (const [index, machine] of machines.entries()) {
    const { runtimes } = observations[index]!;
    const expected = [caller, ...(deleted ? [] : [source]), destination, ...(child ? [child] : [])].filter(identity => identity.machine === machine);
    const live = machine !== caller.machine || runtimes.some(runtime => sameIdentity(runtime.identity, caller) && !runtime.stopped && runtime.ready);
    if (!live || !expected.every(entry) || !runtimes.every(runtime => runtime.identity.machine === machine)) throw missing(machine, "missing-evidence");
  }
  const ready = entry(destination)!;
  const verifyReady = (): void => { if (ready.stopped || !ready.ready) throw new Refusal("coordination-unavailable"); };
  if (deleted) {
    if (ready.role !== ROLE) throw new Refusal("handover-role-invalid");
    const { steps, tip } = verifyDeleted(source.machine, ledger!, at(source).predecessor_resumes!, deleted);
    if (!sameIdentity(deleted, source)) throw new Refusal("session-incarnation-conflict", { machine: source.machine });
    const successor = verifyChain(destination.machine, ledger, direction, "successor", at(destination).successor_resumes!, ready);
    verifyReady();
    return { source: tip, destination: ready, resumes: { predecessor: steps, successor }, deleted: true };
  }
  const stopped = entry(source)!;
  if (stopped.role !== ROLE || ready.role !== ROLE) throw new Refusal("handover-role-invalid");
  // A start that failed also leaves its session stopped, so the chains come before what the two sessions do now.
  const { predecessor, successor } = endpointsOf({ direction, source: stopped, destination: ready });
  const resumes = {
    predecessor: verifyChain(predecessor.identity.machine, ledger, direction, "predecessor", at(predecessor.identity).predecessor_resumes!, predecessor),
    successor: verifyChain(successor.identity.machine, ledger, direction, "successor", at(successor.identity).successor_resumes!, successor),
  };
  if (!stopped.stopped || stopped.ready) throw new Refusal("session-state-mismatch");
  verifyReady();
  if (child && entry(child)!.runtime_generation !== (request as ParentRequest).runtime_generation) throw new Refusal("session-incarnation-conflict");
  return { source: stopped, destination: ready, resumes, deleted: false };
}

/**
 * Exactly a delivered row carries a receipt, and it is of exactly this copy at this destination or at an earlier launch of
 * it. A copy that was forwarded before is not older than the session that has it.
 */
export function verifiedReceipt({ state, reason, receipt, destination_message_id }: SourceRow, { direction, destination }: Pick<ClientRequest, "direction" | "destination">, ledger: Ledger | undefined): boolean {
  if (receipt === null || state !== "delivered") return receipt === null && state !== "delivered";
  const { machine, session_id, session_incarnation } = receipt.recipient;
  return receipt.message_id === destination_message_id && (reason !== "already-forwarded" || sinceCreation(destination, receipt.persisted_at_epoch)) && ((ledger !== undefined && ledger.launchOf(direction === "forward" ? "successor" : "predecessor", receipt.recipient) >= 0)
    || (machine === destination.machine && session_id === destination.session_id && session_incarnation === destination.session_incarnation));
}

/** Reads the mail that a transfer would move. It sends only `observe` and records nothing in the journal. */
export async function previewTransfer(reading: Reading): Promise<object> {
  const { ctx, caller, request, admit } = reading;
  const { source } = request;
  const { owner, machines } = admit();
  ctx.authority.checkParticipants(owner, machines);
  const ledger = ctx.authority.evidence.ledger(request.handover_id);
  assertDirection(ledger, request.direction);
  if (ledger && !ledger.joins(request)) throw new Refusal("handover-binding-conflict");
  // No host counts or scans for a released handover.
  if (ledger?.released) throw new Refusal(ledger.requests.has(request.request_id) ? "handover-binding-conflict" : "handover-rollback-forbidden");
  const effectId = newUuidV7();
  const results = await Promise.allSettled(machines.map(machine => callDaemon(ctx, { owner }, machine, { operation: "transfer", caller, request, step: "observe", effectId },
    data => parseTransferObservation(data, machine, request))));
  // Nothing that a host said is used or disclosed unless the request would still be admitted now.
  admit();
  ctx.authority.checkParticipants(owner, machines);
  const observations = settled(results);
  verifyEndpoints(machines, observations, caller, request, ledger);
  const { messages, remaining_unread, other_incarnation_unread } = observations[machines.indexOf(source.machine)]!;
  if (!messages!.every(row => verifiedReceipt(row, request, ledger))) throw missing(source.machine, "missing-evidence");
  const { apply, final } = request;
  const children = final || request.direction === "rollback" ? await scanChildren(reading, admission => ctx.authority.checkParticipants(admission.owner, admission.machines)) : null;
  return {
    ...commonOf(request), applied: apply, final, complete: false, remaining_unread, other_incarnation_unread,
    messages: messages!.map(({ source_revision: _revision, ...row }) => row), children: children && wireChildren(children), scan_error: null, rollback_available: ctx.config.handover!.stage === "reversible",
  };
}
