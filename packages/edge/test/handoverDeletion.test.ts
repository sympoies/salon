// After the guarded delete of the predecessor, one final pass ends the handover. What it found stays its answer.
import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { id } from "./support/handoverFixture.ts";
import { parseEvent } from "../src/handover/events.ts";
import { events, kinds, stopAfter } from "./support/handoverJournal.ts";
import {
  answer, assertRefused, AUTHORITY, decode, destination, encode, handoverRelay, lineage, mailRow, MACHINES, MAX_U64, refusal, session, source, u64,
  type Call, type Child, type Machine, type Outcome, type Relay, type RelayOptions, type Send,
} from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
const ORDER = [409, "handover-order-invalid", {}] as const;
/** The request holds the pair, so no refusal may read as if nothing had changed. The audit has the code of the host. */
const OPEN = [409, "handover-reconcile-required", {}] as const;
const CONFLICT = [409, "handover-binding-conflict", {}] as const;
const FORBIDDEN = [403, "handover-rollback-forbidden", {}] as const;
const unavailable = (machine: string, cause: string) => [503, "handover-evidence-unavailable", { machine, cause }] as const;
const NO_PROOF = unavailable("host-a", "missing-evidence");
const scanError = (machine: string, cause: string, message = "Required handover evidence is not available.") => ({ code: "handover-evidence-unavailable", message, details: { machine, cause } });
/** The answer to a final pass whose own scan is not in the journal. */
const UNRECORDED = [false, 0, 0, null, scanError(AUTHORITY, "missing-evidence", "The handover is closed. The result of this check is not recorded, and repeating this request cannot change that.")];
const predecessor = (relay: Relay) => relay.endpoints.predecessor.record.identity;
const data = (reply: { text: string; body: Json }): Json => { assert.ok(reply.body.data, reply.text); return reply.body.data as Json; };
const summary = (reply: { text: string; body: Json }) => { const { complete, remaining_unread, other_incarnation_unread, children, scan_error } = data(reply); return [complete, remaining_unread, other_incarnation_unread, children, scan_error]; };
const forward = (relay: Relay, request: number, overrides: Json = {}, options: Send = {}) =>
  relay.send("transfer", relay.transfer({ apply: true, request_id: id(request), source: predecessor(relay), destination: relay.endpoints.successor.base, ...overrides }), options);
const final = (relay: Relay, request: number, overrides: Json = {}, options: Send = {}) => forward(relay, request, { final: true, ...overrides }, options);
const give = (relay: Relay, request: number, { identity, generation, revision }: Child, overrides: Json = {}) =>
  relay.send("parent", relay.parent({ request_id: id(request), source: predecessor(relay), child: identity, runtime_generation: u64(generation), if_revision: u64(revision), ...overrides }));
const listed = ({ identity, generation, revision }: Child): Json => ({ child: identity, runtime_generation: u64(generation), if_revision: BigInt(revision) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(revision) : u64(revision) });
const closes = (relay: Relay) => kinds(relay, "effect-opened").filter(({ payload }) => ((payload as Json).target as Json).kind === "close");
const targets = (relay: Relay) => closes(relay).map(({ payload }) => (payload as Json).target as Json);
const decisions = (relay: Relay) => closes(relay).map(({ effect_id }) => (events(relay).find(event => event.kind === "effect-decided" && event.effect_id === effect_id)?.payload as Json | undefined)?.result ?? null);
const released = (relay: Relay) => MACHINES.filter(machine => relay.daemons[machine].released.size > 0);
const forget = (relay: Relay): void => { for (const { calls } of Object.values(relay.daemons)) calls.length = 0; };
const calls = (relay: Relay) => MACHINES.flatMap(machine => relay.daemons[machine].calls.map(({ step }) => `${machine} ${step}`));
const closing = ({ body }: Call): boolean => body.close !== undefined;
const offline = (relay: Relay, machine: Machine, matches: (call: Call) => boolean = () => true): void => {
  relay.daemons[machine].state.intercept = (call, res) => { if (!matches(call)) return false; res.destroy(); return true; };
};
const online = (relay: Relay, machine: Machine): void => { relay.daemons[machine].state.intercept = null; };
/** Changes what the host of the predecessor says in place of its runtime. */
const says = (relay: Relay, change: (value: Json, call: Call) => Json, matches: (call: Call) => boolean = () => true): void => {
  relay.daemons["host-a"].state.behavior = (call, _res, value) => ["observe", "prepare"].includes(call.step) && matches(call) ? change(value as Json, call) : value;
};

