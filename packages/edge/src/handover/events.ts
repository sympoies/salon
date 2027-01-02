// Record shapes of the handover journal. They hold what domain-handover-v1 calls durable, as
// identifiers, digests, codes and counters. No shape accepts a message body, a subject, a credential
// or peer text, and every object is exact: an unknown member is refused, never stored.

import { Ledger } from "./ledger.ts";

/** Fixed codes only: a message never repeats a value, a path or a database diagnostic. */
export class HandoverError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; }
}

/** Why a placement does not prove the participant set. The contract reports each one as `coverage-gap`. */
export type CoverageFailure = "placement-missing" | "placement-invalid" | "owner-not-listed" | "machine-excluded" | "machine-uncovered"
  | "machine-unknown" | "revision-lower" | "revision-reused" | "participant-removed";

export class CoverageGap extends HandoverError {
  readonly cause = "coverage-gap";
  readonly failure: CoverageFailure;
  /** A required host of the checked request that the placement does not name. */
  readonly machine: string | null;
  constructor(failure: CoverageFailure, machine: string | null = null) { super("handover-evidence-unavailable"); this.failure = failure; this.machine = machine; }
}

export type Check<T> = (value: unknown) => T;
type Checked<C> = C extends Check<infer T> ? T : never;

function invalid(): never { throw new HandoverError("handover-record-invalid"); }

export function matching(pattern: RegExp): Check<string> {
  return value => typeof value === "string" && pattern.test(value) ? value : invalid();
}
export function oneOf<const T extends string>(...values: readonly T[]): Check<T> {
  return value => values.includes(value as T) ? value as T : invalid();
}
export function nullable<T>(check: Check<T>): Check<T | null> {
  return value => value === null ? null : check(value);
}
export function list<T>(check: Check<T>, max: number, min = 0): Check<T[]> {
  return value => Array.isArray(value) && value.length >= min && value.length <= max ? value.map(check) : invalid();
}
/** The result has the members in declared order, so its JSON text is canonical. */
export function shape<S extends Record<string, Check<unknown>>>(members: S): Check<{ [K in keyof S]: Checked<S[K]> }> {
  const keys = Object.keys(members);
  return value => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return invalid();
    const entry = value as Record<string, unknown>;
    if (Object.keys(entry).length !== keys.length || !keys.every(key => Object.hasOwn(entry, key))) return invalid();
    return Object.fromEntries(keys.map(key => [key, members[key]!(entry[key])])) as { [K in keyof S]: Checked<S[K]> };
  };
}

export const flag: Check<boolean> = value => typeof value === "boolean" ? value : invalid();
export const count: Check<number> = value => Number.isSafeInteger(value) && (value as number) > 0 ? value as number : invalid();
export const epoch: Check<number> = value => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : invalid();
// Configured machine keys and principal IDs keep their exact spelling.
export const label: Check<string> = value => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 128
  && !/[\u0000-\u001f\u007f-\u009f]/u.test(value) ? value : invalid();
export const uuid = matching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
export const uuidV7 = matching(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const sha256 = matching(/^[0-9a-f]{64}$/);
const code = matching(/^[a-z][a-z0-9-]{0,63}$/);
/** A role is a configured identifier, and a child can have any. */
export const role = matching(/^[A-Za-z0-9_.-]{1,128}$/);
const safeId = matching(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const timestamp = matching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,18})?(?:Z|[+-]\d{2}:\d{2})$/);
/**
 * The contract uses exact unsigned 64-bit integers for generations and revisions. A JavaScript number
 * loses precision above 2^53, so the journal keeps them as decimal text.
 */
export const unsigned64: Check<string> = value => typeof value === "string" && /^(?:0|[1-9]\d{0,19})$/.test(value)
  && BigInt(value) < 1n << 64n ? value : invalid();
export const positive64: Check<string> = value => value === "0" ? invalid() : unsigned64(value);

