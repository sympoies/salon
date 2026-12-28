import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseSessionNotice } from "@agent-console/shared";
import { ordinaryMessages, validNotices, wrappedNonNotices, header } from "./support/sessionNoticeFixtures.ts";
import { renderToStaticMarkup } from "react-dom/server";
import { createUiSsrHarness, type UiSsrHarness } from "./support/ssr.ts";

const raw = '<!-- agent-notice:v1 kind=mailbox source=fixture id=sample-1 -->\n\nSynthetic update\n\n**Full body**';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

async function mount(text: string, latestMessagePaging = true, role = "user", rowClass?: string, extension?: import("../src/extensions.tsx").UiExtension,
  ssr = createUiSsrHarness({ ssr: { noExternal: ["markdown-to-jsx"] } })) {
  const window = new Window({ url: "http://localhost" });
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  cleanups.push(async () => { await act(async () => root.unmount()); await ssr.close(); Object.assign(globalThis, previous); window.close(); });
  const { HistoryConversationView } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
  const conversation = {
    session: { machine: "fixture", id: "sample", provider: "codex" },
    messages: [{ id: "notice", role, text, row_class: rowClass, timestamp: "2026-01-01T12:00:00" }],
    latestMessagePaging, loading: false, viewportRef: { current: null }, messagePage: 0, messagePageCursors: [],
  } as unknown as import("../src/HistoryConversation.tsx").HistoryConversation;
  const { UiExtensionsProvider, createUiExtensionRegistry } = await ssr.loadModule<typeof import("../src/extensions.tsx")>("/src/extensions.tsx");
  await act(async () => root.render(createElement(UiExtensionsProvider, { registry: createUiExtensionRegistry(extension ? [extension] : []) }, createElement(HistoryConversationView, { conversation, onJumpToLatest() {} }))));
  return { container: container as unknown as HTMLElement, window, ssr, root };
}