/** A handover that moved one message and one child. The predecessor still exists. */
async function moved(t: TestContext, options: RelayOptions = {}): Promise<{ relay: Relay; owned: Child }> {
  const relay = await handoverRelay(t, options);
  relay.daemons["host-d"].state.children.length = 0;
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  Object.assign(relay.daemons["host-a"].state, { messages: [mailRow(100)], remaining: 1 });
  data(await forward(relay, 2));
  const child = session("host-d", "child-0");
  relay.claim("owner-1", child);
  const owned = relay.adopt(child, "7");
  data(await give(relay, 10, owned));
  forget(relay);
  return { relay, owned };
}
/** The same after the predecessor was deleted. */
async function deleted(t: TestContext, options: RelayOptions = {}): Promise<{ relay: Relay; owned: Child }> {
  const result = await moved(t, options);
  result.relay.remove();
  return result;
}
/** One more child of the deleted predecessor, which the operator has overlooked. */
function orphan(relay: Relay, name = "child-9", machine = "host-d"): Child {
  const identity = session(machine, name);
  relay.claim("owner-1", identity);
  return relay.adopt(identity, "3");
}
const assertOpen = (relay: Relay, name = ""): void => assert.deepEqual([closes(relay).length, released(relay)], [0, []], name);

for (const stage of ["forward", "reversible"] as const) test(`the final pass after the deletion ends the handover in the stage ${stage}`, async t => {
  const { relay } = await deleted(t, { stage });
  const reply = await final(relay, 20);
  assert.deepEqual([summary(reply), data(reply).messages, data(reply).applied, data(reply).final], [[true, 0, 0, [], null], [], true, true]);
  assert.deepEqual(released(relay), ["host-a", "host-b", "host-c", "host-d"]);
  const [effect, ...others] = closes(relay);
  assert.deepEqual([others.length, effect!.payload], [0, { request_id: id(20), direction: "forward", source: { identity: source, runtime_generation: "4" }, destination: { identity: destination, runtime_generation: "4" },
    target: { kind: "close", reason: "predecessor-deleted", children: [], scan_error: null } }]);
  assert.deepEqual(kinds(relay, "handover-closed").map(({ payload }) => payload), [{ reason: "predecessor-deleted" }]);
  const sent = MACHINES.flatMap(machine => relay.daemons[machine].calls.filter(closing).map(({ body }) => body));
  assert.ok(sent.length > 0 && sent.every(body => body.close === "predecessor-deleted" && !("children" in body) && !("scan_error" in body)), "no host gets what the scan found");
  const audited = relay.query("SELECT record FROM handover_audit_effects").map(({ record }) => JSON.parse(record as string) as Json).filter(({ target }) => (target as Json | undefined)?.kind === "close");
  assert.deepEqual(audited.map(({ target, result }) => [target, result]), [[{ kind: "close", reason: "predecessor-deleted" }, "commit"]], "the audit does not repeat the children");
});

test("the successor can hand over in its turn once every host has confirmed the end", async t => {
  const { relay } = await deleted(t);
  const next = session("host-d", "next");
  relay.claim("owner-1", next);
  const onward = () => relay.send("transfer", relay.transfer({ handover_id: id(5), request_id: id(50), source: destination, destination: next, apply: true }));
  offline(relay, "host-d", call => closing(call) && call.step !== "prepare");
  const first = await final(relay, 20);
  assert.deepEqual(summary(first), [true, 0, 0, [], null]);
  assert.deepEqual([decisions(relay), released(relay), kinds(relay, "handover-closed").length], [["commit"], ["host-a", "host-b", "host-c"], 0]);
  assertRefused(await onward(), ...CONFLICT);
  online(relay, "host-d");
  assert.deepEqual((await final(relay, 20)).body, first.body);
  assert.equal(released(relay).length, 4);
  assert.equal(data(await onward()).applied, true);
});

for (const [name, change] of [
  ["the successor has started again", relay => { relay.resume("successor"); return relay.coordinator; }],
  ["another session is the coordinator", relay => { const next = session("host-d", "next"); relay.claim("owner-1", next); return next; }],
] as [string, (relay: Relay) => Relay["coordinator"]][]) test(`after ${name}, any request still brings the end to a host that missed it`, async t => {
  for (const [request, send, refused] of [
    ["the recorded key", (relay, overrides, options) => final(relay, 20, overrides, options), CONFLICT],
    ["a new key", (relay, overrides, options) => final(relay, 40, overrides, options), ORDER],
    ["a child", (relay, overrides, options) => relay.send("parent", relay.parent({ request_id: id(41), source: predecessor(relay), ...overrides }), options), ORDER],
  ] as [string, (relay: Relay, overrides: Json, options: Send) => ReturnType<typeof forward>, readonly [number, string, unknown]][]) await t.test(request, async t => {
    const { relay } = await deleted(t);
    offline(relay, "host-d", call => closing(call) && call.step !== "prepare");
    assert.equal(data(await final(relay, 20)).complete, true);
    assert.equal(released(relay).length, 3);
    online(relay, "host-d");
    const caller = change(relay);
    relay.designate(caller);
    forget(relay);
    assertRefused(await send(relay, { destination: relay.endpoints.successor.record.identity }, { caller, token: `origin-${caller.machine}` }), ...refused);
    assert.deepEqual([calls(relay), released(relay).length, kinds(relay, "handover-closed").length], [["host-d commit"], 4, 1]);
  });
});

