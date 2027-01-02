// A rollback gives each child that the handover moved back to the predecessor, and only those.
import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { HandoverAudit } from "../src/handover/audit.ts";
import { id } from "./support/handoverFixture.ts";
import type { HandoverEvent } from "../src/handover/events.ts";
import { fillJournal, kinds, stopAfter } from "./support/handoverJournal.ts";
import {
  assertRefused, AUTHORITY, child, destination, handoverRelay, lineage, mailRow, MACHINES, MAX_U64, PEER_TEXT, refusal, session, source, u64,
  type Child, type Machine, type Relay, type RelayOptions,
} from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
type Identity = typeof child;
const PARTICIPANTS = ["host-a", "host-b", "host-c", "host-d"] as const;
const FORBIDDEN = [403, "handover-rollback-forbidden"] as const;
const unavailable = (machine: string, cause: string) => [503, "handover-evidence-unavailable", { machine, cause }] as const;
const predecessor = (relay: Relay) => relay.endpoints.predecessor.record.identity;
const give = (relay: Relay, request: number, { identity, generation, revision }: Child, overrides: Json = {}) =>
  relay.send("parent", relay.parent({ request_id: id(request), child: identity, runtime_generation: u64(generation), if_revision: u64(revision), ...overrides }));
const back = (relay: Relay, request: number, owned: Child, overrides: Json = {}) =>
  give(relay, request, owned, { direction: "rollback", source: relay.endpoints.successor.record.identity, destination: predecessor(relay), ...overrides });
const pass = (relay: Relay, request: number, overrides: Json = {}) =>
  relay.send("transfer", relay.transfer({ direction: "rollback", apply: true, request_id: id(request), source: destination, destination: predecessor(relay), ...overrides }));
const summary = ({ body }: { body: Json }) => {
  const data = body.data as Json;
  return [data.complete, data.children && (data.children as Json[]).map(({ child: listed, if_revision }) => [(listed as Identity).session_id, if_revision]), data.scan_error && (data.scan_error as Json).details];
};
/** Unread mail of another launch keeps the handover open, so a later pass still asks the hosts. */
const keepOpen = (relay: Relay, open = true): void => { relay.daemons["host-b"].state.other = open ? 1 : 0; };
const childEffects = (relay: Relay) => kinds(relay, "effect-opened").filter(({ payload }) => ((payload as Json).target as Json).kind === "child");
const audited = (relay: Relay) => relay.query("SELECT effect_id, record FROM handover_audit_effects ORDER BY rowid").map(row => ({ key: row.effect_id as string, ...JSON.parse(row.record as string) as Json }) as Json).filter(record => record.state !== undefined);

/** A handover that moved one child for each given host, before the predecessor is back. */
async function moved(t: TestContext, hosts: readonly Machine[] = ["host-d"], options: RelayOptions = {}, revision = "7"): Promise<{ relay: Relay; children: Child[] }> {
  const relay = await handoverRelay(t, { stage: "reversible", ...options });
  relay.daemons["host-d"].state.children.length = 0;
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  assert.equal((await relay.send("transfer", relay.transfer({ apply: true }))).status, 200);
  const children: Child[] = [];
  for (const [index, host] of hosts.entries()) {
    const identity = session(host, `child-${index}`);
    relay.claim("owner-1", identity);
    children.push(relay.adopt(identity, revision));
    const reply = await give(relay, 10 + index, children.at(-1)!);
    assert.equal(reply.status, 200, reply.text);
  }
  return { relay, children };
}
/** The same after the first rollback pass. */
async function reversed(t: TestContext, hosts?: readonly Machine[], options?: RelayOptions, revision?: string): Promise<{ relay: Relay; children: Child[] }> {
  const ready = await moved(t, hosts, options, revision);
  ready.relay.resume("predecessor");
  const reply = await pass(ready.relay, 30);
  assert.equal(reply.status, 200, reply.text);
  return ready;
}
/** Changes only what one host says in a scan. */
function onScan(relay: Relay, machine: Machine, change: (data: Json) => Json): void {
  relay.daemons[machine].state.behavior = (call, _res, data) => call.body.scan ? change(data) : data;
}

