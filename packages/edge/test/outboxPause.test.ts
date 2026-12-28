import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { OUTBOX_PAUSE_MAX_MS, OutboxStore, SHARED_PROMPT_SUBMIT_TIMEOUT_MS } from "../src/outboxStore.ts";

const target = { principalId: "owner", machine: "machine-a", sessionId: "session-a", incarnation: "incarnation-a" };
const start = 1_900_000_000_000;
const maintenance = { code: "outbox-maintenance", status: 503 };

function open(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "outbox-pause-"));
  const path = join(directory, "state.sqlite");
  const stores: OutboxStore[] = [];
  t.after(() => { for (const store of stores) store.close(); rmSync(directory, { recursive: true, force: true }); });
  const connect = () => { const store = new OutboxStore(path); stores.push(store); return store; };
  return { path, connect };
}

test("a pause belongs to its token, is never extended and is shared by every connection", t => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const { connect } = open(t);
  const operator = connect(), edge = connect();
  assert.deepEqual(operator.pause("deploy-a", 60_000), { expires_at: start + 60_000 });
  assert.equal(edge.paused(), true);
  t.mock.timers.tick(10_000);
  assert.deepEqual(operator.pause("deploy-a", 60_000), { expires_at: start + 60_000 }, "a retry keeps the first expiry");
  assert.throws(() => operator.pause("deploy-b", 60_000), { code: "outbox-pause-busy" });
  assert.throws(() => operator.resume("deploy-b"), { code: "outbox-pause-not-owner" });
  assert.equal(edge.paused(), true, "another operation cannot open the edge");
  assert.equal(operator.resume("deploy-a"), true);
  assert.equal(edge.paused(), false);
  assert.equal(operator.resume("deploy-a"), false, "a repeated resume reports that the pause had ended");
  assert.throws(() => operator.pause("deploy-a", 60_000), { code: "outbox-pause-ended" });
  assert.equal(operator.pause("deploy-b", 60_000).expires_at, start + 70_000);
});

test("a pause whose caller dies ends at its expiry, and its length is limited", t => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const { connect } = open(t);
  let store = connect();
  for (const duration of [0, -1, 1.5, OUTBOX_PAUSE_MAX_MS + 1, Number.NaN])
    assert.throws(() => store.pause("deploy-a", duration), { code: "outbox-invalid-request" });
  store.pause("deploy-a", OUTBOX_PAUSE_MAX_MS);
  store = connect();
  t.mock.timers.tick(OUTBOX_PAUSE_MAX_MS - 1);
  assert.throws(() => store.admit(target, "reply", "Text", "generation"), maintenance);
  t.mock.timers.tick(1);
  assert.equal(store.admit(target, "reply", "Text", "generation").created, true);
  assert.equal(store.resume("deploy-a"), false);
});

test("a clock that moves back cannot lengthen a pause", t => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const store = open(t).connect();
  store.pause("deploy-a", OUTBOX_PAUSE_MAX_MS);
  t.mock.timers.setTime(start - 3_600_000);
  assert.equal(store.paused(), false);
});

test("a pause refuses new work after existing results, and changes no row", t => {
  const store = open(t).connect();
  store.admit(target, "queued", "Queued", "generation");
  store.admit(target, "cancelled", "Cancelled", "generation");
  store.cancelQueueItem(target, "cancelled", store.get(target, "cancelled")!.revision, null);
  for (const id of ["local", "discarded"]) {
    store.admit(target, id, id, "generation");
    store.refuse({ target, item: store.get(target, id)! }, "outbox-reply-stale");
  }
  store.pause("deploy-a", 60_000);
  const before = store.snapshot(target);

  assert.equal(store.admit(target, "queued", "Queued", "generation").created, false);
  assert.equal(store.admit(target, "cancelled", "Cancelled", "generation").item.state, "cancelled");
  assert.throws(() => store.admit(target, "queued", "Changed", "generation"), { code: "outbox-intent-conflict" });
  assert.throws(() => store.admit(target, "new", "New", "generation"), maintenance);
  assert.throws(() => store.transfer(target, [{ id: "moved", text: "Moved", request_id: null }], "generation"), maintenance);
  // This refusal has no request to supersede, so its resend puts the same row back without a new admission.
  const local = store.get(target, "local")!;
  assert.throws(() => store.actOnRefused(target, "local", { operation: "retry_refused", base_revision: local.revision }, "generation"), maintenance);
  assert.deepEqual(store.snapshot(target), before);
  assert.equal(store.actOnRefused(target, "discarded", { operation: "discard_refused",
    base_revision: store.get(target, "discarded")!.revision }).state, "cancelled", "discard sends nothing, so it still works");

  store.resume("deploy-a");
  assert.equal(store.admit(target, "new", "New", "generation").created, true);
  assert.equal(store.actOnRefused(target, "local", { operation: "retry_refused", base_revision: local.revision }, "generation").state, "queued");
});

