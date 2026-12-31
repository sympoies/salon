import { strict as assert } from "node:assert";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { SharedOutboxItem } from "@agent-console/shared/shared-outbox";
import type { HistoryMessage } from "../src/types.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { openReplyMenu, replyMenuItem } from "./support/replyMenu.ts";
import { session, fixture, sharedItem, shellAgy, idleSession, outboxButton as button, MAIN, replyButtons, advanceClock, AFTER_GRACE_MS, press, outgoingText } from "./support/sharedOutboxClient.ts";

/** The confirmation is a portal, outside the conversation container. */
const dialogButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(node => node.textContent === label);

test("unknown delivery separates checking, discarding and queue release", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "unconfirmed reply", "unknown", Date.now() - 5000)] });
    await h.client.sync(h.target); await h.showReplies(session, []);
    const notes = [...h.container.querySelectorAll(".history-outgoing-note")].map(node => node.textContent ?? "");
    assert.equal(notes.length, 1, "one sentence explains the state and the action");
    assert.match(notes[0]!, /may already have arrived/i);
    assert.deepEqual([...h.container.querySelectorAll("button")].map(node => node.textContent), ["Continue queue", "Check and resend", "Discard"]);
    assert.deepEqual(h.requests.filter(method => method !== "GET"), []);
  } finally { await h.close(); }
});

test("#782 a reply is not called Not delivered the moment the session goes idle", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 60_000, sent = "delivered mid-turn, transcript not refreshed yet";
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, sent, "unknown", createdAt)] });
    await h.client.sync(h.target); await h.showReplies(idleSession, []);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Unknown");
    assert.ok(!h.container.textContent?.includes("Not delivered"), "idle alone is not proof of non-delivery");
    // The refreshed transcript has the turn: it never turns into Not delivered.
    const restore = advanceClock(AFTER_GRACE_MS);
    try {
      await h.showReplies(idleSession, [{ id: "turn", role: "user", text: sent, timestamp: new Date(createdAt + 1000).toISOString() }]);
    } finally { restore(); }
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply .history-bubble").length, 1);
    assert.ok(!h.container.textContent?.includes("Not delivered"));
  } finally { await h.close(); }
});

test("explicit Discard clears the blocker and the attempt without another admission", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "unconfirmed reply", "unknown", Date.now() - 60_000)] });
    await h.client.sync(h.target); await h.showReplies(idleSession, []);
    await act(async () => { button(h, "Discard")!.click(); }); await h.settle();
    assert.equal(h.admissions.length, 0);
    assert.deepEqual(h.requests.filter(method => method !== "GET"), ["DELETE"]);
    assert.equal(h.container.querySelectorAll(".queue-blocker").length, 0, "no second banner follows");
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0);
  } finally { await h.close(); }
});

test("an unknown attachment is never automatically re-admitted", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), text = "'/fixture/sessions/shared-reply/attachments/stored.png'";
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, text, "unknown", Date.now() - 60_000)] });
    await h.client.sync(h.target); await h.showReplies(idleSession, []);
    assert.ok(!button(h, "Resend")); assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("a later turn and elapsed time do not prove non-delivery", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 60_000;
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "unconfirmed reply", "unknown", createdAt)] });
    await h.client.sync(h.target);
    const later = { ...session, turn_state: { ...session.turn_state!, last_turn: { completed_at: new Date().toISOString(), outcome: "completed" } } as typeof session.turn_state };
    const restore = advanceClock(AFTER_GRACE_MS);
    try { await h.showReplies(later, []); } finally { restore(); }
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Unknown");
    assert.ok(!button(h, "Resend")); assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("a lost resend response recovers the linked echo from the snapshot without replaying the action", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const refused = sharedItem("original", "Keep this reply", "refused", Date.now());
    await h.ownServer({ revision: 3, compose_holds: [], items: [refused] });
    await h.client.sync(h.target); await h.showReplies();
    h.mode("lost-patch");
    await act(async () => button(h, "Resend")!.click()); await h.settle();
    assert.match(h.container.textContent!, /Keep this reply/);
    h.mode("normal");
    await act(async () => h.client.sync(h.target)); await h.showReplies();
    const next = h.snapshot().items[0]!;
    assert.equal(next.resend_of, refused.request_id);
    assert.equal(h.container.querySelector(".history-outgoing-text")?.textContent, refused.text);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
    assert.deepEqual(h.requests.filter(method => method !== "GET"), ["PATCH"]);
  } finally { await h.close(); }
});

