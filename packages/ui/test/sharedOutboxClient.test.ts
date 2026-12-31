import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import type { SharedOutboxItem, SharedOutboxSnapshot } from "@agent-console/shared/shared-outbox";
import type { PromptReceipt } from "@agent-console/shared/prompt-receipt";
import type { HistoryMessage } from "../src/types.ts";
import { makeSession } from "./support/fixtures.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { closeReplyMenu, longPressReply, openReplyMenu, replyMenuItem, replyMenuItems } from "./support/replyMenu.ts";

const session = makeSession({ machine: "fixture", id: "shared-reply", agent: "codex", session_incarnation: "inc-1",
  provider_resume: { provider: "codex", session_id: "fixture-thread" },
  turn_state: { schema_version: "agent-session.turn-state.v1", phase: "working", revision: 1,
    phase_changed_at: new Date().toISOString(), current_turn: { started_at: new Date().toISOString() },
    source: { kind: "provider_hook", provider: "codex", confidence: "authoritative" } } });

// Only HTTP is simulated here. The production composer, runtime, API and IDB
// admission journal run unchanged. Real edge/browser isolation is a separate test.
async function fixture(factory: IDBFactory | null = new IDBFactory(), renderComposer = true, activeSession = session, plugins: Plugin[] = [], submissionRoute?: string) {
  const window = new Window({ url: "http://localhost" });
  Object.defineProperty(window.navigator, "locks", { configurable: true, value: { request: async (_n: unknown, _o: unknown, cb: (v: object) => unknown) => cb({}) } });
  const admissions: { id: string; text: string }[] = [];
  const scopedAdmissions: { inputId: string; target: unknown; text: string; path: string }[] = [];
  let scopedMode: "normal" | "refused" | "malformed" | "submitted-no-receipt" | "receipt-mismatch" = "normal";
  let mode: "normal" | "lost-put" | "malformed-put" | "lost-patch" | "lost-transfer" | "blocker-unavailable" | "pruned" | "denied-patch" | "failed-patch" | "requeued-patch" = "normal";
  const patches: unknown[] = [];
  const checks: string[] = [];
  let checkCode = "structured-prompt-outcome-unknown";
  let patchConflict: string | undefined;
  let checkGate: Promise<void> | undefined;
  const blockerReleases: unknown[] = [];
  let foreignBlockers: { id: string; kind: "hold" | "unconfirmed"; since: number; revision: number; own: boolean; can_release: boolean }[] = [];
  const requests: string[] = [];
  const principalHeaders: (string | null)[] = [];
  let remotePrincipal: string | undefined;
  let listedSession = session;
  let nextRead: (() => Promise<Response>) | undefined;
  let keepRows = false;
  let transcript: readonly HistoryMessage[] = [];
  const historyPages = new Map<string, { messages: readonly HistoryMessage[]; older_cursor?: string }>();
  const historyReads: string[] = [];
  let snapshot: SharedOutboxSnapshot = { revision: 0, items: [], compose_holds: [] };
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost"), method = init?.method ?? "GET";
    requests.push(method);
    const principal = new Headers(init?.headers).get("x-console-expected-principal");
    principalHeaders.push(principal);
    if (remotePrincipal !== undefined && principal !== remotePrincipal) {
      return Response.json({ ok: false, error: { code: "outbox-principal-changed" } }, { status: 409 });
    }
    if (method === "GET" && nextRead) {
      const read = nextRead; nextRead = undefined; return read();
    }
    if (url.pathname === "/api/sessions" && method === "GET" && url.searchParams.get("machines") === session.machine) {
      return Response.json({ ok: true, data: { sessions: [listedSession], machines: [{ name: session.machine, ok: true }] } });
    }
    if (url.pathname.endsWith("/attachments")) {
      return Response.json({ ok: true, data: { attachment: {
        path: "/fixture/sessions/shared-reply/attachments/stored.png", bytes: 3, original_name: "Design draft.png",
      } } });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (method === "POST" && url.pathname.endsWith("/settle")) {
      checks.push(url.pathname + url.search);
      await checkGate;
      if (checkCode === "network-error") throw new TypeError("Failed to fetch");
      if (checkCode === "submitted") {
        snapshot = { ...snapshot, revision: snapshot.revision + 1, items: snapshot.items.map(item => ({ ...item, revision: item.revision + 1,
          state: "submitted", error_code: null, receipt: { ...item.receipt!, outcome: "submitted", code: null } })) };
        return Response.json({ ok: true, data: { submitted: true, session_incarnation: session.session_incarnation, receipt: snapshot.items[0]!.receipt } });
      }
      if (checkCode === "prompt-not-delivered") {
        snapshot = { ...snapshot, revision: snapshot.revision + 1, items: snapshot.items.map(item => ({
          ...item, revision: item.revision + 1, state: "refused", error_code: checkCode,
          receipt: { ...item.receipt!, outcome: "refused", code: checkCode },
        })) };
      }
      return Response.json({ ok: false, error: { code: checkCode } },
        { status: checkCode === "outbox-settle-unsupported" || checkCode === "prompt-receipt-not-found" ? 404 : checkCode === "structured-prompt-outcome-unknown" ? 500
          : checkCode === "outbox-authorization-changed" ? 403 : 409 });
    }
    if (url.pathname.includes("/outbox-blockers")) {
      const blockerId = (id: string) => createHash("sha256").update(id).digest("hex");
      if (method === "GET" && mode === "blocker-unavailable") return Response.json({ ok: false, error: { code: "outbox-target-unavailable" } }, { status: 503 });
      if (method === "GET") return Response.json({ ok: true, data: { blockers: [...foreignBlockers, ...snapshot.items.filter(item => item.state === "unknown")
        .map(item => ({ id: blockerId(item.id), kind: "unconfirmed" as const, since: item.created_at, revision: item.revision, own: true, can_release: true }))],
        retirements: snapshot.items.filter(item => item.state === "unknown")
          .map(item => ({ id: blockerId(item.id), intent_id: item.id, since: item.updated_at, revision: item.revision, own: true })) } });
      const id = url.pathname.split("/").at(-1)!;
      const foreign = foreignBlockers.find(candidate => candidate.id === id);
      if (foreign && foreign.can_release && body.base_revision === foreign.revision) {
        blockerReleases.push(body); foreignBlockers = foreignBlockers.filter(candidate => candidate.id !== id);
        return Response.json({ ok: true, data: { released: true } });
      }
      const item = snapshot.items.find(candidate => blockerId(candidate.id) === id);
      if (!item || body.base_revision !== item.revision) return Response.json({ ok: false, error: { code: "outbox-revision-conflict" } }, { status: 409 });
      if (method === "DELETE") {
        snapshot = { ...snapshot, revision: snapshot.revision + 1, items: snapshot.items.filter(candidate => candidate.id !== item.id) };
        return Response.json({ ok: true, data: { retired: true } });
      }
      if (method === "POST") return Response.json({ ok: true, data: { released: true } });
      return Response.json({ ok: false, error: { code: "outbox-invalid-request" } }, { status: 400 });
    }
    if (url.pathname.startsWith("/api/history/sessions/")) {
      const cursor = url.searchParams.get("cursor") ?? "";
      historyReads.push(cursor);
      const page = historyPages.get(cursor);
      return page ? Response.json({ ok: true, data: page }) : Response.json({ ok: false, error: { message: "no page" } }, { status: 404 });
    }
    if (submissionRoute !== undefined && url.pathname === submissionRoute && method === "PUT") {
      // The synthetic extension route admits the pane's scoped intent and echoes a queued record;
      // a later core read reports the dispatcher's durable receipt.
      const inputId = body.inputId as string;
      scopedAdmissions.push({ inputId, target: body.target, text: body.text as string, path: url.pathname });
      if (scopedMode === "refused") return Response.json({ ok: false, status: 403, error: { status: 403, code: "forbidden" } }, { status: 403 });
      const intentId = `scoped-intent-${inputId}`;
      const record = { inputId, target: body.target, source: { channel: "pane", label: "Conversation pane", prefix: "" },
        outboxIntentId: intentId, state: "queued", revision: 1, createdAt: Date.now(), updatedAt: Date.now(),
        requestId: null, receipt: null, errorCode: null };
      if (scopedMode === "malformed") return Response.json({ ok: true, status: 201, record: { ...record, target: { machine: "wrong-machine" } } }, { status: 201 });
      if (scopedMode === "submitted-no-receipt") return Response.json({ ok: true, status: 201,
        record: { ...record, state: "submitted", requestId: `scoped-request-${inputId}` } }, { status: 201 });
      if (scopedMode === "receipt-mismatch") return Response.json({ ok: true, status: 201,
        record: { ...record, state: "submitted", requestId: `scoped-request-${inputId}`,
          receipt: { request_id: `scoped-request-${inputId}`, session_id: session.id,
            session_incarnation: (body.target as { sessionIncarnation: string }).sessionIncarnation,
            outcome: "refused", code: "provider-refused" } } }, { status: 201 });
      const sessionIncarnation = (body.target as { sessionIncarnation: string }).sessionIncarnation;
      snapshot = { ...snapshot, revision: snapshot.revision + 1,
        items: [...snapshot.items.filter(item => item.id !== intentId), { id: intentId, text: body.text,
          session_incarnation: sessionIncarnation, state: "queued", revision: 1,
          created_at: Date.now(), updated_at: Date.now(), request_id: null, receipt: null, edit_hold: null, error_code: null }] };
      return Response.json({ ok: true, status: 201, record }, { status: 201 });
    }
    if (!url.pathname.includes("/outbox")) throw new Error("Unexpected transport");
    if (method === "POST" && url.pathname.endsWith("/outbox-transfer")) {
      for (const entry of body.items as { id: string; text: string; request_id: string | null }[]) {
        const exists = snapshot.items.some(item => item.id === entry.id);
        if (!exists) {
          const receipt = entry.request_id ? { request_id: entry.request_id, session_id: session.id,
            session_incarnation: body.expected_session_incarnation, outcome: "unknown" as const, code: "structured-prompt-outcome-unknown" } : null;
          snapshot = { ...snapshot, revision: snapshot.revision + 1, items: [...snapshot.items, { id: entry.id, text: entry.text,
            session_incarnation: body.expected_session_incarnation, state: receipt ? "unknown" : "queued", revision: 1,
            created_at: Date.now(), updated_at: Date.now(), request_id: entry.request_id, receipt, edit_hold: null, error_code: receipt?.code ?? null }] };
        }
      }
      if (mode === "lost-transfer") throw new TypeError("Synthetic lost transfer acknowledgement");
      return Response.json({ ok: true, data: { transferred: body.items.length } });
    }
    if (method === "PUT") {
      const id = url.pathname.split("/").at(-1)!;
      admissions.push({ id, text: body.text });
      if (mode === "pruned") return Response.json({ ok: false, error: { code: "outbox-admission-replay-pruned" } }, { status: 409 });
      const item: SharedOutboxItem = snapshot.items.find(item => item.id === id) ?? {
        id, text: body.text, session_incarnation: body.expected_session_incarnation, state: "queued", revision: 1,
        created_at: Date.now(), updated_at: Date.now(), request_id: null, receipt: null, edit_hold: null, error_code: null,
      };
      snapshot = { ...snapshot, revision: snapshot.revision + 1, items: keepRows ? [...snapshot.items.filter(other => other.id !== id), item] : [item] };
      if (mode === "lost-put") throw new TypeError("Synthetic lost acknowledgement");
      if (mode === "malformed-put") return Response.json({ ok: true, data: { item: { ...item, session_incarnation: "wrong-incarnation" } } }, { status: 201 });
      return Response.json({ ok: true, data: { item } }, { status: 201 });
    }
    if (method === "PATCH") {
      patches.push(body);
      const intent = url.pathname.endsWith("/outbox") ? null : url.pathname.split("/").at(-1)!;
      if (intent) {
        // The edge claimed the reply and put it back in the queue before this request arrived.
        if (mode === "requeued-patch") snapshot = { ...snapshot, revision: snapshot.revision + 1,
          items: snapshot.items.map(item => item.id === intent ? { ...item, revision: item.revision + 1 } : item) };
        if (mode === "failed-patch") throw new TypeError("Synthetic unreachable edge");
        const item = snapshot.items.find(item => item.id === intent)!;
        if (patchConflict) return Response.json({ ok: false, error: { code: patchConflict } }, { status: 409 });
        if (mode === "denied-patch") return Response.json({ ok: false, error: { code: "outbox-authorization-changed" } }, { status: 403 });
        if (body.base_revision !== item.revision) return Response.json({ ok: false, error: { code: "outbox-revision-conflict" } }, { status: 409 });
        if (body.operation === "resend_unconfirmed" && (item.state !== "unknown" || body.confirm_duplicate !== true || body.resend_of !== item.request_id))
          return Response.json({ ok: false, error: { code: "outbox-not-unknown" } }, { status: 409 });
        const waits = item.state === "sending" && item.error_code === "claude-compaction-in-progress";
        if (body.operation === "cancel" && !waits && (item.state !== "queued" || item.request_id !== null)) return Response.json({ ok: false, error: { code: "outbox-not-editable" } }, { status: 409 });
        if (body.operation === "cancel" && body.hold !== item.edit_hold) return Response.json({ ok: false, error: { code: "outbox-edit-hold-conflict" } }, { status: 409 });
        if (body.operation === "retire_submitted" && item.state !== "submitted") return Response.json({ ok: false, error: { code: "outbox-not-submitted" } }, { status: 409 });
        const changed: SharedOutboxItem = { ...item, revision: item.revision + 1,
          ...(body.operation === "cancel" && waits ? { cancel_requested: true as const }
            : body.operation === "discard_refused" || body.operation === "cancel" || body.operation === "retire_submitted" ? { state: "cancelled" as const } : {}),
          ...(body.operation === "retry_refused" || body.operation === "resend_unconfirmed" ? { ...(body.resend_of && { resend_of: body.resend_of, id: crypto.randomUUID() }), state: "queued" as const, receipt: null, request_id: null } : {}),
          ...(body.operation === "begin_edit" ? { edit_hold: body.hold_id } : {}),
          ...(body.operation === "release_edit" || body.operation === "save_edit" ? { edit_hold: null } : {}),
          ...(body.operation === "save_edit" ? { text: body.text } : {}) };
        snapshot = { ...snapshot, revision: snapshot.revision + 1, items: snapshot.items.map(item => item.id === intent ? changed : item) };
        if (body.operation === "retry_refused" || body.operation === "resend_unconfirmed" || body.operation === "discard_refused" || body.operation === "retire_submitted" || body.operation === "cancel") {
          if (mode === "lost-patch") throw new TypeError("Synthetic lost mutation acknowledgement");
          return Response.json({ ok: true, data: { item: changed } });
        }
      } else {
        if (body.base_revision !== snapshot.revision) return Response.json({ ok: false, error: { code: "outbox-revision-conflict" } }, { status: 409 });
        snapshot = { ...snapshot, revision: snapshot.revision + 1,
          compose_holds: body.operation === "begin_compose" ? [...new Set([...snapshot.compose_holds, body.hold_id])] : snapshot.compose_holds.filter(id => id !== body.hold_id) };
      }
      if (mode === "lost-patch") throw new TypeError("Synthetic lost mutation acknowledgement");
    }
    return Response.json({ ok: true, data: snapshot });
  };
  const globals = { window, navigator: window.navigator, document: window.document, HTMLElement: window.HTMLElement,
    indexedDB: factory ?? undefined, fetch, IS_REACT_ACT_ENVIRONMENT: true };
  const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const speech: Plugin = { name: "shared-outbox-speech", enforce: "pre", resolveId(id) { if (id === "./SpeechComposer.tsx") return "\0speech"; },
    load(id) { if (id === "\0speech") return "export function SpeechComposer(){return null;}"; } };
  const ssr = createUiSsrHarness([speech, ...plugins]), container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  try {
  const storage = await ssr.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
  storage.setPrincipalStorageNamespace("alice");
  if (submissionRoute !== undefined) {
    const api = await ssr.loadModule<typeof import("../src/api.ts")>("/src/api.ts");
    api.registerConversationSubmissionRoute(submissionRoute);
  }
  const { ConversationComposer } = await ssr.loadModule<typeof import("../src/ConversationComposer.tsx")>("/src/ConversationComposer.tsx");
  const settle = async () => { await act(async () => { for (let i = 0; i < 30; i++) await new Promise<void>(resolve => setImmediate(resolve)); }); };
  if (renderComposer) await act(async () => root.render(createElement(ConversationComposer, { session: activeSession, machineReachable: true, onBusyChange() {}, onVoiceOpenChange() {} })));
  await settle();
  const editor = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to session"]')!;
  const module = await ssr.loadModule<typeof import("../src/sharedOutboxClient.ts")>("/src/sharedOutboxClient.ts");
  const client = module.sharedOutboxClient(), target = module.sharedOutboxTarget(session);
  client.observe([activeSession]);
  return { checks, checkCode(code: string) { checkCode = code; },
    holdCheck() { const { promise, resolve } = Promise.withResolvers<void>(); checkGate = promise; return () => { checkGate = undefined; resolve(); }; }, historyPages, historyReads, admissions, scopedAdmissions, scopedMode(value: typeof scopedMode) { scopedMode = value; }, patches, blockerReleases, requests, blockers(value: typeof foreignBlockers) { foreignBlockers = value; }, principalHeaders, remotePrincipal(value: string) { remotePrincipal = value; }, ssr, container, editor, snapshot: () => snapshot, settle, client, target, module,
    listSession(value: typeof session) { listedSession = value; },
    failRead() { nextRead = async () => { throw new TypeError("Synthetic read failure"); }; },
    /** Only the next read returns this; later reads see the server again. */
    readOnce(value: SharedOutboxSnapshot) { nextRead = async () => Response.json({ ok: true, data: value }); },
    blockRead() {
      let release = () => {}, started = () => {};
      const entered = new Promise<void>(resolve => { started = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      nextRead = async () => { const saved = snapshot; started(); await gate; return Response.json({ ok: true, data: saved }); };
      return { entered, release };
    },
    async showReplies(shown = session, messages: readonly HistoryMessage[] = transcript, older?: { machine: string; historyId: string; cursor: string | undefined }, replyDrafts?: Map<string, { text: string }>) {
      const { SharedOutgoingReplies } = await ssr.loadModule<typeof import("../src/SharedOutgoingReplies.tsx")>("/src/SharedOutgoingReplies.tsx");
      await act(async () => root.render(createElement(SharedOutgoingReplies, { session: shown, messages, older, replyDrafts: replyDrafts as never }))); await settle();
    },
    /** The conversation's replies and its composer on one draft map, as in a pane. */
    async showPane(drafts: import("../src/ConversationComposer.tsx").ConversationReplyDrafts, onEdit?: () => void) {
      const { SharedOutgoingReplies } = await ssr.loadModule<typeof import("../src/SharedOutgoingReplies.tsx")>("/src/SharedOutgoingReplies.tsx");
      await act(async () => root.render(createElement("div", null,
        createElement(SharedOutgoingReplies, { session, messages: [], replyDrafts: drafts, onEdit }),
        createElement(ConversationComposer, { session, machineReachable: true, replyDrafts: drafts, onBusyChange() {}, onVoiceOpenChange() {} })))); await settle();
    },
    async type(text: string) {
      const node = editor(), key = Object.keys(node).find(key => key.startsWith("__reactProps$"))!;
      await act(async () => (node as unknown as Record<string, { onChange(e: { target: { value: string } }): void }>)[key]!.onChange({ target: { value: text } }));
      await settle();
    },
    async showConversation(messages: readonly HistoryMessage[], historyId = session.id, surface: "live" | "history" = "live") {
      const { HistoryConversationView } = await ssr.loadModule<typeof import("../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
      const conversation = { session: { machine: session.machine, id: historyId }, messages, latestMessagePaging: true, loading: false, viewportRef: { current: null } };
      await act(async () => root.render(createElement(HistoryConversationView, { conversation: conversation as never, uploadSessionId: surface === "live" ? session.id : undefined, onJumpToLatest() {} }))); await settle();
    },
    async showFailedComposer() {
      await act(async () => root.render(createElement(ConversationComposer, {
        session: { ...session, turn_state: { ...session.turn_state!, phase: "idle", revision: 2,
          last_turn: { completed_at: new Date().toISOString(), outcome: "failed", provider_failure_kind: "provider_capacity" } } as typeof session.turn_state },
        machineReachable: true, onBusyChange() {}, onVoiceOpenChange() {},
        messages: [{ id: "failed-task", role: "user", text: "retry this task" }],
      }))); await settle();
    },
    mode(value: typeof mode) { mode = value; },
    /** The server refuses each reply action with this code and changes nothing. */
    patchConflict(code: string | undefined) { patchConflict = code; },
    /** The server keeps earlier rows when it admits another one. */
    keepRows() { keepRows = true; },
    online(value: boolean) { Object.defineProperty(window.navigator, "onLine", { value, configurable: true }); },
    messages(value: readonly HistoryMessage[]) { transcript = value; },
    server(value: SharedOutboxSnapshot) { snapshot = value; },
    // Rendering fixtures that represent a known local send must retain that
    // ownership explicitly; a server snapshot alone is never sender evidence.
    async ownServer(value: SharedOutboxSnapshot) {
      await this.cacheJournal({ ...client.state(target), localIntentIds: value.items.map(item => item.id) });
      snapshot = value;
    },
    async cacheJournal(row: import("../src/sharedOutboxClient.ts").SharedClientTarget) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = factory!.open("agent-console-shared-admissions", 1);
        open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("targets", "readwrite"); tx.objectStore("targets").put(row);
        tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
      });
      db.close();
    },
    async attach(file: File) {
      const event = new window.Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { files: [file], items: [], types: ["Files"], getData: () => "" } });
      await act(async () => { editor().dispatchEvent(event); }); await settle();
    },
    async writeDraft(text: string) {
      const node = editor(), key = Object.keys(node).find(key => key.startsWith("__reactProps$"))!;
      await act(async () => (node as unknown as Record<string, { onChange(e: { target: { value: string } }): void }>)[key]!.onChange({ target: { value: text } }));
      await settle();
    },
    async send(text?: string) {
      if (text !== undefined) await this.writeDraft(text);
      const button = container.querySelector<HTMLButtonElement>('button[aria-label="Send reply"]');
      assert.ok(button); assert.equal(button.disabled, false);
      await act(async () => button.click()); await settle();
    },
    async close() { await act(async () => root.unmount()); client.close(); await ssr.close(); for (const [key, value] of saved) value ? Object.defineProperty(globalThis, key, value) : Reflect.deleteProperty(globalThis, key); await window.happyDOM.close(); },
  };
  } catch (error) {
    try {
      await act(async () => root.unmount());
    } finally {
      try {
        await ssr.close();
      } finally {
        for (const [key, value] of saved) value ? Object.defineProperty(globalThis, key, value) : Reflect.deleteProperty(globalThis, key);
        await window.happyDOM.close();
      }
    }
    throw error;
  }
}