test("a claim and a pause exclude each other, and an open send is counted until it ends or lapses", t => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const { connect } = open(t);
  const edge = connect(), operator = connect();
  edge.admit(target, "first", "First", "generation");
  edge.admit({ ...target, sessionId: "session-b" }, "second", "Second", "generation");
  const claimed = edge.claim(edge.candidate(target)!, null)!;
  const waiting = edge.candidate({ ...target, sessionId: "session-b" })!;
  const direct = edge.beginSend(10_000);
  operator.pause("deploy-a", OUTBOX_PAUSE_MAX_MS);
  assert.equal(edge.claim(waiting, null), undefined, "a candidate read before the pause cannot be claimed after it");
  assert.throws(() => edge.beginSend(10_000), maintenance);
  assert.deepEqual(operator.pauseStatus(), { paused: true, owner_token: "deploy-a", expires_at: start + OUTBOX_PAUSE_MAX_MS,
    remaining_ms: OUTBOX_PAUSE_MAX_MS, in_flight: 2, queued: 1, sending: 1, unknown: 0 });
  edge.endSend(direct);
  assert.equal(operator.pauseStatus().in_flight, 1);
  edge.settle(claimed, null);
  edge.endSend(claimed.item.request_id!);
  assert.partialDeepStrictEqual(operator.pauseStatus(), { in_flight: 0, queued: 1, sending: 0, unknown: 1 });
  operator.resume("deploy-a");
  edge.claim(edge.candidate({ ...target, sessionId: "session-b" })!, null);
  // The edge died with this send open.
  t.mock.timers.tick(SHARED_PROMPT_SUBMIT_TIMEOUT_MS + 1_000);
  assert.partialDeepStrictEqual(operator.pauseStatus(), { paused: false, in_flight: 0, sending: 1 });
});

test("the operator command pauses, reports and resumes the edge database", async t => {
  const { path, connect } = open(t);
  const script = fileURLToPath(new URL("../scripts/outbox-pause.ts", import.meta.url));
  const run = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>(resolve => {
    execFile(process.execPath, ["--conditions=source", script, ...args], (error, out, err) =>
      resolve({ code: error ? Number(error.code) : 0, out, err: err.split("\n").filter(line => line.startsWith("{")).join() }));
  });
  assert.deepEqual(await run("status", "--db", path), { code: 1, out: "", err: '{"code":"outbox-database-not-found"}' });
  assert.equal(existsSync(path), false, "a wrong path creates no database");
  const edge = connect();
  chmodSync(path, 0o644);
  assert.equal((await run("status", "--db", path)).err, '{"code":"outbox-database-not-private"}');
  chmodSync(path, 0o600);
  const paused = await run("pause", "--db", path, "--token", "deploy-a", "--seconds", "600");
  assert.equal(paused.code, 0, paused.err);
  const { expires_at } = JSON.parse(paused.out) as { expires_at: number };
  assert.throws(() => edge.admit(target, "reply", "Text", "generation"), maintenance);
  const status = JSON.parse((await run("status", "--db", path)).out) as Record<string, unknown>;
  assert.partialDeepStrictEqual(status, { paused: true, owner_token: "deploy-a", expires_at, in_flight: 0, queued: 0 });
  assert.deepEqual(await run("resume", "--db", path, "--token", "deploy-b"), { code: 1, out: "", err: '{"code":"outbox-pause-not-owner"}' });
  for (const args of [["pause", "--db", path, "--token", "deploy-a"], ["pause", "--db", path, "--token", "deploy-a", "--seconds", "901"],
    ["resume", "--db", path], ["status"], ["status", "--db", path, "--unknown"]])
    assert.equal((await run(...args)).err, '{"code":"outbox-invalid-request"}', args.join(" "));
  assert.equal((await run("resume", "--db", path, "--token", "deploy-a")).out, '{"resumed":true}\n');
  assert.equal(edge.admit(target, "reply", "Text", "generation").created, true);
  assert.match((await run("--help")).out, /80 seconds/);
});
