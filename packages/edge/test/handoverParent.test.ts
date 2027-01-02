// The parent change of a direct child over real HTTP. The fixture daemon of the child owns the only write.
import { strict as assert } from "node:assert";
import type { ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import { HandoverAudit } from "../src/handover/audit.ts";
import type { HandoverEvent } from "../src/handover/events.ts";
import { Ledger } from "../src/handover/ledger.ts";
import { id } from "./support/handoverFixture.ts";
import { events, fillJournal, kinds, stopAfter } from "./support/handoverJournal.ts";
import {
  answer, assertRefused, AUTHORITY, child, destination, handoverRelay, holdFirst, LAST_REVISION, lineage, mailRow, MACHINES, MAX_U64, PEER_TEXT, session, source, u64,
  type Machine, type Relay, type RelayOptions,
} from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
const unavailable = (machine: string, cause: string) => [503, "handover-evidence-unavailable", { machine, cause }] as const;
const refuse = (res: ServerResponse, status: number, code: string, details: Json = {}): void => answer(res, status, { ok: false, error: { code, message: PEER_TEXT, details } });

/** A handover whose first batch is settled, so a child may move. The call logs start empty. */
async function readyRelay(t: TestContext, options: RelayOptions = {}): Promise<Relay> {
  const relay = await handoverRelay(t, options);
  assert.equal((await relay.send("transfer", relay.transfer({ apply: true }))).status, 200);
  for (const daemon of Object.values(relay.daemons)) daemon.calls.length = 0;
  return relay;
}
const move = (relay: Relay, request = 50, overrides: Json = {}) => relay.send("parent", relay.parent({ request_id: id(request), ...overrides }));
const steps = (relay: Relay, machine: Machine, step: string) => relay.daemons[machine].calls.filter(call => call.step === step);
const childEffects = (relay: Relay) => kinds(relay, "effect-opened").filter(({ payload }) => (payload as { target: Json }).target.kind === "child");
const decisions = (relay: Relay) => childEffects(relay).map(({ effect_id }) => (kinds(relay, "effect-decided").find(event => event.effect_id === effect_id)?.payload as Json | undefined)?.result ?? null);

/** The child has moved exactly once, or not at all, and no host holds an open reservation. */
function assertMoved(relay: Relay, moved: boolean, owned = relay.owned, name = ""): void {
  assert.deepEqual([owned.parent, owned.moves.length], [moved ? destination : source, moved ? 1 : 0], name);
  for (const daemon of Object.values(relay.daemons)) {
    for (const effect of daemon.effects.values()) assert.notEqual(effect.state, "prepared", `${name} ${daemon.machine} holds an open reservation`);
  }
}

for (const [coordinator, home] of [["host-c", "host-d"], ["host-a", "host-d"], ["host-b", "host-d"], ["host-d", "host-d"], ["host-c", "host-a"], ["host-c", "host-b"], ["host-a", "host-a"]] as const) {
  test(`a child on ${home} moves once with the coordinator on ${coordinator}, and a repeat changes nothing`, async t => {
    const relay = await readyRelay(t, { coordinator });
    const identity = session(home, `child-of-${home}`);
    relay.claim("owner-1", identity);
    const owned = relay.adopt(identity, LAST_REVISION);
    const first = await move(relay, 50, { child: identity });
    const { apply: _apply, final: _final, ...common } = relay.transfer({ request_id: id(50) });
    assert.deepEqual([first.status, first.body], [200, { ok: true, data: { ...common, session_id: identity.session_id, lineage: lineage(owned) } }], first.text);
    assert.ok(first.text.includes(`"parent_revision":${MAX_U64}`), "the revision is exact");
    assertMoved(relay, true, owned);
    const required = [...new Set(["host-a", "host-b", coordinator, home])].sort();
    assert.deepEqual(MACHINES.filter(machine => relay.daemons[machine].calls.length > 0), required);
    for (const machine of required as Machine[]) {
      assert.deepEqual(relay.daemons[machine].calls.map(call => call.step), ["observe", "prepare", "prepare", "commit"], machine);
      assert.equal("runtimes" in steps(relay, machine, "commit")[0]!.body, machine === home, "only the writer gets the endpoints");
    }

    const sequence = relay.sequence();
    await relay.restart();
    const again = await move(relay, 50, { child: identity });
    assert.deepEqual([again.status, again.body, relay.sequence()], [200, first.body, sequence]);
    assert.deepEqual(required.map(machine => relay.daemons[machine as Machine].calls.length), required.map(machine => machine === home ? 5 : 4), "only the writer is read back");
    assertMoved(relay, true, owned);
  });
}

test("the journal has the policy, the earlier parent and the new revision, and the audit has the move", async t => {
  const relay = await readyRelay(t);
  const sequence = relay.sequence()!;
  assert.equal((await move(relay)).status, 200);
  const recorded = events(relay).filter(event => event.sequence > sequence);
  assert.deepEqual(recorded.map(({ kind }) => kind), ["request-bound", "effect-opened", "effect-reserved", "effect-decided", ...Array(4).fill("effect-settled")]);
  const [request, opened, reserved] = recorded.map(({ payload }) => payload as Json);
  assert.deepEqual([request!.operation, request!.final], ["parent", false]);
  assert.deepEqual(opened!.target, { kind: "child", child, runtime_generation: MAX_U64, if_revision: LAST_REVISION });
  assert.deepEqual([reserved!.parent_before, reserved!.delivery], [source, null]);
  assert.deepEqual((reserved!.reservations as Json[]).map(({ machine, lifecycle_enforced }) => [machine, lifecycle_enforced]), ["host-a", "host-b", "host-c", "host-d"].map(machine => [machine, false]));
  const settled = recorded.slice(4).map(({ payload }) => payload as Json);
  assert.deepEqual(settled.map(({ machine }) => machine)[0], "host-d", "the write comes first");
  assert.deepEqual(settled.map(event => event.lineage), [{ parent: destination, parent_revision: MAX_U64 }, null, null, null]);

  const attempt = relay.audit().at(-1)!;
  assert.deepEqual([attempt.retention, attempt.operation, attempt.result, attempt.child, attempt.if_revision], ["mutation", "parent", "applied", child, LAST_REVISION]);
  const [record] = relay.query("SELECT record FROM handover_audit_effects").map(row => JSON.parse(row.record as string) as Json).filter(({ target }) => (target as Json).kind === "child");
  assert.deepEqual([record!.result, (record!.target as Json).child, record!.parent_revision], ["commit", child, MAX_U64]);
});

test("a child waits until one batch of the handover has moved completely", async t => {
  const relay = await handoverRelay(t);
  const early = async (name: string): Promise<void> => {
    for (const daemon of Object.values(relay.daemons)) daemon.calls.length = 0;
    const sequence = relay.sequence();
    assertRefused(await move(relay), 409, "handover-order-invalid", {}, name);
    assert.equal(childEffects(relay).length, 0, name);
    assert.equal(relay.sequence(), sequence, name);
    assert.equal(steps(relay, "host-d", "observe").length, 0, name);
  };
  await early("no handover");
  assert.equal(relay.audit().at(-1)!.retention, "routine");
  relay.daemons["host-a"].state.messages = [mailRow(100), mailRow(101)];
  relay.daemons["host-b"].state.intercept = (call, res) => {
    if ((call.body.delivery as Json | undefined)?.source_message_id !== id(101)) return false;
    refuse(res, 422, "quota-exceeded");
    return true;
  };
  assert.equal((await relay.send("transfer", relay.transfer({ apply: true }))).status, 200);
  await early("a message was refused");
  relay.daemons["host-b"].state.intercept = null;
  assert.equal((await relay.send("transfer", relay.transfer({ apply: true, request_id: id(3) }))).status, 200);
  relay.daemons["host-a"].state.messages = [mailRow(102)];
  relay.daemons["host-b"].state.intercept = (call, res) => { if (!call.body.delivery) return false; refuse(res, 422, "quota-exceeded"); return true; };
  assert.equal((await relay.send("transfer", relay.transfer({ apply: true, request_id: id(4) }))).status, 200);
  assert.equal((await move(relay)).status, 200, "later mail does not block a child");
  assertMoved(relay, true);
});

test("a message that the source itself cannot offer also needs a clean batch before a child moves", async t => {
  for (const state of ["blocked", "rejected"]) {
    const relay = await handoverRelay(t);
    relay.daemons["host-a"].state.messages = [mailRow(100, { state, reason: "message-forward-loop" })];
    assert.equal((await relay.send("transfer", relay.transfer({ apply: true }))).status, 200);
    assertRefused(await move(relay), 409, "handover-order-invalid", {}, state);
    relay.daemons["host-a"].state.messages = [];
    assert.equal((await relay.send("transfer", relay.transfer({ apply: true }))).status, 200);
    assertRefused(await move(relay), 409, "handover-order-invalid", {}, "the batch of a key does not change");
    assert.equal((await relay.send("transfer", relay.transfer({ apply: true, request_id: id(3) }))).status, 200);
    relay.daemons["host-a"].state.messages = [mailRow(101, { state, reason: "message-forward-loop" })];
    assert.equal((await relay.send("transfer", relay.transfer({ apply: true, request_id: id(4) }))).status, 200);
    assert.equal((await move(relay)).status, 200, "one clean batch is enough");
    assertMoved(relay, true);
  }
});

test("a child does not move under a pair that is not held on every host", async t => {
  const relay = await handoverRelay(t);
  relay.daemons["host-b"].state.intercept = (call, res) => { if (call.step !== "prepare") return false; refuse(res, 409, "lifecycle-changed"); return true; };
  assertRefused(await relay.send("transfer", relay.transfer({ apply: true })), 409, "lifecycle-changed");
  relay.daemons["host-b"].state.intercept = null;
  assertRefused(await move(relay), 409, "handover-order-invalid", {}, "the pair was given up");
  relay.daemons["host-b"].state.intercept = (call, res) => { if (call.step !== "commit" && call.step !== "inspect") return false; res.destroy(); return true; };
  assertRefused(await relay.send("transfer", relay.transfer({ apply: true, request_id: id(3) })), ...unavailable("host-b", "unreachable"));
  assertRefused(await move(relay), ...unavailable("host-b", "unreachable"), "the pair is not confirmed");
  assert.equal(childEffects(relay).length, 0);
  relay.daemons["host-b"].state.intercept = null;
  assert.equal((await move(relay)).status, 200);
});

test("an empty batch does not let a child move before the pair is held", async t => {
  const relay = await handoverRelay(t);
  relay.daemons["host-a"].state.messages = [];
  const records = stopAfter(t, relay);
  records.left = 4;
  await relay.send("transfer", relay.transfer({ apply: true }));
  assert.equal(events(relay).at(-1)!.kind, "effect-opened");
  await relay.restart();
  records.left = Infinity;
  assertRefused(await move(relay), 409, "handover-order-invalid");
  assert.equal(childEffects(relay).length, 0);
  assertMoved(relay, false);
});

test("children may move only from the last confirmation of the pair and the batch", async t => {
  for (const messages of [[], [mailRow(100)]]) {
    const relay = await handoverRelay(t);
    relay.daemons["host-a"].state.messages = messages;
    assert.equal((await relay.send("transfer", relay.transfer({ apply: true }))).status, 200);
    const [bound, ...later] = events(relay);
    const ledger = new Ledger((bound as HandoverEvent<"handover-bound">).payload);
    for (const event of later) {
      assert.equal(ledger.childrenMayMove, false, `${messages.length} messages, before record ${event.sequence}`);
      ledger.apply(event);
    }
    assert.equal(ledger.childrenMayMove, true);
  }
});

test("only the host of the child can refuse the child itself", async t => {
  const relay = await readyRelay(t);
  const sequence = relay.sequence();
  const writer = [
    [403, "lineage-set-parent-forbidden", {}], [400, "lineage-invalid", {}], [400, "lineage-depth-exceeded", {}],
    [409, "lineage-revision-conflict", { current_revision: u64(MAX_U64) }],
  ] as const;
  for (const [status, code, details] of writer) for (const machine of ["host-a", "host-b", "host-c", "host-d"] as const) {
    relay.daemons[machine].state.intercept = (_call, res) => { refuse(res, status, code, { ...details, note: PEER_TEXT }); return true; };
    const reply = await move(relay);
    if (machine === "host-d") assertRefused(reply, status, code, details, code);
    else assertRefused(reply, ...unavailable(machine, "missing-evidence"), `${code} ${machine}`);
    relay.daemons[machine].state.intercept = null;
  }
  for (const machine of ["host-a", "host-b", "host-c", "host-d"] as const) {
    relay.daemons[machine].state.intercept = (_call, res) => { refuse(res, 403, "handover-lifecycle-denied"); return true; };
    assertRefused(await move(relay), ...unavailable(machine, "missing-evidence"), `${machine} is not asked for an approval yet`);
    relay.daemons[machine].state.intercept = (_call, res) => { refuse(res, 400, "role-requires-root"); return true; };
    const reply = await move(relay);
    if (machine === "host-a" || machine === "host-b") assertRefused(reply, 400, "role-requires-root", {}, machine);
    else assertRefused(reply, ...unavailable(machine, "missing-evidence"), `${machine} has no endpoint`);
    relay.daemons[machine].state.intercept = null;
  }
  for (const current_revision of [undefined, -1, 1.5, PEER_TEXT, null, u64("18446744073709551616")]) {
    relay.daemons["host-d"].state.intercept = (_call, res) => { refuse(res, 409, "lineage-revision-conflict", { current_revision }); return true; };
    assertRefused(await move(relay), ...unavailable("host-d", "missing-evidence"), JSON.stringify(current_revision));
  }
  relay.daemons["host-d"].state.intercept = (_call, res) => { refuse(res, 200, "lineage-invalid"); return true; };
  assertRefused(await move(relay), ...unavailable("host-d", "missing-evidence"), "a code with another status");
  assert.equal(relay.sequence(), sequence, "no refusal leaves a record");

  relay.daemons["host-d"].state.intercept = null;
  relay.daemons["host-a"].state.intercept = (_call, res) => { refuse(res, 403, "lineage-set-parent-forbidden"); return true; };
  assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable("host-a", "missing-evidence"), "a transfer has no child");
});