for (const outcomes of [["resumed"], ["failed-kept"], ["failed-restored"], ["failed-record-only"], ["resumed", "failed-restored"], ["failed-restored", "resumed"]] as Outcome[][])
  test(`a predecessor that tried to start again (${outcomes.join(", ")}) ends at the launch of its record`, async t => {
    const { relay } = await moved(t);
    for (const outcome of outcomes) relay.resume("predecessor", outcome);
    const { record, steps } = relay.endpoints.predecessor;
    relay.remove();
    assert.deepEqual(summary(await final(relay, 20)), [true, 0, 0, [], null]);
    assert.deepEqual((closes(relay)[0]!.payload as Json).source, record);
    assert.deepEqual(kinds(relay, "endpoint-resumed").map(({ payload }) => [(payload as Json).endpoint, (payload as Json).outcome]), steps.map(({ outcome }) => ["predecessor", outcome]));
    forget(relay);
    await relay.restart();
    assert.deepEqual([summary(await final(relay, 20)), calls(relay)], [[true, 0, 0, [], null], []]);
  });

test("the restarts since a recorded batch are in the journal before the end", async t => {
  const { relay } = await moved(t);
  const records = stopAfter(t, relay);
  records.left = 2;
  await final(relay, 20);
  records.left = Infinity;
  assert.equal(events(relay).at(-1)!.kind, "batch-recorded");
  await relay.restart();
  relay.resume("predecessor", "failed-restored");
  relay.remove();
  assert.deepEqual(summary(await final(relay, 20)), [true, 0, 0, [], null]);
  assert.equal(kinds(relay, "endpoint-resumed").length, 1);
});

for (const [name, options, place] of [
  ["the successor", {}, (relay: Relay) => { relay.endpoints.successor.base = session("host-a", "successor"); relay.startAt("successor", "4"); relay.claim("owner-1", relay.endpoints.successor.base); }],
  ["the coordinator", { coordinator: "host-a" }, () => {}],
] as const) test(`${name} on the host of the deleted predecessor is still checked`, async t => {
  const relay = await handoverRelay(t, options);
  relay.daemons["host-d"].state.children.length = 0;
  place(relay);
  relay.startAt("predecessor", "4");
  data(await forward(relay, 2));
  relay.remove();
  const live = relay.coordinator.machine === "host-a" ? relay.coordinator : relay.endpoints.successor.base;
  says(relay, value => ({ ...value, runtimes: (value.runtimes as Json[]).filter(({ identity }) => (identity as Json).session_id !== live.session_id) }));
  assertRefused(await final(relay, 20), ...NO_PROOF);
  assertOpen(relay);
  relay.daemons["host-a"].state.behavior = null;
  assert.deepEqual(summary(await final(relay, 20)), [true, 0, 0, [], null]);
});

