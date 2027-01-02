// A handover goes on after its successor started again, if the whole chain of resumes is proved.
import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { id } from "./support/handoverFixture.ts";
import { events, kinds } from "./support/handoverJournal.ts";
import {
  answer, assertRefused, destination, handoverRelay, LAST_REVISION, mailRow, MAX_U64, PEER_TEXT, session, source, u64, type Outcome, type Relay,
} from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
type Identity = typeof destination;
const ENDPOINTS = { predecessor: "host-a", successor: "host-b" } as const;
type Endpoint = keyof typeof ENDPOINTS;
const unavailable = (machine: string, cause: string) => [503, "handover-evidence-unavailable", { machine, cause }] as const;
const FAILED = "Rollback requires the same successor to launch and stop again. If it cannot start, see ‘Reactivate the predecessor without rollback’ in the session lifecycle runbook.";
const LOST = "Launch evidence is missing. Both sessions remain locked. Nothing was deleted. Manual reactivation is unavailable.";

const apply = (relay: Relay, request: number, to: Identity = destination, overrides: Json = {}) =>
  relay.send("transfer", relay.transfer({ apply: true, request_id: id(request), destination: to, ...overrides }));
const states = (body: Json) => ((body.data as Json).messages as Json[]).map(row => row.state);
const message = ({ body }: { body: Json }) => (body.error as Json).message;
function offer(relay: Relay, ...rows: number[]): void {
  Object.assign(relay.daemons["host-a"].state, { messages: rows.map(row => mailRow(row)), remaining: rows.length });
}
/** What a host says about its endpoint, apart from the chain. */
const attest = (relay: Relay, endpoint: Endpoint, change: Json): void => {
  relay.daemons[ENDPOINTS[endpoint]].state.behavior = (_call, _res, data) => ({ ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, ...change })) });
};
/** A handover whose pair is held and whose first message has moved. Both endpoints can still start again. */
async function bound(t: TestContext): Promise<Relay> {
  const relay = await handoverRelay(t);
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  offer(relay, 100);
  assert.deepEqual(states((await apply(relay, 2)).body), ["delivered"]);
  return relay;
}
const generation = (relay: Relay) => relay.endpoints.successor.record.runtime_generation;

test("a new key that names the restarted successor continues the handover, and only its first change records the restart", async t => {
  const relay = await bound(t);
  const first = relay.resume("successor");
  offer(relay, 101);
  assertRefused(await apply(relay, 2), 403, "handover-owner-mismatch", {}, "the earlier launch has no grant");
  const sequence = relay.sequence();
  assertRefused(await apply(relay, 2, first), 409, "handover-binding-conflict", {}, "the earlier key names the earlier launch");
  const preview = await relay.send("transfer", relay.transfer({ destination: first, final: true }));
  assert.deepEqual([preview.status, states(preview.body)], [200, ["eligible"]], preview.text);
  assert.equal(relay.sequence(), sequence, "a refusal and a preview record nothing");

  assert.deepEqual(states((await apply(relay, 3, first)).body), ["delivered"]);
  const step = { from: { identity: destination, runtime_generation: "4" }, to: { identity: first, runtime_generation: "5" }, outcome: "resumed", restored: null, launch_state: null };
  assert.deepEqual(kinds(relay, "endpoint-resumed").map(event => event.payload), [{ endpoint: "successor", position: 1, ...step }]);
  const recorded = events(relay).filter(event => event.sequence > sequence!).map(event => event.kind);
  assert.deepEqual(recorded.slice(0, 3), ["endpoint-resumed", "request-bound", "batch-recorded"]);
  assert.deepEqual(kinds(relay, "effect-opened").map(event => (event.payload as Json).destination).at(-1), { identity: first, runtime_generation: "5" });
  assert.equal(kinds(relay, "effect-opened").filter(event => ((event.payload as Json).target as Json).kind === "pair").length, 1, "the pair stays held");
  const done = relay.sequence();
  await relay.restart();
  assert.deepEqual(states((await apply(relay, 3, first)).body), ["delivered"]);
  assert.equal(relay.sequence(), done, "a repeat changes nothing");

  // A parent change can be the first change after the next restart.
  const second = relay.resume("successor");
  const moved = await relay.send("parent", relay.parent({ request_id: id(4), destination: second }));
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual(((moved.body.data as Json).lineage as Json).parent, second);
  assert.deepEqual(kinds(relay, "endpoint-resumed").map(event => [(event.payload as Json).position, ((event.payload as Json).to as Json).runtime_generation]), [[1, "5"], [2, "6"]]);
  const final = await apply(relay, 5, second, { final: true });
  assert.deepEqual([(final.body.data as Json).complete, (final.body.data as Json).children], [true, []], final.text);
});

