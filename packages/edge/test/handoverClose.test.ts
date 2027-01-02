// A complete rollback releases both sessions. From then on, the relay answers only what its journal has.
import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { HandoverAudit } from "../src/handover/audit.ts";
import { HandoverEvidence } from "../src/handover/evidence.ts";
import type { HandoverEvent } from "../src/handover/events.ts";
import { id } from "./support/handoverFixture.ts";
import { events, fillJournal, kinds, stopAfter } from "./support/handoverJournal.ts";
import {
  assertRefused, AUTHORITY, decode, destination, encode, handoverRelay, lineage, mailRow, MACHINES, refusal, session, u64, type Call, type Child, type Machine, type Relay, type RelayOptions, type Send,
} from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
const FORBIDDEN = [403, "handover-rollback-forbidden", {}] as const;
const CONFLICT = [409, "handover-binding-conflict", {}] as const;
const ORDER = [409, "handover-order-invalid", {}] as const;
const OPEN = [409, "handover-reconcile-required", {}] as const;
const unavailable = (machine: string, cause: string) => [503, "handover-evidence-unavailable", { machine, cause }] as const;
const child = session("host-d", "child-0");
const predecessor = (relay: Relay) => relay.endpoints.predecessor.record.identity;
const reverse = (relay: Relay, request: number, overrides: Json = {}): Json =>
  relay.transfer({ direction: "rollback", apply: true, request_id: id(request), source: destination, destination: predecessor(relay), ...overrides });
const pass = (relay: Relay, request: number, overrides: Json = {}, options: Send = {}) => relay.send("transfer", reverse(relay, request, overrides), options);
const give = (relay: Relay, request: number, { identity, generation }: Child, if_revision: number, overrides: Json = {}) =>
  relay.send("parent", relay.parent({ request_id: id(request), child: identity, runtime_generation: u64(generation), if_revision, ...overrides }));
const back = (relay: Relay, request: number, owned: Child, overrides: Json = {}) => give(relay, request, owned, 8, { direction: "rollback", source: destination, destination: predecessor(relay), ...overrides });
const data = (reply: { text: string; body: Json }): Json => { assert.ok(reply.body.data, reply.text); return reply.body.data as Json; };
/** The lineage of a child as the relay returns it. */
const recorded = (owned: Child): unknown => decode(encode(lineage(owned)));
const closes = (relay: Relay) => kinds(relay, "effect-opened").filter(({ payload }) => ((payload as Json).target as Json).kind === "close");
const decisions = (relay: Relay) => closes(relay).map(({ effect_id }) => (events(relay).find(event => event.kind === "effect-decided" && event.effect_id === effect_id)?.payload as Json | undefined)?.result ?? null);
const released = (relay: Relay) => MACHINES.filter(machine => relay.daemons[machine].released.size > 0);
const forget = (relay: Relay): void => { for (const { calls } of Object.values(relay.daemons)) calls.length = 0; };
const calls = (relay: Relay) => MACHINES.flatMap(machine => relay.daemons[machine].calls.map(({ step }) => `${machine} ${step}`));
/** Takes over every matching call of one host and ends its connection. */
const offline = (relay: Relay, machine: Machine, matches: (call: Call) => boolean = () => true): void => {
  relay.daemons[machine].state.intercept = (call, res) => { if (!matches(call)) return false; res.destroy(); return true; };
};
const online = (relay: Relay, machine: Machine): void => { relay.daemons[machine].state.intercept = null; };
const closing = ({ body }: Call): boolean => body.close !== undefined;

/** A handover that moved one message and one child. The child is back with the predecessor, and the message is not yet. */
async function reversed(t: TestContext, options: RelayOptions = {}): Promise<{ relay: Relay; owned: Child }> {
  const relay = await handoverRelay(t, { stage: "reversible", ...options });
  relay.daemons["host-d"].state.children.length = 0;
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  Object.assign(relay.daemons["host-a"].state, { messages: [mailRow(100)], remaining: 1 });
  data(await relay.send("transfer", relay.transfer({ apply: true })));
  relay.claim("owner-1", child);
  const owned = relay.adopt(child, "7");
  data(await give(relay, 10, owned, 7));
  relay.resume("predecessor");
  assert.equal(data(await pass(relay, 30)).complete, false);
  data(await back(relay, 31, owned));
  const { state, unread } = relay.daemons["host-b"];
  const rows = [...unread].map(([copy, revision]) => mailRow(0, { source_message_id: copy, source_revision: revision }));
  Object.assign(state, { messages: rows, remaining: rows.length });
  forget(relay);
  return { relay, owned };
}

