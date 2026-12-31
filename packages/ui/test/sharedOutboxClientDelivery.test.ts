import { strict as assert } from "node:assert";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { act } from "react";
import type { SharedOutboxItem } from "@agent-console/shared/shared-outbox";
import type { PromptReceipt } from "@agent-console/shared/prompt-receipt";
import type { HistoryMessage } from "../src/types.ts";
import { makeSession } from "./support/fixtures.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { session, fixture, rowText, outboxButton as button, MAIN, attachment, press } from "./support/sharedOutboxClient.ts";

test("a claimed reply still shows Sending and offers no Resend", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.ownServer({ revision: 2, compose_holds: [], items: [{
      id: "claimed-reply", text: "A reply in flight", state: "sending", revision: 2, session_incarnation: "inc-1",
      created_at: 1, updated_at: 2, request_id: "claimed-attempt", edit_hold: null, error_code: null, receipt: null,
    }] });
    await h.client.sync(h.target);
    await h.showReplies();
    assert.equal(h.container.querySelector('[role="status"]')?.textContent, "Sending…");
    assertNoElement(h.container, "button", "a claimed reply has no Resend");
  } finally { await h.close(); }
});

for (const hasReceipt of [true, false]) test(`an unknown server delivery ${hasReceipt ? "with" : "without"} a receipt keeps the text and can be checked without replay`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), requestId = crypto.randomUUID();
    await h.ownServer({ revision: 4, compose_holds: [], items: [{
      id, text: "uncertain server delivery", state: "unknown", revision: 4, session_incarnation: "inc-1",
      created_at: 1, updated_at: 2, request_id: requestId, edit_hold: null, error_code: "structured-prompt-outcome-unknown",
      receipt: hasReceipt ? { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "unknown", code: "structured-prompt-outcome-unknown" } : null,
    }] });
    await h.client.sync(h.target); await h.showReplies();
    assert.ok(h.container.textContent?.includes("uncertain server delivery"));
    assert.equal(h.container.querySelector('[role="status"]')?.textContent, "Unknown");
    assertNoElement(h.container, '[role="menuitem"]');
    assert.ok(button(h, MAIN));
    assert.ok(![...h.container.querySelectorAll("button")].some(button => button.textContent === "Resend"));
    await act(async () => { await h.client.sync(h.target); await h.client.sync(h.target); });
    assert.deepEqual(h.requests.filter(method => method !== "GET"), []);
    assert.equal(h.client.state(h.target).snapshot.items[0]?.request_id, requestId);
  } finally { await h.close(); }
});

test("a command_dispatched shared reply is terminal: no bubble, no error, no pending composer and no resend", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), requestId = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [{
      id, text: "/status", state: "command_dispatched", revision: 3, session_incarnation: "inc-1",
      created_at: 1, updated_at: 2, request_id: requestId, edit_hold: null, error_code: null,
      receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "command_dispatched", code: null },
    }] });
    await h.client.sync(h.target);
    assert.equal(h.client.state(h.target).snapshot.items[0]?.state, "command_dispatched", "the client accepts the new terminal state");
    assert.equal(h.client.error(h.target), undefined);
    await h.showReplies();
    assertNoElement(h.container, ".history-outgoing-reply, [role=\"alert\"]");
    await act(async () => { await h.client.sync(h.target); });
    assert.deepEqual(h.requests.filter(method => method !== "GET"), []);
    await h.showFailedComposer();
    assert.ok([...h.container.querySelectorAll("button")].some(button => button.textContent === "Resend"),
      "a finished command is not a pending reply and must not hold back the resend");
  } finally { await h.close(); }
});

test("a slash command leaves no pending bubble or banner; a refusal and a plain reply still show (#952)", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = (text: string, state: SharedOutboxItem["state"]): SharedOutboxItem => {
      const id = crypto.randomUUID();
      return { id, text, state, revision: 3, session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: id,
        edit_hold: null, error_code: state === "refused" ? "composer-not-empty" : null,
        receipt: { request_id: id, session_id: session.id, session_incarnation: "inc-1",
          outcome: state === "refused" ? "refused" : "submitted", code: state === "refused" ? "composer-not-empty" : null } as PromptReceipt };
    };
    await h.ownServer({ revision: 3, compose_holds: [], items: [item("/status", "queued"), item("/status", "sending"),
      item("/context", "submitted"), item("/model", "refused"), item("plain reply", "submitted")] });
    await h.client.sync(h.target);
    await h.showReplies();
    assert.deepEqual(rowText(h.container).map(text => text.replace(/\s+/g, " ")).filter(text => text.includes("/status") || text.includes("/context")), []);
    assert.equal(rowText(h.container).filter(text => text.includes("/model")).length, 1, "a refused command still shows its error");
    assert.equal(rowText(h.container).filter(text => text.includes("plain reply")).length, 1, "a text reply keeps its bubble");
  } finally { await h.close(); }
});