test("only the whole proof of the deletion ends the handover", async t => {
  const { relay } = await moved(t);
  relay.resume("predecessor", "failed-restored");
  relay.remove();
  const gone = predecessor(relay);
  const runtime = { identity: gone, runtime_generation: u64("4"), role: "domain-coordinator", lifecycle_managed: null, display_revision: 0, stopped: true, ready: false };
  const incarnation = [409, "session-incarnation-conflict", {}] as const;
  const withRuntime = (identity: Json) => (value: Json) => ({ ...value, runtimes: [...value.runtimes as Json[], { ...runtime, identity }] });
  const without = ({ predecessor_deleted: _proof, ...value }: Json) => value;
  const proof = (change: Json) => (value: Json) => ({ ...value, predecessor_deleted: { ...gone, ...change } });
  const counted = (change: Json) => (value: Json) => "messages" in value ? { ...value, ...change } : value;
  const step = relay.endpoints.predecessor.steps[0]!;
  const cases: [string, (value: Json) => Json, readonly [number, string, unknown]][] = [
    ["neither a runtime nor the proof", without, NO_PROOF],
    ["both", withRuntime(gone), NO_PROOF],
    ["the proof next to another launch", withRuntime({ ...gone, session_incarnation: "another-launch" }), NO_PROOF],
    ["no value", value => ({ ...value, predecessor_deleted: null }), unavailable("host-a", "stage-mismatch")],
    ["another session", proof({ session_id: "another" }), NO_PROOF],
    ["another host", proof({ machine: "host-b" }), NO_PROOF],
    ["a session that was created again", proof({ session_created_at: "2027-01-03T03:04:05Z" }), NO_PROOF],
    ["another launch", proof({ session_incarnation: "another-launch" }), incarnation],
    ["no chain", ({ predecessor_resumes: _steps, ...value }) => value, unavailable("host-a", "stage-mismatch")],
    ["a chain that does not follow", value => ({ ...value, predecessor_resumes: [{ ...step, to_generation: u64("9") }] }), incarnation],
    ["a chain that ends elsewhere", value => ({ ...value, predecessor_resumes: [{ ...step, outcome: "failed-kept", restored: undefined }] }), incarnation],
    ["an unread message", counted({ messages: [mailRow(300)] }), NO_PROOF],
    ["an unread count", counted({ remaining_unread: 1 }), NO_PROOF],
    ["a count of another launch", counted({ other_incarnation_unread: 1 }), NO_PROOF],
  ];
  for (const [index, [name, change, expected]] of cases.entries()) {
    says(relay, change);
    assertRefused(await final(relay, 30 + index), ...expected, name);
    assertOpen(relay, name);
  }
  relay.daemons["host-a"].state.behavior = null;
  relay.daemons["host-b"].state.behavior = (call, _res, value) => call.step === "observe" ? { ...value as Json, predecessor_deleted: gone } : value;
  assertRefused(await final(relay, 60), ...unavailable("host-b", "stage-mismatch"), "only the host of the predecessor can prove it");
  assertOpen(relay);
  relay.daemons["host-b"].state.behavior = null;
  assert.deepEqual(summary(await final(relay, 61)), [true, 0, 0, [], null]);
});

test("the source must be the last launch of the deleted session", async t => {
  const { relay } = await moved(t);
  relay.resume("predecessor");
  relay.remove();
  relay.claim("owner-1", source);
  assertRefused(await final(relay, 20, { source }), 409, "session-incarnation-conflict");
  assertOpen(relay);
  // The edge compares it too, whatever the host accepts.
  const { record, steps } = relay.endpoints.predecessor;
  relay.daemons["host-a"].state.intercept = (call, res) => {
    answer(res, 200, { ok: true, data: { effect_id: call.effect, nonce: call.binding.nonce, state: "observed", handover_stage: "forward", children: [], ...(call.body.scan ? { scan_complete: true } : { messages: [], remaining_unread: 0, other_incarnation_unread: 0 }),
      runtimes: [], predecessor_deleted: record.identity, predecessor_resumes: steps } });
    return true;
  };
  assertRefused(await final(relay, 21, { source }), 409, "session-incarnation-conflict");
  assertOpen(relay);
  relay.claim("owner-1", record.identity);
  assert.deepEqual(summary(await final(relay, 22, { apply: false })), [false, 0, 0, [], null], "the same answer is right for the last launch");
});

test("the successor must still be a live coordinator", async t => {
  const { relay } = await deleted(t);
  for (const [index, [change, status, code]] of ([[{ role: "Reviewer" }, 403, "handover-role-invalid"], [{ stopped: true }, 503, "coordination-unavailable"], [{ ready: false }, 503, "coordination-unavailable"]] as const).entries()) {
    relay.daemons["host-b"].state.behavior = (_call, _res, value) => ({ ...value as Json, runtimes: ((value as Json).runtimes as Json[]).map(runtime => ({ ...runtime, ...change })) });
    assertRefused(await final(relay, 30 + index), status, code);
    assertOpen(relay);
  }
});

test("the restarts of the successor are checked next to the proof", async t => {
  const { relay } = await moved(t);
  const again = { destination: relay.resume("successor") };
  relay.remove();
  relay.daemons["host-b"].state.behavior = (call, _res, value) => call.step !== "observe" ? value
    : { ...value as Json, successor_resumes: [{ ...relay.endpoints.successor.steps[0]!, to_generation: u64("9") }] };
  assertRefused(await final(relay, 20, again), 409, "session-incarnation-conflict");
  assertOpen(relay);
  relay.daemons["host-b"].state.behavior = null;
  assert.deepEqual(summary(await final(relay, 20, again)), [true, 0, 0, [], null]);
});

