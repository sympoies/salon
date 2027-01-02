// A real edge in front of fixture daemons that speak the private side of domain-handover-v1. Every
// daemon checks the two credentials and the binding of each call, and keeps its own call log.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { AccessStore } from "../../src/accessStore.ts";
import type { EdgeConfig, PrincipalConfig } from "../../src/config.ts";
import { LIMITS, type Limits } from "../../src/handover/clock.ts";
import type { Identity } from "../../src/handover/events.ts";
import { initializeHandoverEvidence, readHandoverStatus } from "../../src/handover/evidence.ts";
import { createEdgeServer } from "../../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "../support.ts";
import { id, pairDirectories, protectedTree } from "./handoverFixture.ts";

export const MACHINES = ["host-a", "host-b", "host-c", "host-d", "host-e"] as const;
export type Machine = (typeof MACHINES)[number];
export const AUTHORITY = "relay-authority";
/** As long as the settings of an edge require. */
const ingressToken = (machine: string): string => `ingress-${machine}-${"x".repeat(32)}`;
export const MAX_U64 = "18446744073709551615";
/** Text that only a daemon writes. It must never leave the relay. */
export const PEER_TEXT = "peer-diagnostic /srv/private/session.json";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const session = (machine: string, name: string): Identity => ({
  machine, session_id: name, session_created_at: "2027-01-02T03:04:05.123456789Z", session_incarnation: `${name}-launch`,
});
export const source = session("host-a", "predecessor");
export const destination = session("host-b", "successor");
export const child = session("host-d", "child");
export const base64url = (value: unknown): string => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

export const mailRow = (value: number, overrides: Record<string, unknown> = {}) => ({
  source_message_id: id(value), destination_message_id: null, state: "eligible", reason: null, receipt: null, source_revision: 1, ...overrides,
});

export interface Call {
  readonly op: string;
  readonly step: string;
  readonly effect: string;
  readonly body: Record<string, unknown>;
  readonly binding: Record<string, unknown>;
}
type Json = Record<string, unknown>;
/** Writes the reply itself, or returns data to answer with. Returning nothing leaves the call open. */
type Behavior = (call: Call, res: ServerResponse, data: Json) => unknown;

/** Serializes `{ u64: text }` as a bare integer, because a JavaScript number cannot hold it. */
export const u64 = (text: string) => ({ u64: text });
/** Parses like `JSON.parse`, but keeps an integer that is too large for a number in the same form. */
export const decode = (text: string): unknown => JSON.parse(text, ((_key: string, value: unknown, { source }: { source?: string }) =>
  typeof value === "number" && !Number.isSafeInteger(value) ? u64(source!) : value) as (key: string, value: unknown) => unknown);
export const encode = (value: unknown): string => JSON.stringify(value).replace(/\{"u64":"(\d+)"\}/g, "$1");
export const answer = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" }).end(typeof body === "string" ? body : encode(body));
};
export const refusal = (status: number, code: string, details: unknown = {}, message = PEER_TEXT): Behavior =>
  (_call, res) => answer(res, status, { ok: false, error: { code, message, details } });

const NOW = Math.floor(Date.now() / 1000);
const address = ({ machine, session_id, session_incarnation }: Identity) => ({ machine, session_id, session_incarnation });
/** The copy that a stopped source offers to the successor. */
export function transferEnvelope(row: Json, from: Identity, to: Identity, copy: string, forwarding: Json = {}): Json {
  const body = `body of ${row.source_message_id as string}`;
  const body_sha256 = createHash("sha256").update(body).digest("hex");
  return {
    schema_version: "agent-session.remote-transfer.v1", message_id: copy, from: address(from), to: address(to), body, body_sha256,
    created_at_epoch: NOW, expires_at_epoch: NOW + 3600, reply_to: null, reply_depth: 0, category: "progress",
    forwarding: {
      attestation: "forwarder", original_message_id: row.source_message_id, original_sender: address(session("host-e", "writer")), original_recipient: address(from),
      original_created_at_epoch: NOW - 60, original_expires_at_epoch: NOW + 3600, body_sha256,
      hops: [{ source_message_id: row.source_message_id, source_revision: row.source_revision, forwarder: address(from), recipient: address(to), forwarded_at_epoch: NOW }],
      ...forwarding,
    },
  };
}