test("a message that reached an earlier launch of the successor keeps its receipt", async t => {
  const relay = await bound(t);
  const first = relay.resume("successor");
  const row = (incarnation: string) => mailRow(100, { state: "delivered", destination_message_id: id(91), reason: "already-forwarded", receipt: {
    schema_version: "agent-session.remote-delivery.v1", message_id: id(91), state: "delivered", persisted_at_epoch: 1_800_000_000,
    recipient: { machine: "host-b", session_id: "successor", session_incarnation: incarnation },
  } });
  relay.daemons["host-a"].state.messages = [row("successor-launch")];
  assert.equal((await relay.send("transfer", relay.transfer({ destination: first }))).status, 200);
  assert.equal((await apply(relay, 3, first)).status, 200);
  relay.daemons["host-a"].state.messages = [row("another-launch")];
  assertRefused(await relay.send("transfer", relay.transfer({ destination: first })), ...unavailable("host-a", "missing-evidence"));
  assertRefused(await apply(relay, 4, first), ...unavailable("host-a", "missing-evidence"));

  const second = relay.resume("successor");
  for (const [index, launch] of [destination, first].entries()) {
    relay.daemons["host-a"].state.messages = [row(launch.session_incarnation)];
    const reply = await apply(relay, 5 + index, second);
    assert.equal(reply.status, 200, reply.text);
  }
});

test("a restart before the handover is bound proves nothing", async t => {
  const relay = await handoverRelay(t);
  relay.startAt("successor", "4");
  offer(relay, 100);
  const step = { from: launch("earlier"), from_generation: 3, to: destination, to_generation: 4, outcome: "resumed" };
  relay.daemons["host-b"].state.behavior = (_call, _res, data) => ({ ...data, successor_resumes: [step] });
  for (const applied of [false, true]) {
    assertRefused(await relay.send("transfer", relay.transfer({ apply: applied, request_id: id(2) })), ...unavailable("host-b", "missing-evidence"));
  }
  assert.equal(events(relay).filter(event => event.handover_id !== null).length, 0, "no handover was recorded");
});

test("every outcome moves the record and the broker as the contract says", async t => {
  const chains: readonly (readonly Outcome[])[] = [
    ["failed-record-only", "failed-record-only", "resumed"],
    ["failed-restored", "failed-record-only", "resumed"],
    ["failed-kept", "resumed", "failed-record-only", "resumed"],
    ["failed-record-only", "failed-kept", "failed-record-only", "failed-restored", "resumed"],
  ];
  for (const outcomes of chains) await t.test(outcomes.join(", "), async t => {
    const relay = await bound(t);
    let tip = destination;
    for (const outcome of outcomes) tip = relay.resume("successor", outcome);
    offer(relay, 101);
    const reply = await apply(relay, 3, tip);
    assert.deepEqual([reply.status, reply.status === 200 && states(reply.body)], [200, ["delivered"]], reply.text);
    assert.deepEqual(kinds(relay, "endpoint-resumed").map(event => (event.payload as Json).outcome), outcomes);
  });
});

