import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { listSessions } from "../src/api.ts";
import { mergeRefreshedSession } from "../src/sessionRefresh.ts";
import { jsonResponse, restoreFetch, setFetchMock } from "./fetchHelper.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

const mailbox = (overrides: Record<string, unknown> = {}) => ({
  schema_version: "agent-session.mailbox-read-event.v1",
  message_id: "m-1",
  sender: { kind: "session", machine: "machine-a", session_id: "sender-1" },
  category: "handoff", state: "read", read_at: "2026-11-02T01:02:03.456Z", acknowledged_at: null, revision: 1,
  availability: "complete",
  body_prefix: "none",
  ...overrides,
});
const eventText = (body: string) => `<!-- agent-notice:v1 kind=mailbox.read source=agent-session id=m-1 -->\n\n${body}`;
const timeline = (event: Record<string, unknown>) => [
  { id: "u1", role: "user", text: "Please review", timestamp: "2026-11-02T01:00:00.000Z" },
  { id: "h-1-m-1-mailbox", role: "notice", timestamp: "2026-11-02T01:02:03.456Z", ...event },
  { id: "a1", role: "assistant", text: "Reviewing now", timestamp: "2026-11-02T01:03:00.000Z" },
];

async function mount(messages: unknown[], storage?: Record<string, string>, resolveSenderTitle?: (machine: string, id: string) => { display: string; accessible: string } | undefined) {
  const window = new Window({ url: "http://localhost" });
  const saved = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  for (const [key, value] of Object.entries(storage ?? {})) window.localStorage.setItem(key, value);
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const ssr = createUiSsrHarness({ ssr: { noExternal: ["markdown-to-jsx"] } });
  cleanups.push(async () => { await act(async () => root.unmount()); await ssr.close(); Object.assign(globalThis, saved); window.close(); });
  const { HistoryConversationView } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
  const conversation = {
    session: { machine: "fixture", id: "sample", provider: "codex" }, messages,
    latestMessagePaging: true, loading: false, viewportRef: { current: null }, messagePage: 0, messagePageCursors: [],
  } as unknown as import("../src/HistoryConversation.tsx").HistoryConversation;
  await act(async () => root.render(createElement(HistoryConversationView, { conversation, resolveSenderTitle, onJumpToLatest() {} })));
  return { window, container: container as unknown as HTMLElement, ssr };
}

test("a mailbox read event is a boxless row at its timeline position with sender, category and time", async () => {
  const { container } = await mount(timeline({ text: eventText("**Review** the change"), mailbox: mailbox() }));
  const articles = [...container.querySelectorAll("article")];
  assert.equal(articles.length, 3);
  const row = articles[1]!;
  assert.ok(row.matches(".history-message.is-notice"), "the event sits between the two messages around it");
  assert.ok(row.querySelector(".session-notice.mailbox-event"), "same boxless style as session notices");
  assertNoElement(row, ".history-bubble");
  const summary = row.querySelector("summary")!;
  assert.match(summary.textContent ?? "", /sender-1/);
  assert.doesNotMatch(summary.textContent ?? "", /machine-a/);
  assert.match(row.querySelector(".mailbox-event-body")?.textContent ?? "", /sender-1 · machine-a/);
  assert.match(summary.textContent ?? "", /handoff/);
  assert.ok(summary.querySelector("time"), "the event time is shown");
  assert.match(summary.getAttribute("aria-label") ?? "", /Read/);
});