export const identity = shape({ machine: label, session_id: safeId, session_created_at: timestamp, session_incarnation: safeId });
export type Identity = Checked<typeof identity>;
/** A lineage can name a session without its launch. */
export const reference = shape({ machine: label, session_id: safeId, session_created_at: timestamp });
/** The relay only passes the opener of a child on, so its launch can be all that the lineage contract allows. */
export const launchedOpener = shape({ machine: label, session_id: safeId, session_created_at: timestamp, session_incarnation: matching(/^[\x20-\x7e]{1,128}$/) });
/** Mail provenance and delivery receipts name a session without its creation time. */
export const address = shape({ machine: label, session_id: safeId, session_incarnation: safeId });
const runtime = shape({ identity, runtime_generation: positive64 });
const participants = list(label, 1024, 1);
export const direction = oneOf("forward", "rollback");

/** Why a handover ends. */
const closeReason = oneOf("predecessor-deleted", "rollback-complete");
export type CloseReason = Checked<typeof closeReason>;

/** The children that a final pass found, or why it could not tell. Exactly one of the two is null. */
const childList = list(shape({ child: identity, runtime_generation: positive64, if_revision: unsigned64 }), 1024);
const scanFailure = shape({ code, message: matching(/^[^\p{C}]{1,512}$/u), details: shape({ machine: label, cause: code }) });
const completeClose = shape({ kind: oneOf("close"), reason: oneOf("rollback-complete") });
const deletedClose = shape({ kind: oneOf("close"), reason: oneOf("predecessor-deleted"), children: nullable(childList), scan_error: nullable(scanFailure) });
export type DeletedClose = Checked<typeof deletedClose>;

const target = {
  /** The first effect of a handover. It holds the two endpoints and moves nothing. */
  pair: shape({ kind: oneOf("pair") }),
  mail: shape({ kind: oneOf("mail"), source_message_id: uuid, source_revision: positive64 }),
  child: shape({ kind: oneOf("child"), child: identity, runtime_generation: positive64, if_revision: unsigned64 }),
  scan: shape({ kind: oneOf("scan"), placement_revision: count }),
  /**
   * The last effect of a handover. It releases both sessions on every host that holds something, and moves nothing. After
   * the deletion of the predecessor it also keeps what the scan found, because no host is asked again.
   */
  close: (value: unknown): Checked<typeof completeClose> | DeletedClose => {
    if ((value as { reason?: unknown }).reason !== "predecessor-deleted") return completeClose(value);
    const checked = deletedClose(value);
    return (checked.children === null) === (checked.scan_error === null) ? invalid() : checked;
  },
};
const effectTarget: Check<Checked<typeof target.pair> | Checked<typeof target.mail> | Checked<typeof target.child> | Checked<typeof target.scan> | Checked<typeof target.close>> = value => {
  const kind = (value as { kind?: unknown } | null | undefined)?.kind;
  return target[oneOf("pair", "mail", "child", "scan", "close")(kind)](value);
};

/** One same-session resume carry between a delivered copy and the copy that exists now. */
const carry = shape({
  message_id: uuid, from: address, to: address, controller: address,
  source_revision: positive64, transferred_at_epoch: epoch,
});
/** Evidence for one mail effect. For a reply or a return it links the committed forward effect. */
const delivery = shape({
  destination_message_id: uuid, original_message_id: uuid, body_sha256: sha256, expires_at_epoch: epoch,
  kind: oneOf("ordinary", "reply", "return"), already_forwarded: flag,
  forward_effect_id: nullable(uuidV7), reply_copy_id: nullable(uuid), carries: list(carry, 8),
});
/** What one machine reported on prepare: the exact versions that its reservation fences. */
const reservation = shape({
  machine: label, lifecycle_enforced: nullable(flag),
  runtimes: list(shape({
    identity, runtime_generation: positive64, role: nullable(role), display_revision: unsigned64,
    lifecycle_managed: nullable(flag), stopped: flag, ready: flag,
  }), 8),
});

