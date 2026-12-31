import { strict as assert } from "node:assert";
import { test } from "node:test";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { act } from "react";
import type { SharedOutboxItem } from "@agent-console/shared/shared-outbox";
import type { HistoryMessage } from "../src/types.ts";
import { makeSession } from "./support/fixtures.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { closeReplyMenu, longPressReply, openReplyMenu, replyMenuItem, replyMenuItems } from "./support/replyMenu.ts";
import { session, fixture, sharedItem, shellAgy, idleSession, outboxButton as button, early } from "./support/sharedOutboxClient.ts";

// #990: Claude Code runs a "! cmd" reply as a shell escape and records the
// command as a shell_command input row, never as the typed reply text.
const shellClaude = { ...session, agent: "claude", provider_resume: { provider: "claude" as const, session_id: "fixture-thread" } };

const shellInput = (id: string, command: string, at: number): HistoryMessage => ({ id, role: "user", text: command,
  row_class: "shell_command", shell_command: { phase: "input", command }, timestamp: new Date(at).toISOString() });

const shellOutput = (id: string, stdout: string, at: number): HistoryMessage => ({ id, role: "user", text: "",
  row_class: "shell_command", shell_command: { phase: "output", stdout, stderr: "", truncated: false }, timestamp: new Date(at).toISOString() });

for (const phase of ["idle", "working"] as const) {
  test(`a Codex shell reply typed while ${phase} stays in the composer and is not sent`, async () => {
    const h = await fixture(new IDBFactory(), true, phase === "working" ? session : idleSession);
    try {
      await h.send("! echo hello");
      assert.deepEqual(h.admissions, []);
      assert.ok(h.requests.every(method => method === "GET"));
      assert.equal(h.client.state(h.target).admissions.length, 0);
      assert.equal(h.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to session"]')!.value, "! echo hello");
      assert.match(h.container.querySelector("[role=alert]")?.textContent ?? "", /shell commands.*terminal view/i);
    } finally { await h.close(); }
  });
}

// Provisional #991 fixture: the daemon projects one Codex user_shell execution
// as adjacent input and output rows, with the combined stream in stdout.
for (const phase of ["idle", "working"] as const) {
  test(`Codex shell reply sent while ${phase} hands over to one command block`, async () => {
    const active = phase === "working" ? session : idleSession;
    const h = await fixture(new IDBFactory(), false, active);
    try {
      // An earlier version submitted this reply. The composer now refuses it.
      const id = crypto.randomUUID(), created_at = Date.now();
      await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "! echo hello", "submitted", created_at)] });
      await act(async () => { await h.client.sync(h.target); });
      const prior: HistoryMessage[] = phase === "working"
        ? [{ id: "turn", role: "assistant", text: "Working", timestamp: new Date(created_at).toISOString() }] : [];
      await h.showReplies(active, prior);
      assert.equal(h.container.querySelectorAll('.history-outgoing-reply[data-status="submitted"]').length, 1);
      const at = created_at + (phase === "working" ? 60_000 : 100);
      const rows = [...prior, shellInput("input", "echo hello", at), shellOutput("output", "hello\n", at)];
      await h.showReplies(active, rows);
      assertNoElement(h.container, ".history-outgoing-reply", "the execution replaces the Sent echo");
      assert.deepEqual(Object.keys(h.client.state(h.target).submittedProofs ?? {}), [id]);
      await h.showConversation(rows);
      const blocks = h.container.querySelectorAll('article[aria-label="Shell command"]');
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0]!.querySelector(".shell-command-input")?.textContent, "echo hello");
      assert.equal(blocks[0]!.querySelector(".shell-command-stdout")?.textContent, "hello\n");
      assert.equal(h.admissions.length, 0);
    } finally { await h.close(); }
  });
}

test("#990 an idle shell-escape reply is delivered by its shell command row only", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), ordinary = crypto.randomUUID(), createdAt = Date.now();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "! echo hello", "submitted", createdAt),
      sharedItem(ordinary, "echo hello", "submitted", createdAt)] });
    await h.client.sync(h.target);
    const sent = () => [...h.container.querySelectorAll(".history-outgoing-reply")].map(row => row.textContent ?? "");
    await h.showReplies(shellClaude, [shellOutput("output-only", "hello\n", createdAt + 900)]);
    assert.equal(sent().length, 2, "output alone proves nothing");
    await h.showReplies(shellClaude, [shellInput("other-command", "echo bye", createdAt + 800)]);
    assert.equal(sent().length, 2, "another command proves nothing");
    await h.showReplies(shellClaude, [shellInput("input", "echo hello", createdAt + 800), shellOutput("output", "hello\n", createdAt + 900)]);
    assert.equal(sent().length, 1, "the command row delivers the shell-escape reply");
    assert.ok(sent()[0]!.includes("echo hello") && !sent()[0]!.includes("!"), "a command row cannot deliver an ordinary reply");
    assert.deepEqual(Object.keys(h.client.state(h.target).submittedProofs ?? {}), [id]);
    assert.ok(h.requests.every(method => method === "GET"), "nothing is sent again");
  } finally { await h.close(); }
});