test("composer notice markers stay in one user bubble live and after reload", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory);
  const text = "<!-- agent-notice:v1 kind=runtime.resume source=fixture -->\n\nSynthetic task\n# Resume card";
  try {
    await h.send(text);
    const item = h.snapshot().items[0];
    assert.ok(item);
    const request = crypto.randomUUID();
    h.server({ revision: 2, compose_holds: [], items: [{ ...item, state: "submitted", revision: 2,
      request_id: request, receipt: { request_id: request, session_id: session.id,
        session_incarnation: "inc-1", outcome: "submitted", code: null } }] });
    await act(async () => h.client.sync(h.target));
    const echo: HistoryMessage = { id: "echo", role: "user", row_class: "notice", text,
      timestamp: new Date(item.created_at + 1).toISOString() };
    const automatic: HistoryMessage = { ...echo, id: "automatic", role: "notice" };
    await h.showReplies(session, [automatic]);
    assert.match(h.container.textContent ?? "", /Synthetic task/);
    assertNoElement(h.container, ".history-outgoing-status");
    const messages = [automatic, echo];
    for (const phase of ["live", "reload"]) {
      if (phase === "reload") {
        await h.close();
        h = await fixture(factory, false);
        h.online(false);
        await h.client.ready;
      }
      await h.showReplies(session, messages);
      const pending = h.container.querySelectorAll(".history-outgoing-reply").length;
      await h.showConversation(messages);
      assert.deepEqual({ pending, users: h.container.querySelectorAll(".is-user .history-bubble").length,
        notices: h.container.querySelectorAll(".is-notice").length }, { pending: 0, users: 1, notices: 1 }, phase);
      assert.ok(h.container.querySelector('[data-history-message-id="echo"].is-user'));
      assert.ok(h.container.querySelector('[data-history-message-id="automatic"] [aria-expanded="false"]'));
    }
  } finally { await h.close(); }
});

test("a submitted compact command hands over once to classified history and stays settled after reload", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false);
  const active = { ...session, agent: "claude", provider_resume: { provider: "claude", session_id: "fixture-thread" } };
  const command: HistoryMessage = { id: "command-480", role: "user", text: "/compact keep focus",
    row_class: "runtime_command", timestamp: new Date(3).toISOString() };
  const compaction: HistoryMessage = { id: "compaction-160", role: "notice", text: "Synthetic summary",
    row_class: "compaction", compaction: { summary_truncated: false }, timestamp: new Date(2).toISOString() };
  const first = crypto.randomUUID(), second = crypto.randomUUID(), ordinary = crypto.randomUUID();
  const item = (id: string, text: string): SharedOutboxItem => ({
    id, text, state: "submitted", revision: 3, session_incarnation: "inc-1", created_at: 1, updated_at: 2,
    request_id: id, edit_hold: null, error_code: null,
    receipt: { request_id: id, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null },
  });
  try {
    await h.ownServer({ revision: 3, compose_holds: [], items: [item(first, command.text), item(second, command.text), item(ordinary, "ordinary reply")] });
    await h.client.sync(h.target);
    await h.showReplies(active, []);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "only the ordinary reply keeps an echo until history arrives; commands are not echoed (#952)");
    await h.showReplies(active, [command, compaction]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "a classified command row does not consume the ordinary reply");
    assert.ok(h.container.textContent?.includes("ordinary reply"), "a system row cannot consume the ordinary reply");
    assert.deepEqual(Object.keys(h.client.state(h.target).submittedProofs ?? {}), [first]);
    await h.close(); h = await fixture(factory, false); h.online(false); await h.client.ready;
    await h.showReplies(active, [command, compaction]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "reload cannot spend the command on the ordinary reply");
    await h.showReplies(active, [{ ...command, id: "next-command-960" },
      { id: "ordinary-turn", role: "user", text: "ordinary reply", timestamp: new Date(4).toISOString() }]);
    assertNoElement(h.container, ".history-outgoing-reply");
    await h.showReplies(active, []);
    assertNoElement(h.container, ".history-outgoing-reply", "later unloaded history cannot resurrect settled echoes");
    assert.deepEqual(h.requests.filter(method => method !== "GET"), [], "handover never resends or edits the server row");
  } finally { await h.close(); }
});

for (const state of ["unknown", "refused"] as const) test(`classified commands never acknowledge ${state} delivery`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [{
      id, text: "/compact", state, revision: 3, session_incarnation: "inc-1", created_at: 1, updated_at: 2,
      request_id: id, edit_hold: null, error_code: state === "unknown" ? "structured-prompt-outcome-unknown" : "provider-refused",
      receipt: { request_id: id, session_id: session.id, session_incarnation: "inc-1", outcome: state, code: state === "unknown" ? "structured-prompt-outcome-unknown" : "provider-refused" },
    }] });
    await h.client.sync(h.target);
    await h.showReplies(session, [{ id: "command", role: "user", text: "/compact", row_class: "runtime_command", timestamp: new Date(3).toISOString() }]);
    assert.ok(h.container.querySelector(".history-outgoing-reply"), "classification is not transport acknowledgement");
    assert.deepEqual(h.client.state(h.target).submittedProofs ?? {}, {});
  } finally { await h.close(); }
});