test("multiline notices start collapsed and expand in live and history", async () => {
  for (const live of [true, false]) {
    const { container, window } = await mount(raw, live, "user", "notice");
    assert.doesNotMatch(container.textContent ?? "", /<!-- agent-notice:/);
    assert.match(container.textContent ?? "", /Mailbox.*12:00.*Synthetic update/s);
    assert.doesNotMatch(container.textContent ?? "", /Full body/);
    const button = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
    assert.ok(button);
    assert.equal(button.getAttribute("aria-expanded"), "false");
    await act(async () => button.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
    assert.equal(button.getAttribute("aria-expanded"), "true");
    assert.equal(container.querySelector(".session-notice-body strong")?.textContent, "Full body");
    assert.equal(Boolean(container.querySelector(".history-bubble")), false);
  }
});

test("single-line notices have no expander", async () => {
  const { container } = await mount(`${header}\n\nOnly one line`, true, "user", "notice");
  assert.match(container.textContent ?? "", /Only one line/);
  assert.equal(Boolean(container.querySelector("button[aria-expanded]")), false);
});


test("a notice-role message renders once as the same System notice as a user message with the header", async () => {
  const asNotice = await mount(raw, true, "notice");
  const asUser = await mount(raw, true, "user", "notice");
  assert.equal(asNotice.container.querySelectorAll("article").length, 1);
  assert.equal(asNotice.container.querySelectorAll(".session-notice-preview").length, 1);
  assert.equal(asNotice.container.querySelector("article")?.getAttribute("aria-label"), "System notice");
  assert.equal(Boolean(asNotice.container.querySelector(".history-bubble")), false);
  assert.equal(asNotice.container.querySelector("article")?.outerHTML, asUser.container.querySelector("article")?.outerHTML);
  assert.doesNotMatch(asNotice.container.textContent ?? "", /<!-- agent-notice:/);
});

test("strict draft corpus preserves body bytes and extracts plain metadata", () => {
  for (const fixture of validNotices) {
    const { name, raw, ...expected } = fixture;
    assert.deepEqual(parseSessionNotice(raw), expected, name);
  }
  for (const fixture of [...ordinaryMessages, ...wrappedNonNotices]) assert.equal(parseSessionNotice(fixture.raw), null, fixture.name);
  const fields = { kind: "k".repeat(48), source: "s".repeat(64), id: "I".repeat(96) };
  const envelope = (values: typeof fields) => `<!-- agent-notice:v1 kind=${values.kind} source=${values.source} id=${values.id} -->\n\nBody`;
  assert.deepEqual(parseSessionNotice(envelope(fields)), { ...fields, body: "Body" });
  for (const field of ["kind", "source", "id"] as const) {
    assert.equal(parseSessionNotice(envelope({ ...fields, [field]: fields[field] + "x" })), null, `${field} limit`);
  }
});

// A long prompt as Claude records it: one user turn, the whole text in one paste wrapper.
test("a long notice in a Claude paste wrapper parses like the unwrapped one", () => {
  const notice = '<!-- agent-notice:v1 kind=dispatch.bootstrap source=coordinator id=run-7 -->\n\n[bootstrap]\nStart the task.\n- Report back when done.\n';
  const record = { type: "user", message: { role: "user", content: `<pasted_content id="641f">\n${notice}\n</pasted_content id="641f">` } };
  const wrapped = parseSessionNotice(record.message.content);
  assert.deepEqual(wrapped, { kind: "dispatch.bootstrap", source: "coordinator", id: "run-7", body: "[bootstrap]\nStart the task.\n- Report back when done.\n" });
  assert.deepEqual(wrapped, parseSessionNotice(notice));
});

test("non-notices keep the exact existing Markdown and paste-unwrapping display", async () => {
  let server: UiSsrHarness | undefined;
  for (const fixture of ordinaryMessages) {
    const { container, ssr } = await mount(fixture.raw, true, "user", undefined, undefined, server);
    server = ssr;
    const { MessageMarkdown } = await ssr.loadModule<typeof import("../src/MessageMarkdown.tsx")>("/src/MessageMarkdown.tsx");
    const { unwrapPastedContent } = await ssr.loadModule<typeof import("../src/pastedContent.ts")>("/src/pastedContent.ts");
    assert.equal(Boolean(container.querySelector(".session-notice")), false, fixture.name);
    const expected = renderToStaticMarkup(createElement(MessageMarkdown, { text: unwrapPastedContent(fixture.raw) }));
    assert.equal(container.querySelector(".history-bubble")?.innerHTML, expected, fixture.name);
  }
});

for (const [kind, label] of [["mailbox", "Mailbox"], ["mailbox.wake", "Mailbox"], ["mailbox.alert", "Mailbox"],
    ["mailbox.bounce", "Mailbox"], ["schedule.pulse", "Scheduled update"], ["schedule.patrol", "Scheduled update"],
    ["schedule.tick", "Scheduled update"], ["compact.reminder", "Context"], ["compact.resume", "Context"],
    ["runtime.resume", "Resume"], ["dispatch.bootstrap", "Dispatch"], ["dispatch.role", "Dispatch"],
    ["monitoring.service", "Monitoring"], ["monitoring.mirror", "Monitoring"], ["monitoring.delivery", "Monitoring"],
    ["role.restart", "Role"], ["role.unavailable", "Role"], ["session.handover", "Session"],
    ["unknown", "System notice"], ["constructor", "System notice"], ["constructor.admin", "System notice"],
    ["mailboxes", "System notice"], ["scheduled.pulse", "System notice"], ["schedule", "System notice"],
    ["system.admin", "System notice"]]) {
  test(`${kind} renders as ${label} in live and history notices`, async () => {
    for (const latestMessagePaging of [true, false]) {
      const { container, window } = await mount(`<!-- agent-notice:v1 kind=${kind} source=fixture.admin -->\n\nBody`, latestMessagePaging, "user", "notice");
      assert.equal(container.querySelector(".session-notice-label")?.textContent, label);
      assert.match(container.textContent ?? "", /Body/);
      assert.equal(Boolean(container.querySelector("script, b")), false);
      // The raw fields remain plain text in this mounted view.
      assert.equal(window.document.querySelectorAll(".session-notice").length, 1);
    }
  });
}

test("failed notice child renders the parsed body without exposing the envelope", async () => {
  const previous = console.error;
  console.error = () => {};
  try {
    const { container, ssr, root } = await mount(raw, true, "user", "notice");
    const { SessionNotice } = await ssr.loadModule<typeof import("../src/SessionNotice.tsx")>("/src/SessionNotice.tsx");
    function FailedAttachment(): never { throw Error("Synthetic rendering failure"); }
    await act(async () => root.render(createElement(SessionNotice, {
      notice: parseSessionNotice(raw)!, raw, time: "12:00", suppressImages: false,
      children: createElement(FailedAttachment),
    })));
    const button = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => button.click());
    assert.match(container.textContent ?? "", /Synthetic update/);
    assert.match(container.textContent ?? "", /\*\*Full body\*\*/);
    assert.doesNotMatch(container.textContent ?? "", /agent-notice:v1/);
  } finally { console.error = previous; }
});


