import { strict as assert } from "node:assert";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { EdgeConfig } from "../src/config.ts";
import { HandoverEvidence } from "../src/handover/evidence.ts";
import { MachinePreferencesStore } from "../src/machinePreferences.ts";
import { bound, HANDOVER, id } from "./support/handoverFixture.ts";
import {
  answer, assertRefused, AUTHORITY, base64url, child, destination, encode, handoverRelay, mailRow, MAX_U64, PEER_TEXT, refusal, session, source, u64,
  type Call, type Machine, type Relay, type Send,
} from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
const unavailable = (machine: string, cause: string) => [503, "handover-evidence-unavailable", { machine, cause }] as const;
/** Checks that an attempt changed nothing: no mutating call, and the same journal as before. */
function assertNoEffect(relay: Relay, sequence: number | null, called: readonly string[] = []): void {
  assert.deepEqual(relay.called(), called);
  assert.equal(relay.sequence(), sequence);
}

for (const coordinator of ["host-a", "host-b", "host-c"] as const) {
  test(`a preview reads the mail of the predecessor for a coordinator on ${coordinator}`, async t => {
    const relay = await handoverRelay(t, { coordinator });
    const receipt = {
      schema_version: "agent-session.remote-delivery.v1", message_id: id(91), state: "delivered", persisted_at_epoch: 1_800_000_000,
      recipient: { machine: "host-b", session_id: "successor", session_incarnation: "successor-launch" }, notification_suppressed: true,
    };
    const rows = [
      mailRow(10, { source_revision: u64(MAX_U64) }), mailRow(11, { state: "blocked", reason: "message-forward-loop" }),
      mailRow(12, { destination_message_id: id(92), reason: "already-forwarded" }), mailRow(13, { destination_message_id: id(91), state: "delivered", receipt }),
    ];
    Object.assign(relay.daemons["host-a"].state, { messages: rows, remaining: 3, other: 2 });
    const sequence = relay.sequence();
    const reply = await relay.send("transfer", relay.transfer());
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual([reply.headers["content-type"], reply.headers["cache-control"]], ["application/json", "no-store"]);
    assert.deepEqual(reply.body, { ok: true, data: {
      schema_version: "agent-session.domain-handover.v1", handover_id: id(1), request_id: id(2), direction: "forward", source, destination,
      applied: false, final: false, complete: false, remaining_unread: 3, other_incarnation_unread: 2,
      messages: rows.map(({ source_revision: _revision, ...row }) => row), children: null, scan_error: null, rollback_available: false,
    } });
    assertNoEffect(relay, sequence, coordinator === "host-c" ? ["host-a", "host-b", "host-c"] : ["host-a", "host-b"]);
    for (const machine of relay.called() as Machine[]) {
      const calls: Call[] = relay.daemons[machine].calls;
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0]!.binding.caller, relay.coordinator);
      assert.deepEqual(calls[0]!.body.request, relay.transfer());
    }
    const [record] = relay.audit();
    assert.deepEqual([record!.retention, record!.operation, record!.result, record!.reason, record!.direction, record!.handover_id, record!.request_id],
      ["routine", "transfer", "observed", null, "forward", id(1), id(2)]);
    assert.deepEqual([record!.caller, record!.source, record!.destination, record!.child], [relay.coordinator, source, destination, null]);
  });
}

