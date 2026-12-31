import { strict as assert } from "node:assert";
import { test } from "node:test";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { SharedOutboxItem, SharedOutboxSnapshot } from "@agent-console/shared/shared-outbox";
import type { HistoryMessage } from "../src/types.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { session, fixture, sharedItem, outboxButton as button, MAIN, replyButtons, press, outgoingText } from "./support/sharedOutboxClient.ts";

/** One reply of this device that waits on the edge, shown in the conversation. */
async function queuedReply(h: Awaited<ReturnType<typeof fixture>>, change: Partial<SharedOutboxItem> = {}, shown = session) {
  const item = { ...sharedItem("waiting", "Keep this reply", "queued", Date.now()), ...change };
  await h.ownServer({ revision: 3, compose_holds: [], items: [item] });
  await h.client.sync(h.target); await h.showReplies(shown, []);
  return item;
}

const cancelBody = (revision: number, hold: string | null = null) => ({ operation: "cancel", base_revision: revision, expected_session_incarnation: "inc-1", hold });

const replyNotes = (h: { container: HTMLElement }) => [...h.container.querySelectorAll(".history-outgoing-reply .history-outgoing-note")].map(node => node.textContent);

test("#1458 a refusal found by Cancel shows Resend and Discard, not a claim", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h);
    h.server({ revision: 4, compose_holds: [], items: [{ ...item, state: "refused", revision: 4, error_code: "outbox-reply-stale" }] });
    await press(h, button(h, "Cancel"));
    assert.deepEqual(h.patches, [cancelBody(3)]);
    assert.deepEqual(replyButtons(h), ["Discard", "Resend"]);
    assert.deepEqual(replyNotes(h), ["Not delivered: This reply waited too long to be sent automatically."]);
  } finally { await h.close(); }
});

test("#1458 Cancel follows a requeued reply once and then asks the user", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h);
    h.mode("requeued-patch");
    await press(h, button(h, "Cancel"));
    assert.deepEqual(h.patches, [cancelBody(3), cancelBody(4)], "one retry on the refreshed revision");
    assert.deepEqual(replyNotes(h), ["Could not confirm the cancel, so the reply may still be sent. Try again."]);
    h.mode("normal");
    h.server({ revision: 9, compose_holds: [], items: [{ ...item, revision: 9 }] });
    await press(h, button(h, "Cancel"));
    assert.deepEqual(h.patches.slice(2), [cancelBody(5), cancelBody(9)]);
    assertNoElement(h.container, ".history-outgoing-reply");
    assert.equal(h.snapshot().items[0]?.state, "cancelled");
  } finally { await h.close(); }
});

test("#1458 a lost cancel response is settled by the refreshed reply without a second request", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await queuedReply(h); h.mode("lost-patch");
    await press(h, button(h, "Cancel"));
    assert.equal(h.patches.length, 1);
    assertNoElement(h.container, ".history-outgoing-reply");
  } finally { await h.close(); }
});

for (const [mode, note] of [["failed-patch", "Could not confirm the cancel, so the reply may still be sent. Try again."],
  ["denied-patch", "Your access to change this reply changed. It was not cancelled."]] as const) test(`#1458 a ${mode} cancel keeps the reply and says so`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h); h.mode(mode);
    await press(h, button(h, "Cancel"));
    assert.equal(h.patches.length, 1); assert.equal(outgoingText(h), item.text);
    assert.deepEqual(replyNotes(h), [note]);
    assert.deepEqual(replyButtons(h), ["Cancel"]);
    h.server({ revision: 8, compose_holds: [], items: [{ ...item, state: "sending", request_id: "later-claim", revision: 8 }] });
    await act(async () => h.client.sync(h.target)); await h.settle();
    assert.deepEqual(replyNotes(h), [], "a later state drops the old note");
  } finally { await h.close(); }
});