test("a predecessor that is deleted while its message moves stops this message", async t => {
  const { relay } = await moved(t);
  const { state } = relay.daemons["host-a"];
  Object.assign(state, { messages: [mailRow(101)], remaining: 1 });
  const before = relay.daemons["host-b"].inbox.size;
  says(relay, value => ({ ...value, runtimes: [], predecessor_deleted: predecessor(relay) }), ({ step, body }) => step === "prepare" && body.source_message_id !== undefined);
  assertRefused(await final(relay, 20), ...NO_PROOF);
  assert.deepEqual([relay.daemons["host-b"].inbox.size, state.messages.length], [before, 1]);
  assertOpen(relay);
  state.behavior = null;
  assert.deepEqual((data(await final(relay, 20)).messages as Json[]).map(row => row.state), ["delivered"]);
});

test("a record of the end has either the children or the error of the scan", () => {
  const children: Json[] = [], scan_error = scanError("host-d", "unreachable");
  const parse = (target: Json) => parseEvent({ kind: "effect-opened", handover_id: id(1), effect_id: id(9), payload: { request_id: id(2), direction: "forward",
    source: { identity: source, runtime_generation: "4" }, destination: { identity: destination, runtime_generation: "4" }, target: { kind: "close", reason: "predecessor-deleted", ...target } } });
  for (const target of [{ children, scan_error: null }, { children: null, scan_error }]) assert.ok(parse(target));
  for (const target of [{}, { children }, { children: null, scan_error: null }, { children, scan_error }, { children, scan_error: null, reason: "rollback-complete" }]) assert.throws(() => parse(target), JSON.stringify(target));
});

test("the proof means nothing before the handover holds both sessions", async t => {
  const relay = await handoverRelay(t);
  relay.remove();
  const sequence = relay.sequence();
  assertRefused(await final(relay, 2), ...NO_PROOF);
  assertRefused(await final(relay, 2, { apply: false }), ...NO_PROOF);
  assert.equal(relay.sequence(), sequence, "nothing was recorded");
});

test("a host that sends the proof before the handover holds both sessions starts nothing", async t => {
  const relay = await handoverRelay(t);
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  const proved = (): void => says(relay, ({ runtimes: _runtimes, ...value }) => ({ ...value, runtimes: [], predecessor_deleted: source, predecessor_resumes: [] }));
  const empty = relay.sequence();
  proved();
  assertRefused(await final(relay, 2), ...NO_PROOF);
  assert.equal(relay.sequence(), empty);
  relay.daemons["host-a"].state.behavior = null;
  const records = stopAfter(t, relay);
  records.left = 1;
  await forward(relay, 2);
  records.left = Infinity;
  assert.equal(events(relay).at(-1)!.kind, "handover-bound");
  await relay.restart();
  const sequence = relay.sequence();
  proved();
  assertRefused(await final(relay, 20), ...NO_PROOF);
  assert.equal(relay.sequence(), sequence, "nothing was recorded");
});

test("every other request is refused once the predecessor is gone", async t => {
  const { relay, owned } = await deleted(t, { stage: "reversible" });
  const other = orphan(relay);
  const requests: [string, () => ReturnType<typeof forward>, readonly [number, string, unknown], readonly [number, string, unknown]][] = [
    ["a transfer without final", () => forward(relay, 30), NO_PROOF, unavailable("host-a", "stage-mismatch")],
    ["a preview without final", () => forward(relay, 31, { apply: false }), NO_PROOF, unavailable("host-a", "stage-mismatch")],
    ["a child", () => give(relay, 32, other), NO_PROOF, unavailable("host-a", "stage-mismatch")],
    ["a rollback", () => forward(relay, 33, { direction: "rollback", source: destination, destination: source }), FORBIDDEN, unavailable("host-a", "stage-mismatch")],
    ["the return of a child", () => give(relay, 34, owned, { direction: "rollback", source: destination, destination: source }), ORDER, ORDER],
  ];
  const sequence = relay.sequence();
  for (const [name, send, expected, lied] of requests) {
    assertRefused(await send(), ...expected, name);
    const { state } = relay.daemons["host-a"];
    state.intercept = (call, res) => {
      if (!["observe", "prepare"].includes(call.step)) return false;
      answer(res, 200, { ok: true, data: { effect_id: call.effect, nonce: call.binding.nonce, state: "observed", handover_stage: "reversible", children: [], runtimes: [], predecessor_deleted: source, predecessor_resumes: [],
        ...(call.op === "parent" ? { lifecycle_enforced: false } : call.body.request && (call.body.request as Json).direction === "forward" ? { messages: [], remaining_unread: 0, other_incarnation_unread: 0 } : {}) } });
      return true;
    };
    assertRefused(await send(), ...lied, `${name} from a host that sends the proof anyway`);
    state.intercept = null;
  }
  assert.equal(relay.sequence(), sequence, "nothing was recorded");
  assertOpen(relay);
});

