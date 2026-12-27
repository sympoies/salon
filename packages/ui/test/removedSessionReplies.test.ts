import { strict as assert } from "node:assert";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SharedOutboxItem } from "@agent-console/shared/shared-outbox";
import { makeSession } from "./support/fixtures.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

const session = makeSession({ machine: "fixture", id: "removed-session", agent: "codex", title: "Release notes",
  session_incarnation: "inc-1", provider_resume: { provider: "codex", session_id: "fixture-thread" } });
const other = makeSession({ ...session, id: "kept-session", title: "Kept session" });

type Page = { readonly container: HTMLElement; readonly client: import("../src/sharedOutboxClient.ts").SharedOutboxClient; close(): Promise<void> };

// Only HTTP is simulated. The Dashboard, the outbox client and its journal run unchanged.
async function fixture() {
  let sessions = [session, other];
  let reachable = true, admitting = true;
  let items: SharedOutboxItem[] = [];
  let revision = 0;
  let readsFail = false, reads = 0;
  let held: { readonly path: string; readonly released: Promise<void> } | undefined;
  const writes: string[] = [];
  const copied: string[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost"), method = init?.method ?? "GET";
    if (url.pathname === "/api/sessions") return Response.json({ ok: reachable, data: {
      sessions: reachable ? sessions : [], machines: [{ name: "fixture", ok: reachable }] } });
    if (method === "GET" && held && url.pathname.endsWith(held.path)) await held.released;
    if (url.pathname.endsWith("/outbox-blockers")) return Response.json({ ok: true, data: { blockers: [], retirements: [] } });
    if (!url.pathname.includes("/outbox")) return Response.json({ ok: false }, { status: 404 });
    const owned = url.pathname.includes(`/${session.id}/`);
    if (method === "GET" && owned) { reads++; if (readsFail) throw new TypeError("Synthetic failed read"); }
    if (method === "GET") return Response.json({ ok: true, data: { revision: owned ? revision : 0, items: owned ? items : [], compose_holds: [] } });
    const id = url.pathname.split("/").at(-1)!, body = JSON.parse(String(init?.body));
    writes.push(`${method} ${body.operation ?? body.text}`);
    if (!admitting) throw new TypeError("Synthetic lost request");
    if (method === "PUT") items = [...items, { id, text: body.text, session_incarnation: "inc-1", state: "queued", revision: 1, created_at: Date.now(),
      updated_at: Date.now(), request_id: null, receipt: null, edit_hold: null, error_code: null }];
    else items = items.map(item => item.id === id ? { ...item, state: "cancelled", revision: item.revision + 1 } : item);
    revision++;
    return Response.json({ ok: true, data: { item: items.find(item => item.id === id) } });
  };
  const window = new Window({ url: "http://localhost", width: 1280, height: 900 });
  Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  const globals = { window, document: window.document, navigator: window.navigator, localStorage: window.localStorage, Element: window.Element,
    HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    HTMLSelectElement: window.HTMLSelectElement, Event: window.Event, indexedDB: new IDBFactory(), fetch, IS_REACT_ACT_ENVIRONMENT: true };
  const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const settle = () => act(async () => { for (let i = 0; i < 60; i++) await new Promise<void>(resolve => setImmediate(resolve)); });
  let page: Page | undefined;
  /** A page load: a new client and Dashboard over the same browser storage. */
  const open = async () => {
    await page?.close();
    const ssr = createUiSsrHarness([{ name: "no-terminal", enforce: "pre",
      resolveId: id => id.endsWith("/TerminalPane.tsx") ? "\0terminal" : null,
      load: id => id === "\0terminal" ? "export function TerminalPane(){return null;}" : null }]);
    const storage = await ssr.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
    storage.setPrincipalStorageNamespace("alice");
    const { sharedOutboxClient } = await ssr.loadModule<typeof import("../src/sharedOutboxClient.ts")>("/src/sharedOutboxClient.ts");
    const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
    const container = window.document.createElement("div") as unknown as HTMLElement;
    window.document.body.append(container as never);
    const root: Root = createRoot(container), client = sharedOutboxClient();
    page = { container, client, async close() { await act(async () => root.unmount()); client.close(); await ssr.close(); container.remove(); page = undefined; } };
    await act(async () => root.render(createElement(Dashboard, { active: true, machines: ["fixture"], enabledMachines: ["fixture"],
      machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} })));
    await settle();
  };
  await open();
  const notices = () => [...page!.container.querySelectorAll<HTMLElement>('[aria-label="Unconfirmed replies"] > section')];
  return { open, settle, notices, writes, copied,
    notice: () => notices().map(notice => [...notice.querySelectorAll("p")].map(line => line.textContent).join(" ")),
    text: () => notices().map(notice => notice.querySelector("textarea")?.value),
    async send(text: string) { let id = ""; await act(async () => { id = await page!.client.enqueue(session, text); }); await settle(); return id; },
    async cancel(id: string) { await act(async () => page!.client.cancelQueued(session, page!.client.targets(session)[0]!.target, id)); await settle(); },
    async press(name: string, at = 0) {
      const button = [...notices()[at]!.querySelectorAll("button")].find(button => button.textContent === name);
      assert.ok(button, `the notice offers ${name}`);
      await act(async () => button.click()); await settle();
    },
    /** The edge moves the replies on, as its dispatcher does. */
    edge(change: Partial<SharedOutboxItem>, id?: string) {
      items = items.map(item => id && item.id !== id ? item : { ...item, revision: item.revision + 1, ...change }); revision++;
    },
    sessionDeleted() { sessions = [other]; },
    sessionListedAgain() { sessions = [session, other]; },
    admissionsFail() { admitting = false; },
    readsFail(value: boolean) { readsFail = value; },
    reads: () => reads,
    /** Reads of this path get no answer until the returned function runs. */
    hold(path: string) { let release = () => {}; held = { path, released: new Promise(resolve => { release = resolve; }) }; return () => { held = undefined; release(); }; },
    machineReachable(value: boolean) { reachable = value; },
    /** The next session list. */
    async list() { await act(async () => { window.document.dispatchEvent(new window.Event("visibilitychange")); }); await settle(); },
    /** The client's next outbox round. */
    async round() { await act(async () => { window.dispatchEvent(new window.Event("focus")); }); await settle(); },
    /** An open conversation reads the outbox. */
    async readConversation() { await act(async () => { for (const row of page!.client.targets(session)) await page!.client.sync(row.target); }); await settle(); },
    /** The same read, still without its answer. Awaiting it inside `act` would block the next `act`. */
    async startConversationRead() { for (const row of page!.client.targets(session)) void page!.client.sync(row.target); await settle(); },
    async close() {
      await page?.close();
      for (const [key, value] of saved) value ? Object.defineProperty(globalThis, key, value) : Reflect.deleteProperty(globalThis, key);
      await window.happyDOM.close();
    },
  };
}
const receipt = (id: string, outcome: "pending" | "submitted") =>
  ({ request_id: id, session_id: session.id, session_incarnation: "inc-1", outcome, code: null });