test("a generation near the largest integer stays exact, and one above it is refused", async t => {
  const relay = await handoverRelay(t);
  relay.startAt("successor", (BigInt(MAX_U64) - 1n).toString());
  assert.equal((await apply(relay, 2)).status, 200);
  const last = relay.resume("successor");
  assert.equal((await apply(relay, 3, last)).status, 200);
  assert.equal(((kinds(relay, "endpoint-resumed")[0]!.payload as Json).to as Json).runtime_generation, MAX_U64);
  const beyond = relay.resume("successor");
  const sequence = relay.sequence();
  assertRefused(await apply(relay, 4, beyond), ...unavailable("host-b", "stage-mismatch"), "its runtime has no valid generation");
  relay.daemons["host-b"].state.behavior = (_call, _res, data) => ({ ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, runtime_generation: 1 })) });
  assertRefused(await apply(relay, 4, beyond), ...unavailable("host-b", "missing-evidence"), "its chain has no valid generation");
  assert.equal(relay.sequence(), sequence);
});

test("a skipped generation is found where a number is no longer exact", async t => {
  const relay = await handoverRelay(t);
  relay.startAt("successor", (BigInt(MAX_U64) - 3n).toString());
  assert.equal((await apply(relay, 2)).status, 200);
  const tip = relay.resume("successor");
  const skipped = u64((BigInt(MAX_U64) - 1n).toString());
  relay.daemons["host-b"].state.behavior = (_call, _res, data) => ({ ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, runtime_generation: skipped })),
    successor_resumes: at(0, { to_generation: skipped })(data.successor_resumes as Steps) });
  assertRefused(await apply(relay, 3, tip), 409, "session-incarnation-conflict", {});
  assert.equal(relay.audit().at(-1)!.failure, "resume-chain-invalid");
  relay.daemons["host-b"].state.behavior = null;
  assert.equal((await apply(relay, 3, tip)).status, 200);
});

/** Changes of a proved chain: two failures and a resume after one recorded resume. */
type Steps = Json[];
const at = (index: number, change: Json) => (steps: Steps) => steps.map((step, position) => position === index ? { ...step, ...change } : step);
const without = (index: number, member: string) => (steps: Steps) => steps.map((step, position) => position === index ? Object.fromEntries(Object.entries(step).filter(([key]) => key !== member)) : step);
const launch = (name: string): Identity => ({ ...destination, session_incarnation: name });
const CONFLICTS: readonly [string, (steps: Steps) => Steps][] = [
  ["a missing recorded resume", steps => steps.slice(1)],
  ["a shorter chain than the recorded one", () => []],
  ["a gap", steps => steps.filter((_step, index) => index !== 2)],
  ["another order", steps => [steps[0]!, steps[2]!, steps[1]!, steps[3]!]],
  ["a recorded resume twice", steps => [steps[0]!, ...steps]],
  ["a fork of the recorded resume", at(0, { to: launch("fork") })],
  ["another outcome of the recorded resume", at(0, { outcome: "failed-kept" })],
  ["another broker before a resume", at(1, { from: launch("other") })],
  ["another broker generation before a resume", at(1, { from_generation: 6 })],
  ["a generation that stays", at(3, { to_generation: 6 })],
  ["a generation that skips one", at(3, { to_generation: 8 })],
  ["a reused launch", at(3, { to: launch("successor-launch-2") })],
  ["the launch that was bound", at(3, { to: destination })],
  ["a new session under the same name", at(3, { to: { ...launch("successor-launch-5"), session_created_at: "2027-01-02T03:04:06Z" } })],
  ["another session", at(3, { to: { ...launch("successor-launch-5"), session_id: "other" } })],
  ["another machine", at(3, { to: { ...launch("successor-launch-5"), machine: "host-c" } })],
  ["a false restoration", at(2, { restored: { identity: launch("successor-launch-2"), runtime_generation: 5 } })],
  ["a restoration at another generation", at(2, { restored: { identity: launch("successor-launch-3"), runtime_generation: 5 } })],
];
const UNPROVED: readonly [string, (steps: Steps) => Steps][] = [
  ["no restored record", without(2, "restored")],
  ["a restored record after a success", at(3, { restored: { identity: destination, runtime_generation: 4 } })],
  ["no launch state", without(1, "launch_state")],
  ["an unknown launch state", at(1, { launch_state: "running" })],
  ["a launch state after a success", at(3, { launch_state: "stopped" })],
  ["an unknown outcome", at(3, { outcome: "pending" })],
  ["a claimed mail carry", at(1, { carries: [{ message_id: id(91) }] })],
  ["no generation", without(3, "to_generation")],
  ["text instead of a resume", steps => [...steps.slice(0, 3), PEER_TEXT as unknown as Json]],
];