test("a preview shows what the final pass will find, and ends nothing", async t => {
  const { relay } = await deleted(t);
  const left = orphan(relay);
  const sequence = relay.sequence();
  const reply = await final(relay, 20, { apply: false });
  assert.deepEqual([summary(reply), data(reply).applied, relay.sequence()], [[false, 0, 0, [listed(left)], null], false, sequence]);
  assertOpen(relay);
});

test("a child that still names the predecessor does not stop the end, and the answer keeps it", async t => {
  const { relay } = await deleted(t);
  const left = orphan(relay);
  left.revision = "18446744073709551614";
  const expected = [false, 0, 0, [listed(left)], null];
  const first = await final(relay, 20);
  assert.deepEqual(summary(first), expected);
  assert.equal(released(relay).length, 4);
  assert.deepEqual(targets(relay)[0]!.children, [{ child: left.identity, runtime_generation: MAX_U64, if_revision: "18446744073709551614" }]);
  const sequence = relay.sequence();
  // The operator moves the child, and the host forgets it. The old answer stays.
  Object.assign(left, { parent: destination, revision: "18446744073709551615" });
  for (const again of [false, true]) {
    if (again) await relay.restart();
    forget(relay);
    const reply = await final(relay, 20);
    assert.deepEqual([reply.status, reply.body, calls(relay), relay.sequence()], [200, first.body, [], sequence]);
    assert.deepEqual([relay.audit().at(-1)!.from_journal, relay.audit().at(-1)!.scan], [true, null]);
  }
});

test("a failed scan does not stop the end either, and the answer keeps its error", async t => {
  for (const [name, prepare, machine, cause] of [
    ["an offline host", (relay: Relay) => offline(relay, "host-d", ({ body }) => body.scan === true), "host-d", "unreachable"],
    ["more children than the limit", (relay: Relay) => { for (const [index, host] of ["host-b", "host-c"].entries()) for (let count = 0; count < 512 + index; count += 1) relay.daemons[host as Machine].state.children.push({ identity: session(host, `child-${count}`), parent: source, revision: "1", generation: "1", moves: [] }); }, AUTHORITY, "incomplete-scan"],
  ] as const) await t.test(name, async t => {
    const { relay } = await deleted(t);
    prepare(relay);
    const first = await final(relay, 20);
    assert.deepEqual(summary(first), [false, 0, 0, null, scanError(machine, cause)]);
    assert.deepEqual([released(relay).length, targets(relay)], [4, [{ kind: "close", reason: "predecessor-deleted", children: null, scan_error: scanError(machine, cause) }]]);
    online(relay, "host-d");
    await relay.restart();
    forget(relay);
    assert.deepEqual([(await final(relay, 20)).body, calls(relay)], [first.body, []]);
  });
});

test("a scan that says more than missing evidence refuses the request", async t => {
  const { relay } = await deleted(t);
  relay.daemons["host-c"].state.intercept = (call, res) => call.body.scan === true && (void refusal(401, "coordination-unauthorized")(call, res, {}), true);
  assertRefused(await final(relay, 20), ...OPEN);
  assert.equal(relay.audit().at(-1)!.refused, "coordination-unauthorized");
  assertOpen(relay);
});

test("the largest list of children survives a restart", async t => {
  const { relay } = await deleted(t);
  const names = Array.from({ length: 1024 }, (_, index) => `${String(index).padStart(4, "0")}${"c".repeat(124)}`);
  for (const [index, name] of names.entries()) {
    const machine = (["host-a", "host-b", "host-c", "host-d"] as const)[index % 4]!;
    const identity = { ...session(machine, name), session_created_at: "2027-01-02T03:04:05.123456789012345678+08:00", session_incarnation: `${"i".repeat(128)}` };
    relay.claim("owner-1", identity);
    relay.daemons[machine].state.children.push({ identity, parent: source, revision: "18446744073709551614", generation: MAX_U64, moves: [] });
  }
  const first = await final(relay, 20);
  const { complete, children } = data(first);
  assert.deepEqual([first.status, complete, (children as Json[]).length, released(relay).length], [200, false, 1024, 4]);
  await relay.restart();
  forget(relay);
  const again = await final(relay, 20);
  assert.equal(again.text, first.text);
  assert.deepEqual(calls(relay), []);
});

test("an end that was given up does not pass its scan on", async t => {
  for (const request of [20, 21]) await t.test(`under ${request === 20 ? "the same key" : "a new key"}`, async t => {
    const { relay } = await deleted(t);
    const left = orphan(relay);
    relay.daemons["host-d"].state.intercept = (call, res) => closing(call) && call.step === "prepare" && (void refusal(409, "handover-order-invalid")(call, res, {}), true);
    assertRefused(await final(relay, 20), ...OPEN);
    assert.equal(relay.audit().at(-1)!.refused, "handover-order-invalid");
    assert.deepEqual([decisions(relay), released(relay)], [["abort"], []]);
    online(relay, "host-d");
    relay.daemons["host-d"].state.children.splice(relay.daemons["host-d"].state.children.indexOf(left), 1);
    assert.deepEqual(summary(await final(relay, request)), [true, 0, 0, [], null]);
    assert.deepEqual([decisions(relay), targets(relay).map(({ children }) => (children as Json[]).length)], [["abort", "commit"], [1, 0]]);
  });
});