for (const label of ["Resend", "Discard"]) test(`${label} on a reply that another client resent shows the server state`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const refused = sharedItem("original", "Keep this reply", "refused", Date.now());
    await h.ownServer({ revision: 3, compose_holds: [], items: [refused] });
    await h.client.sync(h.target); await h.showReplies();
    h.server({ revision: 4, compose_holds: [], items: [{ ...refused, state: "queued", revision: refused.revision + 1,
      request_id: null, receipt: null, error_code: null }] });
    await act(async () => button(h, label)!.click()); await h.settle();
    assert.equal(h.patches.length, 1);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
    assert.equal(h.container.querySelector(".history-outgoing-text")?.textContent, refused.text);
    assertNoElement(h.container, '[role="alert"]', "the reply shows its current state, not an error");
  } finally { await h.close(); }
});

for (const [code, reason] of [
  ["outbox-maintenance", "The server is in maintenance. Your text is kept. Try again shortly."],
  ["outbox-lifecycle-pending", "This session is being stopped, archived or deleted. Try again after that finishes."],
  ["outbox-not-refused", "The server has no proof that this reply was not delivered, so it was not sent again."],
] as const) test(`a Resend refused as ${code} keeps the reply and shows that reason until the next action`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const refused = sharedItem("original", "Keep this reply", "refused", Date.now());
    await h.ownServer({ revision: 3, compose_holds: [], items: [refused] });
    await h.client.sync(h.target); await h.showReplies();
    h.patchConflict(code);
    const reads = h.requests.filter(method => method === "GET").length;
    await act(async () => button(h, "Resend")!.click()); await h.settle();
    assert.ok(h.requests.filter(method => method === "GET").length > reads, "the server state is read again");
    const alerts = () => [...h.container.querySelectorAll('[role="alert"]')].map(node => node.textContent);
    assert.equal(alerts()[0], reason);
    assert.deepEqual(replyButtons(h), ["Discard", "Resend"]);
    await act(async () => h.client.sync(h.target)); await h.settle();
    assert.equal(alerts()[0], reason, "a background read does not remove the reason");
    h.patchConflict(undefined);
    await act(async () => button(h, "Resend")!.click()); await h.settle();
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
    assertNoElement(h.container, '[role="alert"]');
  } finally { await h.close(); }
});

test("an older daemon hides the check, keeps the text and leaves only the confirmed resend", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = sharedItem("first", "Still saved", "unknown", Date.now());
    await h.ownServer({ revision: 3, compose_holds: [], items: [item] });
    await h.client.sync(h.target); await h.showReplies();
    h.checkCode("outbox-settle-unsupported");
    await act(async () => button(h, MAIN)!.click()); await h.settle();
    assert.match(h.container.textContent!, /Still saved.*Unknown.*Review the conversation/);
    assert.deepEqual(replyButtons(h), ["Send again anyway", "Discard"]);
    assert.deepEqual(h.requests.filter(method => method !== "GET"), ["POST"]);
  } finally { await h.close(); }
});

for (const provider of ["claude", "codex", "agy"] as const) test(`${provider} keeps a colliding reply through a check and its automatic linked resend until transcript handoff`, async () => {
  const shown = { ...session, agent: provider, provider_resume: { provider, session_id: "fixture-thread" } };
  const h = await fixture(new IDBFactory(), false, shown);
  try {
    const text = "Review the plan\nInclude the timeline";
    const id = await h.client.enqueue(shown, text);
    const mail: HistoryMessage = { id: "incoming", role: "user", row_class: "notice", text, timestamp: new Date().toISOString() };
    await h.showReplies(shown, [mail]);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
    const item = sharedItem(id, text, "unknown", Date.now());
    h.server({ revision: 3, compose_holds: [], items: [item] });
    await act(async () => h.client.sync(h.target)); await h.showReplies(shown, [mail]);
    assert.equal(h.container.querySelector(".history-outgoing-text")?.textContent, text);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Unknown");
    assert.ok(!button(h, "Resend"));
    await act(async () => button(h, MAIN)!.click()); await h.settle();
    assert.match(h.container.textContent!, /The agent is still working\. Salon could not confirm delivery\./);
    assert.deepEqual(h.patches, [], "an unproven reply is not sent again");
    assert.deepEqual(replyButtons(h), [MAIN, "Send again anyway", "Discard"]);
    h.checkCode("prompt-not-delivered");
    const seen = new Set<string>();
    const stop = h.client.subscribe(() => { for (const label of replyButtons(h)) seen.add(label ?? ""); });
    await act(async () => button(h, MAIN)!.click()); await h.settle(); stop();
    assert.ok(!seen.has("Resend"), "the proven refusal is not offered as a second step");
    assert.deepEqual(h.checks, Array(2).fill(`/api/sessions/fixture/shared-reply/prompt/v2/${id}/settle?expected_session_incarnation=inc-1`));
    assert.deepEqual(h.patches, [{ operation: "retry_refused", resend_of: id, base_revision: 4, expected_session_incarnation: "inc-1" }]);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
    const next = h.snapshot().items[0]!;
    assert.notEqual(next.id, id);
    assert.equal(next.resend_of, id);
    assert.equal(h.container.querySelector(".history-outgoing-text")?.textContent, text);
    assert.equal(h.admissions.length, 1);
    h.server({ revision: 6, compose_holds: [], items: [sharedItem(next.id, text, "submitted", item.created_at)] });
    await act(async () => h.client.sync(h.target)); await h.showReplies(shown, [mail]);
    assert.equal(h.container.querySelector(".history-outgoing-text")?.textContent, text);
    assertNoElement(h.container, ".history-outgoing-status, button");
    await h.showReplies(shown, [mail, { id: "turn", role: "user", text, timestamp: new Date().toISOString() }]);
    assertNoElement(h.container, ".history-outgoing-reply");
  } finally { await h.close(); }
});