test("a complete rollback releases every host that holds something, and no other one", async t => {
  const { relay } = await reversed(t);
  const reply = data(await pass(relay, 32));
  assert.deepEqual([reply.complete, reply.remaining_unread, reply.other_incarnation_unread, reply.children, reply.scan_error, (reply.messages as Json[]).map(({ state }) => state)], [true, 0, 0, [], null, ["delivered"]]);
  assert.deepEqual(released(relay), ["host-a", "host-b", "host-c", "host-d"], "the host of the child has an effect too");
  const [effect, ...others] = closes(relay);
  assert.deepEqual([others.length, effect!.payload], [0, { request_id: id(32), direction: "rollback",
    source: { identity: destination, runtime_generation: "4" }, destination: { identity: predecessor(relay), runtime_generation: "5" }, target: { kind: "close", reason: "rollback-complete" } }]);
  const end = events(relay).filter(({ sequence }) => sequence >= effect!.sequence).map(({ kind, effect_id, payload }) => [kind, effect_id, (payload as Json).machine ?? (payload as Json).result ?? (payload as Json).reason]);
  assert.deepEqual([end.slice(0, 3).map(([kind]) => kind), end.slice(3, -1).map(([kind, , machine]) => [kind, machine]).sort(), end.at(-1)], [["effect-opened", "effect-reserved", "effect-decided"],
    ["host-a", "host-b", "host-c", "host-d"].map(machine => ["effect-settled", machine]), ["handover-closed", null, "rollback-complete"]]);
  const audited = relay.query("SELECT record FROM handover_audit_effects").map(({ record }) => JSON.parse(record as string) as Json).filter(({ target }) => (target as Json | undefined)?.kind === "close");
  assert.deepEqual(audited.map(({ result, reason }) => [result, reason]), [["commit", null]]);
});

test("the host of an earlier coordinator and the host of a child that left are released too", async t => {
  const relay = await handoverRelay(t, { stage: "reversible" });
  relay.daemons["host-d"].state.children.length = 0;
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  data(await relay.send("transfer", relay.transfer({ apply: true })));
  relay.claim("owner-1", child);
  const owned = relay.adopt(child, "7");
  data(await give(relay, 10, owned, 7));
  Object.assign(owned, { parent: session("host-c", "another-parent"), revision: "9" });
  const back = relay.resume("predecessor");
  // The predecessor itself takes over the coordination.
  relay.designate(back);
  forget(relay);
  const reply = data(await pass(relay, 30, {}, { caller: back, token: "origin-host-a" }));
  assert.equal(reply.complete, true);
  assert.deepEqual(released(relay), ["host-a", "host-b", "host-c", "host-d"]);
});

test("a host that took no part gets no release, also after an effect that it gave up", async t => {
  const relay = await handoverRelay(t, { stage: "reversible" });
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  data(await relay.send("transfer", relay.transfer({ apply: true })));
  const [owned] = relay.daemons["host-d"].state.children;
  relay.daemons["host-d"].state.intercept = (call, res) => call.step === "prepare" && (void refusal(403, "handover-lifecycle-denied")(call, res, {}), true);
  assert.equal((await relay.send("parent", relay.parent({ request_id: id(10) }))).status, 403);
  assert.deepEqual([...relay.daemons["host-d"].effects.values()].map(({ state }) => state), ["aborted"]);
  online(relay, "host-d");
  relay.resume("predecessor");
  forget(relay);
  assert.equal(data(await pass(relay, 30)).complete, true);
  assert.deepEqual([released(relay), relay.daemons["host-d"].calls.map(({ step, body }) => [step, body.scan])], [["host-a", "host-b", "host-c"], [["observe", true]]]);
  assert.deepEqual(owned!.moves, []);
});