// The transcript shows a submitted message; a second bubble would repeat it.
for (const provider of ["codex", "claude"] as const) test(`a submitted ${provider} reply stays visible until its transcript arrives`, async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false);
  try {
    const id = crypto.randomUUID(), requestId = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [{
      id, text: "already in the transcript", state: "submitted", revision: 3, session_incarnation: "inc-1",
      created_at: 1, updated_at: 2, request_id: requestId, edit_hold: null, error_code: null,
      receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null },
    }] });
    await h.client.sync(h.target);
    const active = provider === "codex"
      ? { ...session, provider_resume: undefined }
      : { ...session, provider_resume: { provider, session_id: "fixture-thread" } };
    await h.showReplies(active);
    assert.equal(h.client.state(h.target).snapshot.items[0]?.state, "submitted");
    assert.ok(h.container.textContent?.includes("already in the transcript"), "the server receipt must not erase the only visible copy before history arrives");
    assert.equal(h.container.querySelector('[role="status"]')?.textContent, undefined);
    assert.ok(![...h.container.querySelectorAll("button")].some(button => button.textContent === "Resend"));
    await h.showReplies(active, [
      { id: "first-user-turn", role: "user", text: "already in the transcript", timestamp: new Date(3).toISOString() },
    ]);
    assert.ok(!h.container.textContent?.includes("already in the transcript"), "the transcript takes over the bubble once it proves this reply");
    const laterWindow: HistoryMessage[] = Array.from({ length: 50 }, (_, index) => ({
      id: `later-${index}`, role: "assistant", text: `Later progress ${index}`, timestamp: new Date(10 + index).toISOString(),
    }));
    await h.showReplies(active, laterWindow);
    assert.ok(!h.container.textContent?.includes("already in the transcript"), "a later history page must not resurrect the settled reply");
    await h.close();
    h = await fixture(factory, false);
    h.online(false);
    await h.client.ready;
    assert.equal(h.client.state(h.target).snapshot.items[0]?.id, id, "the retained server row still exists after client remount");
    await h.showReplies(active, []);
    assert.ok(!h.container.textContent?.includes("already in the transcript"), "remount with unloaded history must preserve the handover");
  } finally { await h.close(); }
});

for (const provider of ["claude", "codex"] as const) test(`#54 submitted ${provider} image replies hand over durably without clearing unrelated replies`, async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false);
  try {
    const id = crypto.randomUUID(), other = crypto.randomUUID();
    const item = (id: string, text: string): SharedOutboxItem => ({
      id, text, state: "submitted", revision: 3, session_incarnation: "inc-1",
      created_at: 1, updated_at: 2, request_id: id, edit_hold: null, error_code: null,
      receipt: { request_id: id, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null },
    });
    const path = "'/attachments/example.png'";
    await h.ownServer({ revision: 3, compose_holds: [], items: [item(id, path), item(other, "Keep this reply")] });
    await h.client.sync(h.target);
    const active = { ...session, agent: provider, provider_resume: { provider, session_id: "fixture-thread" } };
    await h.showReplies(active, []);
    assert.ok(h.container.textContent?.includes(path), "receipt alone keeps the echo");
    const turn: HistoryMessage = { id: "image-turn", role: "user", text: provider === "claude" ? "[Image #1]" : "",
      images: [{ id: "synthetic-image" }], timestamp: new Date(3).toISOString() };
    await h.showReplies(active, [turn]);
    assert.ok(!h.container.textContent?.includes(path), "image turn takes over the echo");
    assert.ok(h.container.textContent?.includes("Keep this reply"), "unrelated submitted reply remains visible");
    await h.close(); h = await fixture(factory, false); h.online(false); await h.client.ready;
    await h.showReplies(active, []);
    assert.ok(!h.container.textContent?.includes(path), "handover survives restart and unloaded history");
    assert.ok(h.container.textContent?.includes("Keep this reply"));
    const second = crypto.randomUUID();
    await h.ownServer({ revision: 4, compose_holds: [], items: [item(id, path), item(second, path)] });
    h.online(true); await h.client.sync(h.target); await h.showReplies(active, [turn]);
    assert.equal(h.client.state(h.target).snapshot.items[1]?.id, second);
    assert.ok(h.container.textContent?.includes(path), "the duplicate stays visible");
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "spent image turn cannot confirm another identical reply");
  } finally { await h.close(); }
});