/** The successor has one recorded resume, then a failure that kept only the record, one that restored it, and a resume. */
async function resumed(t: TestContext): Promise<{ relay: Relay; tip: Identity }> {
  const relay = await bound(t);
  offer(relay);
  assert.equal((await apply(relay, 3, relay.resume("successor"))).status, 200);
  relay.resume("successor", "failed-record-only");
  relay.resume("successor", "failed-restored");
  const tip = relay.resume("successor");
  assert.equal(generation(relay), "7");
  offer(relay, 101);
  return { relay, tip };
}

for (const step of ["observe", "prepare"] as const) {
  test(`a chain that is not proved changes nothing on ${step}`, async t => {
    for (const [cases, refused, failure] of [
      [CONFLICTS, [409, "session-incarnation-conflict", {}], "resume-chain-invalid"], [UNPROVED, unavailable("host-b", "missing-evidence"), null],
    ] as const) for (const [name, change] of cases) await t.test(name, async t => {
      const { relay, tip } = await resumed(t);
      const sequence = relay.sequence();
      relay.daemons["host-b"].state.behavior = (call, _res, data) => call.step === step ? { ...data, successor_resumes: change(data.successor_resumes as Steps) } : data;
      const reply = await apply(relay, 4, tip);
      assertRefused(reply, refused[0], refused[1], refused[2]);
      const record = relay.audit().at(-1)!;
      assert.deepEqual([record.machine, record.failure], ["host-b", failure]);
      assert.equal(message(reply) === "A session of the handover runs under another identity.", false, "it does not look like an ordinary restart");
      assert.equal(relay.daemons["host-b"].inbox.size, 1);
      if (step === "observe") assert.equal(relay.sequence(), sequence);
      relay.daemons["host-b"].state.behavior = null;
      assert.deepEqual(states((await apply(relay, 4, tip)).body), ["delivered"], "the true chain is still accepted");
    });
  });
}

test("a successor whose last start failed is no endpoint, and the caller gets the fixed guidance", async t => {
  // A start that failed leaves the session stopped. The chain still decides what the caller learns.
  for (const outcome of ["failed-kept", "failed-restored", "failed-record-only"] as const) for (const stopped of [false, true]) {
    const relay = await bound(t);
    const tip = relay.resume("successor", outcome);
    attest(relay, "successor", { stopped, ready: !stopped });
    const sequence = relay.sequence();
    const replies = [await apply(relay, 3, tip), await relay.send("transfer", relay.transfer({ destination: tip })), await relay.send("parent", relay.parent({ request_id: id(4), destination: tip }))];
    for (const reply of replies) {
      assertRefused(reply, 409, "session-incarnation-conflict", {}, outcome);
      assert.equal(message(reply), FAILED, outcome);
    }
    assert.deepEqual(relay.audit().slice(-3).map(({ machine, failure }) => [machine, failure]), Array(3).fill(["host-b", "resume-failed"]));
    assert.equal(relay.sequence(), sequence);
  }
});