test("the row starts collapsed and expands to the full body rendered as Markdown without raw HTML", async () => {
  const { container, window } = await mount(timeline({ text: eventText("**Review** the change\n\n<script>alert(1)</script>\n\n- item"), mailbox: mailbox() }));
  const details = container.querySelector<HTMLDetailsElement>("details.mailbox-event-disclosure")!;
  assert.equal(details.open, false, "collapsed by default");
  await act(async () => { details.querySelector("summary")!.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
  assert.equal(details.open, true);
  const body = details.querySelector(".mailbox-event-body")!;
  assert.equal(body.querySelector("strong")?.textContent, "Review");
  assert.equal(body.querySelectorAll("li").length, 1);
  assertNoElement(body, "script");
  assert.match(body.textContent ?? "", /<script>alert\(1\)<\/script>/);
});

test("a leading-marker body loses exactly one LF and shows as plain text, never as a nested notice", async () => {
  const nested = "<!-- agent-notice:v1 kind=mailbox source=peer -->\n\nnested **body**\n";
  const { container } = await mount(timeline({ text: eventText(`\n${nested}`), mailbox: mailbox({ body_prefix: "lf" }) }), { "ac.mailboxRowsExpanded": "1" });
  const body = container.querySelector(".mailbox-event-body")!;
  assert.equal(body.querySelector("pre")?.textContent, nested, "the stored body byte for byte");
  assert.equal(container.querySelectorAll(".session-notice").length, 1, "no nested notice");
  assertNoElement(body, "strong");
  const plain = await mount(timeline({ text: eventText("\nkept"), mailbox: mailbox() }), { "ac.mailboxRowsExpanded": "1" });
  assert.match(plain.container.querySelector(".mailbox-event-body")?.textContent ?? "", /kept/);
});

test("the per-device setting makes rows start expanded", async () => {
  const { container } = await mount(timeline({ text: eventText("Body"), mailbox: mailbox() }), { "ac.mailboxRowsExpanded": "1" });
  assert.equal(container.querySelector<HTMLDetailsElement>("details.mailbox-event-disclosure")!.open, true);
});

test("an acknowledged event shows its state, and an event without a body shows fixed text", async () => {
  const acked = await mount(timeline({ text: eventText("Body"), mailbox: mailbox({ state: "acknowledged", acknowledged_at: "2026-11-02T01:05:00.000Z", revision: 2 }) }));
  assert.match(acked.container.querySelector("summary")?.getAttribute("aria-label") ?? "", /Acknowledged/);
  const empty = await mount(timeline({ text: eventText(""), mailbox: mailbox() }), { "ac.mailboxRowsExpanded": "1" });
  assert.match(empty.container.querySelector(".mailbox-event-body")?.textContent ?? "", /Message body unavailable/);
});

test("an older server or an event without valid mailbox fields renders as a plain notice, as before", async () => {
  const { container } = await mount(timeline({ text: eventText("Plain **notice**") }));
  assertNoElement(container, ".mailbox-event");
  assert.ok(container.querySelector(".session-notice"), "the existing notice rendering");
  assert.match(container.textContent ?? "", /Plain notice/);
});

test("the mailbox row setting persists on the device and defaults to collapsed", async () => {
  const window = new Window({ url: "http://localhost" });
  const saved = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const ssr = createUiSsrHarness();
  cleanups.push(async () => { await ssr.close(); Object.assign(globalThis, saved); window.close(); });
  const { MailboxRowSettings } = await ssr.loadModule<typeof import("../src/MailboxRowSettings.tsx")>("/src/MailboxRowSettings.tsx");
  const mountSettings = async () => {
    const container = window.document.createElement("div");
    window.document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(createElement(MailboxRowSettings)));
    return { container: container as unknown as HTMLElement, unmount: () => act(async () => root.unmount()) };
  };
  const first = await mountSettings();
  const toggle = () => first.container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Mailbox rows start expanded"]')!;
  assert.equal(toggle().getAttribute("aria-checked"), "false");
  await act(async () => { toggle().click(); });
  assert.equal(toggle().getAttribute("aria-checked"), "true");
  assert.equal(window.localStorage.getItem("ac.mailboxRowsExpanded"), "1");
  await first.unmount();
  const second = await mountSettings();
  assert.equal(second.container.querySelector('[role="switch"][aria-label="Mailbox rows start expanded"]')!.getAttribute("aria-checked"), "true");
  await act(async () => { second.container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Mailbox rows start expanded"]')!.click(); });
  assert.equal(window.localStorage.getItem("ac.mailboxRowsExpanded"), null);
});

test("sender titles are resolved per machine and full details remain accessible", async () => {
  const resolve = (machine: string, id: string) => machine === "machine-a" && id === "sender-123456" ? { display: "Review coordinator", accessible: "Review coordinator" } : undefined;
  for (const [sender, visible] of [
    [{ kind: "session", machine: "machine-a", session_id: "sender-123456" }, "Review coordinator"],
    [{ kind: "session", machine: "machine-a", session_id: "unknown-123456" }, "unknown-"],
    [{ kind: "session", machine: "machine-b", session_id: "sender-123456" }, "sender-1"],
    [{ kind: "service", machine: "machine-a", service_id: "service-example" }, "service-example"],
  ] as const) {
    const { container } = await mount(timeline({ text: eventText("Body"), mailbox: mailbox({ sender, category: "uncategorized" }) }), undefined, resolve);
    const summary = container.querySelector("summary")!;
    assert.match(summary.querySelector(".mailbox-event-from")!.textContent ?? "", new RegExp(visible));
    assert.ok(!summary.textContent?.includes(sender.machine));
    assert.ok(container.querySelector(".mailbox-event-body")?.textContent?.includes(`${sender.kind === "session" ? sender.session_id : sender.service_id} · ${sender.machine}`));
    const label = summary.getAttribute("aria-label") ?? "";
    assert.ok(label.includes(sender.kind === "session" ? sender.session_id : sender.service_id));
    assert.ok(label.includes(sender.machine));
    assert.match(label, /uncategorized.*Read/);
    assertNoElement(summary, ".mailbox-event-category");
  }
});

test("a session identity row shows the compact label and keeps the name accessible and the title expanded", async () => {
  const ssr = createUiSsrHarness(); cleanups.push(() => ssr.close());
  const { createSenderLabelResolver } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
  const sessions = [
    { id: "sender-123456", machine: "machine-a", agent: "sample", title: "Long free-text title about the work", identity: { name: "steward #2" } },
  ];
  const resolve = createSenderLabelResolver(sessions, () => "Reviewer");
  const { container } = await mount(timeline({ text: eventText("Body"), mailbox: mailbox({ sender: { kind: "session", machine: "machine-a", session_id: "sender-123456" } }) }), undefined, resolve);
  const summary = container.querySelector("summary")!;
  assert.equal(summary.querySelector(".mailbox-event-from")?.textContent, "steward #2");
  const label = summary.getAttribute("aria-label") ?? "";
  assert.ok(label.includes("steward #2"), "the accessible text carries the visible identity name");
  assert.ok(label.includes("Reviewer · Long free-text title about the work"), "the accessible text still carries the full title");
  assert.ok(label.includes("sender-123456"));
  assert.ok(label.includes("machine-a"));
  assert.equal(summary.hasAttribute("title"), false, "the native title tooltip is replaced by the themed preview");
  assert.match(container.querySelector(".mailbox-event-body")?.textContent ?? "", /Reviewer · Long free-text title about the work · sender-123456 · machine-a/, "the expanded metadata carries the role and full title with the id and machine");
});

test("categories have compact tags and attention categories are distinct", async () => {
  const classes = new Map<string, string>();
  for (const category of ["progress", "handoff", "blocker", "decision", "report"]) {
    const { container } = await mount(timeline({ text: eventText("Body"), mailbox: mailbox({ category }) }));
    const tag = container.querySelector(".mailbox-event-category")!;
    assert.equal(tag.textContent, category);
    classes.set(category, tag.className);
  }
  assert.notEqual(classes.get("blocker"), classes.get("decision"));
  assert.notEqual(classes.get("blocker"), classes.get("progress"));
});

test("sender role and title identify the matching session", async () => {
  const ssr = createUiSsrHarness();
  cleanups.push(() => ssr.close());
  const { createSenderLabelResolver } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
  const sessions = [
    { id: "sender-123456", machine: "machine-a", agent: "sample", title: "Session title" },
    { id: "sender-123456", machine: "machine-b", agent: "sample", title: "Other title" },
    { id: "sender-abcdef", machine: "machine-a", agent: "sample", title: "Another session" },
    { id: "sender-untitled", machine: "machine-a", agent: "sample", title: "" },
  ];
  const resolve = createSenderLabelResolver(sessions, row => row.machine === "machine-a" ? "Reviewer" : null);
  assert.deepEqual(resolve("machine-a", "sender-123456"), { display: "Reviewer · Session title", accessible: "Reviewer" });
  assert.deepEqual(resolve("machine-a", "sender-abcdef"), { display: "Reviewer · Another session", accessible: "Reviewer" });
  assert.deepEqual(resolve("machine-a", "sender-untitled"), { display: "Reviewer · sender-u", accessible: "Reviewer" });
  assert.deepEqual(resolve("machine-b", "sender-123456"), { display: "Other title", accessible: "Other title" });
  assert.equal(resolve("machine-c", "sender-123456"), undefined);
  assert.deepEqual(createSenderLabelResolver(sessions)("machine-a", "sender-123456"), { display: "Session title", accessible: "Session title" });
});


test("collapsed mailbox preview strips markup and stays plain text", async () => {
  const { container } = await mount(timeline({ text: eventText("**Review** [the change](https://example.test/path) <b>now</b>\n  next `step`"), mailbox: mailbox() }));
  const summary = container.querySelector("summary")!;
  const preview = summary.querySelector(".mailbox-event-preview"); assert.ok(preview);
  assert.equal(preview.textContent, "Review the change now next step");
  assertNoElement(preview, "a, b, strong, code");
  assert.match(summary.getAttribute("aria-label") ?? "", /Review the change now next step/);
  assert.equal(container.querySelectorAll(".session-notice").length, 1);
  const nested = await mount(timeline({ text: eventText("\n<!-- agent-notice:v1 kind=mailbox -->\n**Nested** body"), mailbox: mailbox({ body_prefix: "lf" }) }));
  const nestedPreview = nested.container.querySelector(".mailbox-event-preview");
  assert.equal(nestedPreview?.textContent, "Nested body");
  assert.equal(nested.container.querySelectorAll(".session-notice").length, 1);
  const comparison = await mount(timeline({ text: eventText("2 < 3 > 1"), mailbox: mailbox() }));
  assert.equal(comparison.container.querySelector(".mailbox-event-preview")?.textContent, "2 < 3 > 1");
  const long = await mount(timeline({ text: eventText(`**Start** ${"long body ".repeat(1000)}`), mailbox: mailbox() }));
  assert.match(long.container.querySelector(".mailbox-event-preview")?.textContent ?? "", /^Start long body/);
});

test("mailbox previews preserve autolinks and block boundaries", async () => {
  for (const [body, expected] of [["See <https://example.test/path> now", "See https://example.test/path now"], ["<p>First update</p><p>Second update</p>", "First update Second update"]]) {
    const { container } = await mount(timeline({ text: eventText(body), mailbox: mailbox() }));
    const summary = container.querySelector("summary")!;
    assert.equal(summary.querySelector(".mailbox-event-preview")?.textContent, expected);
    assert.ok(summary.getAttribute("aria-label")?.includes(expected));
  }
});


test("collapsed messages from sessions sharing a role show distinct identities", async () => {
  const ssr = createUiSsrHarness(); cleanups.push(() => ssr.close());
  const { createSenderLabelResolver } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
  const sessions = ["alpha", "beta", "gamma"].map(title => ({ id: `session-${title}`, machine: "fixture", agent: "sample", title }));
  const resolve = createSenderLabelResolver(sessions, () => "lead");
  const messages = sessions.map((session, index) => ({ id: `m-${index}`, role: "notice", text: eventText("Update"),
    timestamp: "2026-11-02T01:02:03.456Z", mailbox: mailbox({ sender: { kind: "session", machine: session.machine, session_id: session.id } }) }));
  const { container } = await mount(messages, undefined, resolve);
  assert.deepEqual([...container.querySelectorAll(".mailbox-event-from")].map(node => node.textContent), ["lead · alpha", "lead · beta", "lead · gamma"]);
  const label = container.querySelector("summary")?.getAttribute("aria-label") ?? "";
  assert.match(label, /Mailbox lead, session-alpha, fixture, handoff, Read, Update/);
});

test("session list identities survive refresh and label mailbox senders", async () => {
  const rows = [
    { id: "alpha", title: "First", identity: { name: " editor ", scope: " web " } },
    { id: "beta", title: "Second", identity: { name: "writer" } },
    { id: "gamma", title: "Third", identity: { name: 7 } },
    { id: "delta", title: "Fourth" },
  ].map(row => ({ ...row, machine: "fixture", agent: "codex" }));
  setFetchMock(() => jsonResponse({ ok: true, data: { sessions: rows } }));
  cleanups.push(restoreFetch);
  const { sessions } = await listSessions();
  const merged = mergeRefreshedSession(sessions, "fixture", { id: "alpha", title: "Updated" }, undefined);
  assert.equal(merged.sessions[0]?.title, "Updated");

  const ssr = createUiSsrHarness();
  cleanups.push(() => ssr.close());
  const { createSenderLabelResolver } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
  const resolve = createSenderLabelResolver(merged.sessions, () => "Reviewer");
  const messages = rows.map(({ id, machine }) => ({
    id, role: "notice", text: eventText("Update"), timestamp: "2026-11-02T01:02:03.456Z",
    mailbox: mailbox({ sender: { kind: "session", machine, session_id: id } }),
  }));
  const { container } = await mount(messages, undefined, resolve);
  assert.deepEqual([...container.querySelectorAll(".mailbox-event-from")].map(node => node.textContent),
    ["editor", "writer", "Reviewer · Third", "Reviewer · Fourth"]);
  assert.deepEqual(merged.sessions.map(row => row.identity),
    [{ name: "editor", scope: "web" }, { name: "writer" }, undefined, undefined]);
});
