import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { HistoryMessage } from "../src/types.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

// Rows follow the pinned history-row-classes-v1 fixture (shell_commands).
const fixture = JSON.parse(readFileSync(new URL("../../shared/test/fixtures/history-row-classes-v1.json", import.meta.url), "utf8"));
const shellCase = (name: string): HistoryMessage => fixture.shell_commands.find((entry: { name: string }) => entry.name === name).expected;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

async function mount(messages: readonly HistoryMessage[], latestMessagePaging = true) {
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
    messages: messages.map((message, index) => ({ ...message, id: `${message.id}-${index}`, timestamp: `2026-01-01T12:00:0${index}` })),
    latestMessagePaging, loading: false, viewportRef: { current: null }, messagePage: 0, messagePageCursors: [],
  } as unknown as import("../src/HistoryConversation.tsx").HistoryConversation;
  await act(async () => root.render(createElement(HistoryConversationView, { conversation, onJumpToLatest() {} })));
  return container as unknown as HTMLElement;
}

const blocks = (container: HTMLElement) => [...container.querySelectorAll('article[aria-label="Shell command"]')];
const text = (container: Element, selector: string) => container.querySelector(selector)?.textContent;

for (const [view, paging] of [["live", true], ["history", false]] as const) {
  test(`a shell command and its output render as one command block in ${view}`, async () => {
    const container = await mount([shellCase("input"), shellCase("output-stdout-and-stderr")], paging);
    assert.equal(blocks(container).length, 1, "the input row and its output row are one block");
    assert.equal(Boolean(container.querySelector(".history-bubble")), false, "no user bubble");
    const block = blocks(container)[0]!;
    assert.equal(text(block, ".shell-command-input"), "ls -la", "the command comes first");
    assert.equal(text(block, ".shell-command-stdout"), "total 0\n");
    assert.equal(text(block, ".shell-command-stderr"), "warning\n");
    assert.equal(Boolean(block.querySelector(".shell-command-truncated")), false);
    assert.equal(container.textContent?.includes("<bash-"), false, "no harness markup is shown");
  });
}

test("empty stderr is hidden and stdout keeps its bytes", async () => {
  const container = await mount([shellCase("input-multiline"), shellCase("output-multiline-bytes-kept")]);
  const block = blocks(container)[0]!;
  assert.equal(text(block, ".shell-command-input"), "echo a\necho b");
  assert.equal(text(block, ".shell-command-stdout"), "\n a \n\n");
  const stdoutOnly = await mount([shellCase("input"), shellCase("output-stdout-only-with-empty-stderr")]);
  assert.equal(Boolean(stdoutOnly.querySelector(".shell-command-stderr")), false, "empty stderr is not shown");
  assert.equal(text(stdoutOnly, ".shell-command-stdout"), "done\n");
});

test("stderr-only and empty output keep the command block without empty sections", async () => {
  const stderrOnly = await mount([shellCase("input"), shellCase("output-stderr-only")]);
  assert.equal(Boolean(stderrOnly.querySelector(".shell-command-stdout")), false);
  assert.equal(text(stderrOnly, ".shell-command-stderr"), "boom\n");
  const empty = await mount([shellCase("input"), shellCase("output-empty")]);
  assert.equal(blocks(empty).length, 1);
  assert.equal(text(empty, ".shell-command-input"), "ls -la");
  assert.equal(Boolean(empty.querySelector(".shell-command-stdout, .shell-command-stderr")), false);
});

test("truncated output says so", async () => {
  const output = shellCase("output-stdout-and-stderr");
  const container = await mount([shellCase("input"), { ...output, shell_command: { ...output.shell_command!, truncated: true } } as HistoryMessage]);
  assert.equal(text(container, ".shell-command-truncated"), "Output truncated");
});

test("a command still waiting for output and an output whose command is on an older page render alone", async () => {
  const waiting = await mount([shellCase("input")]);
  assert.equal(blocks(waiting).length, 1);
  assert.equal(text(waiting, ".shell-command-input"), "ls -la");
  const orphan = await mount([shellCase("output-stderr-only")]);
  assert.equal(blocks(orphan).length, 1);
  assert.equal(Boolean(orphan.querySelector(".shell-command-input")), false);
  assert.equal(text(orphan, ".shell-command-stderr"), "boom\n");
  const twice = await mount([shellCase("input"), shellCase("input-multiline"), shellCase("output-stderr-only")]);
  assert.equal(blocks(twice).length, 2, "output joins only the command directly before it");
  assert.equal(text(blocks(twice)[1]!, ".shell-command-stderr"), "boom\n");
  assert.equal(Boolean(blocks(twice)[0]!.querySelector(".shell-command-stderr")), false);
});

test("output separated from its command joins it only when one command is waiting", async () => {
  const assistant: HistoryMessage = { id: "turn", role: "assistant", text: "Still working" };
  const one = await mount([shellCase("input"), assistant, shellCase("output-stderr-only")]);
  assert.equal(blocks(one).length, 1);
  assert.equal(text(one, ".shell-command-input"), "ls -la");
  assert.equal(text(blocks(one)[0]!, ".shell-command-stderr"), "boom\n");
  assert.equal([...one.querySelectorAll("article")][0] === blocks(one)[0], true, "the block stays where the command was entered");
  const two = await mount([shellCase("input"), shellCase("input-multiline"), assistant, shellCase("output-stderr-only")]);
  assert.deepEqual(blocks(two).map(block => [text(block, ".shell-command-input"), text(block, ".shell-command-stderr")]),
    [["ls -la", undefined], ["echo a\necho b", undefined], [undefined, "boom\n"]], "an ambiguous output stands alone");
});

test("a later output does not join an older command once another output joined the newer one", async () => {
  const container = await mount([shellCase("input"), { id: "turn", role: "assistant", text: "Still working" },
    shellCase("input-multiline"), shellCase("output-stderr-only"), shellCase("output-stdout-only-with-empty-stderr")]);
  assert.deepEqual(blocks(container).map(block => [text(block, ".shell-command-input"),
    text(block, ".shell-command-stdout") ?? text(block, ".shell-command-stderr")]),
  [["ls -la", undefined], ["echo a\necho b", "boom\n"], [undefined, "done\n"]], "the later output stands alone");
});

test("an output owed to an overlapped command does not join a third command", async () => {
  const turn = (id: string): HistoryMessage => ({ id, role: "assistant", text: "Still working" });
  const container = await mount([shellCase("input"), turn("first"), shellCase("input-multiline"), shellCase("output-stderr-only"),
    shellCase("input"), turn("second"), shellCase("output-stdout-only-with-empty-stderr")]);
  assert.deepEqual(blocks(container).map(block => [text(block, ".shell-command-input"),
    text(block, ".shell-command-stdout") ?? text(block, ".shell-command-stderr")]),
  [["ls -la", undefined], ["echo a\necho b", "boom\n"], ["ls -la", undefined], [undefined, "done\n"]], "the last output stands alone");
});

test("a reply that merely contains shell tags stays an ordinary message", async () => {
  const lookalike = fixture.shell_commands.find((entry: { name: string }) => entry.name === "malformed-input-leading-prose");
  assert.equal(lookalike.outcome, "plain_row");
  const container = await mount([{ id: "lookalike", role: "user", text: lookalike.content }]);
  assert.equal(blocks(container).length, 0);
  assert.equal(Boolean(container.querySelector(".history-bubble")), true);
  const raw = await mount([{ id: "raw", role: "user", text: "<bash-input>ls</bash-input>" }]);
  assert.equal(blocks(raw).length, 0, "only the row class makes a command block");
});