interface StoredEffect { state: "prepared" | "committed" | "aborted"; readonly handover: string; readonly direction: string; readonly close: boolean; readonly row: string | null; readonly delivery: Json | null; receipt: Json | null; lineage?: Json; moved?: { readonly direction: string; readonly child: Identity; readonly revision: string } }
/** A session of this host that has a parent. The revision is decimal text. */
export interface Child { readonly identity: Identity; parent: Identity; revision: string; generation: string; readonly moves: string[] }
/** The record that the child's host keeps and returns. */
export const lineage = (owned: Child): Json => ({
  schema_version: "agent-session.session-lineage.v2", machine: owned.identity.machine, opener: null, parent: owned.parent, parent_revision: u64(owned.revision),
  starter: { kind: "operator", via: "cli" }, budget: null,
});
/** The largest revision that can still increase. */
export const LAST_REVISION = "18446744073709551614";

interface Launch { readonly identity: Identity; readonly runtime_generation: string }
export type Outcome = "resumed" | "failed-kept" | "failed-restored" | "failed-record-only";
/** One of the two sessions as its host knows it: the launch that the handover was bound to, and every resume since then. */
export interface Endpoint { base: Identity; record: Launch; broker: Launch; readonly steps: Json[]; deleted?: boolean }
const endpoint = (identity: Identity): Endpoint => ({ base: identity, record: { identity, runtime_generation: MAX_U64 }, broker: { identity, runtime_generation: MAX_U64 }, steps: [] });
export const sameSession = (left: Identity, right: Identity): boolean =>
  left.machine === right.machine && left.session_id === right.session_id && left.session_created_at === right.session_created_at;