test("a start that a host reports only on prepare still decides what the caller learns", async t => {
  const extra = { "failed-kept": {}, "failed-restored": { restored: { identity: destination, runtime_generation: 4 } }, "failed-record-only": { launch_state: "never-launched" }, resumed: {} };
  for (const [endpoint, outcome, state, text, failure] of [
    ...(["failed-kept", "failed-restored", "failed-record-only"] as const).map(outcome => ["successor", outcome, { stopped: true, ready: false }, FAILED, "resume-failed"] as const),
    ["predecessor", "resumed", { stopped: false, ready: true }, "A session of the handover runs under another identity.", null],
  ] as const) {
    const relay = await bound(t);
    offer(relay, 101);
    const from = { predecessor: source, successor: destination }[endpoint];
    const step = { from, from_generation: 4, to: { ...from, session_incarnation: "launch-2" }, to_generation: 5, outcome, ...extra[outcome] };
    const host = relay.daemons[ENDPOINTS[endpoint]];
    host.state.behavior = (call, _res, data) => call.step !== "prepare" ? data
      : { ...data, [`${endpoint}_resumes`]: [step], runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, ...state })) };
    const reply = await apply(relay, 3);
    assertRefused(reply, 409, "session-incarnation-conflict", {}, outcome);
    assert.equal(message(reply), text, outcome);
    assert.deepEqual([relay.audit().at(-1)!.machine, relay.audit().at(-1)!.failure], [ENDPOINTS[endpoint], failure]);
    assert.equal(relay.daemons["host-b"].inbox.size, 1, "nothing has moved");
  }
});

test("a successor with a whole chain that is only not ready stays unavailable", async t => {
  const relay = await bound(t);
  const tip = relay.resume("successor");
  for (const change of [{ stopped: true, ready: false }, { ready: false }]) {
    attest(relay, "successor", change);
    for (const applied of [false, true]) assertRefused(await apply(relay, 3, tip, { apply: applied }), 503, "coordination-unavailable");
  }
});

test("a chain that ends at another launch than the running one is refused", async t => {
  const relay = await bound(t);
  const tip = relay.resume("successor");
  const { state } = relay.daemons["host-b"];
  for (const [name, change] of [
    ["a generation above the chain", (data: Json) => ({ ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, runtime_generation: 6 })) })],
    ["a launch without its resume", (data: Json) => ({ ...data, successor_resumes: [] })],
    ["another launch at the same generation", (data: Json) => ({ ...data, successor_resumes: at(0, { to: launch("successor-launch-9") })(data.successor_resumes as Steps) })],
  ] as const) {
    state.behavior = (_call, _res, data) => change(data);
    assertRefused(await apply(relay, 3, tip), 409, "session-incarnation-conflict", {}, name);
    assert.equal(relay.audit().at(-1)!.machine, "host-b");
  }
});

test("the predecessor must not have started again, and a false chain of it is told apart", async t => {
  for (const outcome of ["resumed", "failed-kept", "failed-restored", "failed-record-only"] as const) {
    const relay = await bound(t);
    const tip = relay.resume("predecessor", outcome);
    const sequence = relay.sequence();
    const attempt = () => apply(relay, 3, destination, { source: tip });
    const reply = await attempt();
    assertRefused(reply, 409, "session-incarnation-conflict", {}, outcome);
    assert.equal(message(reply), "A session of the handover runs under another identity.", outcome);
    assert.deepEqual([relay.audit().at(-1)!.machine, relay.audit().at(-1)!.failure], ["host-a", null]);
    attest(relay, "predecessor", { stopped: false, ready: true });
    assertRefused(await attempt(), 409, "session-incarnation-conflict", {}, "it is running");
    relay.daemons["host-a"].state.behavior = (_call, _res, data) => ({ ...data, predecessor_resumes: at(0, { to_generation: 9 })(data.predecessor_resumes as Steps) });
    assertRefused(await attempt(), 409, "session-incarnation-conflict", {}, outcome);
    assert.deepEqual([relay.audit().at(-1)!.machine, relay.audit().at(-1)!.failure], ["host-a", "resume-chain-invalid"]);
    assert.equal(relay.sequence(), sequence);
  }
});

test("the audit keeps the cause of a false chain after the request has moved a message", async t => {
  const relay = await bound(t);
  const sequence = relay.sequence();
  const step = { from: launch("other"), from_generation: 4, to: launch("successor-launch-2"), to_generation: 5, outcome: "resumed" };
  relay.daemons["host-b"].state.behavior = (_call, _res, data) => ({ ...data, successor_resumes: [step] });
  assertRefused(await apply(relay, 2), 409, "handover-reconcile-required", {}, "the refusal does not say that nothing has changed");
  const { machine, refused, failure } = relay.audit().at(-1)!;
  assert.deepEqual([machine, refused, failure], ["host-b", "session-incarnation-conflict", "resume-chain-invalid"]);
  assert.equal(relay.sequence(), sequence);
});