test("a request without both origin proofs is refused, and its audit record names nobody", async t => {
  const relay = await handoverRelay(t);
  const encoded = base64url(relay.coordinator);
  const oversized = base64url(JSON.stringify(relay.coordinator).padEnd(1537));
  assert.equal(oversized.length, 2050);
  const attempts: [string, Send, number, string][] = [
    ["no bearer", { token: null }, 403, "handover-owner-mismatch"],
    ["unknown bearer", { token: "origin-unknown" }, 403, "handover-owner-mismatch"],
    ["the credential of another machine", { token: "origin-host-a" }, 403, "handover-owner-mismatch"],
    ["the operator credential", { token: "operator-host-c" }, 403, "handover-owner-mismatch"],
    ["two credentials", { headers: { authorization: ["Bearer origin-host-c", "Bearer origin-host-c"] } as never }, 403, "handover-owner-mismatch"],
    ["no caller", { caller: null }, 403, "handover-owner-mismatch"],
    ["two callers", { caller: [encoded, encoded] }, 403, "handover-owner-mismatch"],
    ["padded caller", { caller: `${base64url({ ...relay.coordinator, session_id: "coordinator1" })}==` }, 403, "handover-owner-mismatch"],
    ["partial caller", { caller: base64url({ machine: "host-c", session_id: "coordinator" }) }, 403, "handover-owner-mismatch"],
    ["repeated member", { caller: base64url(`{"machine":"host-a",${JSON.stringify(relay.coordinator).slice(1)}`) }, 403, "handover-owner-mismatch"],
    ["oversized caller", { caller: oversized }, 431, "handover-invalid"],
  ];
  const sequence = relay.sequence();
  for (const [name, options, status, code] of attempts) assertRefused(await relay.send("transfer", relay.transfer(), options), status, code, {}, name);
  assertNoEffect(relay, sequence);
  const records = relay.audit();
  assert.equal(records.length, attempts.length);
  for (const record of records) {
    assert.deepEqual([record.retention, record.operation, record.result], ["unverified", "transfer", "refused"]);
    assert.deepEqual([record.caller, record.source, record.destination, record.handover_id, record.request_id], [null, null, null, null, null]);
  }
  // 2048 is the largest encoded value that 1536 bytes give.
  const largest = base64url(JSON.stringify(relay.coordinator).padEnd(1536));
  assert.equal(largest.length, 2048);
  assert.equal((await relay.send("transfer", relay.transfer(), { caller: largest })).status, 200);
});

test("only the exact request shape is admitted", async t => {
  const relay = await handoverRelay(t);
  const text = JSON.stringify(relay.transfer());
  const without = (name: string): Json => { const body = relay.transfer(); delete body[name]; return body; };
  const requests: [string, string, unknown, Send?][] = [
    ["GET", "transfer", "", { method: "GET" }],
    ["query", "transfer", relay.transfer(), { query: "?apply=1" }],
    ["another media type", "transfer", relay.transfer(), { headers: { "content-type": "text/json" } }],
    ["content encoding", "transfer", relay.transfer(), { headers: { "content-encoding": "identity" } }],
    ["not JSON", "transfer", text.slice(0, -1)],
    ["invalid UTF-8", "transfer", Buffer.from(text.replace("predecessor", "predecess\u00ff"), "latin1")],
    ["byte order mark", "transfer", `\ufeff${text}`],
    ["an array", "transfer", "[]"],
    ["unknown member", "transfer", relay.transfer({ note: "x" })],
    ["duplicate member", "transfer", `{"apply":true,${text.slice(1)}`],
    ["null member", "transfer", relay.transfer({ apply: null })],
    ...["schema_version", "handover_id", "request_id", "direction", "source", "destination", "apply", "final"].map(name =>
      [`without ${name}`, "transfer", without(name)] as [string, string, unknown]),
    ["another schema", "transfer", relay.transfer({ schema_version: "agent-session.domain-handover.v2" })],
    ["a random handover ID", "transfer", relay.transfer({ handover_id: "01900000-0000-4000-8000-000000000001" })],
    ["an uppercase request ID", "transfer", relay.transfer({ request_id: id(0xabc).toUpperCase() })],
    ["another direction", "transfer", relay.transfer({ direction: "sideways" })],
    ["a source without creation time", "transfer", relay.transfer({ source: { ...source, session_created_at: "" } })],
    ["one session as both endpoints", "transfer", relay.transfer({ destination: { ...source, session_incarnation: "another-launch" } })],
    ["a final rollback", "transfer", relay.transfer({ direction: "rollback", final: true })],
    ["transfer fields on the parent route", "parent", relay.transfer()],
    ["parent fields on the transfer route", "transfer", relay.parent()],
    ...[u64("0"), u64("18446744073709551616"), -1, "1", 1.5].map(value =>
      [`generation ${JSON.stringify(value)}`, "parent", relay.parent({ runtime_generation: value })] as [string, string, unknown]),
    ["a generation with a fraction", "parent", encode(relay.parent({ runtime_generation: 7 })).replace(':7,', ":7.0,")],
    ["a generation with an exponent", "parent", encode(relay.parent({ runtime_generation: 7 })).replace(':7,', ":7e0,")],
    ["a revision over 64 bits", "parent", relay.parent({ if_revision: u64("18446744073709551616") })],
  ];
  const sequence = relay.sequence();
  for (const [name, op, body, options] of requests) assertRefused(await relay.send(op, body, options), 400, "handover-invalid", {}, name);
  assertNoEffect(relay, sequence);
  const records = relay.audit();
  assert.equal(records.length, requests.length);
  assert.ok(records.every(record => record.retention === "routine" && (record.caller as Json).session_id === "coordinator" && record.source === null && record.handover_id === null));
});

