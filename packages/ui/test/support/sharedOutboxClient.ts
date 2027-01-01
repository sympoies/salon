import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { IDBFactory } from "fake-indexeddb";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import type { SharedOutboxItem, SharedOutboxSnapshot } from "@agent-console/shared/shared-outbox";
import type { HistoryMessage } from "../../src/types.ts";
import { makeSession } from "./fixtures.ts";
import { createUiSsrHarness } from "./ssr.ts";

export const session = makeSession({ machine: "fixture", id: "shared-reply", agent: "codex", session_incarnation: "inc-1",
  provider_resume: { provider: "codex", session_id: "fixture-thread" },
  turn_state: { schema_version: "agent-session.turn-state.v1", phase: "working", revision: 1,
    phase_changed_at: new Date().toISOString(), current_turn: { started_at: new Date().toISOString() },
    source: { kind: "provider_hook", provider: "codex", confidence: "authoritative" } } });

// Only HTTP is simulated here. The production composer, runtime, API and IDB
// admission journal run unchanged. Real edge/browser isolation is a separate test.
export async function fixture(factory: IDBFactory | null = new IDBFactory(), renderComposer = true, activeSession = session, plugins: Plugin[] = [], submissionRoute?: string) {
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
        if (body.operation === "move_before") {
          if (body.queue_revision !== snapshot.revision)
            return Response.json({ ok: false, error: { code: "outbox-revision-conflict" } }, { status: 409 });
          const items = snapshot.items.filter(value => value !== item);
          items.splice(body.before_id === null ? items.length : items.findIndex(value => value.id === body.before_id), 0, item);
          snapshot = { ...snapshot, revision: snapshot.revision + 1, items };
          if (mode === "lost-patch") throw new TypeError("Synthetic lost acknowledgement");
          return Response.json({ ok: true, data: { item } });
        }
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
  const storage = await ssr.loadModule<typeof import("../../src/storage.ts")>("/src/storage.ts");
  storage.setPrincipalStorageNamespace("alice");
  if (submissionRoute !== undefined) {
    const api = await ssr.loadModule<typeof import("../../src/api.ts")>("/src/api.ts");
    api.registerConversationSubmissionRoute(submissionRoute);
  }
  const { ConversationComposer } = await ssr.loadModule<typeof import("../../src/ConversationComposer.tsx")>("/src/ConversationComposer.tsx");
  const settle = async () => { await act(async () => { for (let i = 0; i < 30; i++) await new Promise<void>(resolve => setImmediate(resolve)); }); };
  if (renderComposer) await act(async () => root.render(createElement(ConversationComposer, { session: activeSession, machineReachable: true, onBusyChange() {}, onVoiceOpenChange() {} })));
  await settle();
  const editor = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to session"]')!;
  const module = await ssr.loadModule<typeof import("../../src/sharedOutboxClient.ts")>("/src/sharedOutboxClient.ts");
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
      const { SharedOutgoingReplies } = await ssr.loadModule<typeof import("../../src/SharedOutgoingReplies.tsx")>("/src/SharedOutgoingReplies.tsx");
      await act(async () => root.render(createElement(SharedOutgoingReplies, { session: shown, messages, older, replyDrafts: replyDrafts as never }))); await settle();
    },
    /** The conversation's replies and its composer on one draft map, as in a pane. */
    async showPane(drafts: import("../../src/ConversationComposer.tsx").ConversationReplyDrafts, onEdit?: () => void) {
      const { SharedOutgoingReplies } = await ssr.loadModule<typeof import("../../src/SharedOutgoingReplies.tsx")>("/src/SharedOutgoingReplies.tsx");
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
      const { HistoryConversationView } = await ssr.loadModule<typeof import("../../src/HistoryConversation.tsx")>("/src/HistoryConversation.tsx");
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
    async cacheJournal(row: import("../../src/sharedOutboxClient.ts").SharedClientTarget) {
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

export const rowText = (container: HTMLElement) => [...container.querySelectorAll(".history-outgoing-reply")].map(node => node.textContent ?? "");

export const sharedItem = (id: string, text: string, state: "queued" | "sending" | "unknown" | "refused" | "submitted", createdAt: number): SharedOutboxItem => ({
  id, text, state, revision: 3, session_incarnation: "inc-1", created_at: createdAt, updated_at: createdAt, edit_hold: null, error_code: null,
  request_id: state === "queued" ? null : id,
  receipt: state === "queued" || state === "sending" ? null : { request_id: id, session_id: session.id, session_incarnation: "inc-1", outcome: state,
    code: state === "submitted" ? null : state === "unknown" ? "structured-prompt-outcome-unknown" : "session-blocked" },
});

// The daemon records an agy shell input row at admission, before the command runs (#991).
export const shellAgy = makeSession({ machine: session.machine, id: session.id, session_incarnation: session.session_incarnation, agent: "agy",
  provider_resume: { provider: "agy", session_id: "fixture-thread" }, capabilities: ["agy_shell_v1"] });

// Idle time and similar history alone cannot prove non-delivery.
export const idleSession = { ...session, turn_state: { ...session.turn_state!, phase: "idle", revision: 2,
  phase_changed_at: new Date().toISOString() } as typeof session.turn_state };

export const outboxButton = (h: { container: HTMLElement }, label: string) =>
  [...h.container.querySelectorAll("button")].find(node => node.textContent === label);

export const MAIN = "Check and resend";

export const replyButtons = (h: { container: HTMLElement }) => [...h.container.querySelectorAll(".history-outgoing-reply button")].map(node => node.textContent);

export function advanceClock(ms: number): () => void {
  const real = Date.now; Date.now = () => real() + ms; return () => { Date.now = real; };
}

export const AFTER_GRACE_MS = 31_000;

export const attachment = { origin: "user_attachment" as const };

export const early = (id: string, at: number, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ id, role: "user", text: "Same words", timestamp: new Date(at).toISOString(), ...extra });

export const press = async (h: Awaited<ReturnType<typeof fixture>>, target: HTMLButtonElement | undefined) => {
  assert.ok(target); await act(async () => target.click()); await h.settle();
};

export const outgoingText = (h: Awaited<ReturnType<typeof fixture>>) => h.container.querySelector(".history-outgoing-text")?.textContent;
