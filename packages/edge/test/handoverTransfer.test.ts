// The applied mail transfer over real HTTP. The fixture daemons keep a real reservation per effect.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { HandoverAudit } from "../src/handover/audit.ts";
import { HandoverEvidence } from "../src/handover/evidence.ts";
import type { HandoverEvent } from "../src/handover/events.ts";
import { id } from "./support/handoverFixture.ts";
import { fillJournal, kinds, events, stopAfter } from "./support/handoverJournal.ts";
import { answer, assertRefused, AUTHORITY, handoverRelay, holdFirst, mailRow, MACHINES, PEER_TEXT, refusal, session, source, type Machine, type Relay, type RelayOptions } from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
const unavailable = (machine: string, cause: string) => [503, "handover-evidence-unavailable", { machine, cause }] as const;

async function relayWith(t: TestContext, rows: number, options: RelayOptions = {}): Promise<Relay> {
  const relay = await handoverRelay(t, options);
  relay.daemons["host-a"].state.messages = Array.from({ length: rows }, (_, index) => mailRow(100 + index));
  relay.daemons["host-a"].state.remaining = rows;
  return relay;
}
const apply = (relay: Relay, request = 2, overrides: Json = {}) => relay.send("transfer", relay.transfer({ apply: true, request_id: id(request), ...overrides }));
const states = (body: Json) => ((body.data as Json).messages as Json[]).map(row => row.state);
const steps = (relay: Relay, machine: Machine, step: string) => relay.daemons[machine].calls.filter(call => call.step === step);

/** Every message is unread at the source or stored once at the destination, and no effect is half done. */
function assertSettled(relay: Relay, delivered: number, left = 0): void {
  assert.equal(relay.daemons["host-b"].inbox.size, delivered, "one copy of each message");
  assert.equal(relay.daemons["host-a"].state.messages.length, left);
  for (const daemon of Object.values(relay.daemons)) {
    for (const effect of daemon.effects.values()) assert.notEqual(effect.state, "prepared", `${daemon.machine} holds an open reservation`);
  }
}

for (const coordinator of ["host-a", "host-b", "host-c"] as const) {
  test(`a batch moves once with the coordinator on ${coordinator}, and a repeat changes nothing`, async t => {
    const relay = await relayWith(t, 3, { coordinator });
    const first = await apply(relay);
    assert.equal(first.status, 200, first.text);
    const data = first.body.data as Json;
    assert.deepEqual(states(first.body), ["delivered", "delivered", "delivered"]);
    assert.deepEqual([data.applied, data.final, data.complete, data.remaining_unread, data.children, data.scan_error, data.rollback_available, "state" in data],
      [true, false, false, 0, null, null, false, false]);
    assert.ok(!first.text.includes("body of") && !first.text.includes("source_revision"));
    assertSettled(relay, 3);
    const required = [...new Set(["host-a", "host-b", coordinator])].sort();
    assert.deepEqual(MACHINES.filter(machine => relay.daemons[machine].calls.length > 0), required);
    const sequence = relay.sequence();

    const again = await apply(relay);
    assert.deepEqual([again.status, again.body], [200, first.body]);
    assert.equal(relay.sequence(), sequence);
    assertSettled(relay, 3);
  });
}

test("an empty batch still holds the pair, before any row", async t => {
  const relay = await relayWith(t, 0);
  const reply = await apply(relay);
  assert.deepEqual([reply.status, states(reply.body)], [200, []]);
  assert.deepEqual(events(relay).map(event => event.kind), ["handover-bound", "request-bound", "batch-recorded", "effect-opened", "effect-reserved", "effect-decided", ...Array(3).fill("effect-settled")]);
  for (const machine of ["host-a", "host-b", "host-c"] as const) {
    assert.deepEqual(relay.daemons[machine].calls.map(call => call.step), ["observe", "prepare", "commit", "observe"]);
    assert.ok(steps(relay, machine, "prepare").every(call => !("source_message_id" in call.body) && !("delivery" in call.body)));
  }

  relay.daemons["host-a"].state.messages = [mailRow(100)];
  assert.deepEqual(states((await apply(relay)).body), [], "the batch of a request does not grow");
  assert.deepEqual(states((await apply(relay, 3)).body), ["delivered"]);
  assert.equal(kinds(relay, "effect-opened").filter(event => (event.payload as { target: Json }).target.kind === "pair").length, 1);
});

test("both endpoints on one host need one call for each step", async t => {
  const relay = await relayWith(t, 2);
  const local = session("host-a", "successor");
  relay.claim("owner-1", local);
  const reply = await apply(relay, 2, { destination: local });
  assert.deepEqual([reply.status, states(reply.body)], [200, ["delivered", "delivered"]], reply.text);
  assert.equal(relay.daemons["host-a"].inbox.size, 2);
  assert.equal(relay.daemons["host-b"].calls.length, 0);
  const reserved = kinds(relay, "effect-reserved").map(event => (event.payload as { delivery: Json | null }).delivery?.original_message_id);
  assert.deepEqual(reserved, [undefined, id(100), id(101)], "the journal has the evidence of each message");
  assert.ok(relay.daemons["host-a"].calls.every(call => !("delivery" in call.body)));

  relay.daemons["host-a"].state.messages = [mailRow(300)];
  relay.daemons["host-a"].state.delivery = value => ({ ...value, envelope: { ...value.envelope as Json, body: "text" } });
  assertRefused(await apply(relay, 3, { destination: local }), ...unavailable("host-a", "missing-evidence"), "a body that no other host needs");
});

test("a commit that answers 403 is read back and never aborted", async t => {
  const relay = await relayWith(t, 1);
  for (const machine of ["host-a", "host-b", "host-c"] as const) {
    relay.daemons[machine].state.behavior = (call, res, data) => call.step === "commit" ? refusal(403, "handover-owner-mismatch")(call, res, data) : data;
  }
  const reply = await apply(relay);
  assert.deepEqual([reply.status, states(reply.body)], [200, ["delivered"]], reply.text);
  for (const daemon of Object.values(relay.daemons)) assert.equal(daemon.calls.filter(call => call.step === "abort").length, 0);
  assertSettled(relay, 1);
});

test("an aborted pair holds nothing, and a new effect opens it", async t => {
  const relay = await relayWith(t, 1);
  relay.daemons["host-b"].state.intercept = (call, res) => { if (call.step !== "prepare") return false; answer(res, 409, { ok: false, error: { code: "lifecycle-changed", message: PEER_TEXT, details: {} } }); return true; };
  assertRefused(await apply(relay), 409, "lifecycle-changed");
  assertSettled(relay, 0, 1);
  const [aborted] = kinds(relay, "effect-opened");
  assert.equal(steps(relay, "host-a", "prepare").length, 1, "only the pair was prepared");
  assert.deepEqual(steps(relay, "host-b", "abort").map(call => call.effect), [aborted!.effect_id]);
  relay.daemons["host-b"].state.intercept = null;

  const other = session("host-b", "other-successor");
  relay.claim("owner-1", other);
  assert.equal((await apply(relay, 9, { handover_id: id(8), destination: other })).status, 200, "another handover can use the source");
  assertRefused(await apply(relay), 409, "handover-binding-conflict");
});

test("after an absent answer the abort excludes the late prepare", async t => {
  const relay = await relayWith(t, 0);
  relay.daemons["host-b"].state.intercept = (call, res) => { if (call.step !== "prepare") return false; res.destroy(); return true; };
  assertRefused(await apply(relay), ...unavailable("host-b", "unreachable"));
  const effect = kinds(relay, "effect-opened")[0]!.effect_id!;
  assert.deepEqual(relay.daemons["host-b"].calls.filter(call => call.effect === effect).map(call => call.step), ["observe", "prepare", "inspect", "abort"]);
  assert.equal(relay.daemons["host-b"].effects.get(effect)!.state, "aborted", "a late prepare finds the abort");
  relay.daemons["host-b"].state.intercept = null;
  assert.equal((await apply(relay)).status, 200);
  assert.notEqual(kinds(relay, "effect-opened")[1]!.effect_id, effect);
});

