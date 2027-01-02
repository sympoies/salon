// While no coordinator is designated, the operator finishes what the journal has. Nothing new can start.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { handoverCommand } from "../scripts/handover.ts";
import { LIMITS } from "../src/handover/clock.ts";
import type { Identity } from "../src/handover/events.ts";
import { HandoverEvidence } from "../src/handover/evidence.ts";
import { reconcileRevoked } from "../src/handover/reconcile.ts";
import { id } from "./support/handoverFixture.ts";
import { events, kinds } from "./support/handoverJournal.ts";
import {
  answer, assertRefused, destination, handoverRelay, LAST_REVISION, mailRow, MACHINES, session, u64, type Call, type Machine, type Relay, type RelayOptions,
} from "./support/handoverRelay.ts";

type Json = Record<string, unknown>;
const OTHER = id(5);
const reconcile = (relay: Relay, limits = LIMITS) => reconcileRevoked(relay.config, { records: relay.tree.records, limits });
const calls = (relay: Relay) => MACHINES.flatMap(machine => relay.daemons[machine].calls.map(({ step }) => `${machine} ${step}`));
const forget = (relay: Relay): void => { for (const { calls } of Object.values(relay.daemons)) calls.length = 0; };
const online = (relay: Relay): void => { for (const { state } of Object.values(relay.daemons)) state.intercept = null; };
/** The hosts that still hold a reservation. */
const held = (relay: Relay) => MACHINES.filter(machine => [...relay.daemons[machine].effects.values()].some(({ state }) => state === "prepared"));
/** From the first matching call on, the host answers nothing any more. */
const lose = (relay: Relay, machine: Machine, matches: (call: Call) => boolean): void => {
  let down = false;
  relay.daemons[machine].state.intercept = (call, res) => {
    if (!(down ||= matches(call))) return false;
    res.destroy();
    return true;
  };
};
/** What the command says about an effect. Its first host is the one that stopped it. */
const unresolved = (effect_id: string | null, target: string, decision: string | null, machines: string[], { handover_id = id(1), ...failure }: Json = {}) =>
  ({ handover_id, effect_id, target, decision, machines, failure: { code: "handover-evidence-unavailable", machine: machines[0], cause: "unreachable", refused: null, ...failure } });
const effectOf = (relay: Relay, target: string) => kinds(relay, "effect-opened").findLast(({ payload }) => ((payload as Json).target as Json).kind === target)!.effect_id;
const decisionsOf = (relay: Relay, effect: string | null) => events(relay).filter(event => event.kind === "effect-decided" && event.effect_id === effect).map(({ payload }) => (payload as Json).result);

/** One message is decided, and its source does not know that yet. Another handover has an undecided pair. */
async function interrupted(t: TestContext, options: RelayOptions = {}): Promise<{ relay: Relay; row: string; pair: string }> {
  const relay = await handoverRelay(t, options);
  Object.assign(relay.daemons["host-a"].state, { messages: [mailRow(100)], remaining: 1 });
  lose(relay, "host-a", ({ body }) => body.receipt !== undefined);
  await relay.send("transfer", relay.transfer({ apply: true }));
  const [from, to] = [session("host-d", "second-predecessor"), session("host-b", "second-successor")];
  for (const identity of [from, to]) relay.claim("owner-1", identity);
  lose(relay, "host-b", ({ step }) => step === "prepare");
  await relay.send("transfer", relay.transfer({ apply: true, handover_id: OTHER, request_id: id(6), source: from, destination: to }));
  const row = effectOf(relay, "mail")!;
  const pair = relay.daemons["host-d"].calls.at(-1)!.effect;
  assert.deepEqual([decisionsOf(relay, row), held(relay)], [["commit"], ["host-a", "host-c", "host-d"]]);
  forget(relay);
  return { relay, row, pair };
}