async function fixtureDaemon(t: TestContext, machine: Machine, attestedManagement: Map<string, boolean | null>, endpoints: Record<"predecessor" | "successor", Endpoint>, stage: string) {
  const calls: Call[] = [];
  const nonces = new Set<unknown>();
  const faults: unknown[] = [];
  const effects = new Map<string, StoredEffect>();
  /** The handovers that a close has released here. They accept only `inspect` and a repeated decision. */
  const released = new Set<string>();
  /** Every copy that this host has stored, by its message ID. */
  const inbox = new Map<string, Json>();
  /** The revision of each copy that is still unread here. */
  const unread = new Map<string, number>();
  const state = {
    /** Runs before the call has any effect. True means that it took over the reply. */
    intercept: null as ((call: Call, res: ServerResponse) => boolean) | null, minted: 0,
    delivery: (value: Json): Json => value,
    stage, behavior: null as Behavior | null, messages: [] as Json[], remaining: 0, other: 0,
    /** The lifecycle policy of this host, and the classification of its sessions. */
    enforced: false, managed: null as boolean | null, children: [] as Child[],
    /** The proof that a child was deleted here, with its last revision. */
    deleted: [] as { readonly identity: Identity; readonly revision: string }[] };
  /** What a rollback asks about the children that were moved here: those that the successor no longer has, without the returned ones. */
  const settledChildren = (successor: Identity): Json[] => {
    const newest = new Map<string, Json>();
    for (const [effect_id, { state: step, moved }] of effects) {
      if (step !== "committed" || !moved) continue;
      if (moved.direction === "rollback") { newest.delete(moved.child.session_id); continue; }
      const owned = state.children.find(({ identity }) => sameSession(identity, moved.child)), deleted = state.deleted.find(({ identity }) => sameSession(identity, moved.child));
      newest.delete(moved.child.session_id);
      if (owned && !sameSession(owned.parent, successor) && BigInt(owned.revision) > BigInt(moved.revision)) newest.set(moved.child.session_id, { effect_id, child: owned.identity, state: "moved", parent_revision: u64(owned.revision) });
      if (deleted) newest.set(moved.child.session_id, { effect_id, child: deleted.identity, state: "deleted", parent_revision: u64(deleted.revision) });
    }
    return [...newest.values()];
  };
  const count = (req: IncomingMessage, name: string) => req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    try {
      const op = /^\/coordination\/handover\/(transfer|parent)\/v1$/.exec(req.url ?? "")?.[1];
      assert.ok(op, `unexpected call ${req.url}`);
      assert.equal(req.method, "POST");
      for (const [name, value] of Object.entries({
        authorization: `Bearer operator-${machine}`, "x-agent-session-relay-token": ingressToken(machine), "content-type": "application/json", "accept-encoding": "identity",
      })) assert.deepEqual([req.headers[name], count(req, name)], [value, 1]);
      assert.equal(req.headers["x-agent-session-handover-caller"], undefined, "the origin header stays at the relay");
      assert.equal(count(req, "x-agent-session-handover-binding"), 1);
      const binding = JSON.parse(Buffer.from(req.headers["x-agent-session-handover-binding"] as string, "base64url").toString()) as Json;
      assert.deepEqual(Object.keys(binding).sort(), ["body_sha256", "caller", "expires_at", "issued_at", "machine", "nonce", "op", "owner"]);
      assert.deepEqual([binding.owner, binding.machine, binding.op], ["owner-1", machine, op]);
      assert.equal(binding.body_sha256, createHash("sha256").update(raw).digest("hex"));
      assert.match(binding.nonce as string, UUID_V7);
      assert.ok(!nonces.has(binding.nonce), "every attempt has a fresh binding");
      nonces.add(binding.nonce);
      const now = Date.now() / 1000;
      const { issued_at, expires_at } = binding as { issued_at: number; expires_at: number };
      assert.ok(issued_at <= now && expires_at > now && expires_at - issued_at <= 15);
      const body = decode(raw.toString()) as Json;
      const { step, effect_id } = body as { step: string; effect_id: string };
      assert.match(effect_id, UUID_V7);
      const request = body.request as { handover_id: string; direction: string; source: Identity; destination: Identity; final?: boolean; child?: Identity; runtime_generation: unknown; if_revision: unknown };
      const isSource = request.source.machine === machine, isDestination = request.destination.machine === machine;
      const [predecessor, successor] = request.direction === "rollback" ? [request.destination, request.source] : [request.source, request.destination];
      const isPredecessor = predecessor.machine === machine, isSuccessor = successor.machine === machine;
      const attesting = step === "observe" || step === "prepare";
      const known = (identity: Identity): Endpoint | undefined => Object.values(endpoints).find(({ base }) => sameSession(base, identity));
      const baseOf = (identity: Identity): Identity => known(identity)?.base ?? identity;
      assert.deepEqual([body.predecessor_base, body.successor_base],
        [attesting && isPredecessor ? baseOf(predecessor) : undefined, attesting && isSuccessor ? baseOf(successor) : undefined], "the launches that the handover was bound to");
      const scan = body.scan !== undefined;
      if (scan) assert.deepEqual([body.scan, step, op], [true, "observe", "transfer"]);
      assert.ok(calls.every(earlier => earlier.effect !== effect_id || (earlier.body.scan !== undefined) === scan), "a scan has its own effect");
      if (body.close !== undefined) assert.deepEqual([body.close, op, request.direction, scan, step === "observe", Object.keys(body).filter(key => !["request", "step", "effect_id", "close", "predecessor_base", "successor_base"].includes(key))],
        request.direction === "rollback" ? ["rollback-complete", "transfer", "rollback", false, false, []] : ["predecessor-deleted", "transfer", "forward", false, false, []]);
      assert.ok(calls.every(earlier => earlier.effect !== effect_id || earlier.body.close === body.close), "every step of a close says so");
      assert.ok(!released.has(request.handover_id) || step === "inspect" || effects.get(effect_id)?.close, "a released handover is not read or changed again");
      assert.ok(calls.every(earlier => earlier.effect !== effect_id || encode(earlier.body.request) === encode(body.request)), "an effect keeps its request");
      const call = { op, step, effect: effect_id, body, binding };
      calls.push(call);
      if (state.intercept?.(call, res)) return;

      if (attesting && [request.source, request.destination].some(identity => identity.machine === machine
        && (known(identity)?.record.identity.session_incarnation ?? identity.session_incarnation) !== identity.session_incarnation)) {
        answer(res, 409, { ok: false, error: { code: "session-incarnation-conflict", message: PEER_TEXT, details: {} } });
        return;
      }
      // The proof of the deletion exists for a final pass in the forward direction only.
      const gone = attesting && endpoints.predecessor.deleted === true && sameSession(predecessor, endpoints.predecessor.base) && isPredecessor;
      if (gone && !(request.direction === "forward" && request.final)) {
        if (request.direction === "rollback") answer(res, 403, { ok: false, error: { code: "handover-rollback-forbidden", message: PEER_TEXT, details: {} } });
        else answer(res, 503, { ok: false, error: { code: "handover-evidence-unavailable", message: PEER_TEXT, details: { machine, cause: "missing-evidence" } } });
        return;
      }
      const caller = binding.caller as Identity;
      const same = (left: Identity, right: Identity) => JSON.stringify(left) === JSON.stringify(right);
      // An effect from before a restart still names the launch of that time.
      const generationOf = (identity: Identity) => known(identity)?.steps.find(({ from }) => same(from as Identity, identity))?.from_generation ?? u64(known(identity)?.record.runtime_generation ?? MAX_U64);
      const runtime = (identity: Identity, stopped: boolean) => ({
        identity, runtime_generation: generationOf(identity), role: "domain-coordinator", lifecycle_managed: state.managed, display_revision: 0, stopped, ready: !stopped,
      });
      const owned = request.child?.machine === machine ? state.children.find(({ identity }) => same(identity, request.child!)) : undefined;
      assert.equal(request.child !== undefined, op === "parent");
      const exact = (value: unknown, text: string) => encode(value) === text;
      if (request.child?.machine === machine && attesting && effects.get(effect_id)?.state !== "prepared") {
        const refuse = (status: number, code: string, details: Json = {}) => answer(res, status, { ok: false, error: { code, message: PEER_TEXT, details } });
        if (!owned || !exact(request.runtime_generation, owned.generation)) { refuse(409, "session-incarnation-conflict"); return; }
        if (owned.parent.session_id !== request.source.session_id || owned.parent.session_created_at !== request.source.session_created_at) { refuse(403, "lineage-set-parent-forbidden"); return; }
        if (!exact(request.if_revision, owned.revision)) { refuse(409, "lineage-revision-conflict", { current_revision: u64(owned.revision) }); return; }
      }
      const settled = effects.get(effect_id);
      if (step === "prepare") {
        if (settled && settled.state !== "prepared") { answer(res, 409, { ok: false, error: { code: "handover-binding-conflict", message: PEER_TEXT, details: {} } }); return; }
        const mine = [...effects.values()].filter(({ handover }) => handover === request.handover_id);
        if (!settled && body.close && !isSource && !isDestination && caller.machine !== machine && !mine.some(({ state: held }) => held === "committed")) {
          answer(res, 403, { ok: false, error: { code: "handover-owner-mismatch", message: PEER_TEXT, details: {} } });
          return;
        }
        if (!settled && body.close && (mine.some(({ state: held }) => held === "prepared")
          || ((isSource || isDestination) && !mine.some(({ state: held, direction }) => held === "committed" && direction === request.direction)))) {
          answer(res, 409, { ok: false, error: { code: "handover-order-invalid", message: PEER_TEXT, details: {} } });
          return;
        }
        if (!settled) {
          const row = isSource && body.source_message_id ? body.source_message_id as string : null;
          const offered = row && state.messages.find(message => message.source_message_id === row);
          if (row) assert.deepEqual([offered && offered.state, offered && offered.source_revision], ["eligible", body.source_revision]);
          const copy = `01900000-0000-7000-9000-${machine.slice(-1)}${String(state.minted += 1).padStart(11, "0")}`;
          // A copy that an earlier effect delivered here goes back with its whole way.
          const forward = [...effects].find(([, { receipt }]) => row !== null && receipt?.message_id === row && inbox.has(row))?.[0];
          effects.set(effect_id, { state: "prepared", handover: request.handover_id, direction: request.direction, close: body.close !== undefined, row, receipt: null, delivery: isSource
            ? offered ? state.delivery({ envelope: { ...(forward ? { ...inbox.get(row!), message_id: copy, from: address(request.source), to: address(request.destination) }
              : transferEnvelope(offered, request.source, request.destination, copy)), ...(isDestination ? { body: undefined } : {}) },
              source_message_id: row, source_revision: offered.source_revision, ...(forward ? { kind: "return", forward_effect_id: forward } : { kind: "ordinary" }) }) : null
            : (body.delivery ?? null) as Json | null });
          attestedManagement.set(machine, state.managed);
        }
      } else if (step === "commit" || step === "abort" || step === "inspect") {
        if (step === "abort") {
          if (settled?.state === "committed") { answer(res, 409, { ok: false, error: { code: "handover-binding-conflict", message: PEER_TEXT, details: {} } }); return; }
          effects.set(effect_id, { ...(settled ?? { handover: request.handover_id, direction: request.direction, close: body.close !== undefined, row: null, delivery: null, receipt: null }), state: "aborted" });
        }
        if (step === "commit") {
          if (!settled || settled.state === "aborted") { answer(res, 409, { ok: false, error: { code: "handover-reconcile-required", message: PEER_TEXT, details: {} } }); return; }
          if (settled.state === "prepared" && settled.delivery && isDestination) {
            const envelope = settled.delivery.envelope as Json;
            // A copy that was forwarded before keeps its own way here.
            if (!inbox.has(envelope.message_id as string)) {
              inbox.set(envelope.message_id as string, envelope);
              unread.set(envelope.message_id as string, 1);
            }
            settled.receipt = { schema_version: "agent-session.remote-delivery.v1", message_id: envelope.message_id, state: "delivered", recipient: address(request.destination), persisted_at_epoch: NOW };
          }
          if (settled.state === "prepared" && settled.row) {
            if (!isDestination) assert.equal((body.receipt as Json | undefined)?.message_id, (settled.delivery!.envelope as Json).message_id, "the source settles only against the stored copy");
            state.messages = state.messages.filter(message => message.source_message_id !== settled.row);
            unread.delete(settled.row);
            state.remaining = Math.max(0, state.remaining - 1);
          }
          if (settled.state === "prepared" && owned) {
            assert.deepEqual(body.runtimes, decode(encode([predecessor, successor].map(identity => ({ ...runtime(identity, identity === request.source), lifecycle_managed: attestedManagement.get(identity.machine) ?? null })))),
              "the writer gets both endpoints as their hosts attested them, the predecessor first");
            owned.parent = request.destination;
            owned.revision = (BigInt(owned.revision) + 1n).toString();
            owned.moves.push(effect_id);
            settled.lineage = lineage(owned);
            settled.moved = { direction: request.direction, child: owned.identity, revision: owned.revision };
          } else if (settled.state === "prepared") assert.equal(body.runtimes, undefined, "only the writer needs the endpoints");
          settled.state = "committed";
          if (settled.close) released.add(request.handover_id);
        }
        const now = effects.get(effect_id);
        const data: Json = { effect_id, nonce: binding.nonce, state: now?.state ?? "absent", ...(now?.state === "committed" && now.receipt ? { receipt: now.receipt } : {}),
          ...(now?.state === "committed" && now.lineage ? { lineage: now.lineage } : {}) };
        const replied = state.behavior ? await state.behavior(call, res, data) : data;
        if (replied) answer(res, 200, { ok: true, data: replied });
        return;
      }
      const delivery = step === "prepare" && isSource ? effects.get(effect_id)!.delivery : null;
      const data: Json = {
        effect_id, nonce: binding.nonce, state: step === "prepare" ? "prepared" : "observed", handover_stage: state.stage,
        children: !scan ? [] : state.children.filter(({ parent }) => parent.session_id === request.source.session_id && parent.session_created_at === request.source.session_created_at)
          .map(({ identity, generation, revision }) => ({ child: identity, runtime_generation: u64(generation), if_revision: u64(revision) })),
        ...(scan ? { scan_complete: true } : {}), ...(scan && request.direction === "rollback" ? { settled_children: settledChildren(successor) } : {}),
        runtimes: [
          ...(isSource && !gone ? [runtime(request.source, true)] : []), ...(isDestination ? [runtime(request.destination, false)] : []),
          ...(caller.machine === machine && !same(caller, request.destination) ? [runtime(caller, false)] : []),
          ...(owned ? [{ ...runtime(owned.identity, false), runtime_generation: u64(owned.generation), role: "Reviewer_1" }] : []),
        ],
        ...(gone ? { predecessor_deleted: endpoints.predecessor.record.identity } : {}),
        ...(op === "parent" ? { lifecycle_enforced: state.enforced } : {}),
        ...(isPredecessor ? { predecessor_resumes: known(predecessor)?.steps ?? [] } : {}), ...(isSuccessor ? { successor_resumes: known(successor)?.steps ?? [] } : {}),
        ...(isSource && step === "observe" && op === "transfer" && !scan ? { messages: state.messages, remaining_unread: state.remaining, other_incarnation_unread: state.other } : {}),
        ...(delivery ? { delivery } : {}),
      };
      const replied = state.behavior ? await state.behavior(call, res, data) : data;
      if (replied) answer(res, 200, { ok: true, data: replied });
    } catch (error) { faults.push(error); res.destroy(); }
  });
  const { base } = await listenOnLoopback(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  /** Gives every unread copy to the next launch of its holder, as a broker that replaces another one does. */
  const carry = (from: Identity, to: Identity): void => {
    for (const [copy, revision] of unread) {
      const envelope = inbox.get(copy)!, forwarding = envelope.forwarding as { hops: Json[] };
      if ((envelope.to as Json).session_id !== from.session_id) continue;
      const last = forwarding.hops.at(-1)!;
      const transfer = { message_id: copy, from: address(from), to: address(to), controller: address(from), source_revision: revision, transferred_at_epoch: NOW };
      inbox.set(copy, { ...envelope, forwarding: { ...forwarding, hops: [...forwarding.hops.slice(0, -1), { ...last, recipient_transfers: [...last.recipient_transfers as Json[] ?? [], transfer] }] } });
      unread.set(copy, revision + 1);
    }
  };
  return { machine, base, calls, state, effects, released, inbox, unread, carry, faults };
}
export type Daemon = Awaited<ReturnType<typeof fixtureDaemon>>;

