// A rollback gives the unread mail of a handover back to the predecessor, and the first one closes the forward direction.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { envelope as parseEnvelope } from "../src/coordinationRelay.ts";
import type { HandoverEvent } from "../src/handover/events.ts";
import { Ledger } from "../src/handover/ledger.ts";
import { id } from "./support/handoverFixture.ts";
import { events, fillJournal, kinds, restoreJournal, stopAfter, storedEvents, type FrozenJournal } from "./support/handoverJournal.ts";
import {
  assertRefused, AUTHORITY, destination, handoverRelay, holdFirst, mailRow, refusal, session, source, transferEnvelope, u64, type Machine, type Outcome, type Relay, type RelayOptions,
} from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
type Identity = typeof destination;
const FAILED = "Rollback requires the same successor to launch and stop again. If it cannot start, see ‘Reactivate the predecessor without rollback’ in the session lifecycle runbook.";
const unavailable = (machine: string, cause: string) => [503, "handover-evidence-unavailable", { machine, cause }] as const;
const address = ({ machine, session_id, session_incarnation }: Identity) => ({ machine, session_id, session_incarnation });
const messages = (body: Json) => (body.data as Json).messages as Json[];
const states = (body: Json) => messages(body).map(row => row.state);
const payloads = (relay: Relay, kind: string) => kinds(relay, kind).map(event => event.payload as Json);
/** What each message effect has recorded about its copy. */
const deliveries = (relay: Relay) => payloads(relay, "effect-reserved").flatMap(({ delivery }) => delivery ? [delivery as Json] : []);
const pairs = (relay: Relay) => payloads(relay, "effect-opened").filter(({ target }) => (target as Json).kind === "pair").map(({ direction }) => direction);

/** The successor is stopped here, and it offers every unread copy and its own rows. */
function offerBack(relay: Relay, ...own: number[]): void {
  const { state, unread } = relay.daemons[relay.endpoints.successor.base.machine as Machine];
  const rows = [...[...unread].map(([copy, revision]) => mailRow(0, { source_message_id: copy, source_revision: revision })), ...own.map(row => mailRow(row))];
  Object.assign(state, { messages: rows, remaining: rows.length });
}
const forward = (relay: Relay, request: number, overrides: Json = {}) => relay.send("transfer", relay.transfer({ apply: true, request_id: id(request), ...overrides }));
async function moved(relay: Relay, ...rows: number[]): Promise<void> {
  Object.assign(relay.daemons["host-a"].state, { messages: rows.map(row => mailRow(row)), remaining: rows.length });
  const reply = await forward(relay, 2, { source: relay.endpoints.predecessor.base, destination: relay.endpoints.successor.base });
  assert.deepEqual([reply.status, reply.status === 200 && states(reply.body)], [200, rows.map(() => "delivered")], reply.text);
}
/** A handover that moved its rows. Both endpoints can still start again. */
async function bound(t: TestContext, rows: readonly number[] = [100], options: RelayOptions = {}): Promise<Relay> {
  const relay = await handoverRelay(t, { stage: "reversible", ...options });
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  await moved(relay, ...rows);
  return relay;
}
/** The request of a rollback between the launches that the two sessions have now. */
const reverse = (relay: Relay, request: number, overrides: Json = {}): Json => relay.transfer({
  direction: "rollback", apply: true, request_id: id(request), source: relay.endpoints.successor.record.identity, destination: relay.endpoints.predecessor.record.identity, ...overrides,
});
const rollback = (relay: Relay, request: number, overrides: Json = {}) => relay.send("transfer", reverse(relay, request, overrides));

for (const shared of [false, true]) test(`unread copies and the mail of the successor go back once${shared ? " on one host" : ""}`, async t => {
  const relay = await handoverRelay(t, { stage: "reversible" });
  if (shared) relay.endpoints.successor.base = session("host-a", "successor");
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  relay.claim("owner-1", relay.endpoints.successor.base);
  await moved(relay, 100, 101);
  const successor = relay.endpoints.successor.base;
  const predecessor = relay.resume("predecessor");
  offerBack(relay, 200);
  const held = relay.daemons[successor.machine as Machine];
  const copies = [...held.unread.keys()];
  const sequence = relay.sequence();

  const preview = await rollback(relay, 3, { apply: false });
  assert.deepEqual([preview.status, states(preview.body), (preview.body.data as Json).rollback_available, relay.sequence()], [200, ["eligible", "eligible", "eligible"], true, sequence], preview.text);
  const reply = await rollback(relay, 3);
  const { applied, final, complete, remaining_unread, children, scan_error, rollback_available } = (reply.body.data ?? {}) as Json;
  assert.deepEqual([reply.status, reply.status === 200 && states(reply.body)], [200, ["delivered", "delivered", "delivered"]], reply.text);
  assert.deepEqual([applied, final, complete, remaining_unread, children, scan_error, rollback_available], [true, false, true, 0, [], null, true]);
  assert.deepEqual(messages(reply.body).map(row => [row.source_message_id, (row.receipt as Json).recipient]), [...copies, id(200)].map(copy => [copy, address(predecessor)]));

  const forwards = kinds(relay, "effect-opened").filter(({ payload }) => (payload as Json).direction === "forward" && ((payload as Json).target as Json).kind === "mail").map(event => event.effect_id);
  const evidence = deliveries(relay).slice(-3);
  assert.deepEqual(evidence.map(({ kind, forward_effect_id, reply_copy_id, carries }) => [kind, forward_effect_id, reply_copy_id, carries]),
    [["return", forwards[0], null, []], ["return", forwards[1], null, []], ["ordinary", null, null, []]]);
  const delivered = relay.daemons["host-a"].calls.filter(call => call.step === "prepare" && (call.body.request as Json).direction === "rollback" && (shared ? call.body.source_message_id : call.body.delivery));
  assert.equal(delivered.length, 3);
  if (!shared) assert.deepEqual(delivered.map(({ body }) => (body.forward_receipt as Json | undefined)?.message_id), [...copies, undefined], "the receiver gets the receipt of the copy");
  const launches = { source: { identity: successor, runtime_generation: "4" }, destination: { identity: predecessor, runtime_generation: "5" } };
  const [, pair] = payloads(relay, "effect-opened").filter(({ target }) => (target as Json).kind === "pair");
  assert.deepEqual(pair, { request_id: id(3), direction: "rollback", ...launches, target: { kind: "pair" } });
  assert.deepEqual(payloads(relay, "endpoint-resumed").map(({ endpoint, position }) => [endpoint, position]), [["predecessor", 1]]);
  assert.equal(relay.query("SELECT record FROM handover_audit_effects").filter(({ record }) => (JSON.parse(record as string) as Json).direction === "rollback").length, 5);

  const done = relay.sequence();
  await relay.restart();
  assert.deepEqual((await rollback(relay, 3)).body, reply.body);
  assert.equal(relay.sequence(), done, "a repeat changes nothing");
});

