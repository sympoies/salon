import { sharedAdmissionFixture } from "./support/sharedAdmissionFixture.ts";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { SHARED_OUTBOX_MAX_TEXT_BYTES, validOutboxText } from "@agent-console/shared/shared-outbox";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import { buildQuoteReply } from "../src/quoteReply.ts";
import { plainVoiceOnlyMessage } from "../src/voicePrompt.ts";
import type { ConversationReplyDrafts } from "../src/ConversationComposer.tsx";
import type { Session } from "../src/types.ts";
import { assertActiveElement, assertNoElement } from "./support/domAssert.ts";
import { makeSession } from "./support/fixtures.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

// The quote builder is a pure string transform: a role and time header over a
// Markdown blockquote of the answer text, within the caps a reply can carry.

test("a short answer is quoted in full under a role and time header", () => {
  assert.equal(buildQuoteReply({ text: "Water early.", time: "14:32" }),
    "> assistant · 14:32\n> Water early.\n\n");
});

test("the header carries the role alone when the message has no time", () => {
  assert.equal(buildQuoteReply({ text: "Water early." }), "> assistant\n> Water early.\n\n");
});

test("every excerpt line is prefixed and an empty line stays a blockquote line", () => {
  assert.equal(buildQuoteReply({ text: "one\n\ntwo", time: "09:05" }),
    "> assistant · 09:05\n> one\n>\n> two\n\n");
});

test("control characters go, tabs become spaces and CRLF becomes LF, so the outbox accepts the quote", () => {
  assert.equal(buildQuoteReply({ text: "a\u0000b\tc\u007fd", time: "10:00" }),
    "> assistant · 10:00\n> ab    cd\n\n");
  assert.equal(buildQuoteReply({ text: "p\u000bq\u000cr\u000bs\nx\r\ny" }),
    "> assistant\n> pqrs\n> x\n> y\n\n");
});

test("normalization runs before the caps, so stripped characters do not push a message over them", () => {
  const quote = buildQuoteReply({ text: "a\u0000".repeat(350) });
  assert.equal(quote, `> assistant\n> ${"a".repeat(350)}\n\n`);
});

test("an answer over the caps is quoted as head, an omission count and tail", () => {
  const text = `${"A".repeat(500)}b${"C".repeat(150)}`;
  assert.equal(text.length, 651);
  assert.equal(buildQuoteReply({ text, time: "11:00" }),
    `> assistant · 11:00\n> ${"A".repeat(400)}\n> […101 characters omitted]\n> ${"C".repeat(150)}\n\n`);
});

test("the character cap keeps a 600-character answer in full and cuts a 601-character one", () => {
  const full = buildQuoteReply({ text: "x".repeat(600) });
  assert.equal(full, `> assistant\n> ${"x".repeat(600)}\n\n`);
  const cut = buildQuoteReply({ text: "x".repeat(601) });
  assert.deepEqual(cut.split("\n"), ["> assistant", `> ${"x".repeat(400)}`, "> […51 characters omitted]", `> ${"x".repeat(150)}`, "", ""]);
});