test("an interrupted end continues with the same request", async t => {
  let recorded = 0;
  for (let left = 0; left === 0 || left < recorded; left += 1) await t.test(`after ${left || "all"} records`, async t => {
    const { relay } = await deleted(t);
    const child = orphan(relay);
    const before = relay.sequence()!;
    const records = stopAfter(t, relay);
    records.left = left || Infinity;
    await final(relay, 20);
    if (left === 0) recorded = relay.sequence()! - before;
    records.left = Infinity;
    await relay.restart();
    assert.deepEqual(summary(await final(relay, 20)), [false, 0, 0, [listed(child)], null]);
    assert.deepEqual([decisions(relay).filter(result => result === "commit").length, decisions(relay).at(-1), released(relay).length, kinds(relay, "handover-closed").length], [1, "commit", 4, 1]);
  });
  assert.ok(recorded > 8, "the end was interrupted at each of its records");
});

test("a request that moved its messages before the deletion keeps them in its answer", async t => {
  const relay = await handoverRelay(t);
  relay.daemons["host-d"].state.children.length = 0;
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  Object.assign(relay.daemons["host-a"].state, { messages: [mailRow(100)], remaining: 1 });
  const before = data(await final(relay, 2));
  assert.deepEqual([before.complete, (before.messages as Json[]).length, closes(relay).length], [true, 1, 0], "a complete pass alone ends nothing");
  relay.remove();
  const first = await final(relay, 2);
  assert.deepEqual([data(first).complete, data(first).messages, closes(relay).length], [true, before.messages, 1]);
  forget(relay);
  assert.deepEqual([(await final(relay, 2)).body, calls(relay)], [first.body, []]);
});

test("a message that never moved keeps the last answer incomplete, also when it is repeated", async t => {
  const { relay } = await moved(t);
  Object.assign(relay.daemons["host-a"].state, { messages: [mailRow(101)], remaining: 1 });
  relay.daemons["host-b"].state.intercept = (call, res) => call.step === "prepare" && call.body.delivery !== undefined && (void refusal(409, "quota-exceeded")(call, res, {}), true);
  const rows = (reply: Awaited<ReturnType<typeof final>>) => (data(reply).messages as Json[]).map(({ state, reason }) => [state, reason]);
  assert.deepEqual(rows(await final(relay, 20)), [["rejected", "quota-exceeded"]]);
  relay.daemons["host-b"].state.intercept = null;
  // The message has expired, so the predecessor can be deleted.
  relay.remove();
  for (const from of ["the hosts", "the journal"]) {
    const reply = await final(relay, 20);
    assert.deepEqual([rows(reply), summary(reply)], [[["rejected", "quota-exceeded"]], [false, 0, 0, [], null]], from);
    assert.equal(released(relay).length, 4);
  }
  assert.equal(relay.audit().at(-1)!.from_journal, true);
});

test("an earlier request gets its own rows after the end, and never the scan of another one", async t => {
  const { relay, owned } = await moved(t);
  const checked = data(await final(relay, 15));
  assert.equal(checked.complete, true);
  relay.remove();
  orphan(relay);
  assert.equal(data(await final(relay, 20)).complete, false);
  const sequence = relay.sequence();
  forget(relay);
  const early = data(await forward(relay, 2));
  assert.deepEqual([(early.messages as Json[]).map(({ state }) => state), early.final, early.complete, early.remaining_unread, early.children, early.scan_error], [["delivered"], false, false, 0, null, null]);
  assert.deepEqual(summary(await final(relay, 15)), UNRECORDED, "it was complete before the deletion, and the scan of the other request found a child");
  assert.deepEqual([calls(relay), relay.audit().slice(-2).map(({ from_journal }) => from_journal)], [[], [true, true]]);
  const change = data(await relay.send("parent", relay.parent({ request_id: id(10), child: owned.identity, runtime_generation: u64(owned.generation), if_revision: 7 })));
  assert.deepEqual(change.lineage, decode(encode(lineage(owned))));
  assert.deepEqual([calls(relay), relay.sequence(), relay.audit().at(-1)!.from_journal], [["host-d inspect"], sequence, true]);
  offline(relay, "host-d");
  assertRefused(await relay.send("parent", relay.parent({ request_id: id(10), child: owned.identity, runtime_generation: u64(owned.generation), if_revision: 7 })), ...unavailable("host-d", "unreachable"));
});