const lost = { state: "cancelled", error_code: "outbox-session-changed" } as const;

test("#1526 a queued reply to a deleted session is reported as not delivered until it is dismissed", async () => {
  const h = await fixture();
  try {
    await h.send("Please add the changelog");
    // The edge has not looked at the session again yet, so the outcome is still open.
    h.sessionDeleted(); await h.list();
    assert.deepEqual(h.notice(), []);
    h.edge(lost); await h.round();
    assert.equal(h.notice().length, 1);
    assert.match(h.notice()[0]!, /Not delivered/);
    assert.match(h.notice()[0]!, /Release notes/);
    assert.deepEqual(h.text(), ["Please add the changelog"]);
    await h.open();
    assert.match(h.notice()[0] ?? "", /Not delivered.*Release notes/, "the notice survives a reload");
    await h.press("Copy");
    assert.deepEqual(h.copied, ["Please add the changelog"]);
    await h.press("Dismiss");
    assert.deepEqual(h.notice(), []);
    await h.open();
    assert.deepEqual(h.notice(), [], "a dismissed notice stays away after a reload");
    assert.deepEqual(h.writes, ["PUT Please add the changelog"], "nothing is sent again");
  } finally { await h.close(); }
});

test("#1526 a reply that was sending or unknown when its session was deleted may have arrived", async () => {
  const h = await fixture();
  try {
    const sending = await h.send("First question"), unknown = await h.send("Second question");
    h.edge({ state: "sending", request_id: sending }, sending);
    h.edge({ state: "unknown", request_id: unknown, error_code: "structured-prompt-outcome-unknown" }, unknown);
    h.sessionDeleted(); await h.list();
    assert.deepEqual(h.text(), ["Second question"], "the open attempt is not decided yet");
    h.edge({ state: "unknown" }, sending); await h.round();
    assert.deepEqual(h.text(), ["First question", "Second question"]);
    for (const notice of h.notice()) { assert.match(notice, /may have arrived/); assert.doesNotMatch(notice, /Not delivered/); }
    await h.press("Dismiss");
    assert.deepEqual(h.text(), ["Second question"], "each reply is dismissed on its own");
  } finally { await h.close(); }
});