for (const [state, code, reason] of [
  ["refused", "agy-shell-wait-timeout", /stayed busy, so the command did not run/],
  ["unknown", "structured-prompt-outcome-unknown", /The command may have run\. Salon will not run it again\./],
] as const) test(`an input row does not prove an Antigravity shell reply that is ${state}`, async () => {
  const h = await fixture(new IDBFactory(), false, shellAgy);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 1000;
    await h.ownServer({ revision: 3, compose_holds: [], items: [{ ...sharedItem(id, "! echo hello", state, createdAt), error_code: code }] });
    await h.client.sync(h.target);
    await h.showReplies(shellAgy, [shellInput("input", "echo hello", createdAt + 100)], { machine: session.machine, historyId: "agy-history", cursor: "older" });
    const reply = h.container.querySelector(".history-outgoing-reply")!;
    assert.match(reply.textContent ?? "", /! echo hello/);
    assert.match(reply.textContent ?? "", reason);
    assert.deepEqual([...reply.querySelectorAll("button")].map(button => button.textContent), state === "refused" ? ["Discard", "Resend"] : ["Check", "Discard"]);
    assert.deepEqual(h.client.state(h.target).submittedProofs ?? {}, {});
    assert.deepEqual(h.historyReads, [], "no older page can prove the reply");
    assert.ok(h.requests.every(method => method === "GET"), "delivery is not confirmed from the transcript");
  } finally { await h.close(); }
});

// Codex runs the command itself, so only the edge's receipt says whether it was accepted (#991).
const CODEX_SHELL = { capabilities: ["codex_shell_v1"] };

test("the composer rechecks a late Codex shell capability before refusing", async () => {
  const h = await fixture();
  try {
    h.listSession({ ...session, ...CODEX_SHELL });
    await h.writeDraft("! echo hello");
    assert.match(h.container.querySelector(".conversation-composer")!.textContent,
      /outside the Codex sandbox with full access, even if the session is read-only/);
    assert.equal(h.admissions.length, 0);
    await h.send();
    assert.deepEqual(h.admissions.map(item => item.text), ["! echo hello"]);
  } finally { await h.close(); }
});

for (const phase of ["idle", "working"] as const) {
  test(`a capable Codex session runs a shell reply sent while ${phase} as one command block`, async () => {
    const active = { ...(phase === "working" ? session : idleSession), ...CODEX_SHELL };
    const h = await fixture(new IDBFactory(), true, active);
    try {
      await h.send("!echo hello"); await h.settle();
      assert.deepEqual(h.admissions.map(item => item.text), ["! echo hello"]);
      assert.equal(h.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to session"]')!.value, "");
      const at = Date.now();
      const sent = sharedItem(h.admissions[0]!.id, "! echo hello", "submitted", at);
      await h.ownServer({ revision: 3, compose_holds: [], items: [{ ...sent, state: "command_dispatched", receipt: { ...sent.receipt!, outcome: "command_dispatched" } }] });
      await act(async () => { await h.client.sync(h.target); });
      const rows = [shellInput("input", "echo hello", at + 100), shellOutput("output", "hello\n", at + 200)];
      await h.showReplies(active, rows);
      assertNoElement(h.container, ".history-outgoing-reply", "the receipt ends the outgoing bubble");
      await h.showConversation(rows);
      const blocks = [...h.container.querySelectorAll('article[aria-label="Shell command"]')];
      assert.deepEqual(blocks.map(block => [block.querySelector(".shell-command-input")?.textContent,
        block.querySelector(".shell-command-stdout")?.textContent]), [["echo hello", "hello\n"]]);
    } finally { await h.close(); }
  });
}

test("the Codex journal refuses a shell command that is blank, has attachments or lacks the capability", async () => {
  const capable = { ...session, ...CODEX_SHELL };
  const h = await fixture(new IDBFactory(), false, capable);
  try {
    const path = `/state/sessions/${session.id}/attachments/note.txt`;
    // The composer puts attachment paths before the typed text.
    const attached = `'${path}'\n! echo hello`;
    await assert.rejects(h.client.enqueue(capable, "!  "), /empty or too long/i);
    await assert.rejects(h.client.enqueue(capable, attached, [{ path }]), /remove attachments/i);
    await assert.rejects(h.client.enqueue(session, attached, [{ path }]), /terminal view/i);
    await assert.rejects(h.client.enqueue({ ...session, capabilities: ["agy_shell_v1"] }, "! echo hello"), /terminal view/i);
    assert.equal(h.client.state(h.target).admissions.length, 0);
    assert.deepEqual(h.admissions, []);
  } finally { await h.close(); }
});

for (const [state, code, reason] of [
  ["refused", "codex-shell-unsupported", /cannot run a shell command.*terminal view/],
  ["refused", "codex-shell-unavailable", /session was not ready, so the command did not run/],
  ["refused", "codex-shell-input-blocked", /not accepting input, so the command did not run/],
  ["refused", "codex-shell-rejected", /Codex refused the command, so it did not run/],
  ["unknown", "structured-prompt-outcome-unknown", /The command may have run\. Salon will not run it again\./],
] as const) test(`a Codex shell reply that ends with ${code} says why and keeps its text`, async () => {
  const active = { ...session, ...CODEX_SHELL };
  const h = await fixture(new IDBFactory(), false, active);
  try {
    const at = Date.now() - 1000;
    await h.ownServer({ revision: 3, compose_holds: [], items: [{ ...sharedItem("shell", "! echo hello", state, at), error_code: code }] });
    await h.client.sync(h.target);
    // The same command typed in the terminal view proves nothing about this reply.
    await h.showReplies(active, [shellInput("input", "echo hello", at + 100)]);
    const reply = h.container.querySelector(".history-outgoing-reply")!;
    assert.match(reply.textContent ?? "", /! echo hello/);
    assert.match(reply.textContent ?? "", reason);
    assert.deepEqual([...reply.querySelectorAll("button")].map(button => button.textContent), state === "refused" ? ["Discard", "Resend"] : ["Check", "Discard"]);
  } finally { await h.close(); }
});

test("#990 a plain turn with the command text does not deliver a shell-escape reply", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "!echo hello", "submitted", createdAt)] });
    await h.client.sync(h.target);
    await h.showReplies(shellClaude, [{ id: "plain", role: "user", text: "echo hello", timestamp: new Date(createdAt + 800).toISOString() }]);
    assert.equal(h.container.querySelectorAll('.history-outgoing-reply[data-status="submitted"]').length, 1, "a plain turn proves nothing");
    await h.showReplies(shellClaude, [shellInput("input", "echo hello", createdAt + 1000)]);
    assertNoElement(h.container, ".history-outgoing-reply", "a reply typed without a space after ! matches too");
  } finally { await h.close(); }
});