test("reply normalizes tabs and carriage returns before admission", async () => {
  const h = await fixture();
  try {
    await h.send("first\tsecond\r\nthird\rfourth");
    assert.equal(h.admissions[0]?.text, "first    second\nthird\nfourth");
  } finally { await h.close(); }
});

test("reply with unsupported control characters explains the refusal", async () => {
  const h = await fixture();
  try {
    await h.send("first\u0001second");
    assert.match(h.container.textContent ?? "", /unsupported control characters/i);
    assert.equal(h.admissions.length, 0);
    assert.equal(h.editor().value, "first\u0001second");
  } finally { await h.close(); }
});

test("over-limit reply explains the size refusal", async () => {
  const h = await fixture();
  try {
    await h.send("é".repeat(8193));
    assert.match(h.container.textContent ?? "", /16 KiB/i);
    assert.equal(h.admissions.length, 0);
    assert.equal(h.editor().value, "é".repeat(8193));
  } finally { await h.close(); }
});

test("plain reply is admitted unchanged", async () => {
  const h = await fixture();
  try {
    await h.send("first line\nsecond line");
    assert.equal(h.admissions[0]?.text, "first line\nsecond line");
  } finally { await h.close(); }
});

test("a registered conversation submission route admits the reply through the extension route", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    assert.equal(h.scopedAdmissions.length, 1, "the registered extension route received the admission");
    assert.equal(h.scopedAdmissions[0]?.text, "scoped reply");
    assert.deepEqual(h.scopedAdmissions[0]?.target, { machine: session.machine, sessionId: session.id,
      sessionIncarnation: session.session_incarnation });
    assert.equal(h.scopedAdmissions[0]?.path, "/api/ext/fixture/conversation");
    assert.equal(h.admissions.length, 0, "the core outbox route is unused while a scoped route is registered");
    assert.equal(h.client.state(h.target).admissions.length, 0, "the admitted reply leaves the journal");
    assert.equal(h.client.error(h.target), undefined);
  } finally { await h.close(); }
});

test("a scoped admission keeps the pane's ownership of its reply across the server intent ID", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    const localId = await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    const item = h.client.state(h.target).snapshot.items.find(candidate => candidate.text === "scoped reply");
    assert.ok(item, "the scoped admission queued the reply");
    assert.notEqual(item!.id, localId, "the scoped route returned a server intent ID distinct from the journal ID");
    assert.ok(h.client.state(h.target).localIntentIds?.includes(item!.id),
      "the returned server intent ID is persisted as the local owner");
    await h.showReplies();
    assert.match(h.container.textContent ?? "", /scoped reply/, "the pane still displays the reply it owns after a scoped admission");
  } finally { await h.close(); }
});

test("a refused scoped submission surfaces the refusal and keeps the reply in the journal", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    h.scopedMode("refused");
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    assert.equal(h.scopedAdmissions.length, 1, "the extension route was asked to admit");
    assert.equal(h.admissions.length, 0, "the core outbox route is unused");
    assert.equal(h.client.state(h.target).admissions.length, 1, "the refused reply stays in the journal for a later retry");
    assert.match(h.client.error(h.target) ?? "", /Access changed|text is kept|Sync unconfirmed/);
  } finally { await h.close(); }
});

test("a malformed scoped record is not confirmed and keeps the reply in the journal", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    h.scopedMode("malformed");
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    assert.equal(h.scopedAdmissions.length, 1);
    assert.equal(h.client.state(h.target).admissions.length, 1, "an unparseable record never replaces the local intent");
    assert.match(h.client.error(h.target) ?? "", /Sync unconfirmed|text is kept/);
  } finally { await h.close(); }
});

test("a scoped record claiming submission without a receipt is not confirmed", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    h.scopedMode("submitted-no-receipt");
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    assert.equal(h.scopedAdmissions.length, 1);
    assert.equal(h.client.state(h.target).admissions.length, 1, "a submitted record without a receipt never replaces the local intent");
    assert.match(h.client.error(h.target) ?? "", /Sync unconfirmed|text is kept/);
  } finally { await h.close(); }
});

test("a scoped record with a mismatched receipt outcome is not confirmed", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    h.scopedMode("receipt-mismatch");
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    assert.equal(h.scopedAdmissions.length, 1);
    assert.equal(h.client.state(h.target).admissions.length, 1, "a receipt whose outcome contradicts the state never confirms the reply");
    assert.match(h.client.error(h.target) ?? "", /Sync unconfirmed|text is kept/);
  } finally { await h.close(); }
});

