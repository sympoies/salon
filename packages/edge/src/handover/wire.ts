import { uniqueKeys } from "../resumeMove.ts";
import {
  address, direction, epoch, flag, HandoverError, identity, label, launchedOpener, list, nullable, oneOf, positive64, reference, role, shape, unsigned64, uuid, uuidV7, type Check, type Identity,
} from "./events.ts";
import { endpointsOf, MAX_EFFECTS, type Resume } from "./ledger.ts";
import { missing } from "./refusal.ts";

// The JSON shapes of domain-handover-v1. Every object is exact, so no peer text and no unknown member gets past a check here.

export const SCHEMA = "agent-session.domain-handover.v1";
/** Whether an installation can also reverse a handover. */
const STAGES = ["forward", "reversible"] as const;
export type Stage = (typeof STAGES)[number];
export const ROLE = "domain-coordinator";
export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_REPLY_BYTES = 1024 * 1024;
export const MAX_CALLER_CHARS = 2048;
export const MAX_ROWS = 256;
/** In one scan of all participants together. */
export const MAX_CHILDREN = 1024;

export type Operation = "transfer" | "parent";

/**
 * Parses one UTF-8 JSON document and refuses duplicate members. Integers become BigInt, because a JavaScript
 * number is not exact above 2^53. Any other number stays a number, which no check here accepts.
 */
export function parseExact(bytes: Uint8Array): unknown {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const revive = (_key: string, value: unknown, { source }: { source?: string }): unknown =>
    typeof value === "number" && /^(?:0|[1-9]\d{0,19})$/.test(source!) ? BigInt(source!) : value;
  const value: unknown = JSON.parse(text, revive as (key: string, value: unknown) => unknown);
  return uniqueKeys(text) ? value : invalid();
}

/** Serializes what `parseExact` returned. A BigInt becomes the same bare integer again. */
export function encodeExact(value: unknown): string {
  const { rawJSON } = JSON as unknown as { rawJSON(text: string): unknown };
  return JSON.stringify(value, (_key, member: unknown) => typeof member === "bigint" ? rawJSON(member.toString()) : member);
}

function invalid(): never { throw new HandoverError("handover-record-invalid"); }

/** Exact 64-bit integers travel as decimal text inside the relay, as in the journal. */
const decimal = (check: Check<string>): Check<string> => value => check(typeof value === "bigint" ? value.toString() : undefined);
const small = (check: Check<number>): Check<number> => value => check(typeof value === "bigint" ? Number(value) : undefined);
const generation = decimal(positive64);

const common = {
  schema_version: oneOf(SCHEMA), handover_id: uuidV7, request_id: uuidV7, direction, source: identity, destination: identity,
};
const transferRequest = shape({ ...common, apply: flag, final: flag });
const parentRequest = shape({ ...common, child: identity, runtime_generation: generation, if_revision: decimal(unsigned64) });
export type TransferRequest = ReturnType<typeof transferRequest>;
export type ParentRequest = ReturnType<typeof parentRequest>;
export type ClientRequest = TransferRequest | ParentRequest;

export function parseRequest(operation: Operation, bytes: Uint8Array): ClientRequest {
  const value = parseExact(bytes);
  const request = operation === "transfer" ? transferRequest(value) : parentRequest(value);
  const { source, destination } = request;
  if ((source.machine === destination.machine && source.session_id === destination.session_id)
    || ("final" in request && request.final && request.direction === "rollback")) return invalid();
  return request;
}

/** The six members that every request has and every answer repeats. */
export const commonOf = ({ schema_version, handover_id, request_id, direction, source, destination }: ClientRequest): object =>
  ({ schema_version, handover_id, request_id, direction, source, destination });

/** The complete client object again, with its exact integers. */
export const wireRequest = (request: ClientRequest): object => "child" in request
  ? { ...request, runtime_generation: BigInt(request.runtime_generation), if_revision: BigInt(request.if_revision) } : request;

/** What a host attested about one session, in the form in which it said so. */
export const wireRuntime = (attested: Omit<Runtime, "role"> & { readonly role: string | null }): object =>
  ({ ...attested, runtime_generation: BigInt(attested.runtime_generation), display_revision: BigInt(attested.display_revision) });

/** The identity that the origin daemon authenticated. The encoding must be the canonical one. */
export function parseCaller(encoded: string): Identity {
  const bytes = Buffer.from(encoded, "base64url");
  return bytes.toString("base64url") === encoded ? identity(parseExact(bytes)) : invalid();
}

export const sameIdentity = (left: Identity, right: Identity): boolean => left.machine === right.machine && left.session_id === right.session_id
  && left.session_created_at === right.session_created_at && left.session_incarnation === right.session_incarnation;

const runtime = shape({
  identity, runtime_generation: generation, role: nullable(role), lifecycle_managed: nullable(flag), display_revision: decimal(unsigned64), stopped: flag, ready: flag,
});
export type Runtime = ReturnType<typeof runtime>;