test("manual refresh retires server-submitted local echoes without changing unconfirmed replies", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const submitted = crypto.randomUUID(), pending = crypto.randomUUID();
    const item = (id: string, state: "submitted" | "unknown"): SharedOutboxItem => ({
      id, text: "Same example", state, revision: 1,
      session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: id, edit_hold: null, error_code: null,
      receipt: { request_id: id, session_id: session.id, session_incarnation: "inc-1", outcome: state, code: state === "unknown" ? "structured-prompt-outcome-unknown" : null },
    });
    await h.ownServer({ revision: 1, compose_holds: [], items: [item(submitted, "submitted"), item(pending, "unknown")] });
    await h.client.sync(h.target);
    await h.showReplies();
    assert.match(h.container.textContent ?? "", /Same example/);
    const requests = h.requests.length;
    await act(async () => { await h.client.refreshConversation(session); });
    await h.showReplies();
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1);
    await h.showReplies(session, [{ id: "turn", role: "user", text: "Same example", timestamp: new Date(3).toISOString() }]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "the submitted reply reserves its turn from an identical unknown reply");
    assert.ok(h.requests.slice(requests).every(method => method === "GET"));
    assert.equal(h.snapshot().items.length, 2);
  } finally { await h.close(); }
});

test("hiding an unknown echo keeps the delivery check available", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "unconfirmed reply", "unknown", Date.now() - 5000)] });
    await h.client.sync(h.target); await h.client.dismiss(h.target, id); await h.showReplies(session, []);
    assert.ok(!h.container.textContent?.includes("unconfirmed reply"));
    assert.ok(button(h, "Check")); assert.ok(!button(h, "Resend"));
    assert.deepEqual(h.requests.filter(method => method !== "GET"), []);
  } finally { await h.close(); }
});

test("a confirmed historical transfer keeps original identities and does not post a reply", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const entries = [{ id: "old-a", text: "Earlier attempt", request_id: "request-a" },
      { id: "old-b", text: "Earlier waiting reply", request_id: null }];
    await h.client.transferAdmissions(session, entries); await h.settle();
    await h.client.transferAdmissions(session, entries); await h.settle();
    assert.equal(h.admissions.length, 0);
    assert.deepEqual(h.snapshot().items.map(item => [item.id, item.request_id]), [["old-a", "request-a"], ["old-b", null]]);
  } finally { await h.close(); }
});

test("a lost transfer acknowledgement retains local rows and retries without duplicates", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const local = await h.ssr.loadModule<typeof import("../src/conversationOutbox.ts")>("/src/conversationOutbox.ts");
    const outbox = local.conversationOutbox(); await outbox.ready;
    await (outbox as unknown as { change(session: typeof session, edit: (queue: { items: unknown[] }) => void): Promise<void> }).change(session, queue => {
      queue.items.push({ id: "old-a", requestId: "old-request", text: "Earlier attempt", incarnation: "inc-1", state: "unknown", attemptedAt: 1 },
        { id: "old-b", requestId: "old-b", text: "Waiting reply", incarnation: "inc-1", state: "queued", queuedAt: 2 });
    });
    h.mode("lost-transfer");
    await assert.rejects(outbox.transfer(session, items => h.client.transferAdmissions(session, items)));
    assert.equal(outbox.items(session).length, 2);
    assert.deepEqual(h.snapshot().items.map(item => item.id), ["old-a", "old-b"]);
    h.mode("normal"); await outbox.transfer(session, items => h.client.transferAdmissions(session, items));
    assert.equal(outbox.items(session).length, 0);
    assert.deepEqual(h.snapshot().items.map(item => [item.id, item.request_id]), [["old-a", "old-request"], ["old-b", null]]);
    assert.equal(h.admissions.length, 0, "no provider-facing admission is repeated by the browser");
  } finally { await h.close(); }
});

test("a viewer sees a minimal foreign blocker without a release action", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.blockers([{ id: "a".repeat(64), kind: "unconfirmed", since: 1, revision: 2, own: false, can_release: false }]);
    await h.client.sync(h.target); await h.showReplies(session, []);
    assert.match(h.container.textContent ?? "", /An earlier reply has unconfirmed delivery/);
    assert.ok(!button(h, "Continue queue"));
    assert.ok(!h.container.textContent?.includes("Private reply"));
    assert.ok(!h.container.textContent?.includes("other-principal"));
  } finally { await h.close(); }
});