test("#990 a shell-escape reply queued behind a running turn is delivered once the command runs", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 300_000;
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "! echo hello", "submitted", createdAt)] });
    await h.client.sync(h.target);
    const running: HistoryMessage[] = [{ id: "turn", role: "assistant", text: "Still working", timestamp: new Date(createdAt + 60_000).toISOString() }];
    await h.showReplies(shellClaude, running);
    assert.equal(h.container.querySelectorAll('.history-outgoing-reply[data-status="submitted"]').length, 1, "the queued reply stays Sent while the turn runs");
    await h.showReplies(shellClaude, [...running, shellInput("input", "echo hello", createdAt + 240_000), shellOutput("output", "hello\n", createdAt + 240_100)]);
    assertNoElement(h.container, ".history-outgoing-reply", "the command row after the turn delivers it");
  } finally { await h.close(); }
});

test("#990 shell-escape proof keeps the timing bounds of other replies", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const at = Date.now() - 3_600_000, early = crypto.randomUUID(), late = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [
      sharedItem(early, "! ls", "submitted", at),
      { ...sharedItem(late, "! pwd", "refused", at), error_code: "composer-unobservable" },
    ] });
    await h.client.sync(h.target);
    await h.showReplies(shellClaude, [shellInput("before", "ls", at - 60_000), shellInput("after-window", "pwd", at + 3_000_000)]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 2, "a command before the attempt or after the window proves nothing");
    await h.showReplies(shellClaude, [shellInput("before", "ls", at - 60_000), shellInput("within-window", "pwd", at + 60_000)]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 2, "a shell row cannot override a refusal");
  } finally { await h.close(); }
});

// #110: a reply sent mid-turn is recorded by Claude Code as a queued_command
// attachment, stamped by the provider host; it can precede the edge's admission
// time for the same reply.

test("a matching unbound turn does not override a refusal", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now(), sent = "reply delivered mid-turn";
    const refused = { ...sharedItem(id, sent, "refused", createdAt), error_code: "composer-unobservable" };
    await h.ownServer({ revision: 3, compose_holds: [], items: [refused] });
    await h.client.sync(h.target);
    const buttons = () => [...h.container.querySelectorAll("button")].map(button => button.textContent);
    await h.showReplies(session, []);
    assert.ok(buttons().includes("Resend"), "a genuine refusal allows resend");
    await h.showReplies(session, [{ id: "other-turn", role: "user", text: "a different reply", timestamp: new Date(createdAt + 1000).toISOString() }]);
    assert.ok(buttons().includes("Resend"), "unrelated history proves nothing");
    const turn: HistoryMessage = { id: "delivered-turn", role: "user", text: sent, timestamp: new Date(createdAt + 1000).toISOString() };
    await h.showReplies(session, [turn]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "an unbound turn cannot disprove refusal");
    assert.ok(!h.container.textContent?.includes("This message was not sent."));
    await h.showReplies(session, []);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "the refusal survives a history reload");
    assert.ok(h.requests.every(method => method === "GET"), "nothing is sent again");
  } finally { await h.close(); }
});

test("coalesced attempts reconcile durably while a separate refusal remains", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false);
  try {
    const at = Date.now(), first = crypto.randomUUID(), second = crypto.randomUUID(), refusal = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [
      sharedItem(first, "first reply", "submitted", at),
      sharedItem(second, "second reply", "submitted", at + 100),
      sharedItem(refusal, "first reply", "refused", at + 200),
    ] });
    await h.client.sync(h.target);
    const turn: HistoryMessage = { id: "joined-turn", role: "user", text: "first reply second reply", timestamp: new Date(at + 1000).toISOString() };
    await h.showReplies(session, [turn]);
    assert.equal(h.container.querySelectorAll('.history-outgoing-reply .history-bubble').length, 1, "only the genuine refusal retains a bubble");
    assert.ok(h.container.textContent?.includes("Not delivered"));
    assert.equal(h.admissions.length, 0, "reconciliation sends no new reply");
    await h.close();
    h = await fixture(factory, false);
    h.online(false);
    await h.client.ready;
    await h.showReplies(session, []);
    assert.equal(h.container.querySelectorAll('.history-outgoing-reply .history-bubble').length, 1, "the transcript handover survives remount");
    assert.ok(h.container.textContent?.includes("Not delivered"));
    assert.equal(h.admissions.length, 0, "remount sends no new reply");
  } finally { await h.close(); }
});

test("a coalesced turn cannot use an attempt outside its proof window", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const at = Date.now();
    await h.ownServer({ revision: 3, compose_holds: [], items: [
      sharedItem(crypto.randomUUID(), "older reply", "refused", at - 700_000),
      sharedItem(crypto.randomUUID(), "recent reply", "unknown", at),
    ] });
    await h.client.sync(h.target);
    await h.showReplies(session, [{ id: "joined", role: "user", text: "older reply recent reply", timestamp: new Date(at + 1000).toISOString() }]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 2, "an expired piece cannot prove the turn");
  } finally { await h.close(); }
});