test("#1458 two panes cancel a held reply once with its hold", async () => {
  const h = await fixture(new IDBFactory(), false);
  const second = document.createElement("div"); document.body.append(second);
  const root = createRoot(second);
  try {
    await queuedReply(h, { edit_hold: "other-device-hold" });
    const { SharedOutgoingReplies } = await h.ssr.loadModule<typeof import("../src/SharedOutgoingReplies.tsx")>("/src/SharedOutgoingReplies.tsx");
    await act(async () => root.render(createElement(SharedOutgoingReplies, { session, messages: [] }))); await h.settle();
    const presses = [button(h, "Cancel")!, button({ container: second }, "Cancel")!];
    await act(async () => { for (const target of presses) target.click(); }); await h.settle();
    assert.deepEqual(h.patches, [cancelBody(3, "other-device-hold")]);
    for (const container of [h.container, second]) assertNoElement(container, ".history-outgoing-reply");
  } finally { await act(async () => root.unmount()); await h.close(); }
});

test("#1458 only the sender of an unclaimed reply in a writable current session can cancel it", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h);
    assert.deepEqual(replyButtons(h), ["Cancel"]);
    await h.showReplies({ ...session, read_only: true }, []);
    assert.deepEqual(replyButtons(h), [], "read-only session");
    await h.showReplies({ ...session, session_incarnation: "inc-2" }, []);
    assert.deepEqual(replyButtons(h), [], "earlier incarnation");
    for (const state of ["sending", "submitted", "unknown", "refused"] as const) {
      await h.ownServer({ revision: 4, compose_holds: [], items: [{ ...sharedItem(item.id, item.text, state, item.created_at), revision: 4 }] });
      await h.client.sync(h.target); await h.showReplies(session, []);
      assert.ok(!button(h, "Cancel"), state);
    }
    await h.cacheJournal({ ...h.client.state(h.target), localIntentIds: [], unattributedIntentIds: [] });
    h.server({ revision: 5, compose_holds: [], items: [{ ...item, id: "other-device", revision: 5 }] });
    await h.client.sync(h.target); await h.showReplies(session, []);
    assertNoElement(h.container, ".history-outgoing-reply", "another device's reply");
  } finally { await h.close(); }
});

type Drafts = import("../src/ConversationComposer.tsx").ConversationReplyDrafts;

const TAKEN_BACK = "Taken back for editing. It has not been sent.";

const uploaded = (name: string) => `/fixture/sessions/shared-reply/attachments/${name}`;

test("#1458 Edit adds the reply after the current draft and keeps both texts and files", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h, { text: `'${uploaded("queued.txt")}'\nQueued text` });
    await h.cacheJournal({ ...h.client.state(h.target), attachments: { [item.id]: [{ path: uploaded("queued.txt"), original_name: "Queued notes.txt" }] } });
    await (h.client as unknown as { reload(): Promise<void> }).reload();
    const drafts: Drafts = new Map(); let opened = 0;
    await h.showPane(drafts, () => { opened++; });
    await h.type("Typed text");
    const draftKey = [...drafts.keys()][0]!;
    drafts.set(draftKey, { ...drafts.get(draftKey)!, attachments: [{ path: uploaded("typed.txt") }] });
    await press(h, button(h, "Edit"));
    assert.deepEqual(h.patches, [cancelBody(3)], "the edge gets a cancel, never a hold or an edit");
    assert.equal(h.editor().value, "Typed text\n\nQueued text");
    assert.deepEqual(drafts.get(draftKey)!.attachments, [{ path: uploaded("typed.txt") }, { path: uploaded("queued.txt"), original_name: "Queued notes.txt" }]);
    assert.equal(opened, 1); assertNoElement(h.container, ".history-outgoing-reply");
    await h.send("Typed text\n\nEdited text");
    assert.match(h.admissions.at(-1)!.text, /typed\.txt[\s\S]*queued\.txt[\s\S]*Typed text\n\nEdited text/);
    assert.deepEqual(h.client.takenBack(session), [], "the sent draft contains the reply, so its copy goes");
  } finally { await h.close(); }
});

test("#1458 emptying the draft brings a taken-back reply back into the conversation", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h); await h.showPane(new Map());
    await press(h, button(h, "Edit"));
    assertNoElement(h.container, ".history-outgoing-reply");
    await h.type("");
    assert.equal(outgoingText(h), item.text); assert.deepEqual(replyNotes(h), [TAKEN_BACK]);
    await h.send("Something else");
    assert.equal(h.client.takenBack(session).length, 1, "a send without the reply keeps it");
    await press(h, button(h, "Discard"));
    assert.deepEqual(h.client.takenBack(session), []);
  } finally { await h.close(); }
});