test("no abort follows a recorded commit, also when a host says that it knows nothing", async t => {
  const relay = await relayWith(t, 1);
  const { effects, state } = relay.daemons["host-b"];
  state.intercept = (call, res) => { if (call.step !== "commit") return false; effects.delete(call.effect); res.destroy(); return true; };
  assertRefused(await apply(relay), ...unavailable("host-b", "missing-evidence"));
  state.intercept = null;
  assertRefused(await apply(relay), ...unavailable("host-b", "missing-evidence"));
  assert.equal(steps(relay, "host-b", "abort").length, 0);
  assert.equal(relay.daemons["host-a"].state.messages.length, 1);
});

test("an unreachable host leaves the question open, and the same request continues with the same effect", async t => {
  const relay = await relayWith(t, 1);
  const { state } = relay.daemons["host-b"];
  state.intercept = (call, res) => { if (call.step === "observe") return false; res.destroy(); return true; };
  assertRefused(await apply(relay), ...unavailable("host-b", "unreachable"));
  assert.equal(kinds(relay, "effect-decided").length, 0, "a missing answer is not an abort");
  const [pair] = kinds(relay, "effect-opened");
  state.intercept = null;
  const reply = await apply(relay);
  assert.deepEqual(states(reply.body), ["delivered"], reply.text);
  assert.equal(kinds(relay, "effect-opened").filter(event => (event.payload as { target: Json }).target.kind === "pair")[0]!.effect_id, pair!.effect_id);
  assertSettled(relay, 1);
});

const REFUSALS = [[403, "handover-owner-mismatch"], [403, "handover-role-invalid"], [409, "session-incarnation-conflict"]] as const;

test("a host that refuses to say what it holds never makes an open step look like a refused one", async t => {
  for (const [status, code] of REFUSALS) {
    const relay = await relayWith(t, 1);
    const { state } = relay.daemons["host-b"];
    // The host does the step, and from then on it refuses every call about an effect.
    const refuseFrom = (step: string): void => {
      let reached = false;
      state.behavior = (call, res, data) => call.step === "observe" || !(reached ||= call.step === step) ? data : refusal(status, code)(call, res, data);
    };
    /** The host refuses only these steps, and does none of them. */
    const refuseSteps = (...steps: string[]): void => {
      state.intercept = (call, res) => { if (!steps.includes(call.step)) return false; void refusal(status, code)(call, res, {}); return true; };
    };
    const assertOpen = async (request: number, name: string): Promise<void> => {
      assertRefused(await apply(relay, request), 409, "handover-reconcile-required", {}, `${code}: ${name}`);
      const { machine, refused } = relay.audit().at(-1)!;
      assert.deepEqual([machine, refused], ["host-b", code], `${name}: the audit names the host and its code`);
    };
    const assertDelivered = async (request: number): Promise<void> => {
      state.behavior = null;
      assert.deepEqual(states((await apply(relay, request)).body), ["delivered"]);
    };

    refuseFrom("prepare");
    for (const name of ["the reservation of the pair", "a repeat that cannot give it up"]) await assertOpen(2, name);
    assert.deepEqual([kinds(relay, "effect-opened").length, kinds(relay, "effect-decided").length], [1, 0], "the open question is not decided");
    state.behavior = refusal(status, code);
    await assertOpen(2, "the look before the pair continues");
    state.behavior = null;
    refuseSteps("prepare");
    assertRefused(await apply(relay, 2), status, code, {}, "a pair that is given up on every host");
    assert.deepEqual(kinds(relay, "effect-decided").map(event => (event.payload as Json).result), ["abort"]);
    state.intercept = null;
    await assertDelivered(2);

    relay.daemons["host-a"].state.messages = [mailRow(101)];
    refuseFrom("prepare");
    await assertOpen(3, "the reservation of a message");
    await assertDelivered(3);

    relay.daemons["host-a"].state.messages = [mailRow(102)];
    refuseFrom("commit");
    assert.deepEqual(states((await apply(relay, 4)).body), ["delivery-unknown"]);
    await assertOpen(4, "a stored copy");
    await assertDelivered(4);

    // Here the host answers the question, but refuses the decision itself.
    relay.daemons["host-a"].state.messages = [mailRow(103)];
    refuseSteps("commit");
    assert.deepEqual(states((await apply(relay, 5)).body), ["delivery-unknown"]);
    await assertOpen(5, "a refused commit");
    state.intercept = null;
    await assertDelivered(5);

    relay.daemons["host-a"].state.messages = [mailRow(104)];
    refuseSteps("prepare", "abort");
    assertRefused(await apply(relay, 6), status, code, {}, "nothing has moved");
    await assertOpen(6, "a refused abort");
    state.intercept = null;
    await assertDelivered(6);
    assertSettled(relay, 5);
  }
});

test("a refusal after a message has moved never looks like a refused batch", async t => {
  for (const [status, code] of REFUSALS) {
    const relay = await relayWith(t, 2);
    const { state, inbox } = relay.daemons["host-b"];
    const refuseAll = refusal(status, code);
    const assertOpen = async (name: string): Promise<void> => {
      assertRefused(await apply(relay), 409, "handover-reconcile-required", {}, `${code}: ${name}`);
      assert.equal(relay.audit().at(-1)!.machine, "host-b", `${name}: the audit names the host`);
    };
    state.behavior = (call, res, data) => inbox.size > 0 && call.step === "observe" ? refuseAll(call, res, data) : data;
    await assertOpen("the last look");
    assertSettled(relay, 1, 1);
    await assertOpen("the look of a repeat");
    state.behavior = (call, res, data) => call.step === "prepare" ? refuseAll(call, res, data) : data;
    await assertOpen("the next reservation of a repeat");
    state.behavior = null;
    assert.deepEqual(states((await apply(relay)).body), ["delivered", "delivered"]);
    state.behavior = refuseAll;
    await assertOpen("a repeat of the finished batch");
    assertRefused(await apply(relay, 3), status, code, {}, "a request that has moved nothing");
    assertSettled(relay, 2);
  }
});

test("a late copy of a request that another edge has finished never looks like a refused one", async t => {
  for (const rows of [0, 2]) for (const [status, code] of REFUSALS) {
    const relay = await relayWith(t, rows);
    const other = await relay.second();
    const name = `${rows} messages, ${code}`;
    const late = holdFirst(relay.daemons["host-b"], "observe");
    const first = apply(relay);
    await late.reached;
    assert.equal((await relay.send("transfer", relay.transfer({ apply: true }), { to: other })).status, 200);
    const sequence = relay.sequence();
    late.release(refusal(status, code));
    assertRefused(await first, 409, "handover-reconcile-required", {}, name);
    const { machine, refused } = relay.audit().at(-1)!;
    assert.deepEqual([machine, refused], ["host-b", code], `${name}: the audit has the original refusal`);
    assert.equal(relay.sequence(), sequence, name);
    assert.equal((await apply(relay)).status, 200, name);
    assertSettled(relay, rows);
  }
});

test("a late copy of a request that is still at work never looks like a refused one", async t => {
  const relay = await relayWith(t, 1);
  const other = await relay.second();
  const late = holdFirst(relay.daemons["host-b"], "observe");
  const first = apply(relay);
  await late.reached;
  const working = holdFirst(relay.daemons["host-a"], "prepare");
  const second = relay.send("transfer", relay.transfer({ apply: true }), { to: other });
  await working.reached;
  late.release(refusal(403, "handover-owner-mismatch"));
  assertRefused(await first, 409, "handover-reconcile-required");
  working.release((_call, res) => { res.destroy(); });
  await second;
  assert.equal((await apply(relay)).status, 200);
  assertSettled(relay, 1);
});