test("#181 the same text sent twice keeps Resend on the refusal even with two matching turns", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const delivered = crypto.randomUUID(), refused = crypto.randomUUID(), createdAt = Date.now(), sent = "same reply text";
    await h.ownServer({ revision: 3, compose_holds: [], items: [
      { ...sharedItem(refused, sent, "refused", createdAt + 500), error_code: "composer-unobservable" },
      sharedItem(delivered, sent, "submitted", createdAt),
    ] });
    await h.client.sync(h.target);
    const first: HistoryMessage = { id: "first-turn", role: "user", text: sent, timestamp: new Date(createdAt + 100).toISOString() };
    await h.showReplies(session, [first]);
    assert.equal(h.container.querySelectorAll('.history-outgoing-reply[data-status="refused"]').length, 1, "one turn proves one row");
    assert.equal(h.container.querySelectorAll('.history-outgoing-reply[data-status="submitted"]').length, 0, "the delivered row owns that turn");
    assert.ok([...h.container.querySelectorAll("button")].some(button => button.textContent === "Resend"));
    await h.showReplies(session, [first, { id: "second-turn", role: "user", text: sent, timestamp: new Date(createdAt + 1000).toISOString() }]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "a second turn cannot override the receipt");
  } finally { await h.close(); }
});

test("#181 a turn outside the attempt window does not prove a refused row", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 3_600_000, sent = "repeated much later";
    await h.ownServer({ revision: 3, compose_holds: [], items: [{ ...sharedItem(id, sent, "refused", createdAt), error_code: "composer-unobservable" }] });
    await h.client.sync(h.target);
    await h.showReplies(session, [{ id: "later-turn", role: "user", text: sent, timestamp: new Date(createdAt + 3_000_000).toISOString() }]);
    assert.ok([...h.container.querySelectorAll("button")].some(button => button.textContent === "Resend"));
  } finally { await h.close(); }
});

test("#181 a reply saved before the client went inactive resolves, so the composer cannot make a second intent", async () => {
  const h = await fixture(new IDBFactory(), false);
  const storage = await h.ssr.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
  const put = IDBObjectStore.prototype.put;
  try {
    // The account or connection changes while the journal write commits, after
    // the transaction's last active check.
    IDBObjectStore.prototype.put = function (...args) {
      IDBObjectStore.prototype.put = put; storage.setPrincipalStorageNamespace("bob");
      return put.apply(this, args);
    };
    const id = await h.client.enqueue(session, "saved while the connection changed");
    storage.setPrincipalStorageNamespace("alice");
    await h.client.sync(h.target); await h.client.sync(h.target);
    assert.deepEqual(h.admissions.map(item => item.id), [id], "the durable intent uploads once under its own id");
  } finally { IDBObjectStore.prototype.put = put; storage.setPrincipalStorageNamespace("alice"); await h.close(); }
});

test("#181 a failed-turn resend saved while inactive stays pending before any reload", async () => {
  const h = await fixture(new IDBFactory(), false);
  const storage = await h.ssr.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
  const put = IDBObjectStore.prototype.put;
  try {
    // The dashboard keeps the client started, so returning to it waits for the
    // poll interval instead of ticking at once.
    const stop = h.client.start();
    h.online(false); await h.showFailedComposer();
    const resend = () => [...h.container.querySelectorAll("button")].find(button => button.textContent === "Resend");
    IDBObjectStore.prototype.put = function (...args) {
      IDBObjectStore.prototype.put = put; storage.setPrincipalStorageNamespace("bob");
      return put.apply(this, args);
    };
    await act(async () => resend()!.click()); await h.settle();
    storage.setPrincipalStorageNamespace("alice");
    await h.showFailedComposer();
    assert.ok(!resend(), "the same principal sees the durable intent before its next reload");
    assert.equal(h.client.state(h.target).admissions.length, 1);
    assert.ok(!h.requests.includes("PUT"), "an inactive client uploads nothing");
    stop();
  } finally { IDBObjectStore.prototype.put = put; storage.setPrincipalStorageNamespace("alice"); await h.close(); }
});

test("an unbound matching turn cannot settle an unknown reply", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now(), sent = "reply whose acknowledgement timed out";
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, sent, "unknown", createdAt)] });
    await h.client.sync(h.target);
    await h.showReplies(session, [{ id: "late-turn", role: "user", text: sent, timestamp: new Date(createdAt + 1000).toISOString() }]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply .history-bubble").length, 1, "an uncertain reply retains its text");
    assert.equal(h.admissions.length, 0, "nothing is sent again");
    assert.deepEqual(h.requests.filter(method => method !== "GET"), [], "the client cannot manufacture confirmation");
  } finally { await h.close(); }
});

test("#110 a mid-turn reply's transcript turn stamped before its admission clears the pending bubble", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), sent = "typed first\nthen a paste";
    const createdAt = Date.now();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, sent, "submitted", createdAt)] });
    await h.client.sync(h.target);
    await h.showReplies(session, []);
    assert.ok(h.container.textContent?.includes("then a paste"), "the echo shows until the transcript has the turn");
    const turn: HistoryMessage = { id: "queued-turn", role: "user", timestamp: new Date(createdAt - 150).toISOString(),
      text: '\n\ntyped first\n<pasted_content id="a1b2">\nthen a paste\n</pasted_content id="a1b2">\n' };
    await h.showReplies(session, [turn]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0, "the transcript turn took over the bubble");
    assert.ok(h.requests.every(method => method === "GET"), "nothing is sent again");
  } finally { await h.close(); }
});