test("after a revocation, decided work is finished and undecided work is aborted on every host", async t => {
  const { relay, row, pair } = await interrupted(t);
  online(relay);
  relay.revoke();
  const before = relay.sequence()!;
  assert.deepEqual(await reconcile(relay), { unresolved: [] });
  assert.deepEqual([held(relay), relay.daemons["host-a"].state.messages, relay.daemons["host-b"].inbox.size], [[], [], 1]);
  assert.deepEqual(MACHINES.flatMap(machine => relay.daemons[machine].effects.get(pair)?.state ?? []), ["aborted", "aborted", "aborted"]);
  assert.ok(calls(relay).every(call => /commit|abort|inspect/.test(call)), "nothing is observed or reserved");
  const evidence = new HandoverEvidence(relay.directories);
  t.after(() => evidence.close());
  const added = [id(1), OTHER].flatMap(handover => evidence.events(handover)).filter(({ sequence }) => sequence > before).map(({ kind, effect_id }) => `${kind} ${effect_id === row ? "row" : "pair"}`);
  assert.deepEqual(added.sort(), ["effect-decided pair", "effect-settled pair", "effect-settled pair", "effect-settled pair", "effect-settled row", "effect-settled row"]);

  const audit = relay.audit().filter(({ operation }) => operation === "reconcile");
  assert.deepEqual(audit.map(({ retention, result, reason, unresolved }) => [retention, result, reason, unresolved]), [["mutation", "applied", null, []]]);
  const settled = relay.query("SELECT effect_id, record FROM handover_audit_effects").map(({ effect_id, record }) => [effect_id, (JSON.parse(record as string) as Json).result]);
  assert.deepEqual([settled.find(([effect]) => effect === row), settled.find(([effect]) => effect === pair)], [[row, "commit"], [pair, "abort"]]);

  const sequence = relay.sequence(), records = relay.query("SELECT * FROM handover_audit").length;
  forget(relay);
  assert.deepEqual(await reconcile(relay), { unresolved: [] });
  assert.deepEqual([calls(relay), relay.sequence(), relay.query("SELECT * FROM handover_audit").length], [[], sequence, records], "a second run changes nothing");

  // The running edge continues from there.
  relay.designate(relay.coordinator);
  const reply = await relay.send("transfer", relay.transfer({ apply: true }));
  assert.deepEqual([reply.status, ((reply.body.data as Json).messages as Json[]).map(({ state }) => state), relay.daemons["host-b"].inbox.size], [200, ["delivered"], 1]);
});

test("an offline host keeps only its own effects open, and the command names it", async t => {
  const { relay, row, pair } = await interrupted(t);
  relay.revoke();
  const left = [unresolved(row, "mail", "commit", ["host-a", "host-c"]), unresolved(pair, "pair", "abort", ["host-b"], { handover_id: OTHER })];
  assert.deepEqual(await reconcile(relay), { unresolved: left });
  assert.deepEqual(held(relay), ["host-a", "host-c"], "the host of the coordinator hears of a message after its source");
  const [audit] = relay.audit().filter(({ operation }) => operation === "reconcile");
  assert.deepEqual([audit!.result, audit!.unresolved], ["in-progress", left]);

  relay.daemons["host-a"].state.intercept = null;
  assert.deepEqual(await reconcile(relay), { unresolved: left.slice(1) });
  online(relay);
  assert.deepEqual([await reconcile(relay), held(relay)], [{ unresolved: [] }, []]);
});

test("a host that contradicts the journal stays in the list", async t => {
  const { relay, row } = await interrupted(t);
  online(relay);
  relay.revoke();
  relay.daemons["host-a"].state.behavior = (_call, _res, data) => ({ ...data, state: "aborted" });
  assert.deepEqual(await reconcile(relay), { unresolved: [unresolved(row, "mail", "commit", ["host-a", "host-c"], { cause: "missing-evidence" })] });
});

test("an effect that runs out of time stays in the list", async t => {
  const { relay, row, pair } = await interrupted(t);
  online(relay);
  relay.revoke();
  const late = { code: "handover-in-progress", machine: null, cause: null };
  assert.deepEqual(await reconcile(relay, { ...LIMITS, workMs: 0 }), { unresolved: [unresolved(row, "mail", "commit", ["host-a", "host-c"], late),
    unresolved(pair, "pair", "abort", ["host-b", "host-c", "host-d"], { handover_id: OTHER, ...late })] });
  assert.deepEqual([await reconcile(relay), held(relay)], [{ unresolved: [] }, []]);
});