test("the exact child, launch, generation and revision must match", async t => {
  const relay = await readyRelay(t);
  const sequence = relay.sequence();
  assertRefused(await move(relay, 50, { if_revision: 0 }), 409, "lineage-revision-conflict", { current_revision: u64(LAST_REVISION) });
  assertRefused(await move(relay, 50, { runtime_generation: 1 }), 409, "session-incarnation-conflict");
  relay.owned.parent = session("host-a", "another-parent");
  assertRefused(await move(relay), 403, "lineage-set-parent-forbidden");
  relay.owned.parent = source;
  const change = (edit: (runtime: Json) => Json | null) => {
    relay.daemons["host-d"].state.behavior = (_call, _res, data) => ({ ...data, runtimes: (data.runtimes as Json[]).flatMap(runtime => edit(runtime) ?? []) });
  };
  change(() => null);
  assertRefused(await move(relay), ...unavailable("host-d", "missing-evidence"), "no proof of the child");
  change(runtime => ({ ...runtime, runtime_generation: 7 }));
  assertRefused(await move(relay), 409, "session-incarnation-conflict", {}, "the host names another generation");
  relay.daemons["host-d"].state.behavior = null;
  const restarted = (_call: unknown, _res: unknown, data: Json) => ({ ...data, runtimes: (data.runtimes as Json[]).map(runtime => ({ ...runtime, runtime_generation: 7 })) });
  for (const machine of ["host-a", "host-b"] as const) {
    relay.daemons[machine].state.behavior = restarted;
    assertRefused(await move(relay), 409, "session-incarnation-conflict", {}, `an endpoint on ${machine} restarted`);
    relay.daemons[machine].state.behavior = null;
  }
  assert.equal(relay.sequence(), sequence);
  assertMoved(relay, false);
});

