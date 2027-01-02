import type { HandoverEvent } from "./events.ts";
import { sameSession, type Direction, type Endpoint, type Launch, type Ledger, type Resume } from "./ledger.ts";
import { FAILED_SUCCESSOR, missing, Refusal } from "./refusal.ts";
import { parseResume, sameIdentity } from "./wire.ts";

// The resume chains of domain-handover-v1. A failed start can leave the record and the broker of a session at
// different launches, so both are followed from the launch that the handover was bound to.

const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

/** Where a whole chain ends, or null when one of its steps does not follow from the steps before it. */
function follow(base: Launch, steps: readonly Resume[]): { readonly tip: Launch; readonly started: boolean } | null {
  let [record, broker] = [base, base];
  const seen = new Set([base.identity.session_incarnation]);
  for (const { from, to, outcome, restored } of steps) {
    if (!same(from, broker) || !sameSession(to.identity, base.identity) || seen.has(to.identity.session_incarnation)
      || BigInt(to.runtime_generation) !== BigInt(record.runtime_generation) + 1n || (restored && !same(restored, record))) return null;
    seen.add(to.identity.session_incarnation);
    if (outcome !== "failed-restored") record = to;
    if (outcome !== "failed-record-only") broker = to;
  }
  return { tip: record, started: steps.length === 0 || steps.at(-1)!.outcome === "resumed" };
}

/**
 * Checks what a host reports about the resumes of its endpoint. The recorded ones must come first, unchanged, and the
 * last one must have succeeded with the launch that the host attests. The predecessor has none in the forward
 * direction, and at least one in a rollback.
 */
export function verifyChain(machine: string, ledger: Ledger | undefined, direction: Direction, endpoint: Endpoint, reported: readonly unknown[], current: Launch): readonly Resume[] {
  let steps: Resume[];
  try { steps = reported.map(parseResume); }
  catch { throw missing(machine, "missing-evidence"); }
  if (!ledger) {
    // Before the handover is bound there is no launch that a chain could start from.
    if (steps.length > 0) throw missing(machine, "missing-evidence");
    return steps;
  }
  const recorded = ledger.resumes[endpoint];
  const end = same(recorded, steps.slice(0, recorded.length)) ? follow(ledger.bound[endpoint], steps) : null;
  const conflict = (options: { text?: string; failure?: string } = {}) => new Refusal("session-incarnation-conflict", { machine, ...options });
  if (!end) throw conflict({ failure: "resume-chain-invalid", text: "The reported restarts of a session do not match the handover." });
  if (endpoint === "predecessor" && (direction === "forward") !== (steps.length === 0)) throw conflict(direction === "forward" ? {} : { failure: "resume-missing" });
  if (!end.started) throw conflict({ failure: "resume-failed", ...(endpoint === "successor" ? { text: FAILED_SUCCESSOR } : {}) });
  if (!sameIdentity(end.tip.identity, current.identity) || end.tip.runtime_generation !== current.runtime_generation) throw conflict();
  return steps;
}

/** Records the verified resumes that the journal does not have yet, before anything refers to the new launch. */
export function recordResumes(resumes: Readonly<Record<Endpoint, readonly Resume[]>>, record: (derive: (recorded: Ledger | undefined) => Pick<HandoverEvent, "kind" | "payload"> | null) => void): void {
  for (const endpoint of ["predecessor", "successor"] as const) for (const [index, step] of resumes[endpoint].entries()) record(recorded => {
    const stored = recorded!.resumes[endpoint][index];
    if (stored && !same(stored, step)) throw new Refusal("handover-reconcile-required");
    return stored ? null : { kind: "endpoint-resumed", payload: { endpoint, position: index + 1, ...step } };
  });
}