for (const [coordinator, home] of [["host-c", "host-d"], ["host-d", "host-d"], ["host-c", "host-a"], ["host-c", "host-b"], ["host-a", "host-b"]] as const) {
  test(`a child on ${home} goes back once with the coordinator on ${coordinator}, and a repeat changes nothing`, async t => {
    const { relay, children: [owned] } = await reversed(t, [home], { coordinator }, "18446744073709551613");
    const before = { ...owned! };
    assert.deepEqual(summary(await pass(relay, 30)), [false, [[owned!.identity.session_id, u64("18446744073709551614")]], null]);
    for (const daemon of Object.values(relay.daemons)) daemon.calls.length = 0;
    const first = await back(relay, 31, before);
    const { apply: _apply, final: _final, ...common } = relay.transfer({ request_id: id(31), direction: "rollback", source: destination, destination: predecessor(relay) });
    assert.deepEqual([first.status, first.body], [200, { ok: true, data: { ...common, session_id: owned!.identity.session_id, lineage: lineage(owned!) } }], first.text);
    assert.deepEqual([owned!.parent, owned!.revision, owned!.moves.length], [predecessor(relay), MAX_U64, 2]);
    const required = [...new Set(["host-a", "host-b", coordinator, home])].sort();
    assert.deepEqual(MACHINES.filter(machine => relay.daemons[machine].calls.length > 0), required);
    const { request_id, direction, source: from, destination: to } = childEffects(relay).at(-1)!.payload as Json;
    assert.deepEqual([request_id, direction, (from as Json).identity, (to as Json).identity], [id(31), "rollback", destination, predecessor(relay)]);

    const sequence = relay.sequence();
    await relay.restart();
    assert.deepEqual((await back(relay, 31, before)).body, first.body);
    assertRefused(await back(relay, 32, before), ...FORBIDDEN, {}, "another key for the same return");
    assert.deepEqual([relay.sequence(), owned!.moves.length], [sequence, 2]);
    assert.deepEqual(summary(await pass(relay, 30)), [true, [], null]);
  });
}

test("a rollback lists every child that it still has to return, and no other child of the successor", async t => {
  const { relay, children } = await moved(t, ["host-a", "host-b", "host-d"]);
  const unrelated = session("host-d", "unrelated-child");
  relay.adopt(unrelated, "3").parent = destination;
  const listed = children.map(({ identity }) => [identity.session_id, 8]);
  relay.resume("predecessor");
  const sequence = relay.sequence();
  const preview = await pass(relay, 30, { apply: false });
  assert.deepEqual([...summary(preview), relay.sequence()], [false, listed, null, sequence], preview.text);
  for (const [index, owned] of children.entries()) {
    const reply = await pass(relay, 30 + index);
    assert.deepEqual(summary(reply), [false, listed.slice(index), null]);
    assert.ok(!preview.text.includes("unrelated") && !reply.text.includes("unrelated"));
    assert.equal((await back(relay, 40 + index, owned)).status, 200);
  }
  relay.daemons["host-b"].state.messages = [];
  Object.assign(relay.daemons["host-b"].state, { remaining: 1 });
  assert.deepEqual(summary(await pass(relay, 30)), [false, [], null], "unread mail holds it open");
  Object.assign(relay.daemons["host-b"].state, { remaining: 0 });
  assert.deepEqual(summary(await pass(relay, 30)), [true, [], null], "the unrelated child does not");
  assert.ok(relay.audit().every(record => !JSON.stringify(record).includes("unrelated") || record.operation === "parent"));
});

test("other children of the successor count towards the limit of all hosts together", async t => {
  const { relay, children: [owned] } = await reversed(t);
  const add = (machine: Machine, count: number): void => {
    for (let index = 0; index < count; index += 1) relay.adopt(session(machine, `unrelated-${index}`), "1").parent = destination;
  };
  add("host-b", 511);
  add("host-c", 512);
  assert.deepEqual(summary(await pass(relay, 31)), [false, [[owned!.identity.session_id, 8]], null], "1,024 children are still one whole list");
  add("host-a", 1);
  assert.deepEqual(summary(await pass(relay, 32)), [false, null, { machine: AUTHORITY, cause: "incomplete-scan" }]);
});

