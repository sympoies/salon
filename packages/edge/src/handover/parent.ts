import { assertBindable, assertRoom, digestOf, reconcile, type Applying } from "./apply.ts";
import { recordResumes } from "./chain.ts";
import { continueRelease } from "./close.ts";
import { RelayEffect } from "./effects.ts";
import type { HandoverEvent } from "./events.ts";
import type { Endpoint, Ledger, Resume } from "./ledger.ts";
import { verifyPolicy } from "./policy.ts";
import { Refusal } from "./refusal.ts";
import { assertReturnable } from "./returns.ts";
import { assertDirection, settled, verifyEndpoints } from "./transfer.ts";
import { newUuidV7 } from "./transport.ts";
import { commonOf, type ParentRequest } from "./wire.ts";

/** Gives one direct child of the source to the destination. A rollback returns only what this handover has moved. The same request continues after any interruption and then returns the recorded change. */
export async function applyParent(work: Applying<ParentRequest>): Promise<object> {
  const { ctx, clock, caller, request, check, replayed } = work;
  const { handover_id, request_id, direction, child } = request;
  const { evidence } = ctx.authority;
  const { owner } = check();
  await continueRelease(work);
  evidence.next(handover_id, (ledger, state) => {
    assertBindable(work, ledger, state);
    if (!ledger?.pair(direction)) throw new Refusal("handover-order-invalid");
    return null;
  });
  await reconcile(work);

  const ledger = (): Ledger => evidence.ledger(handover_id)!;
  const recorded = ledger().childEffect(request_id);
  let effect: RelayEffect;
  if (recorded?.decided?.result === "commit") effect = RelayEffect.recorded(ctx, clock, handover_id, ledger(), recorded);
  else {
    assertDirection(ledger(), direction);
    if (!ledger().childrenMayMove) throw new Refusal("handover-order-invalid");
    if (direction === "rollback") assertReturnable(ledger(), request, false);
    effect = new RelayEffect(ctx, clock, owner, newUuidV7(), caller, request);
    const results = await Promise.allSettled(effect.machines.map(machine => effect.observeParent(machine)));
    check();
    const attestations = settled(results);
    const { resumes } = verifyEndpoints(effect.machines, attestations, caller, request, ledger());
    verifyPolicy(effect.machines, attestations, child.machine);
    // The host has refused an obsolete revision by now, so another one than in the receipt is a later change.
    if (direction === "rollback") assertReturnable(ledger(), request, true);
    open(work, effect, resumes);
    await effect.prepare(check);
    await effect.settle();
  }
  const lineage = await effect.lineage();
  check();
  if (ledger().released) replayed();
  return { ...commonOf(request), session_id: child.session_id, lineage };
}

/** Records the request and its effect, after the placement that names the host of the child. */
function open(work: Applying<ParentRequest>, effect: RelayEffect, resumes: Readonly<Record<Endpoint, readonly Resume[]>>): void {
  const { ctx, caller, request, check, intend } = work;
  const { handover_id, request_id, direction, child, runtime_generation, if_revision } = request;
  const { evidence } = ctx.authority;
  intend();
  ctx.authority.participants(check().owner);
  const step = (derive: (recorded: Ledger | undefined) => Pick<HandoverEvent, "kind" | "payload"> & { effect_id?: string } | null): void =>
    evidence.next(handover_id, (recorded, state) => {
      assertBindable(work, recorded, state);
      const event = derive(recorded);
      return event && { effect_id: null, ...event, handover_id } as HandoverEvent;
    });
  recordResumes(resumes, step);
  step(recorded => recorded!.requests.has(request_id) ? null : { kind: "request-bound", payload: {
    request_id, caller, operation: "parent", direction, final: false, request_sha256: digestOf(caller, request) } });
  step(found => {
    const recorded = found!;
    // Another attempt for this child, or for this key, is still on its way or has just ended.
    const busy = recorded.childEffect(request_id)?.decided?.result === "commit" || [...recorded.effects.values()].some(({ opened: { target }, decided }) =>
      !decided && target.kind === "child" && target.child.machine === child.machine && target.child.session_id === child.session_id);
    if (busy) throw new Refusal("handover-reconcile-required");
    if (!recorded.childrenMayMove) throw new Refusal("handover-order-invalid");
    if (direction === "rollback") assertReturnable(recorded, request, true);
    assertRoom(ctx, recorded, direction);
    return { kind: "effect-opened", effect_id: effect.id, payload: {
      request_id, direction, ...recorded.current(direction), target: { kind: "child", child, runtime_generation, if_revision } } };
  });
}