test("a failure of the command itself is not reported as work that is left", async t => {
  const { relay } = await interrupted(t);
  online(relay);
  relay.revoke();
  const { append } = HandoverEvidence.prototype;
  const failing = t.mock.method(HandoverEvidence.prototype, "append", function (this: HandoverEvidence, event: Parameters<typeof append>[0]) {
    if (event.kind === "effect-settled") throw new Error("unexpected");
    return append.call(this, event);
  });
  await assert.rejects(reconcile(relay), { message: "unexpected" });
  failing.mock.restore();
  assert.deepEqual(relay.audit().filter(({ operation }) => operation === "reconcile").map(({ result, reason }) => [result, reason]), [["refused", null]]);
  assert.deepEqual(await reconcile(relay), { unresolved: [] });
});

test("only an absent designation allows it, also during the run", async t => {
  const { relay, pair } = await interrupted(t);
  online(relay);
  const sequence = relay.sequence();
  await assert.rejects(reconcile(relay), { code: "coordinator-designated" });
  relay.tree.install("current-coordinator.json", "{}");
  await assert.rejects(reconcile(relay), { code: "coordinator-record-invalid" });
  assert.deepEqual([calls(relay), relay.sequence(), relay.audit().filter(({ operation }) => operation === "reconcile")], [[], sequence, []]);

  relay.revoke();
  relay.daemons["host-a"].state.behavior = (_call, _res, data) => { relay.designate(relay.coordinator); return data; };
  await assert.rejects(reconcile(relay), { code: "coordinator-designated" });
  assert.deepEqual([held(relay), relay.daemons["host-d"].effects.get(pair)!.state], [["host-c", "host-d"], "prepared"], "the next effect is not touched");
  assert.deepEqual(relay.audit().filter(({ operation }) => operation === "reconcile").map(({ result, reason }) => [result, reason]), [["refused", "coordinator-designated"]]);
});

test("without a proved journal nothing is released", async t => {
  const { relay } = await interrupted(t);
  online(relay);
  relay.revoke();
  await relay.stop();
  const file = join(relay.directories.journal, "handover-journal.sqlite");
  const journal = new DatabaseSync(file);
  journal.exec("DELETE FROM handover_events WHERE sequence = (SELECT max(sequence) FROM handover_events)");
  journal.close();
  await assert.rejects(reconcile(relay), { code: "handover-evidence-unavailable", failure: "journal-behind" }, "older");
  renameSync(file, `${file}.moved`);
  await assert.rejects(reconcile(relay), { code: "handover-evidence-unavailable", failure: "missing" }, "missing");
  assert.deepEqual([calls(relay), held(relay)], [[], ["host-a", "host-c", "host-d"]]);
});

test("without its audit record nothing is sent", async t => {
  const { relay } = await interrupted(t);
  online(relay);
  relay.revoke();
  await assert.rejects(reconcileRevoked({ ...relay.config, accessDbPath: relay.directories.root }, { records: relay.tree.records }));
  assert.deepEqual([calls(relay), held(relay)], [[], ["host-a", "host-c", "host-d"]]);
});

test("a decided child gets its parent, and an undecided one stays", async t => {
  const relay = await handoverRelay(t);
  assert.equal((await relay.send("transfer", relay.transfer({ apply: true }))).status, 200);
  const { state } = relay.daemons["host-d"];
  lose(relay, "host-d", ({ step }) => step === "commit");
  await relay.send("parent", relay.parent({ request_id: id(3) }));
  const decided = effectOf(relay, "child");
  relay.revoke();
  assert.deepEqual(await reconcile(relay), { unresolved: [unresolved(decided, "child", "commit", ["host-a", "host-b", "host-c", "host-d"],
    { code: "handover-reconcile-required", machine: "host-d", cause: null, refused: "handover-evidence-unavailable" })] });
  state.intercept = null;
  assert.deepEqual([await reconcile(relay), relay.owned.parent, relay.owned.moves.length], [{ unresolved: [] }, destination, 1]);

  relay.designate(relay.coordinator);
  const next = session("host-d", "next-child");
  relay.claim("owner-1", next);
  const owned = relay.adopt(next, LAST_REVISION);
  lose(relay, "host-b", ({ step }) => step === "prepare");
  await relay.send("parent", relay.parent({ request_id: id(4), child: next, if_revision: u64(LAST_REVISION) }));
  const open = effectOf(relay, "child");
  assert.deepEqual(decisionsOf(relay, open), []);
  relay.revoke();
  online(relay);
  assert.deepEqual([await reconcile(relay), decisionsOf(relay, open), owned.moves, held(relay)], [{ unresolved: [] }, ["abort"], [], []]);
});

