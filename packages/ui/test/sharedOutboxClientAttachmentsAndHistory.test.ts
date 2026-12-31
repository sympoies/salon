import { strict as assert } from "node:assert";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { act } from "react";
import type { HistoryMessage } from "../src/types.ts";
import { session, fixture, sharedItem, idleSession, outboxButton as button, MAIN, replyButtons, advanceClock, AFTER_GRACE_MS, attachment, early } from "./support/sharedOutboxClient.ts";

// #785: a reply Claude consumed mid-turn is recorded as a queued_command attachment
// stamped with its input time. On a long conversation the newest history page can
// start after it, so the first page holds no user row that could retire the echo.
const claudeSession = { ...session, provider_resume: { provider: "claude" as const, session_id: "fixture-thread" } };

const window785 = (createdAt: number) => Array.from({ length: 3 }, (_, index): HistoryMessage => ({
  id: `recent-${index}`, role: "assistant", text: `Recent progress ${index}`, timestamp: new Date(createdAt + 180_000 + index).toISOString() }));

const consumed785 = (createdAt: number, sent: string): HistoryMessage => ({ id: "consumed", role: "user", text: sent, timestamp: new Date(createdAt + 500).toISOString() });

const older785 = { machine: "fixture", historyId: "history-fixture" };

test("#785 a reply consumed before the loaded history page is retired from an older page", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 1_800_000, sent = "reply consumed mid-turn";
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, sent, "submitted", createdAt)] });
    await h.client.sync(h.target);
    h.historyPages.set("c1", { messages: [{ id: "earlier", role: "assistant", text: "Working", timestamp: new Date(createdAt - 5000).toISOString() }], older_cursor: "c2" });
    h.historyPages.set("c2", { messages: [consumed785(createdAt, sent)] });
    await h.showReplies(claudeSession, window785(createdAt), { ...older785, cursor: "c1" }); await settleReads785(h);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0, "the consumed turn retires the echo");
    assert.deepEqual(h.historyReads, ["c1", "c2"]);
    assert.ok(h.requests.every(method => method === "GET"), "nothing is sent again");
  } finally { await h.close(); }
});

test("#785 a reply no older page holds keeps its queued label and stops reading", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 1_800_000;
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "not read yet", "submitted", createdAt)] });
    await h.client.sync(h.target);
    h.historyPages.set("c1", { messages: [{ id: "earlier", role: "assistant", text: "Working", timestamp: new Date(createdAt - 20_000).toISOString() }], older_cursor: "c2" });
    await h.showReplies(claudeSession, window785(createdAt), { ...older785, cursor: "c1" }); await settleReads785(h);
    assert.equal(h.container.querySelector('[role="status"]')?.textContent, undefined);
    assert.deepEqual(h.historyReads, ["c1"], "paging stops once a page reaches before the reply");
  } finally { await h.close(); }
});

test("#785 a consumed reply with an unknown receipt is never Not delivered", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 1_800_000, sent = "reply consumed mid-turn";
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, sent, "unknown", createdAt)] });
    await h.client.sync(h.target);
    h.historyPages.set("c1", { messages: [consumed785(createdAt, sent)] });
    const idle = { ...claudeSession, turn_state: { ...claudeSession.turn_state!, phase: "idle" as const, phase_changed_at: new Date(createdAt + 60_000).toISOString() } };
    const restore = advanceClock(AFTER_GRACE_MS);
    try {
      await h.showReplies(idle, window785(createdAt), { ...older785, cursor: "c1" }); await settleReads785(h);
      await h.showReplies(idle, window785(createdAt), { ...older785, cursor: "c1" }); await settleReads785(h);
    } finally { restore(); }
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply .history-bubble").length, 1);
    assert.ok(!h.container.textContent?.includes("Not delivered"));
  } finally { await h.close(); }
});

const idle785 = (createdAt: number) => ({ ...claudeSession, turn_state: { ...claudeSession.turn_state!, phase: "idle" as const, phase_changed_at: new Date(createdAt + 60_000).toISOString() } });

const earlier785 = (createdAt: number): HistoryMessage => ({ id: "earlier", role: "assistant", text: "Working", timestamp: new Date(createdAt - 20_000).toISOString() });