test("a copy that the successor offers again after its return is not moved twice", async t => {
  const relay = await bound(t);
  relay.resume("predecessor");
  offerBack(relay);
  const held = relay.daemons["host-b"];
  const [copy] = held.unread.keys();
  held.state.other = 1;
  assert.deepEqual(states((await rollback(relay, 3)).body), ["delivered"]);
  // The source lost its row state.
  Object.assign(held.state, { messages: [mailRow(0, { source_message_id: copy })], remaining: 1 });
  const size = relay.daemons["host-a"].inbox.size;
  assert.deepEqual(states((await rollback(relay, 4)).body), ["delivered"]);
  assert.deepEqual([relay.daemons["host-a"].inbox.size, pairs(relay)], [size, ["forward", "rollback"]], "no second copy and no second reversal");
});

test("a journal from before the rollback is read as it is, and its mail goes back", async t => {
  // Every row of a handover that moved one message, as the relay of #1643 wrote it.
  const earlier = JSON.parse(readFileSync(new URL("./fixtures/handover-journal-v1.json", import.meta.url), "utf8")) as FrozenJournal;
  const relay = await handoverRelay(t, { stage: "reversible" });
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  await relay.stop();
  restoreJournal(relay, earlier);
  await relay.restart();
  const repeated = await forward(relay, 2);
  assert.deepEqual([repeated.status, repeated.status === 200 && states(repeated.body), relay.sequence()], [200, ["delivered"], earlier.handover_events.length], repeated.text);

  const moved = kinds(relay, "effect-opened").at(-1)!.effect_id!;
  const { destination_message_id: copy, expires_at_epoch } = payloads(relay, "effect-reserved").at(-1)!.delivery as { destination_message_id: string; expires_at_epoch: number };
  const { effects, inbox, unread } = relay.daemons["host-b"];
  // Every time in the message follows from its recorded expiry, which stays the same whenever this test runs.
  const sent = expires_at_epoch - 3600;
  const envelope = transferEnvelope(mailRow(100), source, destination, copy, { original_created_at_epoch: sent - 60, original_expires_at_epoch: expires_at_epoch });
  const { forwarding: recorded } = envelope as { forwarding: Json & { hops: Json[] } };
  inbox.set(copy, { ...envelope, created_at_epoch: sent, expires_at_epoch, forwarding: { ...recorded, hops: recorded.hops.map(hop => ({ ...hop, forwarded_at_epoch: sent })) } });
  unread.set(copy, 1);
  effects.set(moved, { state: "committed", row: null, delivery: null, receipt: messages(repeated.body)[0]!.receipt as Json });
  relay.resume("predecessor");
  offerBack(relay);
  const reply = await rollback(relay, 3);
  assert.deepEqual([reply.status, reply.status === 200 && messages(reply.body).map(row => [row.source_message_id, row.state])], [200, [[copy, "delivered"]]], reply.text);
  assert.deepEqual(deliveries(relay).at(-1)!.forward_effect_id, moved);
  assert.deepEqual(storedEvents(relay, earlier.handover_events.length), earlier.handover_events, "no earlier row was written again");
});

test("the first rollback closes the forward direction, and a preview does not", async t => {
  const relay = await bound(t);
  const predecessor = relay.resume("predecessor");
  relay.claim("owner-1", source);
  const ways: [string, string, Json][] = [
    ["a preview", "transfer", relay.transfer({ source: predecessor })],
    ["a new key", "transfer", relay.transfer({ source: predecessor, apply: true, request_id: id(8) })],
    ["a final pass", "transfer", relay.transfer({ source: predecessor, apply: true, final: true, request_id: id(8) })],
    ["a child", "parent", relay.parent({ source: predecessor, request_id: id(8) })],
  ];
  offerBack(relay);
  const attempts = async (code: string): Promise<void> => {
    relay.claim("owner-1", predecessor);
    const sequence = relay.sequence();
    for (const [name, op, body] of ways) assertRefused(await relay.send(op, body), 409, code, {}, name);
    relay.claim("owner-1", source);
    if (code === "handover-order-invalid") {
      assertRefused(await relay.send("transfer", relay.transfer({ apply: true })), 409, "handover-reconcile-required", {}, "a repeat of the first request, which has moved its message");
      assert.equal(relay.audit().at(-1)!.refused, code);
    }
    assert.equal(relay.sequence(), sequence);
    relay.claim("owner-1", predecessor);
  };
  relay.claim("owner-1", predecessor);
  assert.equal((await rollback(relay, 3, { apply: false })).status, 200);
  await attempts("session-incarnation-conflict");
  assert.equal((await rollback(relay, 3)).status, 200);
  await attempts("handover-order-invalid");
});

