import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createUiSsrHarness } from "./support/ssr.ts";
import { normalizeHistoryTextParts } from "@agent-console/shared";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

async function mount(messages: readonly unknown[]) {
  const window = new Window({ url: "http://localhost" });
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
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

test("summary text parts render as collapsed reasoning rows", async () => {
  const container = await mount([{ id: "a1", role: "assistant", text: "**Reasoning** step\nSecond thought\nAnswer", text_parts: [
    { text: "**Reasoning** step", presentation: "summary" },
    { text: "Second thought", presentation: "summary" },
    { text: "Answer" },
  ] }]);
  const folds = container.querySelectorAll("details.history-summary");
  assert.equal(folds.length, 2, "one collapsed row per reasoning part");
  for (const fold of folds) assert.equal((fold as HTMLDetailsElement).open, false, "collapsed by default");
  const summaries = container.querySelectorAll("details.history-summary > summary");
  assert.match(summaries[0]?.textContent ?? "", /Thinking/);
  assert.match(summaries[0]?.textContent ?? "", /18 chars/);
  assert.match(summaries[1]?.textContent ?? "", /14 chars/);
  const bubble = container.querySelector(".history-bubble");
  assert.equal(bubble?.textContent, "Answer", "reasoning stays out of the answer bubble");
  const fold = folds[0] as HTMLDetailsElement;
  await act(async () => { fold.open = true; });
  assert.equal(fold.querySelector(".conversation-tool-body strong")?.textContent, "Reasoning", "expanding renders the reasoning as Markdown");
});

test("plain text parts render exactly as a history without them", async () => {
  const withParts = await mount([{ id: "a1", role: "assistant", text: "Hello", text_parts: [{ text: "Hello" }] }]);
  const withoutParts = await mount([{ id: "a1", role: "assistant", text: "Hello" }]);
  assert.equal(withParts.querySelectorAll("details").length, 0, "no disclosure without reasoning parts");
  assert.equal(withParts.querySelector("article")?.outerHTML, withoutParts.querySelector("article")?.outerHTML);
  assert.equal(withParts.querySelector(".history-bubble")?.textContent, "Hello");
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
  assert.equal(container.querySelectorAll("details.history-summary").length, 2, "both reasoning parts render collapsed");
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
  assert.equal(bubble?.textContent, answer, "the dropped answer is recovered without repeating the reasoning");
});