test("an authorized owner can identify and release an edit hold", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.blockers([{ id: "a".repeat(64), kind: "hold", since: 1, revision: 2, own: false, can_release: true }]);
    await h.client.sync(h.target); await h.showReplies(session, []);
    assert.match(h.container.textContent ?? "", /An edit hold has paused the queue/);
    const release = button(h, "Release hold"); assert.ok(release);
    await act(async () => { release.click(); await h.settle(); });
    assert.equal(h.blockerReleases.length, 1);
    assert.ok(!h.container.textContent?.includes("Private reply"));
  } finally { await h.close(); }
});

test("Continue queue keeps the unconfirmed reply and its Check action", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = "retirable-reply";
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "Earlier reply", "unknown", Date.now())] });
    await h.client.sync(h.target); await h.showReplies(session, []);
    assert.equal(h.container.querySelectorAll(".queue-blocker").length, 1, "one banner for one attempt");
    assert.ok(button(h, "Continue queue") && !button(h, "Retire attempt"));
    await act(async () => { button(h, "Continue queue")!.click(); await h.settle(); });
    assert.ok(button(h, MAIN));
    assert.match(h.container.textContent ?? "", /Earlier reply/);
    assert.deepEqual(h.requests.filter(method => method !== "GET"), ["POST"]);
    assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("another sender's attempt that the viewer may only release keeps Continue queue", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.blockers([{ id: "a".repeat(64), kind: "unconfirmed", since: 1, revision: 2, own: false, can_release: true }]);
    await h.client.sync(h.target); await h.showReplies(session, []);
    assert.match(h.container.textContent ?? "", /An earlier reply has unconfirmed delivery/);
    assert.ok(!button(h, "Mark as sent"));
    await act(async () => { button(h, "Continue queue")!.click(); await h.settle(); });
    assert.equal(h.blockerReleases.length, 1);
    assert.deepEqual(h.requests.filter(method => method === "DELETE"), []);
  } finally { await h.close(); }
});

test("a failed blocker read reports unavailable queue status without claiming a saved reply", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.mode("blocker-unavailable"); await h.client.sync(h.target); await h.showReplies(session, []);
    assert.match(h.container.textContent ?? "", /Queue status is unavailable/);
    assert.ok(!h.container.textContent?.includes("Your text is kept"));
  } finally { await h.close(); }
});

test("an overtaken transferred reply offers Send or Discard without automatic admission", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [{ ...sharedItem(id, "Earlier reply", "refused", Date.now()),
      request_id: null, receipt: null, error_code: "outbox-transfer-overtaken" }] });
    await h.client.sync(h.target); await h.showReplies(session, []);
    assert.match(h.container.textContent ?? "", /overtaken while this browser was offline/i);
    assert.ok(button(h, "Send")); assert.ok(button(h, "Discard")); assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("a pruned legacy replay is retired locally without another send or visible echo", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.mode("pruned");
    await h.client.enqueue(session, "Previously handled reply");
    await h.client.sync(h.target); await h.settle();
    await h.client.sync(h.target); await h.showReplies();
    assert.equal(h.admissions.length, 1, "the client does not replay the tombstoned admission");
    assert.equal(h.client.state(h.target).admissions.length, 0);
    assert.ok(!h.container.textContent?.includes("Previously handled reply"));
  } finally { await h.close(); }
});

test("#994 repair plans only this device's Sent replies the transcript does not prove", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now() - 20 * 60_000;
    const stuck = sharedItem("stuck-a", "!echo stuck", "submitted", now);
    const delivered = sharedItem("delivered-b", "a reply that reached the session", "submitted", now + 1);
    const proven = sharedItem("proven-c", "an already proven reply", "submitted", now + 2);
    const dismissed = sharedItem("dismissed-d", "a dismissed reply", "submitted", now + 3);
    const held = { ...sharedItem("held-e", "a held reply", "submitted", now + 4), edit_hold: "hold-a" };
    const foreign = sharedItem("foreign-g", "another device's reply", "submitted", now + 6);
    const unknown = sharedItem("unknown-h", "an uncertain reply", "unknown", now + 7);
    const refused = sharedItem("refused-i", "a refused reply", "refused", now + 8);
    const queued = sharedItem("queued-j", "a queued reply", "queued", now + 9);
    const recent = sharedItem("recent-k", "a reply still inside its proof window", "submitted", Date.now() - 60_000);
    const items = [stuck, delivered, proven, dismissed, held, foreign, unknown, refused, queued, recent];
    await h.cacheJournal({ ...h.client.state(h.target), localIntentIds: items.filter(item => item !== foreign).map(item => item.id),
      unattributedIntentIds: [foreign.id], submittedProofs: { [proven.id]: "turn-proven" }, dismissedIds: [dismissed.id] });
    h.server({ revision: 5, compose_holds: [], items });
    await h.client.sync(h.target);
    const turn: HistoryMessage = { id: "turn-delivered", role: "user", text: delivered.text, timestamp: new Date(now + 1_000).toISOString() };
    const since: number[] = [];
    const planned = await h.client.stuckSentReplies(session, async from => { since.push(from); return [turn]; });
    assert.deepEqual(planned?.map(item => item.id), ["stuck-a"], "only the unproven reply this device shows as Sent");
    assert.deepEqual(since, [stuck.created_at], "the transcript is read back to the oldest candidate");
    assert.ok(Object.hasOwn(h.client.state(h.target).submittedProofs ?? {}, delivered.id), "the delivered reply is proven, not retired");
    assert.equal(await h.client.stuckSentReplies(session, async () => null), null, "an unreadable transcript cannot be checked");
    assert.deepEqual(h.patches, [], "planning never changes the server");
  } finally { await h.close(); }
});