test("a batch is also done when another key moved its messages, or when it was empty", async t => {
  const relay = await relayWith(t, 0);
  const { state } = relay.daemons["host-b"];
  const refuse = (step: string): void => { state.behavior = (call, res, data) => call.step === step ? refusal(403, "handover-owner-mismatch")(call, res, data) : data; };
  state.intercept = (call, res) => { if (call.step !== "prepare") return false; void refusal(403, "handover-owner-mismatch")(call, res, {}); return true; };
  assertRefused(await apply(relay), 403, "handover-owner-mismatch", {}, "the pair is given up");
  state.intercept = null;
  refuse("observe");
  assertRefused(await apply(relay), 403, "handover-owner-mismatch", {}, "an empty batch without a pair has done nothing");
  state.behavior = null;
  for (const request of [3, 4]) assert.equal((await apply(relay, request)).status, 200);

  relay.daemons["host-a"].state.messages = [mailRow(101)];
  state.intercept = (call, res) => { if (!call.body.delivery) return false; void refusal(403, "handover-owner-mismatch")(call, res, {}); return true; };
  assertRefused(await apply(relay, 5), 403, "handover-owner-mismatch", {}, "its message stays");
  state.intercept = null;
  assert.deepEqual(states((await apply(relay, 6)).body), ["delivered"]);
  refuse("observe");
  for (const [request, name] of [[4, "an empty batch"], [5, "a message that another key moved"]] as const) {
    assertRefused(await apply(relay, request), 409, "handover-reconcile-required", {}, name);
  }
  const other = session("host-b", "other-successor");
  relay.claim("owner-1", other);
  assertRefused(await apply(relay, 6, { destination: other }), 409, "handover-binding-conflict", {}, "other content under the key of a finished request");
});

test("after an endpoint restarts in the middle of a transfer the audit has the original code and the host", async t => {
  for (const machine of ["host-a", "host-b"] as const) {
    const relay = await relayWith(t, 2);
    const { state } = relay.daemons[machine];
    const assertOpen = async (name: string): Promise<void> => {
      assertRefused(await apply(relay), 409, "handover-reconcile-required", {}, `${machine}: ${name}`);
      const { machine: host, refused } = relay.audit().at(-1)!;
      assert.deepEqual([host, refused], [machine, "session-incarnation-conflict"], `${machine}: ${name}`);
    };
    let restarted = false;
    relay.daemons["host-a"].state.intercept = call => { restarted ||= call.step === "commit" && relay.daemons["host-b"].inbox.size === 1; return false; };
    state.behavior = (call, res, data) => !restarted || call.step === "commit" ? data : refusal(409, "session-incarnation-conflict")(call, res, data);
    await apply(relay);
    assertSettled(relay, 1, 1);
    await assertOpen("the host refuses the earlier launch");
    state.behavior = (_call, _res, data) => data.runtimes ? { ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, runtime_generation: 7 })) } : data;
    await assertOpen("the host names another generation");
    state.behavior = (call, _res, data) => call.step === "prepare" ? { ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, runtime_generation: 7 })) } : data;
    await assertOpen("only the reservation names another generation");
    state.behavior = (_call, _res, data) => data.runtimes ? { ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, runtime_generation: 7 })) } : data;
    assertRefused(await apply(relay, 3), 409, "session-incarnation-conflict", {}, `${machine}: a new key`);
    assert.equal(relay.audit().at(-1)!.machine, machine, `${machine}: a new key`);
    assertSettled(relay, 1, 1);
  }
});

test("a stop of the edge after each journal record resumes the recorded work", async t => {
  const relay = await relayWith(t, 0);
  const records = stopAfter(t, relay);
  // Three records bind the request, six belong to the pair and six to the row.
  for (let stop = 1; stop <= 15; stop += 1) {
    const [from, to] = [session("host-a", `predecessor-${stop}`), session("host-b", `successor-${stop}`)];
    for (const identity of [from, to]) relay.claim("owner-1", identity);
    relay.daemons["host-a"].state.messages = [mailRow(100 + stop)];
    const request = () => apply(relay, 2000 + stop, { handover_id: id(1000 + stop), source: from, destination: to });
    records.left = stop + (stop === 1 ? 1 : 0);
    await request();
    assert.equal(records.left, 0, `the edge stopped after record ${stop}`);
    await relay.restart();
    records.left = Infinity;
    const reply = await request();
    assert.deepEqual([reply.status, reply.status === 200 && states(reply.body)], [200, ["delivered"]], `record ${stop}: ${reply.text}`);
    assertSettled(relay, stop);
  }
});

test("a new designation stops the queued rows, and the next coordinator continues with a fresh key", async t => {
  const relay = await relayWith(t, 3);
  const next = session("host-c", "next-coordinator");
  relay.claim("owner-1", next);
  let commits = 0;
  relay.daemons["host-a"].state.behavior = (call, _res, data) => { if (call.step === "commit" && (commits += 1) === 2) relay.designate(next); return data; };
  assertRefused(await apply(relay), 403, "coordinator-not-current");
  assertSettled(relay, 1, 2);
  assertRefused(await apply(relay), 403, "coordinator-not-current");
  const asNext = (request: number) => relay.send("transfer", relay.transfer({ apply: true, request_id: id(request) }), { caller: next });
  assertRefused(await asNext(2), 409, "handover-binding-conflict");
  const reply = await asNext(3);
  assert.deepEqual([reply.status, states(reply.body)], [200, ["delivered", "delivered"]], reply.text);
  assertSettled(relay, 3);
});

test("a revocation while a row is prepared aborts it before any copy", async t => {
  for (const change of [(relay: Relay) => relay.claim("owner-1", { ...source, session_incarnation: "resumed-launch" }), (relay: Relay) => relay.place(2, { participants: ["host-a", "host-c", "host-d"] }), (relay: Relay) => relay.designate(session("host-c", "someone-else"))]) {
    const relay = await relayWith(t, 1);
    relay.daemons["host-b"].state.behavior = (call, _res, data) => { if (call.step === "prepare" && call.body.delivery) change(relay); return data; };
    const reply = await apply(relay);
    assert.notEqual(reply.status, 200);
    assertSettled(relay, 0, 1);
    assert.equal(kinds(relay, "effect-decided").at(-1)!.payload && (kinds(relay, "effect-decided").at(-1)!.payload as Json).result, "abort");
  }
});

test("two identical requests at the same time give one effect for each message", async t => {
  const relay = await relayWith(t, 3);
  const replies = await Promise.all([apply(relay), apply(relay), apply(relay, 3)]);
  for (const reply of replies) assert.ok(reply.status === 200 || (reply.body.error as Json).code === "handover-reconcile-required", reply.text);
  for (const request of [2, 3]) assert.equal((await apply(relay, request)).status, 200);
  assertSettled(relay, 3);
});

test("a request key and a pair accept only their first content", async t => {
  const relay = await relayWith(t, 1);
  const other = session("host-b", "other-successor");
  const resumed = { ...source, session_incarnation: "another-launch" };
  relay.claim("owner-1", other);
  assert.equal((await apply(relay)).status, 200);
  const sequence = relay.sequence();
  assertRefused(await apply(relay, 2, { handover_id: id(8) }), 409, "handover-binding-conflict");
  const free = [session("host-a", "free-predecessor"), session("host-b", "free-successor")] as const;
  for (const identity of free) relay.claim("owner-1", identity);
  assertRefused(await apply(relay, 2, { handover_id: id(8), source: free[0], destination: free[1] }), 409, "handover-binding-conflict");
  assertRefused(await apply(relay, 3, { destination: other }), 409, "handover-binding-conflict");
  assertRefused(await apply(relay, 3, { handover_id: id(8), destination: other }), 409, "handover-binding-conflict");
  relay.claim("owner-1", resumed);
  assertRefused(await apply(relay, 3, { handover_id: id(8), source: resumed, destination: other }), 409, "handover-binding-conflict");
  assert.equal(relay.sequence(), sequence, "a refused request leaves no row");
});

