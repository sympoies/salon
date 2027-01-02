import { sameSession, type Ledger } from "./ledger.ts";
import { missing, Refusal } from "./refusal.ts";
import type { ParentRequest, Scanned, ScannedChild, SettledChild } from "./wire.ts";

// Which children a rollback still has to return. Every child that the forward direction moved must be accounted for by
// its own host, and the revision of its receipt decides. Nothing here says more than what the journal and a host prove.

/** A child that no longer goes back, because it was moved elsewhere or deleted since then. */
export interface LeftChild extends Pick<SettledChild, "effect_id" | "child" | "parent_revision"> { readonly state: "diverged" | "deleted" }

/** The children that are still where the handover put them, and those that left. Other children of the successor are in neither list. */
export function accountFor(ledger: Ledger, hosts: readonly string[], answers: readonly Scanned[]): { readonly children: ScannedChild[]; readonly left: LeftChild[] } {
  const moved = ledger.movedChildren();
  // The journal has no receipt yet, so nothing can be compared. An applied rollback settles such an effect first.
  if (moved.some(({ revision }) => revision === null)) throw new Refusal("handover-reconcile-required");
  const unproved = new Set<string>();
  const settled = new Map<string, SettledChild>();
  for (const [index, host] of hosts.entries()) for (const entry of answers[index]!.settled_children ?? []) {
    const effect = moved.find(({ id }) => id === entry.effect_id);
    if (effect?.child.machine !== host || !sameSession(effect.child, entry.child) || settled.has(entry.effect_id)) unproved.add(host);
    else settled.set(entry.effect_id, entry);
  }
  const present = answers.flatMap(answer => answer.children);
  const outstanding = new Set<ScannedChild>();
  const left: LeftChild[] = [];
  for (const { id, child, revision, returned } of moved) {
    if (returned) continue;
    const here = present.find(listed => sameSession(listed.child, child)), gone = settled.get(id);
    const now = here ? here.if_revision : gone?.parent_revision;
    const change = now === undefined || (here && gone) ? -1n : BigInt(now) - BigInt(revision!);
    if (change < 0n || (change === 0n && gone?.state === "moved")) unproved.add(child.machine);
    else if (here && change === 0n) outstanding.add(here);
    else left.push({ effect_id: id, child: (here ?? gone)!.child, state: gone?.state === "deleted" ? "deleted" : "diverged", parent_revision: now! });
  }
  if (unproved.size > 0) throw missing([...unproved].sort()[0]!, "missing-evidence");
  return { children: present.filter(listed => outstanding.has(listed)), left };
}

/** Only a child that this handover moved can go back, only once, only before the handover is released, and with `exact` only from the revision of its receipt. */
export function assertReturnable(ledger: Ledger, { child, if_revision }: ParentRequest, exact: boolean): void {
  const moved = ledger.movedChildren().find(entry => sameSession(entry.child, child));
  if (ledger.released || !moved || moved.returned || (exact && moved.revision !== if_revision)) throw new Refusal("handover-rollback-forbidden", { machine: child.machine });
}
