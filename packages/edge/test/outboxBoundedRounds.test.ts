import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { OutboxStore, type OutboxTarget } from "../src/outboxStore.ts";
import { SharedOutboxDispatcher } from "../src/sharedOutbox.ts";

const target = (sessionId: string): OutboxTarget => ({ principalId: "owner", machine: "fixture", sessionId, incarnation: "inc" });

/** Insert settled history directly; driving thousands of admissions would only measure fsync. */
function seed(path: string, prefix: string, targets: number, itemsPerTarget: number, state: string): void {
  const db = new DatabaseSync(path);
  const addTarget = db.prepare("INSERT INTO outbox_targets(scope,target,revision,holds) VALUES(?,?,1,'[]')");
  const addItem = db.prepare(`INSERT INTO outbox_items(scope,id,admission_hash,credential_generation,next_attempt_at,intent_json,queue_position,queue_eligible)
    VALUES(?,?,'hash','generation',0,?,?,1)`);
  db.exec("BEGIN");
  for (let index = 0; index < targets; index++) {
    const value = target(`${prefix}-${index}`);
    const scope = JSON.stringify([value.principalId, value.machine, value.sessionId, value.incarnation]);
    addTarget.run(scope, JSON.stringify(value));
    for (let position = 0; position < itemsPerTarget; position++) {
      addItem.run(scope, `item-${position}`, JSON.stringify({ id: `item-${position}`, text: "Settled reply", session_incarnation: "inc",
        state, revision: 2, created_at: 1, updated_at: 1, request_id: state === "unknown" ? `${prefix}-${index}-${position}` : null,
        receipt: null, edit_hold: null, error_code: null }), position);
    }
  }
  db.exec("COMMIT");
  db.close();
}

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "outbox-bounded-rounds-"));
  const path = join(directory, "state.sqlite");
  const store = new OutboxStore(path);
  const reads: string[] = [];
  for (const method of ["snapshot", "candidate", "uncertain", "held"] as const) {
    const original = store[method].bind(store) as (value: OutboxTarget) => unknown;
    t.mock.method(store, method, ((value: OutboxTarget) => { reads.push(value.sessionId); return original(value); }) as never);
  }
  const dispatcher = new SharedOutboxDispatcher({ store, access: () => null });
  t.after(() => { dispatcher.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  /** One dispatch round plus the cleanup it starts, which needs no I/O without access. */
  const round = async () => {
    reads.length = 0;
    await dispatcher.tick();
    await new Promise(resolve => setImmediate(resolve));
    return [...reads];
  };
  return { path, store, round };
}

test("a dispatch round never reads targets whose 5,000 replies are all settled", async t => {
  const { path, store, round } = fixture(t);
  seed(path, "history", 500, 10, "submitted");
  store.admit(target("active"), "waiting", "Waiting reply", "generation");
  const reads = await round();
  assert.deepEqual(reads.filter(id => id !== "active"), []);
  assert.equal(store.get(target("active"), "waiting")?.state, "refused", "the one open target was still served");
  assert.deepEqual((await round()).filter(id => id.startsWith("history")), []);
});

test("cleanup of old refused and unconfirmed replies is bounded and not repeated every round", async t => {
  const { path, round } = fixture(t);
  seed(path, "refused", 300, 1, "refused");
  const first = new Set(await round());
  assert.ok(first.size > 0 && first.size <= 32, `one cleanup pass reads at most 32 targets, read ${first.size}`);
  assert.deepEqual(await round(), [], "the next round does not start another cleanup pass");
});

test("candidate and blocker checks use the session index and scope-bound item lookups", t => {
  const { path, store } = fixture(t);
  seed(path, "other-unknown", 200, 5, "unknown");
  seed(path, "other-waiting", 200, 5, "queued");
  const wanted = target("wanted");
  store.admit(wanted, "waiting", "Waiting reply", "generation");

  const prepare = DatabaseSync.prototype.prepare;
  const plans: string[][] = [];
  const hook = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (sql.includes("json_extract(targets.target,'$.incarnation')") && sql.includes("LIMIT 1")) {
      const plan = prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all(wanted.machine, wanted.sessionId, wanted.incarnation);
      plans.push(plan.map(row => String(row.detail)));
    }
    return prepare.call(this, sql);
  });
  assert.equal(store.candidate(wanted)?.item.id, "waiting");
  hook.mock.restore();

  assert.equal(plans.length, 2);
  for (const plan of plans) {
    assert.match(plan[0]!, /SEARCH targets USING INDEX outbox_targets_session/);
    assert.match(plan[1]!, /SEARCH items USING INDEX.*scope=\?/);
  }
});