test("without a registered route the pane admits through the core outbox route", async () => {
  const h = await fixture(new IDBFactory(), false, session, []);
  try {
    await h.client.enqueue(session, "core reply");
    await h.client.sync(h.target);
    assert.equal(h.admissions.length, 1, "the core outbox route admitted the reply");
    assert.equal(h.scopedAdmissions.length, 0, "no scoped route is registered");
    assert.equal(h.client.error(h.target), undefined);
  } finally { await h.close(); }
});

test("conversation submission route registration guards invalid and conflicting routes", async () => {
  // A fresh harness gives a fresh module registry, so the guard state starts unset.
  const h = await fixture(new IDBFactory(), false, session, []);
  try {
    const api = await h.ssr.loadModule<typeof import("../src/api.ts")>("/src/api.ts");
    assert.equal(api.conversationSubmissionRoute(), undefined, "no route is registered before opt-in");
    assert.throws(() => api.registerConversationSubmissionRoute("/api/other/route"),
      /must be an \/api\/ext/);
    assert.throws(() => api.registerConversationSubmissionRoute("api/ext/fixture/conversation"),
      /must be an \/api\/ext/);
    api.registerConversationSubmissionRoute("/api/ext/fixture/conversation");
    assert.throws(() => api.registerConversationSubmissionRoute("/api/ext/other/route"),
      /already registered/);
    api.registerConversationSubmissionRoute("/api/ext/fixture/conversation");
    assert.equal(api.conversationSubmissionRoute(), "/api/ext/fixture/conversation", "re-registering the same route is idempotent");
  } finally { await h.close(); }
});

test("a scoped submission reconciles to a durable submitted receipt", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    const item = h.client.state(h.target).snapshot.items.find(candidate => candidate.text === "scoped reply");
    assert.ok(item, "the scoped admission queued an echo");
    assert.equal(item.state, "queued");
    // The synthetic dispatcher delivered it; the next core read reports the durable receipt.
    h.server({ revision: 2, compose_holds: [], items: [{ ...item, state: "submitted", revision: 2,
      request_id: "scoped-request", receipt: { request_id: "scoped-request", session_id: session.id,
        session_incarnation: session.session_incarnation!, outcome: "submitted", code: null } }] });
    await h.client.sync(h.target);
    const reconciled = h.client.state(h.target).snapshot.items.find(candidate => candidate.id === item.id);
    assert.equal(reconciled?.state, "submitted");
    assert.equal(reconciled?.receipt?.outcome, "submitted");
  } finally { await h.close(); }
});

test("fixture setup failure releases resources", async () => {
  if (process.env.OUTBOX_SETUP_FAILURE_CHILD === "1") {
    const failure: Plugin = { name: "fixture-setup-failure", enforce: "pre", resolveId(id) {
      if (id === "/src/ConversationComposer.tsx") throw new Error("fixture setup failure");
    } };
    await assert.rejects(fixture(new IDBFactory(), false, session, [failure]), /fixture setup failure/);
    return;
  }
  const child = spawnSync(process.execPath, ["--conditions=source", "--test", "--test-name-pattern=^fixture setup failure releases resources$", fileURLToPath(import.meta.url)], {
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, OUTBOX_SETUP_FAILURE_CHILD: "1" }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(child.error, undefined, `fixture subprocess did not exit: ${child.error?.message}`);
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.match(child.stdout, /fixture setup failure releases resources/);
});

test("failed background reads without admissions do not claim text is kept", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.failRead(); await h.client.sync(h.target);
    assert.equal(h.client.error(h.target), undefined);
    await h.client.sync(h.target);
    assert.equal(h.client.error(h.target), undefined);
  } finally { await h.close(); }
});

async function retryReconcilesAdmission(text: string) {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.online(false);
    const id = await h.client.enqueue(session, text);
    await h.showReplies(); await h.settle();
    h.online(true); h.failRead(); await act(async () => { await h.client.sync(h.target); });
    assert.match(h.container.textContent ?? "", /text is kept/);
    const retry = [...h.container.querySelectorAll("button")].find(button => button.textContent === "Retry now");
    assert.ok(retry);
    await act(async () => retry.click()); await h.settle();
    assert.equal(h.admissions[0]?.id, id);
    assert.equal(h.client.error(h.target), undefined);
  } finally { await h.close(); }
}

test("retry reconciles a pending admission with its original intent", () => retryReconcilesAdmission("pending reply"));
test("retry reconciles a hidden slash admission with its original intent", () => retryReconcilesAdmission("/status"));

for (const recovery of ["online", "focus", "visibilitychange"] as const) test(`${recovery} reconciles a pending warning`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.online(false);
    const id = await h.client.enqueue(session, "pending reply");
    await h.showReplies(); await h.settle();
    h.online(true); h.failRead(); await act(async () => { await h.client.sync(h.target); });
    assert.match(h.client.error(h.target) ?? "", /text is kept/);
    h.server({ revision: 1, compose_holds: [], items: [{ id, text: "pending reply", state: "queued", revision: 1,
      session_incarnation: "inc-1", created_at: 1, updated_at: 1, request_id: null, edit_hold: null, receipt: null, error_code: null }] });
    const view = h.container.ownerDocument.defaultView!;
    if (recovery === "online") h.online(false);
    if (recovery === "visibilitychange") Object.defineProperty(view.document, "visibilityState", { configurable: true, value: "hidden" });
    await h.settle();
    if (recovery === "online") h.online(true);
    if (recovery === "visibilitychange") Object.defineProperty(view.document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => { (recovery === "visibilitychange" ? view.document : view).dispatchEvent(new view.Event(recovery)); });
    await h.settle();
    assert.equal(h.client.error(h.target), undefined);
    assert.equal(h.client.state(h.target).admissions.length, 0);
    assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

for (const [code, reason] of [["structured-prompt-unsupported", /cannot receive queued replies/],
  ["outbox-shell-unavailable", /cannot run a shell command.*terminal view/],
  ["invalid-shell-command", /not a valid shell command/]] as const) test(`a reply refused with ${code} can be edited back into the composer`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.ownServer({ revision: 2, compose_holds: [], items: [{ id: "unsupported", text: "First line\nsecond line", session_incarnation: "inc-1",
      state: "refused", revision: 2, created_at: Date.now(), updated_at: Date.now(), request_id: null, receipt: null, edit_hold: null,
      error_code: code }] });
    await h.client.sync(h.target);
    const drafts = new Map<string, { text: string }>();
    await h.showReplies(session, [], undefined, drafts);
    assert.match([...h.container.querySelectorAll("[role=alert]")].map(node => node.textContent).join(" "), reason);
    const edit = [...h.container.querySelectorAll("button")].find(button => button.textContent === "Edit")!;
    assert.ok(edit, "the refusal offers Edit");
    await act(async () => edit.click()); await h.settle();
    assert.deepEqual([...drafts.values()].map(draft => draft.text), ["First line\nsecond line"]);
    assert.equal((h.patches[0] as { operation?: string }).operation, "discard_refused");
  } finally { await h.close(); }
});

const cachedReply = (id: string, state: "queued" | "sending"): SharedOutboxItem => ({ id, text: `lost ${state} reply`, state,
  session_incarnation: "inc-1", revision: 4, created_at: Date.now(), updated_at: Date.now(), request_id: state === "sending" ? `request-${id}` : null, receipt: null, edit_hold: null, error_code: null });
const rowText = (container: HTMLElement) => [...container.querySelectorAll(".history-outgoing-reply")].map(node => node.textContent ?? "");

test("cached replies a restored server lacks become discardable local rows after two lower reads, and nothing is sent", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.ownServer({ revision: 198, compose_holds: [], items: [cachedReply("a", "queued"), cachedReply("b", "sending")] });
    await h.client.sync(h.target);
    assert.equal(h.client.state(h.target).snapshot.revision, 198);
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.sync(h.target); await h.client.sync(h.target);
    await h.showReplies();
    assert.deepEqual(rowText(h.container).map(text => /Not on the server; it may have been sent/.test(text)), [true, true]);
    const buttons = [...h.container.querySelectorAll(".history-outgoing-reply button")].map(button => button.textContent);
    assert.deepEqual(buttons.filter(label => label === "Resend" || label === "Edit"), []);
    for (let left = 2; left > 0; left--) {
      const discard = [...h.container.querySelectorAll("button")].find(button => button.textContent === "Discard")!;
      await act(async () => discard.click()); await h.settle();
    }
    await h.client.sync(h.target); await h.settle();
    assert.deepEqual(rowText(h.container), []);
    assert.equal(h.admissions.length, 0, "a lost reply is never uploaded again");
    assert.equal(h.patches.length, 0, "discarding is local");
  } finally { await h.close(); }
});

test("a new reply after the server revision moved back shows its real server state", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.ownServer({ revision: 198, compose_holds: [], items: [cachedReply("a", "sending")] });
    await h.client.sync(h.target);
    assert.equal(h.client.state(h.target).snapshot.revision, 198);
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.enqueue(session, "fresh reply");
    await h.client.sync(h.target);
    const fresh = h.admissions[0]!.id;
    h.server({ revision: 6, compose_holds: [], items: [{ ...cachedReply(fresh, "queued"), text: "fresh reply", state: "refused", error_code: "agent-blocked" }] });
    await h.client.sync(h.target); await h.client.sync(h.target);
    await h.showReplies();
    const rows = rowText(h.container);
    assert.ok(rows.some(text => text.includes("fresh reply") && text.includes("Not delivered")), rows.join(" | "));
    assert.equal(h.admissions.length, 1);
  } finally { await h.close(); }
});

test("a single lower read changes nothing", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const cached = { revision: 198, compose_holds: [], items: [cachedReply("a", "queued")] };
    await h.ownServer(cached);
    await h.client.sync(h.target);
    assert.equal(h.client.state(h.target).snapshot.revision, 198);
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.sync(h.target);
    h.server(cached);
    await h.client.sync(h.target);
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.sync(h.target);
    const state = h.client.state(h.target);
    assert.equal(state.snapshot.revision, 198);
    assert.deepEqual(state.snapshot.items.map(item => item.id), ["a"]);
  } finally { await h.close(); }
});

test("a reply the recovering read missed is shown again when the server has it", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    // Another tab cached its upload after this tab's lower read was issued.
    await h.ownServer({ revision: 198, compose_holds: [], items: [cachedReply("other", "queued")] });
    await h.client.sync(h.target);
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.sync(h.target); await h.client.sync(h.target);
    h.server({ revision: 4, compose_holds: [], items: [{ ...cachedReply("other", "queued"), state: "refused", error_code: "agent-blocked" }] });
    await h.client.sync(h.target);
    await h.showReplies();
    const rows = rowText(h.container);
    assert.equal(rows.length, 1, rows.join(" | "));
    assert.ok(rows[0]!.includes("Not delivered") && rows[0]!.includes("Resend"), rows[0]);
  } finally { await h.close(); }
});

test("a waiting reply already proven by the transcript is not restored as lost", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.ownServer({ revision: 198, compose_holds: [], items: [cachedReply("a", "queued")] });
    await h.client.sync(h.target);
    await h.cacheJournal({ ...h.client.state(h.target), submittedProofs: { a: "delivered-turn" } });
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.sync(h.target); await h.client.sync(h.target);
    assert.equal(h.client.state(h.target).snapshot.revision, 3);
    assert.deepEqual(h.client.state(h.target).missing ?? [], []);
  } finally { await h.close(); }
});

test("lower reads separated by a current read do not count as consecutive", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const cached = { revision: 198, compose_holds: [], items: [cachedReply("a", "queued")] };
    const lower = { revision: 3, compose_holds: [], items: [] };
    await h.ownServer(cached);
    await h.client.sync(h.target);
    h.readOnce(lower);
    await h.client.sync(h.target); // a lower read, then a current closing read
    h.server(lower);
    await h.client.sync(h.target); // one lower read after the current one
    assert.equal(h.client.state(h.target).snapshot.revision, 198);
    assert.deepEqual(h.client.state(h.target).missing ?? [], []);
  } finally { await h.close(); }
});

test("an admitted reply shows Sending… with only Cancel", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.client.enqueue(session, "immutable sent message");
    await h.client.sync(h.target); await h.client.sync(h.target);
    await h.showReplies();
    const bubble = h.container.querySelector<HTMLElement>(".history-outgoing-bubble")!;
    assert.ok(bubble);
    await act(async () => bubble.click()); await h.settle();
    assertNoElement(h.container, "textarea", "sent messages have no post-send editor");
    assert.equal(replyMenuItems().length, 0, "a normal tap leaves the menu closed");
    assert.equal(h.container.querySelector('[role="status"]')?.textContent, "Sending…");
    assert.deepEqual([...h.container.querySelectorAll("button")].map(node => node.textContent), ["Cancel"], "an admitted reply has no Resend");
    assert.equal(h.patches.length, 0);
  } finally { await h.close(); }
});

test("a stored edit from an older client is preserved without replaying its mutation or hold", async () => {
  const factory = new IDBFactory(), h = await fixture(factory, false);
  let restored: InstanceType<typeof h.module.SharedOutboxClient> | undefined;
  try {
    const original = h.client.state(h.target);
    const legacy = { ...original, mutation: { id: "earlier-reply", body: {
      operation: "save_edit", text: "preserved unsent correction", hold_id: "earlier-hold",
      expected_session_incarnation: "inc-1", base_revision: 1,
    } }, holds: [{ id: "earlier-compose-hold", owner: "old-tab", wanted: true }], release_holds: [] };
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = factory.open("agent-console-shared-admissions", 1);
      open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("targets", "readwrite"); tx.objectStore("targets").put(legacy);
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
    });
    db.close();
    restored = new h.module.SharedOutboxClient(h.client.namespace, factory);
    await restored.ready; await restored.sync(h.target);
    assert.deepEqual(restored.retainedEdits(session).map(draft => draft.text), ["preserved unsent correction"]);
    assert.deepEqual(h.requests.filter(method => method !== "GET"), []);
    assert.equal(typeof (restored as unknown as { mutate?: unknown }).mutate, "undefined");
    assert.equal(typeof (restored as unknown as { compose?: unknown }).compose, "undefined");
  } finally { restored?.close(); await h.close(); }
});