/** Starts the rollback, or the final pass after a deletion, that ends a handover without messages and children. One host is lost during the release. */
async function releasing(t: TestContext, step: string, deleted = false): Promise<{ relay: Relay; back: Identity; last: () => ReturnType<Relay["send"]> }> {
  const relay = await handoverRelay(t, { stage: "reversible" });
  relay.daemons["host-d"].state.children.length = 0;
  for (const name of ["predecessor", "successor"] as const) relay.startAt(name, "4");
  assert.equal((await relay.send("transfer", relay.transfer({ apply: true }))).status, 200);
  const back = relay.resume("predecessor");
  lose(relay, "host-b", call => call.body.close !== undefined && call.step === step);
  if (deleted) relay.remove();
  const last = () => relay.send("transfer", relay.transfer({ apply: true, request_id: id(30), ...(deleted ? { final: true, source: back } : { direction: "rollback", source: destination, destination: back }) }));
  await last();
  assert.equal(kinds(relay, "handover-closed").length, 0);
  forget(relay);
  return { relay, back, last };
}

for (const reason of ["rollback-complete", "predecessor-deleted"]) test(`a recorded release (${reason}) is finished, and then the handover ends`, async t => {
  const { relay } = await releasing(t, "commit", reason === "predecessor-deleted");
  relay.revoke();
  assert.deepEqual(await reconcile(relay), { unresolved: [unresolved(effectOf(relay, "close"), "close", "commit", ["host-b"])] });
  assert.equal(kinds(relay, "handover-closed").length, 0);
  assert.deepEqual(calls(relay), ["host-b commit", "host-b inspect"], "the host is asked once in each run");
  online(relay);
  assert.deepEqual([await reconcile(relay), kinds(relay, "handover-closed").map(({ payload }) => payload)], [{ unresolved: [] }, [{ reason }]]);
  const sequence = relay.sequence(), records = relay.audit().length;
  forget(relay);
  assert.deepEqual([await reconcile(relay), calls(relay), relay.sequence(), relay.audit().length], [{ unresolved: [] }, [], sequence, records]);
});

test("a release that every host confirmed still ends the handover", async t => {
  const { relay } = await releasing(t, "commit");
  online(relay);
  relay.revoke();
  // The run ends between the last confirmation and the end of the handover.
  const { append } = HandoverEvidence.prototype;
  const stop = t.mock.method(HandoverEvidence.prototype, "append", function (this: HandoverEvidence, event: Parameters<typeof append>[0]) {
    if (event.kind === "handover-closed") throw new Error("the process has ended");
    return append.call(this, event);
  });
  await assert.rejects(reconcile(relay));
  stop.mock.restore();
  forget(relay);
  assert.deepEqual([await reconcile(relay), calls(relay), kinds(relay, "handover-closed").length], [{ unresolved: [] }, [], 1]);
});

test("an undecided release is given up, and no new one starts without a request", async t => {
  const { relay, last } = await releasing(t, "prepare");
  online(relay);
  relay.revoke();
  assert.deepEqual([await reconcile(relay), decisionsOf(relay, effectOf(relay, "close")), kinds(relay, "effect-opened").filter(({ payload }) => ((payload as Json).target as Json).kind === "close").length, kinds(relay, "handover-closed").length],
    [{ unresolved: [] }, ["abort"], 1, 0]);
  relay.designate(relay.coordinator);
  assert.deepEqual([((await last()).body.data as Json).complete, kinds(relay, "handover-closed").length], [true, 1]);
});