test("every required host must have the same lifecycle policy", async t => {
  const relay = await readyRelay(t);
  const sequence = relay.sequence();
  const hosts = ["host-a", "host-b", "host-c", "host-d"] as const;
  const enforce = (...on: readonly Machine[]): void => { for (const machine of hosts) Object.assign(relay.daemons[machine].state, { enforced: on.includes(machine), managed: on.includes(machine) ? machine !== "host-c" : null }); };
  for (const [on, differing] of [[["host-d"], "host-a"], [["host-a", "host-d"], "host-b"], [["host-b"], "host-b"], [["host-b", "host-c"], "host-b"], [["host-a", "host-b", "host-c"], "host-a"], [["host-c"], "host-c"]] as const) {
    enforce(...on);
    assertRefused(await move(relay), ...unavailable(differing, "policy-mismatch"), on.join());
  }
  enforce(...hosts);
  relay.daemons["host-b"].state.managed = null;
  assertRefused(await move(relay), ...unavailable("host-b", "missing-evidence"), "an enforcing host must classify its sessions");
  enforce();
  for (const lifecycle_enforced of [undefined, null, "off"]) {
    relay.daemons["host-c"].state.behavior = (_call, _res, data) => ({ ...data, lifecycle_enforced });
    assertRefused(await move(relay), ...unavailable("host-c", "stage-mismatch"), String(lifecycle_enforced));
  }
  relay.daemons["host-c"].state.behavior = null;
  assert.equal(relay.sequence(), sequence);

  relay.daemons["host-c"].state.behavior = (call, _res, data) => call.step === "prepare" ? { ...data, lifecycle_enforced: true, runtimes: (data.runtimes as Json[]).map(runtime => ({ ...runtime, lifecycle_managed: true })) } : data;
  assertRefused(await move(relay), ...unavailable("host-c", "policy-mismatch"), "the policy changed after the first look");
  assert.deepEqual(decisions(relay), ["abort"]);
  assertMoved(relay, false);
  relay.daemons["host-c"].state.behavior = null;
  enforce(...hosts);
  assert.equal((await move(relay)).status, 200, "every host enforces");
  assert.deepEqual(((kinds(relay, "effect-reserved").at(-1)!.payload as Json).reservations as Json[]).map(({ lifecycle_enforced }) => lifecycle_enforced), [true, true, true, true]);
});