test("a repeat after the release comes from the journal alone", async t => {
  const { relay, owned } = await reversed(t);
  const first = await pass(relay, 32);
  assert.equal(data(first).complete, true);
  const sequence = relay.sequence();
  // Later mail is no part of the handover.
  Object.assign(relay.daemons["host-b"].state, { messages: [mailRow(300)], remaining: 1, other: 1 });
  for (const again of [false, true]) {
    if (again) await relay.restart();
    forget(relay);
    const reply = await pass(relay, 32);
    assert.deepEqual([reply.status, reply.body, calls(relay), relay.sequence()], [200, first.body, [], sequence]);
    const { result, retention, from_journal, scan } = relay.audit().at(-1)!;
    assert.deepEqual([result, retention, from_journal, scan], ["applied", "routine", true, null]);
  }
  assert.equal(relay.audit().filter(({ from_journal }) => from_journal !== undefined).length, 2, "no other answer came from the journal");
  const earlier = data(await pass(relay, 30));
  assert.deepEqual([earlier.complete, earlier.messages], [true, []], "an earlier request has its own rows");
  const returned = await back(relay, 31, owned);
  assert.deepEqual(data(returned).lineage, recorded(owned));
  assert.deepEqual([calls(relay), relay.sequence()], [["host-d inspect"], sequence]);
});

test("a released handover takes no other request and never opens again", async t => {
  const { relay, owned } = await reversed(t);
  assert.equal(data(await pass(relay, 32)).complete, true);
  relay.claim("owner-1", session("host-d", "next"));
  const sequence = relay.sequence();
  forget(relay);
  const P = predecessor(relay);
  const ahead = (overrides: Json) => relay.send("transfer", relay.transfer({ source: P, ...overrides }));
  const cases: [string, () => ReturnType<typeof ahead>, readonly [number, string, unknown]][] = [
    ["a new forward key", () => ahead({ request_id: id(40), apply: true }), ORDER],
    ["a new final pass", () => ahead({ request_id: id(40), apply: true, final: true }), ORDER],
    ["a forward preview", () => ahead({ request_id: id(40) }), ORDER],
    ["a forward key with other inputs", () => ahead({ apply: true }), CONFLICT],
    ["a child forward", () => give(relay, 40, owned, 9, { source: P }), ORDER],
    ["a new rollback key", () => pass(relay, 40), FORBIDDEN],
    ["a rollback preview", () => pass(relay, 40, { apply: false }), FORBIDDEN],
    ["a preview under a recorded key", () => pass(relay, 32, { apply: false }), CONFLICT],
    ["a recorded key for a child", () => back(relay, 32, owned), CONFLICT],
    ["the return of a child under a new key", () => back(relay, 40, owned), FORBIDDEN],
    ["another pair", () => pass(relay, 40, { source: session("host-d", "next") }), CONFLICT],
    ["another pair forward", () => ahead({ request_id: id(40), apply: true, destination: session("host-d", "next") }), ORDER],
  ];
  for (const [name, send, expected] of cases) assertRefused(await send(), ...expected, name);
  const next = session("host-d", "next");
  assertRefused(await pass(relay, 32, {}, { caller: next, token: "origin-host-d" }), 403, "coordinator-not-current", {}, "another session");
  relay.designate(next);
  assertRefused(await pass(relay, 32, {}, { caller: next, token: "origin-host-d" }), ...CONFLICT, "a new coordinator");
  assertRefused(await pass(relay, 32), 403, "coordinator-not-current", {}, "the former coordinator");
  assert.deepEqual([calls(relay), relay.sequence()], [[], sequence]);
});

test("a repeat before the release is decided asks every host again", async t => {
  const { relay } = await reversed(t);
  offline(relay, "host-d", call => closing(call) && call.step !== "abort");
  assertRefused(await pass(relay, 32), ...unavailable("host-d", "unreachable"));
  assert.deepEqual([decisions(relay), released(relay)], [[null], []]);
  offline(relay, "host-d", closing);
  assertRefused(await pass(relay, 32), ...unavailable("host-d", "unreachable"), "nothing else starts before the host has given it up");
  assert.deepEqual([decisions(relay), released(relay)], [["abort"], []]);
  online(relay, "host-d");
  forget(relay);
  assert.equal(data(await pass(relay, 32)).complete, true);
  assert.deepEqual([decisions(relay), released(relay).length, kinds(relay, "handover-closed").length], [["abort", "commit"], 4, 1]);
  assert.deepEqual(MACHINES.filter(machine => relay.daemons[machine].calls.some(({ body }) => body.scan)), ["host-a", "host-b", "host-c", "host-d"], "it counted and scanned once more");
  assert.equal(relay.audit().at(-1)!.from_journal, undefined);
});