test("leading blank lines do not leave empty blocks before the body", async () => {
  const { container } = await mount(`${header}\n\n\n   \nFirst readable line\nSecond line`, true, "user", "notice");
  assert.equal(container.querySelector(".session-notice-first-line")?.textContent, "First readable line");
});

const previewCases = [
  ["- first point", "first point"],
  ["* star", "star"],
  ["+ plus", "plus"],
  ["1. ordered", "ordered"],
  ["> quoted", "quoted"],
  ["# Title", "Title"],
  ["- [ ] task", "task"],
  ["> - [x] done", "done"],
  ["# >90% complete", ">90% complete"],
  ["# - draft item", "- draft item"],
] as const;

test("the collapsed preview renders a marked first line as plain inline text", async () => {
  for (const [line, expected] of previewCases) {
    const { container } = await mount(`<!-- agent-notice:v1 kind=mailbox source=fixture -->\n\n${line}\nsecond line`, true, "user", "notice");
    const preview = container.querySelector(".session-notice-first-line");
    // Compare tag names, not elements: formatting a happy-dom element in a failed
    // assertion message never returns.
    const blockTags = ["ul", "ol", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "input"];
    const found = blockTags.filter(tag => preview?.querySelector(tag));
    assert.deepEqual(found, [], `enveloped preview of ${line} carries no block element`);
    assert.equal(preview?.textContent?.trim(), expected, `enveloped preview of ${line}`);
  }
});

test("the classified plain notice preview strips the same leading block markers", async () => {
  for (const [line, expected] of [previewCases[0]!, previewCases[4]!, previewCases[5]!, previewCases[8]!, previewCases[9]!]) {
    const { container } = await mount(`${line}\nsecond line`, true, "notice", "notice");
    const preview = container.querySelector(".session-notice-first-line");
    const blockTags = ["ul", "ol", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "input"];
    const found = blockTags.filter(tag => preview?.querySelector(tag));
    assert.deepEqual(found, [], `plain preview of ${line} carries no block element`);
    assert.equal(preview?.textContent?.trim(), expected, `plain preview of ${line}`);
  }
});

test("a single-line notice with heading content renders literal text and no toggle", async () => {
  const cases: Array<[string, string]> = [
    [`<!-- agent-notice:v1 kind=mailbox source=fixture -->\n\n# >90% complete`, "user"],
    [`# >90% complete`, "notice"],
  ];
  for (const [text, role] of cases) {
    const { container } = await mount(text, true, role, "notice");
    const preview = container.querySelector(".session-notice-first-line");
    const blockTags = ["ul", "ol", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "input"];
    assert.deepEqual(blockTags.filter(tag => preview?.querySelector(tag)), [], `${text} preview has no block element`);
    assert.equal(preview?.textContent?.trim(), ">90% complete");
    assert.equal(Boolean(container.querySelector("button[aria-expanded]")), false, `${text} single-line notice has no toggle`);
  }
});