test("each refusal of a reservation counts only from a host with that part, and the child stays", async t => {
  const local = session("host-a", "local-child"), beside = session("host-b", "child-beside-the-successor");
  for (const [identity, reporters] of [[child, { "lineage-revision-conflict": ["host-d"], "handover-lifecycle-denied": ["host-b", "host-d"] }],
    [local, { "lineage-revision-conflict": ["host-a"], "handover-lifecycle-denied": ["host-a", "host-b"] }],
    [beside, { "lineage-revision-conflict": ["host-b"], "handover-lifecycle-denied": ["host-b"] }]] as const) {
    const relay = await readyRelay(t);
    relay.claim("owner-1", identity);
    const owned = identity === child ? relay.owned : relay.adopt(identity, LAST_REVISION);
    const hosts = [...new Set(["host-a", "host-b", "host-c", identity.machine as Machine])] as Machine[];
    for (const round of [1, 2]) for (const [code, allowed] of Object.entries(reporters)) for (const machine of hosts) {
      let prepared = 0;
      relay.daemons[machine].state.intercept = (call, res) => {
        if (call.step !== "prepare" || (prepared += 1) < round) return false;
        refuse(res, code === "lineage-revision-conflict" ? 409 : 403, code, { current_revision: 3 });
        return true;
      };
      const reply = await move(relay, 50, { child: identity });
      const name = `${identity.session_id} ${code} ${machine} round ${round}`;
      if (!(allowed as readonly string[]).includes(machine)) assertRefused(reply, ...unavailable(machine, "missing-evidence"), name);
      else if (code === "lineage-revision-conflict") assertRefused(reply, 409, code, { current_revision: 3 }, name);
      else assertRefused(reply, 403, code, {}, name);
      relay.daemons[machine].state.intercept = null;
      assert.equal(decisions(relay).at(-1), "abort", name);
      assertMoved(relay, false, owned, name);
    }
    assert.equal((await move(relay, 50, { child: identity })).status, 200, "the same key can succeed later");
    assertMoved(relay, true, owned);
  }
});

test("nothing is decided without a complete second round of reservations in time", async t => {
  const relay = await readyRelay(t, { limits: { roundMs: 300 } });
  const second = (act: (res: ServerResponse) => void) => {
    let prepared = 0;
    return (call: { step: string }, res: ServerResponse): boolean => {
      if (call.step === "inspect" && prepared > 1) { res.destroy(); return true; }
      if (call.step !== "prepare" || (prepared += 1) !== 2) return false;
      act(res);
      return true;
    };
  };
  for (const machine of ["host-a", "host-b", "host-c", "host-d"] as const) {
    relay.daemons[machine].state.intercept = second(res => { res.destroy(); });
    assertRefused(await move(relay), ...unavailable(machine, "unreachable"), "a missing answer");
    assert.equal(decisions(relay).at(-1), null, "a missing answer decides nothing");
    relay.daemons[machine].state.intercept = null;
  }
  const open = childEffects(relay).at(-1)!.effect_id!;

  // The next attempt gives the open effect up, and looks and reserves again under a new one.
  let round = 0;
  relay.daemons["host-c"].state.behavior = async (call, _res, data) => {
    if (call.step === "prepare" && (round += 1) === 2) await new Promise(resolve => setTimeout(resolve, 400));
    return data;
  };
  for (const daemon of Object.values(relay.daemons)) daemon.calls.length = 0;
  assert.equal((await move(relay)).status, 200);
  assert.deepEqual(decisions(relay), ["abort", "abort", "abort", "abort", "commit"]);
  assert.equal(relay.daemons["host-d"].effects.get(open)!.state, "aborted");
  for (const machine of ["host-a", "host-b", "host-c", "host-d"] as const) {
    assert.deepEqual(relay.daemons[machine].calls.filter(call => call.effect !== open).map(call => call.step), ["observe", "prepare", "prepare", "prepare", "commit"], `${machine} repeats a round that took too long`);
  }
  assertMoved(relay, true);
});

test("the last round decides what is compared and what the writer gets", async t => {
  const relay = await readyRelay(t);
  const last = (machine: Machine, edit: (data: Json) => Json): void => {
    let prepared = 0;
    relay.daemons[machine].state.behavior = (call, _res, data) => call.step === "prepare" && (prepared += 1) === 2 ? edit(data) : data;
  };
  const runtimes = (change: Json) => (data: Json): Json => ({ ...data, runtimes: (data.runtimes as Json[]).map(runtime => ({ ...runtime, ...change })) });
  for (const [name, machine, edit, expected] of [
    ["a policy change", "host-c", (data: Json) => ({ ...runtimes({ lifecycle_managed: true })(data), lifecycle_enforced: true }), unavailable("host-c", "policy-mismatch")],
    ["a restarted successor", "host-b", runtimes({ runtime_generation: 7 }), [409, "session-incarnation-conflict", {}]],
    ["a stopped successor", "host-b", runtimes({ stopped: true, ready: false }), [503, "coordination-unavailable", {}]],
    ["a stopped coordinator", "host-c", runtimes({ stopped: true, ready: false }), unavailable("host-c", "missing-evidence")],
  ] as const) {
    last(machine, edit);
    assertRefused(await move(relay), ...expected, name);
    assert.equal(decisions(relay).at(-1), "abort", name);
    assertMoved(relay, false, relay.owned, name);
    relay.daemons[machine].state.behavior = null;
  }
  last("host-b", runtimes({ display_revision: u64(MAX_U64) }));
  relay.daemons["host-d"].state.intercept = (call, res) => { if (call.step !== "commit") return false; refuse(res, 400, "handover-invalid"); return true; };
  assertRefused(await move(relay), 409, "handover-reconcile-required");
  const sent = steps(relay, "host-d", "commit").at(-1)!.body.runtimes as Json[];
  assert.deepEqual(sent.map(({ identity, display_revision }) => [identity, display_revision]), [[source, 0], [destination, u64(MAX_U64)]]);
});