test("a host that refuses the release keeps the handover open", async t => {
  const { relay } = await reversed(t);
  relay.daemons["host-d"].state.intercept = (call, res) => closing(call) && call.step === "prepare" && (void refusal(409, "handover-order-invalid")(call, res, {}), true);
  assertRefused(await pass(relay, 32), ...OPEN, "the request has already moved a message");
  assert.equal(relay.audit().at(-1)!.refused, "handover-order-invalid");
  assert.deepEqual([decisions(relay), released(relay)], [["abort"], []]);
  online(relay, "host-d");
  assert.equal(data(await pass(relay, 33)).complete, true, "a new key ends it as well");
});

test("a host that misses the decision stays bound, and so do both sessions until it answers", async t => {
  const { relay, owned } = await reversed(t);
  const next = session("host-d", "next");
  relay.claim("owner-1", next);
  const onward = (apply: boolean) => relay.send("transfer", relay.transfer({ handover_id: id(5), request_id: id(50), source: destination, destination: next, apply }));
  offline(relay, "host-d", call => closing(call) && call.step !== "prepare");
  const first = await pass(relay, 32);
  assert.equal(data(first).complete, true);
  assert.deepEqual([decisions(relay), released(relay), kinds(relay, "handover-closed").length], [["commit"], ["host-a", "host-b", "host-c"], 0]);
  forget(relay);
  assert.deepEqual((await pass(relay, 32)).body, first.body, "the answer does not wait for the host");
  assert.ok(calls(relay).length > 0 && calls(relay).every(call => /^host-d (commit|inspect)$/.test(call)), "only the host that missed it gets it again");
  assert.deepEqual([relay.audit().at(-1)!.retention, relay.audit().at(-1)!.from_journal], ["mutation", true], "it was more than a repeat");
  forget(relay);
  assertRefused(await pass(relay, 40), ...FORBIDDEN, "a new request");
  assert.ok(calls(relay).length > 0 && calls(relay).every(call => /^host-d (commit|inspect)$/.test(call)), "it only sends the recorded release once more");
  assertRefused(await onward(true), ...CONFLICT, "the successor is not free yet");
  relay.place(2, { participants: ["host-a", "host-b", "host-c"], excluded: ["host-d"] });
  assertRefused(await pass(relay, 32), ...unavailable(AUTHORITY, "coverage-gap"), "no participant may leave yet");
  relay.place(1);

  online(relay, "host-d");
  // Any recorded request sends it, also one for a child.
  assert.deepEqual(data(await back(relay, 31, owned)).lineage, recorded(owned));
  assert.deepEqual([released(relay).length, kinds(relay, "handover-closed").length], [4, 1]);
  const moved = data(await onward(true));
  assert.deepEqual([moved.applied, moved.handover_id], [true, id(5)], "the successor hands over in its turn");
  forget(relay);
  const again = await pass(relay, 32);
  assert.deepEqual([again.status, again.body, calls(relay)], [200, first.body, []], "the old handover still answers its request");
  assertRefused(await pass(relay, 40), ...FORBIDDEN, "and still takes no new one");
  assert.deepEqual(data(await back(relay, 31, owned)).lineage, recorded(owned));
});

