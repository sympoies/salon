import type { Applying } from "./apply.ts";
import { Unfinished } from "./clock.ts";
import { RelayEffect } from "./effects.ts";
import { Refusal } from "./refusal.ts";
import { newUuidV7 } from "./transport.ts";

// The end of a handover after a complete rollback. Until then its hosts keep both sessions bound.

/**
 * Releases the handover in the pass that proved the complete rollback. `batches` is how many batches the journal had
 * before that pass counted, because a later one can hold a message that it did not see.
 */
export async function close(work: Applying, batches: number): Promise<void> {
  const { ctx, clock, request: { handover_id, request_id, direction }, check, intend } = work;
  const { evidence } = ctx.authority;
  intend();
  const id = newUuidV7();
  evidence.next(handover_id, recorded => {
    const ledger = recorded!;
    // Another request has started something since then, or releases the handover itself.
    if (ledger.batches.size !== batches || ledger.closing || ![...ledger.effects.values()].every(effect => ledger.closed(effect))) throw new Refusal("handover-reconcile-required");
    return { kind: "effect-opened", handover_id, effect_id: id, payload: {
      request_id, direction, ...ledger.current(direction), target: { kind: "close", reason: "rollback-complete" } } };
  });
  const ledger = evidence.ledger(handover_id)!;
  await RelayEffect.recorded(ctx, clock, handover_id, ledger, ledger.effects.get(id)!).prepare(check);
  await release(work);
}

/**
 * Every applied request for the two sessions first sends a release that a host has missed, also if it is refused then.
 * After a restart or for a new coordinator, no recorded request may be left that could do it.
 */
export async function continueRelease(work: Applying): Promise<void> {
  const ledger = work.ctx.authority.evidence.ledger(work.request.handover_id);
  if (ledger?.released && ledger.joins(work.request)) await release(work);
}

/**
 * Sends the recorded release to every host that has not confirmed it, and ends the handover once all of them have. The
 * decision stands, so a host that is offline does not stop the request. A later request sends it again.
 */
export async function release({ ctx, clock, request: { handover_id }, recover }: Applying): Promise<void> {
  const { evidence } = ctx.authority;
  const ledger = evidence.ledger(handover_id)!;
  const { closing } = ledger;
  if (ledger.ended || closing?.opened.target.kind !== "close") return;
  const { reason } = closing.opened.target;
  recover();
  try { await RelayEffect.recorded(ctx, clock, handover_id, ledger, closing).settle(); }
  catch (failure) {
    if (failure instanceof Refusal || failure instanceof Unfinished) return;
    throw failure;
  }
  evidence.append({ kind: "handover-closed", handover_id, effect_id: null, payload: { reason } });
}