test("#994 sessions with nothing to check read no transcript", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now() - 20 * 60_000;
    await h.ownServer({ revision: 5, compose_holds: [], items: [sharedItem("stuck-a", "!echo stuck", "submitted", now)] });
    await h.client.sync(h.target);
    let reads = 0;
    const read = async () => { reads++; return []; };
    assert.deepEqual(await h.client.stuckSentReplies({ ...session, read_only: true }, read), [], "a read-only session is never cleared");
    assert.deepEqual(await h.client.stuckSentReplies({ ...session, session_incarnation: undefined }, read), []);
    assert.deepEqual(await h.client.stuckSentReplies({ ...session, id: "another-session" }, read), []);
    assert.equal(reads, 0);
  } finally { await h.close(); }
});

test("#994 a young reply is not planned, so a turn still on its way is never treated as stuck", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.ownServer({ revision: 5, compose_holds: [], items: [sharedItem("young-a", "!echo just sent", "submitted", Date.now() - 60_000)] });
    await h.client.sync(h.target);
    let reads = 0;
    assert.deepEqual(await h.client.stuckSentReplies(session, async () => { reads++; return []; }), []);
    assert.equal(reads, 0);
  } finally { await h.close(); }
});

test("#994 a reply sent recently after waiting in the queue is not planned, at plan time or at confirm", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const waited = { ...sharedItem("waited-a", "!echo waited", "submitted", Date.now() - 30 * 60_000), updated_at: Date.now() - 60_000 };
    await h.ownServer({ revision: 5, compose_holds: [], items: [waited] });
    await h.client.sync(h.target);
    let reads = 0;
    const read = async () => { reads++; return []; };
    assert.deepEqual(await h.client.stuckSentReplies(session, read), [], "the proof window starts when the reply was sent");
    assert.deepEqual(await h.client.clearStuckSentReplies(session, [waited], read), { cleared: 0, failed: 0, unchecked: false });
    assert.equal(reads, 0, "no transcript read at plan time or at confirm");
    assert.deepEqual(h.patches, []);
  } finally { await h.close(); }
});

test("#994 a cached reply of an earlier incarnation is never planned", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const earlier = { ...sharedItem("earlier-a", "!echo earlier", "submitted", Date.now() - 20 * 60_000), session_incarnation: "inc-0" };
    await h.cacheJournal({ ...h.client.state(h.target), snapshot: { revision: 5, compose_holds: [], items: [earlier] }, localIntentIds: [earlier.id] });
    await h.client.discardMissing(h.target, "none");
    let reads = 0;
    assert.deepEqual(await h.client.stuckSentReplies(session, async () => { reads++; return []; }), []);
    assert.equal(reads, 0);
  } finally { await h.close(); }
});

test("#994 confirm re-checks delivery and retires only replies still stuck at the planned revision", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const old = Date.now() - 20 * 60_000;
    const stuck = sharedItem("stuck-a", "!echo stuck", "submitted", old);
    const late = sharedItem("late-b", "a reply whose turn arrives late", "submitted", old + 1);
    await h.ownServer({ revision: 5, compose_holds: [], items: [stuck, late] });
    await h.client.sync(h.target);
    const planned = await h.client.stuckSentReplies(session, async () => []);
    assert.deepEqual(planned?.map(item => item.id), ["stuck-a", "late-b"]);
    const turn: HistoryMessage = { id: "late-turn", role: "user", text: late.text, timestamp: new Date(old + 5_000).toISOString() };
    assert.deepEqual(await h.client.clearStuckSentReplies(session, planned!, async () => [turn]),
      { cleared: 1, failed: 0, unchecked: false }, "the reply proven since planning is skipped and not counted");
    assert.deepEqual(h.snapshot().items.map(item => [item.id, item.state]), [["stuck-a", "cancelled"], ["late-b", "submitted"]]);
    assert.equal(h.patches.length, 1);
  } finally { await h.close(); }
});