test("a refusal counts only once the host has said what it holds, and a retry opens a new effect", async t => {
  for (const [machine, status, code] of [["host-d", 409, "lineage-revision-conflict"], ["host-b", 403, "handover-lifecycle-denied"], ["host-a", 400, "role-requires-root"]] as const) {
    const relay = await readyRelay(t);
    let refused = false;
    relay.daemons[machine].state.intercept = (call, res) => {
      if (call.step === "observe") return false;
      if (refused || call.step !== "prepare") res.destroy();
      else { refused = true; refuse(res, status, code, { current_revision: u64("9") }); }
      return true;
    };
    assertRefused(await move(relay), ...unavailable(machine, "unreachable"), machine);
    assert.deepEqual(decisions(relay), [null], "the open question is not decided");
    relay.daemons[machine].state.intercept = null;
    assert.equal((await move(relay)).status, 200, machine);
    assert.equal((await move(relay)).status, 200, "a repeat returns the later, decided effect");
    assert.deepEqual(decisions(relay), ["abort", "commit"], "an undecided effect is never continued");
    assert.equal(new Set(childEffects(relay).map(({ effect_id }) => effect_id)).size, 2);
    assertMoved(relay, true);
  }
});

test("a host that reserved and then refuses to say what it holds leaves the question open", async t => {
  for (const [machine, round] of [["host-d", 1], ["host-b", 2]] as const) {
    const relay = await readyRelay(t);
    let prepared = 0;
    relay.daemons[machine].state.behavior = (call, res, data) => {
      if (call.step === "observe" || (call.step === "prepare" && (prepared += 1) < round)) return data;
      refuse(res, 403, "handover-owner-mismatch");
      return null;
    };
    assertRefused(await move(relay), 409, "handover-reconcile-required", {}, machine);
    assert.equal(relay.audit().at(-1)!.machine, machine, "the audit names the host");
    assert.deepEqual(decisions(relay), [null], "the open question is not decided");
    assert.equal(relay.daemons[machine].effects.get(childEffects(relay)[0]!.effect_id!)!.state, "prepared");
    relay.daemons[machine].state.behavior = null;
    assert.equal((await move(relay)).status, 200, machine);
    assert.deepEqual(decisions(relay), ["abort", "commit"]);
    assertMoved(relay, true);
  }
});

test("a retry waits until every host has confirmed the abort of the earlier attempt", async t => {
  const relay = await readyRelay(t);
  relay.daemons["host-d"].state.intercept = (call, res) => { if (call.step !== "prepare") return false; refuse(res, 409, "lifecycle-changed"); return true; };
  for (const machine of ["host-a", "host-b", "host-c"] as const) {
    relay.daemons[machine].state.intercept = (call, res) => { if (call.step !== "abort") return false; res.destroy(); return true; };
    const before = childEffects(relay).length;
    assertRefused(await move(relay), 409, "handover-reconcile-required", {}, machine);
    assertRefused(await move(relay), 409, "handover-reconcile-required", {}, machine);
    assert.equal(childEffects(relay).length, before + 1, `${machine}: no second effect`);
    relay.daemons[machine].state.intercept = null;
  }
  relay.daemons["host-d"].state.intercept = null;
  assert.equal((await move(relay)).status, 200);
  assertMoved(relay, true);
});

test("a refusal after the recorded commit never looks like a refused move", async t => {
  const relay = await readyRelay(t);
  for (const machine of ["host-d", "host-a"] as const) {
    relay.daemons[machine].state.intercept = (call, res) => { if (call.step !== "commit") return false; refuse(res, 409, "lifecycle-changed"); return true; };
  }
  assertRefused(await move(relay), 409, "handover-reconcile-required");
  assert.equal(relay.audit().at(-1)!.machine, "host-d", "the audit names the host");
  assert.deepEqual(decisions(relay), ["commit"]);
  assert.equal(relay.owned.moves.length, 0);
  relay.daemons["host-d"].state.intercept = null;
  assertRefused(await move(relay), 409, "handover-reconcile-required");
  assert.equal(relay.owned.moves.length, 1, "the write is done, but one host still waits");
  relay.daemons["host-a"].state.intercept = null;
  relay.daemons["host-c"].state.intercept = (call, res) => { if (call.step !== "commit") return false; refuse(res, 401, "coordination-unauthorized"); return true; };
  assertRefused(await move(relay), 409, "handover-reconcile-required");
  assert.equal(relay.audit().at(-1)!.machine, "host-c", "also when the capability of the coordinator is refused");
  relay.daemons["host-c"].state.intercept = null;
  // The next operation on this handover finishes it, also under another key.
  assert.equal((await relay.send("transfer", relay.transfer({ apply: true, request_id: id(3) }))).status, 200);
  assertMoved(relay, true);
  assert.equal(MACHINES.flatMap(machine => steps(relay, machine, "abort")).length, 0);
  assert.equal((await move(relay)).status, 200);
});