for (const [name, change] of [
  ["the predecessor has started again", relay => { relay.resume("predecessor"); return relay.coordinator; }],
  ["the successor has started again", relay => { relay.resume("successor"); return relay.coordinator; }],
  ["another session is the coordinator", relay => { const next = session("host-d", "next"); relay.claim("owner-1", next); return next; }],
  ["the predecessor is the coordinator again", relay => relay.resume("predecessor")],
] as [string, (relay: Relay) => Relay["coordinator"]][]) test(`after ${name}, any request still brings the release to a host that missed it`, async t => {
  const requests: [string, (relay: Relay, owned: Child, sessions: Json, options: Send) => ReturnType<typeof pass>, readonly [number, string, unknown]][] = [
    ["the recorded key", (relay, _owned, sessions, options) => pass(relay, 32, sessions, options), CONFLICT],
    ["a new key", (relay, _owned, sessions, options) => pass(relay, 40, sessions, options), FORBIDDEN],
    ["a child", (relay, { identity, generation }, sessions, options) => relay.send("parent", relay.parent({ direction: "rollback", request_id: id(41), child: identity, runtime_generation: u64(generation), if_revision: 8, ...sessions }), options), FORBIDDEN],
    ["a forward request", (relay, _owned, { source, destination }, options) => relay.send("transfer", relay.transfer({ apply: true, request_id: id(42), source: destination, destination: source }), options), ORDER],
  ];
  for (const [request, send, refused] of requests) await t.test(request, async t => {
    const { relay, owned } = await reversed(t);
    offline(relay, "host-d", call => closing(call) && call.step !== "prepare");
    assert.equal(data(await pass(relay, 32)).complete, true);
    online(relay, "host-d");
    const caller = change(relay);
    relay.designate(caller);
    const sessions = { source: relay.endpoints.successor.record.identity, destination: predecessor(relay) };
    const options = { caller, token: `origin-${caller.machine}` };
    forget(relay);
    assertRefused(await send(relay, owned, sessions, options), ...refused);
    assert.deepEqual([calls(relay), released(relay).length, kinds(relay, "handover-closed").length], [["host-d commit"], 4, 1]);
    assert.deepEqual([relay.audit().at(-1)!.retention, relay.audit().at(-1)!.result], ["mutation", "refused"]);
    const sequence = relay.sequence();
    forget(relay);
    assertRefused(await send(relay, owned, sessions, options), ...refused);
    assert.deepEqual([calls(relay), relay.sequence()], [[], sequence], "once it has ended, nothing is sent");
  });
});

test("only an applied request of the current coordinator for the same two sessions brings the release", async t => {
  const { relay } = await reversed(t);
  offline(relay, "host-d", call => closing(call) && call.step !== "prepare");
  assert.equal(data(await pass(relay, 32)).complete, true);
  online(relay, "host-d");
  forget(relay);
  const sequence = relay.sequence();
  assertRefused(await pass(relay, 40, { apply: false }), ...FORBIDDEN, "a preview");
  const other = session("host-d", "other");
  relay.claim("owner-1", other);
  assertRefused(await pass(relay, 40, { destination: other }), ...CONFLICT, "another session");
  relay.designate(other);
  assertRefused(await pass(relay, 32), 403, "coordinator-not-current", {}, "the former coordinator");
  assert.deepEqual([calls(relay), relay.sequence(), released(relay).length], [[], sequence, 3]);
});

test("the coordinator is checked again after the release that a refused request brings", async t => {
  const { relay } = await reversed(t);
  offline(relay, "host-d", call => closing(call) && call.step !== "prepare");
  assert.equal(data(await pass(relay, 32)).complete, true);
  online(relay, "host-d");
  relay.daemons["host-d"].state.behavior = (_call, _res, value) => { relay.designate(session("host-d", "next")); return value; };
  assertRefused(await pass(relay, 40), 403, "coordinator-not-current");
});

test("an offline endpoint does not keep the other hosts bound", async t => {
  const { relay } = await reversed(t);
  offline(relay, "host-a", call => closing(call) && call.step !== "prepare");
  assert.equal(data(await pass(relay, 32)).complete, true);
  assert.deepEqual(released(relay), ["host-b", "host-c", "host-d"]);
});

test("a release that runs out of time does not change the answer", async t => {
  const { relay } = await reversed(t, { limits: { callMs: 8000, workMs: 3000 } });
  relay.daemons["host-d"].state.behavior = async (call, res, value) => {
    if (!closing(call) || call.step !== "commit") return value;
    await new Promise(resolve => setTimeout(resolve, 3100));
    return void res.destroy();
  };
  assert.equal(data(await pass(relay, 32)).complete, true);
  assert.equal(kinds(relay, "handover-closed").length, 0);
});

