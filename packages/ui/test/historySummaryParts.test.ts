import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { bubbleText } from "./support/bubbleText.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import { normalizeHistoryTextParts } from "@agent-console/shared";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

const SHORT_REASONING = "Short.";
const LONG_REASONING = "Root cause found: the board page drops the continuity grant while the session list reconciles. ".repeat(6);

async function mount(messages: readonly unknown[], thinkingMode?: string) {
  const window = new Window({ url: "http://localhost" });
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const stored = new Map<string, string>();
  if (thinkingMode !== undefined) stored.set("ac.thinkingBlocks", thinkingMode);
  Object.defineProperty(window, "localStorage", { configurable: true, value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  } });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const ssr = createUiSsrHarness({ ssr: { noExternal: ["markdown-to-jsx"] } });
  cleanups.push(async () => { await act(async () => root.unmount()); await ssr.close(); Object.assign(globalThis, previous); window.close(); });
  const { HistoryConversationView } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
  const conversation = {
    session: { machine: "fixture", id: "sample", provider: "claude" },
    messages,
    latestMessagePaging: false, loading: false, viewportRef: { current: null }, messagePage: 0, messagePageCursors: [],
  } as unknown as import("../src/HistoryConversation.tsx").HistoryConversation;
  await act(async () => root.render(createElement(HistoryConversationView, { conversation, onJumpToLatest() {} })));
  return container as unknown as HTMLElement;
}

test("summary text parts render as reasoning rows; the default opens short reasoning", async () => {
  const container = await mount([{ id: "a1", role: "assistant", text: "**Reasoning** step\nSecond thought\nAnswer", text_parts: [
    { text: "**Reasoning** step", presentation: "summary" },
    { text: "Second thought", presentation: "summary" },
    { text: "Answer" },
  ] }]);
  const folds = container.querySelectorAll("details.history-summary");
  assert.equal(folds.length, 2, "one row per reasoning part");
  for (const fold of folds) assert.equal((fold as HTMLDetailsElement).open, true, "short reasoning starts expanded by default");
  const summaries = container.querySelectorAll("details.history-summary > summary");
  assert.match(summaries[0]?.textContent ?? "", /Thinking/);
  assert.match(summaries[0]?.textContent ?? "", /18 chars/);
  assert.match(summaries[1]?.textContent ?? "", /14 chars/);
  const previews = container.querySelectorAll("details.history-summary summary > .history-summary-preview");
  assert.equal(previews.length, 2, "one preview per reasoning row");
  assert.equal(previews[0]?.textContent, "**Reasoning** step", "the preview carries the reasoning start");
  assert.equal(previews[1]?.textContent, "Second thought");
  const bubble = container.querySelector(".history-bubble");
  assert.equal(bubbleText(bubble), "Answer", "reasoning stays out of the answer bubble");
  assert.equal(folds[0]?.querySelector(".conversation-tool-body strong")?.textContent, "Reasoning", "the body renders the reasoning as Markdown");
});

test("the Thinking blocks setting decides the initial state of reasoning rows", async () => {
  const messages = [{ id: "a1", role: "assistant", text: `${SHORT_REASONING}\n${LONG_REASONING}\nAnswer`, text_parts: [
    { text: SHORT_REASONING, presentation: "summary" },
    { text: LONG_REASONING, presentation: "summary" },
    { text: "Answer" },
  ] }];
  const cases: ReadonlyArray<readonly [string | undefined, boolean[], string]> = [
    [undefined, [true, false], "unset storage uses the Collapse long default"],
    ["collapse-long", [true, false], "Collapse long opens the short part and folds the long part"],
    ["expanded", [true, true], "Expanded opens every part"],
    ["collapsed", [false, false], "Collapsed folds every part"],
    ["not-a-mode", [true, false], "an unknown stored value falls back to the default"],
  ];
  for (const [mode, expected, label] of cases) {
    const container = await mount(messages, mode);
    const opens = [...container.querySelectorAll("details.history-summary")].map(fold => (fold as HTMLDetailsElement).open);
    assert.deepEqual(opens, expected, label);
    const counts = [...container.querySelectorAll("details.history-summary .conversation-tool-input")].map(node => node.textContent);
    assert.deepEqual(counts, ["6 chars", "570 chars"], "the count stays on the row");
  }
});