test("#994 confirm retires nothing in a session whose transcript it can no longer check", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const stuck = sharedItem("stuck-a", "!echo stuck", "submitted", Date.now() - 20 * 60_000);
    await h.ownServer({ revision: 5, compose_holds: [], items: [stuck] });
    await h.client.sync(h.target);
    const planned = await h.client.stuckSentReplies(session, async () => []);
    assert.deepEqual(await h.client.clearStuckSentReplies(session, planned!, async () => null), { cleared: 0, failed: 0, unchecked: true });
    assert.deepEqual(h.patches, []);
    assert.deepEqual(await h.client.clearStuckSentReplies(session, [{ ...stuck, revision: 2 }], async () => []),
      { cleared: 0, failed: 0, unchecked: false }, "a reply that changed since planning is not retired");
    assert.deepEqual(h.patches, []);
  } finally { await h.close(); }
});

test("#994 clearing retires each submitted reply on the server and another device stops showing it", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now();
    await h.ownServer({ revision: 5, compose_holds: [], items: [sharedItem("sent-a", "first", "submitted", now),
      sharedItem("unknown-b", "second", "unknown", now), sharedItem("sent-c", "third", "submitted", now)] });
    await h.client.sync(h.target);
    const items = h.snapshot().items.filter(item => item.state === "submitted");
    assert.deepEqual(await h.client.clearSubmittedReplies(session, items), { cleared: 2, failed: 0 });
    assert.deepEqual(h.patches, [
      { operation: "retire_submitted", base_revision: 3, expected_session_incarnation: "inc-1" },
      { operation: "retire_submitted", base_revision: 3, expected_session_incarnation: "inc-1" },
    ]);
    assert.deepEqual(h.snapshot().items.map(item => item.state), ["cancelled", "unknown", "cancelled"], "other states are untouched");
    assert.deepEqual(h.client.outgoingItems(h.client.state(h.target)).filter(item => item.state === "submitted"), [],
      "this device adopts the retired rows");
    const other = new h.module.SharedOutboxClient(h.client.namespace, new IDBFactory());
    try {
      await other.ready; await other.sync(h.target);
      assert.deepEqual(other.state(h.target).snapshot.items.filter(item => item.state === "submitted"), [],
        "a second device of the same owner reads no Sent reply");
    } finally { other.close(); }
  } finally { await h.close(); }
});

test("#994 a denied or failed clear leaves the reply submitted and is reported", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now();
    await h.ownServer({ revision: 5, compose_holds: [], items: [sharedItem("sent-a", "first", "submitted", now)] });
    await h.client.sync(h.target);
    const items = h.snapshot().items;
    h.mode("denied-patch");
    assert.deepEqual(await h.client.clearSubmittedReplies(session, items), { cleared: 0, failed: 1 });
    h.mode("normal");
    assert.equal(h.snapshot().items[0]!.state, "submitted");
    assert.equal(h.client.state(h.target).snapshot.items[0]!.state, "submitted");
    assert.deepEqual(await h.client.clearSubmittedReplies({ ...session, read_only: true }, items), { cleared: 0, failed: 1 },
      "a read-only session never sends a clear");
    assert.equal(h.patches.length, 1);
  } finally { await h.close(); }
});

test("#994 a conflicting clear counts as cleared only when the server row is no longer submitted", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now();
    const stale = { ...sharedItem("sent-a", "first", "submitted", now), revision: 2 };
    h.server({ revision: 5, compose_holds: [], items: [{ ...stale, revision: 4, state: "cancelled" }, { ...sharedItem("sent-b", "second", "submitted", now), revision: 4 }] });
    assert.deepEqual(await h.client.clearSubmittedReplies(session, [stale, { ...stale, id: "sent-b" }]), { cleared: 1, failed: 1 });
    assert.equal(h.snapshot().items[1]!.state, "submitted", "a stale revision changes nothing");
  } finally { await h.close(); }
});

test("#994 a clear refused because the account changed is reported as failed without a re-read", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now();
    const item = sharedItem("sent-a", "first", "submitted", now);
    h.server({ revision: 5, compose_holds: [], items: [item] });
    h.remotePrincipal("another-owner");
    const before = h.requests.length;
    assert.deepEqual(await h.client.clearSubmittedReplies(session, [item]), { cleared: 0, failed: 1 });
    assert.deepEqual(h.requests.slice(before), ["PATCH"], "no read under another account");
    assert.equal(h.snapshot().items[0]!.state, "submitted");
  } finally { await h.close(); }
});