test("#1458 a reload during Edit keeps the original text and files, and later replies are sent", async () => {
  const factory = new IDBFactory();
  const files = [{ path: uploaded("queued.txt"), original_name: "Queued notes.txt" }];
  let h = await fixture(factory, false);
  try {
    const item = await queuedReply(h, { text: `'${uploaded("queued.txt")}'\nKeep this reply` });
    await h.cacheJournal({ ...h.client.state(h.target), attachments: { [item.id]: files } });
    await (h.client as unknown as { reload(): Promise<void> }).reload();
    await h.showPane(new Map()); await press(h, button(h, "Edit")); await h.type("Unsaved changes");
  } finally { await h.close(); }
  h = await fixture(factory, false);
  try {
    h.server({ revision: 9, compose_holds: [], items: [] });
    await h.client.ready; const drafts: Drafts = new Map(); await h.showPane(drafts);
    assert.match(outgoingText(h)!, /^Keep this reply.*Queued notes\.txt/, "the text and its file are shown"); assert.deepEqual(replyNotes(h), [TAKEN_BACK]);
    assert.deepEqual(h.admissions, [], "a copy never sends itself");
    await act(async () => { await h.client.enqueue(session, "Later reply"); await h.client.sync(h.target); }); await h.settle();
    assert.deepEqual(h.admissions.map(value => value.text), ["Later reply"]);
    await press(h, [...h.container.querySelectorAll<HTMLButtonElement>('[data-status="taken-back"] button')].find(node => node.textContent === "Edit"));
    assert.equal(h.editor().value, "Keep this reply");
    assert.deepEqual([...drafts.values()][0]!.attachments, files);
  } finally { await h.close(); }
});

for (const [name, item, status] of [
  ["cancelled", { state: "cancelled" }, TAKEN_BACK],
  ["claimed", { state: "sending", request_id: "claim" }, undefined],
  ["cancelled after an attempt", { state: "cancelled", request_id: "claim" }, undefined],
  ["gone", undefined, "An earlier edit was not confirmed. This reply may have been sent."],
] as const) test(`#1458 a reload before the cancel response follows a reply that is ${name}`, async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false), waiting: SharedOutboxItem;
  try {
    waiting = await queuedReply(h); await h.showPane(new Map());
    h.mode("failed-patch"); await press(h, button(h, "Edit"));
    assert.equal(h.editor().value, "", "unconfirmed text never reaches the composer");
    assert.deepEqual(replyNotes(h), ["Could not confirm the edit, so the reply may still be sent. Try again."]);
  } finally { await h.close(); }
  h = await fixture(factory, false);
  try {
    h.server({ revision: 9, compose_holds: [], items: item ? [{ ...waiting, ...item, revision: 9 }] : [] });
    await h.client.ready; await h.client.sync(h.target); await h.showPane(new Map());
    assert.deepEqual(h.client.takenBack(session).length, status ? 1 : 0);
    assert.deepEqual(replyNotes(h), status ? [status] : []);
    if (status) assert.deepEqual(replyButtons(h), name === "gone" ? ["Discard"] : ["Discard", "Edit"]);
  } finally { await h.close(); }
});

/** Press Edit while the edge claims the reply and puts it back in the queue. One read shows the claim before the retry. */
async function editRequeued(h: Awaited<ReturnType<typeof fixture>>, seen: "refresh" | "read in flight") {
  const files = [{ path: uploaded("queued.txt"), original_name: "Queued notes.txt" }], drafts: Drafts = new Map();
  const item = await queuedReply(h, { text: `'${uploaded("queued.txt")}'\nKeep this reply` });
  await h.cacheJournal({ ...h.client.state(h.target), attachments: { [item.id]: files } });
  await (h.client as unknown as { reload(): Promise<void> }).reload(); await h.showPane(drafts);
  const claimed: SharedOutboxSnapshot = { revision: 4, compose_holds: [], items: [{ ...item, state: "sending", request_id: "claim", revision: 4 }] };
  const requeued: SharedOutboxSnapshot = { revision: 5, compose_holds: [], items: [{ ...item, revision: 5, error_code: "claude-compaction-in-progress" }] };
  if (seen === "refresh") { h.server(requeued); h.readOnce(claimed); await press(h, button(h, "Edit")); }
  else {
    h.server(claimed); const read = h.blockRead(), syncing = h.client.sync(h.target); await read.entered;
    h.server(requeued); await press(h, button(h, "Edit"));
    await act(async () => { read.release(); await syncing; }); await h.settle();
  }
  return { item, files, drafts };
}

