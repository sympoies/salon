import type { EdgeConfig } from "../config.ts";
import type { EffectContext } from "./admission.ts";
import { HandoverAudit } from "./audit.ts";
import { Clock, LIMITS, Unfinished, type Limits } from "./clock.ts";
import { release } from "./close.ts";
import { RelayEffect } from "./effects.ts";
import { HandoverError } from "./events.ts";
import { HandoverEvidence } from "./evidence.ts";
import type { Effect, Ledger } from "./ledger.ts";
import { ProtectedRecords } from "./protectedRecord.ts";
import { Refusal } from "./refusal.ts";
import { settledEffects } from "./routes.ts";

// What the operator can finish while no coordinator is designated. No request is authorized then, so this starts no
// effect, queues no message and shows no receipt. It only ends what the journal already has.

/** An effect that is not decided, or that a host has not confirmed. */
export interface UnresolvedEffect {
  readonly handover_id: string;
  readonly effect_id: string;
  readonly target: string;
  readonly decision: "commit" | "abort" | null;
  /** The hosts that have not confirmed the decision. One of them can be waiting for another. */
  readonly machines: readonly string[];
  /** What stopped the last attempt. */
  readonly failure: Failure | null;
}
type Failure = Pick<Refusal, "code" | "machine" | "cause" | "refused">;
export interface Reconciliation { readonly unresolved: readonly UnresolvedEffect[] }

/** Only a missing designation is a revocation. One that cannot be read can still name a coordinator. */
function assertRevoked(records: ProtectedRecords): void {
  try { records.currentCoordinator(); }
  catch (error) {
    if (error instanceof HandoverError && error.code === "coordinator-record-missing") return;
    throw error;
  }
  throw new HandoverError("coordinator-designated");
}

/**
 * Sends each recorded decision again, aborts undecided work and ends a handover whose release is recorded. A host that
 * does not confirm stays in the result, and the other effects go on.
 */
export async function reconcileRevoked(config: EdgeConfig, { records = new ProtectedRecords(), limits = LIMITS }: { readonly records?: ProtectedRecords; readonly limits?: Limits } = {}): Promise<Reconciliation> {
  const { handover, accessDbPath } = config;
  if (!handover || !accessDbPath) throw new HandoverError("handover-not-configured");
  assertRevoked(records);
  const evidence = new HandoverEvidence(handover);
  let audit: HandoverAudit | undefined;
  try {
    const ctx: EffectContext = { config, limits, authority: { evidence } };
    const ledgers = evidence.ledgers();
    const open = [...ledgers.keys()].filter(handover_id => isOpen(ledgers.get(handover_id)!));
    audit = new HandoverAudit(accessDbPath);
    const unresolved = open.length ? await finish(ctx, audit, records, open) : [];
    for (const handover_id of evidence.ledgers().keys()) audit.settled(settledEffects(ctx, handover_id));
    return { unresolved };
  } finally {
    evidence.close();
    audit?.close();
  }
}

const unconfirmed = (ledger: Ledger): Effect[] => [...ledger.effects.values()].filter(effect => !ledger.closed(effect));
const isOpen = (ledger: Ledger): boolean => unconfirmed(ledger).length > 0 || (ledger.released && !ledger.ended);

async function finish(ctx: EffectContext, audit: HandoverAudit, records: ProtectedRecords, open: readonly string[]): Promise<readonly UnresolvedEffect[]> {
  const { evidence } = ctx.authority;
  const failures = new Map<string, Failure>();
  const list = (): UnresolvedEffect[] => [...evidence.ledgers()].flatMap(([handover_id, ledger]) => unconfirmed(ledger).map(effect => ({
    handover_id, effect_id: effect.id, target: effect.opened.target.kind, decision: effect.decided?.result ?? null,
    machines: ledger.hosts(effect).filter(machine => !effect.settled.has(machine)), failure: failures.get(effect.id) ?? null,
  })));
  const record = (unresolved = list()) => ({ handover_id: null, request_id: null, unresolved });
  const intent = audit.intend("reconcile", record());
  try {
    for (const handover_id of open) {
      for (const { id } of unconfirmed(evidence.ledger(handover_id)!)) {
        // The designation can come back at any time. From then on, only its requests continue the work.
        assertRevoked(records);
        const ledger = evidence.ledger(handover_id)!;
        const recorded = ledger.effects.get(id)!;
        const effect = RelayEffect.recorded(ctx, new Clock(ctx.limits), handover_id, ledger, recorded);
        try { await (recorded.decided ? effect.settle() : effect.abort("handover-reconcile-required", true)); }
        catch (failure) {
          if (!(failure instanceof Refusal || failure instanceof Unfinished)) throw failure;
          const { code, machine = null, cause = null, refused = null } = failure as Unfinished & Partial<Failure>;
          failures.set(id, { code, machine, cause, refused });
        }
      }
      // Every host has released the sessions, so only the journal has to learn it.
      const ledger = evidence.ledger(handover_id)!;
      if (ledger.released && !ledger.ended && unconfirmed(ledger).length === 0) await release({ ctx, clock: new Clock(ctx.limits), request: { handover_id }, recover: () => {} });
    }
  } catch (error) {
    audit.complete(intent, { operation: "reconcile", result: "refused", reason: error instanceof HandoverError ? error.code : null, record: record() });
    throw error;
  }
  const unresolved = list();
  audit.complete(intent, { operation: "reconcile", result: unresolved.length ? "in-progress" : "applied", reason: null, record: record(unresolved) });
  return unresolved;
}