test("every shared reply can be copied and only an unknown reply can be dismissed locally", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false);
  try {
    const stuck = crypto.randomUUID(), uncertain = crypto.randomUUID();
    const items = [
      sharedItem(stuck, "submitted reply", "submitted", Date.now()),
      sharedItem(uncertain, "uncertain reply", "unknown", Date.now()),
      sharedItem(crypto.randomUUID(), "refused reply", "refused", Date.now()),
      sharedItem(crypto.randomUUID(), "queued reply", "queued", Date.now()),
      sharedItem(crypto.randomUUID(), "claimed reply", "sending", Date.now()),
    ];
    await h.ownServer({ revision: 5, compose_holds: [], items });
    await h.client.sync(h.target);
    await h.showReplies(session, []);
    const mutations = () => h.requests.filter(method => method !== "GET").length;
    const before = mutations();
    for (const item of items) {
      await openReplyMenu(h.container, item.text);
      assert.deepEqual(replyMenuItems().map(action => action.textContent),
        item.state === "unknown" ? ["Copy text", "Dismiss reply"] : ["Copy text"], item.state);
      await closeReplyMenu(h.container);
    }
    await openReplyMenu(h.container, "submitted reply", "keyboard");
    assert.equal(replyMenuItem("Copy text")?.textContent, "Copy text", "the menu key opens a submitted reply menu");
    await closeReplyMenu(h.container);
    await longPressReply(h.container, "submitted reply", 550, 40);
    assert.equal(replyMenuItems().length, 0, "moving a touch leaves the menu closed");
    await longPressReply(h.container, "submitted reply", 550);
    assert.equal(replyMenuItem("Copy text")?.textContent, "Copy text", "a long press opens a submitted reply menu");
    await closeReplyMenu(h.container);
    await act(async () => {
      assert.equal(await h.client.dismiss(h.target, stuck), false, "the client rejects dismissal of a submitted reply");
    });
    await openReplyMenu(h.container, "uncertain reply");
    await act(async () => replyMenuItem("Dismiss reply")!.click()); await h.settle();
    assert.ok(h.container.textContent?.includes("submitted reply") && !h.container.textContent?.includes("uncertain reply"));
    assert.ok(h.container.textContent?.includes("refused reply") && h.container.textContent?.includes("queued reply"));
    assert.equal(mutations(), before, "dismissing sends, cancels and edits nothing on the server");
    assert.equal(h.snapshot().items.length, items.length, "the server rows are untouched");
    await h.close(); h = await fixture(factory, false); h.online(false); await h.client.ready;
    await h.showReplies(session, []);
    assert.ok(!h.container.textContent?.includes("uncertain reply"), "the dismissal survives a restart");
    assert.ok(h.container.textContent?.includes("submitted reply"), "a submitted reply still awaits transcript proof after restart");
    assert.ok(h.container.textContent?.includes("queued reply"));
  } finally { await h.close(); }
});

test("Copy text preserves source markdown and reports clipboard success, refusal and unavailability", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const source = "  **Sample**  \n\n- [check](https://example.com)\n`literal`  ";
    await h.ownServer({ revision: 2, compose_holds: [], items: [
      sharedItem(crypto.randomUUID(), source, "submitted", Date.now()),
    ] });
    await h.client.sync(h.target);
    await h.showReplies();
    const writes: string[] = [];
    const clipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { configurable: true, value });
    const copy = async () => {
      await openReplyMenu(h.container, "Sample");
      const action = replyMenuItem("Copy text");
      assert.ok(action, "the bubble offers Copy text");
      // A pointer activation can blur the focused action before the click arrives.
      await act(async () => { action.focus(); action.blur(); });
      assert.ok(replyMenuItem("Copy text"), "a blur without a next focus target keeps the action available");
      await act(async () => action.click()); await h.settle();
    };
    clipboard({ async writeText(text: string) { writes.push(text); } });
    await copy();
    assert.deepEqual(writes, [source]);
    assert.equal(replyMenuItems().length, 0);
    assert.match(h.container.textContent ?? "", /Reply text copied/);
    clipboard({ async writeText() { throw new DOMException("Denied", "NotAllowedError"); } });
    await copy();
    assert.match(h.container.querySelector('[role="alert"]')?.textContent ?? "", /clipboard access was refused/i);
    clipboard(undefined);
    await copy();
    assert.match(h.container.querySelector('[role="alert"]')?.textContent ?? "", /clipboard is unavailable/i);
  } finally { await h.close(); }
});