test("a failure of the relay itself during the release is not hidden", async t => {
  const { relay } = await reversed(t);
  const { append } = HandoverEvidence.prototype;
  const failing = t.mock.method(HandoverEvidence.prototype, "append", function (this: HandoverEvidence, event: HandoverEvent) {
    if (event.kind === "effect-settled" && event.effect_id === closes(relay)[0]?.effect_id) throw new Error("unexpected");
    return append.call(this, event);
  });
  assertRefused(await pass(relay, 32), ...unavailable(AUTHORITY, "missing-evidence"));
  failing.mock.restore();
  assert.equal(data(await pass(relay, 32)).complete, true);
  assert.equal(kinds(relay, "handover-closed").length, 1);
});

test("without its audit record no release starts", async t => {
  const { relay } = await reversed(t);
  relay.daemons["host-b"].state.other = 1;
  assert.equal(data(await pass(relay, 32)).complete, false);
  relay.daemons["host-b"].state.other = 0;
  const db = new DatabaseSync(relay.db);
  db.exec("CREATE TRIGGER no_audit BEFORE INSERT ON handover_audit BEGIN SELECT RAISE(ABORT, 'full'); END");
  assertRefused(await pass(relay, 32), ...unavailable(AUTHORITY, "missing-evidence"));
  assert.equal(closes(relay).length, 0);
  db.exec("DROP TRIGGER no_audit");
  db.close();
  assert.equal(data(await pass(relay, 32)).complete, true);
});

test("a request that had not recorded its batch has no answer after the release", async t => {
  const { relay } = await reversed(t);
  const records = stopAfter(t, relay);
  records.left = 1;
  await pass(relay, 32);
  records.left = Infinity;
  assert.equal(events(relay).at(-1)!.kind, "request-bound");
  await relay.restart();
  assert.equal(data(await pass(relay, 33)).complete, true);
  forget(relay);
  assertRefused(await pass(relay, 32), ...FORBIDDEN);
  assert.deepEqual(calls(relay), []);
});

test("a refused return of a child that left cannot start again after the release", async t => {
  const relay = await handoverRelay(t, { stage: "reversible" });
  relay.daemons["host-d"].state.children.length = 0;
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  data(await relay.send("transfer", relay.transfer({ apply: true })));
  relay.claim("owner-1", child);
  const owned = relay.adopt(child, "7");
  data(await give(relay, 10, owned, 7));
  relay.resume("predecessor");
  assert.equal(data(await pass(relay, 30)).complete, false);
  relay.daemons["host-d"].state.intercept = (call, res) => call.step === "prepare" && (void refusal(403, "handover-lifecycle-denied")(call, res, {}), true);
  assert.equal((await back(relay, 31, owned)).status, 403);
  online(relay, "host-d");
  Object.assign(owned, { parent: session("host-c", "another-parent"), revision: "9" });
  assert.equal(data(await pass(relay, 32)).complete, true);
  forget(relay);
  assertRefused(await back(relay, 31, owned), ...FORBIDDEN);
  assert.deepEqual(calls(relay), []);
});

test("the return of a child directly after the release of another edge leaves no record", async t => {
  const relay = await handoverRelay(t, { stage: "reversible" });
  relay.daemons["host-d"].state.children.length = 0;
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  data(await relay.send("transfer", relay.transfer({ apply: true })));
  relay.claim("owner-1", child);
  const owned = relay.adopt(child, "7");
  data(await give(relay, 10, owned, 7));
  relay.resume("predecessor");
  assert.equal(data(await pass(relay, 30)).complete, false);
  const { payload } = kinds(relay, "effect-opened").at(-1)! as HandoverEvent<"effect-opened">;
  const effect = { handover_id: id(1), effect_id: id(60) };
  const { intend } = HandoverAudit.prototype;
  let sequence = 0;
  const late = t.mock.method(HandoverAudit.prototype, "intend", function (this: HandoverAudit, ...values: Parameters<typeof intend>) {
    late.mock.restore();
    fillJournal(relay, [{ ...effect, kind: "effect-opened", payload: { ...payload, target: { kind: "close", reason: "rollback-complete" } } },
      { ...effect, kind: "effect-decided", payload: { result: "commit", reason: null } }]);
    sequence = relay.sequence();
    return intend.apply(this, values);
  });
  assertRefused(await back(relay, 40, owned), ...FORBIDDEN);
  assert.ok(sequence > 0);
  assert.equal(relay.sequence(), sequence);
});