for (const provider of ["codex", "claude"] as const) test(`new busy ${provider} reply is admitted to the shared edge collection before the composer clears`, async () => {
  const h = await fixture(new IDBFactory(), true, { ...session, agent: provider,
    provider_resume: { provider, session_id: "fixture-thread" } });
  try {
    await h.send("shared next turn");
    assert.equal(h.admissions.length, 1, "the production composer admits the new intent at the edge");
    assert.equal(h.snapshot().items[0]?.text, "shared next turn");
    assert.equal(h.editor().value, "");
  } finally { await h.close(); }
});

test("new input remains keyed without Web Locks or a client-side turn-state eligibility check", async () => {
  const h = await fixture(new IDBFactory(), true, { ...session, turn_state: undefined });
  try {
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
    await h.send("Let the native provider accept this input");
    assert.equal(h.admissions.length, 1);
    assert.ok(h.admissions[0]!.id);
    assert.equal(h.editor().value, "");
  } finally { await h.close(); }
});

test("offline new intent survives local restart and uploads its original ID exactly once", async () => {
  const factory = new IDBFactory(), h = await fixture(factory, false);
  const clients: { close(): void }[] = [];
  try {
    h.online(false);
    const id = await h.client.enqueue(session, "offline original");
    assert.equal(h.client.state(h.target).admissions[0]?.attempted, false);
    assert.equal(h.admissions.length, 0);
    await h.showReplies();
    assert.equal(h.container.querySelector('[role="status"]')?.textContent, "Sending…");
    assertNoElement(h.container, "button", "a journaled reply has no Resend");
    const restored = new h.module.SharedOutboxClient(h.client.namespace, factory); clients.push(restored); await restored.ready;
    assert.equal(restored.state(h.target).admissions[0]?.id, id);
    h.online(true);
    await act(async () => { await restored.sync(h.target); await h.client.sync(h.target); });
    assert.deepEqual(h.admissions, [{ id, text: "offline original" }]);
    assert.equal(restored.state(h.target).admissions.length, 0);
  } finally { for (const client of clients) client.close(); await h.close(); }
});
for (const mode of ["lost-put", "malformed-put"] as const) test(`${mode}: ambiguous admission reconciles the same intent without a second submission`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.mode(mode); await h.client.enqueue(session, "uncertain admission"); await h.client.sync(h.target); await h.settle();
    // The server accepted the intention even though its ACK was unusable.
    h.mode("normal"); await h.client.sync(h.target);
    assert.equal(h.admissions.length, 1);
    assert.equal(h.client.state(h.target).snapshot.items[0]?.id, h.admissions[0]?.id);
    assert.equal(h.client.state(h.target).admissions.length, 0);
  } finally { await h.close(); }
});

test("actual incarnation replacement preserves local text without uploading it", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.online(false); await h.client.enqueue(session, "old target only");
    h.client.observe([{ ...session, session_incarnation: "replacement" }]);
    h.online(true); await h.client.sync(h.target);
    assert.equal(h.admissions.length, 0);
    assert.equal(h.client.state(h.target).admissions[0]?.text, "old target only");
    assert.match(h.client.error(h.target) ?? "", /restarted/);
  } finally { await h.close(); }
});

test("unavailable durable storage preserves the composer draft and makes no queue request", async () => {
  const h = await fixture(null);
  try {
    await h.send("keep this unsaved draft");
    assert.equal(h.editor().value, "keep this unsaved draft");
    assert.equal(h.client.state(h.target).admissions.length, 0);
    assert.deepEqual(h.requests, [], "the write-capable client must establish storage before synchronizing");
    assert.match(h.container.textContent, /storage.*unavailable/i);
  } finally { await h.close(); }
});

test("account replacement during a collection read cannot upload or import the old principal's text", async () => {
  const factory = new IDBFactory(), h = await fixture(factory, false);
  const storage = await h.ssr.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
  let replacement: InstanceType<typeof h.module.SharedOutboxClient> | undefined;
  const gate = h.blockRead();
  try {
    h.online(false); const id = await h.client.enqueue(session, "original account only");
    h.online(true); const sync = h.client.sync(h.target); await gate.entered;
    storage.setPrincipalStorageNamespace("replacement-account"); gate.release(); await sync;
    assert.equal(h.admissions.length, 0);
    assert.equal(h.client.state(h.target).admissions[0]?.id, id);
    replacement = new h.module.SharedOutboxClient(h.module.sharedOutboxNamespace(), factory); await replacement.ready;
    assert.equal(replacement.state(h.target).admissions.length, 0);
    await assert.rejects(h.client.enqueue(session, "stale composer"), /account changed/i);
    storage.setPrincipalStorageNamespace("alice");
    await h.client.sync(h.target);
    assert.deepEqual(h.admissions, [{ id, text: "original account only" }]);
  } finally { gate.release(); replacement?.close(); storage.setPrincipalStorageNamespace("alice"); await h.close(); }
});

test("enqueue during an in-flight refresh is retained and admitted without waiting for the poll timer", async () => {
  const h = await fixture(new IDBFactory(), false), gate = h.blockRead();
  try {
    const sync = h.client.sync(h.target); await gate.entered;
    const id = await h.client.enqueue(session, "arrived during refresh");
    gate.release(); await sync; await h.settle();
    assert.deepEqual(h.admissions, [{ id, text: "arrived during refresh" }]);
  } finally { gate.release(); await h.close(); }
});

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

const sharedItem = (id: string, text: string, state: "queued" | "sending" | "unknown" | "refused" | "submitted", createdAt: number): SharedOutboxItem => ({
  id, text, state, revision: 3, session_incarnation: "inc-1", created_at: createdAt, updated_at: createdAt, edit_hold: null, error_code: null,
  request_id: state === "queued" ? null : id,
  receipt: state === "queued" || state === "sending" ? null : { request_id: id, session_id: session.id, session_incarnation: "inc-1", outcome: state,
    code: state === "submitted" ? null : state === "unknown" ? "structured-prompt-outcome-unknown" : "session-blocked" },
});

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

// The daemon records an agy shell input row at admission, before the command runs (#991).
const shellAgy = makeSession({ machine: session.machine, id: session.id, session_incarnation: session.session_incarnation, agent: "agy",
  provider_resume: { provider: "agy", session_id: "fixture-thread" }, capabilities: ["agy_shell_v1"] });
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

// Idle time and similar history alone cannot prove non-delivery.
const idleSession = { ...session, turn_state: { ...session.turn_state!, phase: "idle", revision: 2,
  phase_changed_at: new Date().toISOString() } as typeof session.turn_state };
const button = (h: { container: HTMLElement }, label: string) =>
  [...h.container.querySelectorAll("button")].find(node => node.textContent === label);
const MAIN = "Check and resend";
const replyButtons = (h: { container: HTMLElement }) => [...h.container.querySelectorAll(".history-outgoing-reply button")].map(node => node.textContent);
/** The confirmation is a portal, outside the conversation container. */
const dialogButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(node => node.textContent === label);

test("unknown delivery separates checking, discarding and queue release", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "unconfirmed reply", "unknown", Date.now() - 5000)] });
    await h.client.sync(h.target); await h.showReplies(session, []);
    const notes = [...h.container.querySelectorAll(".history-outgoing-note")].map(node => node.textContent ?? "");
    assert.equal(notes.length, 1, "one sentence explains the state and the action");
    assert.match(notes[0]!, /may already have arrived/i);
    assert.deepEqual([...h.container.querySelectorAll("button")].map(node => node.textContent), ["Continue queue", "Check and resend", "Discard"]);
    assert.deepEqual(h.requests.filter(method => method !== "GET"), []);
  } finally { await h.close(); }
});
function advanceClock(ms: number): () => void {
  const real = Date.now; Date.now = () => real() + ms; return () => { Date.now = real; };
}
const AFTER_GRACE_MS = 31_000;

test("#782 a reply is not called Not delivered the moment the session goes idle", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 60_000, sent = "delivered mid-turn, transcript not refreshed yet";
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, sent, "unknown", createdAt)] });
    await h.client.sync(h.target); await h.showReplies(idleSession, []);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Unknown");
    assert.ok(!h.container.textContent?.includes("Not delivered"), "idle alone is not proof of non-delivery");
    // The refreshed transcript has the turn: it never turns into Not delivered.
    const restore = advanceClock(AFTER_GRACE_MS);
    try {
      await h.showReplies(idleSession, [{ id: "turn", role: "user", text: sent, timestamp: new Date(createdAt + 1000).toISOString() }]);
    } finally { restore(); }
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply .history-bubble").length, 1);
    assert.ok(!h.container.textContent?.includes("Not delivered"));
  } finally { await h.close(); }
});

test("explicit Discard clears the blocker and the attempt without another admission", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "unconfirmed reply", "unknown", Date.now() - 60_000)] });
    await h.client.sync(h.target); await h.showReplies(idleSession, []);
    await act(async () => { button(h, "Discard")!.click(); }); await h.settle();
    assert.equal(h.admissions.length, 0);
    assert.deepEqual(h.requests.filter(method => method !== "GET"), ["DELETE"]);
    assert.equal(h.container.querySelectorAll(".queue-blocker").length, 0, "no second banner follows");
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 0);
  } finally { await h.close(); }
});

test("an unknown attachment is never automatically re-admitted", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), text = "'/fixture/sessions/shared-reply/attachments/stored.png'";
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, text, "unknown", Date.now() - 60_000)] });
    await h.client.sync(h.target); await h.showReplies(idleSession, []);
    assert.ok(!button(h, "Resend")); assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("a later turn and elapsed time do not prove non-delivery", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID(), createdAt = Date.now() - 60_000;
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "unconfirmed reply", "unknown", createdAt)] });
    await h.client.sync(h.target);
    const later = { ...session, turn_state: { ...session.turn_state!, last_turn: { completed_at: new Date().toISOString(), outcome: "completed" } } as typeof session.turn_state };
    const restore = advanceClock(AFTER_GRACE_MS);
    try { await h.showReplies(later, []); } finally { restore(); }
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Unknown");
    assert.ok(!button(h, "Resend")); assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("a lost resend response recovers the linked echo from the snapshot without replaying the action", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const refused = sharedItem("original", "Keep this reply", "refused", Date.now());
    await h.ownServer({ revision: 3, compose_holds: [], items: [refused] });
    await h.client.sync(h.target); await h.showReplies();
    h.mode("lost-patch");
    await act(async () => button(h, "Resend")!.click()); await h.settle();
    assert.match(h.container.textContent!, /Keep this reply/);
    h.mode("normal");
    await act(async () => h.client.sync(h.target)); await h.showReplies();
    const next = h.snapshot().items[0]!;
    assert.equal(next.resend_of, refused.request_id);
    assert.equal(h.container.querySelector(".history-outgoing-text")?.textContent, refused.text);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
    assert.deepEqual(h.requests.filter(method => method !== "GET"), ["PATCH"]);
  } finally { await h.close(); }
});

for (const label of ["Resend", "Discard"]) test(`${label} on a reply that another client resent shows the server state`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const refused = sharedItem("original", "Keep this reply", "refused", Date.now());
    await h.ownServer({ revision: 3, compose_holds: [], items: [refused] });
    await h.client.sync(h.target); await h.showReplies();
    h.server({ revision: 4, compose_holds: [], items: [{ ...refused, state: "queued", revision: refused.revision + 1,
      request_id: null, receipt: null, error_code: null }] });
    await act(async () => button(h, label)!.click()); await h.settle();
    assert.equal(h.patches.length, 1);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
    assert.equal(h.container.querySelector(".history-outgoing-text")?.textContent, refused.text);
    assertNoElement(h.container, '[role="alert"]', "the reply shows its current state, not an error");
  } finally { await h.close(); }
});

for (const [code, reason] of [
  ["outbox-maintenance", "The server is in maintenance. Your text is kept. Try again shortly."],
  ["outbox-lifecycle-pending", "This session is being stopped, archived or deleted. Try again after that finishes."],
  ["outbox-not-refused", "The server has no proof that this reply was not delivered, so it was not sent again."],
] as const) test(`a Resend refused as ${code} keeps the reply and shows that reason until the next action`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const refused = sharedItem("original", "Keep this reply", "refused", Date.now());
    await h.ownServer({ revision: 3, compose_holds: [], items: [refused] });
    await h.client.sync(h.target); await h.showReplies();
    h.patchConflict(code);
    const reads = h.requests.filter(method => method === "GET").length;
    await act(async () => button(h, "Resend")!.click()); await h.settle();
    assert.ok(h.requests.filter(method => method === "GET").length > reads, "the server state is read again");
    const alerts = () => [...h.container.querySelectorAll('[role="alert"]')].map(node => node.textContent);
    assert.equal(alerts()[0], reason);
    assert.deepEqual(replyButtons(h), ["Discard", "Resend"]);
    await act(async () => h.client.sync(h.target)); await h.settle();
    assert.equal(alerts()[0], reason, "a background read does not remove the reason");
    h.patchConflict(undefined);
    await act(async () => button(h, "Resend")!.click()); await h.settle();
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
    assertNoElement(h.container, '[role="alert"]');
  } finally { await h.close(); }
});

test("an older daemon hides the check, keeps the text and leaves only the confirmed resend", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = sharedItem("first", "Still saved", "unknown", Date.now());
    await h.ownServer({ revision: 3, compose_holds: [], items: [item] });
    await h.client.sync(h.target); await h.showReplies();
    h.checkCode("outbox-settle-unsupported");
    await act(async () => button(h, MAIN)!.click()); await h.settle();
    assert.match(h.container.textContent!, /Still saved.*Unknown.*Review the conversation/);
    assert.deepEqual(replyButtons(h), ["Send again anyway", "Discard"]);
    assert.deepEqual(h.requests.filter(method => method !== "GET"), ["POST"]);
  } finally { await h.close(); }
});