test("a settled transcript part cannot hide another identical submitted reply", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const first = crypto.randomUUID(), second = crypto.randomUUID();
    const item = (id: string) => ({
      id, text: "same submitted text", state: "submitted" as const, revision: 3, session_incarnation: "inc-1",
      created_at: 1, updated_at: 2, request_id: id, edit_hold: null, error_code: null,
      receipt: { request_id: id, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted" as const, code: null },
    });
    const messages: HistoryMessage[] = [{ id: "one-user-turn", role: "user", text: "same submitted text", timestamp: new Date(3).toISOString() }];
    await h.ownServer({ revision: 3, compose_holds: [], items: [item(first)] });
    await h.client.sync(h.target); await h.showReplies(session, messages);
    await h.ownServer({ revision: 4, compose_holds: [], items: [item(first), item(second)] });
    await h.client.sync(h.target); await h.showReplies(session, messages);
    assert.equal(h.container.querySelectorAll('.history-outgoing-reply[data-status="submitted"]').length, 1,
      "the turn already spent on the first reply must not settle a genuinely unconfirmed second reply");
  } finally { await h.close(); }
});

test("a replacement incarnation does not resurrect prior submitted replies", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), requestId = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [{
      id, text: "previous incarnation submitted reply", state: "submitted", revision: 3, session_incarnation: "inc-1",
      created_at: 1, updated_at: 2, request_id: requestId, edit_hold: null, error_code: null,
      receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null },
    }] });
    await h.client.sync(h.target);
    await h.showReplies({ ...session, session_incarnation: "inc-2" });
    assert.ok(!h.container.textContent?.includes("previous incarnation submitted reply"), "completed history from a prior runtime must stay out of its replacement");
  } finally { await h.close(); }
});

// One send model for every harness: each scenario ends in the same visible
// state for Claude and Codex (#1033 acceptance). A reply the edge has not claimed
// offers only Cancel (#1458).
type Harness = Awaited<ReturnType<typeof fixture>>;

const contract: Record<string, { run(h: Harness, s: typeof session): Promise<void>; bubbles: string[]; controls: string[]; submissions: number; edits: number }> = {
  send: { bubbles: ["contract send"], controls: ["Cancel"], submissions: 1, edits: 0, async run(h, s) {
    await h.client.enqueue(s, "contract send"); await h.client.sync(h.target);
  } },
  reply: { bubbles: [], controls: [], submissions: 1, edits: 0, async run(h, s) {
    const id = await h.client.enqueue(s, "contract reply"); await h.client.sync(h.target);
    const now = h.snapshot(), request_id = crypto.randomUUID();
    await h.ownServer({ ...now, revision: now.revision + 1, items: now.items.map(item => item.id === id ? { ...item, state: "submitted" as const,
      revision: item.revision + 1, request_id, receipt: { request_id, session_id: s.id, session_incarnation: "inc-1", outcome: "submitted" as const, code: null } } : item) });
    await h.client.sync(h.target);
    h.messages([{ id: "reply-turn", role: "user", text: "contract reply", timestamp: new Date().toISOString() }]);
  } },
  cancel: { bubbles: [], controls: [], submissions: 1, edits: 1, async run(h, s) {
    await h.client.enqueue(s, "contract cancel"); await h.client.sync(h.target); await h.showReplies(s);
    await press(h, button(h, "Cancel"));
  } },
  reconnect: { bubbles: ["contract reconnect"], controls: ["Cancel"], submissions: 1, edits: 0, async run(h, s) {
    h.online(false); await h.client.enqueue(s, "contract reconnect"); await h.settle();
    h.online(true); await h.client.sync(h.target); await h.client.sync(h.target);
  } },
  "duplicate send": { bubbles: ["contract duplicate"], controls: ["Cancel"], submissions: 1, edits: 0, async run(h, s) {
    h.mode("lost-put"); await h.client.enqueue(s, "contract duplicate"); await h.client.sync(h.target); await h.settle();
    h.mode("normal"); await h.client.sync(h.target); await h.client.sync(h.target);
  } },
};

for (const [name, scenario] of Object.entries(contract)) test(`shared reply contract: ${name} ends in the same visible state for Claude and Codex`, async () => {
  const seen: Record<string, unknown> = {};
  for (const provider of ["claude", "codex"] as const) {
    const h = await fixture(new IDBFactory(), false);
    try {
      const shown = { ...session, agent: provider, provider_resume: { provider, session_id: "fixture-thread" } };
      await scenario.run(h, shown); await h.showReplies(shown);
      seen[provider] = {
        bubbles: [...h.container.querySelectorAll(".history-outgoing-text")].map(node => node.textContent),
        notes: [...h.container.querySelectorAll(".history-outgoing-note")].map(node => node.textContent),
        controls: [...h.container.querySelectorAll('button, textarea, [role="menu"]')].map(node => node.textContent),
        submissions: h.admissions.length, edits: h.patches.length,
      };
    } finally { await h.close(); }
  }
  assert.deepEqual(seen.codex, seen.claude, "Codex and Claude must show the same state");
  assert.deepEqual(seen.claude, { bubbles: scenario.bubbles, notes: [], controls: scenario.controls, submissions: scenario.submissions, edits: scenario.edits });
});