test("no step starts after the work limit, and the progress is disclosed only to the current coordinator", async t => {
  const relay = await relayWith(t, 40, { limits: { callMs: 600, workMs: 350 } });
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  relay.daemons["host-b"].state.behavior = async (_call, _res, data) => { await wait(60); return data; };
  const started = performance.now();
  const reply = await apply(relay);
  const elapsed = performance.now() - started;
  assert.equal(reply.status, 202, reply.text);
  const { apply: _apply, final: _final, ...common } = relay.transfer();
  assert.deepEqual(reply.body, { ok: true, data: { ...common, state: "in-progress" } });
  assert.ok(elapsed >= 350 && elapsed < 350 + 600 + 250, `${elapsed} ms`);
  const count = Object.values(relay.daemons).reduce((sum, daemon) => sum + daemon.calls.length, 0);
  await wait(200);
  assert.equal(Object.values(relay.daemons).reduce((sum, daemon) => sum + daemon.calls.length, 0), count, "nothing continues after the answer");
  relay.daemons["host-b"].state.behavior = null;
  for (let attempt = 0; attempt < 60; attempt += 1) if ((await apply(relay)).status === 200) break;
  assertSettled(relay, 40);

  // Here one commit alone lasts beyond the limit, and every other request has time enough, also on a busy host.
  const repeated = await relayWith(t, 1, { limits: { callMs: 8000, workMs: 3000 } });
  const revokeLate = (): void => {
    repeated.daemons["host-b"].state.behavior = async (call, _res, data) => {
      if (call.step === "commit") { await wait(3100); repeated.designate(session("host-c", "someone-else")); }
      return data;
    };
  };
  revokeLate();
  assertRefused(await apply(repeated), 403, "coordinator-not-current");
  repeated.designate(repeated.coordinator);
  repeated.daemons["host-b"].state.behavior = null;
  assert.deepEqual(states((await apply(repeated)).body), ["delivered"]);

  // A repeat first finishes a recorded decision. The limit ends this before any other step checks the designation.
  repeated.daemons["host-a"].state.messages = [mailRow(101)];
  repeated.daemons["host-b"].state.intercept = (call, res) => { if (call.step !== "commit" && call.step !== "inspect") return false; res.destroy(); return true; };
  assert.deepEqual(states((await apply(repeated, 3)).body), ["delivery-unknown"]);
  repeated.daemons["host-b"].state.intercept = null;
  revokeLate();
  assertRefused(await apply(repeated, 3), 403, "coordinator-not-current");
});

const ROW_STATES = { "message-forward-loop": "blocked", "message-forward-invalid": "blocked", "message-forward-depth-exceeded": "blocked",
  "message-transfer-destination-conflict": "blocked", "quota-exceeded": "rejected" } as const;
const rowsOf = ({ body }: { body: Json }) => ((body.data as Json).messages as Json[]).map(row => [row.source_message_id, row.state, row.reason]);

test("a row that cannot move has one result for each request key, and the others still move", async t => {
  const codes = Object.keys(ROW_STATES) as (keyof typeof ROW_STATES)[];
  const relay = await relayWith(t, codes.length + 1);
  const { state } = relay.daemons["host-a"];
  state.messages.push(mailRow(200, { state: "blocked", reason: "message-forward-loop" }));
  relay.daemons["host-b"].state.intercept = (call, res) => {
    const code = codes.find((_, index) => id(100 + index) === (call.body.delivery as Json | undefined)?.source_message_id);
    // Only the code counts. The status is not part of the rule.
    if (code) answer(res, code === "quota-exceeded" ? 429 : 422, { ok: false, error: { code, message: PEER_TEXT, details: {} } });
    return code !== undefined;
  };
  const expected = [...codes.map((code, index) => [id(100 + index), ROW_STATES[code], code]), [id(105), "delivered", null], [id(200), "blocked", "message-forward-loop"]];
  assert.deepEqual(rowsOf(await apply(relay)), expected);
  assertSettled(relay, 1, 6);

  relay.daemons["host-b"].state.intercept = null;
  const recorded = () => [relay.sequence(), ...MACHINES.map(machine => relay.daemons[machine].calls.filter(call => call.step !== "observe").length)];
  const before = recorded();
  state.remaining = 77;
  const again = await apply(relay);
  assert.deepEqual([rowsOf(again), (again.body.data as Json).remaining_unread], [expected, 77], "the counts are fresh");
  await relay.restart();
  assert.deepEqual(rowsOf(await apply(relay)), expected);
  assert.deepEqual(recorded(), before, "nothing was sent or recorded for the rows");

  assert.deepEqual(states((await apply(relay, 3)).body), [...codes.map(() => "delivered"), "blocked"]);
  assert.equal(kinds(relay, "effect-opened").length, 1 + 6 + 5);
  assert.deepEqual(rowsOf(await apply(relay)), expected, "the first key keeps its result");
});

test("a row whose refusal was never learned is tried again under the same key", async t => {
  const relay = await relayWith(t, 1);
  relay.daemons["host-b"].state.intercept = (call, res) => {
    if (call.step === "observe" || (call.step === "prepare" && !call.body.delivery) || kinds(relay, "effect-opened").length < 2) return false;
    res.destroy();
    return true;
  };
  assertRefused(await apply(relay), ...unavailable("host-b", "unreachable"));
  relay.daemons["host-b"].state.intercept = (call, res) => {
    if (!call.body.delivery) return false;
    answer(res, 422, { ok: false, error: { code: "quota-exceeded", message: PEER_TEXT, details: {} } });
    return true;
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(rowsOf(await apply(relay)), [[id(100), "rejected", "quota-exceeded"]]);
    assert.deepEqual(kinds(relay, "effect-decided").map(({ payload }) => (payload as Json).reason), [null, "handover-reconcile-required", "quota-exceeded"]);
  }
});

for (const host of ["host-a", "host-b", "host-c"] as const) {
  test(`a row code of ${host} counts only once the host has said what it holds`, async t => {
    const relay = await relayWith(t, 2);
    let refused: unknown;
    relay.daemons[host].state.intercept = (call, res) => {
      const [, row] = kinds(relay, "effect-opened");
      if (call.effect !== row?.effect_id) return false;
      if (refused === undefined && call.step === "prepare") {
        refused = call.effect;
        answer(res, 422, { ok: false, error: { code: "quota-exceeded", message: PEER_TEXT, details: {} } });
      } else res.destroy();
      return true;
    };
    assertRefused(await apply(relay), ...unavailable(host, "unreachable"));
    assert.deepEqual(kinds(relay, "effect-opened").map(({ effect_id }) => effect_id).slice(1), [refused], "the next row does not start");
    assert.equal(kinds(relay, "effect-decided").length, 1, "the open question is not decided");
    assertRefused(await apply(relay), ...unavailable(host, "unreachable"), "nothing starts before the abort is confirmed");
    assert.equal(kinds(relay, "effect-opened").length, 2);

    relay.daemons[host].state.intercept = null;
    assert.deepEqual(states((await apply(relay)).body), ["delivered", "delivered"]);
    assertSettled(relay, 2);
  });
}

test("a failure is not disclosed to a coordinator that lost its designation before it", async t => {
  const drop = (relay: Relay, lost: (step: string) => boolean): void => {
    relay.daemons["host-b"].state.intercept = (call, res) => {
      if (!lost(call.step)) return false;
      relay.designate(session("host-c", "someone-else"));
      res.destroy();
      return true;
    };
  };
  for (const [name, lost] of [["the reservation", (step: string) => step === "prepare"], ["the commit", (step: string) => step !== "observe" && step !== "prepare"]] as const) {
    const relay = await relayWith(t, 0);
    drop(relay, lost);
    assertRefused(await apply(relay), 403, "coordinator-not-current", {}, name);
    relay.designate(relay.coordinator);
    drop(relay, step => step !== "observe");
    assertRefused(await apply(relay), 403, "coordinator-not-current", {}, `the recovery after ${name}`);
  }
});

/** Holds the next answer of one host to one step. */
function held(relay: Relay, machine: Machine, step: string): { readonly reached: Promise<void>; readonly release: () => void } {
  let release = (): void => {};
  const reached = new Promise<void>(resolve => {
    relay.daemons[machine].state.behavior = async (call, _res, data) => {
      if (call.step === step) { relay.daemons[machine].state.behavior = null; await new Promise<void>(go => { release = go; resolve(); }); }
      return data;
    };
  });
  return { reached, release: () => release() };
}