const settleReads785 = async (h: Awaited<ReturnType<typeof fixture>>) => {
  // Older pages are read one after another; wait on real time until no read has followed for a while.
  let seen = -1, since = performance.now();
  for (;;) {
    await h.settle(); await new Promise(resolve => setTimeout(resolve, 20));
    if (h.historyReads.length !== seen) { seen = h.historyReads.length; since = performance.now(); }
    else if (performance.now() - since >= 400) return;
  }
};

const buttonLabels785 = (h: Awaited<ReturnType<typeof fixture>>) => [...h.container.querySelectorAll("button")].map(node => node.textContent);

test("#785 an unknown reply stays on Checking delivery without Resend while the older search has not ended", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 1_800_000;
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "consumed in the gap", "unknown", createdAt)] });
    await h.client.sync(h.target);
    // No page is registered for the cursor, so every older read fails.
    await h.showReplies(idle785(createdAt), window785(createdAt), { ...older785, cursor: "missing" }); await settleReads785(h);
    const restore = advanceClock(AFTER_GRACE_MS);
    try {
      await h.showReplies(idle785(createdAt), window785(createdAt), { ...older785, cursor: "missing" }); await settleReads785(h);
    } finally { restore(); }
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Unknown");
    assert.ok(!h.container.textContent?.includes("Not delivered"));
    assert.ok(!buttonLabels785(h).includes("Resend"), "no Resend while the search is incomplete");
    assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("an older history search cannot authorize an unknown resend", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 1_800_000;
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "unconfirmed reply", "unknown", createdAt)] });
    await h.client.sync(h.target); h.historyPages.set("c1", { messages: [earlier785(createdAt)] });
    await h.showReplies(idle785(createdAt), window785(createdAt), { ...older785, cursor: "c1" }); await settleReads785(h);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Unknown");
    assert.ok(!button(h, "Resend")); assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("#785 the page budget is per search, not per cursor value", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 1_800_000;
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "never read", "submitted", createdAt)] });
    await h.client.sync(h.target);
    // Every page is later than the reply and points at another page, so the search never ends.
    for (const root of ["a", "b"]) for (let index = 0; index < 30; index++) h.historyPages.set(`${root}${index}`, {
      messages: [{ id: `${root}-${index}`, role: "assistant", text: "Working", timestamp: new Date(createdAt + 60_000 - index).toISOString() }], older_cursor: `${root}${index + 1}` });
    await h.showReplies(claudeSession, window785(createdAt), { ...older785, cursor: "a0" }); await settleReads785(h);
    assert.equal(h.historyReads.length, 10, "the first cursor spends the whole budget");
    await h.showReplies(claudeSession, window785(createdAt), { ...older785, cursor: "b0" }); await settleReads785(h);
    assert.equal(h.historyReads.length, 10, "a moved cursor does not renew the budget of an unfinished search");
    assert.ok(h.historyReads.every(cursor => cursor.startsWith("a")));
  } finally { await h.close(); }
});

test("#785 identical replies keep transcript order: the older turn proves the earlier reply only", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const first = crypto.randomUUID(), second = crypto.randomUUID(), createdAt = Date.now() - 1_800_000, sent = "same words";
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(first, sent, "submitted", createdAt), sharedItem(second, sent, "submitted", createdAt + 120_000)] });
    await h.client.sync(h.target);
    h.historyPages.set("c1", { messages: [consumed785(createdAt, sent)] });
    await h.showReplies(claudeSession, window785(createdAt + 100_000), { ...older785, cursor: "c1" }); await settleReads785(h);
    const bubbles = [...h.container.querySelectorAll(".history-outgoing-reply")];
    assert.equal(bubbles.length, 1, "the later identical reply is not proven by the earlier turn");
    // The proof is stored under the journal transaction, shortly after the render.
    for (let attempt = 0; attempt < 20 && !h.client.state(h.target).submittedProofs?.[first]; attempt++) await h.settle();
    assert.ok(h.client.state(h.target).submittedProofs?.[first]?.startsWith("consumed"), "the older turn proves the earlier reply");
    assert.equal(h.client.state(h.target).submittedProofs?.[second], undefined);
  } finally { await h.close(); }
});