for (const online of [false, true]) test(`failed-turn resend is offered once while its shared intention is ${online ? "server queued" : "local"}`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.online(online); await h.showFailedComposer();
    const resend = () => [...h.container.querySelectorAll("button")].find(button => button.textContent === "Resend");
    assert.ok(resend());
    await act(async () => resend()!.click()); await h.settle();
    assert.equal(h.client.state(h.target).admissions.length + h.client.state(h.target).snapshot.items.length, 1);
    assert.ok(!resend(), "the same failed-turn action must disappear while its shared reply is outstanding");
  } finally { await h.close(); }
});

test("a refused shared reply does not hide the failed-turn resend", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), requestId = crypto.randomUUID();
    await h.ownServer({ revision: 2, compose_holds: [], items: [{
      id, text: "refused by the provider", state: "refused", revision: 2, session_incarnation: "inc-1",
      created_at: 1, updated_at: 2, request_id: requestId, edit_hold: null, error_code: "session-blocked",
      receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "refused", code: "session-blocked" },
    }] });
    await h.client.sync(h.target); await h.showFailedComposer();
    assert.ok([...h.container.querySelectorAll("button")].some(button => button.textContent === "Resend"),
      "a reply that was never handed off must not hold back the resend");
  } finally { await h.close(); }
});

test("a replaced shared cookie cannot move a retained intention into another account", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.online(false);
    const id = await h.client.enqueue(session, "Alice retained text");
    h.remotePrincipal("root"); h.online(true);
    await h.client.sync(h.target);
    assert.equal(h.principalHeaders.at(-1), "alice", "the request asserts the original JavaScript principal");
    assert.deepEqual(h.admissions, []);
    assert.equal(h.client.state(h.target).admissions[0]?.id, id);
    assert.equal(h.client.state(h.target).admissions[0]?.attempted, false);
    assert.match(h.client.error(h.target) ?? "", /account changed.*sign in/i);
    h.remotePrincipal("alice");
    await h.client.sync(h.target);
    assert.deepEqual(h.admissions, [{ id, text: "Alice retained text" }]);
    assert.ok(h.principalHeaders.every(value => value === "alice"));
  } finally { await h.close(); }
});

for (const [code, expected] of [
  ["composer-unobservable", "Can't read the agent's input box. Check the terminal."],
  ["agent-blocked", "The agent is waiting for permission or an answer."],
  ["structured-prompt-unavailable", "Codex can't accept prompts from Salon right now. Use the terminal to send this prompt."],
] as const) test(`a shared refusal coded ${code} states why it was not sent`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const requestId = crypto.randomUUID();
    await h.ownServer({ revision: 2, compose_holds: [], items: [{
      id: "coded-refusal", text: "kept reply", state: "refused", revision: 2,
      session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: requestId,
      edit_hold: null, error_code: code,
      receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1",
        outcome: "refused", code },
    }] });
    await h.client.sync(h.target);
    await h.showReplies();
    const refused = h.container.querySelector('[data-status="refused"]');
    assert.ok(refused);
    assert.equal(refused.querySelector('[role="alert"]')?.textContent, `Not delivered: ${expected}`);
    assert.ok(refused.textContent?.includes("Discard") && refused.textContent.includes("Resend"));
  } finally { await h.close(); }
});

for (const [code, expected] of [
  ["agy-worker-unsettled", "The session is still closing its previous run, so nothing was sent. It is safe to resend. If this keeps happening, stop and resume the session outside Salon."],
  ["unknown-agy-refusal", "The reply could not be sent."],
] as const) test(`an Antigravity refusal coded ${code} shows the expected explanation and offers Resend`, async () => {
  const agySession = makeSession({
    machine: session.machine, id: session.id, session_incarnation: session.session_incarnation,
    agent: "agy", provider_resume: { provider: "agy", session_id: "fixture-thread" },
  });
  const h = await fixture(new IDBFactory(), false, agySession);
  try {
    const requestId = crypto.randomUUID();
    await h.ownServer({ revision: 2, compose_holds: [], items: [{
      id: `refused-${code}`, text: "kept reply", state: "refused", revision: 2,
      session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: requestId,
      edit_hold: null, error_code: code,
      receipt: { request_id: requestId, session_id: agySession.id, session_incarnation: "inc-1",
        outcome: "refused", code },
    }] });
    await h.client.sync(h.target);
    await h.showReplies(agySession);
    const refused = h.container.querySelector('[data-status="refused"]');
    assert.ok(refused);
    assert.equal(refused.querySelector('[role="alert"]')?.textContent, `Not delivered: ${expected}`);
    assert.deepEqual([...refused.querySelectorAll("button")].map(button => button.textContent), ["Discard", "Resend"]);
  } finally { await h.close(); }
});