test("a pair that another request still opens is neither continued nor followed by a message", async t => {
  const relay = await relayWith(t, 1);
  // Key 2 gives up its pair, and host-c has not confirmed this yet.
  relay.daemons["host-b"].state.intercept = (call, res) => { if (call.step !== "prepare") return false; answer(res, 409, { ok: false, error: { code: "lifecycle-changed", message: PEER_TEXT, details: {} } }); return true; };
  relay.daemons["host-c"].state.intercept = (call, res) => { if (call.step !== "abort" && call.step !== "inspect") return false; res.destroy(); return true; };
  assertRefused(await apply(relay), 409, "lifecycle-changed");
  for (const machine of ["host-b", "host-c"] as const) relay.daemons[machine].state.intercept = null;

  const other = await relay.second();
  const abort = held(relay, "host-c", "abort");
  const first = apply(relay);
  await abort.reached;
  const reservation = held(relay, "host-b", "prepare");
  const second = relay.send("transfer", relay.transfer({ apply: true, request_id: id(3) }), { to: other });
  await reservation.reached;
  const pair = kinds(relay, "effect-opened").at(-1)!;
  assert.equal((pair.payload as Json).request_id, id(3));
  abort.release();
  assertRefused(await first, 409, "handover-reconcile-required");
  for (const { calls } of Object.values(relay.daemons)) for (const { effect, body } of calls) if (effect === pair.effect_id) assert.equal((body.request as Json).request_id, id(3), "no other request used the effect");
  assert.equal(kinds(relay, "effect-opened").length, 2, "no message moves");
  reservation.release();
  assert.deepEqual(states((await second).body), ["delivered"]);
  assert.deepEqual(states((await apply(relay)).body), ["delivered"]);
  assertSettled(relay, 1);
});

test("no message moves before every host has confirmed a pair that another request holds", async t => {
  const relay = await relayWith(t, 1);
  const other = await relay.second();
  // Key 2 is past its recovery when key 3 opens and decides the pair. Only host-c has not confirmed it.
  const look = held(relay, "host-a", "observe");
  const first = apply(relay);
  await look.reached;
  const commit = held(relay, "host-c", "commit");
  const second = relay.send("transfer", relay.transfer({ apply: true, request_id: id(3) }), { to: other });
  await commit.reached;
  look.release();
  assertRefused(await first, 409, "handover-reconcile-required");
  assert.equal(kinds(relay, "effect-opened").length, 1, "no message moves");
  commit.release();
  assert.deepEqual(states((await second).body), ["delivered"]);
  assert.deepEqual(states((await apply(relay)).body), ["delivered"]);
  assertSettled(relay, 1);
});

test("more messages than one batch can hold are refused before the handover is recorded", async t => {
  const relay = await relayWith(t, 257);
  const sequence = relay.sequence();
  for (const change of [{ apply: false }, { apply: true }]) assertRefused(await relay.send("transfer", relay.transfer(change)), ...unavailable("host-a", "limit-exceeded"));
  assert.equal(relay.sequence(), sequence);
});

test("only the exact selected message may leave the source host", async t => {
  const relay = await relayWith(t, 1);
  const { state } = relay.daemons["host-a"];
  const envelopeWith = (change: Json) => (value: Json): Json => ({ ...value, envelope: { ...value.envelope as Json, ...change } });
  const hop = (change: Json) => (value: Json): Json => {
    const envelope = value.envelope as Json, forwarding = envelope.forwarding as Json;
    return { ...value, envelope: { ...envelope, forwarding: { ...forwarding, hops: [{ ...(forwarding.hops as Json[])[0], ...change }] } } };
  };
  const forged: [string, (value: Json) => Json][] = [
    ["another row", value => ({ ...value, source_message_id: id(999) })], ["another revision", value => ({ ...value, source_revision: 2 })],
    ["a changed body", envelopeWith({ body: "other text" })], ["another sender", envelopeWith({ from: { ...source, session_created_at: undefined, session_id: "other" } })],
    ["another recipient", envelopeWith({ to: { machine: "host-b", session_id: "other", session_incarnation: "other-launch" } })],
    ["an ordinary message", envelopeWith({ schema_version: "agent-session.remote-message.v2" })], ["another hop revision", hop({ source_revision: 2 })],
    ["an unproved reply", value => ({ ...value, kind: "reply", forward_effect_id: id(7), reply_copy_id: id(8) })],
  ];
  for (const [index, [name, change]] of forged.entries()) {
    state.delivery = change;
    assertRefused(await apply(relay, 10 + index), ...unavailable("host-a", "missing-evidence"), name);
    assert.equal(relay.daemons["host-b"].calls.filter(call => call.body.delivery).length, 0, name);
  }
  state.delivery = value => ({ ...value, kind: "return" });
  assertRefused(await apply(relay, 30), ...unavailable("host-a", "stage-mismatch"), "a return needs rollback");
  state.delivery = value => value;
  assert.deepEqual(states((await apply(relay, 31)).body), ["delivered"]);
  assertSettled(relay, 1);
});

test("a reply of the successor to a delivered copy is collected with the receipt of that copy", async t => {
  const relay = await relayWith(t, 1);
  const { state } = relay.daemons["host-a"];
  const first = await apply(relay);
  const copy = ((first.body.data as Json).messages as Json[])[0]!.destination_message_id;
  const forward = kinds(relay, "effect-opened")[1]!.effect_id;
  const successor = { machine: "host-b", session_id: "successor", session_incarnation: "successor-launch" };
  const collected = (link: Json) => (value: Json): Json => {
    const envelope = value.envelope as Json;
    return { ...value, kind: "reply", forward_effect_id: forward, reply_copy_id: copy, ...link,
      envelope: { ...envelope, forwarding: { ...envelope.forwarding as Json, original_sender: successor } } };
  };
  state.messages = [mailRow(300)];
  state.delivery = value => ({ ...collected({})(value), kind: "ordinary", forward_effect_id: undefined, reply_copy_id: undefined });
  assertRefused(await apply(relay, 3, { final: true }), ...unavailable("host-a", "missing-evidence"), "without the link it is a loop");
  state.delivery = collected({ reply_copy_id: id(8) });
  assertRefused(await apply(relay, 4, { final: true }), ...unavailable("host-a", "missing-evidence"), "another copy");
  state.delivery = collected({});
  assert.deepEqual(states((await apply(relay, 5, { final: true })).body), ["delivered"]);
  const sent = steps(relay, "host-b", "prepare").at(-1)!.body;
  assert.deepEqual([(sent.delivery as Json).forward_effect_id, (sent.forward_receipt as Json).message_id], [forward, copy]);
  assert.ok(steps(relay, "host-b", "prepare").slice(0, -1).every(call => !("forward_receipt" in call.body)), "an ordinary message has no such receipt");
});

test("the intent is stored before the first change, and the audit has every settlement", async t => {
  const relay = await relayWith(t, 2);
  const intents = () => relay.audit().filter(row => row.retention === "mutation").map(row => [row.result, row.reason]);
  let seen: unknown;
  relay.daemons["host-b"].state.intercept = call => { if (call.step === "prepare") seen ??= intents(); return false; };
  await apply(relay);
  assert.deepEqual([seen, intents()], [[["started", null]], [["applied", null]]]);
  const effects = relay.query("SELECT * FROM handover_audit_effects").map(row => JSON.parse(row.record as string) as Json);
  assert.deepEqual(effects.map(row => [(row.target as Json).kind, row.result]), [["pair", "commit"], ["mail", "commit"], ["mail", "commit"]]);
  assert.ok(!JSON.stringify([relay.audit(), effects]).includes("body of"));
  await apply(relay);
  assert.equal(relay.query("SELECT * FROM handover_audit_effects").length, 3);
});