const receiptMembers = {
  schema_version: oneOf("agent-session.remote-delivery.v1"), message_id: uuid, state: oneOf("delivered"), recipient: address, persisted_at_epoch: small(epoch),
};
const plainReceipt = shape(receiptMembers);
const suppressedReceipt = shape({ ...receiptMembers, notification_suppressed: value => value === true ? value : invalid() });
const receipt = (value: unknown) => value !== null && typeof value === "object" && Object.hasOwn(value, "notification_suppressed") ? suppressedReceipt(value) : plainReceipt(value);
const sourceRow = shape({
  source_message_id: uuid, destination_message_id: nullable(uuid),
  state: oneOf("eligible", "queued", "delivered", "blocked", "rejected", "delivery-unknown"),
  reason: nullable(oneOf("message-forward-loop", "message-forward-invalid", "message-forward-depth-exceeded", "message-transfer-destination-conflict",
    "quota-exceeded", "delivery-unknown", "already-forwarded")),
  receipt: nullable(receipt), source_revision: generation,
});
export type Receipt = ReturnType<typeof receipt>;
export type SourceRow = ReturnType<typeof sourceRow>;

const observed = {
  effect_id: uuidV7, nonce: uuidV7, state: oneOf("observed"), handover_stage: oneOf(...STAGES), children: list(identity, 0), runtimes: list(runtime, 8),
};
const observedCoordinator = shape(observed);
// The steps of a resume chain are checked together with the recorded ones.
const chain = list(value => value, 1024);
type Place = Pick<ClientRequest, "direction" | "source" | "destination"> & { readonly final?: boolean };
const record: Check<Readonly<Record<string, unknown>>> = value =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : invalid();
/** The host of each endpoint must attest its chain, and no other host may. */
function chainsAt(machine: string, request: Place) {
  const { predecessor, successor } = endpointsOf(request);
  return { ...(machine === predecessor.machine ? { predecessor_resumes: chain } : {}), ...(machine === successor.machine ? { successor_resumes: chain } : {}) };
}
/** In place of its runtime, the host of the predecessor can prove that it was deleted. Only a final pass may meet that. */
function deletionAt(value: unknown, machine: string, { direction, source, final }: Place) {
  const proved = direction === "forward" && final && machine === source.machine && Object.hasOwn(record(value), "predecessor_deleted");
  return { ...(proved ? { predecessor_deleted: identity } : {}) };
}
const mail = { messages: list(sourceRow, MAX_ROWS), remaining_unread: small(epoch), other_incarnation_unread: small(epoch) };
const observedAll = shape({ ...observed, predecessor_resumes: chain, successor_resumes: chain, ...mail });

export type Observation = ReturnType<typeof observedCoordinator> & Partial<ReturnType<typeof observedAll>> & { readonly predecessor_deleted?: Identity };
/** What a host says about the two sessions of a handover. */
export type Attested = Pick<Observation, "runtimes" | "predecessor_resumes" | "successor_resumes" | "predecessor_deleted">;

const resumeMembers = { from: identity, from_generation: generation, to: identity, to_generation: generation, outcome: oneOf("resumed", "failed-kept", "failed-restored", "failed-record-only") };
const plainResume = shape(resumeMembers);
const restoredResume = shape({ ...resumeMembers, restored: shape({ identity, runtime_generation: generation }) });
const recordResume = shape({ ...resumeMembers, launch_state: oneOf("stopped", "never-launched") });
/** One step of a resume chain in the form of the journal. */
export const parseResume: Check<Resume> = value => {
  const { outcome } = record(value);
  const restored = outcome === "failed-restored" ? restoredResume(value) : null;
  const kept = outcome === "failed-record-only" ? recordResume(value) : null;
  const step = restored ?? kept ?? plainResume(value);
  return {
    from: { identity: step.from, runtime_generation: step.from_generation }, to: { identity: step.to, runtime_generation: step.to_generation }, outcome: step.outcome,
    restored: restored && restored.restored, launch_state: kept && kept.launch_state,
  };
};

/** The answer to `observe` on the transfer route. Only the host of the source lists mail. */
export function parseTransferObservation(value: unknown, machine: string, request: Place): Observation {
  const messages = (value as { messages?: unknown } | null)?.messages;
  if (Array.isArray(messages) && messages.length > MAX_ROWS) throw missing(machine, "limit-exceeded");
  return shape({ ...observed, ...chainsAt(machine, request), ...deletionAt(value, machine, request), ...(machine === request.source.machine ? mail : {}) })(value);
}

const scannedChild = shape({ child: identity, runtime_generation: generation, if_revision: decimal(unsigned64) });
export type ScannedChild = ReturnType<typeof scannedChild>;
const scannedChildren = list(scannedChild, MAX_CHILDREN);
/** A child that the forward direction moved and that the successor no longer has. */
const settledChild = shape({ effect_id: uuidV7, child: identity, state: oneOf("moved", "deleted"), parent_revision: generation });
export type SettledChild = ReturnType<typeof settledChild>;
const settledChildren = list(settledChild, MAX_EFFECTS);