test("composer uploads retain original names and local previews through admission and refusal", async () => {
  const factory = new IDBFactory(), h = await fixture(factory);
  const created: string[] = [], revoked: string[] = [];
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  URL.createObjectURL = blob => { assert.equal(blob.type, "image/png"); const url = create(blob); created.push(url); return url; };
  URL.revokeObjectURL = url => { revoked.push(url); revoke(url); };
  let restored: InstanceType<typeof h.module.SharedOutboxClient> | undefined;
  try {
    await h.attach(new File([new Uint8Array([1, 2, 3])], "Design draft.png", { type: "image/png" }));
    assert.equal(h.editor().value, "");
    assert.ok(h.container.querySelector('[aria-label="Remove Design draft.png"]'));
    await h.send("");
    await h.client.sync(h.target); await h.client.sync(h.target);
    await h.showReplies();
    assert.equal(h.container.querySelector(".attachment-chip")?.textContent, "Design draft.png");
    assert.match(h.container.querySelector(".outgoing-attachment-preview")?.getAttribute("src") ?? "", /^blob:/);
    assert.equal(h.admissions.length, 1);
    assert.equal(h.admissions[0]?.text, "'/fixture/sessions/shared-reply/attachments/stored.png'");
    const writes: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async writeText(text: string) { writes.push(text); },
    } });
    await openReplyMenu(h.container, "Design draft.png");
    const copy = replyMenuItem("Copy text");
    assert.ok(copy);
    await act(async () => copy.click()); await h.settle();
    assert.deepEqual(writes, ["Design draft.png"], "copy uses the composer attachment name");

    const queued = h.snapshot();
    h.server({ ...queued, revision: queued.revision + 1, items: queued.items.map(item => ({ ...item, state: "refused", error_code: "busy" })) });
    await act(async () => { await h.client.sync(h.target); }); await h.showReplies();
    assert.equal(h.container.querySelector(".attachment-chip")?.textContent, "Design draft.png");
    restored = new h.module.SharedOutboxClient(h.client.namespace, factory); await restored.ready;
    const metadata = restored.state(h.target).attachments?.[h.admissions[0]!.id];
    assert.equal(metadata?.[0]?.original_name, "Design draft.png");
    assert.equal(metadata?.[0]?.preview?.size, 3);
    assert.equal(metadata?.[0]?.bytes, 3, "upload size remains available to local file cards");
    const item = h.snapshot().items[0]!;
    await act(async () => { await h.client.actOnRefused(session, h.target, item, "retry_refused"); }); await h.showReplies();
    assert.ok(h.container.querySelector(".outgoing-attachment-preview"));
    const snapshot = h.snapshot();
    h.server({ ...snapshot, revision: snapshot.revision + 1, items: snapshot.items.map(item => ({ ...item, state: "submitted", error_code: null, request_id: item.id,
      receipt: { request_id: item.id, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null } })) });
    await h.settle();
    await act(async () => { await h.client.sync(h.target); await h.client.sync(h.target); });
    const delivered: HistoryMessage[] = [{ id: "delivered-image", role: "user", text: "", images: [{ id: "a".repeat(16) + ".0.0." + "b".repeat(32) }], timestamp: new Date(Date.now() + 1000).toISOString() }];
    await h.showReplies(session, delivered);
    assertNoElement(h.container, ".outgoing-attachment-preview", "history proof removes local preview");
    assert.equal(h.client.state(h.target).attachments?.[item.id], undefined);
    assert.deepEqual(revoked.sort(), created.sort(), "all local URLs are released after delivery");
  } finally { restored?.close(); await h.close(); URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

for (const removal of ["dismiss", "evict"] as const) test(`local attachment metadata and URLs are released on ${removal}`, async () => {
  const h = await fixture(new IDBFactory(), false);
  const path = "/fixture/sessions/shared-reply/attachments/stored.png";
  const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  const created: string[] = [], revoked: string[] = [];
  URL.createObjectURL = blob => { const url = create(blob); created.push(url); return url; };
  URL.revokeObjectURL = url => { revoked.push(url); revoke(url); };
  try {
    const id = await h.client.enqueue(session, `'${path}'`, [{ path, original_name: "Draft.png", preview: new Blob(["image"], { type: "image/png" }) },
      { path: "/fixture/sessions/shared-reply/attachments/removed.png", original_name: "Removed.png" }]);
    await h.client.sync(h.target); await h.client.sync(h.target);
    assert.equal(h.client.state(h.target).attachments?.[id]?.length, 1, "removed paths are not retained");
    await h.showReplies(); assert.ok(h.container.querySelector(".outgoing-attachment-preview"));
    const snapshot = h.snapshot();
    if (removal === "dismiss") {
      h.server({ ...snapshot, revision: snapshot.revision + 1,
        items: snapshot.items.map(item => sharedItem(item.id, item.text, "unknown", item.created_at)) });
      await act(async () => { await h.client.sync(h.target); await h.client.sync(h.target); await h.client.dismiss(h.target, id); });
    } else {
      h.server({ ...snapshot, revision: snapshot.revision + 1, items: [] });
      await act(async () => { await h.client.sync(h.target); await h.client.sync(h.target); });
    }
    await h.showReplies();
    assert.equal(h.client.state(h.target).attachments?.[id], undefined);
    assertNoElement(h.container, ".outgoing-attachment-preview");
    assert.deepEqual(revoked.sort(), created.sort());
  } finally { await h.close(); URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

test("#333 the current view refreshes cached previous-incarnation rows and hides shared cancellation", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false);
  const replacement = { ...session, session_incarnation: "inc-2" };
  try {
    const id = crypto.randomUUID(), text = "Earlier queued reply";
    await h.ownServer({ revision: 1, compose_holds: [], items: [sharedItem(id, text, "queued", Date.now())] });
    await h.client.sync(h.target); h.online(false);
    await h.showReplies(replacement);
    assert.ok(h.container.textContent?.includes(text), "the cached row is initially visible");
    const transport = globalThis.fetch;
    globalThis.fetch = async (input, init) => new URL(String(input), "http://localhost").searchParams.get("expected_session_incarnation") === replacement.session_incarnation
      ? Response.json({ ok: true, data: { revision: 0, items: [], compose_holds: [] } }) : transport(input, init);
    const snapshot = h.snapshot();
    h.server({ ...snapshot, revision: 2, items: snapshot.items.map(item => ({ ...item, state: "cancelled", error_code: "outbox-session-changed" })) });
    const view = h.container.ownerDocument.defaultView!;
    await act(async () => { h.online(true); view.dispatchEvent(new view.Event("focus")); }); await h.settle();
    assert.equal(h.client.state(h.target).snapshot.items[0]?.state, "cancelled", "refresh reads the old target as well as the current one");
    assertNoElement(h.container, ".history-outgoing-reply", "shared cancellation removes the cached echo without a device action");
    assert.ok(h.requests.every(method => method === "GET"), "refresh sends or mutates nothing");
    await h.close(); h = await fixture(factory, false); h.online(false); await h.client.ready;
    await h.showReplies(replacement);
    assertNoElement(h.container, ".history-outgoing-reply", "the cancellation stays hidden across reload");
  } finally { await h.close(); }
});

test("shared multi-row composer refusal names recovery", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const requestId = crypto.randomUUID();
    await h.ownServer({ revision: 2, compose_holds: [], items: [{
      id: "multi-row", text: "kept reply", state: "refused", revision: 2,
      session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: requestId,
      edit_hold: null, error_code: "composer-unobservable",
      receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1",
        outcome: "refused", code: "composer-unobservable", observation: "region-not-single-row" },
    }] });
    await h.client.sync(h.target); await h.showReplies();
    assert.equal(h.container.querySelector('[role="alert"]')?.textContent, "Not delivered: Terminal has a multi-line draft. Send or clear it in the terminal, then resend.");
  } finally { await h.close(); }
});

