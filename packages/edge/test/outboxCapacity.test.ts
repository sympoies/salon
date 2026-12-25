import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SHARED_OUTBOX_MAX_ITEMS } from "@agent-console/shared/shared-outbox";
import { OutboxStore } from "../src/outboxStore.ts";

function releaseUnknown(store: OutboxStore, target: Parameters<OutboxStore["queueBlockers"]>[0], id: string, revision: number) {
  const blocker = store.queueBlockers(target).find(value => value.item.id === id)!;
  store.releaseBlocker(target, blocker.id, revision, false);
  return store.get(target, id)!;
}

const target = { principalId: "owner", machine: "fixture", sessionId: "long-session", incarnation: "inc-a" };

function settle(store: OutboxStore, outcome: "submitted" | "refused" | "unknown") {
  const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
  store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId, session_incarnation: target.incarnation,
    outcome, code: outcome === "submitted" ? null : outcome === "unknown" ? "structured-prompt-outcome-unknown" : "session-blocked" });
}

test("a long session keeps accepting replies once old submitted replies fill the store", () => {
  const directory = mkdtempSync(join(tmpdir(), "console-outbox-capacity-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    store.admit(target, "refused", "Never sent", "credentials"); settle(store, "refused");
    store.admit(target, "uncertain", "Outcome unknown", "credentials"); settle(store, "unknown");
    const unknown = store.get(target, "uncertain")!;
    releaseUnknown(store, target, unknown.id, unknown.revision);
    for (let index = 0; store.snapshot(target).items.length < SHARED_OUTBOX_MAX_ITEMS; index++) {
      store.admit(target, `sent-${index}`, `Message ${index}`, "credentials"); settle(store, "submitted");
    }
    const newest = store.snapshot(target).items.at(-1)!;
    assert.equal(store.admit(target, "next", "One more message", "credentials").created, true,
      "submitted replies must not stop a long session from sending");
    const ids = store.snapshot(target).items.map(item => item.id);
    assert.ok(ids.includes("refused") && ids.includes("uncertain"), "only submitted replies make room");
    assert.equal(store.admit(target, newest.id, newest.text, "credentials").created, false,
      "a retry of a recent intent is still recognised and never admitted twice");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a late retry of a pruned submitted intent is recognised and never dispatched again", () => {
  const directory = mkdtempSync(join(tmpdir(), "console-outbox-capacity-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  try {
    store.admit(target, "late", "Sent once", "credentials"); settle(store, "submitted");
    const receipt = store.get(target, "late")!.receipt!;
    for (let index = 0; store.get(target, "late"); index++) {
      store.admit(target, `sent-${index}`, `Message ${index}`, "credentials"); settle(store, "submitted");
    }
    store.close();
    store = new OutboxStore(path);
    const db = new DatabaseSync(path);
    try {
      const retained = db.prepare("SELECT value FROM outbox_terminal_admissions WHERE id='late'").get() as { value: string };
      assert.equal(Object.hasOwn(JSON.parse(retained.value), "text"), false, "pruned delivery retains no text after restart");
      assert.deepEqual(JSON.parse(retained.value).receipt, receipt);
    } finally { db.close(); }
    assert.equal(store.intentForRequest(target, receipt.request_id), "late");
    assert.throws(() => store.admit(target, "late", "Sent once", "credentials"), /outbox-admission-replay-pruned/);
    assert.throws(() => store.admit(target, "late", "Different text", "credentials"), /outbox-intent-conflict/);
    store.transfer(target, [{ id: "late", text: "Sent once", request_id: receipt.request_id }], "credentials");
    assert.equal(store.candidate(target), undefined, "neither PUT nor transfer can dispatch the old reply again");
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

for (const refusal of ["before-dispatch", "receipt"] as const) {
  test(`discarded ${refusal} refusals make room without losing durable cancellation`, () => {
    const directory = mkdtempSync(join(tmpdir(), "console-outbox-capacity-"));
    const path = join(directory, "state.sqlite");
    let store = new OutboxStore(path);
    try {
      let cancelled;
      for (let index = 0; index < SHARED_OUTBOX_MAX_ITEMS; index++) {
        const id = `discard-${index}`;
        store.admit(target, id, `Never send ${index}`, "credentials");
        if (refusal === "receipt") settle(store, "refused");
        else store.refuse(store.candidate(target)!, "session-blocked");
        const refused = store.get(target, id)!;
        const result = store.actOnRefused(target, id, { operation: "discard_refused",
          expected_session_incarnation: target.incarnation, base_revision: refused.revision });
        if (index === 0) cancelled = result;
      }
      assert.equal(store.candidate(target), undefined, "discard sends nothing");
      assert.equal(store.admit(target, "next", "A new reply", "credentials").created, true,
        "discarded replies must not permanently fill the queue");
      assert.ok(!store.snapshot(target).items.some(item => item.id === "discard-0"), "old cancelled rows leave the bounded snapshot");
      store.close();
      store = new OutboxStore(path);
      assert.deepEqual(store.get(target, "discard-0"), cancelled, "the cancellation audit survives pruning and restart");
      const replay = store.admit(target, "discard-0", "Never send 0", "credentials");
      assert.equal(replay.created, false, "an old PUT cannot resurrect a discarded intent");
      assert.deepEqual(replay.item, cancelled, "even a prior refused receipt cannot replace the cancellation");
      assert.throws(() => store.admit(target, "discard-0", "Changed text", "credentials"), /outbox-intent-conflict/);
      assert.equal(store.candidate(target)?.item.id, "next", "only the new intent can reach the provider");
      settle(store, "submitted");
      assert.equal(store.candidate(target), undefined);
    } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
  });
}

test("a confirmed resend that finds a full queue leaves the unknown reply and its text unchanged", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-resend-capacity-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    const waiting = Array.from({ length: 255 }, (_, index) => ({ id: `waiting-${index}`, text: `Waiting ${index}`, request_id: null }));
    store.transfer(target, [...waiting, { id: "uncertain", text: "Outcome unknown", request_id: "request-a" }], "credentials");
    const attempt = store.unknownAttempt(target, "request-a")!;
    store.finishInconclusiveSettle(attempt, store.beginSettle(attempt));
    const before = store.snapshot(target);
    assert.throws(() => store.resendUnconfirmed(target, "uncertain", { operation: "resend_unconfirmed", resend_of: "request-a",
      confirm_duplicate: true, base_revision: attempt.item.revision, expected_session_incarnation: target.incarnation }, "credentials"), /outbox-capacity/);
    assert.deepEqual(store.snapshot(target), before);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("retire-and-repeat stays within the sender and store row limits", () => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-retirement-capacity-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  const transfer = (scope: typeof target, prefix: string, count: number) => {
    store.transfer(scope, Array.from({ length: count }, (_, index) => ({
      id: `${prefix}-${index}`, text: "Historical reply", request_id: `${prefix}-request-${index}`,
    })), "credentials");
  };
  const retireAll = (sender: typeof target) => {
    for (const entry of store.queueRetirements(sender, false))
      store.retireAttempt(sender, entry.id, entry.revision, false);
  };
  try {
    // The same principal can fill the legacy share, empty it, and try again on other sessions.
    transfer(target, "first", 2_499);
    store.cancelUnconfirmed(target, true);
    retireAll(target);
    const successor = { ...target, sessionId: "next-session", incarnation: "inc-b" };
    transfer(successor, "again", 2);
    store.cancelUnconfirmed(successor, true);
    const [allowed, excess] = store.queueRetirements(successor, false);
    store.retireAttempt(successor, allowed!.id, allowed!.revision, false);
    store.close();
    store = new OutboxStore(path);
    assert.throws(() => store.retireAttempt(successor, excess!.id, excess!.revision, false), /outbox-retirement-capacity/);
    assert.equal(store.get(successor, "again-1")?.text, "Historical reply", "a refused retirement preserves the live item");
    assert.equal(store.get(successor, "again-0"), undefined);
    assert.equal(store.intentForRequest(successor, "again-request-0"), "again-0");
    assert.throws(() => store.admit(successor, "again-0", "Historical reply", "credentials"), /outbox-admission-replay-pruned/);
    store.transfer(successor, [{ id: "again-0", text: "Historical reply", request_id: "again-request-0" }], "credentials");
    assert.equal(store.candidate(successor), undefined);

    const other = { ...target, principalId: "another" };
    transfer(other, "other", 2_500);
    store.cancelUnconfirmed(other, true);
    retireAll(other);
    const third = { ...target, principalId: "third" };
    transfer(third, "third", 2_500);
    store.cancelUnconfirmed(third, true);
    const remaining = store.queueRetirements(third, false)[0]!;
    assert.throws(() => store.retireAttempt(third, remaining.id, remaining.revision, false), /outbox-retirement-capacity/);
    const fourth = { ...target, principalId: "fourth" };
    transfer(fourth, "fourth", 2_499);
    const newSender = { ...target, principalId: "new-sender" };
    assert.throws(() => store.admit(newSender, "over-store-limit", "Unsent reply", "credentials"), /outbox-capacity/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
