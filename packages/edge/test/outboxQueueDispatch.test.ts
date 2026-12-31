import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SharedQueueStatus } from "@agent-console/shared/shared-outbox";
import { OutboxStore } from "../src/outboxStore.ts";

function releaseUnknown(store: OutboxStore, target: Parameters<OutboxStore["queueBlockers"]>[0], id: string, revision: number) {
  const blocker = store.queueBlockers(target).find(value => value.item.id === id)!;
  store.releaseBlocker(target, blocker.id, revision, false);
  return store.get(target, id)!;
}

const target = { principalId: "owner", machine: "fixture", sessionId: "session-a", incarnation: "inc-a" };

test("an unreleased foreign unknown blocks a transferred earlier-position reply", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-global-blocker-"));
  const store = new OutboxStore(join(directory, "state.sqlite")), foreign = { ...target, principalId: "other" };
  try {
    store.transfer(foreign, [{ id: "uncertain", text: "Uncertain", request_id: "historical-request" }], "generation");
    store.transfer(target, [{ id: "waiting", text: "Waiting", request_id: null }], "generation");
    const waiting = store.get(target, "waiting")!;
    store.actOnRefused(target, waiting.id, { operation: "retry_refused", base_revision: waiting.revision,
      expected_session_incarnation: target.incarnation }, "generation");
    assert.equal(store.candidate(target), undefined, "an unreleased claim blocks all earlier-position rows");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a transferred waiting reply does not overtake another principal's queued reply", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-transfer-cross-order-"));
  const store = new OutboxStore(join(directory, "state.sqlite")), foreign = { ...target, principalId: "other" };
  try {
    store.admit(foreign, "first", "First", "generation");
    store.transfer(target, [{ id: "second", text: "Second", request_id: null }], "generation");
    assert.equal(store.candidate(foreign)?.item.id, "first");
    assert.equal(store.candidate(target), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("retrying an earlier refusal cannot pass a later unknown", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-retry-global-blocker-"));
  const store = new OutboxStore(join(directory, "state.sqlite")), foreign = { ...target, principalId: "other" };
  try {
    store.admit(target, "earlier", "Earlier", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "refused", code: "composer-not-empty" });
    store.transfer(foreign, [{ id: "later", text: "Later", request_id: "later-request" }], "generation");
    const earlier = store.get(target, "earlier")!;
    store.actOnRefused(target, earlier.id, { operation: "retry_refused", resend_of: earlier.request_id!, base_revision: earlier.revision,
      expected_session_incarnation: target.incarnation }, "generation");
    assert.equal(store.candidate(target), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("reordering a transferred reply cannot cross another principal's queue", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-reorder-cross-principal-"));
  const store = new OutboxStore(join(directory, "state.sqlite")), foreign = { ...target, principalId: "other" };
  try {
    store.admit(target, "own-first", "Own first", "generation");
    store.admit(foreign, "other", "Other", "generation");
    store.transfer(target, [{ id: "transferred", text: "Transferred", request_id: null }], "generation");
    const item = store.get(target, "transferred")!;
    assert.throws(() => store.reorderQueueItem(target, item.id, item.revision, store.queueSnapshot(target).revision, "own-first"), /outbox-cross-principal-order/);
    assert.equal(store.candidate(target)?.item.id, "own-first");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a lookup-only historical busy receipt never requeues an attempt", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-historical-busy-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.transfer(target, [{ id: "historical", text: "Historical", request_id: "historical-request" }], "generation");
    const attempt = store.uncertain(target)[0]!;
    store.settle(attempt, { request_id: "historical-request", session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "refused", code: "busy" });
    assert.equal(store.get(target, "historical")?.state, "refused", "lookup-only attempts require an explicit retry");
    assert.equal(store.candidate(target), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a released unknown stays refused after a late busy receipt", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-released-busy-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.admit(target, "first", "First", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, null);
    releaseUnknown(store, target, "first", store.get(target, "first")!.revision);
    store.settle(store.uncertain(target)[0]!, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "refused", code: "busy" });
    assert.equal(store.get(target, "first")?.state, "refused");
    assert.equal(store.candidate(target), undefined, "release does not permit replay of the old reply");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("released or obsolete uncertain attempts remain lookup-only without blocking lifecycle", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-lifecycle-unknown-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.transfer(target, [{ id: "historical", text: "Historical", request_id: "old-request" }], "generation");
    assert.throws(() => store.beginLifecycle(target.machine, target.sessionId, target.incarnation, "archive"), /outbox-pending-replies/);
    const successor = store.beginLifecycle(target.machine, target.sessionId, "inc-b", "archive");
    store.releaseLifecycle(successor);
    releaseUnknown(store, target, "historical", store.get(target, "historical")!.revision);
    const released = store.beginLifecycle(target.machine, target.sessionId, target.incarnation, "archive");
    store.releaseLifecycle(released);
    assert.equal(store.uncertain(target)[0]?.item.request_id, "old-request");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("confirmed replacement persists obsolete attempt evidence across restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-obsolete-restart-")), path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  try {
    store.admit(target, "old", "Old", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, null);
    store.cancelUnconfirmed(target);
    assert.throws(() => store.beginLifecycle(target.machine, target.sessionId, null, "delete"), /outbox-pending-replies/,
      "an absent observation does not prove replacement");
    store.cancelUnconfirmed(target, true);
    store.close(); store = new OutboxStore(path);
    const fence = store.beginLifecycle(target.machine, target.sessionId, null, "delete");
    store.releaseLifecycle(fence);
    assert.equal(store.uncertain(target)[0]?.item.request_id, attempt.item.request_id);
    store.settle(store.uncertain(target)[0]!, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "refused", code: "busy" });
    assert.equal(store.get(target, "old")?.state, "refused");
    assert.equal(store.candidate(target), undefined, "obsolete lookup never becomes a new send");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a live-incarnation unknown still blocks unguarded deletion after replacement", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-live-unknown-delete-"));
  const store = new OutboxStore(join(directory, "state.sqlite")), successor = { ...target, incarnation: "inc-b" };
  try {
    store.transfer(target, [{ id: "old", text: "Old", request_id: "old-request" }], "generation");
    store.cancelUnconfirmed(target, true);
    store.transfer(successor, [{ id: "current", text: "Current", request_id: "current-request" }], "generation");
    assert.throws(() => store.beginLifecycle(target.machine, target.sessionId, null, "delete"), /outbox-pending-replies/);
    assert.equal(store.uncertain(successor)[0]?.item.request_id, "current-request");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a definitely refused busy attempt can be cancelled before its next claim", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-cancel-busy-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.admit(target, "first", "First", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "refused", code: "busy" });
    const waiting = store.get(target, "first")!;
    const held = store.holdQueueItem(target, waiting.id, waiting.revision, "edit-hold");
    assert.equal(store.cancelQueueItem(target, held.id, held.revision, "edit-hold").state, "cancelled");
    assert.equal(store.candidate(target, Date.now() + 60_000), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a compaction refusal can be held and cancelled before retry", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-cancel-compaction-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.admit(target, "first", "First", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "refused", code: "claude-compaction-in-progress" }, { compaction: true });
    const waiting = store.get(target, "first")!;
    const held = store.holdQueueItem(target, waiting.id, waiting.revision, "edit-hold");
    assert.equal(store.cancelQueueItem(target, held.id, held.revision, "edit-hold").state, "cancelled");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("holding and releasing a definitely refused reply preserves its retry delay", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-hold-retry-delay-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.admit(target, "first", "First", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "refused", code: "busy" });
    const waiting = store.get(target, "first")!;
    const held = store.holdQueueItem(target, waiting.id, waiting.revision, "edit-hold");
    store.releaseQueueHold(target, held.id, held.revision, "edit-hold");
    assert.equal(store.candidate(target), undefined, "an edit hold cannot bypass the retry delay");
    assert.equal(store.candidate(target, Date.now() + 2_001)?.item.id, "first");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("an owner can release another principal's hold and an orphaned hold stops blocking", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-orphan-hold-"));
  const path = join(directory, "state.sqlite"), foreign = { ...target, principalId: "other" };
  let store = new OutboxStore(path);
  try {
    const first = store.admit(foreign, "held", "Held", "generation").item;
    const held = store.holdQueueItem(foreign, first.id, first.revision, "hold-token");
    const blocker = store.queueBlockers(target).find(value => value.item.id === held.id)!;
    assert.equal(blocker.kind, "hold");
    store.close(); store = new OutboxStore(path);
    assert.equal(store.queueBlockers(target)[0]?.id, blocker.id, "hold identity survives restart");
    assert.throws(() => store.releaseBlocker(target, blocker.id, held.revision, false), /outbox-authorization-changed/);
    store.releaseBlocker(target, blocker.id, held.revision, true);
    assert.equal(store.get(foreign, held.id)?.edit_hold, null);
    const second = store.admit(foreign, "orphan", "Orphan", "generation").item;
    store.holdQueueItem(foreign, second.id, second.revision, "hold-token-2");
    store.orphanHold(store.held(foreign)[0]!);
    assert.equal(store.get(foreign, second.id)?.state, "refused");
    assert.equal(store.queueBlockers(target).some(value => value.item.id === second.id), false);
    assert.equal(store.cancelQueueItem(foreign, held.id, store.get(foreign, held.id)!.revision, null).state, "cancelled");
    const lifecycle = store.beginLifecycle(target.machine, target.sessionId, target.incarnation, "archive");
    store.releaseLifecycle(lifecycle);
    const refused = store.get(foreign, second.id)!;
    store.actOnRefused(foreign, second.id, { operation: "discard_refused", base_revision: refused.revision,
      expected_session_incarnation: target.incarnation });
    assert.equal(store.queueBlockers(target).some(value => value.item.id === second.id), false);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("legacy transfer retains over-limit replies in order while new admissions remain bounded", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-legacy-capacity-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    const items = Array.from({ length: 257 }, (_, index) => ({ id: `legacy-${index}`, text: index === 0 ? "x".repeat(16_385) : `Reply ${index}`, request_id: null }));
    store.transfer(target, items, "generation");
    assert.deepEqual(store.snapshot(target).items.map(item => item.id), items.map(item => item.id));
    assert.equal(store.snapshot(target).items[0]?.text, items[0]?.text);
    assert.throws(() => store.admit(target, "new", "New reply", "generation"), /outbox-capacity/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("legacy transfer share is bounded per principal and cannot be expanded by another batch", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-transfer-share-"));
  const path = join(directory, "state.sqlite"), foreign = { ...target, principalId: "other" };
  let store = new OutboxStore(path);
  try {
    const first = Array.from({ length: 2_500 }, (_, index) => ({ id: `legacy-${index}`, text: `Reply ${index}`, request_id: null }));
    store.transfer(target, first, "generation");
    store.close(); store = new OutboxStore(path);
    store.transfer(target, first, "generation");
    assert.doesNotThrow(() => store.transfer(target, first.slice(1).reverse(), "generation"));
    assert.throws(() => store.transfer(target, [{ id: "extra", text: "Extra", request_id: null }], "generation"), /outbox-capacity/);
    const tooLarge = [{ id: "huge", text: "x".repeat(2 * 1024 * 1024 + 1), request_id: null }];
    assert.throws(() => store.transfer(foreign, tooLarge, "generation"), /outbox-capacity/);
    assert.equal(store.get(foreign, "huge"), undefined);
    const tooMany = Array.from({ length: 2_501 }, (_, index) => ({ id: `too-many-${index}`, text: "Reply", request_id: null }));
    assert.throws(() => store.transfer(foreign, tooMany, "generation"), /outbox-capacity/);
    assert.equal(store.snapshot(foreign).items.length, 0);
    assert.equal(store.admit(foreign, "independent", "Independent", "generation").created, true);
    assert.equal(store.snapshot(target).items.length, 2_500);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a later distinct transfer cannot cross the normal 256-row limit", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-later-transfer-limit-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    const batch = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${index}`, text: "Reply", request_id: null }));
    store.transfer(target, batch("first", 250), "generation");
    assert.throws(() => store.transfer(target, batch("second", 7), "generation"), /outbox-capacity/);
    assert.equal(store.snapshot(target).items.length, 250, "the rejected batch is atomic");
    store.transfer(target, batch("second", 6), "generation");
    assert.equal(store.snapshot(target).items.length, 256);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a subset of a 300-row first transfer is an idempotent retry", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-transfer-subset-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    const entries = Array.from({ length: 300 }, (_, index) => ({ id: `legacy-${index}`, text: `Reply ${index}`, request_id: null }));
    store.transfer(target, entries, "generation");
    store.transfer(target, entries.slice(1).reverse(), "generation");
    assert.equal(store.snapshot(target).items.length, 300);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

for (const disposition of ["released", "obsolete"] as const) test(`${disposition} attempts remain bounded across imports and incarnations`, () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-old-share-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  const successor = { ...target, incarnation: "successor" };
  try {
    const entries = Array.from({ length: 128 }, (_, index) => ({ id: `old-${index}`, text: "x".repeat(16 * 1024), request_id: `request-${index}` }));
    store.transfer(target, entries, "generation");
    assert.throws(() => store.admit(successor, "new", "New reply", "generation"), /outbox-capacity/);
    if (disposition === "obsolete") store.cancelUnconfirmed(target, true);
    else for (const blocker of store.queueBlockers(target)) store.releaseBlocker(target, blocker.id, blocker.item.revision, false);
    assert.throws(() => store.transfer(target, [{ id: "more", text: "More", request_id: "more-request" }], "generation"), /outbox-capacity/);
    assert.throws(() => store.admit(successor, "new", "New reply", "generation"), /outbox-capacity/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("terminal history does not consume the pending share, while queued text does", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-pending-share-"));
  const path = join(directory, "state.sqlite"), store = new OutboxStore(path), db = new DatabaseSync(path);
  const foreign = { ...target, principalId: "other" };
  try {
    store.admit(target, "seed", "x".repeat(16_384), "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "submitted", code: null, delivery_kind: "idle_boundary" });
    db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<129)
      INSERT INTO outbox_items(scope,id,admission_hash,credential_generation,next_attempt_at,intent_json,queue_eligible,queue_position)
      SELECT scope,'history-'||x,admission_hash,credential_generation,0,json_set(intent_json,'$.id','history-'||x),0,queue_position+x
      FROM outbox_items,n WHERE id='seed'`);
    assert.doesNotThrow(() => store.admit(target, "new", "New reply", "generation"), "terminal history must not exhaust the pending share");
    for (let index = 0; index < 128; index++) store.admit(foreign, `queued-${index}`, "q".repeat(16_384), "generation");
    assert.throws(() => store.admit(foreign, "over", "x", "generation"), /outbox-capacity/);
  } finally { db.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("store capacity refuses a whole legacy batch without partial transfer", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-transfer-capacity-"));
  const path = join(directory, "state.sqlite"), store = new OutboxStore(path), db = new DatabaseSync(path);
  try {
    db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<9999)
      INSERT INTO outbox_items(scope,id,admission_hash,credential_generation,next_attempt_at,intent_json)
      SELECT 'other', 'item-'||x, 'hash', 'generation', 0, '{"state":"queued"}' FROM n`);
    assert.throws(() => store.transfer(target, [
      { id: "first", text: "First", request_id: null }, { id: "second", text: "Second", request_id: null },
    ], "generation"), /outbox-capacity/);
    assert.deepEqual(store.snapshot(target).items, []);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM outbox_items").get() as { count: number }).count, 9999);
  } finally { db.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("an unknown earlier attempt blocks the next queued item after restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-fifo-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  try {
    store.admit(target, "first", "First reply", "generation");
    store.admit(target, "second", "Second reply", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, null);
    store.close(); store = new OutboxStore(path);
    assert.equal(store.candidate(target), undefined, "an unknown earlier claim must pause FIFO dispatch");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("acknowledging an unknown claim releases ordering without changing its receipt or retrying it", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-ack-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  try {
    store.admit(target, "first", "First reply", "generation");
    store.admit(target, "second", "Second reply", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, null);
    const unknown = store.get(target, "first")!;
    const acknowledged = releaseUnknown(store, target, "first", unknown.revision);
    assert.deepEqual(acknowledged.receipt, unknown.receipt);
    store.close(); store = new OutboxStore(path);
    assert.equal(store.candidate(target)?.item.id, "second");
    assert.equal(store.uncertain(target)[0]?.item.request_id, attempt.item.request_id);
    store.settle(store.uncertain(target)[0]!, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "pending", code: null });
    assert.equal(store.candidate(target)?.item.id, "second", "a later pending receipt does not undo the release");
    assert.throws(() => releaseUnknown(store, target, "first", unknown.revision));
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a consumed idle boundary cannot claim another item after restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-boundary-"));
  const path = join(directory, "state.sqlite");
  const boundary = crypto.randomUUID();
  let store = new OutboxStore(path);
  try {
    store.admit(target, "first", "First reply", "generation");
    store.admit(target, "second", "Second reply", "generation");
    const attempt = store.claim(store.candidate(target)!, boundary)!;
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "submitted", code: null, delivery_kind: "idle_boundary" });
    store.close(); store = new OutboxStore(path);
    assert.equal(store.claim(store.candidate(target)!, boundary), undefined);
    assert.equal(store.claim(store.candidate(target)!, crypto.randomUUID())?.item.id, "second");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

import { createServer } from "node:http";
import { SharedOutboxDispatcher, outboxCredentialGeneration } from "../src/sharedOutbox.ts";
import { listenOnLoopback } from "./support.ts";

test("a foreign unknown blocks actual POSTs and a released historical lookup never replays", async () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-no-replay-http-"));
  const store = new OutboxStore(join(directory, "state.sqlite")), foreign = { ...target, principalId: "other" };
  let boundary = crypto.randomUUID(), lookupBusy = false, lookupKey = "historical-request";
  const posts: string[] = [];
  const daemon = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/sessions") return void response.end(JSON.stringify({ ok: true, data: { sessions: [{
      id: target.sessionId, agent: "codex", status: "running", session_incarnation: target.incarnation,
      capabilities: ["agent-session.reply-delivery.idle-boundary.v1"], idle_ready_boundary: { token: boundary, generation: "1" },
    }] } }));
    if (request.method === "POST") {
      let raw = ""; for await (const chunk of request) raw += String(chunk);
      const body = JSON.parse(raw); posts.push(body.text); boundary = crypto.randomUUID();
      return void response.end(JSON.stringify({ ok: true, data: { submitted: true, session_incarnation: target.incarnation,
        receipt: { request_id: body.request_id, session_id: target.sessionId, session_incarnation: target.incarnation,
          outcome: "submitted", code: null, delivery_kind: "idle_boundary" } } }));
    }
    if (lookupBusy && request.url?.includes(lookupKey)) return void response.end(JSON.stringify({ ok: true, data: { receipt: {
      request_id: lookupKey, session_id: target.sessionId, session_incarnation: target.incarnation, outcome: "refused", code: "busy" } } }));
    response.writeHead(404); response.end(JSON.stringify({ ok: false }));
  });
  const machine = { name: target.machine, url: (await listenOnLoopback(daemon)).base, token: "synthetic" };
  const principal = (id: string) => ({ id, token: `synthetic-${id}`, machines: [target.machine], permissions: [] });
  const dispatcher = new SharedOutboxDispatcher({ store, access: scoped => ({ machine, principal: principal(scoped.principalId) }) });
  try {
    const generation = (scoped: typeof target) => outboxCredentialGeneration(principal(scoped.principalId), machine);
    store.transfer(foreign, [{ id: "old", text: "Old", request_id: "historical-request" }], generation(foreign));
    store.transfer(target, [{ id: "waiting", text: "Waiting", request_id: null }], generation(target));
    const waiting = store.get(target, "waiting")!;
    store.actOnRefused(target, waiting.id, { operation: "retry_refused", base_revision: waiting.revision,
      expected_session_incarnation: target.incarnation }, generation(target));
    await dispatcher.tick(); assert.deepEqual(posts, []);
    releaseUnknown(store, foreign, "old", store.get(foreign, "old")!.revision);
    await dispatcher.tick(); assert.deepEqual(posts, ["Waiting"]);
    lookupBusy = true;
    for (let n = 0; n < 100 && store.get(foreign, "old")?.state !== "refused"; n++) {
      await dispatcher.tick(); await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(store.get(foreign, "old")?.state, "refused");
    await dispatcher.tick(); assert.deepEqual(posts, ["Waiting"], "lookup must not create another POST");
    lookupBusy = false;
    store.admit(foreign, "native-old", "Native old", generation(foreign));
    const native = store.claim(store.candidate(foreign)!, crypto.randomUUID())!;
    store.settle(native, null);
    store.admit(target, "follower", "Follower", generation(target));
    releaseUnknown(store, foreign, "native-old", store.get(foreign, "native-old")!.revision);
    await dispatcher.tick(); assert.deepEqual(posts, ["Waiting", "Follower"]);
    lookupKey = native.item.request_id!; lookupBusy = true;
    for (let n = 0; n < 100 && store.get(foreign, "native-old")?.state !== "refused"; n++) {
      await dispatcher.tick(); await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(store.get(foreign, "native-old")?.state, "refused");
    await dispatcher.tick(); assert.deepEqual(posts, ["Waiting", "Follower"], "the released native attempt is not posted again");
  } finally { dispatcher.stop(); daemon.closeAllConnections(); await new Promise<void>(resolve => daemon.close(() => resolve()));
    store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("revoked hold becomes a visible refusal and cannot block another sender or archive", async () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-revoked-hold-"));
  const store = new OutboxStore(join(directory, "state.sqlite")), foreign = { ...target, principalId: "other" };
  const principal = { id: target.principalId, token: "synthetic", machines: [target.machine], permissions: [] };
  const machine = { name: target.machine, url: "http://127.0.0.1:1", token: "synthetic" };
  const dispatcher = new SharedOutboxDispatcher({ store, access: candidate => candidate.principalId === foreign.principalId ? undefined : { machine, principal } });
  try {
    const held = store.admit(foreign, "held", "Held", "generation").item;
    store.holdQueueItem(foreign, held.id, held.revision, "hold-token");
    store.admit(target, "waiting", "Waiting", outboxCredentialGeneration(principal, machine));
    await dispatcher.tick();
    assert.equal(store.get(foreign, held.id)?.state, "refused");
    assert.equal(store.queueBlockers(target).length, 0, "a refused hold no longer appears as a queue blocker");
    assert.equal(store.candidate(target)?.item.id, "waiting");
    store.cancelQueueItem(target, "waiting", store.get(target, "waiting")!.revision, null);
    const lifecycle = store.beginLifecycle(target.machine, target.sessionId, target.incarnation, "archive");
    store.releaseLifecycle(lifecycle);
  } finally { dispatcher.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("historical transfer is idempotent, preserves source order and fences only its incarnation", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-transfer-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  const newer = { ...target, incarnation: "inc-b" };
  const entries = [
    { id: "old-unknown", text: "Earlier attempt", request_id: "request-a" },
    { id: "old-waiting", text: "Earlier waiting reply", request_id: null },
  ];
  try {
    store.admit(target, "later", "Later reply", "generation");
    store.transfer(target, entries, "generation");
    store.transfer(target, entries, "generation");
    assert.deepEqual(store.queueSnapshot(target).items.map(item => item.id), ["old-unknown", "old-waiting", "later"]);
    assert.equal(store.candidate(target), undefined);
    store.admit(newer, "new-incarnation", "New incarnation reply", "generation");
    assert.equal(store.candidate(newer)?.item.id, "new-incarnation");
    const unknown = store.get(target, "old-unknown")!;
    assert.equal(unknown.request_id, "request-a");
    releaseUnknown(store, target, unknown.id, unknown.revision);
    assert.equal(store.candidate(target)?.item.id, "old-waiting");
    assert.equal(store.uncertain(target)[0]?.item.request_id, "request-a");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a late unattempted transfer is held for explicit send or discard", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-late-transfer-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.admit(target, "claimed", "Already claimed", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "submitted", code: null, delivery_kind: "idle_boundary" });
    store.transfer(target, [{ id: "late-a", text: "Late first", request_id: null },
      { id: "late-b", text: "Late second", request_id: null }], "generation");
    const first = store.get(target, "late-a")!, second = store.get(target, "late-b")!;
    assert.equal(first.state, "refused"); assert.equal(first.error_code, "outbox-transfer-overtaken");
    assert.equal(store.candidate(target), undefined);
    store.actOnRefused(target, second.id, { operation: "discard_refused", base_revision: second.revision, expected_session_incarnation: target.incarnation });
    store.actOnRefused(target, first.id, { operation: "retry_refused", base_revision: first.revision, expected_session_incarnation: target.incarnation }, "generation");
    assert.equal(store.candidate(target)?.item.id, "late-a");
    assert.equal(store.get(target, "late-b")?.state, "cancelled");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

import { createEdgeServer } from "../src/server.ts";
import { loginCookie, makeEdgeConfig } from "./support.ts";

for (const disposition of ["released", "obsolete"] as const) test(`${disposition} old attempts can free a full share by retiring one old attempt`, async () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-share-http-")), path = join(directory, "state.sqlite");
  const old = { ...target, principalId: "legacy" }, successor = { ...old, incarnation: "successor" };
  const store = new OutboxStore(path);
  const entries = Array.from({ length: 128 }, (_, index) => ({ id: `old-${index}`, text: "x".repeat(16 * 1024), request_id: `request-${index}` }));
  store.transfer(old, entries, "generation");
  if (disposition === "obsolete") store.cancelUnconfirmed(old, true);
  else for (const blocker of store.queueBlockers(old)) store.releaseBlocker(old, blocker.id, blocker.item.revision, false);
  store.close();
  const daemon = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, data: { sessions: [{ id: target.sessionId, status: "running", agent: "codex",
      session_incarnation: successor.incarnation }] } }));
  });
  const upstream = await listenOnLoopback(daemon);
  const edge = createEdgeServer(makeEdgeConfig({ openAccess: false, clientToken: "synthetic", accessDbPath: path,
    machines: [{ name: target.machine, url: upstream.base, token: "synthetic" }] }));
  const { base } = await listenOnLoopback(edge), cookie = await loginCookie(base, "synthetic");
  try {
    const send = (path: string, method: string, body?: unknown) => fetch(`${base}/api/sessions/${target.machine}/${target.sessionId}/${path}`, { method,
      headers: { cookie, origin: base, "x-console-expected-principal": "legacy", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const next = { text: "New reply", expected_session_incarnation: successor.incarnation };
    assert.equal((await send("outbox/new", "PUT", next)).status, 507);
    const listing = await send(`outbox-blockers?expected_session_incarnation=${successor.incarnation}`, "GET");
    const { data } = await listing.json() as { data: { retirements?: { id: string; revision: number }[] } };
    assert.equal(data.retirements?.length ?? 0, 128, "the sender can retire old released or obsolete attempts");
    const retirement = data.retirements![0]!;
    assert.equal((await send(`outbox-blockers/${retirement.id}`, "DELETE", {
      expected_session_incarnation: successor.incarnation, base_revision: retirement.revision,
    })).status, 200);
    assert.equal((await send("outbox/new", "PUT", next)).status, 201);
  } finally {
    edge.closeIdleConnections(); await new Promise<void>(resolve => edge.close(() => resolve()));
    daemon.closeIdleConnections(); await new Promise<void>(resolve => daemon.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("edge transfers historical rows once and exposes authorized acknowledgement", async () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-transfer-api-"));
  const daemon = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, data: { sessions: [{ id: target.sessionId, status: "running", agent: "codex",
      session_incarnation: target.incarnation }] } }));
  });
  const upstream = await listenOnLoopback(daemon);
  const edge = createEdgeServer(makeEdgeConfig({ openAccess: false, clientToken: "synthetic", accessDbPath: join(directory, "state.sqlite"),
    machines: [{ name: target.machine, url: upstream.base, token: "synthetic" }] }));
  const { base } = await listenOnLoopback(edge), cookie = await loginCookie(base, "synthetic");
  const path = `/api/sessions/${target.machine}/${target.sessionId}/outbox`;
  const send = (suffix: string, method: string, body?: unknown) => fetch(`${base}${suffix === "/transfer" ? `${path}-transfer` : `${path}${suffix}`}`, { method,
    headers: { cookie, origin: base, "x-console-expected-principal": "legacy", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  try {
    const body = { expected_session_incarnation: target.incarnation, items: [
      { id: "old", text: "Earlier attempt", request_id: "original-request" },
      { id: "waiting", text: "Waiting reply", request_id: null },
    ] };
    assert.equal((await send("/transfer", "POST", body)).status, 200);
    assert.equal((await send("/transfer", "POST", body)).status, 200);
    const list = await (await send(`?expected_session_incarnation=${target.incarnation}`, "GET")).json() as { data: { items: { id: string; revision: number; request_id: string | null }[] } };
    assert.deepEqual(list.data.items.map(item => item.id), ["old", "waiting"]);
    assert.equal(list.data.items[0]?.request_id, "original-request");
    const blockers = await (await send(`-blockers?expected_session_incarnation=${target.incarnation}`, "GET")).json() as
      { data: { blockers: { id: string; revision: number; own: boolean; can_release: boolean }[] } };
    assert.equal(blockers.data.blockers.length, 1);
    assert.equal(blockers.data.blockers[0]!.own, true); assert.equal(blockers.data.blockers[0]!.can_release, true);
    const acknowledgement = await send(`-blockers/${blockers.data.blockers[0]!.id}`, "POST", { expected_session_incarnation: target.incarnation,
      base_revision: blockers.data.blockers[0]!.revision });
    assert.equal(acknowledgement.status, 200);
    assert.equal((await acknowledgement.json() as { data: { released: boolean } }).data.released, true);
  } finally {
    edge.closeIdleConnections(); await new Promise<void>(resolve => edge.close(() => resolve()));
    daemon.closeIdleConnections(); await new Promise<void>(resolve => daemon.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a transfer can include an already admitted original ID without duplicating it", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-transfer-existing-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.admit(target, "old-a", "First reply", "generation");
    store.admit(target, "later", "Later reply", "generation");
    const entries = [{ id: "old-a", text: "First reply", request_id: null }, { id: "old-b", text: "Second reply", request_id: null }];
    store.transfer(target, entries, "generation"); store.transfer(target, entries, "generation");
    assert.deepEqual(store.queueSnapshot(target).items.map(item => item.id), ["old-a", "old-b", "later"]);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a definitive receipt resolves a transferred unknown without another POST", async () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-transfer-receipt-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  let posts = 0, lookups = 0;
  const daemon = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url?.startsWith(`/sessions/${target.sessionId}/prompt/v2/receipts/`)) {
      lookups++;
      return void response.end(JSON.stringify({ ok: true, data: { receipt: { request_id: "old-request", session_id: target.sessionId,
        session_incarnation: target.incarnation, outcome: "submitted", code: null } } }));
    }
    if (request.method === "POST") posts++;
    response.end(JSON.stringify({ ok: true, data: { sessions: [{ id: target.sessionId, status: "running", agent: "codex", session_incarnation: target.incarnation }] } }));
  });
  const machine = { name: target.machine, url: (await listenOnLoopback(daemon)).base, token: "synthetic" };
  const principal = { id: target.principalId, token: "synthetic", machines: [target.machine], permissions: [] };
  const dispatcher = new SharedOutboxDispatcher({ store, access: () => ({ machine, principal }) });
  try {
    store.transfer(target, [{ id: "old", text: "Earlier reply", request_id: "old-request" },
      { id: "waiting", text: "Waiting reply", request_id: null }], outboxCredentialGeneration(principal, machine));
    await dispatcher.tick();
    for (let i = 0; i < 100 && store.get(target, "old")?.state !== "submitted"; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(store.get(target, "old")?.state, "submitted");
    assert.equal(store.candidate(target)?.item.id, "waiting");
    assert.equal(posts, 0); assert.ok(lookups > 0);
  } finally { dispatcher.stop(); daemon.closeIdleConnections(); await new Promise<void>(resolve => daemon.close(() => resolve())); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("hold and claim arbitrate on the same revision and block later rows", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-hold-race-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    const first = store.admit(target, "first", "First reply", "generation").item;
    store.admit(target, "second", "Second reply", "generation");
    const candidate = store.candidate(target)!;
    const held = store.holdQueueItem(target, first.id, first.revision, "hold-a");
    assert.equal(store.claim(candidate, crypto.randomUUID()), undefined);
    assert.equal(store.candidate(target), undefined);
    store.releaseQueueHold(target, held.id, held.revision, "hold-a");
    const claim = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    assert.throws(() => store.holdQueueItem(target, claim.item.id, claim.item.revision, "hold-b"));
    assert.throws(() => store.editQueueItem(target, claim.item.id, claim.item.revision, "hold-b", "Changed"));
    assert.equal(store.candidate(target), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a definite busy refusal needs a new boundary and bounded delay", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-busy-retry-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.admit(target, "first", "First reply", "generation");
    const boundary = crypto.randomUUID(), attempt = store.claim(store.candidate(target)!, boundary)!;
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "refused", code: "busy" });
    assert.equal(store.candidate(target), undefined);
    const later = Date.now() + 3000, candidate = store.candidate(target, later)!;
    assert.equal(store.claim(candidate, boundary, later), undefined);
    const retry = store.claim(candidate, crypto.randomUUID(), later)!;
    assert.notEqual(retry.item.request_id, attempt.item.request_id);
    assert.throws(() => store.holdQueueItem(target, retry.item.id, retry.item.revision, "hold-a"));
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("replacing an incarnation retains an uncertain attempt and does not block the successor", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-incarnation-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  const newer = { ...target, incarnation: "inc-b" };
  try {
    store.admit(target, "old", "Earlier reply", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, null);
    store.cancelUnconfirmed(target);
    assert.equal(store.get(target, "old")?.state, "unknown");
    assert.equal(store.uncertain(target)[0]?.item.request_id, attempt.item.request_id);
    store.admit(newer, "new", "New session reply", "generation");
    assert.equal(store.candidate(newer)?.item.id, "new");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a held queue item rejects cancellation with another hold", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-cancel-hold-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  try {
    const item = store.admit(target, "first", "A reply", "generation").item;
    const held = store.holdQueueItem(target, item.id, item.revision, "hold-a");
    assert.throws(() => store.cancelQueueItem(target, held.id, held.revision, "hold-b"));
    assert.equal(store.get(target, item.id)?.state, "queued");
    assert.equal(store.get(target, item.id)?.edit_hold, "hold-a");
    store.releaseQueueHold(target, held.id, held.revision, "hold-a");
    store.close(); store = new OutboxStore(path);
    assert.equal(store.get(target, item.id)?.edit_hold, null);
    assert.equal(store.candidate(target)?.item.id, item.id);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a new admission follows reordered waiting items across restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-new-position-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  try {
    store.admit(target, "first", "First reply", "generation");
    store.admit(target, "second", "Second reply", "generation");
    const snapshot = store.queueSnapshot(target);
    store.reorderQueueItem(target, "second", snapshot.items[1]!.revision, snapshot.revision, "first");
    store.admit(target, "third", "Third reply", "generation");
    store.close(); store = new OutboxStore(path);
    assert.deepEqual(store.queueSnapshot(target).items.map(item => item.id), ["second", "first", "third"]);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("the first waiting reply can be moved to the end of the queue", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-order-end-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.admit(target, "first", "First reply", "generation");
    store.admit(target, "second", "Second reply", "generation");
    const snapshot = store.queueSnapshot(target);
    store.reorderQueueItem(target, "first", snapshot.items[0]!.revision, snapshot.revision, null);
    assert.deepEqual(store.queueSnapshot(target).items.map(item => item.id), ["second", "first"]);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("migration preserves previously attempted queued rows as receipt-based outcomes", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-attempt-migration-")), path = join(directory, "state.sqlite");
  const db = new DatabaseSync(path), scope = JSON.stringify([target.principalId, target.machine, target.sessionId, target.incarnation]);
  db.exec(`CREATE TABLE outbox_targets (scope TEXT PRIMARY KEY, target TEXT NOT NULL, revision INTEGER NOT NULL, holds TEXT NOT NULL) STRICT;
    CREATE TABLE outbox_items (sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL, admission_hash TEXT NOT NULL,
      credential_generation TEXT NOT NULL, next_attempt_at INTEGER NOT NULL, intent_json TEXT NOT NULL, native_handoff INTEGER NOT NULL,
      device_id TEXT, compaction_retry_until INTEGER NOT NULL DEFAULT 0, queue_position INTEGER NOT NULL, UNIQUE(scope,id)) STRICT;
    CREATE TABLE outbox_attempts (request_id TEXT PRIMARY KEY, scope TEXT NOT NULL, intent_id TEXT NOT NULL, payload_hash TEXT NOT NULL, receipt TEXT) STRICT;`);
  db.prepare("INSERT INTO outbox_targets VALUES(?,?,1,'[]')").run(scope, JSON.stringify(target));
  for (const [index, id] of ["refused", "uncertain", "waiting"].entries()) {
    db.prepare("INSERT INTO outbox_items(scope,id,admission_hash,credential_generation,next_attempt_at,intent_json,native_handoff,queue_position) VALUES(?,?,?,?,?,?,?,?)")
      .run(scope, id, `hash-${id}`, "generation", 0, JSON.stringify({ id, text: `Reply ${id}`, session_incarnation: target.incarnation,
        state: "queued", revision: 1, created_at: index, updated_at: index, request_id: null, receipt: null, edit_hold: null, error_code: null }), 1, index + 1);
  }
  const receipt = { request_id: "refused-request", session_id: target.sessionId, session_incarnation: target.incarnation, outcome: "refused", code: "busy" };
  db.prepare("INSERT INTO outbox_attempts VALUES(?,?,?,?,?)").run(receipt.request_id, scope, "refused", "hash", JSON.stringify(receipt));
  db.prepare("INSERT INTO outbox_attempts VALUES(?,?,?,?,?)").run("uncertain-request", scope, "uncertain", "hash", null);
  db.close();
  let store = new OutboxStore(path);
  try {
    assert.equal(store.get(target, "refused")?.state, "refused");
    assert.deepEqual(store.get(target, "refused")?.receipt, receipt);
    assert.equal(store.get(target, "uncertain")?.state, "unknown");
    assert.equal(store.get(target, "uncertain")?.request_id, "uncertain-request");
    assert.equal(store.candidate(target)?.item.id, "waiting", "migrated attempts remain history");
    store.close(); store = new OutboxStore(path);
    assert.equal(store.get(target, "refused")?.state, "refused");
    assert.equal(store.get(target, "uncertain")?.request_id, "uncertain-request");
    assert.equal(store.candidate(target)?.item.id, "waiting");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("an incomplete session observation never cancels waiting text", async () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-invalid-observation-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  const daemon = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, data: { sessions: [{ id: target.sessionId, status: "running", agent: "codex" }] } }));
  });
  const machine = { name: target.machine, url: (await listenOnLoopback(daemon)).base, token: "synthetic" };
  const principal = { id: target.principalId, token: "synthetic", machines: [target.machine], permissions: [] };
  const dispatcher = new SharedOutboxDispatcher({ store, access: () => ({ machine, principal }) });
  try {
    store.admit(target, "first", "Retain this reply", outboxCredentialGeneration(principal, machine));
    await dispatcher.tick();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(store.get(target, "first")?.state, "queued");
  } finally { dispatcher.stop(); daemon.closeIdleConnections(); await new Promise<void>(resolve => daemon.close(() => resolve())); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("one incarnation shares FIFO and uncertainty across principal views", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-principal-fifo-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  const other = { ...target, principalId: "other" };
  try {
    store.admit(target, "first", "First reply", "generation");
    store.admit(other, "second", "Second reply", "generation");
    assert.equal(store.candidate(other), undefined);
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, null);
    assert.equal(store.candidate(other), undefined);
    const unknown = store.get(target, "first")!;
    releaseUnknown(store, target, unknown.id, unknown.revision);
    assert.equal(store.candidate(other)?.item.id, "second");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a transfer wins against a stale candidate before a later claim", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-transfer-race-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.admit(target, "later", "Later reply", "generation");
    const stale = store.candidate(target)!;
    store.transfer(target, [{ id: "earlier", text: "Earlier reply", request_id: null }], "generation");
    assert.equal(store.claim(stale, crypto.randomUUID()), undefined);
    assert.equal(store.candidate(target)?.item.id, "earlier");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

import { AccessStore } from "../src/accessStore.ts";

test("cross-principal blockers expose no reply content and restrict audited release", async () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-blocker-auth-")), path = join(directory, "state.sqlite");
  const access = new AccessStore(path);
  access.claimSession({ principalId: "owner", machine: target.machine, sessionId: target.sessionId, incarnation: target.incarnation });
  access.beginServiceStart({ relayMachine: target.machine, serviceId: "fixture-service", operationId: "op", sessionId: target.sessionId, machine: target.machine, agent: "codex", fingerprint: "fixture" });
  assert.equal(access.confirmServiceStart(target.machine, "fixture-service", "op", target.machine, target.sessionId, "owner", target.incarnation), true); access.close();
  let providerPosts = 0, liveIncarnation = target.incarnation;
  const daemon = createServer((request, response) => {
    if (request.method === "POST") providerPosts++;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, data: { sessions: [{ id: target.sessionId, status: "resumable", agent: "codex", session_incarnation: liveIncarnation,
      capabilities: ["agent-session.reply-delivery.idle-boundary.v1"] }] } }));
  });
  const upstream = await listenOnLoopback(daemon);
  const edge = createEdgeServer(makeEdgeConfig({ openAccess: false, multiUser: true, accessDbPath: path,
    principals: ["owner", "viewer-a", "viewer-b", "root"].map(id => ({ id, token: `synthetic-${id}`, machines: [target.machine], permissions: [] })),
    machines: [{ name: target.machine, url: upstream.base, token: "synthetic" }],
    ...{ crossOwnerSessionAccess: ["viewer-a", "viewer-b"].map(viewer => ({ owner: "owner", viewer,
      services: [{ relay_machine: target.machine, service_id: "fixture-service", machine: target.machine }] })) },
  }), { outboxPollIntervalMs: 60_000 });
  const { base } = await listenOnLoopback(edge), prefix = `/api/sessions/${target.machine}/${target.sessionId}`;
  const call = (actor: string, path: string, method = "GET", body?: unknown) => fetch(`${base}${prefix}${path}`, { method,
    headers: { authorization: `Bearer synthetic-${actor}`, "x-console-expected-principal": actor, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const status = async (actor: string, incarnation = target.incarnation) => {
    const response = await call(actor, `/outbox-blockers?expected_session_incarnation=${incarnation}`);
    assert.equal(response.status, 200);
    return (await response.json() as { data: SharedQueueStatus }).data;
  };
  const list = async (actor: string) => (await status(actor)).blockers;
  try {
    const transferred = await call("viewer-a", "/outbox-transfer", "POST", { expected_session_incarnation: target.incarnation,
      items: ["row-owner", "session-owner", "operator"].map(id => ({ id, text: `Private ${id} text`, request_id: `request-${id}` })) });
    assert.equal(transferred.status, 200);
    const visible = await list("viewer-b");
    assert.equal(visible.length, 3);
    assert.ok(visible.every(item => !item.own && !item.can_release));
    assert.ok(visible.every(item => Object.keys(item).sort().join(",") === "can_release,id,kind,own,revision,since"));
    assert.doesNotMatch(JSON.stringify(visible), /Private|viewer-a|request-/);
    const guessedScope = JSON.stringify(["viewer-a", target.machine, target.sessionId, target.incarnation]);
    const predictable = createHash("sha256").update(JSON.stringify([guessedScope, "row-owner"])).digest("hex");
    assert.notEqual(visible[0]!.id, predictable, "a blocker ID is not a hash of guessable identity fields");
    assert.deepEqual((await list("viewer-b")).map(item => item.id), visible.map(item => item.id), "opaque IDs remain stable");
    const release = (actor: string, blocker: typeof visible[number]) => call(actor, `/outbox-blockers/${blocker.id}`, "POST",
      { expected_session_incarnation: target.incarnation, base_revision: blocker.revision });
    assert.equal((await release("viewer-b", visible[0]!)).status, 403);
    const retire = (actor: string, entry: SharedQueueStatus["retirements"][number], revision = entry.revision, incarnation = target.incarnation) =>
      call(actor, `/outbox-blockers/${entry.id}`, "DELETE", { expected_session_incarnation: incarnation, base_revision: revision });
    const own = await list("viewer-a"); assert.ok(own.every(item => item.own && item.can_release));
    // A still-blocking attempt is one attempt: the sender may retire it in one step, nobody else may.
    const blocking = (await status("viewer-a")).retirements;
    assert.deepEqual(blocking.map(item => item.id).sort(), own.map(item => item.id).sort());
    assert.ok(blocking.every(item => item.own && typeof item.intent_id === "string" && Object.keys(item).sort().join(",") === "id,intent_id,own,revision,since"));
    assert.ok((await status("owner")).retirements.every(item => !item.own && Object.keys(item).sort().join(",") === "id,own,revision,since"));
    assert.deepEqual((await status("viewer-b")).retirements, []);
    assert.deepEqual((await status("root")).retirements, []);
    assert.equal((await retire("viewer-b", blocking[0]!)).status, 404);
    assert.equal((await retire("root", blocking[0]!)).status, 404, "operator release access does not authorize foreign retirement");
    assert.equal((await retire("viewer-a", blocking[0]!, blocking[0]!.revision + 1)).status, 409);
    const confirm = (actor: string, entry: typeof blocking[number]) => call(actor, `/outbox-blockers/${entry.id}`, "PUT",
      { expected_session_incarnation: target.incarnation, base_revision: entry.revision });
    assert.equal((await confirm("viewer-a", blocking[0]!)).status, 405, "the sender cannot manufacture a submitted receipt");
    assert.ok((await list("viewer-a")).some(blocker => blocker.id === own[0]!.id), "rejected retirements release nothing");
    assert.equal((await release("viewer-a", own[0]!)).status, 200);
    const ownerView = await list("owner"); assert.ok(ownerView.every(item => !item.own && item.can_release));
    assert.equal((await release("owner", ownerView[0]!)).status, 200);
    const operatorView = await list("root"); assert.equal(operatorView[0]?.can_release, true);
    assert.equal((await release("root", operatorView[0]!)).status, 200);
    assert.equal((await list("viewer-b")).length, 0);
    const retirements = (await status("owner")).retirements;
    assert.equal(retirements.length, 3);
    assert.ok(retirements.every(item => !item.own && Object.keys(item).sort().join(",") === "id,own,revision,since"));
    assert.doesNotMatch(JSON.stringify(retirements), /Private|viewer-a|request-/);
    assert.deepEqual((await status("viewer-b")).retirements, []);
    assert.equal((await retire("viewer-b", retirements[0]!)).status, 404);
    assert.deepEqual((await status("root")).retirements, []);
    assert.equal((await retire("root", retirements[0]!)).status, 404, "operator release access does not authorize foreign retirement");
    assert.equal((await retire("viewer-a", retirements[0]!, retirements[0]!.revision - 1)).status, 409);
    assert.equal((await retire("viewer-a", retirements[0]!)).status, 200);
    assert.equal((await retire("owner", retirements[1]!)).status, 200);
    assert.equal((await retire("owner", retirements[1]!)).status, 404);
    const admitted = await call("viewer-a", "/outbox/held-row", "PUT", { text: "Held private reply", expected_session_incarnation: target.incarnation });
    const heldItem = (await admitted.json() as { data: { item: { revision: number } } }).data.item;
    const held = await call("viewer-a", "/outbox/held-row", "PATCH", { operation: "hold", hold: "hold-token",
      base_revision: heldItem.revision, expected_session_incarnation: target.incarnation });
    assert.equal(held.status, 200);
    const heldBlocker = (await list("owner"))[0]!;
    assert.equal(heldBlocker.kind, "hold"); assert.equal(heldBlocker.can_release, true);
    assert.equal((await release("viewer-b", heldBlocker)).status, 403);
    assert.equal((await release("owner", heldBlocker)).status, 200);
    const secondAdmission = await call("viewer-a", "/outbox/held-by-operator", "PUT", { text: "Second held reply", expected_session_incarnation: target.incarnation });
    const secondItem = (await secondAdmission.json() as { data: { item: { revision: number } } }).data.item;
    assert.equal((await call("viewer-a", "/outbox/held-by-operator", "PATCH", { operation: "hold", hold: "second-hold",
      base_revision: secondItem.revision, expected_session_incarnation: target.incarnation })).status, 200);
    const operatorHold = (await list("root"))[0]!;
    assert.equal(operatorHold.kind, "hold"); assert.equal(operatorHold.can_release, true);
    assert.equal((await release("root", operatorHold)).status, 200);
    const store = new OutboxStore(path);
    try {
      // The replacement can be observed after the historical sender has stopped using this session.
      store.cancelUnconfirmed({ ...target, principalId: "viewer-a" }, true);
    } finally { store.close(); }
    liveIncarnation = "inc-next";
    const replacement = new AccessStore(path);
    try {
      replacement.claimSession({ ...target, incarnation: "inc-next" });
    } finally { replacement.close(); }
    const previous = (await status("owner", "inc-next")).retirements[0]!;
    assert.equal(previous.id, retirements[2]!.id);
    assert.equal((await call("viewer-b", "/outbox-blockers?expected_session_incarnation=inc-next")).status, 404, "an unconfirmed replacement is not shared");
    assert.equal((await retire("viewer-b", previous, previous.revision, "inc-next")).status, 404);
    assert.equal((await retire("owner", previous, previous.revision, "inc-next")).status, 200);
    assert.equal(providerPosts, 0, "release and retirement never send the historical attempts");
    const db = new DatabaseSync(path);
    try {
      const retired = db.prepare("SELECT request_id,principal_id,retired_by FROM outbox_retired_attempts ORDER BY rowid").all();
      assert.deepEqual(retired.map(row => ({ ...row })), [
        { request_id: "request-row-owner", principal_id: "viewer-a", retired_by: "viewer-a" },
        { request_id: "request-session-owner", principal_id: "viewer-a", retired_by: "owner" },
        { request_id: "request-operator", principal_id: "viewer-a", retired_by: "owner" },
      ]);
      const audit = db.prepare("SELECT intent_id,principal_id,reason FROM outbox_queue_acknowledgements ORDER BY rowid").all();
      assert.deepEqual(audit.map(row => ({ ...row })), [
        { intent_id: "row-owner", principal_id: "viewer-a", reason: "acknowledged-unconfirmed-delivery" },
        { intent_id: "session-owner", principal_id: "owner", reason: "acknowledged-unconfirmed-delivery" },
        { intent_id: "operator", principal_id: "root", reason: "acknowledged-unconfirmed-delivery" },
        { intent_id: "held-row", principal_id: "owner", reason: "released-edit-hold" },
        { intent_id: "held-by-operator", principal_id: "root", reason: "released-edit-hold" },
      ]);
    } finally { db.close(); }
  } finally { edge.closeAllConnections(); await new Promise<void>(resolve => edge.close(() => resolve())); daemon.closeAllConnections();
    await new Promise<void>(resolve => daemon.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); }
});

test("a pending receipt can be released only after its durable grace and still reconciles", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_900_000_000_000 });
  const directory = mkdtempSync(join(tmpdir(), "outbox-pending-release-")), path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  try {
    store.admit(target, "first", "First reply", "generation");
    store.admit(target, "second", "Second reply", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    assert.equal(store.queueBlockers(target).length, 0, "ordinary in-flight claims cannot be released");
    assert.equal(store.queueBlockers(target).length, 0);
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "pending", code: null });
    const pendingRevision = store.get(target, "first")!.revision;
    store.settle(store.uncertain(target)[0]!, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "pending", code: null });
    assert.equal(store.get(target, "first")!.revision, pendingRevision, "unchanged pending receipts do not invalidate the release revision");
    t.mock.timers.tick(30_000);
    assert.equal(store.queueBlockers(target).length, 0, "pending at the grace boundary is not yet releasable");
    store.close(); store = new OutboxStore(path);
    t.mock.timers.tick(1);
    const blocker = store.queueBlockers(target)[0]!;
    assert.ok(blocker);
    t.mock.timers.setTime(1_900_000_030_000);
    assert.throws(() => store.releaseBlocker(target, blocker.id, pendingRevision, false), "a guessed blocker ID cannot bypass the grace");
    t.mock.timers.setTime(1_900_000_030_001);
    store.releaseBlocker(target, blocker.id, blocker.item.revision, false);
    assert.equal(store.candidate(target)?.item.id, "second");
    const pending = store.uncertain(target).find(value => value.item.id === "first")!;
    assert.equal(pending.item.request_id, attempt.item.request_id);
    store.settle(pending, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "submitted", code: null, delivery_kind: "idle_boundary" });
    assert.equal(store.get(target, "first")?.state, "submitted");
    const db = new DatabaseSync(path);
    try {
      const audit = db.prepare("SELECT intent_id,principal_id,reason FROM outbox_queue_acknowledgements").get();
      assert.deepEqual({ ...audit }, { intent_id: "first", principal_id: target.principalId, reason: "acknowledged-unconfirmed-delivery" });
    } finally { db.close(); }
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("unknown blocker time records the unconfirmed outcome, not admission time", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_900_000_000_000 });
  const directory = mkdtempSync(join(tmpdir(), "outbox-unknown-time-")), path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  try {
    store.admit(target, "first", "A reply", "generation");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    t.mock.timers.tick(60_000); const unknownAt = Date.now();
    store.settle(attempt, null);
    assert.equal(store.queueBlockers(target)[0]?.since, unknownAt);
    store.close(); store = new OutboxStore(path);
    assert.equal(store.queueBlockers(target)[0]?.since, unknownAt);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a pruned legacy attempt rejects admission replay without recreating a send", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-pruned-legacy-")), path = join(directory, "state.sqlite");
  const store = new OutboxStore(path), scope = JSON.stringify([target.principalId, target.machine, target.sessionId, target.incarnation]);
  try {
    const seed = store.admit(target, "seed", "A seed reply", "generation").item;
    store.cancelQueueItem(target, seed.id, seed.revision, null);
    const db = new DatabaseSync(path);
    try {
      db.prepare("INSERT INTO outbox_attempts(request_id,scope,intent_id,payload_hash,blocker_id) VALUES(?,?,?,?,?)")
        .run("old-request", scope, "pruned", "irreversible-old-hash", "a".repeat(64));
    } finally { db.close(); }
    assert.throws(() => store.admit(target, "pruned", "Original reply", "generation"), /outbox-admission-replay-pruned/);
    assert.throws(() => store.admit(target, "pruned", "Changed reply", "generation"), /outbox-admission-replay-pruned/);
    assert.equal(store.get(target, "pruned"), undefined);
    assert.equal(store.candidate(target), undefined);
    store.transfer(target, [{ id: "pruned", text: "Original reply", request_id: null },
      { id: "waiting", text: "Another reply", request_id: null }], "generation");
    assert.equal(store.get(target, "pruned"), undefined);
    assert.equal(store.get(target, "waiting")?.error_code, "outbox-transfer-overtaken");
    assert.equal(store.candidate(target), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("owner retirement keeps the sender's lookup authority and a slow GET leaves the queue free", { timeout: 5000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "retired-authority-"));
  const path = join(directory, "state.sqlite");
  const store = new OutboxStore(path);
  const sender = { ...target, principalId: "sender" };
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const rechecked = Promise.withResolvers<void>();
  let authorized = true;
  const posts: string[] = [];
  const gets: string[] = [];
  const daemon = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") return void res.end(JSON.stringify({ ok: true, data: { sessions: [{
      id: target.sessionId, agent: "codex", status: "running", session_incarnation: target.incarnation,
    }] } }));
    let requestId: string;
    if (req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw);
      posts.push(body.text);
      requestId = body.request_id;
    } else {
      requestId = req.url!.split("/receipts/")[1]!.split("?")[0]!;
      gets.push(requestId);
      started.resolve();
      await release.promise;
    }
    res.end(JSON.stringify({ ok: true, data: { submitted: true, session_incarnation: target.incarnation,
      receipt: { request_id: requestId, session_id: target.sessionId, session_incarnation: target.incarnation,
        outcome: "submitted", code: null } } }));
  });
  const machine = { name: target.machine, url: (await listenOnLoopback(daemon)).base, token: "synthetic" };
  const principal = (id: string) => ({ id, token: `synthetic-${id}`, machines: [target.machine], permissions: [] });
  const dispatcher = new SharedOutboxDispatcher({ store, access: scoped => {
    if (scoped.principalId === sender.principalId && !authorized) { rechecked.resolve(); return null; }
    return { principal: principal(scoped.principalId), machine };
  } });
  t.after(() => {
    release.resolve();
    dispatcher.stop();
    daemon.closeAllConnections();
    daemon.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.admit(sender, "old", "Old", outboxCredentialGeneration(principal(sender.principalId), machine));
  const attempt = store.claim(store.candidate(sender)!, null)!;
  store.settle(attempt, null);
  const entry = store.queueRetirements(target, true)[0]!;
  store.retireAttempt(target, entry.id, entry.revision, true);
  await dispatcher.tick();
  await started.promise;
  const fence = store.beginLifecycle(target.machine, target.sessionId, target.incarnation, "archive");
  store.releaseLifecycle(fence);
  store.admit(target, "new", "New", outboxCredentialGeneration(principal(target.principalId), machine));
  await dispatcher.tick();
  assert.deepEqual(posts, ["New"]);
  assert.deepEqual(gets, [attempt.item.request_id]);
  authorized = false;
  release.resolve();
  await rechecked.promise;
  await new Promise(resolve => setImmediate(resolve));
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT json_extract(receipt,'$.outcome') AS outcome FROM outbox_attempts WHERE request_id=?")
    .get(attempt.item.request_id!)?.outcome, "unknown");
});

test("obsolete lookups reject changed credentials, inactive devices and mismatched receipt identity", { timeout: 5000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "retired-obsolete-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  const gets: string[] = [];
  const daemon = createServer((req, res) => {
    gets.push(req.url!);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data: { receipt: { request_id: "different", session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "submitted", code: null } } }));
  });
  const machine = { name: target.machine, url: (await listenOnLoopback(daemon)).base, token: "synthetic" };
  const principal = { id: target.principalId, token: "synthetic", machines: [target.machine], permissions: [] };
  const generation = outboxCredentialGeneration(principal, machine);
  const checked = Promise.withResolvers<void>();
  let count = 0;
  const dispatcher = new SharedOutboxDispatcher({ store, deviceActive: () => false, access: () => {
    if (++count === 4) checked.resolve();
    return { machine, principal };
  } });
  t.after(() => {
    dispatcher.stop();
    daemon.closeAllConnections();
    daemon.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const requests = ["rotated", "inactive", "valid"].map(id => {
    store.admit(target, id, "Example", id === "rotated" ? "prior" : generation, id === "inactive" ? "device" : null);
    const attempt = store.claim(store.candidate(target)!, null)!;
    store.settle(attempt, null);
    store.cancelUnconfirmed(target, true);
    const successor = { ...target, incarnation: "replacement" };
    const entry = store.queueRetirements(successor, false)[0]!;
    store.retireAttempt(successor, entry.id, entry.revision, false);
    return attempt.item.request_id!;
  });
  const settle = t.mock.method(store, "settle");
  await dispatcher.tick();
  await checked.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(gets, [`/sessions/session-a/prompt/v2/receipts/${requests[2]}?expected_session_incarnation=inc-a`]);
  assert.equal(settle.mock.callCount(), 0);
});