for (const seen of ["refresh", "read in flight"] as const) test(`#1458 Edit keeps the text and files of a requeued reply when a ${seen} showed the claim`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const { files, drafts } = await editRequeued(h, seen);
    assert.deepEqual(h.patches, [cancelBody(3), cancelBody(5)]); assert.equal(h.snapshot().items[0]?.state, "cancelled");
    assert.equal(h.editor().value, "Keep this reply", "the cancelled text reaches the composer");
    assert.deepEqual([...drafts.values()][0]!.attachments, files);
    assert.equal(h.client.takenBack(session).length, 1, "the copy stays until the draft is sent");
  } finally { await h.close(); }
});

test("#1458 an older read of the claim cannot drop the copy while the cancel runs", async () => {
  const h = await fixture(new IDBFactory(), false), put = IDBObjectStore.prototype.put;
  try {
    // An admission replay can return a requeued reply before the cached queue reaches that revision.
    const item = await queuedReply(h, { revision: 5 }); await h.showPane(new Map());
    h.server({ revision: 6, compose_holds: [], items: [item] });
    let older: Promise<unknown> | undefined;
    IDBObjectStore.prototype.put = function (value: { takenBack?: readonly unknown[] }, ...rest) {
      if (value.takenBack?.length) older ??= (h.client as unknown as { acceptSnapshot(target: unknown, read: SharedOutboxSnapshot): Promise<unknown> })
        .acceptSnapshot(h.target, { revision: 4, compose_holds: [], items: [{ ...item, state: "sending", request_id: "claim", revision: 4 }] });
      return put.call(this, value, ...rest);
    };
    await press(h, button(h, "Edit")); await older;
    assert.deepEqual(h.patches, [cancelBody(5)]); assert.equal(h.snapshot().items[0]?.state, "cancelled");
    assert.equal(h.editor().value, item.text, "the cancelled text reaches the composer");
  } finally { IDBObjectStore.prototype.put = put; await h.close(); }
});

test("#1458 a reply that is sent after both cancels lost the race leaves no copy", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h); await h.showPane(new Map());
    h.mode("requeued-patch"); await press(h, button(h, "Edit"));
    assert.deepEqual(h.patches, [cancelBody(3), cancelBody(4)]);
    assert.equal(outgoingText(h), item.text, "the text shows once, in the queue"); assert.equal(h.editor().value, "");
    h.server({ revision: 9, compose_holds: [], items: [{ ...sharedItem(item.id, item.text, "submitted", item.created_at), revision: 9 }] });
    await act(async () => { await h.client.sync(h.target); }); await h.settle();
    assert.deepEqual(h.client.state(h.target).takenBack, []); assert.equal(h.editor().value, "");
    assert.equal(outgoingText(h), item.text, "the sent reply is the only place"); assert.ok(!button(h, "Edit"));
  } finally { await h.close(); }
});

test("#1458 Edit does not retry the cancel when the text cannot be saved again", async () => {
  const h = await fixture(new IDBFactory(), false), put = IDBObjectStore.prototype.put;
  try {
    let saves = 0;
    IDBObjectStore.prototype.put = function (value: { takenBack?: readonly unknown[] }, ...rest) {
      if (value.takenBack?.length && ++saves > 1) throw new Error("Synthetic storage failure");
      return put.call(this, value, ...rest);
    };
    await editRequeued(h, "refresh");
    assert.deepEqual(h.patches, [cancelBody(3)]); assert.equal(h.snapshot().items[0]?.state, "queued");
    assert.equal(h.editor().value, "");
    assert.deepEqual(replyNotes(h), ["Could not save the text on this device, so the reply was not changed."]);
  } finally { IDBObjectStore.prototype.put = put; await h.close(); }
});