for (const provider of ["claude", "codex", "agy"] as const) test(`${provider} keeps a colliding reply through a check and its automatic linked resend until transcript handoff`, async () => {
  const shown = { ...session, agent: provider, provider_resume: { provider, session_id: "fixture-thread" } };
  const h = await fixture(new IDBFactory(), false, shown);
  try {
    const text = "Review the plan\nInclude the timeline";
    const id = await h.client.enqueue(shown, text);
    const mail: HistoryMessage = { id: "incoming", role: "user", row_class: "notice", text, timestamp: new Date().toISOString() };
    await h.showReplies(shown, [mail]);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
    const item = sharedItem(id, text, "unknown", Date.now());
    h.server({ revision: 3, compose_holds: [], items: [item] });
    await act(async () => h.client.sync(h.target)); await h.showReplies(shown, [mail]);
    assert.equal(h.container.querySelector(".history-outgoing-text")?.textContent, text);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Unknown");
    assert.ok(!button(h, "Resend"));
    await act(async () => button(h, MAIN)!.click()); await h.settle();
    assert.match(h.container.textContent!, /The agent is still working\. Salon could not confirm delivery\./);
    assert.deepEqual(h.patches, [], "an unproven reply is not sent again");
    assert.deepEqual(replyButtons(h), [MAIN, "Send again anyway", "Discard"]);
    h.checkCode("prompt-not-delivered");
    const seen = new Set<string>();
    const stop = h.client.subscribe(() => { for (const label of replyButtons(h)) seen.add(label ?? ""); });
    await act(async () => button(h, MAIN)!.click()); await h.settle(); stop();
    assert.ok(!seen.has("Resend"), "the proven refusal is not offered as a second step");
    assert.deepEqual(h.checks, Array(2).fill(`/api/sessions/fixture/shared-reply/prompt/v2/${id}/settle?expected_session_incarnation=inc-1`));
    assert.deepEqual(h.patches, [{ operation: "retry_refused", resend_of: id, base_revision: 4, expected_session_incarnation: "inc-1" }]);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
    const next = h.snapshot().items[0]!;
    assert.notEqual(next.id, id);
    assert.equal(next.resend_of, id);
    assert.equal(h.container.querySelector(".history-outgoing-text")?.textContent, text);
    assert.equal(h.admissions.length, 1);
    h.server({ revision: 6, compose_holds: [], items: [sharedItem(next.id, text, "submitted", item.created_at)] });
    await act(async () => h.client.sync(h.target)); await h.showReplies(shown, [mail]);
    assert.equal(h.container.querySelector(".history-outgoing-text")?.textContent, text);
    assertNoElement(h.container, ".history-outgoing-status, button");
    await h.showReplies(shown, [mail, { id: "turn", role: "user", text, timestamp: new Date().toISOString() }]);
    assertNoElement(h.container, ".history-outgoing-reply");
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
const attachment = { origin: "user_attachment" as const };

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

const early = (id: string, at: number, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ id, role: "user", text: "Same words", timestamp: new Date(at).toISOString(), ...extra });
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

test("manual refresh retires server-submitted local echoes without changing unconfirmed replies", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const submitted = crypto.randomUUID(), pending = crypto.randomUUID();
    const item = (id: string, state: "submitted" | "unknown"): SharedOutboxItem => ({
      id, text: "Same example", state, revision: 1,
      session_incarnation: "inc-1", created_at: 1, updated_at: 2, request_id: id, edit_hold: null, error_code: null,
      receipt: { request_id: id, session_id: session.id, session_incarnation: "inc-1", outcome: state, code: state === "unknown" ? "structured-prompt-outcome-unknown" : null },
    });
    await h.ownServer({ revision: 1, compose_holds: [], items: [item(submitted, "submitted"), item(pending, "unknown")] });
    await h.client.sync(h.target);
    await h.showReplies();
    assert.match(h.container.textContent ?? "", /Same example/);
    const requests = h.requests.length;
    await act(async () => { await h.client.refreshConversation(session); });
    await h.showReplies();
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1);
    await h.showReplies(session, [{ id: "turn", role: "user", text: "Same example", timestamp: new Date(3).toISOString() }]);
    assert.equal(h.container.querySelectorAll(".history-outgoing-reply").length, 1, "the submitted reply reserves its turn from an identical unknown reply");
    assert.ok(h.requests.slice(requests).every(method => method === "GET"));
    assert.equal(h.snapshot().items.length, 2);
  } finally { await h.close(); }
});

test("hiding an unknown echo keeps the delivery check available", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "unconfirmed reply", "unknown", Date.now() - 5000)] });
    await h.client.sync(h.target); await h.client.dismiss(h.target, id); await h.showReplies(session, []);
    assert.ok(!h.container.textContent?.includes("unconfirmed reply"));
    assert.ok(button(h, "Check")); assert.ok(!button(h, "Resend"));
    assert.deepEqual(h.requests.filter(method => method !== "GET"), []);
  } finally { await h.close(); }
});

test("a confirmed historical transfer keeps original identities and does not post a reply", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const entries = [{ id: "old-a", text: "Earlier attempt", request_id: "request-a" },
      { id: "old-b", text: "Earlier waiting reply", request_id: null }];
    await h.client.transferAdmissions(session, entries); await h.settle();
    await h.client.transferAdmissions(session, entries); await h.settle();
    assert.equal(h.admissions.length, 0);
    assert.deepEqual(h.snapshot().items.map(item => [item.id, item.request_id]), [["old-a", "request-a"], ["old-b", null]]);
  } finally { await h.close(); }
});

test("a lost transfer acknowledgement retains local rows and retries without duplicates", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const local = await h.ssr.loadModule<typeof import("../src/conversationOutbox.ts")>("/src/conversationOutbox.ts");
    const outbox = local.conversationOutbox(); await outbox.ready;
    await (outbox as unknown as { change(session: typeof session, edit: (queue: { items: unknown[] }) => void): Promise<void> }).change(session, queue => {
      queue.items.push({ id: "old-a", requestId: "old-request", text: "Earlier attempt", incarnation: "inc-1", state: "unknown", attemptedAt: 1 },
        { id: "old-b", requestId: "old-b", text: "Waiting reply", incarnation: "inc-1", state: "queued", queuedAt: 2 });
    });
    h.mode("lost-transfer");
    await assert.rejects(outbox.transfer(session, items => h.client.transferAdmissions(session, items)));
    assert.equal(outbox.items(session).length, 2);
    assert.deepEqual(h.snapshot().items.map(item => item.id), ["old-a", "old-b"]);
    h.mode("normal"); await outbox.transfer(session, items => h.client.transferAdmissions(session, items));
    assert.equal(outbox.items(session).length, 0);
    assert.deepEqual(h.snapshot().items.map(item => [item.id, item.request_id]), [["old-a", "old-request"], ["old-b", null]]);
    assert.equal(h.admissions.length, 0, "no provider-facing admission is repeated by the browser");
  } finally { await h.close(); }
});

test("a viewer sees a minimal foreign blocker without a release action", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.blockers([{ id: "a".repeat(64), kind: "unconfirmed", since: 1, revision: 2, own: false, can_release: false }]);
    await h.client.sync(h.target); await h.showReplies(session, []);
    assert.match(h.container.textContent ?? "", /An earlier reply has unconfirmed delivery/);
    assert.ok(!button(h, "Continue queue"));
    assert.ok(!h.container.textContent?.includes("Private reply"));
    assert.ok(!h.container.textContent?.includes("other-principal"));
  } finally { await h.close(); }
});

test("an authorized owner can identify and release an edit hold", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.blockers([{ id: "a".repeat(64), kind: "hold", since: 1, revision: 2, own: false, can_release: true }]);
    await h.client.sync(h.target); await h.showReplies(session, []);
    assert.match(h.container.textContent ?? "", /An edit hold has paused the queue/);
    const release = button(h, "Release hold"); assert.ok(release);
    await act(async () => { release.click(); await h.settle(); });
    assert.equal(h.blockerReleases.length, 1);
    assert.ok(!h.container.textContent?.includes("Private reply"));
  } finally { await h.close(); }
});

test("Continue queue keeps the unconfirmed reply and its Check action", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = "retirable-reply";
    await h.ownServer({ revision: 3, compose_holds: [], items: [sharedItem(id, "Earlier reply", "unknown", Date.now())] });
    await h.client.sync(h.target); await h.showReplies(session, []);
    assert.equal(h.container.querySelectorAll(".queue-blocker").length, 1, "one banner for one attempt");
    assert.ok(button(h, "Continue queue") && !button(h, "Retire attempt"));
    await act(async () => { button(h, "Continue queue")!.click(); await h.settle(); });
    assert.ok(button(h, MAIN));
    assert.match(h.container.textContent ?? "", /Earlier reply/);
    assert.deepEqual(h.requests.filter(method => method !== "GET"), ["POST"]);
    assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("another sender's attempt that the viewer may only release keeps Continue queue", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.blockers([{ id: "a".repeat(64), kind: "unconfirmed", since: 1, revision: 2, own: false, can_release: true }]);
    await h.client.sync(h.target); await h.showReplies(session, []);
    assert.match(h.container.textContent ?? "", /An earlier reply has unconfirmed delivery/);
    assert.ok(!button(h, "Mark as sent"));
    await act(async () => { button(h, "Continue queue")!.click(); await h.settle(); });
    assert.equal(h.blockerReleases.length, 1);
    assert.deepEqual(h.requests.filter(method => method === "DELETE"), []);
  } finally { await h.close(); }
});

test("a failed blocker read reports unavailable queue status without claiming a saved reply", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.mode("blocker-unavailable"); await h.client.sync(h.target); await h.showReplies(session, []);
    assert.match(h.container.textContent ?? "", /Queue status is unavailable/);
    assert.ok(!h.container.textContent?.includes("Your text is kept"));
  } finally { await h.close(); }
});

test("an overtaken transferred reply offers Send or Discard without automatic admission", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const id = crypto.randomUUID();
    await h.ownServer({ revision: 3, compose_holds: [], items: [{ ...sharedItem(id, "Earlier reply", "refused", Date.now()),
      request_id: null, receipt: null, error_code: "outbox-transfer-overtaken" }] });
    await h.client.sync(h.target); await h.showReplies(session, []);
    assert.match(h.container.textContent ?? "", /overtaken while this browser was offline/i);
    assert.ok(button(h, "Send")); assert.ok(button(h, "Discard")); assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

test("a pruned legacy replay is retired locally without another send or visible echo", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.mode("pruned");
    await h.client.enqueue(session, "Previously handled reply");
    await h.client.sync(h.target); await h.settle();
    await h.client.sync(h.target); await h.showReplies();
    assert.equal(h.admissions.length, 1, "the client does not replay the tombstoned admission");
    assert.equal(h.client.state(h.target).admissions.length, 0);
    assert.ok(!h.container.textContent?.includes("Previously handled reply"));
  } finally { await h.close(); }
});

test("#994 repair plans only this device's Sent replies the transcript does not prove", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now() - 20 * 60_000;
    const stuck = sharedItem("stuck-a", "!echo stuck", "submitted", now);
    const delivered = sharedItem("delivered-b", "a reply that reached the session", "submitted", now + 1);
    const proven = sharedItem("proven-c", "an already proven reply", "submitted", now + 2);
    const dismissed = sharedItem("dismissed-d", "a dismissed reply", "submitted", now + 3);
    const held = { ...sharedItem("held-e", "a held reply", "submitted", now + 4), edit_hold: "hold-a" };
    const foreign = sharedItem("foreign-g", "another device's reply", "submitted", now + 6);
    const unknown = sharedItem("unknown-h", "an uncertain reply", "unknown", now + 7);
    const refused = sharedItem("refused-i", "a refused reply", "refused", now + 8);
    const queued = sharedItem("queued-j", "a queued reply", "queued", now + 9);
    const recent = sharedItem("recent-k", "a reply still inside its proof window", "submitted", Date.now() - 60_000);
    const items = [stuck, delivered, proven, dismissed, held, foreign, unknown, refused, queued, recent];
    await h.cacheJournal({ ...h.client.state(h.target), localIntentIds: items.filter(item => item !== foreign).map(item => item.id),
      unattributedIntentIds: [foreign.id], submittedProofs: { [proven.id]: "turn-proven" }, dismissedIds: [dismissed.id] });
    h.server({ revision: 5, compose_holds: [], items });
    await h.client.sync(h.target);
    const turn: HistoryMessage = { id: "turn-delivered", role: "user", text: delivered.text, timestamp: new Date(now + 1_000).toISOString() };
    const since: number[] = [];
    const planned = await h.client.stuckSentReplies(session, async from => { since.push(from); return [turn]; });
    assert.deepEqual(planned?.map(item => item.id), ["stuck-a"], "only the unproven reply this device shows as Sent");
    assert.deepEqual(since, [stuck.created_at], "the transcript is read back to the oldest candidate");
    assert.ok(Object.hasOwn(h.client.state(h.target).submittedProofs ?? {}, delivered.id), "the delivered reply is proven, not retired");
    assert.equal(await h.client.stuckSentReplies(session, async () => null), null, "an unreadable transcript cannot be checked");
    assert.deepEqual(h.patches, [], "planning never changes the server");
  } finally { await h.close(); }
});

test("#994 sessions with nothing to check read no transcript", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now() - 20 * 60_000;
    await h.ownServer({ revision: 5, compose_holds: [], items: [sharedItem("stuck-a", "!echo stuck", "submitted", now)] });
    await h.client.sync(h.target);
    let reads = 0;
    const read = async () => { reads++; return []; };
    assert.deepEqual(await h.client.stuckSentReplies({ ...session, read_only: true }, read), [], "a read-only session is never cleared");
    assert.deepEqual(await h.client.stuckSentReplies({ ...session, session_incarnation: undefined }, read), []);
    assert.deepEqual(await h.client.stuckSentReplies({ ...session, id: "another-session" }, read), []);
    assert.equal(reads, 0);
  } finally { await h.close(); }
});