test("an expanded list-first-line notice body still renders the list", async () => {
  const { container, window } = await mount("<!-- agent-notice:v1 kind=mailbox source=fixture -->\n\n- first point\n- second point", true, "user", "notice");
  const button = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
  assert.ok(button);
  await act(async () => button.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
  const items = [...(container.querySelectorAll(".session-notice-body ul li"))].map(item => item.textContent);
  assert.deepEqual(items, ["first point", "second point"]);
});

test("voice messages stay ordinary human messages, plain or quoted (#243)", async () => {
  for (const text of ["🎙️ one\ntwo", "🎙️ (Fast) one", "> 🎙️ (Fast) one\n> two", "typed\n\n> 🎙️ one\n> two"]) {
    assert.equal(parseSessionNotice(text), null, text);
    const { container } = await mount(text);
    assert.equal(Boolean(container.querySelector(".session-notice")), false, text);
    assert.ok(container.querySelector(".history-message.is-user"), `${text} is shown as the user's message`);
  }
});

test("a compaction without summary text is a plain notice with no expand control", async () => {
  const fixture = JSON.parse((await import("node:fs")).readFileSync(new URL("../../shared/test/fixtures/history-row-classes-v1.json", import.meta.url), "utf8"));
  const row = fixture.compactions.find((item: { name: string }) => item.name === "codex-no-summary").expected;
  assert.equal(row.text, "");
  const { container } = await mount(row.text, true, row.role, row.row_class);
  assert.equal(Boolean(container.querySelector("details")), false);
  assert.equal(Boolean(container.querySelector("summary")), false);
  assert.match(container.querySelector(".session-notice")?.textContent ?? "", /Context compacted/);
});

test("classified compactions fold summaries and classified notices stay boxless", async () => {
  for (const provider of ["claude", "codex"]) {
    const fixture = JSON.parse((await import("node:fs")).readFileSync(new URL("../../shared/test/fixtures/history-row-classes-v1.json", import.meta.url), "utf8"));
    const entry = fixture.compactions.find((item: { provider: string; expected: unknown }) => item.provider === provider && (Array.isArray(item.expected) ? item.expected.length : item.expected));
    const row = Array.isArray(entry.expected) ? entry.expected[0] : entry.expected;
    const { container } = await mount(row.text, true, row.role, row.row_class);
    const fold = container.querySelector("details");
    assert.ok(fold);
    assert.equal(fold.open, false);
    await act(async () => { fold.open = true; });
    assert.equal(fold.open, true);
    assert.match(fold.textContent ?? "", /Synthetic compact summary/);
    assert.equal(Boolean(container.querySelector(".history-bubble")), false);
  }
  const fixture = JSON.parse((await import("node:fs")).readFileSync(new URL("../../shared/test/fixtures/history-row-classes-v1.json", import.meta.url), "utf8"));
  const noticeRow = fixture.notice_recognition.find((entry: { expected: { row_class?: string } | null }) => entry.expected?.row_class === "notice").expected;
  const notice = await mount(noticeRow.text, true, noticeRow.role, noticeRow.row_class);
  assert.equal(Boolean(notice.container.querySelector(".history-bubble")), false);
  assert.match(notice.container.textContent ?? "", /Synthetic summary/);
  const lookalike = await mount("Mailbox: agent-session message inbox");
  assert.ok(lookalike.container.querySelector(".history-bubble"));
  const envelopeLookalike = await mount(raw);
  assert.ok(envelopeLookalike.container.querySelector(".history-bubble"));
  const wins = await mount("/compact", true, "user", "notice");
  assert.equal(Boolean(wins.container.querySelector(".runtime-command")), false);
});


const resetCard = "# Resume card\n\nContinue the synthetic task.\n\nSecond paragraph of the card.";

test("a classified plain notice such as the post-clear card starts collapsed, expands, and copies in full", async () => {
  for (const live of [true, false]) {
    const { container, window } = await mount(resetCard, live, "notice", "notice");
    assert.equal(Boolean(container.querySelector(".history-bubble")), false);
    assert.equal(container.querySelector("article")?.getAttribute("aria-label"), "System notice");
    assert.doesNotMatch(container.textContent ?? "", /Second paragraph/);
    const button = container.querySelector<HTMLButtonElement>("button[aria-expanded]");
    assert.ok(button);
    assert.equal(button.getAttribute("aria-expanded"), "false");
    await act(async () => button.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
    assert.match(container.textContent ?? "", /Second paragraph/);
    const copied: Record<string, string> = {};
    const event = new window.Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { setData: (type: string, value: string) => { copied[type] = value; } } });
    container.querySelector(".session-notice")!.dispatchEvent(event as unknown as Event);
    assert.equal(copied["text/plain"], resetCard);
  }
});