test("a shared composer draft refusal explains safe recovery without automatic retry", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const requestId = crypto.randomUUID();
    await h.ownServer({ revision: 2, compose_holds: [], items: [{
      id: "draft-refusal", text: "preserved reply", state: "refused", revision: 2,
      session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: requestId,
      edit_hold: null, error_code: "composer-not-empty",
      receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1",
        outcome: "refused", code: "composer-not-empty" },
    }] });
    await h.client.sync(h.target);
    await h.showReplies();
    const refused = h.container.querySelector('[data-status="refused"]');
    assert.ok(refused);
    assert.equal(refused.querySelector('[role="alert"]')?.textContent, "Not delivered: Terminal has a draft. Clear it in the terminal, then resend.");
    assert.match(refused.textContent ?? "", /preserved reply/);
    await act(async () => h.client.sync(h.target));
    assert.equal(h.admissions.length, 0, "a refusal never automatically resubmits the text");
    assert.equal(h.patches.length, 0, "showing recovery never clears or retries the draft");
  } finally { await h.close(); }
});

for (const [code, expected] of [
  ["busy", "Slash commands need an idle session. Resend when the agent is idle."],
  ["auth-quarantined", "Session is under authentication quarantine. Re-verify the account, then resend."],
  ["outbox-authorization-changed", "Your access to send this reply changed."],
  ["some-other-refusal", "The reply could not be sent."],
] as const) test(`a shared reply refused as ${code} shows its own text and keeps Resend and Discard`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item: SharedOutboxItem = { id: `refused-${code}`, text: "/status", state: "refused", revision: 2,
      session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: null, receipt: null, edit_hold: null, error_code: code };
    await h.ownServer({ revision: 2, items: [item], compose_holds: [] });
    await h.client.sync(h.target);
    await h.showReplies();
    const refused = h.container.querySelector('[data-status="refused"]');
    assert.ok(refused);
    assert.equal(refused.querySelector('[role="alert"]')?.textContent, `Not delivered: ${expected}`);
    const labels = [...refused.querySelectorAll("button")].map(node => node.textContent);
    assert.ok(labels.includes("Resend") && labels.includes("Discard"));
  } finally { await h.close(); }
});

for (const state of ["queued", "sending", "refused"] as const) test(`compaction reply shows its ${state} delivery status`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const requestId = crypto.randomUUID();
    const exhausted = state === "refused";
    const item: SharedOutboxItem = {
      id: "compacting-reply", text: "Wait for the context to compact", session_incarnation: "inc-1",
      // The edge clears the request ID when it puts a refused reply back in the queue.
      state, revision: 2, created_at: 1, updated_at: 2, request_id: state === "queued" ? null : requestId, edit_hold: null,
      error_code: exhausted ? "outbox-compaction-retry-exhausted" : "claude-compaction-in-progress",
      receipt: state === "sending" ? null : {
        request_id: requestId, session_id: session.id, session_incarnation: "inc-1",
        outcome: "refused", code: "claude-compaction-in-progress",
      },
    };
    await h.ownServer({ revision: 2, items: [item], compose_holds: [] });
    await h.client.sync(h.target);
    await h.showReplies();
    const reply = h.container.querySelector(`[data-status="${state}"]`)!;
    if (exhausted) assert.match(reply.querySelector('[role="alert"]')!.textContent!, /^Not delivered: Claude was still compacting/);
    else assert.equal(reply.querySelector('[role="status"]')?.textContent, "Waiting for Claude to finish compacting");
    const actions = [...reply.querySelectorAll("button")];
    assert.deepEqual(actions.map(button => button.textContent), exhausted ? ["Discard", "Resend"] : ["Cancel"]);
    if (exhausted) {
      await act(async () => actions[1]!.click());
      await h.settle();
      assert.deepEqual(h.patches, [{ operation: "retry_refused", resend_of: requestId, base_revision: item.revision, expected_session_incarnation: "inc-1" }]);
      assert.equal(h.admissions.length, 0, "the edge creates the linked intent");
    }
  } finally { await h.close(); }
});