test("#784 a delivered image-only Claude reply keeps its original filename after delivery and reload", async () => {
  const factory = new IDBFactory();
  const claude = { ...session, agent: "claude" as const, provider_resume: { provider: "claude" as const, session_id: "fixture-thread" } };
  const path = `/fixture/sessions/${session.id}/attachments/stored.png`;
  let h = await fixture(factory, false, claude);
  try {
    const id = await h.client.enqueue(claude, `'${path}'`, [{ path, original_name: "Review chart.png" }]);
    await h.client.sync(h.target); await h.client.sync(h.target);
    const requestId = crypto.randomUUID(), queued = h.snapshot();
    h.server({ ...queued, revision: queued.revision + 1, items: queued.items.map(item => ({ ...item, state: "submitted", request_id: requestId,
      receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null } })) });
    await act(async () => { await h.client.sync(h.target); });
    // Claude's transcript carries the image but not its name.
    const turn = { id: "delivered-turn", role: "user" as const, text: `'${path}'`,
      images: [{ id: "a".repeat(16) + ".0.0." + "b".repeat(32), origin: "user_attachment" as const }],
      prompt_request: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outbox_intent_id: id } };
    await h.showReplies(claude, [turn]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0, "the transcript turn replaces the pending row");
    await h.showConversation([turn]);
    assert.equal(h.container.querySelector(".history-image-label")?.textContent, "Review chart.png");
    await h.close(); h = await fixture(factory, false, claude); h.online(false); await h.client.ready;
    await h.showConversation([turn]);
    assert.equal(h.container.querySelector(".history-image-label")?.textContent, "Review chart.png", "the name survives a reload");
  } finally { await h.close(); }
});

// #819: the current Claude daemon delivers one named image as a bare "[Image #1]" turn with no quoted path.
for (const attached of [["one image", ["Review chart.png"]], ["two images but one transcript image", ["Review chart.png", "Review plan.png"]]] as const) {
  test(`#819 a delivered image-only Claude turn from ${attached[0]} ${attached[1].length === 1 ? "keeps its filename after delivery and reload" : "stays generic"}`, async () => {
    const factory = new IDBFactory();
    const claude = { ...session, agent: "claude" as const, provider_resume: { provider: "claude" as const, session_id: "fixture-thread" } };
    const files = attached[1].map((name, n) => ({ path: stored(`stored-${n}.png`), original_name: name }));
    const expected = attached[1].length === 1 ? "Review chart.png" : "Image";
    let h = await fixture(factory, false, claude);
    try {
      const id = await h.client.enqueue(claude, files.map(file => `'${file.path}'`).join("\n"), files);
      await h.client.sync(h.target); await h.client.sync(h.target);
      const requestId = crypto.randomUUID(), queued = h.snapshot();
      h.server({ ...queued, revision: queued.revision + 1, items: queued.items.map(item => ({ ...item, state: "submitted", request_id: requestId,
        receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null } })) });
      await act(async () => { await h.client.sync(h.target); });
      const turn = { id: "delivered-turn", role: "user" as const, text: "[Image #1]", images: [{ id: imageId(0), ...attachment }],
        prompt_request: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outbox_intent_id: id } };
      await h.showReplies(claude, [turn]);
      assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0, "the transcript turn replaces the pending row");
      await h.showConversation([turn]);
      assert.equal(h.container.querySelector(".history-image-label")?.textContent, expected);
      await h.close(); h = await fixture(factory, false, claude); h.online(false); await h.client.ready;
      await h.showConversation([turn]);
      assert.equal(h.container.querySelector(".history-image-label")?.textContent, expected, "the label survives a reload");
    } finally { await h.close(); }
  });
}

// #784 repair: a sent name must label only the image it belongs to.
const sentNames = async (attached: readonly { path: string; original_name: string }[], images: readonly object[]) => {
  const claude = { ...session, agent: "claude" as const, provider_resume: { provider: "claude" as const, session_id: "fixture-thread" } };
  const text = attached.map(file => `'${file.path}'`).join("\n");
  const h = await fixture(new IDBFactory(), false, claude);
  try {
    await h.client.enqueue(claude, text, attached);
    await h.showConversation([{ id: "turn", role: "user", text, images: images as never }]);
    return h.container.querySelector(".history-image-label")?.textContent;
  } finally { await h.close(); }
};

const stored = (name: string) => `/fixture/sessions/${session.id}/attachments/${name}`;

const imageId = (n: number) => "a".repeat(16) + `.0.${n}.` + "b".repeat(32);