test("a collapsed reasoning row previews the reasoning start inside the summary", async () => {
  const container = await mount([{ id: "a1", role: "assistant", text: `${SHORT_REASONING}\nAnswer`, text_parts: [
    { text: SHORT_REASONING, presentation: "summary" },
    { text: "Answer" },
  ] }], "collapsed");
  const fold = container.querySelector("details.history-summary") as HTMLDetailsElement;
  assert.equal(fold.open, false, "Collapsed mode starts folded");
  const preview = fold.querySelector("summary > .history-summary-preview");
  assert.ok(preview, "the preview sits in the summary row");
  assert.equal(preview?.textContent, SHORT_REASONING, "the preview shows the reasoning start");
});

test("plain text parts render exactly as a history without them", async () => {
  const withParts = await mount([{ id: "a1", role: "assistant", text: "Hello", text_parts: [{ text: "Hello" }] }]);
  const withoutParts = await mount([{ id: "a1", role: "assistant", text: "Hello" }]);
  assert.equal(withParts.querySelectorAll("details").length, 0, "no disclosure without reasoning parts");
  assert.equal(withParts.querySelector("article")?.outerHTML, withoutParts.querySelector("article")?.outerHTML);
  assert.equal(bubbleText(withParts.querySelector(".history-bubble")), "Hello");
});

test("a history without presentation is unchanged", async () => {
  const container = await mount([
    { id: "u1", role: "user", text: "hello" },
    { id: "a1", role: "assistant", text: "Answer" },
    { id: "a2", role: "assistant", text: "Done", tool_parts: [
      { kind: "tool_call", id: "t1", call_id: "t1", name: "exec_command", input_summary: "pnpm test", status: "ok" },
    ] },
  ]);
  assert.equal(container.querySelectorAll("details").length, 0, "no reasoning rows appear");
  assert.equal(container.querySelectorAll(".history-bubble").length, 3);
  assert.equal(container.querySelectorAll("button.conversation-tool-toggle").length, 1, "tool disclosures keep their own rendering");
});

test("a reasoning-only row keeps the answer bubble hidden", async () => {
  // A row whose parts are all reasoning (no answer part ever existed) is not
  // truncated: the row text is exactly the reasoning, so no bubble may show it.
  const container = await mount([{ id: "a1", role: "assistant", text: "**Reasoning** step\nSecond thought", text_parts: [
    { text: "**Reasoning** step", presentation: "summary" },
    { text: "Second thought", presentation: "summary" },
  ] }]);
  assert.equal(container.querySelectorAll("details.history-summary").length, 2, "both reasoning parts render as rows");
  // Primitive comparison only: inspecting a failed DOM element in an assertion
  // message walks the whole window graph and exhausts memory.
  assert.equal(container.querySelectorAll(".history-bubble").length, 0, "reasoning does not leak into an answer bubble");
});

test("over-budget answer part falls back to the text the budget dropped", async () => {
  // A large reasoning part exhausts the 64 KiB serialized parts budget, so the
  // normalizer drops the later answer part while the row text still carries it.
  const summary = "思".repeat(15000);
  const answer = "答".repeat(10000);
  const normalized = normalizeHistoryTextParts([
    { text: summary, presentation: "summary" },
    { text: answer },
  ]);
  assert.equal(normalized.length, 1, "the parts budget drops the answer, keeping the reasoning");
  assert.equal(normalized[0]?.presentation, "summary");
  const container = await mount([{ id: "a1", role: "assistant", text: summary + "\n" + answer, text_parts: normalized }]);
  assert.equal(container.querySelectorAll("details.history-summary").length, 1, "the surviving reasoning part still renders");
  const bubble = container.querySelector(".history-bubble");
  assert.equal(bubbleText(bubble), answer, "the dropped answer is recovered without repeating the reasoning");
});