test("a release that was given up takes no room from the rollback", async t => {
  const { relay } = await reversed(t);
  await relay.stop();
  const used = kinds(relay, "effect-opened").filter(({ payload }) => (payload as Json).direction === "rollback");
  const aborted = (number: number, target: Json, machines: readonly string[]): HandoverEvent[] => {
    const effect = { handover_id: id(1), effect_id: id(50_000 + number) };
    return [
      { ...effect, kind: "effect-opened", payload: { ...used[0]!.payload, target } } as HandoverEvent,
      { ...effect, kind: "effect-decided", payload: { result: "abort", reason: null } },
      ...machines.map((machine): HandoverEvent => ({ ...effect, kind: "effect-settled", payload: { machine, state: "aborted", receipt: null, lineage: null } })),
    ];
  };
  fillJournal(relay, [
    ...Array.from({ length: 1280 - used.length }, (_, index) => aborted(index, { kind: "mail", source_message_id: id(50_000 + index), source_revision: "1" }, ["host-a", "host-b", "host-c"])).flat(),
    ...aborted(1280, { kind: "close", reason: "rollback-complete" }, ["host-a", "host-b", "host-c", "host-d"]),
  ]);
  await relay.restart();
  assert.equal(data(await pass(relay, 32)).complete, true, "the last message still fits");
});

test("a handover with a finished rollback and no release is released by the next request", async t => {
  for (const request of [32, 33]) await t.test(`under ${request === 32 ? "the same key" : "a new key"}`, async t => {
    const { relay } = await reversed(t);
    // An earlier version ended here, and so does a rollback that still has unread mail.
    relay.daemons["host-b"].state.other = 1;
    assert.equal(data(await pass(relay, 32)).complete, false);
    assert.deepEqual([closes(relay).length, released(relay)], [0, []]);
    relay.daemons["host-b"].state.other = 0;
    await relay.restart();
    assert.equal(data(await pass(relay, request)).complete, true);
    assert.deepEqual([released(relay).length, kinds(relay, "handover-closed").length], [4, 1]);
  });
});

test("the coordinator is checked again before the decision and before the answer", async t => {
  for (const [step, decided] of [["prepare", "abort"], ["commit", "commit"]] as const) await t.test(`a change during the ${step}`, async t => {
    const { relay } = await reversed(t);
    const { state } = relay.daemons["host-d"];
    state.behavior = (call, _res, value) => { if (closing(call) && call.step === step) relay.designate(session("host-d", "next")); return value; };
    assertRefused(await pass(relay, 32), 403, "coordinator-not-current");
    assert.deepEqual(decisions(relay), [decided]);
  });
  await t.test("a change during a repeat", async t => {
    const { relay } = await reversed(t);
    offline(relay, "host-d", call => closing(call) && call.step !== "prepare");
    assert.equal(data(await pass(relay, 32)).complete, true);
    online(relay, "host-d");
    relay.daemons["host-d"].state.behavior = (_call, _res, value) => { relay.designate(session("host-d", "next")); return value; };
    assertRefused(await pass(relay, 32), 403, "coordinator-not-current");
    assert.equal(relay.audit().at(-1)!.from_journal, undefined);
  });
});

