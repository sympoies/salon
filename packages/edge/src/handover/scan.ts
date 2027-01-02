import type { Admission, HandoverContext } from "./admission.ts";
import type { Participants } from "./authority.ts";
import type { Clock } from "./clock.ts";
import type { Identity } from "./events.ts";
import { missing, Refusal, toRefusal } from "./refusal.ts";
import { accountFor, type LeftChild } from "./returns.ts";
import { settled, verifyEndpoints } from "./transfer.ts";
import { callDaemon, newUuidV7 } from "./transport.ts";
import { MAX_CHILDREN, parseScan, type ScannedChild, type TransferRequest } from "./wire.ts";

/** What the audit keeps about one scan. Without a machine and a cause it was complete. */
export interface ScanRecord {
  readonly placement_revision: number | null;
  readonly machine: string | null;
  readonly cause: string | null;
  readonly failure: string | null;
}

/** What a transfer needs to read the hosts. */
export interface Reading {
  readonly ctx: HandoverContext;
  readonly clock: Clock;
  readonly caller: Identity;
  readonly request: TransferRequest;
  /** Repeats the admission alone, without the placement. */
  readonly admit: () => Admission;
  readonly scanned: (record: ScanRecord, left?: readonly LeftChild[]) => void;
}

/**
 * Asks every participant of the owner for its children of the source. The result is the whole list or a refusal,
 * never a part of the list. A rollback lists only the children that it still has to return. `place` returns the participants as they are now.
 */
export async function scanChildren({ ctx, clock, caller, request, admit, scanned }: Reading, place: (admission: Admission) => Participants): Promise<ScannedChild[]> {
  let placement: Participants | null = null;
  const report = (refusal: Refusal | null, left?: readonly LeftChild[]): void => scanned({ placement_revision: placement?.placement_revision ?? null,
    machine: refusal?.machine ?? null, cause: refusal?.cause ?? null, failure: refusal?.failure ?? null }, left);
  try {
    const admission = admit();
    const { owner, machines, usable } = admission;
    placement = place(admission);
    const hosts = [...placement.participants].sort();
    if (clock.over) throw missing(ctx.authorityKey, "incomplete-scan");
    const effectId = newUuidV7();
    const results = await Promise.allSettled(hosts.map(async machine => {
      const required = machines.includes(machine);
      if (!usable.includes(machine)) throw missing(machine, "incomplete-scan");
      try { return await callDaemon(ctx, { owner }, machine, { operation: "transfer", caller, request, step: "observe", effectId, scan: true }, data => parseScan(data, machine, request, required)); }
      // The codes about sessions count only from a host that has one of them.
      catch (failure) { throw failure instanceof Refusal && failure.cause === null && !required ? missing(machine, "incomplete-scan") : failure; }
    }));
    if (JSON.stringify(place(admit())) !== JSON.stringify(placement)) throw missing(ctx.authorityKey, "coverage-gap");
    const answers = settled(results);
    const ledger = ctx.authority.evidence.ledger(request.handover_id);
    verifyEndpoints(machines, machines.map(machine => answers[hosts.indexOf(machine)]!), caller, request, ledger);
    const found = answers.flatMap(answer => answer.children);
    if (found.length > MAX_CHILDREN) throw missing(ctx.authorityKey, "incomplete-scan");
    const { children, left } = request.direction === "rollback" ? accountFor(ledger!, hosts, answers) : { children: found, left: [] };
    for (const { child } of children) {
      const grant = ctx.store.sessionGrant(child.machine, child.session_id);
      if (grant?.principalId !== owner || grant.incarnation !== child.session_incarnation) throw missing(child.machine, "incomplete-scan");
    }
    report(null, left);
    return children;
  } catch (error) {
    // No failure is disclosed to a caller that is no longer the coordinator.
    admit();
    const refusal = toRefusal(error, ctx.authorityKey);
    report(refusal);
    throw refusal;
  }
}

/** The list in the form of the contract, with its exact integers. */
export const wireChildren = (children: readonly ScannedChild[]): object[] =>
  children.map(({ child, runtime_generation, if_revision }) => ({ child, runtime_generation: BigInt(runtime_generation), if_revision: BigInt(if_revision) }));