test("a missing receipt on Check keeps the action and saved text with accurate guidance", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = sharedItem("first", "Still saved", "unknown", Date.now());
    await h.ownServer({ revision: 3, compose_holds: [], items: [item] });
    await h.client.sync(h.target); await h.showReplies();
    h.checkCode("prompt-receipt-not-found");
    await act(async () => button(h, MAIN)!.click()); await h.settle();
    assert.match(h.container.textContent!, /Still saved.*Unknown.*No receipt/);
    assert.deepEqual(replyButtons(h), [MAIN, "Send again anyway", "Discard"]);
  } finally { await h.close(); }
});

for (const code of ["keyed-prompt-unsupported", "request-id-conflict"]) test(`keyed refusal controls for ${code}`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = { ...sharedItem("original", "Still saved", "refused", Date.now()),
      request_id: "prior-request", receipt: null, error_code: code };
    await h.ownServer({ revision: 3, compose_holds: [], items: [item] });
    await h.client.sync(h.target); await h.showReplies();
    assert.ok(button(h, "Discard"));
    if (code === "request-id-conflict") {
      assert.ok(!button(h, "Resend"));
    } else {
      assert.ok(button(h, "Resend"));
      await act(async () => button(h, "Resend")!.click()); await h.settle();
      assert.equal(h.snapshot().items[0]?.resend_of, item.request_id);
    }
  } finally { await h.close(); }
});

/** One unknown reply this device sent, shown in the conversation. */
async function unknownReply(h: Awaited<ReturnType<typeof fixture>>, shown = session, text = "Keep this reply") {
  const item = sharedItem("original", text, "unknown", Date.now() - 5000);
  await h.ownServer({ revision: 3, compose_holds: [], items: [item] });
  await h.client.sync(h.target); await h.showReplies(shown, []);
  return item;
}

test("one press on a delivered unknown reply settles it and sends nothing", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await unknownReply(h); h.checkCode("submitted");
    await press(h, button(h, MAIN));
    assert.equal(h.checks.length, 1); assert.deepEqual(h.patches, []);
    assert.equal(h.snapshot().items[0]?.state, "submitted");
    assertNoElement(h.container, ".history-outgoing-status, .history-outgoing-note, button");
  } finally { await h.close(); }
});

for (const panes of [1, 2]) test(`two presses in ${panes === 1 ? "one pane" : "two panes"} settle and resend a refused reply once`, async () => {
  const h = await fixture(new IDBFactory(), false);
  const second = document.createElement("div"); document.body.append(second);
  const root = createRoot(second);
  try {
    await unknownReply(h); h.checkCode("prompt-not-delivered");
    const { SharedOutgoingReplies } = await h.ssr.loadModule<typeof import("../src/SharedOutgoingReplies.tsx")>("/src/SharedOutgoingReplies.tsx");
    await act(async () => root.render(createElement(SharedOutgoingReplies, { session, messages: [] }))); await h.settle();
    const release = h.holdCheck();
    const presses = [button(h, MAIN)!, panes === 1 ? button(h, MAIN)! : button({ container: second }, MAIN)!];
    await act(async () => { for (const target of presses) target.click(); }); await h.settle();
    for (const container of [h.container, second]) {
      assert.equal(button({ container }, "Checking…")?.disabled, true, "every pane shows the running check");
      assert.match(container.textContent!, /Keep this reply/);
    }
    release(); await h.settle();
    assert.equal(h.checks.length, 1); assert.equal(h.patches.length, 1);
    assert.equal(outgoingText(h), "Keep this reply");
  } finally { await act(async () => root.unmount()); await h.close(); }
});

for (const [phase, reason] of [["working", /The agent is still working\./], ["needs_input", /The agent is waiting for an answer\./],
  ["idle", /Look at the session before you send this again\./]] as const) test(`an inconclusive check while ${phase} explains why and offers one confirmed resend`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const shown = { ...session, turn_state: { ...session.turn_state!, phase } as typeof session.turn_state };
    const item = await unknownReply(h, shown);
    assert.deepEqual(replyButtons(h), [MAIN, "Discard"], "the unproven resend needs a check first");
    await press(h, button(h, MAIN));
    assert.match(h.container.querySelector(".history-outgoing-reply .history-outgoing-note")!.textContent!, reason);
    await press(h, button(h, "Send again anyway"));
    assert.match(document.querySelector('[role="dialog"]')!.textContent!, /may already have arrived.*receive it twice/);
    await press(h, dialogButton("Cancel"));
    assert.deepEqual(h.patches, [], "cancelling sends nothing"); assert.equal(outgoingText(h), item.text);
    await press(h, button(h, "Send again anyway"));
    const confirm = dialogButton("Send again")!;
    await act(async () => { confirm.click(); confirm.click(); }); await h.settle();
    assert.deepEqual(h.patches, [{ operation: "resend_unconfirmed", resend_of: "original", confirm_duplicate: true, base_revision: 3, expected_session_incarnation: "inc-1" }]);
    assert.equal(outgoingText(h), item.text);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
  } finally { await h.close(); }
});

