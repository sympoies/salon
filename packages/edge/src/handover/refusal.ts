import { CoverageGap, HandoverError } from "./events.ts";
import { EvidenceUnavailable } from "./journal.ts";

// What a caller may learn from a refusal: a code and a cause from fixed lists, and the configured key of a machine.

const CAUSES = ["unreachable", "stage-mismatch", "incomplete-scan", "coverage-gap", "policy-mismatch", "limit-exceeded", "endpoint-unsettled", "missing-evidence"] as const;
export type Cause = (typeof CAUSES)[number];
export const isCause = (value: unknown): value is Cause => CAUSES.includes(value as Cause);

const EVIDENCE = "handover-evidence-unavailable";
const INVALID = "handover-invalid";
const REVISION_CONFLICT = "lineage-revision-conflict";

/** The status and the text of each code that these routes can return. */
const CODES: Readonly<Record<string, readonly [number, string]>> = {
  [INVALID]: [400, "The handover request is not valid."],
  "role-requires-root": [400, "Both endpoints of a handover must have no parent session."],
  "lineage-invalid": [400, "The child cannot have this parent."],
  "lineage-depth-exceeded": [400, "The child would be too deep below its root."],
  "coordination-unauthorized": [401, "The capability of the coordinator is no longer valid."],
  "coordinator-not-current": [403, "The caller is not the designated coordinator."],
  "handover-owner-mismatch": [403, "The sessions and machines of a handover must belong to one owner."],
  "handover-role-invalid": [403, "Both endpoints of a handover must be domain coordinators."],
  "lineage-set-parent-forbidden": [403, "The child does not belong to the predecessor."],
  "handover-rollback-forbidden": [403, "The handover does not allow this return."],
  "handover-lifecycle-denied": [403, "The lifecycle authority denied the change."],
  [REVISION_CONFLICT]: [409, "The parent of the child changed."],
  "session-incarnation-conflict": [409, "A session of the handover runs under another identity."],
  "session-state-mismatch": [409, "The source session is not stopped."],
  "handover-binding-conflict": [409, "The request conflicts with a recorded handover."],
  "handover-order-invalid": [409, "An earlier step of the handover is missing, or automatic recovery is still on."],
  "lifecycle-changed": [409, "The sessions changed during the request."],
  "session-termination-in-progress": [409, "The stop of a session is not complete."],
  "handover-reconcile-required": [409, "An earlier effect of the handover is not resolved."],
  "coordinator-record-missing": [503, "No coordinator is designated."],
  "coordinator-record-invalid": [503, "The coordinator designation cannot be used."],
  "session-status-unknown": [503, "The state of a session cannot be verified."],
  "coordination-unavailable": [503, "The destination session cannot receive messages."],
  [EVIDENCE]: [503, "Required handover evidence is not available."],
  "handover-rollback-unavailable": [503, "This installation cannot reverse a handover."],
};

/** The guidance of the contract after a failed start of the successor. */
export const FAILED_SUCCESSOR = "Rollback requires the same successor to launch and stop again. If it cannot start, see ‘Reactivate the predecessor without rollback’ in the session lifecycle runbook.";

/** The codes that a daemon may report for its own sessions. Every other answer is a proof that failed. */
const PEER_CODES: ReadonlySet<string> = new Set(["handover-owner-mismatch", "handover-role-invalid", "session-incarnation-conflict",
  "session-state-mismatch", "handover-binding-conflict", "handover-order-invalid", "lifecycle-changed", "session-termination-in-progress",
  "handover-reconcile-required", "session-status-unknown", "coordination-unavailable"]);
/** The codes that count only from a host with the matching part in the request. One host can have several parts. */
const PART_CODES = {
  endpoint: ["role-requires-root"],
  writer: ["lineage-invalid", "lineage-depth-exceeded", "lineage-set-parent-forbidden", REVISION_CONFLICT],
  /** The owner of a session whose lifecycle authority has to approve the change. */
  approver: ["handover-lifecycle-denied"],
  /** An endpoint of a rollback, or the host of a child that goes back. */
  returner: ["handover-rollback-forbidden"],
} as const;
export type Part = keyof typeof PART_CODES;
export const isPeerRefusal = (status: number, code: unknown, parts: readonly Part[]): code is string => typeof code === "string"
  && (PEER_CODES.has(code) || parts.some(part => (PART_CODES[part] as readonly string[]).includes(code))) && CODES[code]![0] === status;