for (const shape of ["text", "image", "mixed"] as const) for (const order of ["history-first", "outbox-first"] as const) {
  test(`#452 Codex ${shape} association hands over ${order} and survives remount`, async () => {
    const factory = new IDBFactory();
    let h = await fixture(factory, false);
    try {
      const id = crypto.randomUUID(), requestId = crypto.randomUUID();
      const text = shape === "text" ? "Original submitted text" : `${shape === "mixed" ? "Original caption " : ""}'/attachments/example.png'`;
      const item: SharedOutboxItem = { id, text, state: order === "history-first" ? "queued" : "submitted", revision: 3,
        session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: order === "history-first" ? null : requestId,
        receipt: order === "history-first" ? null : { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null },
        edit_hold: null, error_code: null };
      await h.ownServer({ revision: 3, compose_holds: [], items: [item] });
      await h.client.sync(h.target); await h.showReplies(session, []);
      assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "unconfirmed echo stays visible");
      const turn = { id: "accepted-turn", role: "user" as const, text: shape === "image" ? "" : "Provider projected text",
        ...(shape === "text" ? {} : { images: [{ id: "a".repeat(16) + ".0.0." + "b".repeat(32) }] }),
        prompt_request: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outbox_intent_id: id } };
      await h.showReplies(session, [turn]);
      assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0, "authoritative identity takes over regardless of content or polling order");
      if (order === "history-first") {
        h.server({ revision: 4, compose_holds: [], items: [{ ...item, state: "submitted", request_id: requestId,
          receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null } }] });
        await h.client.sync(h.target); await h.showReplies(session, []);
        assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0, "late receipt cannot resurrect the echo");
      }
      await h.close(); h = await fixture(factory, false); h.online(false); await h.client.ready;
      await h.showReplies(session, []);
      assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0, "durable proof survives remount and a later history window");
    } finally { await h.close(); }
  });
}

for (const mismatch of ["request_id", "session_id", "session_incarnation", "outbox_intent_id"] as const) {
  test(`#452 mismatched ${mismatch} cannot consume an identical submitted echo`, async () => {
    const h = await fixture(new IDBFactory(), false);
    try {
      const id = crypto.randomUUID(), requestId = crypto.randomUUID();
      const item: SharedOutboxItem = { id, text: "Identical reply", state: "submitted", revision: 3, session_incarnation: "inc-1",
        created_at: 1, updated_at: 2, request_id: requestId, edit_hold: null, error_code: null,
        receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null } };
      await h.ownServer({ revision: 3, compose_holds: [], items: [item] }); await h.client.sync(h.target);
      const binding = { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outbox_intent_id: id, [mismatch]: "different" };
      await h.showReplies(session, [{ id: "another-turn", role: "user", text: item.text, timestamp: new Date(3).toISOString(), prompt_request: binding } as HistoryMessage]);
      assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "association prevents text heuristics from claiming another turn");
    } finally { await h.close(); }
  });
}

// Guard, not a red test: pins that a refused row is reconciled only through the authoritative
// prompt_request binding, so a test-injected refusal after real delivery never offers Retry or Discard.
test("a refused reply bound by prompt_request shows one delivered bubble with no Resend or Discard", async () => {
  const factory = new IDBFactory(); let h = await fixture(factory, false);
  try {
    const id = crypto.randomUUID(), requestId = crypto.randomUUID();
    const item: SharedOutboxItem = { id, text: "Delivered then refused", state: "refused", revision: 3, session_incarnation: "inc-1",
      created_at: 1, updated_at: 2, request_id: requestId, edit_hold: null, error_code: "test-refused-after-delivery",
      receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "refused", code: "test-refused-after-delivery" } };
    await h.ownServer({ revision: 3, compose_holds: [], items: [item] }); await h.client.sync(h.target);
    await h.showReplies(session, []);
    const labels = () => [...h.container.querySelectorAll("button")].map(button => button.textContent);
    assert.ok(labels().includes("Resend") && labels().includes("Discard"), "before History catches up the refusal is actionable");
    // The turn is far outside the proof window: only the authoritative binding can prove delivery.
    const turn = { id: "delivered-turn", role: "user" as const, text: "Provider projected text", timestamp: new Date(60 * 60_000).toISOString(),
      prompt_request: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outbox_intent_id: id } };
    await h.showReplies(session, [turn]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0);
    assert.ok(!labels().includes("Resend") && !labels().includes("Discard"));
    assert.equal(h.patches.length, 0, "no refused action reached the server");
    assert.equal(h.admissions.length, 0, "nothing was submitted again");
    await h.close(); h = await fixture(factory, false); h.online(false); await h.client.ready; await h.showReplies(session, []);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0, "the proof survives remount");
    assert.ok(!labels().includes("Resend") && !labels().includes("Discard"));
  } finally { await h.close(); }
});