test("a repeat of a finished move never looks like a refused move when its host refuses to read it back", async t => {
  const relay = await readyRelay(t);
  const first = await move(relay);
  for (const [status, code] of [[403, "handover-owner-mismatch"], [403, "handover-role-invalid"], [409, "session-incarnation-conflict"]] as const) {
    relay.daemons["host-d"].state.intercept = (_call, res) => { refuse(res, status, code); return true; };
    assertRefused(await move(relay), 409, "handover-reconcile-required", {}, code);
    assert.equal(relay.audit().at(-1)!.machine, "host-d", "the audit names the host");
  }
  relay.daemons["host-d"].state.intercept = null;
  assert.deepEqual((await move(relay)).body, first.body);
  assertMoved(relay, true);
});

test("a late copy of a move that another edge has finished never looks like a refused one", async t => {
  for (const [machine, status, code] of [["host-d", 409, "lineage-revision-conflict"], ["host-b", 403, "handover-owner-mismatch"], ["host-a", 409, "session-incarnation-conflict"]] as const) {
    const relay = await readyRelay(t);
    const other = await relay.second();
    const late = holdFirst(relay.daemons[machine], "observe");
    const first = move(relay);
    await late.reached;
    const done = await relay.send("parent", relay.parent({ request_id: id(50) }), { to: other });
    assert.equal(done.status, 200, done.text);
    const sequence = relay.sequence();
    late.release((_call, res) => { refuse(res, status, code, { current_revision: u64(MAX_U64) }); });
    assertRefused(await first, 409, "handover-reconcile-required", {}, code);
    const { machine: host, refused } = relay.audit().at(-1)!;
    assert.deepEqual([host, refused], [machine, code], "the audit has the original refusal");
    assert.equal(relay.sequence(), sequence, code);
    assert.deepEqual((await move(relay)).body, done.body);
    assertMoved(relay, true);
  }
});

test("the opener of a child can have any launch that the lineage contract allows", async t => {
  const relay = await readyRelay(t);
  const { machine, session_id, session_created_at } = source;
  const withOpener = (opener: Json): void => {
    relay.daemons["host-d"].state.behavior = (_call, _res, data) => data.lineage ? { ...data, lineage: { ...data.lineage as Json, opener } } : data;
  };
  for (const launch of ["", "x".repeat(129), "launch\n1", "launch-é", 1, null]) {
    withOpener({ machine, session_id, session_created_at, session_incarnation: launch });
    assertRefused(await move(relay), 409, "handover-reconcile-required", {}, String(launch));
  }
  for (const opener of [{ machine, session_id, session_created_at }, ...["launch/1", " ~", "x".repeat(128)].map(launch => ({ machine, session_id, session_created_at, session_incarnation: launch }))]) {
    withOpener(opener);
    const reply = await move(relay);
    assert.deepEqual([reply.status, ((reply.body.data as Json)?.lineage as Json)?.opener], [200, opener], reply.text);
  }
  assertMoved(relay, true);
});

test("the writer must return exactly the recorded change", async t => {
  const relay = await readyRelay(t);
  const wrong = (value: Json): Json[] => [
    { lineage: undefined }, { lineage: null }, { lineage: { ...value, parent: source } }, { lineage: { ...value, parent: null } }, { lineage: { ...value, parent_revision: u64(LAST_REVISION) } },
    { lineage: { ...value, parent: { ...destination, session_incarnation: "earlier-launch" } } }, { lineage: { ...value, note: PEER_TEXT } }, { lineage: { ...value, budget: {} } },
    { lineage: { ...value, starter: { kind: PEER_TEXT, via: "cli" } } },
  ];
  const count = wrong({}).length;
  for (let index = 0; index < count; index += 1) {
    relay.daemons["host-d"].state.behavior = (call, _res, data) => call.step === "observe" || call.step === "prepare" || !data.lineage ? data : { ...data, ...wrong(data.lineage as Json)[index] };
    const reply = await move(relay);
    assertRefused(reply, 409, "handover-reconcile-required", {}, String(index));
    assert.equal(relay.audit().at(-1)!.machine, "host-d", "the audit names the host");
    assert.equal(kinds(relay, "effect-settled").filter(({ payload }) => (payload as Json).lineage).length, 0, "an unproved move is not settled");
  }
  relay.daemons["host-d"].state.behavior = null;
  assert.equal((await move(relay)).status, 200);
  assertMoved(relay, true);

  // A later answer has to match the same record.
  relay.daemons["host-d"].state.behavior = (_call, _res, data) => ({ ...data, lineage: { ...data.lineage as Json, parent: source } });
  assertRefused(await move(relay), ...unavailable("host-d", "missing-evidence"));
  relay.daemons["host-d"].state.behavior = null;
  relay.daemons["host-d"].state.intercept = (_call, res) => { res.destroy(); return true; };
  assertRefused(await move(relay), ...unavailable("host-d", "unreachable"), "a result is never answered from memory");
});

test("a repeat returns its own result after the child has moved on", async t => {
  const relay = await readyRelay(t);
  const first = await move(relay);
  relay.owned.parent = session("host-a", "another-parent");
  relay.owned.revision = "99";
  assert.deepEqual((await move(relay)).body, first.body);
  assertRefused(await move(relay, 51, { if_revision: 99 }), 403, "lineage-set-parent-forbidden");
});