test("a rollback without its proofs is refused and leaves no trace", async t => {
  const outcomes = (name: "predecessor" | "successor", ...steps: Outcome[]) => (relay: Relay) => { for (const outcome of steps) relay.resume(name, outcome); };
  const runtimes = (machine: Machine, change: Json) => (relay: Relay) => {
    relay.resume("predecessor");
    relay.daemons[machine].state.behavior = (_call, _res, data) => ({ ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, ...change })) });
  };
  const chain = (machine: Machine, member: string, change: (steps: Json[]) => Json[]) => (relay: Relay) => {
    relay.resume("successor");
    relay.resume("predecessor");
    relay.daemons[machine].state.behavior = (_call, _res, data) => ({ ...data, [member]: change(data[member] as Json[]) });
  };
  /** A start that failed leaves the predecessor stopped. */
  const failedStart = (relay: Relay): void => {
    outcomes("predecessor", "resumed", "failed-kept")(relay);
    relay.daemons["host-a"].state.behavior = (_call, _res, data) => ({ ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, stopped: true, ready: false })) });
  };
  const other = session("host-a", "other");
  const conflict = [409, "session-incarnation-conflict", {}] as const;
  const cases: [string, (relay: Relay) => void, Json, readonly [number, string, unknown], string | null][] = [
    ["an unknown handover", outcomes("predecessor", "resumed"), { handover_id: id(9) }, [403, "handover-rollback-forbidden", {}], null],
    ["another predecessor", outcomes("predecessor", "resumed"), { destination: other }, [409, "handover-binding-conflict", {}], null],
    ["a recreated predecessor", outcomes("predecessor", "resumed"), { destination: { ...source, session_created_at: "2027-01-03T03:04:05Z", session_incarnation: "predecessor-launch-2" } }, [409, "handover-binding-conflict", {}], null],
    ["the direction of the handover", () => {}, { source, destination }, [409, "handover-binding-conflict", {}], null],
    ["a predecessor that did not start again", () => {}, {}, conflict, "resume-missing"],
    ["a predecessor whose last start failed", failedStart, {}, conflict, "resume-failed"],
    ["a successor whose last start failed", relay => { outcomes("predecessor", "resumed")(relay); outcomes("successor", "failed-record-only")(relay); }, {}, conflict, "resume-failed"],
    ["a predecessor with a broken chain", chain("host-a", "predecessor_resumes", ([step]) => [{ ...step, from_generation: 3 }]), {}, conflict, "resume-chain-invalid"],
    ["a successor with a broken chain", chain("host-b", "successor_resumes", () => []), {}, conflict, null],
    ["a running successor", runtimes("host-b", { stopped: false, ready: true }), {}, [409, "session-state-mismatch", {}], null],
    ["a predecessor that is not ready", runtimes("host-a", { ready: false }), {}, [503, "coordination-unavailable", {}], null],
  ];
  for (const [name, change, overrides, expected, failure] of cases) await t.test(name, async t => {
    const relay = await bound(t);
    change(relay);
    relay.claim("owner-1", other);
    offerBack(relay);
    const sequence = relay.sequence();
    for (const apply of [false, true]) {
      const reply = await rollback(relay, 3, { apply, ...overrides });
      assertRefused(reply, ...expected);
      assert.equal(relay.audit().at(-1)!.failure, failure);
      assert.equal((reply.body.error as Json).message === FAILED, name.startsWith("a successor whose"));
    }
    assert.equal(relay.sequence(), sequence);
    for (const { calls } of Object.values(relay.daemons)) assert.ok(calls.every(call => (call.body.request as Json).direction === "forward" || call.step === "observe"));
  });
  await t.test("a handover that never held its pair", async t => {
    const relay = await handoverRelay(t, { stage: "reversible" });
    for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
    relay.daemons["host-b"].state.intercept = (call, res) => call.step === "prepare" && (void refusal(409, "handover-binding-conflict")(call, res, {}), true);
    assert.equal((await forward(relay, 2)).status, 409);
    relay.resume("predecessor");
    const sequence = relay.sequence();
    for (const apply of [false, true]) assertRefused(await rollback(relay, 3, { apply }), 403, "handover-rollback-forbidden");
    assert.equal(relay.sequence(), sequence);
  });
  await t.test("a handover whose pair is still undecided", async t => {
    const relay = await handoverRelay(t, { stage: "reversible" });
    for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
    const { state } = relay.daemons["host-b"];
    state.behavior = (call, res, data) => { if (call.step !== "prepare") return data; res.destroy(); return undefined; };
    state.intercept = (call, res) => { if (call.step !== "inspect") return false; res.destroy(); return true; };
    assertRefused(await forward(relay, 2), ...unavailable("host-b", "unreachable"));
    Object.assign(state, { behavior: null, intercept: null });
    relay.resume("predecessor");
    const sequence = relay.sequence();
    for (const apply of [false, true]) assertRefused(await rollback(relay, 3, { apply }), 409, "handover-reconcile-required");
    assert.equal(relay.sequence(), sequence);
    // Only a forward request ends the pair. Nothing has moved then, so nothing can go back.
    assertRefused(await forward(relay, 4, { source: relay.endpoints.predecessor.record.identity }), 409, "session-incarnation-conflict");
    for (const apply of [false, true]) assertRefused(await rollback(relay, 3, { apply }), 403, "handover-rollback-forbidden");
  });
  await t.test("a reversal without mail that a host refuses", async t => {
    const relay = await bound(t);
    relay.resume("predecessor");
    relay.daemons["host-c"].state.intercept = (call, res) => call.step === "prepare" && (void refusal(409, "handover-binding-conflict")(call, res, {}), true);
    assertRefused(await rollback(relay, 3), 409, "handover-binding-conflict", {}, "nothing has changed");
    relay.daemons["host-c"].state.intercept = null;
    assert.equal((await rollback(relay, 3)).status, 200);
  });
});

test("a copy goes back through every launch that carried it", async t => {
  const chains: readonly (readonly Outcome[])[] = [["resumed"], ["failed-record-only", "resumed"], ["failed-restored", "resumed"], ["failed-kept", "failed-record-only", "resumed"]];
  for (const outcomes of chains) await t.test(outcomes.join(", "), async t => {
    const relay = await bound(t);
    for (const outcome of outcomes) relay.resume("successor", outcome);
    relay.resume("predecessor");
    offerBack(relay);
    const reply = await rollback(relay, 3);
    assert.deepEqual([reply.status, reply.status === 200 && states(reply.body)], [200, ["delivered"]], reply.text);
    const { carries } = deliveries(relay).at(-1) as { carries: Json[] };
    assert.deepEqual(carries.map(({ source_revision }) => source_revision), outcomes.filter(outcome => outcome !== "failed-record-only").map((_outcome, index) => String(index + 1)));
    assert.deepEqual([carries[0]!.from, carries.at(-1)!.to], [address(destination), address(relay.endpoints.successor.record.identity)]);
    assert.deepEqual(payloads(relay, "endpoint-resumed").map(({ endpoint, outcome }) => [endpoint, outcome]), [["predecessor", "resumed"], ...outcomes.map(outcome => ["successor", outcome])]);
  });
});

/** When the two sessions of these tests were created, in whole seconds. The exact time is later in the same second. */
const CREATED = Math.floor(Date.now() / 1000) - 40;
const recent = (identity: Identity): Identity => ({ ...identity, session_created_at: new Date(CREATED * 1000).toISOString().replace(".000Z", ".987654321Z") });
function createRecently(relay: Relay): { readonly predecessor: Identity; readonly successor: Identity } {
  for (const name of ["predecessor", "successor"] as const) { relay.endpoints[name].base = recent(relay.endpoints[name].base); relay.startAt(name, "4"); }
  return { predecessor: relay.endpoints.predecessor.base, successor: relay.endpoints.successor.base };
}
/** The way of a copy that the predecessor had forwarded before the handover. The receipt names the launch that holds it now. */
const EARLIER: readonly (readonly [string, (predecessor: Identity, successor: Identity) => Json])[] = [
  ["by this launch to this launch", (from, to) => ({ hops: [hopOf(100, 2, from, to)] })],
  ["to an earlier launch of the successor", (from, to) => ({ hops: [{ ...hopOf(100, 1, from, before(to)), recipient_transfers: [carriedBy(before(to), to)] }] })],
  ["by an earlier launch of the predecessor, at an earlier revision", (from, to) => ({ original_recipient: address(before(from)), hops: [hopOf(100, 1, before(from), to)] })],
  ["through another session", (from, to) => ({ hops: [hopOf(100, 1, from, session("host-e", "between")), hopOf(150, 1, session("host-e", "between"), to)] })],
];
const COPY = "01900000-0000-7000-9000-e00000000001";
const before = (identity: Identity): Identity => ({ ...identity, session_incarnation: `${identity.session_id}-before` });
const hopOf = (row: number, source_revision: number, forwarder: Identity, recipient: Identity): Json =>
  ({ source_message_id: id(row), source_revision, forwarder: address(forwarder), recipient: address(recipient), forwarded_at_epoch: SENT });