test("a request body has at most 64 KiB", async t => {
  const relay = await handoverRelay(t);
  const text = JSON.stringify(relay.transfer());
  assert.equal((await relay.send("transfer", text.padEnd(64 * 1024))).status, 200);
  for (const headers of [{}, { "transfer-encoding": "chunked" }]) {
    assertRefused(await relay.send("transfer", text.padEnd(64 * 1024 + 1), { headers }), 413, "handover-invalid");
  }
  for (const daemon of Object.values(relay.daemons)) assert.ok(daemon.calls.length <= 1);
});

test("only the designated coordinator is admitted, and its file is read for each request", async t => {
  const relay = await handoverRelay(t);
  const sequence = relay.sequence();
  const attempt = async (status: number, code: string, name: string): Promise<void> => {
    for (const op of ["transfer", "parent"] as const) assertRefused(await relay.send(op, relay[op]()), status, code, {}, `${name} ${op}`);
  };
  relay.designate(session("host-c", "another"));
  await attempt(403, "coordinator-not-current", "another session");
  relay.designate({ ...relay.coordinator, session_incarnation: "earlier-launch" });
  await attempt(403, "coordinator-not-current", "another launch of the same session");
  relay.designate({ ...relay.coordinator, session_created_at: "2027-01-02T03:04:05.123456788Z" });
  await attempt(403, "coordinator-not-current", "another creation time");
  relay.tree.install("current-coordinator.json", "{}");
  await attempt(503, "coordinator-record-invalid", "malformed");
  rmSync(join(relay.tree.directory, "current-coordinator.json"));
  await attempt(503, "coordinator-record-missing", "revoked");
  assertNoEffect(relay, sequence);
  assert.ok(relay.audit().every(record => record.retention === "routine" && record.source === null && record.destination === null));
  relay.designate(relay.coordinator);
  assert.equal((await relay.send("transfer", relay.transfer())).status, 200);
});

test("every session must have an exact grant of one owner on a machine that the owner can use", async t => {
  const foreign = session("host-e", "foreign");
  const relay = await handoverRelay(t);
  relay.claim("owner-2", foreign);
  relay.claim("owner-2", session("host-a", "foreign-predecessor"));
  const sequence = relay.sequence();
  const requests: [string, string, Json][] = [
    ["unknown source", "transfer", relay.transfer({ source: session("host-a", "unknown") })],
    ["earlier launch of the source", "transfer", relay.transfer({ source: { ...source, session_incarnation: "earlier-launch" } })],
    ["source of another owner", "transfer", relay.transfer({ source: session("host-a", "foreign-predecessor") })],
    ["destination of another owner", "transfer", relay.transfer({ destination: foreign })],
    ["unknown destination", "transfer", relay.transfer({ destination: session("host-b", "unknown") })],
    ["source on an unknown machine", "transfer", relay.transfer({ source: { ...source, machine: "host-x" } })],
    ["child of another owner", "parent", relay.parent({ child: foreign })],
    ["earlier launch of the child", "parent", relay.parent({ child: { ...child, session_incarnation: "earlier-launch" } })],
  ];
  for (const [name, op, body] of requests) assertRefused(await relay.send(op, body), 403, "handover-owner-mismatch", {}, name);
  assertNoEffect(relay, sequence);
  // The names of an unverified request are not facts. Only the authenticated caller is recorded.
  assert.ok(relay.audit().every(record => record.source === null && record.destination === null && record.child === null && record.handover_id === id(1)));
  assert.ok(!JSON.stringify(relay.audit()).includes("host-e"));

  relay.designate(foreign);
  relay.place(2);
  const stranger = { caller: foreign, token: "origin-host-e" };
  assertRefused(await relay.send("transfer", relay.transfer(), stranger), 403, "handover-owner-mismatch", {}, "a coordinator of another owner");
  assertRefused(await relay.send("transfer", relay.transfer({ final: true }), stranger), 403, "handover-owner-mismatch", {}, "without details of the owner");
  assertNoEffect(relay, sequence);
});