test("#994 a young reply is not planned, so a turn still on its way is never treated as stuck", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.ownServer({ revision: 5, compose_holds: [], items: [sharedItem("young-a", "!echo just sent", "submitted", Date.now() - 60_000)] });
    await h.client.sync(h.target);
    let reads = 0;
    assert.deepEqual(await h.client.stuckSentReplies(session, async () => { reads++; return []; }), []);
    assert.equal(reads, 0);
  } finally { await h.close(); }
});

test("#994 a reply sent recently after waiting in the queue is not planned, at plan time or at confirm", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const waited = { ...sharedItem("waited-a", "!echo waited", "submitted", Date.now() - 30 * 60_000), updated_at: Date.now() - 60_000 };
    await h.ownServer({ revision: 5, compose_holds: [], items: [waited] });
    await h.client.sync(h.target);
    let reads = 0;
    const read = async () => { reads++; return []; };
    assert.deepEqual(await h.client.stuckSentReplies(session, read), [], "the proof window starts when the reply was sent");
    assert.deepEqual(await h.client.clearStuckSentReplies(session, [waited], read), { cleared: 0, failed: 0, unchecked: false });
    assert.equal(reads, 0, "no transcript read at plan time or at confirm");
    assert.deepEqual(h.patches, []);
  } finally { await h.close(); }
});

test("#994 a cached reply of an earlier incarnation is never planned", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const earlier = { ...sharedItem("earlier-a", "!echo earlier", "submitted", Date.now() - 20 * 60_000), session_incarnation: "inc-0" };
    await h.cacheJournal({ ...h.client.state(h.target), snapshot: { revision: 5, compose_holds: [], items: [earlier] }, localIntentIds: [earlier.id] });
    await h.client.discardMissing(h.target, "none");
    let reads = 0;
    assert.deepEqual(await h.client.stuckSentReplies(session, async () => { reads++; return []; }), []);
    assert.equal(reads, 0);
  } finally { await h.close(); }
});

test("#994 confirm re-checks delivery and retires only replies still stuck at the planned revision", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const old = Date.now() - 20 * 60_000;
    const stuck = sharedItem("stuck-a", "!echo stuck", "submitted", old);
    const late = sharedItem("late-b", "a reply whose turn arrives late", "submitted", old + 1);
    await h.ownServer({ revision: 5, compose_holds: [], items: [stuck, late] });
    await h.client.sync(h.target);
    const planned = await h.client.stuckSentReplies(session, async () => []);
    assert.deepEqual(planned?.map(item => item.id), ["stuck-a", "late-b"]);
    const turn: HistoryMessage = { id: "late-turn", role: "user", text: late.text, timestamp: new Date(old + 5_000).toISOString() };
    assert.deepEqual(await h.client.clearStuckSentReplies(session, planned!, async () => [turn]),
      { cleared: 1, failed: 0, unchecked: false }, "the reply proven since planning is skipped and not counted");
    assert.deepEqual(h.snapshot().items.map(item => [item.id, item.state]), [["stuck-a", "cancelled"], ["late-b", "submitted"]]);
    assert.equal(h.patches.length, 1);
  } finally { await h.close(); }
});

test("#994 confirm retires nothing in a session whose transcript it can no longer check", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const stuck = sharedItem("stuck-a", "!echo stuck", "submitted", Date.now() - 20 * 60_000);
    await h.ownServer({ revision: 5, compose_holds: [], items: [stuck] });
    await h.client.sync(h.target);
    const planned = await h.client.stuckSentReplies(session, async () => []);
    assert.deepEqual(await h.client.clearStuckSentReplies(session, planned!, async () => null), { cleared: 0, failed: 0, unchecked: true });
    assert.deepEqual(h.patches, []);
    assert.deepEqual(await h.client.clearStuckSentReplies(session, [{ ...stuck, revision: 2 }], async () => []),
      { cleared: 0, failed: 0, unchecked: false }, "a reply that changed since planning is not retired");
    assert.deepEqual(h.patches, []);
  } finally { await h.close(); }
});

test("#994 clearing retires each submitted reply on the server and another device stops showing it", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now();
    await h.ownServer({ revision: 5, compose_holds: [], items: [sharedItem("sent-a", "first", "submitted", now),
      sharedItem("unknown-b", "second", "unknown", now), sharedItem("sent-c", "third", "submitted", now)] });
    await h.client.sync(h.target);
    const items = h.snapshot().items.filter(item => item.state === "submitted");
    assert.deepEqual(await h.client.clearSubmittedReplies(session, items), { cleared: 2, failed: 0 });
    assert.deepEqual(h.patches, [
      { operation: "retire_submitted", base_revision: 3, expected_session_incarnation: "inc-1" },
      { operation: "retire_submitted", base_revision: 3, expected_session_incarnation: "inc-1" },
    ]);
    assert.deepEqual(h.snapshot().items.map(item => item.state), ["cancelled", "unknown", "cancelled"], "other states are untouched");
    assert.deepEqual(h.client.outgoingItems(h.client.state(h.target)).filter(item => item.state === "submitted"), [],
      "this device adopts the retired rows");
    const other = new h.module.SharedOutboxClient(h.client.namespace, new IDBFactory());
    try {
      await other.ready; await other.sync(h.target);
      assert.deepEqual(other.state(h.target).snapshot.items.filter(item => item.state === "submitted"), [],
        "a second device of the same owner reads no Sent reply");
    } finally { other.close(); }
  } finally { await h.close(); }
});

test("#994 a denied or failed clear leaves the reply submitted and is reported", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now();
    await h.ownServer({ revision: 5, compose_holds: [], items: [sharedItem("sent-a", "first", "submitted", now)] });
    await h.client.sync(h.target);
    const items = h.snapshot().items;
    h.mode("denied-patch");
    assert.deepEqual(await h.client.clearSubmittedReplies(session, items), { cleared: 0, failed: 1 });
    h.mode("normal");
    assert.equal(h.snapshot().items[0]!.state, "submitted");
    assert.equal(h.client.state(h.target).snapshot.items[0]!.state, "submitted");
    assert.deepEqual(await h.client.clearSubmittedReplies({ ...session, read_only: true }, items), { cleared: 0, failed: 1 },
      "a read-only session never sends a clear");
    assert.equal(h.patches.length, 1);
  } finally { await h.close(); }
});

test("#994 a conflicting clear counts as cleared only when the server row is no longer submitted", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now();
    const stale = { ...sharedItem("sent-a", "first", "submitted", now), revision: 2 };
    h.server({ revision: 5, compose_holds: [], items: [{ ...stale, revision: 4, state: "cancelled" }, { ...sharedItem("sent-b", "second", "submitted", now), revision: 4 }] });
    assert.deepEqual(await h.client.clearSubmittedReplies(session, [stale, { ...stale, id: "sent-b" }]), { cleared: 1, failed: 1 });
    assert.equal(h.snapshot().items[1]!.state, "submitted", "a stale revision changes nothing");
  } finally { await h.close(); }
});

test("#994 a clear refused because the account changed is reported as failed without a re-read", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const now = Date.now();
    const item = sharedItem("sent-a", "first", "submitted", now);
    h.server({ revision: 5, compose_holds: [], items: [item] });
    h.remotePrincipal("another-owner");
    const before = h.requests.length;
    assert.deepEqual(await h.client.clearSubmittedReplies(session, [item]), { cleared: 0, failed: 1 });
    assert.deepEqual(h.requests.slice(before), ["PATCH"], "no read under another account");
    assert.equal(h.snapshot().items[0]!.state, "submitted");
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

test("a missing receipt on Check keeps the action and saved text with accurate guidance", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = sharedItem("first", "Still saved", "unknown", Date.now());
    await h.ownServer({ revision: 3, compose_holds: [], items: [item] });
    await h.client.sync(h.target); await h.showReplies();
    h.checkCode("prompt-receipt-not-found");
    await act(async () => button(h, MAIN)!.click()); await h.settle();
    assert.match(h.container.textContent!, /Still saved.*Unknown.*No receipt/);
    assert.deepEqual(replyButtons(h), [MAIN, "Send again anyway", "Discard"]);
  } finally { await h.close(); }
});

for (const code of ["keyed-prompt-unsupported", "request-id-conflict"]) test(`keyed refusal controls for ${code}`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = { ...sharedItem("original", "Still saved", "refused", Date.now()),
      request_id: "prior-request", receipt: null, error_code: code };
    await h.ownServer({ revision: 3, compose_holds: [], items: [item] });
    await h.client.sync(h.target); await h.showReplies();
    assert.ok(button(h, "Discard"));
    if (code === "request-id-conflict") {
      assert.ok(!button(h, "Resend"));
    } else {
      assert.ok(button(h, "Resend"));
      await act(async () => button(h, "Resend")!.click()); await h.settle();
      assert.equal(h.snapshot().items[0]?.resend_of, item.request_id);
    }
  } finally { await h.close(); }
});

/** One unknown reply this device sent, shown in the conversation. */
async function unknownReply(h: Awaited<ReturnType<typeof fixture>>, shown = session, text = "Keep this reply") {
  const item = sharedItem("original", text, "unknown", Date.now() - 5000);
  await h.ownServer({ revision: 3, compose_holds: [], items: [item] });
  await h.client.sync(h.target); await h.showReplies(shown, []);
  return item;
}
const press = async (h: Awaited<ReturnType<typeof fixture>>, target: HTMLButtonElement | undefined) => {
  assert.ok(target); await act(async () => target.click()); await h.settle();
};
const outgoingText = (h: Awaited<ReturnType<typeof fixture>>) => h.container.querySelector(".history-outgoing-text")?.textContent;

test("one press on a delivered unknown reply settles it and sends nothing", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await unknownReply(h); h.checkCode("submitted");
    await press(h, button(h, MAIN));
    assert.equal(h.checks.length, 1); assert.deepEqual(h.patches, []);
    assert.equal(h.snapshot().items[0]?.state, "submitted");
    assertNoElement(h.container, ".history-outgoing-status, .history-outgoing-note, button");
  } finally { await h.close(); }
});

for (const panes of [1, 2]) test(`two presses in ${panes === 1 ? "one pane" : "two panes"} settle and resend a refused reply once`, async () => {
  const h = await fixture(new IDBFactory(), false);
  const second = document.createElement("div"); document.body.append(second);
  const root = createRoot(second);
  try {
    await unknownReply(h); h.checkCode("prompt-not-delivered");
    const { SharedOutgoingReplies } = await h.ssr.loadModule<typeof import("../src/SharedOutgoingReplies.tsx")>("/src/SharedOutgoingReplies.tsx");
    await act(async () => root.render(createElement(SharedOutgoingReplies, { session, messages: [] }))); await h.settle();
    const release = h.holdCheck();
    const presses = [button(h, MAIN)!, panes === 1 ? button(h, MAIN)! : button({ container: second }, MAIN)!];
    await act(async () => { for (const target of presses) target.click(); }); await h.settle();
    for (const container of [h.container, second]) {
      assert.equal(button({ container }, "Checking…")?.disabled, true, "every pane shows the running check");
      assert.match(container.textContent!, /Keep this reply/);
    }
    release(); await h.settle();
    assert.equal(h.checks.length, 1); assert.equal(h.patches.length, 1);
    assert.equal(outgoingText(h), "Keep this reply");
  } finally { await act(async () => root.unmount()); await h.close(); }
});

for (const [phase, reason] of [["working", /The agent is still working\./], ["needs_input", /The agent is waiting for an answer\./],
  ["idle", /Look at the session before you send this again\./]] as const) test(`an inconclusive check while ${phase} explains why and offers one confirmed resend`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const shown = { ...session, turn_state: { ...session.turn_state!, phase } as typeof session.turn_state };
    const item = await unknownReply(h, shown);
    assert.deepEqual(replyButtons(h), [MAIN, "Discard"], "the unproven resend needs a check first");
    await press(h, button(h, MAIN));
    assert.match(h.container.querySelector(".history-outgoing-reply .history-outgoing-note")!.textContent!, reason);
    await press(h, button(h, "Send again anyway"));
    assert.match(document.querySelector('[role="dialog"]')!.textContent!, /may already have arrived.*receive it twice/);
    await press(h, dialogButton("Cancel"));
    assert.deepEqual(h.patches, [], "cancelling sends nothing"); assert.equal(outgoingText(h), item.text);
    await press(h, button(h, "Send again anyway"));
    const confirm = dialogButton("Send again")!;
    await act(async () => { confirm.click(); confirm.click(); }); await h.settle();
    assert.deepEqual(h.patches, [{ operation: "resend_unconfirmed", resend_of: "original", confirm_duplicate: true, base_revision: 3, expected_session_incarnation: "inc-1" }]);
    assert.equal(outgoingText(h), item.text);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
  } finally { await h.close(); }
});

test("a reply that is delivered while the confirmation is open is not sent again", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await unknownReply(h);
    await press(h, button(h, MAIN)); await press(h, button(h, "Send again anyway"));
    h.server({ revision: 5, compose_holds: [], items: [{ ...sharedItem("original", item.text, "submitted", item.created_at), revision: 5 }] });
    await act(async () => h.client.sync(h.target)); await h.settle();
    assertNoElement(document, '[role="dialog"]', "the question is withdrawn");
    await act(async () => h.client.sendUnconfirmed(session, h.target, "original"));
    assert.deepEqual(h.patches, []); assert.equal(outgoingText(h), item.text);
  } finally { await h.close(); }
});

test("a lost confirmed resend response shows the successor and its text without a second send", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await unknownReply(h);
    await press(h, button(h, MAIN)); await press(h, button(h, "Send again anyway"));
    h.mode("lost-patch");
    await press(h, dialogButton("Send again"));
    h.mode("normal"); await act(async () => h.client.sync(h.target)); await h.settle();
    assert.equal(h.patches.length, 1);
    assert.equal(h.snapshot().items[0]?.resend_of, item.request_id);
    assert.equal(outgoingText(h), item.text);
    assert.equal(h.container.querySelector(".history-outgoing-status")?.textContent, "Sending…");
  } finally { await h.close(); }
});

