import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OutboxStore } from "../src/outboxStore.ts";

const target = { principalId: "owner", machine: "fixture", sessionId: "session-a", incarnation: "inc-a" };

test("queue edits, holds and ordering survive restart and reject stale revisions", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-queue-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  try {
    store.admit(target, "first", "First reply", "generation");
    store.admit(target, "second", "Second reply", "generation");
    const initial = store.queueSnapshot(target);
    const held = store.holdQueueItem(target, "first", initial.items[0]!.revision, "hold-a");
    assert.throws(() => store.editQueueItem(target, "first", held.revision, "wrong-hold", "Changed"));
    const edited = store.editQueueItem(target, "first", held.revision, "hold-a", "Changed");
    assert.equal(store.admit(target, "first", "First reply", "generation").item.text, "Changed");
    assert.throws(() => store.holdQueueItem(target, "first", held.revision, "hold-b"));
    assert.throws(() => store.reorderQueueItem(target, "second", initial.items[1]!.revision, initial.revision, "first"));
    const snapshot = store.queueSnapshot(target);
    store.reorderQueueItem(target, "second", snapshot.items[1]!.revision, snapshot.revision, "first");
    store.close(); store = new OutboxStore(path);
    assert.deepEqual(store.queueSnapshot(target).items.map(value => [value.id, value.text, value.edit_hold]),
      [["second", "Second reply", null], ["first", "Changed", null]]);
    const heldAgain = store.holdQueueItem(target, "first", edited.revision, "hold-c");
    store.close(); store = new OutboxStore(path);
    assert.equal(store.queueSnapshot(target).items[1]?.edit_hold, "hold-c");
    store.cancelQueueItem(target, "first", heldAgain.revision, "hold-c");
    assert.equal(store.admit(target, "first", "First reply", "generation").item.state, "cancelled");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("an edited submitted item retains its original admission identity after pruning", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-queue-prune-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    const original = store.admit(target, "first", "Original reply", "generation").item;
    const held = store.holdQueueItem(target, "first", original.revision, "hold-a");
    store.editQueueItem(target, "first", held.revision, "hold-a", "Edited reply");
    const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
    store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
      session_incarnation: target.incarnation, outcome: "submitted", code: null });
    for (let index = 0; index < 256; index++) store.admit(target, `item-${index}`, `Reply ${index}`, "generation");
    const replay = store.admit(target, "first", "Original reply", "generation");
    assert.equal(replay.created, false);
    assert.equal(replay.item.text, "Edited reply");
    assert.equal(replay.item.state, "submitted");
    assert.throws(() => store.admit(target, "first", "Edited reply", "generation"));
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("queue revisions cover all principal views of one incarnation", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-queue-principals-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  const other = { ...target, principalId: "other" };
  try {
    store.admit(target, "first", "First reply", "generation");
    store.admit(target, "second", "Second reply", "generation");
    const stale = store.queueSnapshot(target);
    store.admit(other, "first", "Other reply", "generation");
    assert.throws(() => store.reorderQueueItem(target, "second", stale.items[1]!.revision, stale.revision, "first"));
    const current = store.queueSnapshot(target);
    store.reorderQueueItem(target, "second", current.items[1]!.revision, current.revision, "first");
    assert.deepEqual(store.queueSnapshot(target).items.map(value => value.id), ["second", "first"]);
    assert.equal(store.queueSnapshot(other).items[0]?.text, "Other reply");
    assert.equal(store.queueSnapshot(other).revision, store.queueSnapshot(target).revision);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