test("a request whose end was given up has no scan result after another one ended the handover", async t => {
  const { relay } = await deleted(t);
  const left = orphan(relay);
  relay.daemons["host-d"].state.intercept = (call, res) => closing(call) && call.step === "prepare" && (void refusal(409, "handover-order-invalid")(call, res, {}), true);
  assertRefused(await final(relay, 20), ...OPEN);
  online(relay, "host-d");
  assert.deepEqual(summary(await final(relay, 21)), [false, 0, 0, [listed(left)], null]);
  forget(relay);
  assert.deepEqual([summary(await final(relay, 20)), calls(relay)], [UNRECORDED, []]);
  assert.deepEqual([summary(await final(relay, 21)), calls(relay)], [[false, 0, 0, [listed(left)], null], []]);
});

test("the ended handover takes no other request", async t => {
  const { relay, owned } = await moved(t, { stage: "reversible" });
  relay.daemons["host-d"].state.intercept = (call, res) => call.step === "prepare" && (void refusal(403, "handover-lifecycle-denied")(call, res, {}), true);
  const other = orphan(relay);
  assert.equal((await give(relay, 11, other)).status, 403);
  online(relay, "host-d");
  const records = stopAfter(t, relay);
  records.left = 1;
  await forward(relay, 12);
  records.left = Infinity;
  assert.equal(events(relay).at(-1)!.kind, "request-bound");
  await relay.restart();
  relay.remove();
  assert.equal(data(await final(relay, 20)).complete, false);
  const sequence = relay.sequence();
  forget(relay);
  const next = session("host-d", "next");
  relay.claim("owner-1", next);
  const back = { direction: "rollback", source: destination, destination: source };
  const cases: [string, () => ReturnType<typeof forward>, readonly [number, string, unknown]][] = [
    ["a new final pass", () => final(relay, 40), ORDER],
    ["a new transfer", () => forward(relay, 40), ORDER],
    ["a preview", () => final(relay, 40, { apply: false }), ORDER],
    ["a new child", () => give(relay, 40, other), ORDER],
    ["a child whose move was given up", () => give(relay, 11, other), ORDER],
    ["a request without a batch", () => forward(relay, 12), ORDER],
    ["a rollback", () => forward(relay, 40, back), FORBIDDEN],
    ["the return of a child", () => give(relay, 40, owned, back), FORBIDDEN],
    ["the recorded key with other inputs", () => forward(relay, 20), CONFLICT],
    ["the key of a transfer as a final pass", () => final(relay, 2), CONFLICT],
    ["the key of a child with another revision", () => give(relay, 10, owned), CONFLICT],
    ["the recorded key as a preview", () => final(relay, 20, { apply: false }), ORDER],
  ];
  for (const [name, send, expected] of cases) assertRefused(await send(), ...expected, name);
  assertRefused(await final(relay, 20, {}, { caller: next, token: "origin-host-d" }), 403, "coordinator-not-current", {}, "another session");
  relay.designate(next);
  for (const [name, send] of [["the end", final], ["an earlier transfer", forward]] as const) for (const request of [20, 2])
    assertRefused(await send(relay, request, {}, { caller: next, token: "origin-host-d" }), ...CONFLICT, `${name} for a new coordinator`);
  assertRefused(await relay.send("parent", relay.parent({ request_id: id(10), child: owned.identity, runtime_generation: u64(owned.generation), if_revision: 7 }), { caller: next, token: "origin-host-d" }), ...CONFLICT, "a child for a new coordinator");
  assertRefused(await final(relay, 20), 403, "coordinator-not-current", {}, "the former coordinator");
  assert.deepEqual([calls(relay), relay.sequence()], [[], sequence]);
});

test("the deletion must still be proved when a host reserves the end", async t => {
  const { relay } = await deleted(t);
  says(relay, ({ predecessor_deleted: _proof, ...value }) => value, closing);
  assertRefused(await final(relay, 20), ...NO_PROOF);
  assert.deepEqual([decisions(relay), released(relay)], [["abort"], []]);
  says(relay, ({ predecessor_deleted, ...value }) => ({ ...value, runtimes: [...value.runtimes as Json[],
    { identity: predecessor_deleted, runtime_generation: u64("4"), role: "domain-coordinator", lifecycle_managed: null, display_revision: 0, stopped: true, ready: false }] }), closing);
  assertRefused(await final(relay, 21), ...NO_PROOF, "a predecessor that is back");
  assert.deepEqual([decisions(relay), released(relay)], [["abort", "abort"], []]);
});