test("#1458 Cancel after an unconfirmed Edit leaves no copy", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await queuedReply(h); await h.showPane(new Map());
    h.mode("failed-patch"); await press(h, button(h, "Edit"));
    h.mode("normal"); await press(h, button(h, "Cancel"));
    assertNoElement(h.container, ".history-outgoing-reply"); assert.deepEqual(h.client.takenBack(session), []);
  } finally { await h.close(); }
});

test("#1458 a failed local save requests nothing, and a failed send keeps the draft and the copy", async () => {
  const h = await fixture(new IDBFactory(), false), put = IDBObjectStore.prototype.put;
  const fail = () => { IDBObjectStore.prototype.put = () => { throw new Error("Synthetic storage failure"); }; };
  try {
    const item = await queuedReply(h); await h.showPane(new Map());
    fail(); await press(h, button(h, "Edit"));
    assert.deepEqual(h.patches, []); assert.equal(h.editor().value, "");
    assert.deepEqual(replyNotes(h), ["Could not save the text on this device, so the reply was not changed."]);
    IDBObjectStore.prototype.put = put; await press(h, button(h, "Edit"));
    fail(); await h.send("Edited text");
    assert.equal(h.editor().value, "Edited text"); assert.deepEqual(h.admissions, []);
    assert.deepEqual(h.client.takenBack(session).map(({ copy }) => copy.text), [item.text]);
  } finally { IDBObjectStore.prototype.put = put; await h.close(); }
});

for (const [name, before] of [["a pending send", { text: "On its way", sending: true }], ["a shell command", { text: "! ls" }]] as const) test(`#1458 Edit does not mix the reply with ${name}`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h), drafts: Drafts = new Map();
    await h.showPane(drafts); await h.type("x");
    const key = [...drafts.keys()][0]!, draft = { ...before, incarnation: "inc-1", error: "" };
    drafts.set(key, draft);
    await press(h, button(h, "Edit"));
    assert.deepEqual(drafts.get(key), draft); assert.equal(outgoingText(h), item.text);
    assert.deepEqual(replyNotes(h), [TAKEN_BACK, "Send or clear the current draft first."]);
  } finally { await h.close(); }
});

/** A reply that Claude refused while compacting, with its next attempt held by the host. */
const heldAttempt = { state: "sending", request_id: "claim", error_code: "claude-compaction-in-progress" } as const;

/** The edge settles that attempt; the view reads the result. */
async function settleHeld(h: Awaited<ReturnType<typeof fixture>>, change: Partial<SharedOutboxItem>) {
  const current = h.snapshot(), revision = current.revision + 1;
  h.server({ ...current, revision, items: current.items.map(item => ({ ...item, ...change, revision: item.revision + 1 })) });
  await act(async () => { await h.client.sync(h.target); }); await h.settle();
}

const taken = { state: "cancelled", request_id: null } as const;

const accepted = { state: "submitted", error_code: null, receipt: { request_id: "claim", session_id: session.id,
  session_incarnation: "inc-1", outcome: "submitted", code: null } } as const;

test("#1494 Edit during a held attempt returns the text only after the refusal", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h, heldAttempt); await h.showPane(new Map());
    assert.deepEqual(replyButtons(h), ["Cancel", "Edit"]);
    await press(h, button(h, "Edit"));
    assert.deepEqual(h.patches, [cancelBody(3)]);
    assert.equal(h.editor().value, "", "the attempt may still deliver the text"); assert.equal(outgoingText(h), item.text);
    assert.deepEqual(replyNotes(h), ["Edit requested. The text comes back here unless Claude accepts the reply first."]);
    assert.deepEqual(replyButtons(h), [], "the request is already recorded");
    await settleHeld(h, taken);
    assert.deepEqual(replyNotes(h), [TAKEN_BACK]);
    await press(h, button(h, "Edit"));
    assert.equal(h.editor().value, item.text);
  } finally { await h.close(); }
});