test("a person's own message with the same text stays a user bubble", async () => {
  const { container } = await mount(resetCard, true, "user");
  assert.ok(container.querySelector(".history-message.is-user .history-bubble"));
  assert.equal(Boolean(container.querySelector(".session-notice")), false);
});

test("conversation presentation applies to user and notice rows in live and history", async () => {
  const extension: import("../src/extensions.tsx").UiExtension = { id: "fixture", conversationRow: (row) => row.kind === "user"
    ? { label: "Source", text: row.text.replace(/^\[source\] /, "") }
    : { summary: "Brief update" } };
  for (const live of [true, false]) {
    const user = await mount("[source] Original message", live, "user", undefined, extension);
    assert.equal(user.container.querySelector(".history-message.is-user")?.textContent?.includes("Source"), true);
    assert.match(user.container.querySelector(".history-bubble")?.textContent ?? "", /^Original message$/);
    const copied: Record<string, string> = {};
    const event = new user.window.Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { setData: (type: string, value: string) => { copied[type] = value; } } });
    user.container.querySelector(".history-bubble")!.dispatchEvent(event as unknown as Event);
    assert.equal(copied["text/plain"], "[source] Original message");
    const notice = await mount(raw, live, "user", "notice", extension);
    const disclosure = notice.container.querySelector("details");
    assert.ok(disclosure);
    assert.equal(disclosure.open, false);
    assert.match(disclosure.querySelector("summary")?.textContent ?? "", /Brief update/);
    disclosure.open = true;
    assert.match(disclosure.textContent ?? "", /Full body/);
  }
});

test("empty and throwing presentation hooks preserve default rows", async () => {
  for (const [text, role, rowClass] of [["Plain message", "user", undefined], [raw, "user", "notice"]] as const) {
    const plain = await mount(text, true, role, rowClass);
    for (const extension of [{ id: "empty", conversationRow: () => undefined }, { id: "throws", conversationRow: () => { throw Error("fixture"); } }]) {
      const actual = await mount(text, true, role, rowClass, extension);
      assert.equal(actual.container.querySelector("article")?.outerHTML, plain.container.querySelector("article")?.outerHTML);
    }
  }
});

for (const [name, result] of [["primitive", "bad"], ["wrong field type", { label: "Source", text: { bad: true } }]] as const) {
  test(`malformed presentation ${name} falls back to default`, async () => {
    const plain = await mount("Plain message");
    const extension = { id: "malformed", conversationRow: () => result } as unknown as import("../src/extensions.tsx").UiExtension;
    const actual = await mount("Plain message", true, "user", undefined, extension);
    assert.equal(actual.container.querySelector("article")?.outerHTML, plain.container.querySelector("article")?.outerHTML);
  });
}