const SENT = Math.floor(Date.now() / 1000) - 30;
const carriedBy = (from: Identity, to: Identity): Json =>
  ({ message_id: COPY, from: address(from), to: address(to), controller: address(from), source_revision: 1, transferred_at_epoch: SENT });

/** The successor has an unread copy from before the handover, and the forward pass has found it. */
async function foundEarlier(t: TestContext, forwarded: (predecessor: Identity, successor: Identity) => Json): Promise<Relay> {
  const relay = await handoverRelay(t, { stage: "reversible" });
  const { predecessor, successor } = createRecently(relay);
  relay.daemons["host-b"].inbox.set(COPY, transferEnvelope(mailRow(100), predecessor, successor, COPY, forwarded(predecessor, successor)));
  relay.daemons["host-b"].unread.set(COPY, 2);
  const { state } = relay.daemons["host-a"];
  state.delivery = value => ({ ...value, already_forwarded: true, envelope: { ...value.envelope as Json, message_id: COPY } });
  Object.assign(state, { messages: [mailRow(100, { source_revision: 2 })], remaining: 1 });
  const reply = await forward(relay, 2, { source: predecessor, destination: successor });
  assert.deepEqual([reply.status, reply.status === 200 && messages(reply.body).map(row => [row.state, row.reason])], [200, [["delivered", "already-forwarded"]]], reply.text);
  state.delivery = value => value;
  assert.deepEqual(deliveries(relay).map(({ already_forwarded, destination_message_id }) => [already_forwarded, destination_message_id]), [[true, COPY]]);
  return relay;
}
for (const [way, forwarded] of EARLIER) for (const restarted of [false, true]) test(`a copy forwarded before the handover ${way} goes back${restarted ? " after a restart" : ""}`, async t => {
  const relay = await foundEarlier(t, forwarded);
  if (restarted) relay.resume("successor");
  relay.resume("predecessor");
  offerBack(relay);
  const reply = await rollback(relay, 3);
  assert.deepEqual([reply.status, reply.status === 200 && states(reply.body)], [200, ["delivered"]], reply.text);
  assert.deepEqual([relay.daemons["host-b"].unread.size, relay.daemons["host-a"].unread.size], [0, 1], "it is unread at the predecessor only");
});
test("an older carry of a copy names that copy", async t => {
  const relay = await foundEarlier(t, EARLIER[1]![1]);
  relay.resume("predecessor");
  offerBack(relay);
  const { state } = relay.daemons["host-b"];
  state.delivery = carry(transfers => transfers.map(transfer => ({ ...transfer, message_id: id(301) })));
  assert.equal((await rollback(relay, 10)).status, 409);
  assert.equal(relay.audit().at(-1)!.failure, "return-invalid");
  state.delivery = value => value;
  assert.deepEqual(states((await rollback(relay, 11)).body), ["delivered"]);
});
test("every carry under the handover names the copy, not only the last one", async t => {
  const relay = await bound(t);
  for (const name of ["successor", "successor", "predecessor"] as const) relay.resume(name);
  offerBack(relay);
  const { state } = relay.daemons["host-b"];
  state.delivery = firstCarry({ message_id: id(301) });
  assertRefused(await rollback(relay, 10), 409, "handover-reconcile-required");
  assert.equal(relay.audit().at(-1)!.failure, "return-invalid");
  state.delivery = value => value;
  assert.deepEqual(states((await rollback(relay, 11)).body), ["delivered"]);
});
test("a copy forwarded before the handover needs the rest of its proof", async t => {
  const relay = await foundEarlier(t, EARLIER[1]![1]);
  relay.resume("successor");
  relay.resume("predecessor");
  offerBack(relay);
  const { state, unread } = relay.daemons["host-b"];
  const earlier = before(relay.endpoints.successor.base), { base: predecessor } = relay.endpoints.predecessor;
  const sentBy = (forwarder: Json) => (value: Json): Json => way({ original_recipient: forwarder, hops: [{ ...forwarding(value).hops[0]!, forwarder }] })(value);
  const changed = (change: Json) => (value: Json): Json => ({ ...value, envelope: { ...value.envelope as Json, ...change } });
  const cases: [string, (value: Json) => Json][] = [
    ["another message", lastHop(() => ({ source_message_id: id(300) }))],
    ["another message of the predecessor", value => way({ original_recipient: address(session("host-e", "first")), hops: [
      { ...forwarding(value).hops[0]!, forwarder: address(session("host-e", "first")), recipient: address(predecessor), recipient_transfers: undefined }, { ...forwarding(value).hops[0]!, source_message_id: id(150) }] })(value)],
    ["another original message", value => way({ original_message_id: id(300), hops: [{ ...forwarding(value).hops[0]!, source_message_id: id(300) }] })(value)],
    ["another expiry", value => changed({ expires_at_epoch: Number((value.envelope as Json).expires_at_epoch) - 1 })(value)],
    ["another session of the predecessor's host", sentBy(address(session(predecessor.machine, "never")))],
    ["the same session ID on another host", sentBy({ ...address(predecessor), machine: "host-e" })],
    ["no carry under the handover", carry(transfers => transfers.slice(0, 1))],
    ["no carry at all", lastHop(() => ({ recipient: address(relay.endpoints.successor.record.identity), recipient_transfers: [] }))],
    ["a carry before the handover that ends elsewhere", carry(([first, second]) => [{ ...first, to: { ...address(earlier), session_incarnation: "another" } }, { ...second, from: { ...address(earlier), session_incarnation: "another" }, controller: { ...address(earlier), session_incarnation: "another" } }])],
    ["a carry under the handover of another copy", carry(transfers => transfers.map(transfer => ({ ...transfer, message_id: id(301) })))],
    ["a carry at the revision of the row", carry(([first, last]) => [first!, { ...last, source_revision: 9 }])],
  ];
  for (const [index, [name, change]] of cases.entries()) {
    state.delivery = change;
    const reply = await rollback(relay, 10 + index);
    assert.ok([403, 409].includes(reply.status), `${name}: ${reply.text}`);
    assert.equal(relay.audit().at(-1)!.failure, "return-invalid", name);
  }
  assert.deepEqual([relay.daemons["host-a"].inbox.size, unread.size], [0, 1]);
  state.delivery = value => value;
  assert.deepEqual(states((await rollback(relay, 50)).body), ["delivered"]);
});