test("a machine that is switched off or not granted cannot take part", async t => {
  for (const configure of [
    (config: EdgeConfig) =>
      ({ ...config, machines: config.machines.map(machine => machine.name === "host-b" ? { ...machine, active: false } : machine) }),
    (config: EdgeConfig) =>
      ({ ...config, principals: config.principals.map(owner => ({ ...owner, machines: owner.machines.filter(machine => machine !== "host-b") })) }),
  ]) {
    const relay = await handoverRelay(t, { configure });
    const sequence = relay.sequence();
    assertRefused(await relay.send("transfer", relay.transfer()), 403, "handover-owner-mismatch");
    assertNoEffect(relay, sequence);
  }
  const relay = await handoverRelay(t);
  const preferences = new MachinePreferencesStore(relay.db);
  try { preferences.write("owner-1", "host-b", false, "maintenance", "principal:owner-1", false); } finally { preferences.close(); }
  assertRefused(await relay.send("transfer", relay.transfer()), 403, "handover-owner-mismatch");
  assertNoEffect(relay, relay.sequence());
});

test("everything that would change state is refused before any call", async t => {
  const relay = await handoverRelay(t);
  const sequence = relay.sequence();
  const requests: [string, string, Json, readonly [number, string, object]][] = [
    ["rollback preview", "transfer", relay.transfer({ direction: "rollback" }), [503, "handover-rollback-unavailable", {}]],
    ["rollback apply", "transfer", relay.transfer({ direction: "rollback", apply: true }), [503, "handover-rollback-unavailable", {}]],
    ["rollback of a child", "parent", relay.parent({ direction: "rollback" }), [503, "handover-rollback-unavailable", {}]],
    ["final preview", "transfer", relay.transfer({ final: true }), unavailable(AUTHORITY, "incomplete-scan")],
    ["final apply", "transfer", relay.transfer({ final: true, apply: true }), unavailable(AUTHORITY, "incomplete-scan")],
    ["apply", "transfer", relay.transfer({ apply: true }), unavailable(AUTHORITY, "missing-evidence")],
    ["parent change", "parent", relay.parent(), unavailable(AUTHORITY, "missing-evidence")],
  ];
  for (const [name, op, body, expected] of requests) assertRefused(await relay.send(op, body), ...expected, name);
  assertNoEffect(relay, sequence);
  const change = relay.audit().at(-1)!;
  assert.deepEqual([change.operation, change.child, change.runtime_generation, change.if_revision, change.machine, change.cause],
    ["parent", child, MAX_U64, MAX_U64, AUTHORITY, "missing-evidence"]);
});

test("a placement must name every required host, and a preview records no placement", async t => {
  const relay = await handoverRelay(t);
  const sequence = relay.sequence();
  const refused = async (machine: string, name: string) => assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable(machine, "coverage-gap"), name);
  relay.place(1, { participants: ["host-a", "host-c", "host-d"] });
  await refused("host-b", "the host of the successor");
  relay.place(1, { participants: ["host-a", "host-b", "host-c"] });
  await refused(AUTHORITY, "a host that this operation does not need");
  relay.place(1, { owner: "owner-2" });
  await refused(AUTHORITY, "an owner that is not listed");
  rmSync(join(relay.tree.directory, "handover-placement.json"));
  await refused(AUTHORITY, "no placement");
  assert.deepEqual(relay.audit().map(record => record.failure), ["machine-uncovered", "machine-uncovered", "owner-not-listed", "placement-missing"]);
  assertNoEffect(relay, sequence);
  relay.place(7);
  assert.equal((await relay.send("transfer", relay.transfer())).status, 200);
  assert.equal(relay.sequence(), sequence, "the first change records the revision, not a preview");
});

test("a participant that only an open handover still holds keeps the placement valid and gets no call", async t => {
  const relay = await handoverRelay(t);
  const evidence = new HandoverEvidence(relay.directories);
  t.after(() => evidence.close());
  const held = [...relay.participants, "host-old"];
  relay.place(1, { participants: held });
  assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable(AUTHORITY, "coverage-gap"), "no handover holds it");
  evidence.append({ ...bound, payload: { ...bound.payload, owner: "owner-2", participants: ["host-old"] } });
  assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable(AUTHORITY, "coverage-gap"), "only another owner holds it");
  evidence.append({ kind: "handover-closed", handover_id: HANDOVER, effect_id: null, payload: { reason: "predecessor-deleted" } });
  evidence.append({ ...bound, handover_id: id(700), payload: { ...bound.payload, participants: held } });
  const sequence = relay.sequence();
  assert.equal((await relay.send("transfer", relay.transfer())).status, 200);
  assert.deepEqual(relay.called(), ["host-a", "host-b", "host-c"]);
  for (const daemon of Object.values(relay.daemons)) daemon.calls.length = 0;
  assertRefused(await relay.send("transfer", relay.transfer({ source: session("host-old", "predecessor") })), 403, "handover-owner-mismatch");
  relay.place(1);
  assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable(AUTHORITY, "coverage-gap"), "a held participant is missing");
  assertNoEffect(relay, sequence);
  assert.equal(relay.audit().at(-1)!.failure, "participant-removed");
});