test("a request key has one child and one route", async t => {
  const relay = await readyRelay(t);
  const other = session("host-d", "other-child");
  relay.claim("owner-1", other);
  relay.adopt(other);
  assertRefused(await move(relay, 2), 409, "handover-binding-conflict", {}, "the key of a transfer");
  assert.equal((await move(relay)).status, 200);
  const sequence = relay.sequence();
  for (const overrides of [{ child: other }, { if_revision: 0 }, { runtime_generation: 1 }]) assertRefused(await move(relay, 50, overrides), 409, "handover-binding-conflict", {}, JSON.stringify(overrides));
  assertRefused(await relay.send("transfer", relay.transfer({ apply: true, request_id: id(50) })), 409, "handover-binding-conflict");
  const successor = session("host-b", "other-successor");
  relay.claim("owner-1", successor);
  assertRefused(await move(relay, 51, { destination: successor }), 409, "handover-binding-conflict", {}, "another successor");
  assertRefused(await move(relay, 52, { handover_id: id(8) }), 409, "handover-binding-conflict", {}, "another handover of the same pair");
  assert.equal(relay.sequence(), sequence);
  assert.equal((await move(relay, 53, { child: other, if_revision: 0 })).status, 200, "a second child has its own key");
});

test("identical and competing requests at the same time move the child once", async t => {
  const relay = await readyRelay(t);
  const replies = await Promise.all([move(relay), move(relay), move(relay, 51)]);
  for (const reply of replies) assert.ok(reply.status === 200 || ["handover-reconcile-required", "lineage-revision-conflict", "lineage-set-parent-forbidden", "lifecycle-changed"].includes((reply.body.error as Json).code as string), reply.text);
  const results = [await move(relay), await move(relay, 51)];
  assert.equal(results.filter(({ status }) => status === 200).length, 1, "one key has the result");
  assertMoved(relay, true);
});

test("a copy whose effect another copy has given up names no host as the cause", async t => {
  const relay = await readyRelay(t);
  const late = holdFirst(relay.daemons["host-a"], "prepare");
  const first = move(relay);
  await late.reached;
  const done = await move(relay);
  assert.equal(done.status, 200, done.text);
  const sequence = relay.sequence();
  late.release((_call, res) => { refuse(res, 409, "handover-binding-conflict"); });
  assertRefused(await first, 409, "handover-reconcile-required");
  assert.equal(relay.sequence(), sequence);
  assert.deepEqual((await move(relay)).body, done.body);
  assert.deepEqual(decisions(relay), ["abort", "commit"]);
  assertMoved(relay, true);
});

test("a host that decides without the journal is named, and the journal decides nothing", async t => {
  for (const state of ["committed", "aborted"]) {
    const relay = await readyRelay(t);
    const host = relay.daemons["host-a"].state;
    host.intercept = (call, res) => { if (call.step !== "prepare") return false; refuse(res, 409, "handover-binding-conflict"); return true; };
    host.behavior = (call, _res, data) => call.step === "inspect" ? { ...data, state } : data;
    assertRefused(await move(relay), ...unavailable("host-a", "missing-evidence"), state);
    assert.deepEqual(decisions(relay), [null], state);
    assert.deepEqual(relay.owned.moves, [], state);
  }
});

test("an attempt that is still open blocks a second one for the same child", async t => {
  const relay = await readyRelay(t);
  let release = (): void => {};
  const waiting = new Promise<void>(reached => {
    let observed = 0;
    relay.daemons["host-c"].state.behavior = async (call, _res, data) => {
      if (call.step === "observe" && (observed += 1) === 1) await new Promise<void>(resolve => { release = resolve; reached(); });
      return data;
    };
  });
  const first = move(relay);
  await waiting;
  relay.daemons["host-d"].state.intercept = (call, res) => { if (call.step === "observe") return false; res.destroy(); return true; };
  assertRefused(await move(relay, 51), ...unavailable("host-d", "unreachable"));
  release();
  assertRefused(await first, 409, "handover-reconcile-required");
  assert.deepEqual(decisions(relay), [null], "the open attempt is the only one");
  relay.daemons["host-d"].state.intercept = null;
  assert.equal((await move(relay)).status, 200);
  assertMoved(relay, true);
});

test("a key that another attempt finishes in the meantime opens no second effect", async t => {
  const other = session("host-d", "child-2");
  for (const [name, overrides, code] of [["the same child", {}, "handover-reconcile-required"], ["another child", { child: other, if_revision: 0 }, "handover-binding-conflict"]] as const) {
    const relay = await readyRelay(t);
    relay.claim("owner-1", other);
    relay.adopt(other);
    let finished: Awaited<ReturnType<typeof move>> | undefined;
    relay.daemons["host-c"].state.behavior = async (_call, _res, data) => {
      relay.daemons["host-c"].state.behavior = null;
      finished = await move(relay, 50, overrides);
      return data;
    };
    assertRefused(await move(relay), 409, code, {}, name);
    assert.equal(finished!.status, 200, name);
    assert.deepEqual(decisions(relay), ["commit"], name);
  }
});

test("a stop of the edge after each journal record of a move resumes the recorded work", async t => {
  const relay = await readyRelay(t);
  const records = stopAfter(t, relay);
  // One record binds the request, three belong to the effect and four to its hosts.
  for (let stop = 1; stop <= 8; stop += 1) {
    const identity = session("host-d", `child-${stop}`);
    relay.claim("owner-1", identity);
    const owned = relay.adopt(identity);
    const request = () => move(relay, 100 + stop, { child: identity, if_revision: 0 });
    records.left = stop;
    await request();
    assert.equal(records.left, 0, `the edge stopped after record ${stop}`);
    await relay.restart();
    records.left = Infinity;
    const reply = await request();
    assert.equal(reply.status, 200, `record ${stop}: ${reply.text}`);
    assertMoved(relay, true, owned, `record ${stop}`);
  }
});

test("a designation or a grant that is lost during the move stops it before the decision", async t => {
  const changes: readonly ((relay: Relay) => void)[] = [
    relay => relay.designate(session("host-c", "someone-else")), relay => relay.claim("owner-1", { ...child, session_incarnation: "later-launch" }),
    relay => relay.claim("owner-1", { ...destination, session_incarnation: "later-launch" }), relay => relay.place(2, { participants: ["host-a", "host-b", "host-c"] }),
  ];
  for (const [index, change] of changes.entries()) for (const step of ["observe", "prepare"]) {
    await t.test(`change ${index} during ${step}`, async t => {
      const relay = await readyRelay(t);
      relay.daemons["host-d"].state.behavior = (call, _res, data) => { if (call.step === step) change(relay); return data; };
      const reply = await move(relay);
      assert.notEqual(reply.status, 200);
      assert.deepEqual(decisions(relay), step === "observe" ? [] : ["abort"]);
      assertMoved(relay, false);
    });
  }
});