test("a restart releases nothing, and the sessions stay reserved until one of the two triggers", async t => {
  const { relay } = await interrupted(t);
  online(relay);
  relay.revoke();
  const sequence = relay.sequence();
  await relay.restart();
  assertRefused(await relay.send("transfer", relay.transfer({ apply: true })), 503, "coordinator-record-missing");
  assert.deepEqual([calls(relay), relay.sequence(), held(relay)], [[], sequence, ["host-a", "host-c", "host-d"]]);
  relay.designate(relay.coordinator);
  assertRefused(await relay.send("transfer", relay.transfer({ apply: true, handover_id: id(7), request_id: id(8) })), 409, "handover-binding-conflict");
  assert.deepEqual([relay.sequence(), held(relay)], [sequence, ["host-a", "host-c", "host-d"]]);
});

const environment = ({ config }: Relay): Record<string, string> => ({
  AGENT_CONSOLE_MACHINES: JSON.stringify(config.machines), AGENT_CONSOLE_PRINCIPALS: JSON.stringify(config.principals), AGENT_CONSOLE_STATE_DB: config.accessDbPath!,
  AGENT_CONSOLE_COORDINATION_RELAYS: JSON.stringify(config.coordinationRelays!.map(relay => ({ ...relay, token: relay.token.padEnd(32, "x") }))),
  AGENT_CONSOLE_HANDOVER: "1", AGENT_CONSOLE_HANDOVER_JOURNAL_DIR: config.handover!.journal, AGENT_CONSOLE_HANDOVER_WITNESS_DIR: config.handover!.witness,
  AGENT_CONSOLE_HANDOVER_AUTHORITY_KEY: config.handover!.authorityKey, AGENT_CONSOLE_HANDOVER_STAGE: config.handover!.stage,
});

test("the command uses the settings of the edge and fails while something is left", async t => {
  const { relay, row } = await interrupted(t);
  relay.daemons["host-b"].state.intercept = null;
  relay.revoke();
  const env = environment(relay);
  const { records } = relay.tree;
  const first = await handoverCommand(["reconcile"], env, { records });
  assert.deepEqual(first, { result: { unresolved: [unresolved(row, "mail", "commit", ["host-a", "host-c"])] }, ok: false });
  online(relay);
  assert.deepEqual(await handoverCommand(["reconcile"], env, { records }), { result: { unresolved: [] }, ok: true });

  const principals = JSON.stringify([{ ...relay.config.principals[0], permissions: ["extra"] }]);
  const extended = { ...env, AGENT_CONSOLE_PRINCIPALS: principals };
  assert.equal((await handoverCommand(["reconcile"], extended, { records, extensions: [{ id: "extension", permissions: ["extra"] }] })).ok, true);
  await assert.rejects(handoverCommand(["reconcile"], extended, { records }), { code: "handover-config-invalid" });
  await assert.rejects(handoverCommand(["reconcile"], { ...env, AGENT_CONSOLE_HANDOVER: "" }, { records }), { code: "handover-not-configured" });
  await assert.rejects(handoverCommand(["reconcile", "--journal-dir", env.AGENT_CONSOLE_HANDOVER_JOURNAL_DIR!], env, { records }), { code: "handover-invalid-request" });
  await assert.rejects(handoverCommand(["reconcile", "more"], env, { records }), { code: "handover-invalid-request" });
});

test("the command prints only a fixed code when it cannot start", () => {
  const cli = fileURLToPath(new URL("../scripts/handover.ts", import.meta.url));
  const run = (env: Record<string, string>) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ["--conditions=source", cli, "reconcile"], { encoding: "utf8", env: { PATH: process.env.PATH!, ...env } });
    return [status, stdout, stderr];
  };
  assert.deepEqual(run({ AGENT_CONSOLE_MACHINES: "private-value" }), [1, "", '{"code":"handover-config-invalid"}\n']);
});