test("a preview compares the placement with the recorded revision", async t => {
  const relay = await handoverRelay(t);
  const evidence = new HandoverEvidence(relay.directories);
  t.after(() => evidence.close());
  evidence.append({ kind: "placement-accepted", handover_id: null, effect_id: null, payload: { placement_revision: 5, placement_sha256: "a".repeat(64), owners: [] } });
  const sequence = relay.sequence();
  for (const [revision, failure] of [[4, "revision-lower"], [5, "revision-reused"]] as const) {
    relay.place(revision);
    assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable(AUTHORITY, "coverage-gap"), failure);
    assert.equal(relay.audit().at(-1)!.failure, failure);
  }
  assertNoEffect(relay, sequence);
});

test("without continuity a request is refused and still audited", async t => {
  const relay = await handoverRelay(t);
  rmSync(join(relay.directories.witness, "handover-witness.sqlite"));
  const sequence = relay.sequence();
  assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable(AUTHORITY, "missing-evidence"));
  assertNoEffect(relay, sequence);
  assert.deepEqual(relay.audit().map(record => [record.retention, record.reason, record.cause, record.failure, record.machine]),
    [["routine", "handover-evidence-unavailable", "missing-evidence", "missing", AUTHORITY]]);
});

test("a change during the calls withholds the result and the details", async t => {
  const relay = await handoverRelay(t);
  const sequence = relay.sequence();
  const during = async (change: () => void, status: number, code: string, details: object = {}): Promise<void> => {
    // The source changes the authority before it answers, and the destination fails with details.
    relay.daemons["host-a"].state.behavior = (_call, _res, data) => { change(); return data; };
    relay.daemons["host-b"].state.behavior = refusal(503, "handover-evidence-unavailable", { machine: "host-b", cause: "endpoint-unsettled" });
    assertRefused(await relay.send("transfer", relay.transfer()), status, code, details);
    relay.designate(relay.coordinator);
  };
  await during(() => relay.designate(session("host-c", "another")), 403, "coordinator-not-current");
  await during(() => rmSync(join(relay.tree.directory, "current-coordinator.json")), 503, "coordinator-record-missing");
  await during(() => relay.place(1, { participants: ["host-a", "host-c", "host-d"] }), ...unavailable("host-b", "coverage-gap"));
  relay.place(1);
  await during(() => relay.claim("owner-1", { ...source, session_incarnation: "resumed-launch" }), 403, "handover-owner-mismatch");
  assert.equal(relay.sequence(), sequence);
});