for (const [receipt, order] of [["submitted", "reversed"], ["unknown", "reversed"],
  ["submitted", "in order"], ["submitted", "interleaved"]] as const) {
  test(`#784 a consumed Claude document-then-image reply with receipt ${receipt} and transcript ${order}`, async t => {
    const factory = new IDBFactory();
    const claude = { ...session, agent: "claude" as const, provider_resume: { provider: "claude" as const, session_id: "fixture-thread" } };
    const document = { path: stored("notes.txt"), original_name: "Review notes.txt" };
    const image = { path: stored("chart.png"), original_name: "Review chart.png" };
    const extraDocument = { path: stored("plan.txt"), original_name: "Review plan.txt" };
    const attachments = order === "interleaved" ? [document, extraDocument, image] : [document, image];
    const text = attachments.map(file => `'${file.path}'`).join("\n");
    const transcriptText = order === "in order" ? `'${document.path}' [Image #1]`
      : order === "interleaved" ? `'${extraDocument.path}' [Image #1] '${document.path}'`
      : `[Image #1]'${document.path}'`;
    const historyId = "fixture-history";
    let h = await fixture(factory, false, claude);
    try {
      await h.client.enqueue(claude, text, attachments);
      await h.client.sync(h.target);
      await h.showReplies(claude, []);
      assert.match(h.container.textContent ?? "", /Review chart\.png/, "the image is named before delivery");

      const queued = h.snapshot();
      h.server({ ...queued, revision: queued.revision + 1, items: queued.items.map(item => ({
        ...item, state: receipt, request_id: "attachment-request",
        receipt: { request_id: "attachment-request", session_id: session.id, session_incarnation: "inc-1", outcome: receipt, code: receipt === "unknown" ? "structured-prompt-outcome-unknown" : null },
      })) });
      await act(async () => { await h.client.sync(h.target); });
      const turn: HistoryMessage = { id: "attachment-turn", role: "user",
        text: transcriptText, images: [{ id: imageId(0), ...attachment }],
        timestamp: new Date().toISOString() };
      await h.showReplies(claude, [turn]);
      const echoCount = () => h.container.querySelectorAll(".history-outgoing-reply .history-bubble").length;
      const caption = () => h.container.querySelector(".history-image-label")?.textContent;
      if (receipt === "unknown") {
        assert.equal(echoCount(), 1, "an attachment match alone cannot settle the attempt");
        const current = h.snapshot();
        h.server({ ...current, revision: current.revision + 1, items: current.items.map(item => ({
          ...item, state: "submitted", receipt: { ...item.receipt!, outcome: "submitted", code: null, delivery_proof: "transcript_match" },
        })) });
        await act(async () => h.client.sync(h.target));
        await h.showReplies(claude, [turn]);
      }
      const deliveredEcho = echoCount();
      await h.showConversation([turn], historyId);
      const deliveredCaption = caption();

      await h.close();
      h = await fixture(factory, false, claude);
      h.online(false);
      await h.showReplies(claude, []);
      const unloadedEcho = echoCount();
      await h.showReplies(claude, [turn]);
      const reloadedEcho = echoCount();
      await h.showConversation([turn], historyId);
      await t.test("keeps the original image caption after delivery and reload", () => {
        assert.deepEqual([deliveredCaption, caption()], [image.original_name, image.original_name]);
      });
      await t.test("keeps the consumed echo retired through reload", () => {
        assert.deepEqual([deliveredEcho, unloadedEcho, reloadedEcho], [0, 0, 0]);
      });
    } finally { await h.close(); }
  });
}

test("#807 a busy attachment reply waits without Resend", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const path = stored("busy.png"), id = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, `'${path}'`, "unknown", Date.now() - 5000)] });
    await h.client.sync(h.target); await h.showReplies(session, []);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Unknown");
    assert.ok(!button(h, "Resend"), "a busy turn may still deliver the attachment");
  } finally { await h.close(); }
});

for (const turnState of [undefined, null] as const) test(`#807 an attachment with ${turnState} turn state keeps Check`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const path = stored("unknown-state.png"), id = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, `'${path}'`, "unknown", Date.now() - 5000)] });
    await h.client.sync(h.target); await h.showReplies({ ...session, turn_state: turnState }, []);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Unknown");
    assert.ok(button(h, MAIN)); assert.ok(!button(h, "Resend"));
  } finally { await h.close(); }
});