/** The answer of one participant to a scan. Only a host of the coordinator or of an endpoint also attests runtimes. */
export type Scanned = Attested & { readonly children: ScannedChild[]; readonly settled_children?: SettledChild[] };
export function parseScan(value: unknown, machine: string, request: Place, required: boolean): Scanned {
  const { scan_complete, children, settled_children } = record(value);
  // Only a rollback has settled children. A host that leaves them out has another stage.
  let listed: ScannedChild[] | null = null;
  try {
    listed = scannedChildren(children);
    if (request.direction === "rollback" && settled_children !== undefined) settledChildren(settled_children);
  } catch { listed = null; }
  if (scan_complete !== true || !listed?.every(({ child }) => child.machine === machine)
    || new Set(listed.map(({ child }) => child.session_id)).size !== listed.length) throw missing(machine, "incomplete-scan");
  return shape({ ...observed, runtimes: list(runtime, required ? 8 : 0), children: scannedChildren, scan_complete: flag, ...(request.direction === "rollback" ? { settled_children: settledChildren } : {}), ...chainsAt(machine, request), ...deletionAt(value, machine, request) })(value);
}

/** What each required host attests for a parent change, on `observe` and on `prepare`. */
export type ParentAttestation = Attested & { readonly lifecycle_enforced: boolean };
export function parseParentAttestation(value: unknown, state: "observed" | "prepared", machine: string, request: Place): ParentAttestation {
  return shape({ ...observed, state: oneOf(state), lifecycle_enforced: flag, ...chainsAt(machine, request) })(value);
}

const attested = { ...observed, state: oneOf("prepared") };
const preparedCoordinator = shape(attested);
const ordinary = { envelope: record, source_message_id: uuid, source_revision: generation, kind: oneOf("ordinary") };
const ordinaryDelivery = shape(ordinary);
const replyDelivery = shape({ ...ordinary, kind: oneOf("reply"), forward_effect_id: uuidV7, reply_copy_id: uuid });
const returnDelivery = shape({ ...ordinary, kind: oneOf("return"), forward_effect_id: uuidV7 });
/** What a source offers for one message. `sent` is exactly what it returned, for the destination. */
export interface Delivery {
  readonly sent: object;
  readonly link: ReturnType<typeof ordinaryDelivery> | ReturnType<typeof replyDelivery> | ReturnType<typeof returnDelivery>;
  /** The destination already has this copy from an earlier forward. */
  readonly alreadyForwarded: boolean;
}
/** Only the forward direction collects replies, and only a rollback returns copies. A returned copy was never there before. */
const deliveryOf = (direction: ClientRequest["direction"]): Check<Delivery> => value => {
  const { already_forwarded, ...link } = record(value);
  const alreadyForwarded = Object.hasOwn(record(value), "already_forwarded");
  const linked = direction === "forward" ? replyDelivery : returnDelivery;
  if (alreadyForwarded && (already_forwarded !== true || link.kind === "return")) return invalid();
  return { sent: record(value), link: link.kind === "ordinary" ? ordinaryDelivery(link) : linked(link), alreadyForwarded };
};
export type Prepared = ReturnType<typeof preparedCoordinator> & Attested & { readonly delivery?: Delivery };

/** The answer to `prepare` on the transfer route. For a message the host of the source returns its delivery. */
export function parsePrepared(value: unknown, machine: string, request: Place, row: boolean): Prepared {
  return shape({ ...attested, ...chainsAt(machine, request), ...deletionAt(value, machine, request), ...(row && machine === request.source.machine ? { delivery: deliveryOf(request.direction) } : {}) })(value);
}

/** The recorded parent of a moved child. `sent` is the complete lineage as its host returned it. */
export interface Lineage { readonly sent: object; readonly parent: Identity; readonly parent_revision: string }
const opener: Check<unknown> = value => (value !== null && typeof value === "object" && Object.hasOwn(value, "session_incarnation") ? launchedOpener : reference)(value);
const lineageRecord = shape({
  schema_version: oneOf("agent-session.session-lineage.v2"), machine: label, opener: nullable(opener), parent: identity, parent_revision: generation,
  starter: shape({ kind: oneOf("session", "console", "operator"), via: oneOf("cli", "console", "http") }), budget: value => value === null ? value : invalid(),
});
const lineage: Check<Lineage> = value => {
  const { parent, parent_revision } = lineageRecord(value);
  return { sent: value as object, parent, parent_revision };
};

const settlement = { effect_id: uuidV7, nonce: uuidV7, state: oneOf("prepared", "committed", "aborted", "absent") };
const plainSettlement = shape(settlement);
const receiptSettlement = shape({ ...settlement, state: oneOf("committed"), receipt });
const lineageSettlement = shape({ ...settlement, state: oneOf("committed"), lineage });
export type Settlement = ReturnType<typeof plainSettlement> & { readonly receipt?: Receipt; readonly lineage?: Lineage };

/** The answer to `commit`, `abort` and `inspect`. */
export function parseSettlement(value: unknown): Settlement {
  const has = (member: string): boolean => value !== null && typeof value === "object" && Object.hasOwn(value, member);
  return (has("receipt") ? receiptSettlement : has("lineage") ? lineageSettlement : plainSettlement)(value);
}