test("the release and other work of another edge never overlap", async t => {
  const common = { handover_id: id(1), effect_id: null };
  const bind = (relay: Relay): HandoverEvent[] => [
    { ...common, kind: "request-bound", payload: { request_id: id(20), caller: relay.coordinator, operation: "transfer", direction: "rollback", final: false, request_sha256: "a".repeat(64) } },
  ];
  const close = (relay: Relay): HandoverEvent => ({ ...common, effect_id: id(60), kind: "effect-opened", payload: {
    ...(kinds(relay, "effect-opened").at(-1)!.payload as HandoverEvent<"effect-opened">["payload"]), request_id: id(20), target: { kind: "close", reason: "rollback-complete" } } });
  /** Runs `work` while the coordinator's host holds its given observation of the request. */
  const during = async (relay: Relay, nth: number, send: () => ReturnType<typeof pass>, work: () => void) => {
    let seen = 0;
    const reached = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
    relay.daemons["host-c"].state.behavior = async (call, _res, value) => { if (call.step === "observe" && (seen += 1) === nth) { reached.resolve(); await go.promise; } return value; };
    const reply = send();
    await Promise.race([reached.promise, reply]);
    work();
    go.resolve();
    return await reply;
  };
  await t.test("a batch that was recorded after the count", async t => {
    const { relay } = await reversed(t);
    const reply = await during(relay, 3, () => pass(relay, 32), () => fillJournal(relay, [...bind(relay),
      { ...common, kind: "batch-recorded", payload: { request_id: id(20), rows: [{ source_message_id: id(300), source_revision: "1" }], unresolved: false } }]));
    assertRefused(reply, ...OPEN);
    assert.equal(closes(relay).length, 0);
  });
  await t.test("an effect that is still open", async t => {
    const { relay } = await reversed(t);
    const reply = await during(relay, 4, () => pass(relay, 32), () => fillJournal(relay, [...bind(relay), { ...close(relay), payload: { ...close(relay).payload, target: { kind: "mail", source_message_id: id(300), source_revision: "1" } } } as HandoverEvent]));
    assert.deepEqual([data(reply).complete, closes(relay).length], [false, 0]);
  });
  // Nothing of this edge runs between the count and the release, but another edge can.
  for (const [name, added, opened] of [
    ["an effect", (relay: Relay) => [{ ...close(relay), payload: { ...close(relay).payload, target: { kind: "mail", source_message_id: id(300), source_revision: "1" } } } as HandoverEvent], 0],
    ["a whole release", (relay: Relay): HandoverEvent[] => [close(relay), { ...common, effect_id: id(60), kind: "effect-decided", payload: { result: "commit", reason: null } },
      ...["host-a", "host-b", "host-c", "host-d"].map((machine): HandoverEvent => ({ ...common, effect_id: id(60), kind: "effect-settled", payload: { machine, state: "committed", receipt: null, lineage: null } }))], 1],
  ] as const) await t.test(`${name} directly before the release`, async t => {
    const { relay } = await reversed(t);
    relay.daemons["host-b"].state.other = 1;
    assert.equal(data(await pass(relay, 32)).complete, false);
    relay.daemons["host-b"].state.other = 0;
    const { intend } = HandoverAudit.prototype;
    const late = t.mock.method(HandoverAudit.prototype, "intend", function (this: HandoverAudit, ...values: Parameters<typeof intend>) {
      late.mock.restore();
      fillJournal(relay, [...bind(relay), ...added(relay)]);
      return intend.apply(this, values);
    });
    assertRefused(await pass(relay, 32), ...OPEN);
    assert.equal(closes(relay).length, opened);
  });
  for (const [name, nth, send] of [
    ["a new batch", 1, (relay: Relay) => pass(relay, 32)], ["a message", 2, (relay: Relay) => pass(relay, 32)],
  ] as const) await t.test(`${name} during a release`, async t => {
    const { relay } = await reversed(t);
    let sequence = 0;
    assertRefused(await during(relay, nth, () => send(relay), () => { fillJournal(relay, [...bind(relay), close(relay)]); sequence = relay.sequence()!; }), ...OPEN);
    assert.equal(relay.sequence(), sequence, "nothing was recorded after it");
  });
});

test("a handover that a later version closed after the deletion of the predecessor stays closed", async t => {
  const relay = await handoverRelay(t, { stage: "reversible" });
  data(await relay.send("transfer", relay.transfer({ apply: true })));
  forget(relay);
  await relay.stop();
  const evidence = new HandoverEvidence(relay.directories);
  evidence.append({ kind: "handover-closed", handover_id: id(1), effect_id: null, payload: { reason: "predecessor-deleted" } });
  evidence.close();
  await relay.restart();
  const sequence = relay.sequence();
  assertRefused(await pass(relay, 40), ...FORBIDDEN);
  assertRefused(await relay.send("transfer", relay.transfer({ source: predecessor(relay), apply: true, final: true, request_id: id(40) })), ...ORDER);
  assert.deepEqual([calls(relay), relay.sequence()], [[], sequence]);
});