test("#1494 a read that began before the request cannot drop the text", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h, heldAttempt); await h.showPane(new Map());
    const read = h.blockRead(), syncing = h.client.sync(h.target); await read.entered;
    await press(h, button(h, "Edit"));
    await act(async () => { read.release(); await syncing; }); await h.settle();
    await settleHeld(h, taken);
    assert.deepEqual(h.client.takenBack(session).map(({ copy }) => [copy.text, copy.status]), [[item.text, "ready"]]);
  } finally { await h.close(); }
});

test("#1494 a reload while the request waits keeps the note and the text", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false), waiting: SharedOutboxSnapshot;
  try {
    await queuedReply(h, heldAttempt); await h.showPane(new Map());
    await press(h, button(h, "Edit")); waiting = h.snapshot();
  } finally { await h.close(); }
  h = await fixture(factory, false);
  try {
    h.server(waiting); await h.client.ready; await h.showPane(new Map());
    assert.deepEqual(replyNotes(h), ["Edit requested. The text comes back here unless Claude accepts the reply first."]);
    await settleHeld(h, taken);
    assert.deepEqual(replyNotes(h), [TAKEN_BACK]);
  } finally { await h.close(); }
});

test("#1494 Cancel during a held attempt removes the reply once it is refused", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await queuedReply(h, heldAttempt);
    await press(h, button(h, "Cancel"));
    assert.deepEqual(h.patches, [cancelBody(3)]);
    assert.deepEqual(replyNotes(h), ["Cancel requested. The reply is cancelled unless Claude accepts it first."]);
    await settleHeld(h, taken);
    assertNoElement(h.container, ".history-outgoing-reply"); assert.deepEqual(h.client.takenBack(session), []);
  } finally { await h.close(); }
});

for (const action of ["Cancel", "Edit"]) test(`#1494 ${action} that loses to the held attempt says so until it is dismissed`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h, heldAttempt); await h.showPane(new Map());
    await press(h, button(h, action));
    await settleHeld(h, accepted);
    const late = "Too late to take this reply back. Claude already accepted it.";
    assert.equal(outgoingText(h), item.text); assert.deepEqual(replyNotes(h), [late]); assert.deepEqual(replyButtons(h), []);
    assert.equal(h.editor().value, ""); assert.deepEqual(h.client.state(h.target).takenBack ?? [], []);
    const turn: HistoryMessage = { id: "turn", role: "user", text: item.text, timestamp: new Date().toISOString(),
      prompt_request: { request_id: "claim", session_id: session.id, session_incarnation: "inc-1" } };
    await h.showReplies(session, [turn]);
    assertNoElement(h.container, ".history-outgoing-text", "the transcript shows the text"); assert.deepEqual(replyNotes(h), [late]);
    await press(h, button(h, "Dismiss"));
    assertNoElement(h.container, ".history-outgoing-reply");
  } finally { await h.close(); }
});

test("#1494 a held attempt that a receipt lookup finds pending keeps Cancel and Edit", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await queuedReply(h, heldAttempt); await h.showPane(new Map());
    await settleHeld(h, { receipt: { request_id: "claim", session_id: session.id, session_incarnation: "inc-1", outcome: "pending", code: null } });
    assert.deepEqual(replyButtons(h), ["Cancel", "Edit"]);
    await press(h, button(h, "Cancel"));
    assert.deepEqual(replyNotes(h), ["Cancel requested. The reply is cancelled unless Claude accepts it first."]);
    await settleHeld(h, accepted);
    assert.deepEqual(replyNotes(h), ["Too late to take this reply back. Claude already accepted it."]);
  } finally { await h.close(); }
});

test("#1494 an unknown reply with a requested cancel is checked but never resent", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await queuedReply(h, heldAttempt); await press(h, button(h, "Cancel"));
    await settleHeld(h, { state: "unknown", error_code: "structured-prompt-outcome-unknown" });
    assert.deepEqual(replyNotes(h), ["You asked to take this reply back, but it may have been sent."]);
    assert.ok(button(h, "Check")); assert.ok(!button(h, MAIN));
  } finally { await h.close(); }
});