test("an unfinished check and a denied resend keep the text and require another check", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await unknownReply(h);
    for (const code of ["machine-unreachable", "network-error"]) {
      h.checkCode(code);
      await press(h, button(h, MAIN));
      assert.deepEqual(replyButtons(h), [MAIN, "Discard"]);
      assert.match(h.container.textContent!, /The check did not finish, so the reply may have arrived\. Check again\./);
    }
    await act(async () => h.client.sendUnconfirmed(session, h.target, "original"));
    assert.deepEqual(h.patches, [], "the client refuses it without an inconclusive check");
    h.checkCode("composer-not-empty");
    await press(h, button(h, MAIN));
    assert.match(h.container.textContent!, /Another draft is open/);
    h.mode("denied-patch");
    await press(h, button(h, "Send again anyway")); await press(h, dialogButton("Send again"));
    assert.match(h.container.textContent!, /Access changed/);
    assert.equal(outgoingText(h), item.text);
    assert.deepEqual(replyButtons(h), [MAIN, "Discard"]);
  } finally { await h.close(); }
});

test("a check that is refused because access changed explains it and keeps the text to copy", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await unknownReply(h);
    h.checkCode("outbox-authorization-changed");
    await press(h, button(h, MAIN));
    assert.equal(h.container.querySelector(".history-outgoing-reply .history-outgoing-note")?.textContent,
      "Your access changed after this reply was sent, so Salon cannot check it. Look at the session, then copy the text if you need it.");
    assert.deepEqual(replyButtons(h), [MAIN, "Discard"], "no unproven resend is offered");
    assert.deepEqual(h.patches, []); assert.equal(outgoingText(h), item.text);
    await openReplyMenu(h.container, item.text);
    assert.ok(replyMenuItem("Copy text"), "the text can still be copied");
  } finally { await h.close(); }
});

test("a reload keeps the unknown text and needs a new check before the confirmed resend", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false);
  let item: SharedOutboxItem;
  try { item = await unknownReply(h); await press(h, button(h, MAIN)); assert.ok(button(h, "Send again anyway")); } finally { await h.close(); }
  h = await fixture(factory, false);
  try {
    h.server({ revision: 3, compose_holds: [], items: [item] });
    await h.client.ready; await h.showReplies(session, []);
    assert.equal(outgoingText(h), item.text);
    assert.deepEqual(replyButtons(h), [MAIN, "Discard"]);
  } finally { await h.close(); }
});

for (const kind of ["shell", "dismissed", "proven"] as const) test(`a ${kind} unknown reply is checked but never resent`, async () => {
  const shown = kind === "shell" ? shellAgy : session;
  const h = await fixture(new IDBFactory(), false, shown);
  try {
    const item = await unknownReply(h, shown, kind === "shell" ? "! echo hello" : "Keep this reply");
    if (kind === "dismissed") await act(async () => { await h.client.dismiss(h.target, item.id); });
    if (kind === "proven") await h.showReplies(shown, [{ id: "turn", role: "user", text: item.text, timestamp: new Date().toISOString(),
      prompt_request: { request_id: item.request_id!, session_id: session.id, session_incarnation: "inc-1" } }]);
    await h.settle();
    await press(h, button(h, "Check"));
    assert.deepEqual(replyButtons(h), ["Check", "Discard"], "no unproven resend is offered");
    h.checkCode("prompt-not-delivered");
    await press(h, button(h, "Check"));
    assert.equal(h.checks.length, 2); assert.deepEqual(h.patches, []);
    if (kind === "shell") assert.ok(button(h, "Resend"), "a proven refusal keeps the explicit Resend");
  } finally { await h.close(); }
});

/** One reply of this device that waits on the edge, shown in the conversation. */
async function queuedReply(h: Awaited<ReturnType<typeof fixture>>, change: Partial<SharedOutboxItem> = {}, shown = session) {
  const item = { ...sharedItem("waiting", "Keep this reply", "queued", Date.now()), ...change };
  await h.ownServer({ revision: 3, compose_holds: [], items: [item] });
  await h.client.sync(h.target); await h.showReplies(shown, []);
  return item;
}
const cancelBody = (revision: number, hold: string | null = null) => ({ operation: "cancel", base_revision: revision, expected_session_incarnation: "inc-1", hold });
const replyNotes = (h: { container: HTMLElement }) => [...h.container.querySelectorAll(".history-outgoing-reply .history-outgoing-note")].map(node => node.textContent);

test("#1458 a refusal found by Cancel shows Resend and Discard, not a claim", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h);
    h.server({ revision: 4, compose_holds: [], items: [{ ...item, state: "refused", revision: 4, error_code: "outbox-reply-stale" }] });
    await press(h, button(h, "Cancel"));
    assert.deepEqual(h.patches, [cancelBody(3)]);
    assert.deepEqual(replyButtons(h), ["Discard", "Resend"]);
    assert.deepEqual(replyNotes(h), ["Not delivered: This reply waited too long to be sent automatically."]);
  } finally { await h.close(); }
});

test("#1458 Cancel follows a requeued reply once and then asks the user", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h);
    h.mode("requeued-patch");
    await press(h, button(h, "Cancel"));
    assert.deepEqual(h.patches, [cancelBody(3), cancelBody(4)], "one retry on the refreshed revision");
    assert.deepEqual(replyNotes(h), ["Could not confirm the cancel, so the reply may still be sent. Try again."]);
    h.mode("normal");
    h.server({ revision: 9, compose_holds: [], items: [{ ...item, revision: 9 }] });
    await press(h, button(h, "Cancel"));
    assert.deepEqual(h.patches.slice(2), [cancelBody(5), cancelBody(9)]);
    assertNoElement(h.container, ".history-outgoing-reply");
    assert.equal(h.snapshot().items[0]?.state, "cancelled");
  } finally { await h.close(); }
});

test("#1458 a lost cancel response is settled by the refreshed reply without a second request", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await queuedReply(h); h.mode("lost-patch");
    await press(h, button(h, "Cancel"));
    assert.equal(h.patches.length, 1);
    assertNoElement(h.container, ".history-outgoing-reply");
  } finally { await h.close(); }
});

for (const [mode, note] of [["failed-patch", "Could not confirm the cancel, so the reply may still be sent. Try again."],
  ["denied-patch", "Your access to change this reply changed. It was not cancelled."]] as const) test(`#1458 a ${mode} cancel keeps the reply and says so`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h); h.mode(mode);
    await press(h, button(h, "Cancel"));
    assert.equal(h.patches.length, 1); assert.equal(outgoingText(h), item.text);
    assert.deepEqual(replyNotes(h), [note]);
    assert.deepEqual(replyButtons(h), ["Cancel"]);
    h.server({ revision: 8, compose_holds: [], items: [{ ...item, state: "sending", request_id: "later-claim", revision: 8 }] });
    await act(async () => h.client.sync(h.target)); await h.settle();
    assert.deepEqual(replyNotes(h), [], "a later state drops the old note");
  } finally { await h.close(); }
});

test("#1458 two panes cancel a held reply once with its hold", async () => {
  const h = await fixture(new IDBFactory(), false);
  const second = document.createElement("div"); document.body.append(second);
  const root = createRoot(second);
  try {
    await queuedReply(h, { edit_hold: "other-device-hold" });
    const { SharedOutgoingReplies } = await h.ssr.loadModule<typeof import("../src/SharedOutgoingReplies.tsx")>("/src/SharedOutgoingReplies.tsx");
    await act(async () => root.render(createElement(SharedOutgoingReplies, { session, messages: [] }))); await h.settle();
    const presses = [button(h, "Cancel")!, button({ container: second }, "Cancel")!];
    await act(async () => { for (const target of presses) target.click(); }); await h.settle();
    assert.deepEqual(h.patches, [cancelBody(3, "other-device-hold")]);
    for (const container of [h.container, second]) assertNoElement(container, ".history-outgoing-reply");
  } finally { await act(async () => root.unmount()); await h.close(); }
});

test("#1458 only the sender of an unclaimed reply in a writable current session can cancel it", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h);
    assert.deepEqual(replyButtons(h), ["Cancel"]);
    await h.showReplies({ ...session, read_only: true }, []);
    assert.deepEqual(replyButtons(h), [], "read-only session");
    await h.showReplies({ ...session, session_incarnation: "inc-2" }, []);
    assert.deepEqual(replyButtons(h), [], "earlier incarnation");
    for (const state of ["sending", "submitted", "unknown", "refused"] as const) {
      await h.ownServer({ revision: 4, compose_holds: [], items: [{ ...sharedItem(item.id, item.text, state, item.created_at), revision: 4 }] });
      await h.client.sync(h.target); await h.showReplies(session, []);
      assert.ok(!button(h, "Cancel"), state);
    }
    await h.cacheJournal({ ...h.client.state(h.target), localIntentIds: [], unattributedIntentIds: [] });
    h.server({ revision: 5, compose_holds: [], items: [{ ...item, id: "other-device", revision: 5 }] });
    await h.client.sync(h.target); await h.showReplies(session, []);
    assertNoElement(h.container, ".history-outgoing-reply", "another device's reply");
  } finally { await h.close(); }
});

type Drafts = import("../src/ConversationComposer.tsx").ConversationReplyDrafts;
const TAKEN_BACK = "Taken back for editing. It has not been sent.";
const uploaded = (name: string) => `/fixture/sessions/shared-reply/attachments/${name}`;

test("#1458 Edit adds the reply after the current draft and keeps both texts and files", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h, { text: `'${uploaded("queued.txt")}'\nQueued text` });
    await h.cacheJournal({ ...h.client.state(h.target), attachments: { [item.id]: [{ path: uploaded("queued.txt"), original_name: "Queued notes.txt" }] } });
    await (h.client as unknown as { reload(): Promise<void> }).reload();
    const drafts: Drafts = new Map(); let opened = 0;
    await h.showPane(drafts, () => { opened++; });
    await h.type("Typed text");
    const draftKey = [...drafts.keys()][0]!;
    drafts.set(draftKey, { ...drafts.get(draftKey)!, attachments: [{ path: uploaded("typed.txt") }] });
    await press(h, button(h, "Edit"));
    assert.deepEqual(h.patches, [cancelBody(3)], "the edge gets a cancel, never a hold or an edit");
    assert.equal(h.editor().value, "Typed text\n\nQueued text");
    assert.deepEqual(drafts.get(draftKey)!.attachments, [{ path: uploaded("typed.txt") }, { path: uploaded("queued.txt"), original_name: "Queued notes.txt" }]);
    assert.equal(opened, 1); assertNoElement(h.container, ".history-outgoing-reply");
    await h.send("Typed text\n\nEdited text");
    assert.match(h.admissions.at(-1)!.text, /typed\.txt[\s\S]*queued\.txt[\s\S]*Typed text\n\nEdited text/);
    assert.deepEqual(h.client.takenBack(session), [], "the sent draft contains the reply, so its copy goes");
  } finally { await h.close(); }
});

test("#1458 emptying the draft brings a taken-back reply back into the conversation", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h); await h.showPane(new Map());
    await press(h, button(h, "Edit"));
    assertNoElement(h.container, ".history-outgoing-reply");
    await h.type("");
    assert.equal(outgoingText(h), item.text); assert.deepEqual(replyNotes(h), [TAKEN_BACK]);
    await h.send("Something else");
    assert.equal(h.client.takenBack(session).length, 1, "a send without the reply keeps it");
    await press(h, button(h, "Discard"));
    assert.deepEqual(h.client.takenBack(session), []);
  } finally { await h.close(); }
});

test("#1458 a reload during Edit keeps the original text and files, and later replies are sent", async () => {
  const factory = new IDBFactory();
  const files = [{ path: uploaded("queued.txt"), original_name: "Queued notes.txt" }];
  let h = await fixture(factory, false);
  try {
    const item = await queuedReply(h, { text: `'${uploaded("queued.txt")}'\nKeep this reply` });
    await h.cacheJournal({ ...h.client.state(h.target), attachments: { [item.id]: files } });
    await (h.client as unknown as { reload(): Promise<void> }).reload();
    await h.showPane(new Map()); await press(h, button(h, "Edit")); await h.type("Unsaved changes");
  } finally { await h.close(); }
  h = await fixture(factory, false);
  try {
    h.server({ revision: 9, compose_holds: [], items: [] });
    await h.client.ready; const drafts: Drafts = new Map(); await h.showPane(drafts);
    assert.match(outgoingText(h)!, /^Keep this reply.*Queued notes\.txt/, "the text and its file are shown"); assert.deepEqual(replyNotes(h), [TAKEN_BACK]);
    assert.deepEqual(h.admissions, [], "a copy never sends itself");
    await act(async () => { await h.client.enqueue(session, "Later reply"); await h.client.sync(h.target); }); await h.settle();
    assert.deepEqual(h.admissions.map(value => value.text), ["Later reply"]);
    await press(h, [...h.container.querySelectorAll<HTMLButtonElement>('[data-status="taken-back"] button')].find(node => node.textContent === "Edit"));
    assert.equal(h.editor().value, "Keep this reply");
    assert.deepEqual([...drafts.values()][0]!.attachments, files);
  } finally { await h.close(); }
});

