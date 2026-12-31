import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { OutboxStore, type OutboxTarget } from "../src/outboxStore.ts";
import { readOutboxSessionCounts } from "../src/outboxLifecycleCounts.ts";

const cli = fileURLToPath(new URL("../scripts/outbox-lifecycle.ts", import.meta.url));

type CommandError = Error & { status: number; stdout: string; stderr: string };

function runCounts(dbPath: string, machine: string, session: string, extra: string[] = []): string {
  return execFileSync(process.execPath, [
    "--conditions=source", cli, "--db", dbPath, "--machine", machine, "--session", session, "--counts", ...extra,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function runCountsFailure(dbPath: string, machine: string, session: string, extra: string[] = []): CommandError {
  try {
    runCounts(dbPath, machine, session, extra);
  } catch (error) {
    return error as CommandError;
  }
  assert.fail("expected --counts invocation to exit non-zero");
}

function makeDb(t: TestContext, wal = false): { dir: string; path: string; store: OutboxStore } {
  const dir = mkdtempSync(join(tmpdir(), "salon-outbox-counts-"));
  const path = join(dir, "state.sqlite");
  if (wal) {
    const db = new DatabaseSync(path);
    try {
      assert.equal(db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode, "wal");
    } finally { db.close(); }
  }
  const store = new OutboxStore(path);
  chmodSync(path, 0o600);
  t.after(() => {
    try { store.close(); } catch { /* already closed */ }
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    try { chmodSync(path, 0o600); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, path, store };
}

test("--counts prints only per-incarnation state counts, timestamps and blocks_removal with no sensitive fields", t => {
  const { path, store } = makeDb(t);
  const marker = "SECRET-MARKER-98765";
  const targetA: OutboxTarget = { principalId: `principal-${marker}-a`, machine: "host-a", sessionId: "sess-1", incarnation: "inc-1" };
  const targetB: OutboxTarget = { principalId: `principal-${marker}-b`, machine: "host-a", sessionId: "sess-1", incarnation: "inc-1" };
  const targetInc2: OutboxTarget = { principalId: `principal-${marker}-a`, machine: "host-a", sessionId: "sess-1", incarnation: "inc-2" };
  const otherSession: OutboxTarget = { principalId: `principal-${marker}-a`, machine: "host-a", sessionId: "sess-other", incarnation: "inc-9" };

  store.admit(targetA, `reply-${marker}-1`, `hello ${marker} one`, "gen-1", `device-${marker}-1`);
  store.admit(targetB, `reply-${marker}-2`, `hello ${marker} two`, "gen-1", `device-${marker}-2`);
  store.admit(targetA, `reply-${marker}-3`, `hello ${marker} three`, "gen-1", `device-${marker}-3`);
  const claimed = store.claim(store.candidate(targetA)!, "boundary-1")!;
  store.settle(claimed, {
    request_id: claimed.item.request_id, session_id: targetA.sessionId,
    session_incarnation: targetA.incarnation, outcome: "submitted", code: null,
  });
  store.admit(targetInc2, `reply-${marker}-4`, `hello ${marker} four`, "gen-1", `device-${marker}-4`);
  store.admit(otherSession, `reply-${marker}-other`, `other ${marker}`, "gen-1", `device-${marker}-other`);

  // Set deterministic timestamps so oldest_created_at and newest_updated_at are unambiguous.
  const rw = new DatabaseSync(path);
  try {
    const stamp = rw.prepare("UPDATE outbox_items SET intent_json=json_set(intent_json,'$.created_at',?,'$.updated_at',?) WHERE id=?");
    stamp.run(1000, 1050, `reply-${marker}-1`); // submitted on inc-1
    stamp.run(2000, 2500, `reply-${marker}-2`); // queued on inc-1 (principal B)
    stamp.run(1500, 2100, `reply-${marker}-3`); // queued on inc-1 (principal A)
    stamp.run(3000, 3200, `reply-${marker}-4`); // queued on inc-2
  } finally { rw.close(); }

  const raw = runCounts(path, "host-a", "sess-1");
  assert.equal(raw.includes(marker), false, "output must never include text, reply IDs, principal or device");
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), ["blocks_removal", "incarnations"]);
  assert.deepEqual(parsed, {
    blocks_removal: 3,
    incarnations: [
      {
        incarnation: "inc-1",
        blocks_removal: 2,
        states: {
          queued: { count: 2, oldest_created_at: 1500, newest_updated_at: 2500 },
          submitted: { count: 1, oldest_created_at: 1000, newest_updated_at: 1050 },
        },
      },
      {
        incarnation: "inc-2",
        blocks_removal: 1,
        states: {
          queued: { count: 1, oldest_created_at: 3000, newest_updated_at: 3200 },
        },
      },
    ],
  });
});

test("--counts opens the database read-only, writes nothing and works while the edge store is open", t => {
  const { dir, path, store } = makeDb(t);
  const target: OutboxTarget = { principalId: "owner", machine: "host-a", sessionId: "sess-ro", incarnation: "inc-1" };
  store.admit(target, "reply-1", "pending reply", "gen-1");

  // Works while the live OutboxStore holds the database open.
  const whileOpen = JSON.parse(runCounts(path, "host-a", "sess-ro")) as { blocks_removal: number };
  assert.equal(whileOpen.blocks_removal, 1);

  store.close();
  const beforeStat = statSync(path);
  const beforeEntries = readdirSync(dir).sort();
  chmodSync(path, 0o400);
  chmodSync(dir, 0o500);

  const readOnly = JSON.parse(runCounts(path, "host-a", "sess-ro")) as { blocks_removal: number };
  assert.equal(readOnly.blocks_removal, 1);
  assert.deepEqual(readdirSync(dir).sort(), beforeEntries, "must not create journal, WAL or shm files");
  const afterStat = statSync(path);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.equal(afterStat.size, beforeStat.size);
});

for (const live of [true, false]) {
  test(`--counts preserves the database file with a ${live ? "live" : "cleanly closed"} WAL store`, t => {
    const { dir, path, store } = makeDb(t, true);
    const target = { principalId: "owner", machine: "host-a", sessionId: "sess-wal", incarnation: "inc-1" };
    const { item } = store.admit(target, "reply-1", "pending reply", "gen-1");
    if (!live) store.close();

    const before = readdirSync(dir).sort();
    if (!live) assert.deepEqual(before, ["state.sqlite"]);
    const bytes = readFileSync(path);
    const mtime = statSync(path, { bigint: true }).mtimeNs;
    const counts = JSON.parse(runCounts(path, target.machine, target.sessionId));
    assert.equal(counts.blocks_removal, 1);
    assert.deepEqual(readFileSync(path), bytes);
    assert.equal(statSync(path, { bigint: true }).mtimeNs, mtime);

    const after = readdirSync(dir).sort();
    if (live) {
      assert.deepEqual(after, before);
      return;
    }
    const sidecars = ["state.sqlite-wal", "state.sqlite-shm"];
    assert.deepEqual(after.filter(name => !sidecars.includes(name)), before);
    if (after.includes("state.sqlite-wal")) assert.equal(statSync(path + "-wal").size, 0);

    const reopened = new OutboxStore(path);
    try {
      assert.deepEqual(reopened.candidate(target)?.item, item);
    } finally { reopened.close(); }
  });
}

test("--counts blocks_removal agrees with the lifecycle fence for every state and attempt condition", t => {
  type Scenario = {
    name: string;
    setup: (store: OutboxStore, path: string, target: OutboxTarget) => void;
    expectedState: string;
    expectedBlocks: number;
  };
  const scenarios: Scenario[] = [
    {
      name: "queued eligible",
      setup: (store, _path, target) => { store.admit(target, "r1", "hello", "gen"); },
      expectedState: "queued",
      expectedBlocks: 1,
    },
    {
      name: "queued held",
      setup: (store, _path, target) => {
        const { item } = store.admit(target, "r1", "hello", "gen");
        store.holdQueueItem(target, item.id, item.revision, "hold-1");
      },
      expectedState: "queued",
      expectedBlocks: 1,
    },
    {
      name: "queued not queue_eligible",
      setup: (store, path, target) => {
        store.admit(target, "r1", "hello", "gen");
        const db = new DatabaseSync(path);
        try { db.prepare("UPDATE outbox_items SET queue_eligible=0 WHERE id='r1'").run(); } finally { db.close(); }
      },
      expectedState: "queued",
      expectedBlocks: 0,
    },
    {
      name: "sending active",
      setup: (store, _path, target) => {
        store.admit(target, "r1", "hello", "gen");
        store.claim(store.candidate(target)!, "b1");
      },
      expectedState: "sending",
      expectedBlocks: 1,
    },
    {
      name: "sending acknowledged",
      setup: (store, path, target) => {
        store.admit(target, "r1", "hello", "gen");
        const claimed = store.claim(store.candidate(target)!, "b1")!;
        const db = new DatabaseSync(path);
        try {
          db.prepare("INSERT INTO outbox_queue_acknowledgements(request_id,intent_id,principal_id,reason,acknowledged_at) VALUES(?,?,?,'ack',1)")
            .run(claimed.item.request_id!, "r1", target.principalId);
        } finally { db.close(); }
      },
      expectedState: "sending",
      expectedBlocks: 0,
    },
    {
      name: "sending obsolete",
      setup: (store, _path, target) => {
        store.admit(target, "r1", "hello", "gen");
        store.claim(store.candidate(target)!, "b1");
        store.cancelUnconfirmed(target, true);
      },
      expectedState: "sending",
      expectedBlocks: 0,
    },
    {
      name: "unknown active",
      setup: (store, _path, target) => {
        store.admit(target, "r1", "hello", "gen");
        const claimed = store.claim(store.candidate(target)!, "b1")!;
        store.settle(claimed, null);
      },
      expectedState: "unknown",
      expectedBlocks: 1,
    },
    {
      name: "unknown acknowledged",
      setup: (store, _path, target) => {
        store.admit(target, "r1", "hello", "gen");
        const claimed = store.claim(store.candidate(target)!, "b1")!;
        store.settle(claimed, null);
        const blocker = store.queueBlockers(target)[0]!;
        store.releaseBlocker(target, blocker.id, blocker.item.revision, true);
      },
      expectedState: "unknown",
      expectedBlocks: 0,
    },
    {
      name: "unknown obsolete",
      setup: (store, _path, target) => {
        store.admit(target, "r1", "hello", "gen");
        const claimed = store.claim(store.candidate(target)!, "b1")!;
        store.settle(claimed, null);
        store.cancelUnconfirmed(target, true);
      },
      expectedState: "unknown",
      expectedBlocks: 0,
    },
    {
      name: "submitted",
      setup: (store, _path, target) => {
        store.admit(target, "r1", "hello", "gen");
        const claimed = store.claim(store.candidate(target)!, "b1")!;
        store.settle(claimed, {
          request_id: claimed.item.request_id, session_id: target.sessionId,
          session_incarnation: target.incarnation, outcome: "submitted", code: null,
        });
      },
      expectedState: "submitted",
      expectedBlocks: 0,
    },
    {
      name: "command_dispatched",
      setup: (store, _path, target) => {
        store.admit(target, "r1", "! pwd", "gen");
        const claimed = store.claim(store.candidate(target)!, null)!;
        store.settle(claimed, {
          request_id: claimed.item.request_id, session_id: target.sessionId,
          session_incarnation: target.incarnation, outcome: "command_dispatched", code: null,
        });
      },
      expectedState: "command_dispatched",
      expectedBlocks: 0,
    },
    {
      name: "refused",
      setup: (store, _path, target) => {
        store.admit(target, "r1", "hello", "gen");
        const candidate = store.candidate(target)!;
        store.refuse(candidate, "outbox-reply-stale");
      },
      expectedState: "refused",
      expectedBlocks: 0,
    },
    {
      name: "cancelled",
      setup: (store, _path, target) => {
        const { item } = store.admit(target, "r1", "hello", "gen");
        store.cancelQueueItem(target, item.id, item.revision, null);
      },
      expectedState: "cancelled",
      expectedBlocks: 0,
    },
  ];

  for (const scenario of scenarios) {
    const { path, store } = makeDb(t);
    const target: OutboxTarget = { principalId: "owner", machine: "host-a", sessionId: "sess-s", incarnation: "inc-1" };
    scenario.setup(store, path, target);

    const out = JSON.parse(runCounts(path, "host-a", "sess-s")) as {
      blocks_removal: number;
      incarnations: { incarnation: string; blocks_removal: number; states: Record<string, { count: number }> }[];
    };
    assert.equal(out.blocks_removal, scenario.expectedBlocks, `${scenario.name}: top-level blocks_removal`);
    assert.equal(out.incarnations.length, 1, `${scenario.name}: one incarnation`);
    assert.equal(out.incarnations[0]!.blocks_removal, scenario.expectedBlocks, `${scenario.name}: incarnation blocks_removal`);
    assert.equal(out.incarnations[0]!.states[scenario.expectedState]?.count, 1, `${scenario.name}: state count`);

    // Verify exact agreement with OutboxStore.beginLifecycle.
    let fenceBlocked = false;
    try {
      const fence = store.beginLifecycle("host-a", "sess-s", null, "delete");
      store.releaseLifecycle(fence);
    } catch (error) {
      assert.match(String(error), /outbox-pending-replies/, `${scenario.name}: expected outbox-pending-replies`);
      fenceBlocked = true;
    }
    assert.equal(fenceBlocked, scenario.expectedBlocks > 0, `${scenario.name}: must agree with beginLifecycle`);
  }
});

test("--counts prints zero counts for a session without replies and exits non-zero for unreadable DB or unsupported schema", t => {
  const { dir, path } = makeDb(t);

  // Valid DB, session has no replies -> zero counts, exit 0.
  const empty = JSON.parse(runCounts(path, "host-a", "missing-session"));
  assert.deepEqual(empty, { blocks_removal: 0, incarnations: [] });

  // Conflicting flags -> non-zero, no stdout.
  const proofPath = join(dir, "proof.json");
  writeFileSync(proofPath, "{}", { mode: 0o600 });
  const conflict = runCountsFailure(path, "host-a", "missing-session", ["--proof-file", proofPath]);
  assert.equal(conflict.status, 1);
  assert.equal(conflict.stdout, "");

  // Missing database -> non-zero, no stdout.
  const missing = runCountsFailure(join(dir, "nope.sqlite"), "host-a", "sess");
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");

  // Unreadable (corrupt non-SQLite) database -> non-zero, no stdout.
  const corrupt = join(dir, "corrupt.sqlite");
  writeFileSync(corrupt, "not a sqlite database", { mode: 0o600 });
  const corruptErr = runCountsFailure(corrupt, "host-a", "sess");
  assert.equal(corruptErr.status, 1);
  assert.equal(corruptErr.stdout, "");

  // Empty SQLite database (no outbox tables) -> unsupported schema, non-zero, never looks like zero.
  const blankDbPath = join(dir, "blank.sqlite");
  const blankDb = new DatabaseSync(blankDbPath);
  blankDb.close();
  chmodSync(blankDbPath, 0o600);
  const blankErr = runCountsFailure(blankDbPath, "host-a", "sess");
  assert.equal(blankErr.status, 1);
  assert.equal(blankErr.stdout, "");

  // Legacy unmigrated schema missing outbox_queue_acknowledgements and obsolete -> non-zero, no migration performed.
  const legacyDbPath = join(dir, "legacy.sqlite");
  const legacyDb = new DatabaseSync(legacyDbPath);
  legacyDb.exec(`
    CREATE TABLE outbox_targets (scope TEXT PRIMARY KEY, target TEXT NOT NULL, revision INTEGER NOT NULL, holds TEXT NOT NULL) STRICT;
    CREATE TABLE outbox_items (sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
      admission_hash TEXT NOT NULL, credential_generation TEXT NOT NULL, next_attempt_at INTEGER NOT NULL,
      value TEXT NOT NULL, UNIQUE(scope,id)) STRICT;
    CREATE TABLE outbox_attempts (request_id TEXT PRIMARY KEY, scope TEXT NOT NULL, intent_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL, receipt TEXT) STRICT;
  `);
  legacyDb.close();
  chmodSync(legacyDbPath, 0o600);
  const legacyBefore = statSync(legacyDbPath);
  const legacyErr = runCountsFailure(legacyDbPath, "host-a", "sess");
  assert.equal(legacyErr.status, 1);
  assert.equal(legacyErr.stdout, "");
  assert.equal(statSync(legacyDbPath).mtimeMs, legacyBefore.mtimeMs, "unsupported schema must not be migrated");
});

test("readOutboxSessionCounts reads one consistent snapshot across items and attempt lookups", t => {
  const runInterleaved = (wal: boolean) => {
    const { path, store } = makeDb(t);
    const target: OutboxTarget = { principalId: "owner", machine: "host-a", sessionId: "sess-tx", incarnation: "inc-1" };
    store.admit(target, "r1", "first reply", "gen");
    const claimed = store.claim(store.candidate(target)!, "b1")!;
    store.settle(claimed, null);
    store.close();

    if (wal) {
      const setup = new DatabaseSync(path);
      try { setup.exec("PRAGMA journal_mode=WAL"); } finally { setup.close(); }
    }

    let writerBusy = false;
    let writerCommitted = false;
    const counts = readOutboxSessionCounts(path, "host-a", "sess-tx", () => {
      const writer = new DatabaseSync(path, { timeout: 0 });
      try {
        writer.exec("BEGIN IMMEDIATE");
        writer.prepare("INSERT INTO outbox_queue_acknowledgements(request_id,intent_id,principal_id,reason,acknowledged_at) VALUES(?,?,?,'ack',1)")
          .run(claimed.item.request_id!, "r1", target.principalId);
        const scope = JSON.stringify([target.principalId, target.machine, target.sessionId, target.incarnation]);
        const successor = JSON.stringify({
          id: "r2", text: "second reply", session_incarnation: target.incarnation, state: "queued", revision: 1,
          created_at: 2000, updated_at: 2000, request_id: null, receipt: null, edit_hold: null, error_code: null,
        });
        writer.prepare(`INSERT INTO outbox_items(scope,id,admission_hash,credential_generation,next_attempt_at,intent_json,queue_eligible,device_id,queue_position)
          VALUES(?,?,'h2','gen',0,?,1,NULL,2)`).run(scope, "r2", successor);
        writer.exec("COMMIT");
        writerCommitted = true;
      } catch (error) {
        try { writer.exec("ROLLBACK"); } catch { /* not in tx */ }
        assert.match(String(error), /database is locked/);
        writerBusy = true;
      } finally {
        writer.close();
      }
    });

    assert.equal(counts.blocks_removal, 1, `${wal ? "WAL" : "rollback"}: counts must never observe torn zero`);
    if (wal) {
      assert.equal(writerCommitted, true, "WAL writer commits concurrently while reader keeps its snapshot");
      const after = readOutboxSessionCounts(path, "host-a", "sess-tx");
      assert.equal(after.blocks_removal, 1, "subsequent read sees the committed successor");
      assert.equal(after.incarnations[0]?.states.queued?.count, 1);
      assert.equal(after.incarnations[0]?.states.unknown?.count, 1);
    } else {
      assert.equal(writerBusy, true, "rollback-journal writer fails with database is locked during read transaction");
    }
  };

  runInterleaved(false);
  runInterleaved(true);
});