const principal = (owner: string, machines: string[]): PrincipalConfig => ({ id: owner, token: `${owner}-token`, machines, permissions: [] });

export interface RelayOptions {
  /** Where the coordinator runs. Its session ID is `coordinator`. */
  readonly coordinator?: Machine;
  readonly limits?: Partial<Limits>;
  /** The activated stage of the relay and of every host. */
  readonly stage?: "forward" | "reversible";
  readonly configure?: (config: EdgeConfig) => EdgeConfig;
}
export interface Send {
  readonly token?: string | null;
  readonly caller?: Identity | string | readonly string[] | null;
  readonly headers?: OutgoingHttpHeaders;
  readonly method?: string;
  readonly query?: string;
  /** Another edge on the same files. */
  readonly to?: number;
}

/**
 * owner-1 can use host-a to host-d, and owner-2 host-e. The predecessor runs on host-a, the successor on
 * host-b and the child on host-d. Nothing but a request that needs a host may call its daemon.
 */
export async function handoverRelay(t: TestContext, options: RelayOptions = {}) {
  const coordinator = session(options.coordinator ?? "host-c", "coordinator");
  const stage = options.stage ?? "forward";
  /** What each host said about its sessions on its last prepare. */
  const attestedManagement = new Map<string, boolean | null>();
  const endpoints = { predecessor: endpoint(source), successor: endpoint(destination) };
  const daemons = Object.fromEntries(await Promise.all(MACHINES.map(async machine => [machine, await fixtureDaemon(t, machine, attestedManagement, endpoints, stage)]))) as Record<Machine, Daemon>;
  const directories = pairDirectories(t);
  initializeHandoverEvidence(directories);
  const tree = protectedTree(t);
  const designate = (identity: Identity): void => tree.install("current-coordinator.json", { schema_version: "agent-session.current-coordinator.v1", coordinator: identity });
  const revoke = (): void => rmSync(join(tree.directory, "current-coordinator.json"));
  const participants = ["host-a", "host-b", "host-c", "host-d"];
  const place = (revision: number, owner: object = {}): void => tree.install("handover-placement.json", {
    schema_version: "salon.handover-placement.v1", revision, owners: [{ owner: "owner-1", participants, excluded: [], ...owner }],
  });
  designate(coordinator);
  place(1);

  const db = join(directories.root, "access.sqlite");
  const access = new AccessStore(db);
  const claim = (owner: string, { machine, session_id, session_incarnation }: Identity): void =>
    access.claimSession({ principalId: owner, machine, sessionId: session_id, incarnation: session_incarnation });
  for (const identity of [coordinator, source, destination, child]) claim("owner-1", identity);
  /** Adds a child of the predecessor on its own machine. */
  const adopt = (identity: Identity, revision = "0"): Child => {
    const owned: Child = { identity, parent: source, revision, generation: MAX_U64, moves: [] };
    daemons[identity.machine as Machine].state.children.push(owned);
    return owned;
  };
  const owned = adopt(child, LAST_REVISION);
  /** Sets the generation at which the handover finds an endpoint. */
  const startAt = (name: keyof typeof endpoints, runtime_generation: string): void => {
    const { base } = endpoints[name];
    endpoints[name].record = endpoints[name].broker = { identity: base, runtime_generation };
  };
  /** Lets an endpoint try to start again, and gives the owner the launch that its record then names. */
  const resume = (name: keyof typeof endpoints, outcome: Outcome = "resumed"): Identity => {
    const state = endpoints[name];
    const { record, broker, base, steps } = state;
    const to = { identity: { ...base, session_incarnation: `${base.session_id}-launch-${steps.length + 2}` }, runtime_generation: (BigInt(record.runtime_generation) + 1n).toString() };
    steps.push({ from: broker.identity, from_generation: u64(broker.runtime_generation), to: to.identity, to_generation: u64(to.runtime_generation), outcome,
      ...(outcome === "failed-restored" ? { restored: { identity: record.identity, runtime_generation: u64(record.runtime_generation) } } : {}),
      ...(outcome === "failed-record-only" ? { launch_state: "never-launched" } : {}) });
    if (outcome !== "failed-restored") state.record = to;
    if (outcome !== "failed-record-only") {
      daemons[base.machine as Machine].carry(state.broker.identity, to.identity);
      state.broker = to;
    }
    claim("owner-1", state.record.identity);
    return state.record.identity;
  };
  /** The guarded delete of the predecessor: it has no unread mail, and its host keeps the proof. */
  const remove = (): void => {
    Object.assign(daemons[endpoints.predecessor.base.machine as Machine].state, { messages: [], remaining: 0, other: 0 });
    endpoints.predecessor.deleted = true;
  };
  t.after(() => access.close());

  const config: EdgeConfig = makeEdgeConfig({
    multiUser: true, openAccess: false, accessDbPath: db, handover: { journal: directories.journal, witness: directories.witness, authorityKey: AUTHORITY, stage },
    machines: MACHINES.map(name => ({ name, url: daemons[name].base, token: `operator-${name}` })),
    principals: [principal("owner-1", participants), principal("owner-2", ["host-e"])],
    coordinationRelays: MACHINES.map(machine => ({ machine, token: `origin-${machine}`, ingress_token: ingressToken(machine) })),
  });
  const start = async () => {
    const edge = createEdgeServer(options.configure ? options.configure(config) : config, { handoverRecords: tree.records, handoverLimits: { ...LIMITS, ...options.limits } });
    return { edge, port: (await listenOnLoopback(edge)).port };
  };
  let { edge, port } = await start();
  t.after(() => edge.shutdown());

  // The last hook, because a hook that fails keeps the later ones from closing their servers.
  t.after(() => { for (const { machine, faults } of Object.values(daemons)) assert.deepEqual(faults, [], `${machine} saw only valid calls`); });

  const transfer = (overrides: Json = {}): Json => ({
    schema_version: "agent-session.domain-handover.v1", handover_id: id(1), request_id: id(2), direction: "forward", source, destination,
    apply: false, final: false, ...overrides,
  });
  const parent = (overrides: Json = {}): Json => {
    const { apply: _apply, final: _final, ...common } = transfer();
    return { ...common, child, runtime_generation: u64(MAX_U64), if_revision: u64(LAST_REVISION), ...overrides };
  };
  const send = (op: string, body: unknown, { token = `origin-${coordinator.machine}`, caller = coordinator, headers = {}, method = "POST", query = "", to = port }: Send = {}) =>
    new Promise<{ status: number; headers: IncomingMessage["headers"]; text: string; body: Json }>((resolve, reject) => {
      const attested = caller === null ? undefined : typeof caller === "string" || Array.isArray(caller) ? caller as string | string[] : base64url(caller);
      const req = httpRequest({ host: "127.0.0.1", port: to, method, path: `/api/coordination/handover/${op}/v1${query}`, headers: {
        "content-type": "application/json", ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(attested === undefined ? {} : { "x-agent-session-handover-caller": attested }), ...headers,
      } }, res => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk)).once("error", reject).once("end", () => {
          const text = Buffer.concat(chunks).toString();
          let parsed: Json = {};
          try { parsed = decode(text) as Json; } catch { /* The assertion on the body shows it. */ }
          resolve({ status: res.statusCode!, headers: res.headers, text, body: parsed });
        });
      });
      req.once("error", reject);
      req.end(Buffer.isBuffer(body) || typeof body === "string" ? body : encode(body));
    });

  const query = (sql: string): Json[] => {
    const reader = new DatabaseSync(db, { readOnly: true });
    try { return reader.prepare(sql).all() as Json[]; } finally { reader.close(); }
  };
  return {
    coordinator, daemons, endpoints, startAt, resume, remove, owned, adopt, directories, config, tree, db, access, claim, designate, revoke, place, participants, transfer, parent, send, query,
    stop: (): Promise<void> => edge.shutdown(),
    port: (): number => port,
    /** Starts one more edge on the same files and returns its port. */
    second: async (): Promise<number> => { const other = await start(); t.after(() => other.edge.shutdown()); return other.port; },
    /** Ends the edge and starts a new one on the same files. */
    restart: async (): Promise<void> => { await edge.shutdown(); ({ edge, port } = await start()); },
    /** The machines that got a call, in name order, and nothing but the given step. */
    called: (step = "observe"): string[] => MACHINES.filter(machine => {
      assert.ok(daemons[machine].calls.every(call => call.step === step));
      return daemons[machine].calls.length > 0;
    }),
    audit: (): Json[] => query("SELECT * FROM handover_audit ORDER BY id").map(row => ({ ...row, ...JSON.parse(row.record as string) as Json })),
    dropped: (): Json[] => query("SELECT * FROM handover_audit_dropped ORDER BY retention, operation, reason"),
    /** The last journal sequence, or null when the pair cannot be read. */
    sequence: (): number | null => readHandoverStatus(directories).last_sequence,
  };
}
export type Relay = Awaited<ReturnType<typeof handoverRelay>>;