for (const [name, item, status] of [
  ["cancelled", { state: "cancelled" }, TAKEN_BACK],
  ["claimed", { state: "sending", request_id: "claim" }, undefined],
  ["cancelled after an attempt", { state: "cancelled", request_id: "claim" }, undefined],
  ["gone", undefined, "An earlier edit was not confirmed. This reply may have been sent."],
] as const) test(`#1458 a reload before the cancel response follows a reply that is ${name}`, async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false), waiting: SharedOutboxItem;
  try {
    waiting = await queuedReply(h); await h.showPane(new Map());
    h.mode("failed-patch"); await press(h, button(h, "Edit"));
    assert.equal(h.editor().value, "", "unconfirmed text never reaches the composer");
    assert.deepEqual(replyNotes(h), ["Could not confirm the edit, so the reply may still be sent. Try again."]);
  } finally { await h.close(); }
  h = await fixture(factory, false);
  try {
    h.server({ revision: 9, compose_holds: [], items: item ? [{ ...waiting, ...item, revision: 9 }] : [] });
    await h.client.ready; await h.client.sync(h.target); await h.showPane(new Map());
    assert.deepEqual(h.client.takenBack(session).length, status ? 1 : 0);
    assert.deepEqual(replyNotes(h), status ? [status] : []);
    if (status) assert.deepEqual(replyButtons(h), name === "gone" ? ["Discard"] : ["Discard", "Edit"]);
  } finally { await h.close(); }
});

/** Press Edit while the edge claims the reply and puts it back in the queue. One read shows the claim before the retry. */
async function editRequeued(h: Awaited<ReturnType<typeof fixture>>, seen: "refresh" | "read in flight") {
  const files = [{ path: uploaded("queued.txt"), original_name: "Queued notes.txt" }], drafts: Drafts = new Map();
  const item = await queuedReply(h, { text: `'${uploaded("queued.txt")}'\nKeep this reply` });
  await h.cacheJournal({ ...h.client.state(h.target), attachments: { [item.id]: files } });
  await (h.client as unknown as { reload(): Promise<void> }).reload(); await h.showPane(drafts);
  const claimed: SharedOutboxSnapshot = { revision: 4, compose_holds: [], items: [{ ...item, state: "sending", request_id: "claim", revision: 4 }] };
  const requeued: SharedOutboxSnapshot = { revision: 5, compose_holds: [], items: [{ ...item, revision: 5, error_code: "claude-compaction-in-progress" }] };
  if (seen === "refresh") { h.server(requeued); h.readOnce(claimed); await press(h, button(h, "Edit")); }
  else {
    h.server(claimed); const read = h.blockRead(), syncing = h.client.sync(h.target); await read.entered;
    h.server(requeued); await press(h, button(h, "Edit"));
    await act(async () => { read.release(); await syncing; }); await h.settle();
  }
  return { item, files, drafts };
}

for (const seen of ["refresh", "read in flight"] as const) test(`#1458 Edit keeps the text and files of a requeued reply when a ${seen} showed the claim`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const { files, drafts } = await editRequeued(h, seen);
    assert.deepEqual(h.patches, [cancelBody(3), cancelBody(5)]); assert.equal(h.snapshot().items[0]?.state, "cancelled");
    assert.equal(h.editor().value, "Keep this reply", "the cancelled text reaches the composer");
    assert.deepEqual([...drafts.values()][0]!.attachments, files);
    assert.equal(h.client.takenBack(session).length, 1, "the copy stays until the draft is sent");
  } finally { await h.close(); }
});

test("#1458 an older read of the claim cannot drop the copy while the cancel runs", async () => {
  const h = await fixture(new IDBFactory(), false), put = IDBObjectStore.prototype.put;
  try {
    // An admission replay can return a requeued reply before the cached queue reaches that revision.
    const item = await queuedReply(h, { revision: 5 }); await h.showPane(new Map());
    h.server({ revision: 6, compose_holds: [], items: [item] });
    let older: Promise<unknown> | undefined;
    IDBObjectStore.prototype.put = function (value: { takenBack?: readonly unknown[] }, ...rest) {
      if (value.takenBack?.length) older ??= (h.client as unknown as { acceptSnapshot(target: unknown, read: SharedOutboxSnapshot): Promise<unknown> })
        .acceptSnapshot(h.target, { revision: 4, compose_holds: [], items: [{ ...item, state: "sending", request_id: "claim", revision: 4 }] });
      return put.call(this, value, ...rest);
    };
    await press(h, button(h, "Edit")); await older;
    assert.deepEqual(h.patches, [cancelBody(5)]); assert.equal(h.snapshot().items[0]?.state, "cancelled");
    assert.equal(h.editor().value, item.text, "the cancelled text reaches the composer");
  } finally { IDBObjectStore.prototype.put = put; await h.close(); }
});

test("#1458 a reply that is sent after both cancels lost the race leaves no copy", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h); await h.showPane(new Map());
    h.mode("requeued-patch"); await press(h, button(h, "Edit"));
    assert.deepEqual(h.patches, [cancelBody(3), cancelBody(4)]);
    assert.equal(outgoingText(h), item.text, "the text shows once, in the queue"); assert.equal(h.editor().value, "");
    h.server({ revision: 9, compose_holds: [], items: [{ ...sharedItem(item.id, item.text, "submitted", item.created_at), revision: 9 }] });
    await act(async () => { await h.client.sync(h.target); }); await h.settle();
    assert.deepEqual(h.client.state(h.target).takenBack, []); assert.equal(h.editor().value, "");
    assert.equal(outgoingText(h), item.text, "the sent reply is the only place"); assert.ok(!button(h, "Edit"));
  } finally { await h.close(); }
});

test("#1458 Edit does not retry the cancel when the text cannot be saved again", async () => {
  const h = await fixture(new IDBFactory(), false), put = IDBObjectStore.prototype.put;
  try {
    let saves = 0;
    IDBObjectStore.prototype.put = function (value: { takenBack?: readonly unknown[] }, ...rest) {
      if (value.takenBack?.length && ++saves > 1) throw new Error("Synthetic storage failure");
      return put.call(this, value, ...rest);
    };
    await editRequeued(h, "refresh");
    assert.deepEqual(h.patches, [cancelBody(3)]); assert.equal(h.snapshot().items[0]?.state, "queued");
    assert.equal(h.editor().value, "");
    assert.deepEqual(replyNotes(h), ["Could not save the text on this device, so the reply was not changed."]);
  } finally { IDBObjectStore.prototype.put = put; await h.close(); }
});

test("#1458 Cancel after an unconfirmed Edit leaves no copy", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await queuedReply(h); await h.showPane(new Map());
    h.mode("failed-patch"); await press(h, button(h, "Edit"));
    h.mode("normal"); await press(h, button(h, "Cancel"));
    assertNoElement(h.container, ".history-outgoing-reply"); assert.deepEqual(h.client.takenBack(session), []);
  } finally { await h.close(); }
});

test("#1458 a failed local save requests nothing, and a failed send keeps the draft and the copy", async () => {
  const h = await fixture(new IDBFactory(), false), put = IDBObjectStore.prototype.put;
  const fail = () => { IDBObjectStore.prototype.put = () => { throw new Error("Synthetic storage failure"); }; };
  try {
    const item = await queuedReply(h); await h.showPane(new Map());
    fail(); await press(h, button(h, "Edit"));
    assert.deepEqual(h.patches, []); assert.equal(h.editor().value, "");
    assert.deepEqual(replyNotes(h), ["Could not save the text on this device, so the reply was not changed."]);
    IDBObjectStore.prototype.put = put; await press(h, button(h, "Edit"));
    fail(); await h.send("Edited text");
    assert.equal(h.editor().value, "Edited text"); assert.deepEqual(h.admissions, []);
    assert.deepEqual(h.client.takenBack(session).map(({ copy }) => copy.text), [item.text]);
  } finally { IDBObjectStore.prototype.put = put; await h.close(); }
});

for (const [name, before] of [["a pending send", { text: "On its way", sending: true }], ["a shell command", { text: "! ls" }]] as const) test(`#1458 Edit does not mix the reply with ${name}`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h), drafts: Drafts = new Map();
    await h.showPane(drafts); await h.type("x");
    const key = [...drafts.keys()][0]!, draft = { ...before, incarnation: "inc-1", error: "" };
    drafts.set(key, draft);
    await press(h, button(h, "Edit"));
    assert.deepEqual(drafts.get(key), draft); assert.equal(outgoingText(h), item.text);
    assert.deepEqual(replyNotes(h), [TAKEN_BACK, "Send or clear the current draft first."]);
  } finally { await h.close(); }
});

/** A reply that Claude refused while compacting, with its next attempt held by the host. */
const heldAttempt = { state: "sending", request_id: "claim", error_code: "claude-compaction-in-progress" } as const;
/** The edge settles that attempt; the view reads the result. */
async function settleHeld(h: Awaited<ReturnType<typeof fixture>>, change: Partial<SharedOutboxItem>) {
  const current = h.snapshot(), revision = current.revision + 1;
  h.server({ ...current, revision, items: current.items.map(item => ({ ...item, ...change, revision: item.revision + 1 })) });
  await act(async () => { await h.client.sync(h.target); }); await h.settle();
}
const taken = { state: "cancelled", request_id: null } as const;
const accepted = { state: "submitted", error_code: null, receipt: { request_id: "claim", session_id: session.id,
  session_incarnation: "inc-1", outcome: "submitted", code: null } } as const;

test("#1494 Edit during a held attempt returns the text only after the refusal", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h, heldAttempt); await h.showPane(new Map());
    assert.deepEqual(replyButtons(h), ["Cancel", "Edit"]);
    await press(h, button(h, "Edit"));
    assert.deepEqual(h.patches, [cancelBody(3)]);
    assert.equal(h.editor().value, "", "the attempt may still deliver the text"); assert.equal(outgoingText(h), item.text);
    assert.deepEqual(replyNotes(h), ["Edit requested. The text comes back here unless Claude accepts the reply first."]);
    assert.deepEqual(replyButtons(h), [], "the request is already recorded");
    await settleHeld(h, taken);
    assert.deepEqual(replyNotes(h), [TAKEN_BACK]);
    await press(h, button(h, "Edit"));
    assert.equal(h.editor().value, item.text);
  } finally { await h.close(); }
});

test("#1494 a read that began before the request cannot drop the text", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h, heldAttempt); await h.showPane(new Map());
    const read = h.blockRead(), syncing = h.client.sync(h.target); await read.entered;
    await press(h, button(h, "Edit"));
    await act(async () => { read.release(); await syncing; }); await h.settle();
    await settleHeld(h, taken);
    assert.deepEqual(h.client.takenBack(session).map(({ copy }) => [copy.text, copy.status]), [[item.text, "ready"]]);
  } finally { await h.close(); }
});

test("#1494 a reload while the request waits keeps the note and the text", async () => {
  const factory = new IDBFactory();
  let h = await fixture(factory, false), waiting: SharedOutboxSnapshot;
  try {
    await queuedReply(h, heldAttempt); await h.showPane(new Map());
    await press(h, button(h, "Edit")); waiting = h.snapshot();
  } finally { await h.close(); }
  h = await fixture(factory, false);
  try {
    h.server(waiting); await h.client.ready; await h.showPane(new Map());
    assert.deepEqual(replyNotes(h), ["Edit requested. The text comes back here unless Claude accepts the reply first."]);
    await settleHeld(h, taken);
    assert.deepEqual(replyNotes(h), [TAKEN_BACK]);
  } finally { await h.close(); }
});

test("#1494 Cancel during a held attempt removes the reply once it is refused", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await queuedReply(h, heldAttempt);
    await press(h, button(h, "Cancel"));
    assert.deepEqual(h.patches, [cancelBody(3)]);
    assert.deepEqual(replyNotes(h), ["Cancel requested. The reply is cancelled unless Claude accepts it first."]);
    await settleHeld(h, taken);
    assertNoElement(h.container, ".history-outgoing-reply"); assert.deepEqual(h.client.takenBack(session), []);
  } finally { await h.close(); }
});

for (const action of ["Cancel", "Edit"]) test(`#1494 ${action} that loses to the held attempt says so until it is dismissed`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const item = await queuedReply(h, heldAttempt); await h.showPane(new Map());
    await press(h, button(h, action));
    await settleHeld(h, accepted);
    const late = "Too late to take this reply back. Claude already accepted it.";
    assert.equal(outgoingText(h), item.text); assert.deepEqual(replyNotes(h), [late]); assert.deepEqual(replyButtons(h), []);
    assert.equal(h.editor().value, ""); assert.deepEqual(h.client.state(h.target).takenBack ?? [], []);
    const turn: HistoryMessage = { id: "turn", role: "user", text: item.text, timestamp: new Date().toISOString(),
      prompt_request: { request_id: "claim", session_id: session.id, session_incarnation: "inc-1" } };
    await h.showReplies(session, [turn]);
    assertNoElement(h.container, ".history-outgoing-text", "the transcript shows the text"); assert.deepEqual(replyNotes(h), [late]);
    await press(h, button(h, "Dismiss"));
    assertNoElement(h.container, ".history-outgoing-reply");
  } finally { await h.close(); }
});

test("#1494 a held attempt that a receipt lookup finds pending keeps Cancel and Edit", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await queuedReply(h, heldAttempt); await h.showPane(new Map());
    await settleHeld(h, { receipt: { request_id: "claim", session_id: session.id, session_incarnation: "inc-1", outcome: "pending", code: null } });
    assert.deepEqual(replyButtons(h), ["Cancel", "Edit"]);
    await press(h, button(h, "Cancel"));
    assert.deepEqual(replyNotes(h), ["Cancel requested. The reply is cancelled unless Claude accepts it first."]);
    await settleHeld(h, accepted);
    assert.deepEqual(replyNotes(h), ["Too late to take this reply back. Claude already accepted it."]);
  } finally { await h.close(); }
});

test("#1494 an unknown reply with a requested cancel is checked but never resent", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await queuedReply(h, heldAttempt); await press(h, button(h, "Cancel"));
    await settleHeld(h, { state: "unknown", error_code: "structured-prompt-outcome-unknown" });
    assert.deepEqual(replyNotes(h), ["You asked to take this reply back, but it may have been sent."]);
    assert.ok(button(h, "Check")); assert.ok(!button(h, MAIN));
  } finally { await h.close(); }
});