export class Refusal extends HandoverError {
  readonly status: number;
  /** The host that the refusal is about. The caller learns it only together with a cause. */
  readonly machine: string | null;
  /** It is set for missing evidence only. */
  readonly cause: Cause | null;
  readonly text: string;
  /** What the operator has to correct at this relay, or what is wrong with a resume chain. Only the audit has it. */
  readonly failure: string | null;
  /** The revision that a child has now. It is set for a revision conflict only. */
  readonly revision: bigint | null;
  /** The code before the caller got an unresolved effect instead. Only the audit has it. */
  readonly refused: string | null;
  constructor(code: string, { status, machine = null, cause = null, text, failure = null, revision = null, refused = null }:
    { status?: number; machine?: string | null; cause?: Cause | null; text?: string; failure?: string | null; revision?: bigint | null; refused?: string | null } = {}) {
    super(code);
    this.status = status ?? CODES[code]![0];
    this.machine = machine;
    this.cause = cause;
    this.text = text ?? CODES[code]![1];
    this.failure = failure;
    this.revision = revision;
    this.refused = refused;
  }
  /** Details name the owner's machines, so only an admitted coordinator gets them. */
  error(admitted: boolean): object {
    const details = !admitted ? {} : this.cause !== null ? { machine: this.machine, cause: this.cause } : this.revision !== null ? { current_revision: this.revision } : {};
    return { code: this.code, message: this.text, details };
  }
  body(admitted: boolean): object { return { ok: false, error: this.error(admitted) }; }
}
/** Why a repeated request has no scan result after the end of the handover. */
export const CLOSED = "The handover is closed. The result of this check is not recorded, and repeating this request cannot change that.";
/** The error that the answer shows when a scan lacks its evidence. */
export const scanFailure = ({ code, text, machine, cause }: Refusal) => ({ code, message: text, details: { machine: machine!, cause: cause! } });
/** What the caller learns from a refusal while an effect is open or after one is decided. The plain code would read as if nothing had changed. */
export const unresolved = (failure: unknown): unknown => failure instanceof Refusal && failure.cause === null ? stillOpen(failure) : failure;
/** The same for a failure with a cause, which then only the audit names. */
export const stillOpen = ({ code, machine, refused, failure }: Refusal): Refusal => new Refusal("handover-reconcile-required", { machine, refused: refused ?? code, failure });
export const revisionConflict = (machine: string, revision: bigint): Refusal => new Refusal(REVISION_CONFLICT, { machine, revision });
export const isRevisionConflict = (code: string): boolean => code === REVISION_CONFLICT;
export const missing = (machine: string, cause: Cause, text?: string): Refusal => new Refusal(EVIDENCE, { machine, cause, text });
export const invalidRequest = (status: 400 | 413 | 431 = 400): Refusal => new Refusal(INVALID, { status });

/**
 * The destination lacks its copy of a message that was forwarded before. The request fails with it after its other
 * rows, and it is the result of this row for the request key.
 */
export class MissingCopy extends Refusal {
  constructor(machine: string) { super(EVIDENCE, { machine, cause: "missing-evidence" }); }
}

/** Maps anything that a check throws. An unexpected error can hold a path, so only its effect is reported: a proof is missing. */
export function toRefusal(error: unknown, authorityKey: string): Refusal {
  if (error instanceof Refusal) return error;
  if (error instanceof CoverageGap) return new Refusal(EVIDENCE, { machine: error.machine ?? authorityKey, cause: error.cause, failure: error.failure });
  if (error instanceof EvidenceUnavailable) return new Refusal(EVIDENCE, { machine: authorityKey, cause: error.cause, failure: error.failure });
  if (error instanceof HandoverError && Object.hasOwn(CODES, error.code)) return new Refusal(error.code);
  return missing(authorityKey, "missing-evidence");
}

/** Why the daemons do not move one message. The other rows of the batch are not affected. */
const ROW_REASONS = { "message-forward-loop": "blocked", "message-forward-invalid": "blocked", "message-forward-depth-exceeded": "blocked",
  "message-transfer-destination-conflict": "blocked", "quota-exceeded": "rejected" } as const;
export type RowReason = keyof typeof ROW_REASONS;
export const isRowReason = (code: unknown): code is RowReason => typeof code === "string" && Object.hasOwn(ROW_REASONS, code);

export class RowRefusal extends HandoverError {
  readonly reason: RowReason;
  readonly state: "blocked" | "rejected";
  constructor(reason: RowReason) { super(reason); this.reason = reason; this.state = ROW_REASONS[reason]; }
}