test("a copy that the journal does not have as already forwarded gets no easier proof", async t => {
  const relay = await bound(t);
  relay.resume("successor");
  relay.resume("predecessor");
  offerBack(relay);
  const { state } = relay.daemons["host-b"];
  // The row has room for one more carry before the recorded one.
  for (const copy of relay.daemons["host-b"].unread.keys()) relay.daemons["host-b"].unread.set(copy, 3);
  offerBack(relay);
  const successor = relay.endpoints.successor.base, { base: predecessor } = relay.endpoints.predecessor;
  const cases: [string, (value: Json) => Json][] = [
    ["an older carry", value => lastHop(({ recipient_transfers }) => ({ recipient: address(before(successor)),
      recipient_transfers: [{ ...recipient_transfers![0]!, from: address(before(successor)), to: address(successor), controller: address(before(successor)) }, { ...recipient_transfers![0]!, source_revision: 2 }] }))(value)],
    ["an earlier launch of the predecessor", value => way({ original_recipient: address(before(predecessor)), hops: [{ ...forwarding(value).hops[0]!, forwarder: address(before(predecessor)) }] })(value)],
    ["another revision", lastHop(() => ({ source_revision: 2 }))],
    ["a way through another session", value => way({ hops: [{ ...forwarding(value).hops[0]!, recipient: address(session("host-e", "between")), recipient_transfers: undefined },
      { ...forwarding(value).hops[0]!, source_message_id: id(150), forwarder: address(session("host-e", "between")) }] })(value)],
  ];
  for (const [index, [name, change]] of cases.entries()) {
    state.delivery = change;
    assert.ok([403, 409].includes((await rollback(relay, 10 + index)).status), name);
    assert.equal(relay.audit().at(-1)!.failure, "return-invalid", name);
  }
  state.delivery = value => value;
  assert.deepEqual(states((await rollback(relay, 50)).body), ["delivered"]);
});

test("a copy from before a session was created again is not its copy", async t => {
  const receipt = (persisted_at_epoch: number) => (call: { step: string }, _res: unknown, value: Json): Json =>
    value.receipt ? { ...value, receipt: { ...value.receipt as Json, persisted_at_epoch } } : value;
  for (const [name, seconds, accepted] of [["in the second before", -1, false], ["in the same second", 0, true]] as const) {
    await t.test(`a receipt ${name}`, async t => {
      const relay = await handoverRelay(t);
      const { predecessor, successor } = createRecently(relay);
      const move = () => forward(relay, 2, { source: predecessor, destination: successor });
      const { state } = relay.daemons["host-a"];
      state.delivery = value => ({ ...value, already_forwarded: true });
      Object.assign(state, { messages: [mailRow(100)], remaining: 1 });
      relay.daemons["host-b"].state.behavior = receipt(CREATED + seconds) as never;
      const reply = await move();
      if (accepted) assert.deepEqual(states(reply.body), ["delivered"]);
      else {
        assert.deepEqual([reply.status, states(reply.body), state.messages.length], [200, ["delivery-unknown"], 1], "the predecessor keeps the message");
        relay.daemons["host-b"].state.behavior = null;
        assert.deepEqual(states((await move()).body), ["delivered"], "the same request continues");
      }
    });
    await t.test(`a receipt ${name} in a preview`, async t => {
      const relay = await handoverRelay(t);
      const { predecessor, successor } = createRecently(relay);
      const row = mailRow(100, { state: "delivered", reason: "already-forwarded", destination_message_id: COPY,
        receipt: { schema_version: "agent-session.remote-delivery.v1", message_id: COPY, state: "delivered", recipient: address(successor), persisted_at_epoch: CREATED + seconds } });
      Object.assign(relay.daemons["host-a"].state, { messages: [row] });
      const reply = await forward(relay, 2, { apply: false, source: predecessor, destination: successor });
      if (accepted) assert.deepEqual(states(reply.body), ["delivered"]); else assertRefused(reply, ...unavailable("host-a", "missing-evidence"));
    });
    await t.test(`a hop ${name}`, async t => {
      const relay = await foundEarlier(t, (from, to) => ({ hops: [{ ...hopOf(100, 1, from, to), forwarded_at_epoch: CREATED + seconds }] }));
      relay.resume("predecessor");
      offerBack(relay);
      const reply = await rollback(relay, 3);
      if (accepted) assert.deepEqual(states(reply.body), ["delivered"]);
      else {
        assert.equal(reply.status, 409, reply.text);
        assert.equal(relay.audit().at(-1)!.failure, "return-invalid");
      }
    });
  }
});

test("only the launches after its delivery carried a copy", async t => {
  const relay = await bound(t);
  const second = relay.resume("successor");
  Object.assign(relay.daemons["host-a"].state, { messages: [mailRow(101)], remaining: 1 });
  assert.deepEqual(states((await forward(relay, 3, { destination: second })).body), ["delivered"]);
  const third = relay.resume("successor");
  relay.resume("predecessor");
  offerBack(relay);
  const reply = await rollback(relay, 4);
  assert.deepEqual([reply.status, reply.status === 200 && states(reply.body)], [200, ["delivered", "delivered"]], reply.text);
  assert.deepEqual(deliveries(relay).slice(-2).map(({ carries }) => (carries as Json[]).map(({ to }) => to)), [[address(second), address(third)], [address(third)]]);
});

test("a session that is no launch of the successor carried nothing", () => {
  const ledger = new Ledger({ owner: "owner-1", participants: [], placement_revision: 1, predecessor: { identity: source, runtime_generation: "4" }, successor: { identity: destination, runtime_generation: "4" } });
  assert.deepEqual([ledger.carriers(destination), ledger.carriers(source)], [[], null]);
});

test("the way of a returned copy ends at its sender", () => {
  const way = (from: Identity) => ({ ...transferEnvelope(mailRow(100), source, destination, id(90)), from: address(from), to: address(source) });
  assert.notEqual(parseEnvelope(way(destination), { returned: true }), null);
  assert.equal(parseEnvelope(way({ ...destination, session_incarnation: "successor-launch-2" }), { returned: true }), null);
  assert.equal(parseEnvelope(way(destination)), null, "the ordinary relay knows no return");
});

type Hop = Json & { recipient_transfers?: Json[] };
const forwarding = (value: Json) => (value.envelope as Json).forwarding as { hops: Hop[] } & Json;
const way = (change: Json) => (value: Json): Json => ({ ...value, envelope: { ...value.envelope as Json, forwarding: { ...forwarding(value), ...change } } });
const lastHop = (change: (hop: Hop) => Json) => (value: Json): Json => {
  const { hops } = forwarding(value);
  return way({ hops: [...hops.slice(0, -1), { ...hops.at(-1)!, ...change(hops.at(-1)!) }] })(value);
};
const carry = (change: (transfers: Json[]) => Json[]) => lastHop(({ recipient_transfers }) => ({ recipient_transfers: change(recipient_transfers!) }));
const firstCarry = (change: Json) => carry(([first, ...rest]) => [{ ...first, ...change }, ...rest]);