/** Holds the first call of a step at a host, before it has any effect. `release` answers it. */
export function holdFirst({ state }: Daemon, step: string): { readonly reached: Promise<void>; release: (behavior: Behavior) => void } {
  const reached = Promise.withResolvers<void>();
  let held: { call: Call; res: ServerResponse } | null = null;
  state.intercept = (call, res) => {
    if (held || call.step !== step) return false;
    held = { call, res };
    reached.resolve();
    return true;
  };
  return { reached: reached.promise, release: behavior => { state.intercept = null; void behavior(held!.call, held!.res, {}); } };
}

/** Checks a whole refusal: the status, the code, the exact details, and that nothing of a peer came through. */
export function assertRefused(reply: { status: number; text: string; body: Json; headers: IncomingMessage["headers"] }, status: number, code: string, details: unknown = {}, name = ""): void {
  const error = reply.body.error as Json | undefined;
  assert.deepEqual([reply.status, error?.code, error?.details], [status, code, details], name);
  assert.deepEqual([Object.keys(reply.body).sort(), Object.keys(error!).sort(), reply.body.ok], [["error", "ok"], ["code", "details", "message"], false], name);
  assert.deepEqual([reply.headers["content-type"], reply.headers["cache-control"]], ["application/json", "no-store"], name);
  assert.ok(!reply.text.includes("peer-diagnostic") && !reply.text.includes("/srv/"), name);
}