test("a child that has left the successor since then is settled, and the audit has it once", async t => {
  const elsewhere = session("host-c", "another-parent");
  const cases: [string, (relay: Relay, owned: Child) => void, string, number, readonly [number, string, unknown?]][] = [
    ["moved elsewhere", (_relay, owned) => { Object.assign(owned, { parent: elsewhere, revision: "9" }); }, "diverged", 9, [403, "lineage-set-parent-forbidden"]],
    ["moved away and back", (_relay, owned) => { owned.revision = "10"; }, "diverged", 10, FORBIDDEN],
    ["deleted where it was", (relay, { identity }) => { const { state } = relay.daemons["host-d"]; state.children.length = 0; state.deleted.push({ identity, revision: "8" }); }, "deleted", 8, [409, "session-incarnation-conflict"]],
    ["moved and then deleted", (relay, { identity }) => { const { state } = relay.daemons["host-d"]; state.children.length = 0; state.deleted.push({ identity, revision: "9" }); }, "deleted", 9, [409, "session-incarnation-conflict"]],
  ];
  for (const [name, change, state, parent_revision, refused] of cases) await t.test(name, async t => {
    const { relay, children: [owned] } = await reversed(t);
    const effect = childEffects(relay)[0]!.effect_id!;
    change(relay, owned!);
    keepOpen(relay);
    for (const applied of [false, true, true]) {
      const reply = await pass(relay, 30, { apply: applied });
      assert.deepEqual(summary(reply), [false, [], null], reply.text);
      assert.ok(!reply.text.includes("child-0") && !reply.text.includes("another-parent"));
      if (!applied) assert.deepEqual(audited(relay), [], "a preview leaves no record of it");
    }
    assert.deepEqual(audited(relay), [{ key: `${effect} ${state}`, handover_id: id(1), effect_id: effect, child: owned!.identity, state, parent_revision: String(parent_revision) }]);
    const sequence = relay.sequence();
    assertRefused(await back(relay, 31, owned!), ...refused);
    assert.equal(relay.sequence(), sequence);
    if (name === "moved away and back") assertRefused(await back(relay, 31, { ...owned!, revision: "8" }), 409, "lineage-revision-conflict", { current_revision: 10 });
    keepOpen(relay, false);
    assert.deepEqual(summary(await pass(relay, 30)), [true, [], null]);
  });
});

test("a returned child stays returned, whatever happens to it later", async t => {
  const { relay, children: [owned] } = await reversed(t);
  const effect = childEffects(relay)[0]!.effect_id!;
  assert.equal((await back(relay, 31, owned!)).status, 200);
  keepOpen(relay);
  for (const change of [{}, { parent: session("host-c", "another-parent"), revision: "10" }, { parent: destination, revision: "11" }]) {
    Object.assign(owned!, change);
    assert.deepEqual(summary(await pass(relay, 30)), [false, [], null], JSON.stringify(change));
  }
  onScan(relay, "host-d", data => ({ ...data, settled_children: [{ effect_id: effect, child: owned!.identity, state: "moved", parent_revision: 11 }] }));
  assert.deepEqual(summary(await pass(relay, 30)), [false, [], null], "the receipt of the return comes first");
  assert.deepEqual(audited(relay), []);
});

test("a child that was moved forward twice is compared with its newest receipt", async t => {
  const { relay, children: [owned] } = await moved(t);
  Object.assign(owned!, { parent: source, revision: "9" });
  assert.equal((await give(relay, 20, owned!)).status, 200);
  const [first, second] = childEffects(relay).map(({ effect_id }) => effect_id!);
  relay.resume("predecessor");
  assert.deepEqual(summary(await pass(relay, 30)), [false, [["child-0", 10]], null]);
  const elsewhere = { ...owned! };
  const entry = (effect_id: string) => (data: Json) => ({ ...data, children: [], settled_children: [{ effect_id, child: elsewhere.identity, state: "moved", parent_revision: 11 }] });
  onScan(relay, "host-d", entry(first!));
  assertRefused(await pass(relay, 30, { apply: false }), ...unavailable("host-d", "missing-evidence"));
  onScan(relay, "host-d", entry(second!));
  keepOpen(relay);
  assert.deepEqual(summary(await pass(relay, 30)), [false, [], null]);
  relay.daemons["host-d"].state.behavior = null;
  assert.equal((await back(relay, 31, owned!)).status, 200);
});

