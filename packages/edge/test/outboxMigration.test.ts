import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OutboxStore } from "../src/outboxStore.ts";
import { outboxCredentialGeneration, SharedOutboxDispatcher } from "../src/sharedOutbox.ts";
import { listenOnLoopback } from "./support.ts";

test("migration refuses legacy paused replies while native handoff stays eligible", async () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-paused-migration-"));
  const path = join(directory, "state.sqlite");
  const target = { principalId: "owner", machine: "fixture", sessionId: "session", incarnation: "inc" };
  const posts: string[] = [];
  const daemon = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/sessions") return void response.end(JSON.stringify({ ok: true, data: { sessions: [{
      id: target.sessionId, status: "running", agent: "codex", session_incarnation: target.incarnation,
      capabilities: ["agent-session.reply-delivery.idle-boundary.v1"], idle_ready_boundary: { token: crypto.randomUUID(), generation: "1" },
    }] } }));
    let text = ""; for await (const chunk of request) text += String(chunk);
    const body = JSON.parse(text) as { text: string; request_id: string }; posts.push(body.text);
    response.end(JSON.stringify({ ok: true, data: { submitted: true, session_incarnation: target.incarnation,
      receipt: { request_id: body.request_id, session_id: target.sessionId, session_incarnation: target.incarnation,
        outcome: "submitted", code: null, delivery_kind: "idle_boundary" } } }));
  });
  const machine = { name: target.machine, url: (await listenOnLoopback(daemon)).base, token: "synthetic" };
  const principal = { id: target.principalId, token: "synthetic", machines: [target.machine], permissions: [] };
  const generation = outboxCredentialGeneration(principal, machine);
  const scope = JSON.stringify([target.principalId, target.machine, target.sessionId, target.incarnation]);
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE outbox_targets (scope TEXT PRIMARY KEY, target TEXT NOT NULL, revision INTEGER NOT NULL, holds TEXT NOT NULL) STRICT;
    CREATE TABLE outbox_items (sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
      admission_hash TEXT NOT NULL, credential_generation TEXT NOT NULL, next_attempt_at INTEGER NOT NULL,
      value TEXT NOT NULL, native_handoff INTEGER NOT NULL DEFAULT 0, UNIQUE(scope,id)) STRICT;`);
  db.prepare("INSERT INTO outbox_targets VALUES(?,?,1,'[]')").run(scope, JSON.stringify(target));
  for (const [id, native, hold] of [["plain", 0, null], ["held", 0, "edit"], ["native", 1, null]] as const) {
    const value = { id, text: id, session_incarnation: target.incarnation, state: "queued", revision: 1,
      // Only a recent reply may still be sent; the handoff keeps a current time.
      created_at: native ? Date.now() : 1, updated_at: 1, request_id: null, receipt: null, edit_hold: hold, error_code: null };
    db.prepare("INSERT INTO outbox_items(scope,id,admission_hash,credential_generation,next_attempt_at,value,native_handoff) VALUES(?,?,?,?,?,?,?)")
      .run(scope, id, id, generation, 0, JSON.stringify(value), native);
  }
  db.close();
  let store = new OutboxStore(path);
  let dispatcher = new SharedOutboxDispatcher({ store, access: () => ({ principal, machine }) });
  try {
    assert.equal(store.get(target, "plain")?.state, "refused");
    assert.equal(store.get(target, "held")?.state, "refused");
    assert.equal(store.candidate(target)?.item.id, "native");
    dispatcher.stop(); store.close(); store = new OutboxStore(path);
    assert.equal(store.get(target, "plain")?.state, "refused");
    assert.equal(store.candidate(target)?.item.id, "native");
    dispatcher = new SharedOutboxDispatcher({ store, access: () => ({ principal, machine }) });
    await dispatcher.tick();
    assert.deepEqual(posts, ["native"], "only the previously enabled handoff is POSTed");
  } finally { dispatcher.stop(); daemon.closeAllConnections(); await new Promise<void>(resolve => daemon.close(() => resolve()));
    store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a migrated edit hold still pauses the FIFO after legacy uncertainty is acknowledged", () => {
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
      value TEXT NOT NULL, native_handoff INTEGER NOT NULL DEFAULT 1, UNIQUE(scope,id)) STRICT;`);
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
    const candidate = store.candidate(target);
    assert.equal(candidate?.item.id, "new-intent");
    const attempt = store.claim(candidate!, crypto.randomUUID())!;
    assert.ok(attempt.item.request_id);
    assert.equal(store.claim(candidate!, crypto.randomUUID()), undefined, "a stale competing candidate cannot repeat the claim");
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
      value TEXT NOT NULL, native_handoff INTEGER NOT NULL DEFAULT 1, UNIQUE(scope,id)) STRICT;`);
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

test("queue metadata migration preserves receipt evidence and is idempotent", () => {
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
      .run(scope, value.id, `hash-${value.id}`, "generation", 0, JSON.stringify(value), 1);
    if (value.request_id) db.prepare("INSERT INTO outbox_attempts VALUES(?,?,?,?,?)")
      .run(value.request_id, scope, value.id, `payload-${value.id}`, JSON.stringify(value.receipt));
  }
  db.close();
  let store = new OutboxStore(path);
  try {
    assert.equal(store.candidate(target)?.item.id, "queued", "migrated uncertainty leaves eligible work dispatchable");
    const items = store.queueSnapshot(target).items;
    assert.deepEqual(items.map(item => item.delivery_state),
      ["sending", "sending", "unknown", "unknown", "delivered", "delivered", "not delivered", null]);
    assert.deepEqual(items.filter(item => item.id !== "sending").map(({ delivery_state, ...item }) => item),
      values.filter(value => value.id !== "sending"));
    const interrupted = items.find(item => item.id === "sending")!;
    assert.equal(interrupted.state, "unknown");
    assert.equal(interrupted.receipt, null);
    assert.equal(interrupted.text, values.find(value => value.id === "sending")!.text);
    assert.equal(store.intentForRequest(target, "request-3"), "unknown");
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
    assert.deepEqual(store.queueSnapshot(target).items, items, "reopening repeats no migration changes");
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

test("migration removes text from already-pruned deliveries without dropping receipt evidence", t => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-delivered-migration-"));
  const path = join(directory, "state.sqlite");
  const target = { principalId: "owner", machine: "fixture", sessionId: "session", incarnation: "inc" };
  const scope = JSON.stringify([target.principalId, target.machine, target.sessionId, target.incarnation]);
  const text = "Previously pruned reply";
  const receipt = { request_id: "old-request", session_id: target.sessionId, session_incarnation: target.incarnation,
    outcome: "command_dispatched", code: null };
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE outbox_terminal_admissions (scope TEXT NOT NULL, id TEXT NOT NULL, admission_hash TEXT NOT NULL,
    value TEXT NOT NULL, PRIMARY KEY(scope,id)) STRICT;`);
  db.prepare("INSERT INTO outbox_terminal_admissions VALUES(?,?,?,?)")
    .run(scope, "old-reply", createHash("sha256").update(text).digest("hex"), JSON.stringify({ text, receipt }));
  db.close();
  const exec = DatabaseSync.prototype.exec;
  let migrationConnection: DatabaseSync | undefined;
  let secureDeleteDuringMigration: unknown;
  const hook = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql.includes("UPDATE outbox_terminal_admissions SET value=json_remove")) {
      migrationConnection = this;
      secureDeleteDuringMigration = this.prepare("PRAGMA secure_delete").get()?.secure_delete;
    }
    return exec.call(this, sql);
  });
  const store = new OutboxStore(path);
  hook.mock.restore();
  try {
    assert.equal(secureDeleteDuringMigration, 1, "secure deletion is enabled before rewriting stored text");
    assert.equal(migrationConnection?.prepare("PRAGMA secure_delete").get()?.secure_delete, 1,
      "secure deletion remains enabled on the outbox connection after open");
    const migrated = new DatabaseSync(path);
    try {
      const { value } = migrated.prepare("SELECT value FROM outbox_terminal_admissions").get() as { value: string };
      assert.deepEqual(JSON.parse(value), { receipt });
    } finally { migrated.close(); }
    assert.throws(() => store.admit(target, "old-reply", text, "generation"), /outbox-admission-replay-pruned/);
    assert.equal(store.candidate(target), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("retirement upgrade keeps legacy receipts unscheduled and preserves new lookup metadata on reopen", t => {
  const directory = mkdtempSync(join(tmpdir(), "retirement-upgrade-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const target = { principalId: "sender", machine: "fixture", sessionId: "session", incarnation: "inc" };
  function retire(id: string, saveReceipt: boolean) {
    store.admit(target, id, "! echo example", "generation", "device");
    const attempt = store.claim(store.candidate(target)!, null)!;
    if (saveReceipt) store.settle(attempt, null);
    store.cancelUnconfirmed(target, true);
    const entry = store.queueRetirements(target, false)[0]!;
    store.retireAttempt(target, entry.id, entry.revision, false);
    return attempt.item.request_id!;
  }
  const legacy = retire("legacy", true);
  store.close();
  const db = new DatabaseSync(path);
  db.exec(`ALTER TABLE outbox_retired_attempts RENAME TO current_retirements;
    CREATE TABLE outbox_retired_attempts (
      request_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, retired_by TEXT NOT NULL, retired_at INTEGER NOT NULL
    ) STRICT;
    INSERT INTO outbox_retired_attempts SELECT request_id,principal_id,retired_by,retired_at FROM current_retirements;
    DROP TABLE current_retirements;
    CREATE INDEX outbox_retired_attempts_principal ON outbox_retired_attempts(principal_id);`);
  db.close();
  store = new OutboxStore(path);
  retire("missing", false);
  const fresh = retire("new", true);
  store.close();
  store = new OutboxStore(path);
  assert.equal(store.intentForRequest(target, legacy), "legacy");
  const read = new DatabaseSync(path, { readOnly: true });
  t.after(() => read.close());
  assert.equal(read.prepare("SELECT json_extract(receipt,'$.outcome') AS outcome FROM outbox_attempts WHERE request_id=?")
    .get(legacy)?.outcome, "unknown");
  assert.deepEqual(store.reserveRetiredLookups(Date.now(), 4), [{
    target, item: { id: "new", request_id: fresh }, credentialGeneration: "generation", deviceId: "device",
    shell: true, idleBoundary: null, observedIdleOnly: false,
  }]);
});

test("retired busy uses the saved receipt before the earlier unknown timestamp", t => {
  const directory = mkdtempSync(join(tmpdir(), "retired-busy-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const target = { principalId: "sender", machine: "fixture", sessionId: "session", incarnation: "inc" };
  const read = db.prepare("SELECT json_extract(receipt,'$.outcome') AS outcome FROM outbox_attempts WHERE request_id=?");
  for (const scenario of ["sending", "pending", "shell", "migrated"] as const) {
    store.admit(target, scenario, scenario === "shell" ? "! echo example" : "Example", "generation");
    const attempt = store.claim(store.candidate(target)!, null)!;
    const requestId = attempt.item.request_id!;
    const identity = { request_id: requestId, session_id: target.sessionId, session_incarnation: target.incarnation };
    if (scenario === "migrated") {
      // The queue upgrade marks a sending attempt unknown without creating a receipt.
      store.close();
      db.exec("DROP TABLE outbox_queue_acknowledgements");
      store = new OutboxStore(path);
    } else {
      if (scenario === "pending" || scenario === "shell") store.settle(attempt, null);
      if (scenario === "pending") store.settle(attempt, { ...identity, outcome: "pending", code: null });
      store.cancelUnconfirmed(target, true);
    }
    const entry = store.queueRetirements(target, false)[0]!;
    store.retireAttempt(target, entry.id, entry.revision, false);
    if (scenario === "sending" || scenario === "migrated") assert.deepEqual(store.reserveRetiredLookups(Date.now(), 1), []);
    store.settle(attempt, { ...identity, outcome: "refused", code: "busy" });
    assert.equal(read.get(requestId)?.outcome, scenario === "migrated" ? null : "refused", scenario);
  }
});