test("a failed or incompatible daemon is reported under its configured key with a fixed cause", async t => {
  const relay = await handoverRelay(t, { callTimeoutMs: 400 });
  const sequence = relay.sequence();
  const injected = { machine: PEER_TEXT, cause: "missing-evidence", note: PEER_TEXT };
  const failures: [string, NonNullable<Relay["daemons"]["host-a"]["state"]["behavior"]>, string][] = [
    ["no answer", () => undefined, "unreachable"],
    ["a dropped connection", (_call, res) => { res.destroy(); }, "unreachable"],
    ["a truncated reply", (_call, res, data) => { const text = encode({ ok: true, data });
      res.writeHead(200, { "content-type": "application/json", "content-length": text.length + 1 }).write(text, () => res.destroy()); }, "unreachable"],
    ["a redirect", (_call, res) => { res.writeHead(307, { location: relay.daemons["host-e"].base }).end(); }, "unreachable"],
    ["no route", (_call, res) => answer(res, 404, PEER_TEXT), "stage-mismatch"],
    ["another schema", (_call, res) => answer(res, 400, { ok: false, error: { code: "handover-invalid", message: PEER_TEXT, details: {} } }), "stage-mismatch"],
    ["an unknown member", (_call, _res, data) => ({ ...data, note: PEER_TEXT }), "stage-mismatch"],
    ["no stage", (_call, _res, { handover_stage: _stage, ...data }) => data, "stage-mismatch"],
    ["another stage", (_call, _res, data) => ({ ...data, handover_stage: "reversible" }), "stage-mismatch"],
    ["another step", (_call, _res, data) => ({ ...data, state: "prepared" }), "stage-mismatch"],
    ["a content encoding", (_call, res, data) => { res.writeHead(200, { "content-encoding": "identity" }).end(encode({ ok: true, data })); }, "stage-mismatch"],
    ["another effect", (_call, _res, data) => ({ ...data, effect_id: id(5) }), "missing-evidence"],
    ["another nonce", (_call, _res, data) => ({ ...data, nonce: id(5) }), "missing-evidence"],
    ["a session of another machine", (_call, _res, data) => ({ ...data, runtimes: [...data.runtimes as Json[], { ...(data.runtimes as Json[])[0], identity: child }] }), "missing-evidence"],
    ["no endpoint", (_call, _res, data) => ({ ...data, runtimes: [] }), "missing-evidence"],
    ["a nonempty resume chain", (_call, _res, data) => ({ ...data, predecessor_resumes: [{ note: PEER_TEXT }] }), "missing-evidence"],
    ["a registry timeout", refusal(503, "coordination-lock-timeout"), "missing-evidence"],
    ["an unknown code", refusal(409, PEER_TEXT), "missing-evidence"],
    ["a code with another status", refusal(500, "handover-role-invalid"), "missing-evidence"],
    ["a refused credential", refusal(401, "coordination-unauthorized"), "missing-evidence"],
    ["a refusal without details", refusal(503, "handover-evidence-unavailable"), "missing-evidence"],
    ["a refusal with peer details", refusal(503, "handover-evidence-unavailable", injected), "missing-evidence"],
    ["a refused size", refusal(413, "handover-invalid"), "limit-exceeded"],
    ["a refused limit", refusal(503, "handover-evidence-unavailable", { machine: "host-a", cause: "limit-exceeded" }), "limit-exceeded"],
  ];
  for (const [name, behavior, cause] of failures) {
    relay.daemons["host-a"].state.behavior = behavior;
    assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable("host-a", cause), name);
  }
  relay.daemons["host-a"].state.behavior = null;
  relay.daemons["host-b"].state.behavior = (_call, _res, data) => ({ ...data, successor_resumes: [{}] });
  assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable("host-b", "missing-evidence"), "the chain of the successor");
  relay.daemons["host-a"].state.behavior = (_call, res) => { setTimeout(() => res.destroy(), 100); };
  assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable("host-a", "unreachable"), "the first machine in key order, not in time");
  relay.daemons["host-a"].state.behavior = refusal(403, "handover-role-invalid");
  relay.daemons["host-b"].state.behavior = refusal(503, "coordination-lock-timeout");
  assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable("host-b", "missing-evidence"), "missing evidence comes before a role");
  assert.equal(relay.sequence(), sequence);
  assert.ok(!JSON.stringify(relay.audit()).includes("peer-diagnostic"));
});

test("the coordinator must be live on its own host", async t => {
  for (const coordinator of ["host-a", "host-b", "host-c"] as const) {
    const relay = await handoverRelay(t, { coordinator });
    const daemon = relay.daemons[coordinator];
    const own = (change: (entry: Json) => Json[]): void => {
      daemon.state.behavior = (_call, _res, data) => ({ ...data, runtimes: (data.runtimes as Json[]).flatMap(entry =>
        (entry.identity as Json).session_id === "coordinator" ? change(entry) : [entry]) });
    };
    for (const change of [() => [], (entry: Json) => [{ ...entry, stopped: true }], (entry: Json) => [{ ...entry, ready: false }],
      (entry: Json) => [{ ...entry, identity: { ...relay.coordinator, session_incarnation: "another-launch" } }]]) {
      own(change);
      assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable(coordinator, "missing-evidence"), coordinator);
    }
    daemon.state.behavior = refusal(401, "coordination-unauthorized");
    for (const other of ["host-a", "host-b"] as const) if (other !== coordinator) relay.daemons[other].state.behavior = refusal(403, "handover-role-invalid");
    assertRefused(await relay.send("transfer", relay.transfer()), 401, "coordination-unauthorized", {}, coordinator);
    for (const other of Object.values(relay.daemons)) other.state.behavior = null;
    daemon.state.behavior = refusal(409, "session-incarnation-conflict");
    assertRefused(await relay.send("transfer", relay.transfer()), 409, "session-incarnation-conflict", {}, coordinator);
  }
});