test("an unproven attachment stays unknown after a later turn", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const path = stored("waiting.png"), id = crypto.randomUUID(), createdAt = Date.now() - 60_000;
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, `'${path}'`, "unknown", createdAt)] });
    await h.client.sync(h.target); await h.showReplies(idleSession, []);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Unknown");
    assert.ok(!button(h, "Resend")); assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("#807 ambiguous attachment candidates remain waiting past grace", async () => {
  const claude = { ...idleSession, agent: "claude" as const, provider_resume: { provider: "claude" as const, session_id: "fixture-thread" } };
  const document = { path: stored("notes.txt"), original_name: "Notes.txt" };
  const images = ["first.png", "second.png"].map(name => ({ path: stored(name), original_name: name }));
  const h = await fixture(new IDBFactory(), false, claude);
  try {
    h.keepRows();
    for (const image of images) { await h.client.enqueue(claude, `'${document.path}'\n'${image.path}'`, [document, image]); await h.client.sync(h.target); }
    const queued = h.snapshot();
    h.server({ ...queued, revision: queued.revision + 1, items: queued.items.map((item, index) =>
      sharedItem(item.id, item.text, index === 0 ? "submitted" : "unknown", item.created_at)) });
    await h.client.sync(h.target);
    const turn: HistoryMessage = { id: "ambiguous-turn", role: "user", text: `[Image #1]'${document.path}'`, images: [{ id: imageId(0), ...attachment }], timestamp: new Date(Date.now() + 1000).toISOString() };
    await h.showReplies(claude, [turn]);
    const restore = advanceClock(AFTER_GRACE_MS);
    try { await h.showReplies(claude, [turn]); } finally { restore(); }
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 2);
    assert.ok(!h.container.textContent?.includes("Not delivered"));
    assert.ok(!button(h, "Resend"), "neither candidate can safely be resent");
  } finally { await h.close(); }
});

// #23: Claude can write the user turn before the send is acknowledged, and that turn names no request.
const sendingFiles = { document: { path: stored("notes.txt"), original_name: "Review notes.txt" }, image: { path: stored("chart.png"), original_name: "Review chart.png" } };

for (const [shape, text, files, projected] of [
  ["text", "Check the sample report", [], "Check the sample report"],
  ["image-only", `'${sendingFiles.image.path}'`, [sendingFiles.image], "[Image #1]"],
  ["document-and-image", `'${sendingFiles.document.path}'\n'${sendingFiles.image.path}'`, [sendingFiles.document, sendingFiles.image], `[Image #1]'${sendingFiles.document.path}'`],
] as const) for (const outcome of ["submitted", "refused", "unknown"] as const) {
  test(`#23 a sending Claude ${shape} reply shows once when its turn arrives first, then ${outcome}`, async () => {
    const h = await fixture(new IDBFactory(), false, claudeSession);
    try {
      const id = await h.client.enqueue(claudeSession, text, files);
      await h.client.sync(h.target);
      const settle = async (state: "sending" | typeof outcome) => {
        const current = h.snapshot();
        h.server({ ...current, revision: current.revision + 1, items: current.items.map(item => ({ ...sharedItem(id, text, state, item.created_at), revision: item.revision + 1 })) });
        await act(async () => { await h.client.sync(h.target); }); await h.settle();
      };
      const outgoing = () => h.container.querySelectorAll(".history-outgoing-reply").length;
      await settle("sending"); await h.showReplies(claudeSession, []);
      assert.equal(h.container.querySelector('[role="status"]')?.textContent, "Sending…");
      const shown = h.container.querySelector(".history-bubble")!.textContent!;
      const turn: HistoryMessage = { id: "early-turn", role: "user", text: projected, timestamp: new Date(Date.now() + 1000).toISOString(),
        ...(files.length ? { images: [{ id: imageId(0), ...attachment }] } : {}) };
      await h.showReplies(claudeSession, [turn]);
      assert.equal(outgoing(), 0, "the history turn is the only copy while the reply is sending");
      assert.deepEqual(h.client.state(h.target).submittedProofs ?? {}, {}, "nothing is recorded as delivered");
      await settle(outcome);
      if (outcome === "submitted") assert.equal(outgoing(), 0, "the acknowledgement does not bring the second copy back");
      else {
        assert.equal(outgoing(), 1, "the reply needs the user again");
        assert.equal(h.container.querySelector(".history-bubble")?.textContent, shown, "its text and files are kept");
        assert.deepEqual(replyButtons(h).filter(label => label === "Resend" || label === MAIN || label === "Discard"),
          outcome === "refused" ? ["Discard", "Resend"] : [MAIN, "Discard"]);
      }
    } finally { await h.close(); }
  });
}