test("a reply that is delivered while the confirmation is open is not sent again", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await unknownReply(h);
    await press(h, button(h, MAIN)); await press(h, button(h, "Send again anyway"));
    h.server({ revision: 5, compose_holds: [], items: [{ ...sharedItem("original", item.text, "submitted", item.created_at), revision: 5 }] });
    await act(async () => h.client.sync(h.target)); await h.settle();
    assertNoElement(document, '[role="dialog"]', "the question is withdrawn");
    await act(async () => h.client.sendUnconfirmed(session, h.target, "original"));
    assert.deepEqual(h.patches, []); assert.equal(outgoingText(h), item.text);
  } finally { await h.close(); }
});

test("a lost confirmed resend response shows the successor and its text without a second send", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await unknownReply(h);
    await press(h, button(h, MAIN)); await press(h, button(h, "Send again anyway"));
    h.mode("lost-patch");
    await press(h, dialogButton("Send again"));
    h.mode("normal"); await act(async () => h.client.sync(h.target)); await h.settle();
    assert.equal(h.patches.length, 1);
    assert.equal(h.snapshot().items[0]?.resend_of, item.request_id);
    assert.equal(outgoingText(h), item.text);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
  } finally { await h.close(); }
});

test("an unfinished check and a denied resend keep the text and require another check", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await unknownReply(h);
    for (const code of ["machine-unreachable", "network-error"]) {
      h.checkCode(code);
      await press(h, button(h, MAIN));
      assert.deepEqual(replyButtons(h), [MAIN, "Discard"]);
      assert.match(h.container.textContent!, /The check did not finish, so the reply may have arrived\. Check again\./);
    }
    await act(async () => h.client.sendUnconfirmed(session, h.target, "original"));
    assert.deepEqual(h.patches, [], "the client refuses it without an inconclusive check");
    h.checkCode("composer-not-empty");
    await press(h, button(h, MAIN));
    assert.match(h.container.textContent!, /Another draft is open/);
    h.mode("denied-patch");
    await press(h, button(h, "Send again anyway")); await press(h, dialogButton("Send again"));
    assert.match(h.container.textContent!, /Access changed/);
    assert.equal(outgoingText(h), item.text);
    assert.deepEqual(replyButtons(h), [MAIN, "Discard"]);
  } finally { await h.close(); }
});

test("a check that is refused because access changed explains it and keeps the text to copy", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await unknownReply(h);
    h.checkCode("outbox-authorization-changed");
    await press(h, button(h, MAIN));
    assert.equal(h.container.querySelector(".history-outgoing-reply .history-outgoing-note")?.textContent,
      "Your access changed after this reply was sent, so Salon cannot check it. Look at the session, then copy the text if you need it.");
    assert.deepEqual(replyButtons(h), [MAIN, "Discard"], "no unproven resend is offered");
    assert.deepEqual(h.patches, []); assert.equal(outgoingText(h), item.text);
    await openReplyMenu(h.container, item.text);
    assert.ok(replyMenuItem("Copy text"), "the text can still be copied");
  } finally { await h.close(); }
});

test("a reload keeps the unknown text and needs a new check before the confirmed resend", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false);
  let item: SharedOutboxItem;
  try { item = await unknownReply(h); await press(h, button(h, MAIN)); assert.ok(button(h, "Send again anyway")); } finally { await h.close(); }
  h = await fixture(factory, false);
  try {
    h.server({ revision: 3, compose_holds: [], items: [item] });
    await h.client.ready; await h.showReplies(session, []);
    assert.equal(outgoingText(h), item.text);
    assert.deepEqual(replyButtons(h), [MAIN, "Discard"]);
  } finally { await h.close(); }
});

for (const kind of ["shell", "dismissed", "proven"] as const) test(`a ${kind} unknown reply is checked but never resent`, async () => {
  const shown = kind === "shell" ? shellAgy : session;
  const h = await fixture(new IDBFactory(), false, shown);
  try {
    const item = await unknownReply(h, shown, kind === "shell" ? "! echo hello" : "Keep this reply");
    if (kind === "dismissed") await act(async () => { await h.client.dismiss(h.target, item.id); });
    if (kind === "proven") await h.showReplies(shown, [{ id: "turn", role: "user", text: item.text, timestamp: new Date().toISOString(),
      prompt_request: { request_id: item.request_id!, session_id: session.id, session_incarnation: "inc-1" } }]);
    await h.settle();
    await press(h, button(h, "Check"));
    assert.deepEqual(replyButtons(h), ["Check", "Discard"], "no unproven resend is offered");
    h.checkCode("prompt-not-delivered");
    await press(h, button(h, "Check"));
    assert.equal(h.checks.length, 2); assert.deepEqual(h.patches, []);
    if (kind === "shell") assert.ok(button(h, "Resend"), "a proven refusal keeps the explicit Resend");
  } finally { await h.close(); }
});