test("an endpoint refusal keeps its code and loses the words of the daemon", async t => {
  const relay = await handoverRelay(t);
  const sequence = relay.sequence();
  const codes: [number, string][] = [
    [400, "role-requires-root"], [403, "handover-role-invalid"], [403, "handover-owner-mismatch"], [409, "session-incarnation-conflict"], [409, "session-state-mismatch"],
    [409, "handover-binding-conflict"], [409, "handover-order-invalid"], [409, "lifecycle-changed"], [409, "session-termination-in-progress"],
    [409, "handover-reconcile-required"], [503, "session-status-unknown"], [503, "coordination-unavailable"],
  ];
  for (const [status, code] of codes) {
    relay.daemons["host-a"].state.behavior = refusal(status, code, { machine: PEER_TEXT });
    assertRefused(await relay.send("transfer", relay.transfer()), status, code);
  }
  const report = (machine: "host-a" | "host-b", change: Json): void => {
    for (const daemon of Object.values(relay.daemons)) daemon.state.behavior = null;
    relay.daemons[machine].state.behavior = (_call, _res, data) => ({ ...data, runtimes: (data.runtimes as Json[]).map(entry => ({ ...entry, ...change })) });
  };
  for (const [machine, change, status, code] of [
    ["host-a", { role: null }, 403, "handover-role-invalid"], ["host-b", { role: "Reviewer" }, 403, "handover-role-invalid"],
    ["host-a", { stopped: false }, 409, "session-state-mismatch"], ["host-a", { ready: true }, 409, "session-state-mismatch"],
    ["host-b", { stopped: true }, 503, "coordination-unavailable"], ["host-b", { ready: false }, 503, "coordination-unavailable"],
  ] as const) {
    report(machine, change);
    assertRefused(await relay.send("transfer", relay.transfer()), status, code, {}, JSON.stringify(change));
  }
  assert.equal(relay.sequence(), sequence);
});

test("the two fixed hints for an unsettled endpoint come only from its own host", async t => {
  const relay = await handoverRelay(t);
  const hints = {
    "host-a": "Resolve any pending resume. Resume the predecessor successfully and stop it again.",
    "host-b": "Resolve any pending resume and verify the successor is running with a matching ready broker.",
  } as const;
  const message = async (machine: "host-a" | "host-b", text: string): Promise<unknown> => {
    for (const daemon of Object.values(relay.daemons)) daemon.state.behavior = null;
    relay.daemons[machine].state.behavior = refusal(503, "handover-evidence-unavailable", { machine, cause: "endpoint-unsettled" }, text);
    const reply = await relay.send("transfer", relay.transfer());
    assertRefused(reply, ...unavailable(machine, "endpoint-unsettled"));
    return (reply.body.error as Json).message;
  };
  assert.equal(await message("host-a", hints["host-a"]), hints["host-a"]);
  assert.equal(await message("host-b", hints["host-b"]), hints["host-b"]);
  const plain = await message("host-a", PEER_TEXT);
  assert.equal(await message("host-a", hints["host-b"]), plain);
  assert.equal(await message("host-b", hints["host-a"]), plain);
});

test("a reply has at most 1 MiB and 256 rows", async t => {
  const relay = await handoverRelay(t);
  const { state } = relay.daemons["host-a"];
  const sized = (bytes: number): void => { state.behavior = (_call, res, data) => answer(res, 200, encode({ ok: true, data }).padEnd(bytes)); };
  sized(1024 * 1024);
  assert.equal((await relay.send("transfer", relay.transfer())).status, 200);
  sized(1024 * 1024 + 1);
  assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable("host-a", "limit-exceeded"));
  state.behavior = null;
  state.messages = Array.from({ length: 256 }, (_, index) => mailRow(1000 + index));
  assert.equal(((await relay.send("transfer", relay.transfer())).body.data as { messages: unknown[] }).messages.length, 256);
  state.messages.push(mailRow(2000));
  assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable("host-a", "limit-exceeded"));
});

