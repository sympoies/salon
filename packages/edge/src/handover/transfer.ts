import type { Identity } from "./events.ts";
import { missing, Refusal } from "./refusal.ts";
import { scanChildren, wireChildren, type Reading } from "./scan.ts";
import { callDaemon, newUuidV7 } from "./transport.ts";
import { commonOf, parseTransferObservation, ROLE, sameIdentity, type ClientRequest, type Observation, type ParentRequest, type Runtime, type SourceRow } from "./wire.ts";

/** Throws the first evidence failure in machine order, then the first other refusal. A lost proof of the coordinator comes before both. */
export function settled<T>(results: readonly PromiseSettledResult<T>[]): T[] {
  const refusals = results.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
  const unproved = refusals.find(reason => !(reason instanceof Refusal) || reason.code === "coordination-unauthorized")
    ?? refusals.find(reason => (reason as Refusal).cause !== null) ?? refusals[0];
  if (unproved) throw unproved;
  return results.map(result => (result as PromiseFulfilledResult<T>).value);
}

/**
 * What the answers must prove together: a live coordinator, a stopped predecessor and a ready successor without an
 * earlier resume, and the exact runtime of a child that moves.
 */
export function verifyEndpoints(machines: readonly string[], observations: readonly Pick<Observation, "runtimes" | "predecessor_resumes" | "successor_resumes">[], caller: Identity,
  request: ClientRequest): { readonly predecessor: Runtime; readonly successor: Runtime } {
  const { source, destination } = request;
  const child = "child" in request ? request.child : null;
  const entry = (identity: Identity): Runtime | undefined =>
    observations[machines.indexOf(identity.machine)]!.runtimes.find(runtime => sameIdentity(runtime.identity, identity));
  for (const [index, machine] of machines.entries()) {
    const { runtimes, predecessor_resumes = [], successor_resumes = [] } = observations[index]!;
    const expected = [caller, source, destination, ...(child ? [child] : [])].filter(identity => identity.machine === machine);
    const live = machine !== caller.machine || runtimes.some(runtime => sameIdentity(runtime.identity, caller) && !runtime.stopped && runtime.ready);
    if (!live || !expected.every(entry) || !runtimes.every(runtime => runtime.identity.machine === machine)
      || predecessor_resumes.length + successor_resumes.length > 0) throw missing(machine, "missing-evidence");
  }
  const [predecessor, successor] = [entry(source)!, entry(destination)!];
  if (predecessor.role !== ROLE || successor.role !== ROLE) throw new Refusal("handover-role-invalid");
  if (!predecessor.stopped || predecessor.ready) throw new Refusal("session-state-mismatch");
  if (successor.stopped || !successor.ready) throw new Refusal("coordination-unavailable");
  if (child && entry(child)!.runtime_generation !== (request as ParentRequest).runtime_generation) throw new Refusal("session-incarnation-conflict");
  return { predecessor, successor };
}

/** Exactly a delivered row carries a receipt, and it is of exactly this copy at exactly this successor. */
export function verifiedReceipt({ state, receipt, destination_message_id }: SourceRow, destination: Identity): boolean {
  if (receipt === null || state !== "delivered") return receipt === null && state !== "delivered";
  return receipt.message_id === destination_message_id && receipt.recipient.machine === destination.machine
    && receipt.recipient.session_id === destination.session_id && receipt.recipient.session_incarnation === destination.session_incarnation;
}

/** Reads the mail that a transfer would move. It sends only `observe` and records nothing in the journal. */
export async function previewTransfer(reading: Reading): Promise<object> {
  const { ctx, caller, request, admit } = reading;
  const { source, destination } = request;
  const { owner, machines } = admit();
  ctx.authority.checkParticipants(owner, machines);
  const effectId = newUuidV7();
  const results = await Promise.allSettled(machines.map(machine => callDaemon(ctx, { owner }, machine, { operation: "transfer", caller, request, step: "observe", effectId },
    data => parseTransferObservation(data, machine, request))));
  // Nothing that a host said is used or disclosed unless the request would still be admitted now.
  admit();
  ctx.authority.checkParticipants(owner, machines);
  const observations = settled(results);
  verifyEndpoints(machines, observations, caller, request);
  const { messages, remaining_unread, other_incarnation_unread } = observations[machines.indexOf(source.machine)]!;
  if (!messages!.every(row => verifiedReceipt(row, destination))) throw missing(source.machine, "missing-evidence");
  const { apply, final } = request;
  const children = final ? await scanChildren(reading, admission => ctx.authority.checkParticipants(admission.owner, admission.machines)) : null;
  return {
    ...commonOf(request), applied: apply, final, complete: false, remaining_unread, other_incarnation_unread,
    messages: messages!.map(({ source_revision: _revision, ...row }) => row), children: children && wireChildren(children), scan_error: null, rollback_available: false,
  };
}