test("a retry that finishes earlier work has its own lasting audit record and marks the interrupted one", async t => {
  const trail = (relay: Relay) => relay.audit().map(({ retention, result }) => [retention, result]);
  /** Ends the edge after the given decision, or after the work. Its audit record gets no result. */
  const interrupted = async (decision: number, rows = 1): Promise<Relay> => {
    const relay = await relayWith(t, rows);
    const { decide } = HandoverEvidence.prototype;
    let decided = 0;
    const mocks = [t.mock.method(HandoverAudit.prototype, "complete", () => { throw new Error("the process has ended"); }),
      t.mock.method(HandoverEvidence.prototype, "decide", function (this: HandoverEvidence, ...values: Parameters<typeof decide>) {
        decide.apply(this, values);
        if ((decided += 1) === decision) throw new Error("the process has ended");
      })];
    await apply(relay);
    for (const { mock } of mocks) mock.restore();
    await relay.restart();
    assert.deepEqual(trail(relay), [["mutation", "started"]]);
    return relay;
  };
  const decided = await interrupted(2);
  assert.equal(decided.daemons["host-b"].inbox.size, 0);
  assert.deepEqual(states((await apply(decided)).body), ["delivered"]);
  assert.deepEqual(trail(decided), [["mutation", "interrupted"], ["mutation", "applied"]]);

  const unaudited = await interrupted(2);
  const failing = t.mock.method(HandoverAudit.prototype, "intend");
  failing.mock.mockImplementationOnce(() => { throw new Error("the disk is full"); });
  assert.deepEqual(states((await apply(unaudited)).body), ["delivered"], "the decided message is finished without a record");
  assert.equal(failing.mock.callCount(), 2);
  failing.mock.restore();
  assert.deepEqual(trail(unaudited), [["mutation", "interrupted"], ["mutation", "applied"]], "and gets it with the answer");

  const finished = await interrupted(3);
  assert.deepEqual(states((await apply(finished)).body), ["delivered"]);
  assert.deepEqual(trail(finished), [["mutation", "interrupted"], ["routine", "applied"]], "nothing was left to do");

  const open = await relayWith(t, 1);
  const silent = (call: { step: string; body: Json }, res: ServerResponse): boolean => {
    if (call.step === "observe" || kinds(open, "effect-opened").length < 2) return false;
    res.destroy();
    return true;
  };
  open.daemons["host-b"].state.intercept = silent;
  for (let attempt = 0; attempt < 2; attempt += 1) assertRefused(await apply(open), ...unavailable("host-b", "unreachable"));
  assert.deepEqual(trail(open), [["mutation", "refused"], ["mutation", "refused"]], "an abort is also a change");
});

test("a failed audit refuses new effects but not the recovery of a decided one", async t => {
  const relay = await relayWith(t, 1);
  const block = (when: string): void => { const db = new DatabaseSync(relay.db); db.exec(when); db.close(); };
  const trigger = "CREATE TRIGGER no_audit BEFORE INSERT ON handover_audit BEGIN SELECT RAISE(ABORT, 'full'); END";
  block(trigger);
  const sequence = relay.sequence();
  assertRefused(await apply(relay), ...unavailable(AUTHORITY, "missing-evidence"));
  assert.equal(relay.sequence(), sequence);
  assertSettled(relay, 0, 1);
  block("DROP TRIGGER no_audit");

  relay.daemons["host-b"].state.intercept = (call, res) => { if (call.step === "observe" || (call.step === "prepare")) return false; res.destroy(); return true; };
  assertRefused(await apply(relay), ...unavailable("host-b", "unreachable"));
  assert.equal(relay.daemons["host-b"].effects.values().next().value!.state, "prepared");
  relay.daemons["host-b"].state.intercept = null;
  block(trigger);
  await apply(relay);
  assert.equal(relay.daemons["host-b"].effects.values().next().value!.state, "committed", "the decided pair is finished");
  assert.equal(relay.daemons["host-b"].inbox.size, 0, "and no new effect starts");
});

test("an effect that the direction cannot hold is refused before any row is prepared", async t => {
  const relay = await relayWith(t, 1);
  assert.equal((await apply(relay)).status, 200);
  await relay.stop();
  const [opened] = kinds(relay, "effect-opened");
  fillJournal(relay, Array.from({ length: 1279 }, (_, index): HandoverEvent[] => {
    const effect = { handover_id: id(1), effect_id: id(50_000 + index) };
    return [
      { ...effect, kind: "effect-opened", payload: { ...opened!.payload, target: { kind: "mail", source_message_id: id(90_000 + index), source_revision: "1" } } } as HandoverEvent,
      { ...effect, kind: "effect-decided", payload: { result: "abort", reason: null } },
      ...["host-a", "host-b", "host-c"].map((machine): HandoverEvent => ({ ...effect, kind: "effect-settled", payload: { machine, state: "aborted", receipt: null, lineage: null } })),
    ];
  }).flat());
  await relay.restart();
  relay.daemons["host-a"].state.messages = [mailRow(400)];
  assertRefused(await apply(relay, 3), ...unavailable(AUTHORITY, "limit-exceeded"));
  assert.equal(steps(relay, "host-a", "prepare").length, 2);
});

test("a restart of an endpoint under the same identity stops the handover", async t => {
  const relay = await relayWith(t, 0);
  assert.equal((await apply(relay)).status, 200);
  const sequence = relay.sequence();
  for (const machine of ["host-a", "host-b"] as const) {
    relay.daemons[machine].state.behavior = (_call, _res, data) => ({ ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, runtime_generation: 7 })) });
    assertRefused(await apply(relay, 3), 409, "session-incarnation-conflict", {}, machine);
    relay.daemons[machine].state.behavior = null;
  }
  assert.equal(relay.sequence(), sequence);

  const other = await relayWith(t, 1);
  other.daemons["host-b"].state.behavior = (call, _res, data) => call.step === "prepare" ? { ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, runtime_generation: 7 })) } : data;
  assertRefused(await apply(other), 409, "session-incarnation-conflict", {}, "between the first look and the reservation");
  assertSettled(other, 0, 1);
});

test("the largest message fits, and an existing copy is recorded as such", async t => {
  const relay = await relayWith(t, 1);
  const body = "\u0001".repeat(16 * 1024);
  const body_sha256 = createHash("sha256").update(body).digest("hex");
  relay.daemons["host-a"].state.messages[0]!.reason = "already-forwarded";
  relay.daemons["host-a"].state.delivery = value => {
    const envelope = value.envelope as Json;
    return { ...value, already_forwarded: true, envelope: { ...envelope, body, body_sha256, forwarding: { ...envelope.forwarding as Json, body_sha256 } } };
  };
  const reply = await apply(relay);
  assert.deepEqual(((reply.body.data as Json).messages as Json[]).map(row => [row.state, row.reason]), [["delivered", "already-forwarded"]], reply.text);
  const sent = steps(relay, "host-b", "prepare").at(-1)!.body.delivery;
  assert.deepEqual(sent, JSON.parse(JSON.stringify([...relay.daemons["host-a"].effects.values()].at(-1)!.delivery)), "the destination gets what the source returned");
  assert.equal([...relay.daemons["host-b"].inbox.values()][0]!.body, body);
  const reserved = kinds(relay, "effect-reserved").at(-1)!.payload as { delivery: Json };
  assert.deepEqual([reserved.delivery.already_forwarded, reserved.delivery.body_sha256], [true, body_sha256]);
});

/** Row 101 was forwarded before, and the destination no longer has its copy. */
async function relayWithMissingCopy(t: TestContext): Promise<Relay> {
  const relay = await relayWith(t, 3);
  relay.daemons["host-a"].state.delivery = value => value.source_message_id === id(101) ? { ...value, already_forwarded: true } : value;
  relay.daemons["host-b"].state.intercept = (call, res) => {
    if (call.step !== "prepare" || (call.body.delivery as Json | undefined)?.source_message_id !== id(101)) return false;
    answer(res, 503, { ok: false, error: { code: "handover-evidence-unavailable", message: PEER_TEXT, details: { machine: "host-e", cause: "missing-evidence" } } });
    return true;
  };
  return relay;
}
const effectsOf = (relay: Relay, row: number) => kinds(relay, "effect-opened").filter(({ payload }) => {
  const { target } = payload as { target: Json };
  return target.source_message_id === id(row);
});
const MISSING_COPY = unavailable("host-b", "missing-evidence");

test("a forwarded message without its copy fails the request only after the other rows have moved", async t => {
  const relay = await relayWithMissingCopy(t);
  assertRefused(await apply(relay), ...MISSING_COPY);
  assertSettled(relay, 2, 1);
  assert.equal(relay.daemons["host-a"].state.messages[0]!.source_message_id, id(101), "the message stays unread");
  const audited = relay.query("SELECT record FROM handover_audit_effects").map(row => JSON.parse(row.record as string) as Json)
    .filter(({ target }) => (target as Json).source_message_id === id(101));
  assert.deepEqual(audited.map(({ result, reason }) => [result, reason]), [["abort", "forwarded-copy-missing"]]);

  // The result belongs to the key: no retry asks a host again, also after a restart or once the copy is back.
  const calls = () => MACHINES.map(machine => relay.daemons[machine].calls.length);
  const before = [calls(), relay.sequence()];
  assertRefused(await apply(relay), ...MISSING_COPY);
  await relay.restart();
  relay.daemons["host-b"].state.intercept = null;
  assertRefused(await apply(relay), ...MISSING_COPY);
  assert.deepEqual([calls(), relay.sequence()], before);

  assert.deepEqual(states((await apply(relay, 3)).body), ["delivered"]);
  assert.equal(effectsOf(relay, 101).length, 2);
  assertSettled(relay, 3);
  assertRefused(await apply(relay), ...MISSING_COPY, "the first key keeps its result");
});