test("a copy without the whole proof of its way stays at the successor", async t => {
  const relay = await handoverRelay(t, { stage: "reversible" });
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  // Another session had received the messages first and had forwarded them to the predecessor.
  const earlier = address(session("host-c", "earlier"));
  relay.daemons["host-a"].state.delivery = value => {
    const { hops } = forwarding(value);
    return way({ original_message_id: id(400), original_recipient: earlier, hops: [{ ...hops[0]!, source_message_id: id(400), forwarder: earlier, recipient: address(source) }, ...hops] })(value);
  };
  await moved(relay, 100, 101);
  for (const outcome of ["failed-record-only", "resumed", "resumed"] as const) relay.resume("successor", outcome);
  const predecessor = relay.resume("predecessor");
  // Mail of another launch keeps the handover open.
  relay.daemons["host-b"].state.other = 1;
  const empty = await rollback(relay, 3);
  assert.equal(empty.status, 200, "the reversal is bound first, so that a refusal is about the message");
  offerBack(relay);
  const { state, unread } = relay.daemons["host-b"];
  // The revision of the row leaves room for two more carries.
  state.messages = [{ ...state.messages[0], source_revision: 5 }];
  const never = address({ ...destination, session_incarnation: "successor-launch-9" });
  const [pair, , second] = kinds(relay, "effect-opened");
  const other = address(session("host-b", "other"));
  const forbidden = [403, "handover-rollback-forbidden", {}] as const;
  const mismatch = unavailable("host-b", "stage-mismatch");
  const expiry = (value: Json) => ({ ...value, envelope: { ...value.envelope as Json, expires_at_epoch: (value.envelope as { expires_at_epoch: number }).expires_at_epoch - 1 } });
  const cases: [string, (value: Json) => Json, readonly [number, string, unknown]][] = [
    ["an unknown forward effect", value => ({ ...value, forward_effect_id: id(7) }), forbidden],
    ["the pair as forward effect", value => ({ ...value, forward_effect_id: pair!.effect_id }), forbidden],
    ["the forward effect of another copy", value => ({ ...value, forward_effect_id: second!.effect_id }), forbidden],
    ["another original message", value => way({ original_message_id: id(300), hops: [{ ...forwarding(value).hops[0]!, source_message_id: id(300) }, forwarding(value).hops[1]!] })(value), forbidden],
    ["another message of the predecessor", lastHop(() => ({ source_message_id: id(300) })), forbidden],
    ["another body", value => {
      const body = "another body", body_sha256 = createHash("sha256").update(body).digest("hex");
      return { ...value, envelope: { ...way({ body_sha256 })(value).envelope as Json, body, body_sha256 } };
    }, forbidden],
    ["the successor as the author of an ordinary message", way({ original_sender: address(destination) }), forbidden],
    ["another revision of the original", lastHop(() => ({ source_revision: 2 })), forbidden],
    ["another launch of the predecessor as forwarder", value => way({ hops: [{ ...forwarding(value).hops[0]!, recipient: address(predecessor) }, { ...forwarding(value).hops[1]!, forwarder: address(predecessor) }] })(value), forbidden],
    ["another expiry", expiry, forbidden],
    ["another first recipient at the successor", lastHop(({ recipient_transfers }) => ({ recipient: (recipient_transfers![0]!.to), recipient_transfers: recipient_transfers!.slice(1) })), forbidden],
    ["a first recipient that never ran", lastHop(({ recipient_transfers: [first, ...rest] = [] }) => ({ recipient: never, recipient_transfers: [{ ...first, from: never, controller: never }, ...rest] })), forbidden],
    ["a launch in between that never ran", carry(([first, last]) => [{ ...first, to: never }, { ...last, from: never, controller: never }]), forbidden],
    ["a detour after the last launch", carry(([first, last]) => [first!, last!, { ...last, from: last!.to, controller: last!.to, to: never, source_revision: 3 }, { ...last, from: never, controller: never, to: last!.to, source_revision: 4 }]), forbidden],
    ["no carries", lastHop(() => ({ recipient: address(relay.endpoints.successor.record.identity), recipient_transfers: [] })), forbidden],
    ["a carry that is missing at the end", carry(transfers => transfers.slice(0, -1)), forbidden],
    ["a skipped launch", carry(([first, last]) => [{ ...first, to: last!.to }]), forbidden],
    ["a carry by the forwarder", firstCarry({ controller: address(source) }), forbidden],
    ["a carry of another copy", carry(transfers => transfers.map(transfer => ({ ...transfer, message_id: id(301) }))), forbidden],
    ["carries without a rising revision", firstCarry({ source_revision: 2 }), forbidden],
    ["a carry at the revision of the row", carry(([first, last]) => [first!, { ...last, source_revision: 5 }]), forbidden],
    ["a carry to another session", carry(([first, last]) => [first!, { ...last, to: other }]), forbidden],
    ["the last way as a hop", value => way({ hops: [...forwarding(value).hops, { source_message_id: value.source_message_id, source_revision: value.source_revision,
      forwarder: address(relay.endpoints.successor.record.identity), recipient: address(predecessor), forwarded_at_epoch: (value.envelope as Json).created_at_epoch }] })(value), forbidden],
    ["a copy that is already there", value => ({ ...value, already_forwarded: true }), mismatch],
    ["a reply", value => ({ ...value, kind: "reply", reply_copy_id: value.source_message_id }), mismatch],
    ["the copy as a message of its own", ({ source_message_id, source_revision, envelope }) => ({ source_message_id, source_revision, kind: "ordinary",
      envelope: transferEnvelope({ source_message_id, source_revision }, relay.endpoints.successor.record.identity, predecessor, (envelope as Json).message_id as string) }), forbidden],
    ["an ordinary message", ({ forward_effect_id: _effect, ...value }) => ({ ...value, kind: "ordinary" }), forbidden],
  ];
  for (const [index, [name, change, expected]] of cases.entries()) {
    state.delivery = change;
    assertRefused(await rollback(relay, 10 + index), ...expected, name);
    assert.equal(relay.audit().at(-1)!.failure, expected === forbidden ? "return-invalid" : null, name);
  }
  assert.deepEqual([relay.daemons["host-a"].inbox.size, unread.size], [0, 2]);
  state.delivery = value => value;
  assert.deepEqual(states((await rollback(relay, 50)).body), ["delivered"]);
});

test("only the successor itself carried its copies, also beside the predecessor on one host", async t => {
  const relay = await handoverRelay(t, { stage: "reversible" });
  relay.endpoints.successor.base = session("host-a", "successor");
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  relay.claim("owner-1", relay.endpoints.successor.base);
  await moved(relay, 100);
  for (const name of ["successor", "predecessor"] as const) relay.resume(name);
  offerBack(relay);
  const { state } = relay.daemons["host-a"];
  state.delivery = firstCarry({ controller: address(source) });
  assertRefused(await rollback(relay, 3), 409, "handover-reconcile-required", {}, "the request has bound the reversal");
  const { refused, failure } = relay.audit().at(-1)!;
  assert.deepEqual([refused, failure], ["handover-rollback-forbidden", "return-invalid"]);
  state.delivery = value => value;
  assert.deepEqual(states((await rollback(relay, 4)).body), ["delivered"]);
});