for (const current of [true, false]) test(`refused shared reply offers global Discard and ${current ? "Resend" : "no Resend for a prior incarnation"}`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item: SharedOutboxItem = { id: "refused-action", text: "unsent reply", state: "refused", revision: 2,
      session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: null, receipt: null, edit_hold: null, error_code: "auth-quarantined" };
    await h.ownServer({ revision: 2, items: [item], compose_holds: [] });
    await h.client.sync(h.target);
    await h.showReplies(current ? session : { ...session, session_incarnation: "inc-2" });
    const button = (label: string) => [...h.container.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label);
    assert.ok(button("Discard"), "a refused reply can be discarded without sending it");
    assert.equal(Boolean(button("Resend")), current);
    if (current) {
      await act(async () => button("Resend")!.click()); await h.settle();
      assert.equal(h.snapshot().items[0]?.state, "queued");
      assert.equal(h.admissions.length, 0, "retry mutates the existing refused intent rather than duplicating it");
      await h.ownServer({ revision: 4, items: [{ ...item, revision: 4 }], compose_holds: [] });
      await act(async () => h.client.sync(h.target)); await h.settle();
    }
    await act(async () => button("Discard")!.click()); await h.settle();
    assert.equal(h.snapshot().items[0]?.state, "cancelled");
    assertNoElement(h.container, '[data-status="refused"]', "discard removes the refused bubble after server confirmation");
    assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("the sender retains its own queued, uncertain, refused and submitted echoes across restart", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false);
  try {
    h.online(false);
    const id = await h.client.enqueue(session, "sender's retained reply");
    assert.deepEqual(h.client.state(h.target).localIntentIds, [id], "ownership is durable before upload");
    await h.close(); h = await fixture(factory, false);
    h.online(true); await h.client.sync(h.target);
    assert.deepEqual(h.admissions, [{ id, text: "sender's retained reply" }]);
    let snapshot = h.snapshot();
    const requestId = crypto.randomUUID();
    for (const state of ["queued", "unknown", "refused", "submitted"] as const) {
      snapshot = { ...snapshot, revision: snapshot.revision + 1, items: snapshot.items.map(item => ({ ...item, state,
        request_id: state === "queued" ? null : requestId,
        receipt: state === "queued" ? null : { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: state,
          code: state === "submitted" ? null : state === "unknown" ? "structured-prompt-outcome-unknown" : "session-blocked" },
      })) };
      h.server(snapshot); await act(async () => h.client.sync(h.target)); await h.showReplies();
      assert.match(h.container.textContent ?? "", /sender's retained reply/, `${state}: the sender keeps its echo`);
      await h.close(); h = await fixture(factory, false); h.server(snapshot);
      await h.client.sync(h.target); await h.showReplies();
      assert.match(h.container.textContent ?? "", /sender's retained reply/, `${state}: restart preserves sender visibility`);
      assert.deepEqual(h.requests.filter(method => method !== "GET"), [], "restart never replays an admitted send");
    }
    await h.showReplies(session, [{ id: "sender-turn", role: "user", text: "sender's retained reply", timestamp: new Date().toISOString() }]);
    assertNoElement(h.container, ".history-outgoing-reply", "only matching history takes over a known sender's submitted echo");
    assert.deepEqual(h.client.state(h.target).snapshot, snapshot, "handover leaves authoritative rows intact");
  } finally { await h.close(); }
});

for (const state of ["submitted", "queued", "sending", "unknown", "refused"] as const) {
  test(`pre-ownership cached ${state} rows are ${state === "submitted" ? "excluded" : "preserved"} across reconnect and restart`, async () => {
    const factory = new IDBFactory();
    let h = await fixture(factory, false);
    try {
      const id = crypto.randomUUID(), requestId = crypto.randomUUID();
      const item: SharedOutboxItem = { id, text: "Unattributed cached reply", state, revision: 2,
        session_incarnation: "inc-1", created_at: 1, updated_at: 2, edit_hold: null, error_code: null,
        request_id: state === "queued" ? null : requestId,
        receipt: state === "submitted" || state === "unknown" || state === "refused"
          ? { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: state,
            code: state === "submitted" ? null : state === "unknown" ? "structured-prompt-outcome-unknown" : "session-blocked" } : null };
      const snapshot = { revision: 2, items: [item], compose_holds: [] };
      const { localIntentIds: _local, unattributedIntentIds: _unattributed, ...legacy } = h.client.state(h.target);
      await h.cacheJournal({ ...legacy, snapshot });
      await h.close(); h = await fixture(factory, false); h.server(snapshot);
      for (let attempt = 0; attempt < 2; attempt++) {
        await h.client.sync(h.target); await h.showReplies();
        assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, state === "submitted" ? 0 : 1);
        assert.deepEqual(h.client.state(h.target).snapshot, snapshot, "projection does not delete or rewrite the cached server rows");
        assert.deepEqual(h.requests.filter(method => method !== "GET"), [], "compatibility never replays or mutates the row");
        if (attempt === 0) { await h.close(); h = await fixture(factory, false); h.server(snapshot); }
      }
      if (state === "unknown") {
        h.server({ ...snapshot, revision: 3, items: [{ ...item, state: "submitted", receipt: { ...item.receipt!, outcome: "submitted", code: null } }] });
        await act(async () => h.client.sync(h.target)); await h.showReplies();
        assertNoElement(h.container, ".history-outgoing-reply", "server confirmation reconciles the legacy uncertain row");
      }
      h.server({ ...h.snapshot(), revision: h.snapshot().revision + 1, items: [] });
      await act(async () => h.client.sync(h.target));
      assert.deepEqual(h.client.state(h.target).unattributedIntentIds, [], "a newer authoritative removal prunes legacy attribution");
    } finally { await h.close(); }
  });
}