test("only the exact answer of the destination settles a forwarded message as one without its copy", async t => {
  const evidence = { code: "handover-evidence-unavailable", message: PEER_TEXT };
  for (const [status, error] of [
    [500, { code: "internal-error", message: PEER_TEXT, details: {} }], [503, { code: "registry-locked", message: PEER_TEXT, details: {} }],
    [401, { code: "coordination-unauthorized", message: PEER_TEXT, details: {} }], [503, { ...evidence, details: {} }],
    [500, { ...evidence, details: { machine: "host-b", cause: "missing-evidence" } }],
  ] as const) {
    const relay = await relayWithMissingCopy(t);
    relay.daemons["host-b"].state.intercept = (call, res) => {
      if (call.step !== "prepare" || (call.body.delivery as Json | undefined)?.source_message_id !== id(101)) return false;
      relay.daemons["host-b"].state.intercept = null;
      answer(res, status, { ok: false, error });
      return true;
    };
    const name = `${status} ${error.code}`;
    assert.deepEqual(states((await apply(relay)).body), ["delivered", "queued", "queued"], name);
    assert.ok(!kinds(relay, "effect-decided").some(({ payload }) => (payload as Json).reason === "forwarded-copy-missing"), name);
    assert.deepEqual(states((await apply(relay)).body), ["delivered", "delivered", "delivered"], `${name}: the same key tries it again`);
    assertSettled(relay, 3);
  }
});

test("each new key asks once for a forwarded message without its copy", async t => {
  const relay = await relayWithMissingCopy(t);
  for (const [index, key] of [2, 3, 2, 3, 4, 2].entries()) {
    assertRefused(await apply(relay, key), ...MISSING_COPY);
    assert.equal(effectsOf(relay, 101).length, [1, 2, 2, 2, 3, 3][index], `after request ${index}`);
  }
  assertSettled(relay, 2, 1);

  // Two attempts of one key at the same time: the first waits before it opens its effect, and the second ends.
  let release = (): void => {};
  const waiting = new Promise<void>(reached => {
    let observed = 0;
    relay.daemons["host-c"].state.behavior = async (call, _res, data) => {
      if (call.step === "observe" && (observed += 1) === 2) await new Promise<void>(resolve => { release = resolve; reached(); });
      return data;
    };
  });
  const first = apply(relay, 5);
  await waiting;
  assertRefused(await apply(relay, 5), ...MISSING_COPY);
  release();
  assertRefused(await first, ...MISSING_COPY);
  assert.equal(effectsOf(relay, 101).length, 4, "both share one effect");
});

test("a missing copy that the destination reports only after its reservation is also given up first", async t => {
  const relay = await relayWithMissingCopy(t);
  const { state } = relay.daemons["host-b"];
  const missing = state.intercept!;
  let asked = 0;
  // The first answer is lost after the host has stored the reservation.
  state.intercept = (call, res) => call.step === "prepare" && (call.body.delivery as Json | undefined)?.source_message_id === id(101) && (asked += 1) > 1 && missing(call, res);
  state.behavior = (call, res, data) => { if (call.step !== "prepare" || asked !== 1) return data; res.destroy(); return undefined; };
  assertRefused(await apply(relay), ...MISSING_COPY);
  assert.equal(asked, 2);
  assertSettled(relay, 2, 1);
  assertRefused(await apply(relay), ...MISSING_COPY);
  assert.equal(effectsOf(relay, 101).length, 1);
});

test("the rows after a missing copy wait until every host has confirmed its abort", async t => {
  for (const silent of ["host-a", "host-b", "host-c"] as const) {
    await t.test(silent, async t => {
      const relay = await relayWithMissingCopy(t);
      const missing = relay.daemons["host-b"].state.intercept!;
      const { state } = relay.daemons[silent];
      state.intercept = (call, res) => {
        if (silent === "host-b" && missing(call, res)) return true;
        if (call.step !== "abort") return false;
        res.destroy();
        return true;
      };
      await apply(relay);
      assert.equal(effectsOf(relay, 102).length, 0, "the next row did not start");
      assert.equal(relay.daemons["host-b"].inbox.size, 1);
      state.intercept = silent === "host-b" ? missing : null;
      assertRefused(await apply(relay), ...MISSING_COPY);
      assert.equal(effectsOf(relay, 101).length, 1);
      assertSettled(relay, 2, 1);
    });
  }
});

test("any other refusal of a forwarded message still stops the batch", async t => {
  const refuse = (relay: Relay, machine: Machine, status: number, code: string, details: Json = {}): void => {
    relay.daemons[machine].state.intercept = (call, res) => {
      if (call.step !== "prepare" || [...relay.daemons["host-a"].effects.values()].at(-1)?.row !== id(101)) return false;
      answer(res, status, { ok: false, error: { code, message: PEER_TEXT, details } });
      return true;
    };
  };
  const cases: Record<string, (relay: Relay) => void> = {
    "a message that was not forwarded before": relay => { relay.daemons["host-a"].state.delivery = value => value; },
    "a second host that refuses too": relay => refuse(relay, "host-c", 403, "handover-role-invalid"),
    "only another host lacks a proof": relay => {
      relay.daemons["host-b"].state.intercept = null;
      refuse(relay, "host-c", 503, "handover-evidence-unavailable", { cause: "missing-evidence" });
    },
    "another cause at the destination": relay => refuse(relay, "host-b", 503, "handover-evidence-unavailable", { cause: "coverage-gap" }),
  };
  for (const [name, arrange] of Object.entries(cases)) {
    await t.test(name, async t => {
      const relay = await relayWithMissingCopy(t);
      arrange(relay);
      assert.deepEqual(states((await apply(relay)).body), ["delivered", "queued", "queued"]);
      assert.deepEqual([effectsOf(relay, 101).length, effectsOf(relay, 102).length], [1, 0]);
    });
  }
});

test("a designation that is lost while the last row moves hides the missing copy", async t => {
  const relay = await relayWithMissingCopy(t);
  relay.daemons["host-a"].state.behavior = (call, _res, data) => {
    if (call.step === "commit" && call.effect === effectsOf(relay, 102)[0]?.effect_id) relay.designate(session("host-c", "next-coordinator"));
    return data;
  };
  assertRefused(await apply(relay), 403, "coordinator-not-current");
  assertSettled(relay, 2, 1);
});

test("a lost designation ends the batch before the row after a missing copy", async t => {
  const relay = await relayWithMissingCopy(t);
  relay.daemons["host-b"].state.behavior = (call, _res, data) => {
    if (call.step === "abort") relay.designate(session("host-c", "next-coordinator"));
    return data;
  };
  assertRefused(await apply(relay), 403, "coordinator-not-current");
  assert.equal(effectsOf(relay, 102).length, 0);
  assert.equal(steps(relay, "host-a", "observe").at(-1)!.effect, effectsOf(relay, 101)[0]!.effect_id, "no host is asked about the next row");
});

test("a receipt must belong to exactly this copy at exactly this successor", async t => {
  const successor = { machine: "host-b", session_id: "successor", session_incarnation: "successor-launch" };
  for (const change of [{ message_id: id(5) }, { recipient: { ...successor, session_incarnation: "other-launch" } }, { recipient: { ...successor, machine: "host-d" } }]) {
    const relay = await relayWith(t, 1);
    relay.daemons["host-b"].state.behavior = (_call, _res, data) => data.receipt ? { ...data, receipt: { ...data.receipt as Json, ...change } } : data;
    const unclear = await apply(relay);
    assert.deepEqual(((unclear.body.data as Json).messages as Json[]).map(row => [row.state, row.reason, row.receipt]), [["delivery-unknown", "delivery-unknown", null]], unclear.text);
    assertRefused(await apply(relay), ...unavailable("host-b", "missing-evidence"));
    assert.equal(relay.daemons["host-a"].state.messages.length, 1, "the source keeps its row");
    relay.daemons["host-b"].state.behavior = null;
    assert.deepEqual(states((await apply(relay)).body), ["delivered"]);
  }
});