test("a coordinator that lost its designation does not get the result of a decided move", async t => {
  const relay = await readyRelay(t);
  relay.daemons["host-d"].state.behavior = (call, _res, data) => { if (call.step === "commit") relay.designate(session("host-c", "someone-else")); return data; };
  assertRefused(await move(relay), 403, "coordinator-not-current");
  assertMoved(relay, true);
  assertRefused(await move(relay), 403, "coordinator-not-current");
  relay.designate(relay.coordinator);
  assert.equal((await move(relay)).status, 200);
});

test("a lost answer of a move is not disclosed to a coordinator that lost its designation before it", async t => {
  for (const lost of ["prepare", "commit"]) {
    const relay = await readyRelay(t);
    relay.daemons["host-d"].state.intercept = (call, res) => {
      if (call.step === "observe" || (lost === "commit" && call.step === "prepare")) return false;
      relay.designate(session("host-c", "someone-else"));
      res.destroy();
      return true;
    };
    for (const attempt of ["the move", "its recovery"]) {
      relay.designate(relay.coordinator);
      assertRefused(await move(relay), 403, "coordinator-not-current", {}, `${attempt}, ${lost}`);
    }
  }
});

test("a retry that only finishes a decided move has its own lasting audit record", async t => {
  const relay = await readyRelay(t);
  const records = stopAfter(t, relay);
  const complete = t.mock.method(HandoverAudit.prototype, "complete", () => { throw new Error("the process has ended"); });
  records.left = 4;
  await move(relay);
  assert.deepEqual(decisions(relay), ["commit"]);
  assert.equal(relay.owned.moves.length, 0);
  complete.mock.restore();
  await relay.restart();
  records.left = Infinity;
  assert.equal((await move(relay)).status, 200);
  assert.deepEqual(relay.audit().filter(({ operation }) => operation === "parent").map(({ retention, result }) => [retention, result]), [["mutation", "interrupted"], ["mutation", "applied"]]);
  assertMoved(relay, true);
  const moves = relay.query("SELECT record FROM handover_audit_effects").map(row => JSON.parse(row.record as string) as Json).filter(({ target }) => (target as Json).kind === "child");
  assert.deepEqual(moves.map(({ result, parent_revision }) => [result, parent_revision]), [["commit", MAX_U64]], "an effect is recorded only with its result");
});

test("a coordinator that lost its designation does not learn what the hosts answered", async t => {
  for (const enforced of [true, false]) {
    const relay = await readyRelay(t);
    relay.daemons["host-d"].state.enforced = enforced;
    relay.daemons["host-d"].state.behavior = (call, _res, data) => { if (call.step === "observe") relay.designate(session("host-c", "someone-else")); return data; };
    assertRefused(await move(relay), 403, "coordinator-not-current");
    assert.deepEqual([relay.audit().at(-1)!.operation, relay.audit().at(-1)!.retention], ["parent", "routine"], "no change was intended");
  }
});

test("a newer placement is recorded before the child moves", async t => {
  const relay = await readyRelay(t);
  relay.place(2, { participants: [...relay.participants, "host-e"] });
  const sequence = relay.sequence()!;
  assert.equal((await move(relay)).status, 200);
  const added = events(relay).filter(event => event.sequence > sequence);
  assert.deepEqual(added.slice(0, 3).map(({ kind }) => kind), ["participants-expanded", "request-bound", "effect-opened"]);
  assert.equal(added[0]!.sequence, sequence + 2, "the placement itself comes before");
  assert.equal(relay.daemons["host-e"].calls.length, 0);
});

test("a slow move answers 202 with the six common members, and the same key finishes it", async t => {
  // Only this one reservation lasts beyond the limit. Every other step has time enough, also on a busy host.
  const relay = await readyRelay(t, { limits: { callMs: 4000, workMs: 2000 } });
  relay.daemons["host-d"].state.behavior = async (call, _res, data) => { if (call.step === "prepare") await new Promise(resolve => setTimeout(resolve, 2100)); return data; };
  const reply = await move(relay);
  const { apply: _apply, final: _final, ...common } = relay.transfer({ request_id: id(50) });
  assert.deepEqual([reply.status, reply.body], [202, { ok: true, data: { ...common, state: "in-progress" } }]);
  relay.daemons["host-d"].state.behavior = null;
  assert.equal((await move(relay)).status, 200);
  assertMoved(relay, true);
});

test("an effect that the direction cannot hold is refused before the child is prepared", async t => {
  const relay = await readyRelay(t);
  await relay.stop();
  const [opened] = kinds(relay, "effect-opened");
  fillJournal(relay, Array.from({ length: 1280 }, (_, index): HandoverEvent[] => {
    const effect = { handover_id: id(1), effect_id: id(50_000 + index) };
    return [
      { ...effect, kind: "effect-opened", payload: { ...opened!.payload, target: { kind: "mail", source_message_id: id(90_000 + index), source_revision: "1" } } } as HandoverEvent,
      { ...effect, kind: "effect-decided", payload: { result: "abort", reason: null } },
      ...["host-a", "host-b", "host-c"].map((machine): HandoverEvent => ({ ...effect, kind: "effect-settled", payload: { machine, state: "aborted", receipt: null, lineage: null } })),
    ];
  }).flat());
  await relay.restart();
  assertRefused(await move(relay), ...unavailable(AUTHORITY, "limit-exceeded"));
  assert.equal(steps(relay, "host-d", "prepare").length, 0);
});