test("a collected reply goes back to the predecessor", async t => {
  const relay = await bound(t);
  const copy = [...relay.daemons["host-b"].unread.keys()][0]!;
  const effect = kinds(relay, "effect-opened").at(-1)!.effect_id;
  Object.assign(relay.daemons["host-a"].state, { messages: [mailRow(300)], remaining: 1, delivery: (value: Json) => way({ original_sender: address(destination) })({ ...value, kind: "reply", forward_effect_id: effect, reply_copy_id: copy }) });
  assert.deepEqual(states((await forward(relay, 3, { final: true })).body), ["delivered"]);
  relay.resume("predecessor");
  offerBack(relay);
  const reply = await rollback(relay, 4);
  assert.deepEqual([reply.status, reply.status === 200 && states(reply.body)], [200, ["delivered", "delivered"]], reply.text);
  assert.deepEqual(deliveries(relay).slice(-2).map(({ kind }) => kind), ["return", "return"]);
});

test("a rollback goes on after either session started again, under the same reversal", async t => {
  const relay = await bound(t, [100, 101]);
  const first = relay.resume("predecessor");
  offerBack(relay);
  const [, kept] = relay.daemons["host-b"].state.messages;
  relay.daemons["host-b"].state.messages.pop();
  const reply = await rollback(relay, 3);
  assert.deepEqual(states(reply.body), ["delivered"]);
  relay.resume("predecessor");
  assertRefused(await rollback(relay, 3, { destination: first }), 403, "handover-owner-mismatch", {}, "the earlier launch has no grant");
  assertRefused(await rollback(relay, 3), 409, "handover-binding-conflict", {}, "the earlier key names the earlier launch");
  relay.resume("successor");
  offerBack(relay, 200);
  const returned = messages(reply.body)[0]!;
  relay.daemons["host-b"].state.messages.push({ ...returned, source_revision: 2 });
  const again = await rollback(relay, 4);
  assert.deepEqual([again.status, again.status === 200 && messages(again.body).map(row => [row.source_message_id, row.state])],
    [200, [[kept!.source_message_id, "delivered"], [id(200), "delivered"]]], again.text);
  assert.deepEqual(payloads(relay, "endpoint-resumed").map(({ endpoint, position }) => [endpoint, position]), [["predecessor", 1], ["predecessor", 2], ["successor", 1]]);
  assert.deepEqual([pairs(relay), relay.daemons["host-a"].inbox.size], [["forward", "rollback"], 3]);
});

test("an interrupted rollback continues with the same request, and each message goes back once", async t => {
  let recorded = 0;
  for (let left = 0; left === 0 || left < recorded; left += 1) await t.test(`after ${left || "all"} records`, async t => {
    const relay = await bound(t);
    relay.resume("predecessor");
    offerBack(relay, 200);
    const before = relay.sequence()!;
    const records = stopAfter(t, relay);
    if (left > 0) {
      records.left = left;
      assert.notEqual((await rollback(relay, 3)).status, 200);
      records.left = Infinity;
      await relay.restart();
    }
    const reply = await rollback(relay, 3);
    assert.deepEqual([reply.status, reply.status === 200 && states(reply.body)], [200, ["delivered", "delivered"]], reply.text);
    assert.equal(relay.daemons["host-a"].inbox.size, 2);
    assert.equal(payloads(relay, "effect-decided").filter(({ result }) => result === "commit").length, 6, "two pairs, three messages and the release");
    assert.ok(Object.entries(relay.daemons).every(([machine, { released }]) => released.size === (["host-a", "host-b", "host-c"].includes(machine) ? 1 : 0)));
    for (const { effects } of Object.values(relay.daemons)) assert.ok([...effects.values()].every(({ state }) => state !== "prepared"));
    recorded ||= relay.sequence()! - before;
    assert.ok(recorded > 20, "the whole rollback was recorded");
  });
});

test("the two directions never have open effects at the same time", async t => {
  const common = { handover_id: id(1) };
  const launch = (identity: Identity) => ({ identity, runtime_generation: identity.session_incarnation === "predecessor-launch-2" ? "5" : "4" });
  const request = (relay: Relay, direction: string): HandoverEvent => ({ ...common, effect_id: null, kind: "request-bound", payload: {
    request_id: id(20), caller: relay.coordinator, operation: "transfer", direction, final: false, request_sha256: "a".repeat(64) } }) as HandoverEvent;
  const opened = (direction: string, from: Identity, to: Identity, target: Json): HandoverEvent => ({ ...common, effect_id: id(60), kind: "effect-opened", payload: {
    request_id: id(20), direction, source: launch(from), destination: launch(to), target } }) as HandoverEvent;
  await t.test("a forward effect that is still open holds the reversal back", async t => {
    const relay = await bound(t);
    relay.resume("predecessor");
    offerBack(relay);
    const held = holdFirst(relay.daemons["host-c"], "observe");
    const reply = rollback(relay, 3);
    await Promise.race([held.reached, reply]);
    fillJournal(relay, [request(relay, "forward"), opened("forward", source, destination, { kind: "mail", source_message_id: id(500), source_revision: "1" })]);
    held.release(refusal(503, "session-status-unknown"));
    assertRefused(await reply, 503, "session-status-unknown");
    // The next attempt first excludes that effect on every host.
    assert.deepEqual(states((await rollback(relay, 3)).body), ["delivered"]);
    for (const machine of ["host-a", "host-b", "host-c"] as const) assert.equal(relay.daemons[machine].effects.get(id(60))!.state, "aborted");
  });
  for (const decided of [false, true]) await t.test(`a reversal that is ${decided ? "bound" : "still open"} stops a forward request that is already running`, async t => {
    const relay = await bound(t, []);
    Object.assign(relay.daemons["host-a"].state, { messages: [mailRow(400)], remaining: 1 });
    let observed = 0;
    const reached = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
    relay.daemons["host-c"].state.behavior = async (call, _res, data) => {
      // The second observation belongs to the message.
      if (call.step === "observe" && (observed += 1) === 2) { reached.resolve(); await go.promise; }
      return data;
    };
    const reply = forward(relay, 5);
    await Promise.race([reached.promise, reply]);
    fillJournal(relay, [request(relay, "rollback"), opened("rollback", destination, source, { kind: "pair" }),
      ...(decided ? [{ ...common, effect_id: id(60), kind: "effect-decided", payload: { result: "commit", reason: null } } as HandoverEvent] : [])]);
    go.resolve();
    assertRefused(await reply, 409, decided ? "handover-order-invalid" : "handover-reconcile-required");
    assert.equal(events(relay).at(-1)!.effect_id, id(60), "nothing was opened after it");
  });
  await t.test("a reversal finds an effect that was opened after its first look", async t => {
    const relay = await bound(t);
    relay.resume("predecessor");
    offerBack(relay);
    const reached = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
    relay.daemons["host-c"].state.behavior = async (_call, _res, data) => { reached.resolve(); await go.promise; return data; };
    const reply = rollback(relay, 3);
    await Promise.race([reached.promise, reply]);
    fillJournal(relay, [request(relay, "forward"), opened("forward", source, destination, { kind: "mail", source_message_id: id(500), source_revision: "1" })]);
    go.resolve();
    assertRefused(await reply, 409, "handover-reconcile-required");
    assert.deepEqual(pairs(relay), ["forward"]);
  });
  await t.test("a message waits until every host has confirmed the reversal of another request", async t => {
    const relay = await bound(t);
    const predecessor = relay.resume("predecessor");
    offerBack(relay);
    const reached = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
    relay.daemons["host-c"].state.behavior = async (_call, _res, data) => { reached.resolve(); await go.promise; return data; };
    const reply = rollback(relay, 3);
    await Promise.race([reached.promise, reply]);
    fillJournal(relay, [request(relay, "rollback"), opened("rollback", destination, predecessor, { kind: "pair" }), { ...common, effect_id: id(60), kind: "effect-decided", payload: { result: "commit", reason: null } } as HandoverEvent]);
    go.resolve();
    assertRefused(await reply, 409, "handover-reconcile-required");
    assert.equal(kinds(relay, "effect-opened").at(-1)!.effect_id, id(60), "no message was opened after it");
  });
});