test("a row that the contract does not define never reaches the caller", async t => {
  const relay = await handoverRelay(t);
  const receipt = { schema_version: "agent-session.remote-delivery.v1", message_id: id(91), state: "delivered", persisted_at_epoch: 1,
    recipient: { machine: "host-b", session_id: "successor", session_incarnation: "successor-launch" } };
  const delivered = { state: "delivered", destination_message_id: id(91), receipt };
  for (const change of [{ subject: PEER_TEXT }, { reason: PEER_TEXT }, { state: PEER_TEXT }, { source_message_id: PEER_TEXT }, { source_revision: 0 },
    { ...delivered, receipt: { ...receipt, note: PEER_TEXT } }]) {
    relay.daemons["host-a"].state.messages = [mailRow(10, change)];
    assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable("host-a", "stage-mismatch"), JSON.stringify(change));
  }
  for (const change of [{ ...delivered, destination_message_id: id(90) }, { ...delivered, receipt: { ...receipt, recipient: { ...receipt.recipient, session_id: "another" } } }]) {
    relay.daemons["host-a"].state.messages = [mailRow(10, change)];
    assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable("host-a", "missing-evidence"), JSON.stringify(change));
  }
});

test("routine and unauthenticated records have their own bounds and durable counts", async t => {
  const relay = await handoverRelay(t);
  assert.equal((await relay.send("transfer", relay.transfer())).status, 200);
  const kept = () => Object.fromEntries(relay.query("SELECT retention, count(*) AS count FROM handover_audit GROUP BY retention").map(row => [row.retention, row.count]));
  const anonymous = () => relay.send("parent", relay.parent(), { token: null });
  for (let index = 0; index < 256; index += 1) await anonymous();
  assert.deepEqual([kept(), relay.dropped()], [{ routine: 1, unverified: 256 }, []]);
  await anonymous();
  await anonymous();
  assert.deepEqual(kept(), { routine: 1, unverified: 256 });
  const [flood] = relay.dropped();
  assert.deepEqual([relay.dropped().length, flood!.retention, flood!.operation, flood!.reason, flood!.dropped], [1, "unverified", "parent", "handover-owner-mismatch", 2]);
  assert.ok((flood!.first_at as number) <= (flood!.last_at as number));

  // A record of an operation that can change state has no bound. The first delivery change writes it.
  const writer = new DatabaseSync(relay.db);
  const fill = (retention: string, count: number) => writer.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
    INSERT INTO handover_audit(retention,recorded_at,operation,result,reason,record) SELECT ?,1,'transfer','refused','handover-invalid','{}' FROM n`).run(count, retention);
  fill("mutation", 3);
  fill("routine", 4095);
  writer.close();
  const sequence = relay.sequence();
  for (let index = 0; index < 3; index += 1) assertRefused(await relay.send("transfer", {}), 400, "handover-invalid");
  await anonymous();
  assert.deepEqual(kept(), { mutation: 3, routine: 4096, unverified: 256 });
  assert.equal(relay.dropped().find(row => row.retention === "unverified")!.dropped, 3);
  assert.equal(relay.sequence(), sequence);
  await relay.edge.shutdown();
  const routine = relay.dropped().filter(row => row.retention === "routine").map(row => [row.operation, row.reason, row.dropped]);
  assert.deepEqual(routine, [["transfer", "handover-invalid", 2], ["transfer", "observed", 1]]);
});

test("a failed audit write refuses the attempt", async t => {
  const relay = await handoverRelay(t);
  const writer = new DatabaseSync(relay.db);
  writer.exec("DROP TABLE handover_audit");
  writer.close();
  assertRefused(await relay.send("transfer", relay.transfer()), ...unavailable(AUTHORITY, "missing-evidence"));
  assertRefused(await relay.send("transfer", relay.transfer(), { token: null }), 503, "handover-evidence-unavailable", {});
  relay.daemons["host-a"].state.behavior = (_call, _res, data) => { relay.designate(session("host-c", "another")); return data; };
  assertRefused(await relay.send("transfer", relay.transfer()), 503, "handover-evidence-unavailable", {}, "no longer the coordinator");
  assertRefused(await relay.send("transfer", relay.transfer()), 503, "handover-evidence-unavailable", {});
});

test("the switch needs the key of the authority, and without the switch there is no route", async t => {
  for (const authorityKey of [undefined, "", "a".repeat(129), "line\nbreak"]) {
    await assert.rejects(handoverRelay(t, { configure: config => ({ ...config, handover: { ...config.handover!, authorityKey: authorityKey as string } }) }),
      /AGENT_CONSOLE_HANDOVER_AUTHORITY_KEY/);
  }
  const relay = await handoverRelay(t, { configure: config => ({ ...config, handover: null }) });
  assert.equal((await relay.send("transfer", relay.transfer())).status, 404);
  assert.deepEqual(relay.query("SELECT name FROM sqlite_master WHERE name LIKE 'handover%'"), []);
});