test("a pair that changed since the last look is given up on every host and opens under a new ID", async t => {
  for (const [step, code] of [["observe", "lifecycle-changed"], ["prepare", "handover-reconcile-required"]] as const) {
    const relay = await relayWith(t, 1);
    const { state } = relay.daemons["host-b"];
    // The first attempt leaves the pair reserved and undecided.
    state.intercept = (call, res) => { if (call.step === "observe") return false; if (call.step === "prepare") return false; res.destroy(); return true; };
    state.behavior = (call, res, data) => { if (call.step !== "prepare") return data; res.destroy(); return undefined; };
    assertRefused(await apply(relay), ...unavailable("host-b", "unreachable"), code);
    const [first] = kinds(relay, "effect-opened");
    assert.equal(kinds(relay, "effect-decided").length, 0);
    state.behavior = null;
    let audited: unknown;
    state.intercept = (call, res) => {
      if (call.step === "abort") audited = relay.audit().map(({ retention, result }) => [retention, result]);
      if (call.step !== step || call.effect !== first!.effect_id) return false;
      answer(res, 409, { ok: false, error: { code, message: PEER_TEXT, details: {} } });
      return true;
    };
    const reply = await apply(relay);
    assert.deepEqual([reply.status, states(reply.body)], [200, ["delivered"]], `${code}: ${reply.text}`);
    for (const machine of ["host-a", "host-b", "host-c"] as const) {
      const calls = relay.daemons[machine].calls.filter(call => call.effect === first!.effect_id).map(call => call.step);
      // A host that has just confirmed its reservation needs no second question.
      assert.deepEqual(calls.slice(-2), [step === "observe" || machine === "host-b" ? "inspect" : "prepare", "abort"], `${machine} ${code}`);
    }
    assert.deepEqual(kinds(relay, "effect-decided").map(event => (event.payload as Json).result), ["abort", "commit", "commit"]);
    assert.deepEqual(audited, [["mutation", "refused"], ["mutation", "started"]], "the intent is stored before the pair is given up");
    assertSettled(relay, 1);
  }
});

test("a reason of a message counts only for its own reservation, and the next row waits for the abort", async t => {
  const relay = await relayWith(t, 2);
  const { state } = relay.daemons["host-b"];
  const quota = (res: import("node:http").ServerResponse) => answer(res, 422, { ok: false, error: { code: "quota-exceeded", message: PEER_TEXT, details: {} } });
  state.intercept = (call, res) => { if (call.step !== "prepare") return false; quota(res); return true; };
  assertRefused(await apply(relay), ...unavailable("host-b", "missing-evidence"), "the pair has no message");
  state.intercept = (call, res) => {
    if (call.step === "prepare" && call.body.delivery) { quota(res); return true; }
    if (call.step !== "abort") return false;
    res.destroy();
    return true;
  };
  const reply = await apply(relay);
  assertRefused(reply, ...unavailable("host-b", "unreachable"));
  assert.equal(steps(relay, "host-b", "prepare").filter(call => call.body.delivery).length, 1, "the second row did not start");
  state.intercept = null;
  assert.deepEqual(states((await apply(relay)).body), ["rejected", "delivered"]);
  assertSettled(relay, 1, 1);
});

test("an unclear host outweighs a clear refusal of another host", async t => {
  const relay = await relayWith(t, 0);
  relay.daemons["host-a"].state.intercept = (call, res) => { if (call.step !== "prepare") return false; answer(res, 403, { ok: false, error: { code: "handover-role-invalid", message: PEER_TEXT, details: {} } }); return true; };
  relay.daemons["host-b"].state.intercept = (call, res) => { if (call.step === "observe") return false; res.destroy(); return true; };
  assertRefused(await apply(relay), ...unavailable("host-b", "unreachable"));
  assert.equal(kinds(relay, "effect-decided").length, 0);
});

test("a changed pair is not given up against a host that has committed it, or before every host confirms", async t => {
  const relay = await relayWith(t, 0);
  const { state, effects } = relay.daemons["host-b"];
  const drop = (...kept: string[]) => { state.intercept = (call, res) => { if (kept.includes(call.step)) return false; res.destroy(); return true; }; };
  drop("observe");
  assertRefused(await apply(relay), ...unavailable("host-b", "unreachable"));
  const effect = kinds(relay, "effect-opened")[0]!.effect_id!;
  const changed = (...lost: string[]) => { state.intercept = (call, res) => {
    if (lost.includes(call.step)) { res.destroy(); return true; }
    if (call.step !== "observe") return false;
    answer(res, 409, { ok: false, error: { code: "lifecycle-changed", message: PEER_TEXT, details: {} } });
    return true;
  }; };
  effects.set(effect, { state: "committed", row: null, delivery: null, receipt: null });
  changed();
  assertRefused(await apply(relay), ...unavailable("host-b", "missing-evidence"));
  assert.equal(kinds(relay, "effect-decided").length, 0);
  effects.delete(effect);
  state.intercept = (call, res) => {
    if (call.step === "abort") { res.destroy(); return true; }
    if (call.step !== "prepare") return false;
    answer(res, 409, { ok: false, error: { code: "handover-reconcile-required", message: PEER_TEXT, details: {} } });
    return true;
  };
  assertRefused(await apply(relay), 409, "handover-reconcile-required");
  assert.equal(kinds(relay, "effect-opened").length, 1, "no new pair before every host has confirmed the abort");
  state.intercept = null;
  assert.equal((await apply(relay)).status, 200);
  assertSettled(relay, 0);
});

test("a message that changed after the batch was recorded needs a new batch", async t => {
  const relay = await relayWith(t, 2);
  const { state } = relay.daemons["host-a"];
  state.behavior = (call, _res, data) => {
    if (call.step === "commit") state.messages = state.messages.map(row => row.source_message_id === id(101) ? { ...row, source_revision: 2 } : row);
    return data;
  };
  const reply = await apply(relay);
  assert.deepEqual([states(reply.body), (reply.body.data as Json).remaining_unread], [["delivered"], 1], reply.text);
  assert.ok(steps(relay, "host-a", "prepare").every(call => call.body.source_message_id !== id(101)));
  state.behavior = null;
  assert.deepEqual(states((await apply(relay, 3)).body), ["delivered"]);
});

test("a message that another request is moving is not moved a second time", async t => {
  const relay = await relayWith(t, 1);
  assert.equal((await apply(relay, 9, {})).status, 200);
  relay.daemons["host-a"].state.messages = [mailRow(300)];
  let other: Promise<{ status: number; body: Json }> | undefined;
  relay.daemons["host-b"].state.behavior = async (call, _res, data) => {
    // The first request has seen the message. Now the second one moves it completely.
    const looks = relay.daemons["host-b"].calls.filter(({ step, body }) => step === "observe" && (body.request as Json).request_id === id(2)).length;
    if (!other && call.step === "observe" && looks === 2) { other = apply(relay, 3); assert.deepEqual(states((await other).body), ["delivered"]); }
    return data;
  };
  assert.deepEqual(states((await apply(relay)).body), ["delivered"], "the result of the other request counts");
  assert.ok(other);
  assertSettled(relay, 2);
  assert.equal(kinds(relay, "effect-opened").filter(event => (event.payload as { target: Json }).target.source_message_id === id(300)).length, 1);
});

test("a fresh key never continues the open pair of another key", async t => {
  const relay = await relayWith(t, 1);
  const { state } = relay.daemons["host-b"];
  state.intercept = (call, res) => { if (call.step === "observe") return false; res.destroy(); return true; };
  assertRefused(await apply(relay), ...unavailable("host-b", "unreachable"));
  state.intercept = null;
  assert.deepEqual(states((await apply(relay, 3)).body), ["delivered"]);
  const requests = new Map<string, unknown>();
  for (const { effect, body } of relay.daemons["host-a"].calls) {
    const { request_id } = body.request as Json;
    assert.equal(requests.get(effect) ?? request_id, request_id, "an effect belongs to one request");
    requests.set(effect, request_id);
  }
  assertSettled(relay, 1);
});