const payloads = {
  "journal-created": shape({ schema_version: oneOf("salon.handover-journal.v1"), journal_id: uuid }),
  "placement-accepted": shape({
    placement_revision: count, placement_sha256: sha256,
    owners: list(shape({ owner: label, participants, excluded: list(label, 1024) }), 1024),
  }),
  "handover-bound": shape({
    owner: label, participants, placement_revision: count, predecessor: runtime, successor: runtime,
  }),
  "participants-expanded": shape({ participants, placement_revision: count }),
  "request-bound": shape({
    request_id: uuidV7, caller: identity, operation: oneOf("transfer", "parent"), direction, final: flag, request_sha256: sha256,
  }),
  /**
   * The eligible rows of a transfer request, recorded even when there are none. `unresolved` says that the source had
   * other unread messages that cannot move.
   */
  "batch-recorded": shape({
    request_id: uuidV7, rows: list(shape({ source_message_id: uuid, source_revision: positive64 }), 256), unresolved: flag,
  }),
  "endpoint-resumed": shape({
    endpoint: oneOf("predecessor", "successor"), position: count,
    from: runtime, to: runtime, outcome: oneOf("resumed", "failed-kept", "failed-restored", "failed-record-only"),
    restored: nullable(runtime), launch_state: nullable(oneOf("stopped", "never-launched")),
  }),
  "rollback-bound": shape({ predecessor: runtime, successor: runtime }),
  "handover-closed": shape({ reason: closeReason }),
  "effect-opened": shape({ request_id: uuidV7, direction, source: runtime, destination: runtime, target: effectTarget }),
  "effect-reserved": shape({
    reservations: list(reservation, 1024, 1), delivery: nullable(delivery), parent_before: nullable(identity),
  }),
  "effect-decided": shape({ result: oneOf("commit", "abort"), reason: nullable(code) }),
  /** One machine's confirmation of the decision, with its receipt or its lineage readback. */
  "effect-settled": shape({
    machine: label, state: oneOf("committed", "aborted"),
    receipt: nullable(shape({ message_id: uuid, recipient: address, persisted_at_epoch: epoch, notification_suppressed: flag })),
    lineage: nullable(shape({ parent: identity, parent_revision: positive64 })),
  }),
};

export type HandoverEventKind = keyof typeof payloads;
type Payload<K extends HandoverEventKind> = Checked<(typeof payloads)[K]>;
export type DecisionResult = Payload<"effect-decided">["result"];
export type HandoverEvent<K extends HandoverEventKind = HandoverEventKind> = {
  [P in K]: {
    readonly kind: P;
    readonly handover_id: string | null;
    readonly effect_id: string | null;
    readonly payload: Payload<P>;
  }
}[K];

/** Validates one event and returns it with canonical member order. */
export function parseEvent(value: { kind: unknown; handover_id: unknown; effect_id: unknown; payload: unknown }): HandoverEvent {
  if (typeof value.kind !== "string" || !Object.hasOwn(payloads, value.kind)) return invalid();
  const kind = value.kind as HandoverEventKind;
  const journalWide = kind === "journal-created" || kind === "placement-accepted";
  const handoverId = nullable(uuidV7)(value.handover_id);
  const effectId = nullable(uuidV7)(value.effect_id);
  if ((handoverId === null) !== journalWide || (effectId === null) === kind.startsWith("effect-")) return invalid();
  return { kind, handover_id: handoverId, effect_id: effectId, payload: payloads[kind](value.payload) } as HandoverEvent;
}

/** What makes an event unique. A second event with the same key is a repeat or a conflict, never a new row. */
function eventKey(event: HandoverEvent): string {
  switch (event.kind) {
    case "journal-created": return event.kind;
    case "placement-accepted": return JSON.stringify([event.kind, event.payload.placement_revision]);
    case "participants-expanded": return JSON.stringify([event.kind, event.handover_id, event.payload.placement_revision]);
    case "request-bound":
    case "batch-recorded": return JSON.stringify([event.kind, event.payload.request_id]);
    case "endpoint-resumed": return JSON.stringify([event.kind, event.handover_id, event.payload.endpoint, event.payload.position]);
    case "effect-settled": return JSON.stringify([event.kind, event.effect_id, event.payload.machine]);
    case "effect-opened":
    case "effect-reserved":
    case "effect-decided": return JSON.stringify([event.kind, event.effect_id]);
    default: return JSON.stringify([event.kind, event.handover_id]);
  }
}

