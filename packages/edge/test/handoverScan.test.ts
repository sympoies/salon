// The final pass of a handover: every participant says which children of the predecessor it has.
import { strict as assert } from "node:assert";
import type { ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
import type { HandoverEvent } from "../src/handover/events.ts";
import { MachinePreferencesStore } from "../src/machinePreferences.ts";
import { id } from "./support/handoverFixture.ts";
import { events, fillJournal } from "./support/handoverJournal.ts";
import {
  answer, assertRefused, AUTHORITY, child, encode, handoverRelay, LAST_REVISION, mailRow, MACHINES, MAX_U64, PEER_TEXT, refusal, session, u64, type Machine, type Relay, type RelayOptions,
} from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
const PARTICIPANTS = ["host-a", "host-b", "host-c", "host-d"] as const;
const unavailable = (machine: string, cause: string) => [503, "handover-evidence-unavailable", { machine, cause }] as const;

async function relayWith(t: TestContext, rows: number, options: RelayOptions = {}): Promise<Relay> {
  const relay = await handoverRelay(t, options);
  Object.assign(relay.daemons["host-a"].state, { messages: Array.from({ length: rows }, (_, index) => mailRow(100 + index)), remaining: rows });
  return relay;
}
const final = (relay: Relay, request: number) => relay.send("transfer", relay.transfer({ apply: true, final: true, request_id: id(request) }));
const preview = (relay: Relay) => relay.send("transfer", relay.transfer({ final: true }));
const scans = (relay: Relay, machine: Machine) => relay.daemons[machine].calls.filter(call => call.body.scan === true);
/** Changes only what one host says in a scan. */
function onScan(relay: Relay, machine: Machine, change: (data: Json, res: ServerResponse) => unknown): void {
  relay.daemons[machine].state.behavior = (call, res, data) => call.body.scan ? change(data, res) : data;
}
const summary = ({ body }: { body: Json }) => {
  const data = body.data as Json;
  return [data.applied, data.final, data.complete, (data.messages as Json[]).map(row => row.state), data.children, data.scan_error && (data.scan_error as Json).details, data.rollback_available];
};

for (const coordinator of ["host-a", "host-c", "host-d"] as const) {
  test(`a final preview lists the children on every participant for a coordinator on ${coordinator}`, async t => {
    const relay = await relayWith(t, 1, { coordinator });
    const others = PARTICIPANTS.slice(0, 3).map(machine => session(machine, `child-${machine}`));
    for (const identity of others) { relay.claim("owner-1", identity); relay.adopt(identity); }
    const sequence = relay.sequence();
    const reply = await preview(relay);
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(summary(reply), [false, true, false, ["eligible"], [
      ...others.map(identity => ({ child: identity, runtime_generation: u64(MAX_U64), if_revision: 0 })),
      { child, runtime_generation: u64(MAX_U64), if_revision: u64(LAST_REVISION) },
    ], null, false]);
    assert.equal(relay.sequence(), sequence, "a preview records nothing");
    assert.deepEqual(relay.called(), PARTICIPANTS, "only observe, and nothing for a machine of another owner");
    assert.deepEqual(PARTICIPANTS.map(machine => scans(relay, machine).length), [1, 1, 1, 1]);
    assert.deepEqual(relay.audit().map(record => [record.retention, record.result, record.scan]), [["routine", "observed", { placement_revision: 1, machine: null, cause: null, failure: null }]]);
  });
}

test("a handover is complete only without mail and children, and every pass asks all participants again", async t => {
  const relay = await relayWith(t, 2);
  const listed = [{ child, runtime_generation: u64(MAX_U64), if_revision: u64(LAST_REVISION) }];
  assert.deepEqual(summary(await final(relay, 2)), [true, true, false, ["delivered", "delivered"], listed, null, false]);
  assert.equal((await relay.send("parent", relay.parent({ request_id: id(3) }))).status, 200);
  const sequence = relay.sequence();
  assert.deepEqual(summary(await final(relay, 2)), [true, true, true, ["delivered", "delivered"], [], null, false]);
  assert.equal(relay.sequence(), sequence, "a scan is not in the journal");

  // A record that comes back on a participant ends the earlier result.
  const restored = session("host-c", "restored");
  relay.claim("owner-1", restored);
  relay.adopt(restored);
  assert.deepEqual(summary(await final(relay, 2)), [true, true, false, ["delivered", "delivered"], [{ child: restored, runtime_generation: u64(MAX_U64), if_revision: 0 }], null, false]);
  relay.daemons["host-c"].state.children.length = 0;

  const { state } = relay.daemons["host-a"];
  for (const [name, change] of [["unread mail", { remaining: 1 }], ["unread mail of another launch", { remaining: 0, other: 1 }]] as const) {
    Object.assign(state, change);
    assert.deepEqual(summary(await final(relay, 2)), [true, true, false, ["delivered", "delivered"], [], null, false], name);
  }
  state.other = 0;
  for (const machine of PARTICIPANTS) assert.equal(new Set(scans(relay, machine).map(call => call.effect)).size, 5, "every pass has its own scan");
  const ordinary = await relay.send("transfer", relay.transfer({ apply: true, request_id: id(4) }));
  assert.deepEqual(summary(ordinary), [true, false, false, [], null, null, false], "only a final pass can complete");
  assert.ok(relay.daemons["host-d"].calls.every(call => call.body.scan || call.op === "parent"), "an ordinary pass needs no other participant");
  assert.ok(relay.audit().every(record => (record.scan === null) === (record.operation === "parent" || record.request_id === id(4))));
});

test("a message without a final result keeps a pass from being complete", async t => {
  const relay = await relayWith(t, 1);
  relay.daemons["host-d"].state.children.length = 0;
  relay.daemons["host-b"].state.intercept = (call, res) => {
    if (call.step !== "prepare" || !call.body.delivery) return false;
    answer(res, 409, { ok: false, error: { code: "message-forward-loop", message: PEER_TEXT, details: {} } });
    return true;
  };
  assert.deepEqual(summary(await final(relay, 2)), [true, true, false, ["blocked"], [], null, false]);
  relay.daemons["host-b"].state.intercept = null;
  assert.deepEqual(summary(await final(relay, 3)), [true, true, true, ["delivered"], [], null, false]);
  assert.deepEqual(summary(await final(relay, 2)), [true, true, false, ["blocked"], [], null, false], "the earlier key keeps its result");
});

/** What one participant can do to a scan, and what the relay says about it. */
const FAILURES: readonly [string, Machine, (data: Json, res: ServerResponse) => unknown, string][] = [
  ["a dropped call", "host-d", (_data, res) => { res.destroy(); }, "unreachable"],
  ["another stage", "host-d", data => ({ ...data, handover_stage: "reversible" }), "stage-mismatch"],
  ["another stage without an end mark", "host-d", data => ({ ...data, handover_stage: "reversible", scan_complete: false }), "stage-mismatch"],
  ["an unknown route", "host-d", (_data, res) => { answer(res, 404, "not found"); }, "stage-mismatch"],
  ["an unknown member", "host-d", data => ({ ...data, note: PEER_TEXT }), "stage-mismatch"],
  ["its own failed scan", "host-d", (_data, res) => { answer(res, 503, { ok: false, error: { code: "handover-evidence-unavailable", message: PEER_TEXT, details: { machine: "host-a", cause: "incomplete-scan" } } }); }, "incomplete-scan"],
  ["a refusal that only an endpoint can give", "host-d", (_data, res) => { answer(res, 409, { ok: false, error: { code: "session-incarnation-conflict", message: PEER_TEXT, details: {} } }); }, "incomplete-scan"],
  ["no end mark", "host-d", ({ scan_complete: _mark, ...data }) => data, "incomplete-scan"],
  ["a negative end mark", "host-d", data => ({ ...data, scan_complete: false }), "incomplete-scan"],
  ["an answer that stops early", "host-d", (data, res) => { const text = encode({ ok: true, data }); res.writeHead(200, { "content-length": text.length }).write(text.slice(0, -9), () => res.destroy()); }, "incomplete-scan"],
  ["a cut document", "host-d", (data, res) => { answer(res, 200, encode({ ok: true, data }).slice(0, -9)); }, "incomplete-scan"],
  ["more than 1 MiB", "host-d", (data, res) => { answer(res, 200, `${encode({ ok: true, data })}${" ".repeat(1024 * 1024)}`); }, "incomplete-scan"],
  ["1025 children", "host-d", data => ({ ...data, children: Array.from({ length: 1025 }, (_, index) => ({ child: session("host-d", `child-${index}`), runtime_generation: 1, if_revision: 0 })) }), "incomplete-scan"],
  ["a child without its revision", "host-d", data => ({ ...data, children: [{ child, runtime_generation: 1 }] }), "incomplete-scan"],
  ["the same child twice", "host-d", data => ({ ...data, children: [data.children, data.children].flat() }), "incomplete-scan"],
  ["a child of another host", "host-c", data => ({ ...data, children: [{ child, runtime_generation: 1, if_revision: 0 }] }), "incomplete-scan"],
  ["a child without an owner", "host-d", data => ({ ...data, children: [{ child: session("host-d", "unknown"), runtime_generation: 1, if_revision: 0 }] }), "incomplete-scan"],
  ["a child under another launch", "host-d", data => ({ ...data, children: [{ child: { ...child, session_incarnation: "other-launch" }, runtime_generation: 1, if_revision: 0 }] }), "incomplete-scan"],
  ["a runtime on a host without one", "host-d", data => ({ ...data, runtimes: [{ identity: child, runtime_generation: 1, role: null, lifecycle_managed: null, display_revision: 0, stopped: false, ready: true }] }), "stage-mismatch"],
  ["no proof of an endpoint", "host-b", data => ({ ...data, runtimes: [] }), "missing-evidence"],
  ["another nonce", "host-d", data => ({ ...data, nonce: id(5) }), "missing-evidence"],
];

test("a failed scan refuses a preview and never hides a delivered batch", async t => {
  for (const [name, machine, change, cause] of FAILURES) await t.test(name, async t => {
    const relay = await relayWith(t, 1);
    onScan(relay, machine, change);
    const sequence = relay.sequence();
    const refused = await preview(relay);
    assertRefused(refused, ...unavailable(machine, cause));
    assert.equal(relay.sequence(), sequence);
    const reply = await final(relay, 2);
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(summary(reply), [true, true, false, ["delivered"], null, { machine, cause }, false]);
    assert.deepEqual((reply.body.data as Json).scan_error, refused.body.error, "the same error as the preview");
    assert.deepEqual(relay.audit().map(record => [record.retention, record.result, record.cause, record.scan]), [
      ["routine", "refused", cause, { placement_revision: 1, machine, cause, failure: null }],
      ["mutation", "applied", null, { placement_revision: 1, machine, cause, failure: null }],
    ]);
    relay.daemons[machine].state.behavior = null;
    assert.deepEqual(summary(await final(relay, 2)), [true, true, false, ["delivered"], [{ child, runtime_generation: u64(MAX_U64), if_revision: u64(LAST_REVISION) }], null, false], "the same key scans again");
  });
});

test("a child of another owner fails the scan and is not disclosed", async t => {
  const relay = await relayWith(t, 1);
  const foreign = session("host-c", "foreign");
  relay.claim("owner-2", foreign);
  relay.adopt(foreign);
  const reply = await final(relay, 2);
  assert.deepEqual(summary(reply), [true, true, false, ["delivered"], null, { machine: "host-c", cause: "incomplete-scan" }, false]);
  assert.ok(!reply.text.includes("foreign"));
});

test("the first failed host in key order is named, and all hosts together have at most 1024 children", async t => {
  const relay = await relayWith(t, 0);
  for (const machine of ["host-d", "host-c"] as const) onScan(relay, machine, (_data, res) => { res.destroy(); });
  assertRefused(await preview(relay), ...unavailable("host-c", "unreachable"));
  const many = (machine: Machine, length: number) => onScan(relay, machine, data => ({ ...data, children: Array.from({ length }, (_, index) => ({ child: session(machine, `child-${index}`), runtime_generation: 1, if_revision: 0 })) }));
  many("host-c", 512);
  many("host-d", 513);
  assertRefused(await preview(relay), ...unavailable(AUTHORITY, "incomplete-scan"));
  assert.deepEqual(summary(await final(relay, 2)), [true, true, false, [], null, { machine: AUTHORITY, cause: "incomplete-scan" }, false]);
});

test("a participant that the owner has switched off is not asked and fails the scan", async t => {
  const relay = await relayWith(t, 1);
  const preferences = new MachinePreferencesStore(relay.db);
  try { preferences.write("owner-1", "host-d", false, "maintenance", "principal:owner-1", false); } finally { preferences.close(); }
  assertRefused(await preview(relay), ...unavailable("host-d", "incomplete-scan"));
  assert.deepEqual(summary(await final(relay, 2)), [true, true, false, ["delivered"], null, { machine: "host-d", cause: "incomplete-scan" }, false]);
  assert.equal(relay.daemons["host-d"].calls.length, 0);
});

test("a placement that changes during a scan makes it incomplete", async t => {
  const relay = await relayWith(t, 1);
  relay.daemons["host-d"].state.children.length = 0;
  let revision = 1;
  onScan(relay, "host-d", data => { relay.place(revision += 1); return data; });
  assertRefused(await preview(relay), ...unavailable(AUTHORITY, "coverage-gap"));
  const gap = [true, true, false, ["delivered"], null, { machine: AUTHORITY, cause: "coverage-gap" }, false];
  assert.deepEqual(summary(await final(relay, 2)), gap);
  onScan(relay, "host-d", data => { relay.place(revision += 1, { participants: ["host-a", "host-b", "host-c"] }); return data; });
  assert.deepEqual(summary(await final(relay, 2)), gap, "a participant that is gone");
  assert.equal((relay.audit().at(-1)!.scan as Json).failure, "participant-removed");
  relay.place(revision += 1);
  onScan(relay, "host-d", data => { relay.place(revision += 1, { participants: ["host-a", "host-c", "host-d"] }); return data; });
  assertRefused(await preview(relay), ...unavailable("host-b", "coverage-gap"));
  relay.place(revision += 1);
  assert.deepEqual(summary(await final(relay, 2)).at(-2), { machine: "host-b", cause: "coverage-gap" }, "a host that the handover needs is named");
  relay.daemons["host-d"].state.behavior = null;
  relay.place(revision += 1);
  assert.equal(((await final(relay, 2)).body.data as Json).complete, true);
  assert.equal(events(relay).filter(event => event.kind === "effect-opened").length, 2, "the pair and the message");
});

test("children and the result of a batch are only for the coordinator of this moment", async t => {
  for (const [name, code, mutate] of [
    ["a new designation", "coordinator-not-current", (relay: Relay) => relay.designate(session("host-c", "next"))],
    ["a grant of another launch", "handover-owner-mismatch", (relay: Relay) => relay.claim("owner-1", { ...session("host-c", "coordinator"), session_incarnation: "next-launch" })],
  ] as const) for (const apply of [false, true]) await t.test(`${name}, apply ${apply}`, async t => {
    const relay = await relayWith(t, 1);
    onScan(relay, "host-d", (data, res) => { mutate(relay); if (apply) res.destroy(); return apply ? undefined : data; });
    const reply = await (apply ? final(relay, 2) : preview(relay));
    assertRefused(reply, 403, code);
    assert.equal(scans(relay, "host-d").length, 1);
    assert.equal(relay.audit().at(-1)!.scan, null, "this scan has no result");
  });
});

test("an effect that another request has open keeps a pass from being complete", async t => {
  const relay = await relayWith(t, 1);
  relay.daemons["host-d"].state.children.length = 0;
  onScan(relay, "host-d", data => {
    const [requested, opened] = ["request-bound", "effect-opened"].map(kind => events(relay).find(event => event.kind === kind)!);
    fillJournal(relay, [
      { ...requested!, payload: { ...requested!.payload, request_id: id(8) } } as HandoverEvent,
      { ...opened!, effect_id: id(60), payload: { ...opened!.payload, request_id: id(8), target: { kind: "mail", source_message_id: id(500), source_revision: "1" } } } as HandoverEvent,
    ]);
    return data;
  });
  assert.deepEqual(summary(await final(relay, 2)), [true, true, false, ["delivered"], [], null, false]);
  relay.daemons["host-d"].state.behavior = null;
  assert.equal(((await final(relay, 2)).body.data as Json).complete, true, "the next pass ends that effect first");
});

test("an endpoint that restarts before the scan is not a failed scan", async t => {
  const relay = await relayWith(t, 1);
  onScan(relay, "host-b", data => ({ ...data, runtimes: (data.runtimes as Json[]).map(runtime => ({ ...runtime, runtime_generation: 7 })) }));
  assertRefused(await final(relay, 2), 409, "handover-reconcile-required");
  const record = relay.audit().at(-1)!;
  assert.deepEqual([record.result, record.refused, record.machine], ["refused", "session-incarnation-conflict", "host-b"]);
  relay.daemons["host-b"].state.behavior = (call, res, data) => call.body.scan ? refusal(409, "session-incarnation-conflict")(call, res, data) : data;
  assertRefused(await preview(relay), 409, "session-incarnation-conflict");
});

test("without time for a scan a settled batch keeps its result, and an open one answers 202", async t => {
  const limits = { workMs: 1_500 };
  const wait = () => new Promise(resolve => setTimeout(resolve, limits.workMs));
  /** Counts the looks at the source: one for the pair, one for each message and one for the result. */
  const onLook = (relay: Relay, change: (look: number, data: Json, res: ServerResponse) => unknown): void => {
    let look = 0;
    relay.daemons["host-a"].state.behavior = (call, res, data) => call.step === "observe" && !call.body.scan ? change(look += 1, data, res) : data;
  };
  const settled = await relayWith(t, 1, { limits });
  onLook(settled, async (look, data) => { if (look === 3) await wait(); return data; });
  assert.deepEqual(summary(await final(settled, 2)), [true, true, false, ["delivered"], null, { machine: AUTHORITY, cause: "incomplete-scan" }, false]);
  assert.ok(MACHINES.every(machine => scans(settled, machine).length === 0));

  const open = await relayWith(t, 2, { limits });
  onLook(open, async (look, data, res) => {
    // The second message stays behind, and the time ends with the last look.
    if (look === 3) { answer(res, 409, { ok: false, error: { code: "session-state-mismatch", message: PEER_TEXT, details: {} } }); return undefined; }
    if (look === 4) await wait();
    return data;
  });
  const reply = await final(open, 2);
  assert.deepEqual([reply.status, (reply.body.data as Json).state], [202, "in-progress"], reply.text);
});