test("the line cap keeps a 12-line answer in full and cuts a 13-line one", () => {
  const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index}`).join("\n");
  assert.equal(buildQuoteReply({ text: lines(12) }), `> assistant\n${lines(12).split("\n").map(line => `> ${line}`).join("\n")}\n\n`);
  // The character windows would cover all 93 characters, but the line cap
  // binds: six head lines, the omission count and six tail lines.
  const answerLines = lines(13).split("\n");
  const cut = buildQuoteReply({ text: lines(13) });
  assert.equal(cut, `> assistant\n${answerLines.slice(0, 6).map(line => `> ${line}`).join("\n")}\n> […8 characters omitted]\n${answerLines.slice(-6).map(line => `> ${line}`).join("\n")}\n\n`);
});

test("a built quote always passes the outbox text rules and stays far under the byte cap", () => {
  const inputs = [
    "Short one.",
    "é\u0000\t\r\n".repeat(400) + "漢字".repeat(300),
    `\u001b[31m${"z".repeat(900)}\u0007`,
    "🙂".repeat(700),
  ];
  for (const text of inputs) {
    const quote = buildQuoteReply({ text, time: "12:00" });
    assert.ok(validOutboxText(quote), "the outbox must accept a built quote");
    assert.ok(new TextEncoder().encode(quote).length <= SHARED_OUTBOX_MAX_TEXT_BYTES, "a built quote stays within the reply byte cap");
  }
});

test("a quote block is never mistaken for a voice block when the reply is sent", () => {
  const quote = buildQuoteReply({ text: "Plan?", time: "14:32" });
  assert.equal(plainVoiceOnlyMessage(quote), quote);
  const draft = `${quote}Sounds good.`;
  assert.equal(plainVoiceOnlyMessage(draft), draft);
});

// The composer side: a quote joins the reply draft like any appended block,
// and focusing the composer after one puts the caret at the end.

const composerBoundaries: Plugin = {
  name: "quote-composer-boundaries", enforce: "pre",
  resolveId(id) {
    if (id.endsWith("sharedOutboxClient.ts")) return "\0quote-shared-outbox";
    if (id.endsWith("SpeechComposer.tsx")) return "\0quote-speech";
  },
  load(id) {
    if (id === "\0quote-shared-outbox") return sharedAdmissionFixture("async () => ({ ok: true })");
    if (id === "\0quote-speech") return `export function SpeechComposer() { return null; }`;
  },
};

async function mountComposer() {
  const window = new Window({ url: "http://localhost" });
  const globals = { window, document: window.document, HTMLElement: window.HTMLElement, URL: window.URL, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const container = window.document.createElement("div"); window.document.body.append(container);
  const root = createRoot(container);
  const ssr = createUiSsrHarness([composerBoundaries]);
  const { ConversationComposer, appendToReplyDraft, focusReplyDraftTextarea } =
    await ssr.loadModule<typeof import("../src/ConversationComposer.tsx")>("/src/ConversationComposer.tsx");
  const session = makeSession({ machine: "fixture", id: "quote", agent: "claude",
    provider_resume: { provider: "claude", session_id: "thread" }, session_incarnation: "inc-1" });
  const drafts: ConversationReplyDrafts = new Map();
  const render = async () => {
    await act(async () => root.render(createElement(ConversationComposer,
      { session, machineReachable: true, replyDrafts: drafts, onBusyChange() {}, onVoiceOpenChange() {} })));
  };
  return {
    window, container, drafts, session, render,
    textarea: () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to session"]')!,
    append: async (text: string) => { await act(async () => appendToReplyDraft(drafts, session, text)); },
    focus: async () => { await act(async () => focusReplyDraftTextarea(container)); },
    async write(text: string) {
      const node = this.textarea();
      const prop = Object.keys(node).find(key => key.startsWith("__reactProps$"))!;
      await act(async () => (node as unknown as Record<string, { onChange(event: { target: { value: string } }): void }>)[prop]!.onChange({ target: { value: text } }));
    },
    async close() {
      await act(async () => root.unmount()); await ssr.close();
      for (const [key, value] of previous) value ? Object.defineProperty(globalThis, key, value) : Reflect.deleteProperty(globalThis, key);
      await window.happyDOM.close();
    },
  };
}

test("a quote appends to the draft after typed text, and a second quote stacks below it", async () => {
  const h = await mountComposer();
  try {
    await h.render();
    await h.write("keep this");
    await h.append(buildQuoteReply({ text: "First answer.", time: "14:32" }));
    assert.equal(h.textarea().value, "keep this\n\n> assistant · 14:32\n> First answer.\n\n");
    await h.append(buildQuoteReply({ text: "Second answer." }));
    assert.equal(h.textarea().value,
      "keep this\n\n> assistant · 14:32\n> First answer.\n\n> assistant\n> Second answer.\n\n");
    // The draft store holds exactly the textarea text; sending is unchanged.
    assert.equal(h.drafts.get("fixture/quote")?.text, h.textarea().value);
  } finally { await h.close(); }
});

test("text typed right after a quote starts its own paragraph instead of joining the quote", async () => {
  const h = await mountComposer();
  try {
    await h.render();
    await h.append(buildQuoteReply({ text: "Water early.", time: "14:32" }));
    await h.write(`${h.textarea().value}Agreed.`);
    assert.equal(h.textarea().value, "> assistant · 14:32\n> Water early.\n\nAgreed.");
  } finally { await h.close(); }
});

test("focusing the composer after a quote leaves the caret at the end of the draft", async () => {
  const h = await mountComposer();
  try {
    await h.render();
    await h.append(buildQuoteReply({ text: "First answer.", time: "14:32" }));
    await h.focus();
    const textarea = h.textarea();
    assertActiveElement(h.window, textarea);
    assert.equal(textarea.selectionStart, textarea.value.length);
    assert.equal(textarea.selectionEnd, textarea.value.length);
  } finally { await h.close(); }
});

// The owner side: a composer view offers Quote on assistant answers and wires
// the click into the same draft; a read-only session shows no Quote at all.

const paneBoundaries: Plugin = {
  name: "quote-pane-boundaries", enforce: "pre",
  resolveId(id, importer) {
    if (id.endsWith("sharedOutboxClient.ts")) return "\0quote-shared-outbox";
    if (id.endsWith("SpeechComposer.tsx")) return "\0quote-speech";
    if (id.endsWith("resourceEvents.ts")) return "\0quote-resources";
    if (!importer?.includes("/src/")) return;
    if (id.endsWith("api.ts")) return "\0quote-api";
  },
  load(id) {
    if (id === "\0quote-shared-outbox") return sharedAdmissionFixture("async (...args) => globalThis.__quotePersist ? await globalThis.__quotePersist(...args) : { ok: true }");
    if (id === "\0quote-speech") return `export function SpeechComposer() { return null; }`;
    if (id === "\0quote-resources") return `
      export const RESOURCE_RECONCILE_MS = 30000;
      export const resourceEvents = { subscribe() { return () => {}; } };
    `;
    if (id === "\0quote-api") return `
      export * from "/src/api.ts?quote-original";
      export const listHistorySessions = async machine => ({ ok: true, truncated: false, latestMessagePaging: true,
        sessions: [{ id: "history", machine, provider: "claude", provider_session_id: "thread", title: "Quote work",
          cwd: "/workspace", created_at: "2026-10-11T00:00:00Z", updated_at: "2026-10-11T00:00:00Z", resumable: true }] });
      export const listHistoryMessages = async () => ({ ok: true,
        messages: globalThis.__quoteHistory ?? [{ id: "answer-1", role: "assistant", text: "Water early." }] });
    `;
  },
};

async function mountPane(sessionOverrides: Partial<Session> = {}) {
  const window = new Window({ url: "http://localhost" });
  const previous = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement, Event: globalThis.Event, MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, Element: window.Element,
    HTMLElement: window.HTMLElement, Event: window.Event, MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div"); window.document.body.append(container);
  const root = createRoot(container);
  const ssr = createUiSsrHarness([paneBoundaries]);
  const { SessionConversationPane } = await ssr.loadModule<typeof import("../src/SessionConversationPane.tsx")>("/src/SessionConversationPane.tsx");
  const { saveMessageButtons } = await ssr.loadModule<typeof import("../src/messageButtonsPreference.ts")>("/src/messageButtonsPreference.ts");
  saveMessageButtons({ enabled: true, mode: "always", order: ["copy", "copy-plain", "quote", "read-aloud"], hidden: ["read-aloud"] });
  const session = makeSession({ id: "quote-tile", machine: "fixture", agent: "claude",
    turn_state: { schema_version: "agent-session.turn-state.v1", phase: "idle", phase_changed_at: "2026-10-11T00:00:00Z", revision: 1,
      source: { kind: "provider_hook", provider: "claude", confidence: "authoritative" } } as Session["turn_state"],
    provider_resume: { provider: "claude", session_id: "thread" }, ...sessionOverrides });
  const drafts: ConversationReplyDrafts = new Map();
  const render = async () => {
    await act(async () => root.render(createElement(SessionConversationPane,
      { session, machineReachable: true, replyDrafts: drafts })));
  };
  return {
    window, container, drafts, render,
    waitFor: async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (condition()) return;
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
      }
      assert.fail("pane fixture did not settle");
    },
    async close() {
      await act(async () => root.unmount()); await ssr.close();
      Object.assign(globalThis, previous);
      await window.happyDOM.close();
    },
  };
}

test("a composer view offers Quote on the assistant answer and appends it to the reply draft", async () => {
  const h = await mountPane();
  try {
    await h.render();
    await h.waitFor(() => h.container.querySelector('[data-history-message-id="answer-1"] .message-actions'));
    const quoteButton = h.container.querySelector<HTMLButtonElement>('[data-history-message-id="answer-1"] [data-message-action="quote"]');
    assert.ok(quoteButton, "an assistant answer row shows Quote when the view has a composer");
    await act(async () => quoteButton!.click());
    assert.equal(h.drafts.get("fixture/quote-tile")?.text, "> assistant\n> Water early.\n\n");
    const textarea = h.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to session"]')!;
    assert.equal(textarea.value, "> assistant\n> Water early.\n\n");
  } finally { await h.close(); }
});

test("a read-only session keeps the Copy buttons but shows no Quote", async () => {
  const h = await mountPane({ read_only: true });
  try {
    await h.render();
    await h.waitFor(() => h.container.querySelector('[data-history-message-id="answer-1"] .message-actions'));
    assertNoElement(h.container, '[data-message-action="quote"]',
      "a read-only session has no editable composer, so no Quote");
    assert.ok(h.container.querySelector('[data-message-action="copy"]'), "the Copy buttons still show");
  } finally { await h.close(); }
});

test("Quote stays hidden while a reply send is pending and returns after it settles", async () => {
  const h = await mountPane();
  try {
    await h.render();
    await h.waitFor(() => h.container.querySelector('[data-history-message-id="answer-1"] .message-actions'));
    assert.ok(h.container.querySelector('[data-message-action="quote"]'), "Quote shows before the send starts");
    // A deferred outbox admission keeps the send pending until the test releases it.
    let release: ((result: { ok: boolean }) => void) | undefined;
    const persist = new Promise<{ ok: boolean }>(resolve => { release = resolve; });
    (globalThis as Record<string, unknown>).__quotePersist = () => persist;
    try {
      const textarea = h.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to session"]')!;
      const prop = Object.keys(textarea).find(key => key.startsWith("__reactProps$"))!;
      await act(async () => (textarea as unknown as Record<string, { onChange(event: { target: { value: string } }): void }>)[prop]!.onChange({ target: { value: "Sounds good." } }));
      const sendButton = h.container.querySelector<HTMLButtonElement>(".conversation-send")!;
      await act(async () => sendButton.click());
      await h.waitFor(() => !h.container.querySelector('[data-message-action="quote"]'));
      assert.ok(h.drafts.get("fixture/quote-tile")?.sending, "the draft is sending while the reply is pending");
      await act(async () => release!({ ok: true }));
      await h.waitFor(() => h.container.querySelector('[data-message-action="quote"]'));
      assert.ok(!h.drafts.get("fixture/quote-tile")?.sending, "the draft settles after the reply is sent");
    } finally { delete (globalThis as Record<string, unknown>).__quotePersist; }
  } finally { await h.close(); }
});

// The owner side after sending: the optimistic outgoing bubble must show the
// quote the way the reloaded transcript echo does - a blockquote over the
// answer with the reply typed after it as its own paragraph, not literal
// "> " markers (issue #1248 criterion 4).

test("a sent quote bubble renders the answer as a blockquote and the typed reply after it", async () => {
  const window = new Window({ url: "http://localhost" });
  const globals = { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const container = window.document.createElement("div"); window.document.body.append(container);
  const root = createRoot(container);
  const ssr = createUiSsrHarness();
  try {
    const { OutgoingBubble } = await ssr.loadModule<typeof import("../src/OutgoingBubble.tsx")>("/src/OutgoingBubble.tsx");
    const text = `${buildQuoteReply({ text: "Water early.", time: "14:32" })}Agreed.`;
    await act(async () => root.render(createElement(OutgoingBubble, { uploadSessionId: "fixture", text })));
    const quoteBlock = container.querySelector("blockquote");
    assert.ok(quoteBlock, "the sent bubble renders the quote as a blockquote, not literal markers");
    assert.match(quoteBlock!.textContent ?? "", /assistant · 14:32/);
    assert.match(quoteBlock!.textContent ?? "", /Water early\./);
    assert.doesNotMatch(quoteBlock!.textContent ?? "", /Agreed\./, "the typed reply stays outside the blockquote");
    assert.doesNotMatch(container.textContent ?? "", /> assistant/, "no literal quote markers remain visible");
    assert.match(container.textContent ?? "", /Agreed\./, "the typed reply is visible after the quote");
  } finally {
    await act(async () => root.unmount()); await ssr.close();
    for (const [key, value] of previous) value ? Object.defineProperty(globalThis, key, value) : Reflect.deleteProperty(globalThis, key);
    await window.happyDOM.close();
  }
});

// The same Markdown rendering the sent bubble shares with the echo also
// applies to ordinary text split around an inline attachment chip: both
// sides stay visible and the chip keeps its name between them.

test("text around an inline attachment chip stays visible in the pending bubble", async () => {
  const window = new Window({ url: "http://localhost" });
  const globals = { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const container = window.document.createElement("div"); window.document.body.append(container);
  const root = createRoot(container);
  const ssr = createUiSsrHarness();
  try {
    const { OutgoingBubble } = await ssr.loadModule<typeof import("../src/OutgoingBubble.tsx")>("/src/OutgoingBubble.tsx");
    const path = "/fixture/sessions/sample/attachments/shot.png";
    await act(async () => root.render(createElement(OutgoingBubble, { uploadSessionId: "sample",
      text: `Before '${path}' after`,
      attachments: [{ path, original_name: "Shot.png" }] })));
    const chip = container.querySelector(".attachment-chip");
    assert.ok(chip, "the inline image keeps its chip between the two text parts");
    assert.match(chip!.textContent ?? "", /Shot\.png/);
    assert.match(container.textContent ?? "", /Before/, "the text before the chip is visible");
    assert.match(container.textContent ?? "", /after/, "the text after the chip is visible");
    assert.doesNotMatch(container.textContent ?? "", /\[file\]|\/fixture/, "no literal marker or raw path leaks");
  } finally {
    await act(async () => root.unmount()); await ssr.close();
    for (const [key, value] of previous) value ? Object.defineProperty(globalThis, key, value) : Reflect.deleteProperty(globalThis, key);
    await window.happyDOM.close();
  }
});

// The same view after a reload: the reloaded transcript echo shows the reply
// outside the quoted block, so the pending bubble and the echo agree.

test("the reloaded transcript echo keeps the typed reply outside the quoted blockquote", async () => {
  const sent = `${buildQuoteReply({ text: "Water early.", time: "14:32" })}Agreed.`;
  (globalThis as Record<string, unknown>).__quoteHistory = [
    { id: "answer-1", role: "assistant", text: "Water early." },
    { id: "sent-1", role: "user", text: sent },
  ];
  const h = await mountPane();
  try {
    await h.render();
    await h.waitFor(() => h.container.querySelector('[data-history-message-id="sent-1"]'));
    const bubble = h.container.querySelector('[data-history-message-id="sent-1"]')!;
    const quoteBlock = bubble.querySelector("blockquote");
    assert.ok(quoteBlock, "the reloaded echo renders the quote as a blockquote");
    assert.match(quoteBlock!.textContent ?? "", /Water early\./);
    assert.doesNotMatch(quoteBlock!.textContent ?? "", /Agreed\./, "the typed reply stays outside the blockquote in the echo");
    assert.doesNotMatch(bubble.textContent ?? "", /> assistant/, "no literal quote markers in the echo");
    assert.match(bubble.textContent ?? "", /Agreed\./, "the typed reply is visible in the echo");
  } finally {
    delete (globalThis as Record<string, unknown>).__quoteHistory;
    await h.close();
  }
});