test("#1526 a reply that arrived before the deletion is not reported from a stale cache", async () => {
  const h = await fixture();
  try {
    const id = await h.send("Delivered text");
    h.edge({ state: "submitted", request_id: id, receipt: receipt(id, "submitted") });
    h.sessionDeleted(); await h.list(); await h.round();
    assert.deepEqual(h.notice(), []);
  } finally { await h.close(); }
});

test("#1526 an unreachable machine and a user cancel raise no notice", async () => {
  const h = await fixture();
  try {
    const cancelled = await h.send("Cancelled by the user");
    await h.cancel(cancelled);
    const unknown = await h.send("Unknown text");
    h.edge({ state: "unknown", request_id: unknown }, unknown);
    h.machineReachable(false); await h.list(); await h.round();
    assert.deepEqual(h.notice(), [], "an unreachable machine proves nothing about its sessions");
    await h.open();
    assert.deepEqual(h.notice(), [], "nor does a reload while it is unreachable");
    h.machineReachable(true); h.sessionDeleted(); await h.list();
    assert.deepEqual(h.text(), ["Unknown text"], "only the reply that nobody cancelled is reported");
  } finally { await h.close(); }
});

test("#1526 a refusal is reported only when the conversation did not show it before the deletion", async () => {
  const h = await fixture();
  try {
    const shown = await h.send("Refused earlier"), later = await h.send("Refused afterwards");
    h.edge({ state: "refused", error_code: "outbox-reply-stale" }, shown); await h.readConversation();
    h.edge({ state: "refused", error_code: "outbox-reply-stale" }, later);
    h.sessionDeleted(); await h.list();
    assert.deepEqual(h.text(), ["Refused afterwards"]);
    assert.match(h.notice()[0]!, /Not delivered/);
    h.edge(lost); await h.readConversation();
    assert.deepEqual(h.text(), ["Refused afterwards"], "the edge's later cancel changes nothing");
  } finally { await h.close(); }
});

test("#1526 a reply the server never confirmed receiving is reported, and dismissing it stops the retries", async () => {
  const h = await fixture();
  try {
    h.admissionsFail(); await h.send("Lost on the way");
    h.sessionDeleted(); await h.list();
    assert.deepEqual(h.text(), ["Lost on the way"]);
    assert.match(h.notice()[0]!, /may have arrived/);
    const before = h.writes.length;
    await h.press("Dismiss"); await h.open(); await h.round();
    assert.deepEqual(h.notice(), []);
    assert.equal(h.writes.length, before);
  } finally { await h.close(); }
});

test("#1526 a reply that the daemon still held may have arrived, and its outbox is not read forever", async () => {
  const h = await fixture();
  try {
    const id = await h.send("Held text");
    h.edge({ state: "sending", request_id: id, receipt: receipt(id, "pending") });
    h.sessionDeleted(); await h.list();
    assert.equal(h.notice().length, 1, "the edge can no longer decide this reply");
    assert.match(h.notice()[0]!, /may have arrived/);
    const before = h.reads();
    await h.round();
    assert.equal(h.reads(), before);
    // A receipt lookup that was answered before the deletion can still settle.
    h.edge({ state: "submitted", receipt: receipt(id, "submitted") }); await h.readConversation();
    assert.deepEqual(h.notice(), [], "a later result removes the notice");
  } finally { await h.close(); }
});