test("a moved child without clear evidence keeps the rollback open and names its host", async t => {
  const { relay, children: [first, second] } = await reversed(t, ["host-d", "host-d", "host-b"]);
  const [effect, other, remote] = childEffects(relay).map(({ effect_id }) => effect_id!);
  const gone = { effect_id: effect, child: first!.identity, state: "moved", parent_revision: 9 };
  const at = (parent_revision: number) => ({ child: first!.identity, runtime_generation: u64(first!.generation), if_revision: parent_revision });
  const rest = (data: Json) => (data.children as Json[]).filter(entry => (entry.child as Identity).session_id !== "child-0");
  const settled = (...entries: Json[]) => (data: Json) => ({ ...data, children: rest(data), settled_children: entries });
  const missing = "missing-evidence";
  const cases: [string, (data: Json) => Json, string, Machine?][] = [
    ["neither list", settled(), missing],
    ["both lists", data => ({ ...data, settled_children: [gone] }), missing],
    ["both lists at a later revision", data => ({ ...data, children: [...rest(data), at(9)], settled_children: [gone] }), missing],
    ["two entries", settled(gone, gone), missing],
    ["an entry for each of two effects", settled(gone, { ...gone, effect_id: other }), missing],
    ["an unknown effect", settled(gone, { ...gone, effect_id: id(7), child: session("host-d", "nobody") }), missing],
    ["the effect of another child", settled({ ...gone, effect_id: other }), missing],
    ["the effect of a message", settled(gone, { ...gone, effect_id: kinds(relay, "effect-opened")[0]!.effect_id }), missing],
    ["the effect of a child on another host", settled(gone, { ...gone, effect_id: remote, child: session("host-b", "child-2") }), missing],
    ["a recreated child", settled({ ...gone, child: { ...first!.identity, session_created_at: "2027-01-03T03:04:05Z" } }), missing],
    ["an earlier revision in the list", data => ({ ...data, children: [...rest(data), at(7)] }), missing],
    ["a move at the revision of the receipt", settled({ ...gone, parent_revision: 8 }), missing],
    ["a move at an earlier revision", settled({ ...gone, parent_revision: 7 }), missing],
    ["a deletion at an earlier revision", settled({ ...gone, state: "deleted", parent_revision: 7 }), missing],
    ["a deletion at no revision", settled({ ...gone, state: "deleted", parent_revision: 0 }), "incomplete-scan"],
    ["1281 entries", settled(...Array.from({ length: 1281 }, () => gone)), missing],
    ["1282 entries", settled(...Array.from({ length: 1282 }, () => gone)), "incomplete-scan"],
    ["an unknown state", settled({ ...gone, state: PEER_TEXT }), "incomplete-scan"],
    ["an entry with more members", settled({ ...gone, parent: source }), "incomplete-scan"],
    ["no second list", ({ settled_children: _settled, ...data }) => data, "stage-mismatch"],
  ];
  const sequence = relay.sequence();
  for (const [name, change, cause] of cases) {
    onScan(relay, "host-d", change);
    const refused = await pass(relay, 30, { apply: false });
    assertRefused(refused, ...unavailable("host-d", cause), name);
    const reply = await pass(relay, 30);
    assert.deepEqual([reply.status, ...summary(reply)], [200, false, null, { machine: "host-d", cause }], name);
    assert.ok(!reply.text.includes(PEER_TEXT));
  }
  onScan(relay, "host-b", data => ({ ...data, children: [] }));
  assertRefused(await pass(relay, 30, { apply: false }), ...unavailable("host-d", "stage-mismatch"), "the failures of both hosts");
  onScan(relay, "host-d", settled());
  assertRefused(await pass(relay, 30, { apply: false }), ...unavailable("host-b", missing), "the first host in name order");
  assert.equal(relay.sequence(), sequence);
  assert.deepEqual(audited(relay), []);
  // What can be proved still goes back.
  assert.equal((await back(relay, 31, second!)).status, 200);
  for (const machine of ["host-b", "host-d"] as const) relay.daemons[machine].state.behavior = null;
  assert.deepEqual(summary(await pass(relay, 30)), [false, [["child-2", 8], ["child-0", 8]], null]);
});

test("a later revision counts exactly, also beyond the range of a number", async t => {
  const { relay, children: [owned] } = await reversed(t, ["host-d"], {}, "18446744073709551612");
  owned!.revision = "18446744073709551614";
  assert.deepEqual(summary(await pass(relay, 30)), [true, [], null]);
  assert.deepEqual(audited(relay).map(({ state, parent_revision }) => [state, parent_revision]), [["diverged", "18446744073709551614"]]);
});

test("the return of a child has room after the forward direction has used all of its own", async t => {
  const { relay, children: [owned] } = await moved(t);
  await relay.stop();
  const used = kinds(relay, "effect-opened");
  fillJournal(relay, Array.from({ length: 1281 - used.length }, (_, index): HandoverEvent[] => {
    const effect = { handover_id: id(1), effect_id: id(50_000 + index) };
    return [
      { ...effect, kind: "effect-opened", payload: { ...used[0]!.payload, target: { kind: "mail", source_message_id: id(50_000 + index), source_revision: "1" } } } as HandoverEvent,
      { ...effect, kind: "effect-decided", payload: { result: "abort", reason: null } },
      ...["host-a", "host-b", "host-c"].map((machine): HandoverEvent => ({ ...effect, kind: "effect-settled", payload: { machine, state: "aborted", receipt: null, lineage: null } })),
    ];
  }).flat());
  await relay.restart();
  relay.resume("predecessor");
  assert.equal((await pass(relay, 30)).status, 200);
  const reply = await back(relay, 31, owned!);
  assert.equal(reply.status, 200, reply.text);
});