test("a pre-ownership local admission remains owned when a lost acknowledgement is reconciled", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false);
  try {
    const id = crypto.randomUUID(), requestId = crypto.randomUUID(), text = "Known legacy local intent";
    const { localIntentIds: _local, unattributedIntentIds: _unattributed, ...legacy } = h.client.state(h.target);
    await h.cacheJournal({ ...legacy, admissions: [{ id, text, created_at: 1, attempted: true }] });
    await h.close(); h = await fixture(factory, false);
    h.server({ revision: 3, compose_holds: [], items: [{ id, text, state: "submitted", revision: 3,
      session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: requestId, edit_hold: null, error_code: null,
      receipt: { request_id: requestId, session_id: session.id, session_incarnation: "inc-1", outcome: "submitted", code: null } }] });
    await h.client.sync(h.target); await h.showReplies();
    assert.deepEqual(h.client.state(h.target).localIntentIds, [id]);
    assert.equal(h.client.state(h.target).admissions.length, 0);
    assert.match(h.container.textContent ?? "", /Known legacy local intent/);
    assert.deepEqual(h.requests.filter(method => method !== "GET"), [], "server acknowledgement never replays the local admission");
  } finally { await h.close(); }
});

test("a delayed equal-revision snapshot cannot hide the sender's acknowledged queued reply", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false);
  const other = new h.module.SharedOutboxClient(h.client.namespace, factory);
  const path = "/fixture/sessions/shared-reply/attachments/stored.png";
  const preview = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
  const deferred = () => { let release!: () => void; const ready = new Promise<void>(resolve => { release = resolve; }); return { ready, release }; };
  const putStarted = deferred(), allowPut = deferred(), staleStarted = deferred(), allowStale = deferred(), freshStarted = deferred(), allowFresh = deferred();
  const transport = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async (input, init) => {
    const method = init?.method ?? "GET";
    if (method === "PUT") { putStarted.release(); await allowPut.ready; }
    const response = await transport(input, init);
    if (method === "GET" && new URL(String(input), "http://localhost").pathname.endsWith("/outbox")) {
      const ordinal = ++reads;
      if (ordinal === 2) { staleStarted.release(); await allowStale.ready; }
      if (ordinal === 3) { freshStarted.release(); await allowFresh.ready; }
    }
    return response;
  };
  try {
    await other.ready;
    const id = await h.client.enqueue(session, `'${path}'\nKnown queued reply`, [{ path, original_name: "Known draft.png", preview }]); await putStarted.ready;
    const delayed = other.sync(h.target); await staleStarted.ready;
    allowPut.release(); await freshStarted.ready;
    assert.deepEqual(h.client.state(h.target).localIntentIds, [id], "the acknowledged local intent is still owned");
    allowStale.release(); await delayed;
    assert.equal(other.state(h.target).attachments?.[id]?.[0]?.original_name, "Known draft.png",
      "an equal-revision response cannot retire browser-only attachment metadata");
    allowFresh.release(); await h.client.sync(h.target);
    assert.equal(other.error(h.target), undefined, "the delayed response completes without a fixture timeout");
    assert.equal(h.client.state(h.target).snapshot.items[0]?.state, "queued");
    await h.showReplies();
    assert.match(h.container.textContent ?? "", /Known queued reply/, "fresh server state must restore the known sender's visible reply");
    assert.deepEqual(h.client.state(h.target).localIntentIds, [id]);
    assert.equal(h.admissions.length, 1, "concurrent snapshots never replay the intention");
    assert.equal(h.container.querySelector(".attachment-chip")?.textContent, "Known draft.png");
    assert.match(h.container.querySelector(".outgoing-attachment-preview")?.getAttribute("src") ?? "", /^blob:/);
    const fresh = h.snapshot();
    other.close(); globalThis.fetch = transport; await h.close();
    h = await fixture(factory, false); h.online(false); await h.client.ready;
    const attachment = h.client.state(h.target).attachments?.[id]?.[0];
    assert.equal(attachment?.original_name, "Known draft.png", "reload preserves the display name");
    assert.equal(attachment?.preview?.type, "image/png");
    assert.deepEqual(new Uint8Array(await attachment!.preview!.arrayBuffer()), new Uint8Array([1, 2, 3]), "reload preserves raster bytes");
    await h.showReplies();
    assert.equal(h.container.querySelector(".attachment-chip")?.textContent, "Known draft.png");
    assert.match(h.container.querySelector(".outgoing-attachment-preview")?.getAttribute("src") ?? "", /^blob:/, "reload recreates the preview from the retained blob");
    h.server({ ...fresh, revision: fresh.revision - 1, items: [] }); h.online(true);
    await act(async () => h.client.sync(h.target));
    assert.equal(h.client.state(h.target).snapshot.revision, fresh.revision, "older responses cannot replace newer state");
    assert.equal(h.client.state(h.target).attachments?.[id]?.[0]?.original_name, "Known draft.png");
    h.server({ ...fresh, revision: fresh.revision + 1, items: [] });
    await act(async () => h.client.sync(h.target));
    assert.deepEqual(h.client.state(h.target).localIntentIds, [], "a newer authoritative removal can retire the owned ID after acknowledgement");
    assert.equal(h.client.state(h.target).attachments?.[id], undefined, "newer eviction removes the name and blob");
    await h.showReplies();
    assertNoElement(h.container, ".outgoing-attachment-preview", "newer eviction removes the preview");
  } finally {
    allowPut.release(); allowStale.release(); allowFresh.release(); globalThis.fetch = transport;
    other.close(); await h.close();
  }
});