for (const [name, others, turns, shown] of [
  ["an older identical turn", [], (at: number) => [early("older", at - 60_000)], ["sending"]],
  ["two matching turns", [], (at: number) => [early("one", at + 1000), early("two", at + 2000)], ["sending"]],
  ["incoming mail with the same text", [], (at: number) => [early("mail", at + 1000, { row_class: "notice" })], ["sending"]],
  ["a turn bound to another request", [], (at: number) => [early("bound", at + 1000, { prompt_request: { request_id: "other-request", session_id: session.id, session_incarnation: "inc-1" } })], ["sending"]],
  ["an identical unknown reply", ["unknown"], (at: number) => [early("one", at + 1000)], ["unknown", "sending"]],
  ["an identical submitted reply that owns the turn", ["submitted"], (at: number) => [early("one", at + 1000)], ["sending"]],
  ["an identical reply still in the queue", ["queued"], (at: number) => [early("one", at + 1000)], ["queued"]],
] as const) test(`#23 ${name} leaves every unmatched Claude reply visible`, async () => {
  const h = await fixture(new IDBFactory(), false, claudeSession);
  try {
    const at = Date.now();
    await h.ownServer({ revision: 3, compose_holds: [], items: [...others, "sending" as const].map(state => sharedItem(crypto.randomUUID(), "Same words", state, at)) });
    await h.client.sync(h.target); await h.showReplies(claudeSession, turns(at));
    assert.deepEqual([...h.container.querySelectorAll(".history-outgoing-reply")].map(row => row.getAttribute("data-status")), shown);
  } finally { await h.close(); }
});

test("#23 an unbound turn does not hide a sending Codex reply", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const at = Date.now();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(crypto.randomUUID(), "Same words", "sending", at)] });
    await h.client.sync(h.target); await h.showReplies(session, [early("one", at + 1000)]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "Codex names the request on its own turn");
  } finally { await h.close(); }
});

test("#784 an opaque Claude attachment turn leaves both plausible replies pending", async () => {
  const claude = { ...session, agent: "claude" as const, provider_resume: { provider: "claude" as const, session_id: "fixture-thread" } };
  const document = { path: stored("notes.txt"), original_name: "Review notes.txt" };
  const images = [{ path: stored("first.png"), original_name: "First chart.png" },
    { path: stored("second.png"), original_name: "Second chart.png" }];
  const h = await fixture(new IDBFactory(), false, claude);
  try {
    h.keepRows();
    for (const image of images) {
      await h.client.enqueue(claude, `'${document.path}'\n'${image.path}'`, [document, image]);
      await h.client.sync(h.target);
    }
    const queued = h.snapshot();
    assert.equal(queued.items.length, 2);
    h.server({ ...queued, revision: queued.revision + 1, items: queued.items.map((item, index) =>
      sharedItem(item.id, item.text, index === 0 ? "submitted" : "unknown", item.created_at)) });
    await h.client.sync(h.target);
    const turn: HistoryMessage = { id: "ambiguous-turn", role: "user", text: `[Image #1]'${document.path}'`,
      images: [{ id: imageId(0), ...attachment }], timestamp: new Date().toISOString() };
    await h.showReplies(claude, [turn]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 2, "the turn cannot identify either pending image");
    await h.showConversation([turn], "fixture-history");
    assert.equal(h.container.querySelector(".history-image-label")?.textContent, "Image");
  } finally { await h.close(); }
});

test("#788 an image without a source cannot inherit a positional filename", async () => {
  assert.equal(await sentNames([{ path: stored("a.png"), original_name: "First.png" }],
    [{ id: imageId(0) }]), "Image");
});

test("#784 a document upload before an image never names the image", async () => {
  assert.equal(await sentNames([{ path: stored("plan.pdf"), original_name: "Plan.pdf" }, { path: stored("chart.png"), original_name: "Chart.png" }],
    [{ id: imageId(0), ...attachment }]), "Chart.png");
});

test("#784 each image takes the sent name at its own position", async () => {
  assert.equal(await sentNames([{ path: stored("a.png"), original_name: "First.png" }, { path: stored("b.png"), original_name: "Second.png" }],
    [{ id: imageId(0), ...attachment }, { id: imageId(1), ...attachment }]), "First.png · Second.png");
});