test("open work for an earlier launch ends before the new launch gets any", async t => {
  const relay = await handoverRelay(t);
  relay.startAt("successor", "4");
  offer(relay, 100);
  const { state } = relay.daemons["host-b"];
  state.behavior = (call, res, data) => { if (call.step !== "prepare") return data; res.destroy(); return undefined; };
  state.intercept = (call, res) => { if (call.step !== "inspect") return false; res.destroy(); return true; };
  assertRefused(await apply(relay, 2), ...unavailable("host-b", "unreachable"));
  const [open] = kinds(relay, "effect-opened");
  assert.equal(kinds(relay, "effect-decided").length, 0, "the pair is undecided");
  Object.assign(state, { behavior: null, intercept: null });
  const tip = relay.resume("successor");
  assert.deepEqual(states((await apply(relay, 3, tip)).body), ["delivered"]);
  const aborted = relay.daemons["host-b"].calls.find(call => call.step === "abort")!;
  assert.deepEqual([aborted.effect, (aborted.body.request as Json).destination], [open!.effect_id, destination], "the abort names the launch of that time");
  assert.deepEqual(kinds(relay, "effect-opened").map(event => ((event.payload as Json).destination as Json).runtime_generation), ["4", "5", "5"]);
});

test("the same names of another session are another pair", async t => {
  const relay = await bound(t);
  const recreated = { ...source, session_created_at: "2027-01-02T03:04:06Z", session_incarnation: "recreated" };
  relay.claim("owner-1", recreated);
  const sequence = relay.sequence();
  assertRefused(await apply(relay, 3, destination, { source: recreated }), 409, "handover-binding-conflict");
  assertRefused(await relay.send("transfer", relay.transfer({ source: recreated })), 409, "handover-binding-conflict", {}, "also in a preview");
  const other = session("host-b", "other");
  for (const identity of [source, other]) relay.claim("owner-1", identity);
  assertRefused(await relay.send("parent", relay.parent({ request_id: id(4), destination: other, if_revision: u64(LAST_REVISION) })), 409, "handover-binding-conflict");
  assert.equal(relay.sequence(), sequence);
});

test("the text about lost launch evidence comes only from the host of an endpoint", async t => {
  const relay = await bound(t);
  const lost = (text: string, cause = "missing-evidence") => (_call: unknown, res: Parameters<typeof answer>[0]) =>
    answer(res, 503, { ok: false, error: { code: "handover-evidence-unavailable", message: text, details: { machine: "host-e", cause } } });
  for (const [machine, text, cause, expected] of [
    ["host-a", LOST, "missing-evidence", LOST], ["host-b", LOST, "missing-evidence", LOST],
    ["host-c", LOST, "missing-evidence", null], ["host-b", `${LOST} `, "missing-evidence", null], ["host-b", LOST, "policy-mismatch", null],
  ] as const) {
    relay.daemons[machine].state.behavior = (_call, res) => { lost(text, cause)(null, res); return undefined; };
    const reply = await apply(relay, 3);
    assertRefused(reply, ...unavailable(machine, cause));
    assert.equal(message(reply), expected ?? "Required handover evidence is not available.", `${machine} ${cause}`);
    relay.daemons[machine].state.behavior = null;
  }
  // The same for a successor that says itself that its last start failed.
  for (const [machine, expected] of [["host-b", FAILED], ["host-a", "A session of the handover runs under another identity."]] as const) {
    relay.daemons[machine].state.behavior = (_call, res) => { answer(res, 409, { ok: false, error: { code: "session-incarnation-conflict", message: FAILED, details: {} } }); return undefined; };
    const reply = await apply(relay, 3);
    assertRefused(reply, 409, "session-incarnation-conflict");
    assert.equal(message(reply), expected, machine);
    relay.daemons[machine].state.behavior = null;
  }
});