test("each direction has its own room for effects", async t => {
  const relay = await bound(t);
  relay.resume("predecessor");
  await relay.stop();
  const fill = (direction: string, first: number, count: number): HandoverEvent[] => {
    const model = kinds(relay, "effect-opened").find(({ payload }) => (payload as Json).direction === direction)!;
    return Array.from({ length: count }, (_, index): HandoverEvent[] => {
      const effect = { handover_id: id(1), effect_id: id(first + index) };
      return [
        { ...effect, kind: "effect-opened", payload: { ...model.payload, target: { kind: "mail", source_message_id: id(first + index), source_revision: "1" } } } as HandoverEvent,
        { ...effect, kind: "effect-decided", payload: { result: "abort", reason: null } },
        ...["host-a", "host-b", "host-c"].map((machine): HandoverEvent => ({ ...effect, kind: "effect-settled", payload: { machine, state: "aborted", receipt: null, lineage: null } })),
      ];
    }).flat();
  };
  fillJournal(relay, fill("forward", 50_000, 1279));
  await relay.restart();
  offerBack(relay);
  relay.daemons["host-b"].state.other = 1;
  assert.deepEqual(states((await rollback(relay, 3)).body), ["delivered"]);
  await relay.stop();
  fillJournal(relay, fill("rollback", 60_000, 1279));
  await relay.restart();
  offerBack(relay, 200);
  assertRefused(await rollback(relay, 4), ...unavailable(AUTHORITY, "limit-exceeded"));
  // The release needs no room.
  Object.assign(relay.daemons["host-b"].state, { messages: [], remaining: 0, other: 0 });
  assert.equal(((await rollback(relay, 5)).body.data as Json).complete, true);
  assert.equal(kinds(relay, "handover-closed").length, 1);
});

test("a message that a host blocks stays at the successor, and the others go back", async t => {
  const relay = await bound(t);
  relay.resume("predecessor");
  offerBack(relay, 200);
  relay.daemons["host-b"].state.intercept = (call, res) => call.step === "prepare" && call.body.source_message_id === id(200) && (void refusal(409, "message-forward-loop")(call, res, {}), true);
  const reply = await rollback(relay, 3);
  assert.deepEqual(messages(reply.body).map(row => [row.state, row.reason]), [["delivered", null], ["blocked", "message-forward-loop"]], reply.text);
  assert.equal(relay.daemons["host-b"].state.messages.length, 1);
});

test("each endpoint of a rollback gives the guidance for its own part only", async t => {
  const relay = await bound(t);
  relay.resume("predecessor");
  const guidance = {
    predecessor: "Resolve any pending resume. Resume the predecessor successfully and stop it again.",
    successor: "Resolve any pending resume and verify the successor is running with a matching ready broker.",
  } as const;
  const message = async (machine: "host-a" | "host-b", status: number, code: string, text: string): Promise<unknown> => {
    relay.daemons[machine].state.behavior = refusal(status, code, { machine, cause: "endpoint-unsettled" }, text);
    const reply = await rollback(relay, 3, { apply: false });
    relay.daemons[machine].state.behavior = null;
    assert.deepEqual([reply.status, (reply.body.error as Json).code], [status, code]);
    return (reply.body.error as Json).message;
  };
  for (const [owner, other, status, code, text] of [
    ["host-a", "host-b", 503, "handover-evidence-unavailable", guidance.predecessor],
    ["host-b", "host-a", 503, "handover-evidence-unavailable", guidance.successor],
    ["host-b", "host-a", 409, "session-incarnation-conflict", FAILED],
  ] as const) {
    assert.equal(await message(owner, status, code, text), text);
    assert.notEqual(await message(other, status, code, text), text);
  }
});

test("every host must have the stage of the relay", async t => {
  const relay = await bound(t);
  relay.daemons["host-a"].state.behavior = refusal(403, "handover-rollback-forbidden");
  assertRefused(await forward(relay, 4, { apply: false }), ...unavailable("host-a", "missing-evidence"), "no answer to a forward request");
  relay.daemons["host-a"].state.behavior = null;
  relay.resume("predecessor");
  offerBack(relay);
  for (const machine of ["host-a", "host-b", "host-c"] as const) {
    relay.daemons[machine].state.stage = "forward";
    assertRefused(await rollback(relay, 3), ...unavailable(machine, "stage-mismatch"));
    relay.daemons[machine].state.stage = "reversible";
    relay.daemons[machine].state.behavior = refusal(503, "handover-rollback-unavailable");
    assertRefused(await rollback(relay, 3), ...unavailable(machine, "stage-mismatch"), "a host that knows no rollback");
    relay.daemons[machine].state.behavior = refusal(403, "handover-rollback-forbidden");
    assertRefused(await rollback(relay, 3), ...(machine === "host-c" ? unavailable(machine, "missing-evidence") : [403, "handover-rollback-forbidden", {}] as const), machine);
    relay.daemons[machine].state.behavior = null;
  }
  assert.deepEqual(pairs(relay), ["forward"]);
});