test("#784 the image's own upload path outranks text order", async () => {
  assert.equal(await sentNames([{ path: stored("a.png"), original_name: "First.png" }, { path: stored("b.png"), original_name: "Second.png" }],
    [{ id: imageId(0), ...attachment, upload_path: stored("b.png") }]), "Second.png");
});

test("#784 a descriptor name outranks the sent name", async () => {
  assert.equal(await sentNames([{ path: stored("a.png"), original_name: "Sent.png" }],
    [{ id: imageId(0), ...attachment, original_name: "Descriptor.png" }]), "Descriptor.png");
});

test("#784 a sent name is found only for the same session and the same stored path", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.client.enqueue(session, `'${stored("a.png")}'`, [{ path: stored("a.png"), original_name: "Sent.png" }]);
    assert.equal(h.client.attachmentName(session, stored("a.png")), "Sent.png");
    assert.equal(h.client.attachmentName({ ...session, id: "another-session" }, stored("a.png")), undefined, "another session");
    assert.equal(h.client.attachmentName(session, `/elsewhere/sessions/${session.id}/attachments/a.png`), undefined, "same basename, different path");
  } finally { await h.close(); }
});

test("#788 sent names expire and cannot cross a session incarnation", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const path = stored("a.png");
    await h.client.enqueue(session, `'${path}'`, [{ path, original_name: "Sent.png" }]);
    assert.equal(h.client.attachmentName(session, path), "Sent.png");
    assert.equal(h.client.attachmentName({ ...session, session_incarnation: "inc-2" }, path), undefined);
    h.client.observe([{ ...session, session_incarnation: "inc-2" }]);
    assert.equal(h.client.attachmentName({ machine: session.machine, id: session.id }, path), undefined);
    h.client.observe([session]);
    const restore = advanceClock(8 * 24 * 60 * 60_000);
    try { assert.equal(h.client.attachmentName(session, path), undefined); } finally { restore(); }
  } finally { await h.close(); }
});

test("#788 migrates stored names and retains standalone history without a live incarnation", async () => {
  const factory = new IDBFactory(), h = await fixture(factory, false);
  let restored: InstanceType<typeof h.module.SharedOutboxClient> | undefined;
  try {
    const path = stored("old.png");
    await h.cacheJournal({ ...h.client.state(h.target), attachmentNames: { [path]: "Older.png" } } as never);
    restored = new h.module.SharedOutboxClient(h.client.namespace, factory);
    await restored.ready;
    assert.equal(restored.attachmentName({ machine: session.machine }, path), "Older.png");
    assert.equal(restored.attachmentName({ ...session, session_incarnation: "inc-2" }, path), undefined);
    assert.equal(typeof restored.state(h.target).attachmentNames?.[path], "object", "stored names migrate to the current format");
  } finally { restored?.close(); await h.close(); }
});

for (const [label, bad] of [["mixed legacy and null", null], ["current and null", null], ["partial object", { name: { unexpected: true }, createdAt: 1 }]] as const) {
  test(`#788 malformed stored names: ${label}`, async t => {
    for (const action of ["lookup", "enqueue", "dismiss"] as const) await t.test(action, async () => {
      const factory = new IDBFactory(), h = await fixture(factory, false);
      let restored: InstanceType<typeof h.module.SharedOutboxClient> | undefined;
      try {
        const validPath = stored("valid.png"), badPath = stored("bad.png"), id = "unknown-reply";
        const valid = label === "mixed legacy and null" ? "Valid.png" : { name: "Valid.png", createdAt: Date.now(), intentId: "other" };
        await h.cacheJournal({ ...h.client.state(h.target),
          snapshot: { revision: 1, compose_holds: [], items: [sharedItem(id, "reply", "unknown", Date.now())] },
          attachmentNames: { [validPath]: valid, [badPath]: bad } } as never);
        h.online(false);
        restored = new h.module.SharedOutboxClient(h.client.namespace, factory);
        await restored.ready;
        assert.equal(restored.attachmentName(session, validPath), "Valid.png");
        if (action === "lookup") assert.equal(restored.attachmentName(session, badPath), undefined);
        if (action === "enqueue") await assert.doesNotReject(restored.enqueue(session, "another reply"));
        if (action === "dismiss") assert.equal(await restored.dismiss(h.target, id), true);
      } finally { restored?.close(); await h.close(); }
    });
  });
}

