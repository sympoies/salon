import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OutboxStore } from "../src/outboxStore.ts";

function releaseUnknown(store: OutboxStore, target: Parameters<OutboxStore["queueBlockers"]>[0], id: string, revision: number) {
  const blocker = store.queueBlockers(target).find(value => value.item.id === id)!;
  store.releaseBlocker(target, blocker.id, revision, false);
  return store.get(target, id)!;
}

test("old held and unknown rows pause the migrated FIFO until explicitly released", () => {
  const directory = mkdtempSync(join(tmpdir(), "console-outbox-migration-"));
  const path = join(directory, "state.sqlite");
  const target = { principalId: "owner", machine: "fixture", sessionId: "session-a", incarnation: "inc-a" };
  const scope = JSON.stringify([target.principalId, target.machine, target.sessionId, target.incarnation]);
  const values = [
    { id: "held", state: "queued", request_id: null, edit_hold: "old-edit" },
    { id: "uncertain", state: "unknown", request_id: "old-request", edit_hold: null },
  ].map(value => ({ text: `Retained ${value.id} text`, session_incarnation: target.incarnation,
    revision: 7, created_at: 1, updated_at: 2, receipt: null, error_code: null, ...value }));
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE outbox_targets (scope TEXT PRIMARY KEY, target TEXT NOT NULL, revision INTEGER NOT NULL, holds TEXT NOT NULL) STRICT;
    CREATE TABLE outbox_items (sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
      admission_hash TEXT NOT NULL, credential_generation TEXT NOT NULL, next_attempt_at INTEGER NOT NULL,
      value TEXT NOT NULL, UNIQUE(scope,id)) STRICT;`);
  old.prepare("INSERT INTO outbox_targets VALUES(?,?,7,?)").run(scope, JSON.stringify(target), JSON.stringify(["old-compose"]));
  for (const value of values) old.prepare("INSERT INTO outbox_items(scope,id,admission_hash,credential_generation,next_attempt_at,value) VALUES(?,?,?,?,?,?)")
    .run(scope, value.id, "original-hash", "credentials", 0, JSON.stringify(value));
  old.close();
  let store = new OutboxStore(path);
  try {
    assert.deepEqual(store.snapshot(target), { revision: 7, items: values, compose_holds: ["old-compose"] });
    const heldBlocker = store.queueBlockers(target).find(blocker => blocker.item.id === "held")!;
    assert.equal(heldBlocker.kind, "hold");
    store.close(); store = new OutboxStore(path);
    assert.equal(store.queueBlockers(target).find(blocker => blocker.item.id === "held")?.id, heldBlocker.id);
    assert.equal(store.candidate(target), undefined, "migration must not release or submit historical intentions");
    store.admit(target, "new-intent", "A new deliberate follow-up", "credentials");
    assert.equal(store.candidate(target), undefined, "the held head pauses later input");
    store.cancelQueueItem(target, "held", 7, "old-edit");
    assert.equal(store.candidate(target), undefined, "the unknown attempt also pauses later input");
    releaseUnknown(store, target, "uncertain", 7);
    const candidate = store.candidate(target)!;
    assert.equal(candidate.item.id, "new-intent");
    const attempt = store.claim(candidate, crypto.randomUUID())!;
    assert.ok(attempt.item.request_id);
    assert.equal(store.claim(candidate, crypto.randomUUID()), undefined, "a stale competing candidate cannot repeat the claim");
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "submitted", code: null });
    store.close(); store = new OutboxStore(path);
    assert.equal(store.get(target, "held")?.state, "cancelled");
    assert.equal(store.get(target, "uncertain")?.request_id, "old-request");
    assert.equal(store.queueBlockers(target).length, 0);
    assert.deepEqual(store.snapshot(target).compose_holds, ["old-compose"]);
    assert.equal(store.candidate(target), undefined, "neither historical intentions nor submitted input may replay");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

// Archive and delete wait only for a reply that may still reach the provider.
test("archive and delete wait only for replies that may still be handed to the provider", () => {
  const directory = mkdtempSync(join(tmpdir(), "console-outbox-lifecycle-"));
  const path = join(directory, "state.sqlite");
  const target = { principalId: "owner", machine: "fixture", sessionId: "session-b", incarnation: "inc-b" };
  const scope = JSON.stringify([target.principalId, target.machine, target.sessionId, target.incarnation]);
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE outbox_targets (scope TEXT PRIMARY KEY, target TEXT NOT NULL, revision INTEGER NOT NULL, holds TEXT NOT NULL) STRICT;
    CREATE TABLE outbox_items (sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
      admission_hash TEXT NOT NULL, credential_generation TEXT NOT NULL, next_attempt_at INTEGER NOT NULL,
      value TEXT NOT NULL, UNIQUE(scope,id)) STRICT;`);
  old.prepare("INSERT INTO outbox_targets VALUES(?,?,1,'[]')").run(scope, JSON.stringify(target));
  old.prepare("INSERT INTO outbox_items(scope,id,admission_hash,credential_generation,next_attempt_at,value) VALUES(?,?,?,?,?,?)")
    .run(scope, "held", "original-hash", "credentials", 0, JSON.stringify({ id: "held", text: "Old held text", state: "queued",
      session_incarnation: target.incarnation, revision: 1, created_at: 1, updated_at: 2, request_id: null, receipt: null,
      edit_hold: "old-edit", error_code: null }));
  old.close();
  const store = new OutboxStore(path);
  const lifecycle = () => { try { const fence = store.beginLifecycle(target.machine, target.sessionId, target.incarnation, "archive"); store.releaseLifecycle(fence); return "open"; }
    catch (error) { return (error as { code?: string }).code; } };
  try {
    assert.equal(lifecycle(), "outbox-pending-replies", "a held waiting row still protects archive or delete");
    store.cancelQueueItem(target, "held", 1, "old-edit");
    assert.equal(lifecycle(), "open");
    store.admit(target, "refused", "Refused by the provider", "credentials");
    assert.equal(lifecycle(), "outbox-pending-replies", "a reply waiting for handoff still holds the session");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "refused", code: "session-blocked" });
    assert.equal(store.get(target, "refused")?.state, "refused");
    assert.equal(lifecycle(), "open", "a definitely refused reply never reaches the provider, so archive and delete proceed");
    store.admit(target, "uncertain", "Outcome unknown", "credentials");
    const sent = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(sent, { request_id: sent.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "unknown", code: "structured-prompt-outcome-unknown" });
    assert.equal(lifecycle(), "outbox-pending-replies", "an uncertain reply may still reach the provider");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("queue metadata migration preserves every row state and is idempotent", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-queue-migration-"));
  const path = join(directory, "state.sqlite");
  const target = { principalId: "owner", machine: "fixture", sessionId: "session-c", incarnation: "inc-c" };
  const scope = JSON.stringify([target.principalId, target.machine, target.sessionId, target.incarnation]);
  const states = ["queued", "held", "sending", "unknown", "submitted", "command_dispatched", "refused", "cancelled"];
  const values = states.map((state, index) => ({ id: state, text: `Reply ${index}`, session_incarnation: target.incarnation,
    state: state === "held" ? "queued" : state, revision: index + 1, created_at: index, updated_at: index,
    request_id: ["sending", "unknown", "submitted", "command_dispatched", "refused"].includes(state) ? `request-${index}` : null,
    receipt: ["sending", "unknown", "submitted", "command_dispatched", "refused"].includes(state)
      ? { request_id: `request-${index}`, session_id: target.sessionId, session_incarnation: target.incarnation,
        outcome: state === "sending" ? "pending" : state, code: state === "refused" ? "session-blocked" : null } : null,
    edit_hold: state === "held" ? "hold-a" : null, error_code: null }));
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE outbox_targets (scope TEXT PRIMARY KEY, target TEXT NOT NULL, revision INTEGER NOT NULL, holds TEXT NOT NULL) STRICT;
    CREATE TABLE outbox_items (sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
      admission_hash TEXT NOT NULL, credential_generation TEXT NOT NULL, next_attempt_at INTEGER NOT NULL,
      value TEXT NOT NULL, native_handoff INTEGER NOT NULL DEFAULT 0, device_id TEXT,
      compaction_retry_until INTEGER NOT NULL DEFAULT 0, UNIQUE(scope,id)) STRICT;
    CREATE TABLE outbox_attempts (request_id TEXT PRIMARY KEY, scope TEXT NOT NULL, intent_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL, receipt TEXT) STRICT;`);
  db.prepare("INSERT INTO outbox_targets VALUES(?,?,12,'[]')").run(scope, JSON.stringify(target));
  for (const value of values) {
    db.prepare("INSERT INTO outbox_items(scope,id,admission_hash,credential_generation,next_attempt_at,value,native_handoff) VALUES(?,?,?,?,?,?,?)")
      .run(scope, value.id, `hash-${value.id}`, "generation", 0, JSON.stringify(value), value.id === "held" ? 0 : 1);
    if (value.request_id) db.prepare("INSERT INTO outbox_attempts VALUES(?,?,?,?,?)")
      .run(value.request_id, scope, value.id, `payload-${value.id}`, JSON.stringify(value.receipt));
  }
  db.close();
  let store = new OutboxStore(path);
  try {
    assert.deepEqual(store.queueSnapshot(target).items, values);
    assert.equal(store.intentForRequest(target, "request-3"), "unknown");
    assert.equal(store.candidate(target), undefined, "a migrated uncertain attempt blocks all waiting rows");
    const migrated = new DatabaseSync(path);
    const columns = (migrated.prepare("PRAGMA table_info(outbox_items)").all() as { name: string }[]).map(column => column.name);
    assert.ok(columns.includes("intent_json"));
    assert.ok(!columns.includes("value"), "the retired store format must not remain readable");
    assert.ok(columns.includes("queue_eligible") && !columns.includes("native_handoff"));
    const attempts = migrated.prepare("SELECT request_id,receipt FROM outbox_attempts ORDER BY request_id").all() as { request_id: string; receipt: string }[];
    assert.deepEqual(attempts.map(row => [row.request_id, JSON.parse(row.receipt)]),
      values.filter(value => value.request_id).map(value => [value.request_id, value.receipt]));
    migrated.close();
    store.close(); store = new OutboxStore(path);
    assert.deepEqual(store.queueSnapshot(target).items, values, "reopening repeats no migration changes");
    assert.equal(store.intentForRequest(target, "request-3"), "unknown");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("failed queue migration rolls back its new table and column", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-queue-migration-failure-"));
  const path = join(directory, "state.sqlite");
  let db = new DatabaseSync(path);
  db.exec(`CREATE TABLE outbox_items (sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
    admission_hash TEXT NOT NULL, credential_generation TEXT NOT NULL, next_attempt_at INTEGER NOT NULL,
    value TEXT NOT NULL, UNIQUE(scope,id)) STRICT;
    CREATE TABLE outbox_lifecycle (machine TEXT NOT NULL, session_id TEXT NOT NULL, incarnation TEXT,
      PRIMARY KEY(machine,session_id)) STRICT;`);
  db.close();
  try {
    assert.throws(() => new OutboxStore(path), /outbox-durability-unavailable/);
    db = new DatabaseSync(path);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='outbox_terminal_admissions'").get(), undefined);
    const columns = (db.prepare("PRAGMA table_info(outbox_items)").all() as { name: string }[]).map(column => column.name);
    assert.ok(columns.includes("value"), "a failed migration retains the old format");
    assert.ok(!columns.includes("intent_json") && !columns.includes("queue_position"));
    db.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