test("#1526 a removal is reported only after the outbox was read", async () => {
  const h = await fixture();
  try {
    const arrived = await h.send("Delivered text"), unknown = await h.send("Unknown text");
    h.edge({ state: "unknown", request_id: arrived }, arrived); h.edge({ state: "unknown", request_id: unknown }, unknown);
    await h.readConversation();
    h.edge({ state: "submitted", receipt: receipt(arrived, "submitted") }, arrived);
    h.readsFail(true); h.sessionDeleted(); await h.list();
    h.readsFail(false); await h.list();
    assert.deepEqual(h.text(), ["Unknown text"], "the stale cache reports nothing, and the next list checks again");
  } finally { await h.close(); }
});

for (const path of ["/outbox", "/outbox-blockers"]) test(`#1526 a second list while ${path} is being read keeps the notice`, async () => {
  const h = await fixture();
  try {
    await h.send("Refused afterwards");
    h.edge({ state: "refused", error_code: "outbox-reply-stale" });
    const release = h.hold(path);
    h.sessionDeleted(); await h.list(); await h.list();
    release(); await h.settle();
    assert.deepEqual(h.text(), ["Refused afterwards"]);
  } finally { await h.close(); }
});

for (const [cancelled, ending] of ["", " after the edge cancels it", " after another read stores its cancel too"].entries()) test(`#1526 a refusal that another read stores during the removal check is reported${ending}`, async () => {
  const h = await fixture();
  try {
    await h.send("Refused afterwards");
    const answerConversation = h.hold("/outbox"); await h.startConversationRead();
    const answerRemoval = h.hold("/outbox");
    h.sessionDeleted(); await h.list();
    h.edge({ state: "refused", error_code: "outbox-reply-stale" });
    answerConversation(); await h.settle();
    if (cancelled) h.edge(lost);
    if (cancelled > 1) await h.readConversation();
    answerRemoval(); await h.settle();
    assert.deepEqual(h.text(), ["Refused afterwards"]);
    assert.match(h.notice()[0]!, /Not delivered/);
  } finally { await h.close(); }
});

test("#1526 a refusal that another read stores after a failed removal check is reported", async () => {
  const h = await fixture();
  try {
    await h.send("Refused afterwards");
    h.readsFail(true); h.sessionDeleted(); await h.list();
    h.readsFail(false); h.edge({ state: "refused", error_code: "outbox-reply-stale" }); await h.readConversation();
    await h.list();
    assert.deepEqual(h.text(), ["Refused afterwards"]);
  } finally { await h.close(); }
});

test("#1526 a session that is listed again during the removal check is not reported", async () => {
  const h = await fixture();
  try {
    const id = await h.send("Unknown text");
    h.edge({ state: "unknown", request_id: id });
    const answer = h.hold("/outbox");
    h.sessionDeleted(); await h.list();
    h.sessionListedAgain(); await h.list();
    answer(); await h.settle();
    assert.deepEqual(h.text(), []);
  } finally { await h.close(); }
});

test("#1526 a second list that starts after another read stored a refusal, and ends first, keeps the notice", async () => {
  const h = await fixture();
  try {
    await h.send("Refused afterwards");
    const answerConversation = h.hold("/outbox"); await h.startConversationRead();
    const answerFirstList = h.hold("/outbox");
    h.sessionDeleted(); await h.list();
    h.edge({ state: "refused", error_code: "outbox-reply-stale" });
    answerConversation(); await h.settle();
    await h.list();
    answerFirstList(); await h.settle();
    assert.deepEqual(h.text(), ["Refused afterwards"]);
  } finally { await h.close(); }
});

test("#1526 a refusal that the conversation showed is not reported after the edge cancels it", async () => {
  const h = await fixture();
  try {
    await h.send("Refused earlier");
    h.edge({ state: "refused", error_code: "outbox-reply-stale" }); await h.readConversation();
    h.edge(lost); await h.readConversation();
    h.sessionDeleted(); await h.list();
    assert.deepEqual(h.text(), []);
  } finally { await h.close(); }
});