test("#788 standalone history retains a name when no live incarnation is known", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const path = stored("history.png");
    await h.client.enqueue(session, `'${path}'`, [{ path, original_name: "History.png" }]);
    h.client.observe([]);
    await h.showConversation([{ id: "turn", role: "user", text: "", images: [{ id: imageId(0), upload_path: path, ...attachment }] }], "history", "history");
    assert.equal(h.container.querySelector(".history-image-label")?.textContent, "History.png");
  } finally { await h.close(); }
});

test("#788 dismissing an unknown reply clears its sent name", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const path = stored("a.png");
    const id = await h.client.enqueue(session, `'${path}'`, [{ path, original_name: "Sent.png" }]);
    await h.client.sync(h.target);
    const queued = h.snapshot();
    h.server({ ...queued, revision: queued.revision + 1, items: [sharedItem(id, `'${path}'`, "unknown", Date.now())] });
    await h.client.sync(h.target);
    assert.equal(await h.client.dismiss(h.target, id), true);
    assert.equal(h.client.attachmentName(session, path), undefined);
  } finally { await h.close(); }
});

test("#802 standalone History resolves the sent image name from its stored upload path", async () => {
  const h = await fixture(new IDBFactory(), false);
  const path = stored("chart.png"), originalName = "Review chart.png";
  try {
    await h.client.enqueue(session, `'${path}'`, [{ path, original_name: originalName }]);
    const turn: HistoryMessage = { id: "stored-turn", role: "user", text: "Review the uploaded chart.",
      images: [{ id: imageId(0), ...attachment, upload_path: path }] };
    const captions = [];
    for (const historyId of [session.id, "fixture-history"]) {
      await h.showConversation([turn], historyId, "history");
      captions.push(h.container.querySelector(".history-image-label")?.textContent);
    }
    assert.deepEqual(captions, [originalName, originalName]);
  } finally { await h.close(); }
});

test("#784 the sent-name map keeps the 64 newest names", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const files = Array.from({ length: 65 }, (_, i) => ({ path: stored(`n${i}.png`), original_name: `Name ${i}.png` }));
    await h.client.enqueue(session, files.map(file => `'${file.path}'`).join("\n"), files);
    assert.equal(h.client.attachmentName(session, files[0]!.path), undefined, "the oldest name is dropped");
    assert.equal(h.client.attachmentName(session, files[1]!.path), "Name 1.png");
    assert.equal(h.client.attachmentName(session, files[64]!.path), "Name 64.png");
  } finally { await h.close(); }
});

test("#785 the page budget renews after each search ends, so many replies in one pane are all retired", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const base = Date.now() - 3_600_000, replies = Array.from({ length: 13 }, (_, index) => ({ id: crypto.randomUUID(), text: `consumed reply ${index}`, at: base + index * 60_000 }));
    const items = replies.map(reply => sharedItem(reply.id, reply.text, "submitted", reply.at));
    // Each proving page holds only its own turn, so no page reaches before the reply it proves.
    replies.forEach((reply, index) => h.historyPages.set(`p${index}`, { messages: [consumed785(reply.at, reply.text)] }));
    const window = window785(base + 13 * 60_000);
    for (const [index] of replies.entries()) {
      await h.ownServer({ revision: 3 + index, compose_holds: [], items: items.slice(0, index + 1) });
      await h.client.sync(h.target);
      await h.showReplies(claudeSession, window, { ...older785, cursor: `p${index}` });
      // Under load the retire pipeline (read resolve -> render -> journal commit -> re-render)
      // can lag behind the reads, so wait on the observable retire state instead of a
      // wall-clock quiet window; the deadline only bounds a broken pipeline, the assertion
      // below still reports the failure.
      const retireDeadline = performance.now() + 30_000;
      while (h.container.querySelectorAll(".history-outgoing-reply").length !== 0 && performance.now() < retireDeadline) {
        await h.settle();
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0, `reply ${index} is retired`);
    }
    // Under load a search's read can still be recorded after the loop body finished, so
    // wait for every search's read to be recorded before counting them; the deadline only
    // bounds a broken pipeline, the assertion below still reports the failure.
    const readDeadline = performance.now() + 30_000;
    while (h.historyReads.length < replies.length && performance.now() < readDeadline) {
      await h.settle();
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(h.historyReads.length, 13, "one read proves each reply");
  } finally { await h.close(); }
});