test("the forward direction has no settled children", async t => {
  const { relay } = await moved(t);
  const other = relay.adopt(session("host-d", "child-1"), "7");
  relay.claim("owner-1", other.identity);
  relay.daemons["host-d"].state.behavior = refusal(403, "handover-rollback-forbidden");
  assertRefused(await give(relay, 20, other), ...unavailable("host-d", "missing-evidence"), "only a return can be forbidden so");
  relay.daemons["host-d"].state.behavior = null;
  other.parent = session("host-c", "another-parent");
  assert.deepEqual(summary(await relay.send("transfer", relay.transfer({ final: true }))), [false, [], null]);
  onScan(relay, "host-d", data => ({ ...data, settled_children: [] }));
  assertRefused(await relay.send("transfer", relay.transfer({ final: true })), ...unavailable("host-d", "stage-mismatch"));
});

test("a child goes back only after the rollback has moved one whole batch", async t => {
  const { relay, children: [owned] } = await moved(t);
  const early = async (name: string): Promise<void> => {
    const sequence = relay.sequence();
    assertRefused(await back(relay, 31, owned!), 409, "handover-order-invalid", {}, name);
    assert.deepEqual([relay.sequence(), owned!.moves.length], [sequence, 1], name);
  };
  relay.resume("predecessor");
  await early("no rollback");
  Object.assign(relay.daemons["host-b"].state, { messages: [mailRow(200, { state: "blocked", reason: "message-forward-loop" })], remaining: 1 });
  assert.equal((await pass(relay, 30)).status, 200);
  await early("a message that is blocked");
  Object.assign(relay.daemons["host-b"].state, { messages: [], remaining: 0 });
  assert.equal((await pass(relay, 32)).status, 200);
  assert.equal((await back(relay, 31, owned!)).status, 200);
});

test("a return is refused without a trace unless the handover moved exactly this child", async t => {
  const { relay, children: [owned] } = await reversed(t);
  relay.claim("owner-1", child);
  const other = relay.adopt(child, "8");
  other.parent = destination;
  const sequence = relay.sequence();
  for (const daemon of Object.values(relay.daemons)) daemon.calls.length = 0;
  assertRefused(await back(relay, 31, other), ...FORBIDDEN, {}, "a child that came another way");
  assert.deepEqual(relay.called(), [], "the journal alone refuses it");
  assertRefused(await back(relay, 31, owned!, { if_revision: 7 }), 409, "lineage-revision-conflict", { current_revision: 8 });
  assertRefused(await back(relay, 31, owned!, { runtime_generation: 1 }), 409, "session-incarnation-conflict");
  assertRefused(await give(relay, 31, owned!, { source: predecessor(relay) }), 409, "handover-order-invalid", {}, "the forward direction is closed");
  for (const machine of PARTICIPANTS) {
    relay.daemons[machine].state.behavior = refusal(403, "handover-rollback-forbidden");
    assertRefused(await back(relay, 31, owned!), ...(machine === "host-c" ? unavailable(machine, "missing-evidence") : [...FORBIDDEN, {}] as const), machine);
    relay.daemons[machine].state.behavior = null;
  }
  assert.deepEqual([relay.sequence(), owned!.moves.length], [sequence, 1]);
  assert.equal((await back(relay, 31, owned!)).status, 200);
});

test("two returns of one child under different keys give it back once", async t => {
  const { relay, children: [owned] } = await reversed(t);
  const before = { ...owned! };
  const replies = await Promise.all([31, 32].map(request => back(relay, request, before)));
  const [done, refused] = replies.sort((left, right) => left.status - right.status);
  assert.equal(done!.status, 200, done!.text);
  assert.ok([403, 409].includes(refused!.status), refused!.text);
  assert.deepEqual([owned!.moves.length, childEffects(relay).filter(({ payload }) => (payload as Json).direction === "rollback").length], [2, 1]);
});