test("#452 history association clears a still-local admission without consuming a distinct identical reply", async () => {
  const factory = new IDBFactory(); let h = await fixture(factory, false);
  try {
    const id = crypto.randomUUID(), other = crypto.randomUUID();
    const row = { ...h.client.state(h.target), admissions: [id, other].map(id => ({ id, text: "Identical input", created_at: 1, attempted: true })), localIntentIds: [id, other] };
    await h.cacheJournal(row); await h.client.ready;
    h.online(false); await h.close(); h = await fixture(factory, false); h.online(false); await h.client.ready;
    const turn = { id: "bound-local-input", role: "user" as const, text: "Identical input", timestamp: new Date(3).toISOString(),
      prompt_request: { request_id: "request-a", session_id: session.id, session_incarnation: "inc-1", outbox_intent_id: id } };
    await h.showReplies(session, [turn]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "only the associated admission hands over");
    assert.ok(h.client.state(h.target).submittedProofs?.[id]);
    await h.close(); h = await fixture(factory, false); h.online(false); await h.client.ready; await h.showReplies(session, []);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "later windows preserve exactly the other admission");
    assert.equal(h.admissions.length, 0, "history never replays either admission");
  } finally { await h.close(); }
});

test("#457 an empty snapshot retains a still-local admission's proof through an ambiguous upload", async () => {
  const factory = new IDBFactory(); let h = await fixture(factory, false);
  try {
    const id = "local-intent", turnId = "accepted-local-turn";
    await h.cacheJournal({ ...h.client.state(h.target), localIntentIds: [id],
      admissions: [{ id, text: "Original input", created_at: 1, attempted: true }],
      submittedProofs: { [id]: turnId } });
    await h.close(); h = await fixture(factory, false); await h.client.ready;
    h.server({ revision: 1, items: [], compose_holds: [] }); h.mode("lost-put");
    await h.client.sync(h.target);
    assert.equal(h.admissions.length, 1, "the lost acknowledgement exercises snapshot reconciliation before upload");
    assert.equal(h.client.state(h.target).admissions[0]?.id, id, "ambiguous upload retains the original admission");
    assert.equal(h.client.state(h.target).submittedProofs?.[id], turnId, "empty snapshot cannot revoke a still-local proof");
    await h.close(); h = await fixture(factory, false); h.online(false); await h.client.ready;
    await h.showReplies(session, []);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0, "later history windows cannot resurrect the proven local echo");
  } finally { await h.close(); }
});

test("#457 an identity-matched reply leaves an unbound text turn for the next identical reply", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const items: SharedOutboxItem[] = ["first", "second"].map(id => ({ id, text: "Identical input", state: "submitted", revision: 1,
      session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: `request-${id}`, edit_hold: null, error_code: null,
      receipt: { request_id: `request-${id}`, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null } }));
    await h.ownServer({ revision: 1, items, compose_holds: [] }); await h.client.sync(h.target);
    const proof = h.client.submittedProof(session, h.client.state(h.target), [
      { id: "bound-turn", role: "user", text: "Provider projection", prompt_request: {
        request_id: "request-first", session_id: session.id, session_incarnation: "inc-1", outbox_intent_id: "first" } },
      { id: "unbound-turn", role: "user", text: "Identical input", timestamp: new Date(3).toISOString() },
    ]);
    assert.equal(proof.first, "bound-turn", "text matching cannot overwrite the authoritative association");
    assert.equal(proof.second?.split("\u0000")[0], "unbound-turn", "the next identical reply owns the remaining text turn");
  } finally { await h.close(); }
});

for (const [label, changes] of [
  ["assistant", { role: "assistant" }],
  ["classified user", { row_class: "runtime_command" }],
] as const) test(`#457 ${label} association cannot prove a local admission`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const row = { ...h.client.state(h.target), localIntentIds: ["local-intent"],
      admissions: [{ id: "local-intent", text: "Original input", created_at: 1, attempted: true }] };
    const proof = h.client.submittedProof(session, row, [{ id: "ineligible-turn", role: "user", text: "Provider projection",
      prompt_request: { request_id: "request-a", session_id: session.id, session_incarnation: "inc-1", outbox_intent_id: "local-intent" }, ...changes }]);
    assert.equal(proof["local-intent"], undefined, "only ordinary user turns can hand over an admission");
  } finally { await h.close(); }
});

test("the agy journal admits a shell command only for a session that can run it", async () => {
  const h = await fixture(new IDBFactory(), false, shellAgy);
  try {
    await assert.rejects(h.client.enqueue(shellAgy, "!  "), /empty or too long/i);
    await assert.rejects(h.client.enqueue({ ...shellAgy, capabilities: undefined }, "!echo hello"), /cannot run shell commands/i);
    assert.equal(h.client.state(h.target).admissions.length, 0);
    await h.client.enqueue(shellAgy, "!echo hello"); await h.settle();
    assert.deepEqual(h.admissions.map(item => item.text), ["! echo hello"]);
  } finally { await h.close(); }
});

test("the agy journal rejects restored attachments and shell commands before admission", async () => {
  const agy = makeSession({ machine: session.machine, id: session.id, session_incarnation: session.session_incarnation, agent: "agy" });
  const h = await fixture(new IDBFactory(), false, agy);
  try {
    await assert.rejects(h.client.enqueue(agy, "Review the file", [{ path: "/uploads/note.txt" }]), /remove attachments/i);
    await assert.rejects(h.client.enqueue(agy, "  ! echo hello"), /cannot run shell commands/i);
    assert.equal(h.client.state(h.target).admissions.length, 0);
    assert.deepEqual(h.admissions, []);
  } finally { await h.close(); }
});