export interface RecordedDecision {
  readonly handover_id: string;
  readonly effect_id: string;
  readonly sequence: number;
  readonly result: DecisionResult;
}

/** The facts that later events depend on, derived from the event rows alone. */
export class HandoverState {
  readonly #sequences = new Map<string, number>();
  readonly #handovers = new Set<string>();
  /** The newest accepted placement, and the owner and participants of each handover that is not closed. */
  placement: { readonly revision: number; readonly sha256: string } | null = null;
  readonly open = new Map<string, { readonly owner: string; readonly participants: readonly string[] }>();
  /** The history of each handover. A closed one still answers its recorded requests and never opens again. */
  readonly ledgers = new Map<string, Ledger>();
  readonly #requests = new Map<string, string>();
  readonly #effects = new Map<string, string>();
  readonly decisions = new Map<string, RecordedDecision>();

  /** The sequence of an earlier event with the same key. */
  recorded(event: HandoverEvent): number | undefined { return this.#sequences.get(eventKey(event)); }

  /** The handover that a request key belongs to. */
  requestOwner(requestId: string): string | undefined { return this.#requests.get(requestId); }

  /** Refuses an event that does not follow from the rows before it. */
  assertFollows(event: HandoverEvent): void {
    if ((event.kind === "journal-created") !== (this.#sequences.size === 0) || this.recorded(event) !== undefined) return invalid();
    if (event.handover_id !== null && event.kind !== "handover-bound" && !this.#handovers.has(event.handover_id)) return invalid();
    if ((event.kind === "batch-recorded" || event.kind === "effect-opened")
      && this.#requests.get(event.payload.request_id) !== event.handover_id) return invalid();
    if (event.effect_id !== null && event.kind !== "effect-opened" && this.#effects.get(event.effect_id) !== event.handover_id) return invalid();
    if (event.kind === "participants-expanded") {
      const kept = this.open.get(event.handover_id!)?.participants ?? [];
      if (!kept.every(machine => event.payload.participants.includes(machine))) return invalid();
    }
    if (event.kind === "effect-settled") {
      const decided = this.decisions.get(event.effect_id!)?.result;
      if (decided !== (event.payload.state === "committed" ? "commit" : "abort")) return invalid();
    }
  }

  apply(event: HandoverEvent, sequence: number): void {
    this.#sequences.set(eventKey(event), sequence);
    if (event.kind === "placement-accepted") {
      this.placement = { revision: event.payload.placement_revision, sha256: event.payload.placement_sha256 };
    }
    if (event.kind === "handover-bound") {
      this.#handovers.add(event.handover_id!);
      this.open.set(event.handover_id!, { owner: event.payload.owner, participants: event.payload.participants });
      this.ledgers.set(event.handover_id!, new Ledger(event.payload));
    }
    if (event.kind === "participants-expanded") {
      const handover = this.open.get(event.handover_id!);
      if (handover) this.open.set(event.handover_id!, { ...handover, participants: event.payload.participants });
    }
    if (event.kind === "handover-closed") this.open.delete(event.handover_id!);
    if (event.handover_id !== null) this.ledgers.get(event.handover_id)?.apply(event);
    if (event.kind === "request-bound") this.#requests.set(event.payload.request_id, event.handover_id!);
    if (event.kind === "effect-opened") this.#effects.set(event.effect_id!, event.handover_id!);
    if (event.kind === "effect-decided") {
      this.decisions.set(event.effect_id!, {
        handover_id: event.handover_id!, effect_id: event.effect_id!, sequence, result: event.payload.result,
      });
    }
  }
}