test("a preview waits for the receipt of a child that is still on its way", async t => {
  const { relay } = await moved(t, []);
  const identity = session("host-d", "child-0");
  relay.claim("owner-1", identity);
  const owned = relay.adopt(identity, "7");
  const before = { ...owned };
  relay.daemons["host-d"].state.intercept = (call, res) => { if (call.step !== "commit" && call.step !== "inspect") return false; res.destroy(); return true; };
  assert.notEqual((await give(relay, 10, before)).status, 200);
  relay.daemons["host-d"].state.intercept = null;
  relay.resume("predecessor");
  assertRefused(await pass(relay, 30, { apply: false }), 409, "handover-reconcile-required");
  const reply = await pass(relay, 30);
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual(summary(reply), [false, [["child-0", 8]], null], "the rollback settles it first");
});

test("what another edge records directly before a return opens decides", async t => {
  const common = { handover_id: id(1) };
  const bind = (relay: Relay, operation: "parent" | "transfer"): HandoverEvent => ({ ...common, effect_id: null, kind: "request-bound", payload: {
    request_id: id(20), caller: relay.coordinator, operation, direction: "rollback", final: false, request_sha256: "a".repeat(64) } });
  const opened = (relay: Relay, target: Json): HandoverEvent => ({ ...common, effect_id: id(60), kind: "effect-opened", payload: {
    ...(kinds(relay, "effect-opened").at(-1)!.payload as HandoverEvent<"effect-opened">["payload"]), request_id: id(20), target } } as HandoverEvent);
  /** Nothing of this edge runs between its last check and the record of the request, but another edge can. */
  const overtaken = async (t: TestContext, relay: Relay, owned: Child, added: () => readonly HandoverEvent[]) => {
    const { intend } = HandoverAudit.prototype;
    const late = t.mock.method(HandoverAudit.prototype, "intend", function (this: HandoverAudit, ...values: Parameters<typeof intend>) {
      late.mock.restore();
      fillJournal(relay, added());
      return intend.apply(this, values);
    });
    for (const daemon of Object.values(relay.daemons)) daemon.calls.length = 0;
    const reply = await back(relay, 31, owned);
    assert.deepEqual(Object.values(relay.daemons).flatMap(({ calls }) => calls).filter(({ step }) => step !== "observe"), [], "no host reserves anything");
    assert.deepEqual(owned.moves.length, 1);
    return reply;
  };
  await t.test("the same child has gone back", async t => {
    const { relay, children: [owned] } = await reversed(t);
    const reply = await overtaken(t, relay, owned!, () => [bind(relay, "parent"), opened(relay, { kind: "child", child: owned!.identity, runtime_generation: owned!.generation, if_revision: owned!.revision }),
      { ...common, effect_id: id(60), kind: "effect-decided", payload: { result: "commit", reason: null } }]);
    assertRefused(reply, ...FORBIDDEN);
    assert.equal(childEffects(relay).filter(({ payload }) => (payload as Json).direction === "rollback").length, 1);
  });
  await t.test("a message of the clean batch is open again", async t => {
    const { relay, children: [owned] } = await moved(t);
    relay.resume("predecessor");
    Object.assign(relay.daemons["host-b"].state, { messages: [mailRow(200)], remaining: 1 });
    assert.equal((await pass(relay, 30)).status, 200);
    assertRefused(await overtaken(t, relay, owned!, () => [bind(relay, "transfer"), opened(relay, { kind: "mail", source_message_id: id(200), source_revision: "1" })]), 409, "handover-order-invalid");
    assert.equal(childEffects(relay).length, 1);
  });
});

test("an interrupted return continues with the same request, and the child goes back once", async t => {
  let recorded = 0;
  for (let left = 0; left === 0 || left < recorded; left += 1) await t.test(`after ${left || "all"} records`, async t => {
    const { relay, children: [owned] } = await reversed(t);
    const request = { ...owned! };
    const before = relay.sequence()!;
    const records = stopAfter(t, relay);
    if (left > 0) {
      records.left = left;
      assert.notEqual((await back(relay, 31, request)).status, 200);
      records.left = Infinity;
      await relay.restart();
    }
    const reply = await back(relay, 31, request);
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual([owned!.parent, owned!.revision, owned!.moves.length], [predecessor(relay), "9", 2]);
    for (const { effects } of Object.values(relay.daemons)) assert.ok([...effects.values()].every(({ state }) => state !== "prepared"));
    recorded ||= relay.sequence()! - before;
    assert.ok(recorded >= 8, "the whole return was recorded");
    assert.deepEqual(summary(await pass(relay, 30)), [true, [], null]);
  });
});
