import { mountApp } from "@agent-console/ui/app";
import { registerConversationSubmissionRoute } from "@agent-console/ui/api";
import { importPairingLink } from "@agent-console/ui/pairing";
import type { UiExtension } from "@agent-console/ui/extensions";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ReorderList } from "@agent-console/ui/reorder-list";
import { LiveConversationPanel } from "@agent-console/ui/live-conversation-panel";
import { MessageButtonsSettings } from "@agent-console/ui/message-buttons-settings";
import { MoreIcon } from "@agent-console/ui/more-icon";
import { setPrincipalStorageNamespace } from "@agent-console/ui/storage";
import { useTheme } from "@agent-console/ui/theme";
import type { HistoryMessage, Session } from "@agent-console/ui/types";

// A consumer overlay reading the resolved theme through the public hook.
function ThemeProbe() {
  const { resolved } = useTheme();
  return <i hidden data-installed-theme={resolved} />;
}

const extension: UiExtension = {
  id: "fixture",
  settingsPanels: [{ id: "details", render: () => <><p>Installed package consumer <MoreIcon /></p><MessageButtonsSettings /></> }],
};
if (new URLSearchParams(location.search).has("reorder-fixture")) {
  // The installed list reorders arbitrary items and carries its own styles.
  const roles = [{ id: "plan", title: "Planner" }, { id: "build", title: "Builder" }];
  const Fixture = () => {
    const [items, setItems] = useState<readonly { id: string; title: string }[]>(roles);
    return <ReorderList items={items} itemKey={role => role.id} renderLabel={role => role.title}
      renderActions={role => <i>{role.id}</i>} onReorder={setItems} />;
  };
  createRoot(document.getElementById("root")!).render(<Fixture />);
} else if (new URLSearchParams(location.search).has("submitted-fixture")) {
  // Only HTTP is simulated. Public installed components, history normalization
  // and the browser's native IndexedDB journal run unchanged.
  setPrincipalStorageNamespace("fixture");
  const associated = new URLSearchParams(location.search).has("association");
  const intentStorageKey = associated ? "fixture-associated-intent-id" : "fixture-intent-id";
  const requestId = associated ? "fixture-associated-request" : "fixture-request";
  const text = "Submitted reply awaiting matching history";
  const imageId = `${"a".repeat(16)}.0.u0-0.${"b".repeat(32)}`;
  const imageMessage: HistoryMessage = { id: "image-message", role: "user", text: "Image fixture",
    timestamp: new Date(4).toISOString(), images: [{ id: imageId }] };
  const session = { id: associated ? "fixture-associated-session" : "fixture-session", machine: "fixture", agent: "codex", status: "running",
    title: "Conversation fixture", session_incarnation: "fixture-incarnation",
    provider_resume: { provider: "codex", session_id: "fixture-thread" } } as Session;
  const item = { id: sessionStorage.getItem(intentStorageKey) ?? "fixture-intent", text, state: "submitted", revision: 1, created_at: 1, updated_at: 1,
    session_incarnation: session.session_incarnation, request_id: requestId, edit_hold: null, error_code: null,
    receipt: { request_id: requestId, session_id: session.id, session_incarnation: session.session_incarnation,
      outcome: "submitted", code: null } };
  let historyReads = 0, outboxReads = 0, writes = 0;
  const unexpected: string[] = [];
  let messages: readonly HistoryMessage[] = new URLSearchParams(location.search).has("later")
    ? [{ id: "later-assistant", role: "assistant", text: "Later progress", timestamp: new Date(10).toISOString() }, imageMessage] : [];
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(String(input), location.origin);
    if (init?.method === "PUT" && url.pathname.includes("/outbox/")) {
      writes++;
      item.id = url.pathname.split("/").at(-1)!;
      sessionStorage.setItem(intentStorageKey, item.id);
      return Response.json({ ok: true, data: { item } }, { status: 201 });
    }
    if (init?.method && !["GET", "HEAD"].includes(init.method)) { writes++; throw Error("Unexpected fixture write"); }
    if (url.pathname.endsWith(`/images/${imageId}`)) {
      const headers = new Headers(init?.headers);
      headers.set("authorization", "Bearer fixture-token");
      return nativeFetch(url, { ...init, headers });
    }
    if (url.pathname === "/api/resources/events") return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(": fixture\n\n"));
      init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
    } }), { headers: { "content-type": "text/event-stream" } });
    let data: unknown;
    if (url.pathname.endsWith("/outbox")) { outboxReads++; data = { revision: 1, items: [item], compose_holds: [] }; }
    else if (url.pathname.endsWith("/outbox-blockers")) data = { blockers: [], retirements: [] };
    else if (url.pathname.endsWith("/messages")) { historyReads++; data = { messages }; }
    else if (url.pathname === "/api/history/sessions") data = { sessions: [{ id: "fixture-history", machine: "fixture",
      provider: "codex", provider_session_id: "fixture-thread", title: "Conversation fixture", cwd: "/workspace",
      created_at: "2030-01-01T09:00:00Z", updated_at: "2030-01-01T09:01:00Z", resumable: false }],
      capabilities: { latest_message_paging: true } };
    else if (url.pathname.endsWith("/repo-url")) data = {};
    else if (url.pathname === "/api/speech/providers") data = { providers: [] };
    else { unexpected.push(url.pathname); throw Error("Unexpected fixture read"); }
    return Response.json({ ok: true, data });
  };
  createRoot(document.getElementById("root")!).render(<><ThemeProbe /><LiveConversationPanel session={session} machineReachable
    onClose={() => {}} docked showComposer replyDrafts={new Map()} /></>);
  Object.assign(window, { themeFixture: { inspect: () => ({
    hook: document.querySelector("[data-installed-theme]")?.getAttribute("data-installed-theme"),
    attribute: document.documentElement.dataset.theme,
    meta: document.querySelector('meta[name="theme-color"]')?.getAttribute("content") }) } });
  Object.assign(window, { submittedFixture: {
    async send() {
      const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to session"]')!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, text);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
      document.querySelector<HTMLButtonElement>('button[aria-label="Send reply"]')!.click();
    },
    handover() {
      messages = [{ id: "matching-user-turn", role: "user", text: associated ? "Provider projected accepted input" : text,
        ...(associated ? { prompt_request: { request_id: requestId, session_id: session.id,
          session_incarnation: session.session_incarnation!, outbox_intent_id: item.id } } : {}), timestamp: new Date(3).toISOString() }, imageMessage];
      document.querySelector<HTMLButtonElement>('button[aria-label="Refresh conversation"]')!.click();
    },
    async inspect() {
      // Observation must leave schema creation to the production client.
      const exists = (await indexedDB.databases()).some(database => database.name === "agent-console-shared-admissions");
      const rows = exists ? await new Promise<Array<{ target: { id: string }; snapshot: { items: Array<{ state: string }> }; submittedProofs?: Record<string, string> }>>((resolve, reject) => {
        const request = indexedDB.open("agent-console-shared-admissions", 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains("targets")) { db.close(); resolve([]); return; }
          const tx = db.transaction("targets"), read = tx.objectStore("targets").getAll();
          tx.oncomplete = () => { db.close(); resolve(read.result.filter((row: { target: { id: string } }) => row.target.id === session.id)); };
          tx.onerror = () => { db.close(); reject(tx.error); };
        };
      }) : [];
      const history = document.querySelector(".history-messages");
      return { ready: historyReads > 0 && Boolean(history) && !history!.textContent?.includes("Loading conversation"),
        historyReads, outboxReads, writes, unexpected,
        targetRows: rows.length,
        snapshotStates: rows.flatMap(row => row.snapshot.items).map(item => item.state),
        submittedRows: rows.flatMap(row => row.snapshot.items).filter(item => item.state === "submitted").length,
        proofCount: rows.reduce((count, row) => count + Object.keys(row.submittedProofs ?? {}).length, 0),
        visibleEchoes: document.querySelectorAll('[aria-label="Shared replies"] article[data-status="submitted"]').length,
        matchingHistoryTurns: [...document.querySelectorAll('.history-message.is-user:not(.history-outgoing-reply)')]
          .filter(node => node.getAttribute("data-history-message-id") === "matching-user-turn").length };
    },
  } });
} else if (new URLSearchParams(location.search).has("scoped-pane-fixture")) {
  // The installed pane opts into the packaged scoped conversation submission contract and
  // talks to the installed synthetic edge over real HTTP: a cookie login, the registered
  // extension route, and the client's own outbox reads. Nothing here simulates the server.
  setPrincipalStorageNamespace("legacy");
  void (async () => {
    const login = await fetch("/api/auth/login", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "fixture-token" }) });
    if (!login.ok) throw new Error("Scoped pane login failed");
    registerConversationSubmissionRoute("/api/ext/fixture/conversation");
    // No provider_resume: the pane never resolves history, so every confirmation below can
    // only come from the server receipt the scoped route dispatches to.
    const session = { id: "scoped-session", machine: "fixture", agent: "codex", status: "running",
      title: "Scoped pane fixture", session_incarnation: "scoped-incarnation" } as Session;
    createRoot(document.getElementById("root")!).render(<LiveConversationPanel session={session} machineReachable
      onClose={() => {}} docked showComposer replyDrafts={new Map()} />);
    Object.assign(window, { scopedPaneFixture: {
      async send(text: string) {
        const editor = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply to session"]')!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, text);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise(resolve => setTimeout(resolve, 0));
        document.querySelector<HTMLButtonElement>('button[aria-label="Send reply"]')!.click();
      },
      async inspect() {
        // Observation leaves schema creation to the production client.
        const exists = (await indexedDB.databases()).some(database => database.name === "agent-console-shared-admissions");
        const rows = exists ? await new Promise<Array<{ target: { id: string };
          admissions?: Array<{ id: string; text: string; attempted: boolean }>; localIntentIds?: string[];
          snapshot?: { items?: Array<{ id: string; text: string; state: string; request_id?: string | null;
            receipt?: { outcome?: string } | null }> } }>>((resolve, reject) => {
          const request = indexedDB.open("agent-console-shared-admissions", 1);
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains("targets")) { db.close(); resolve([]); return; }
            const tx = db.transaction("targets"), read = tx.objectStore("targets").getAll();
            tx.oncomplete = () => { db.close(); resolve(read.result.filter((row: { target: { id: string } }) => row.target.id === session.id)); };
            tx.onerror = () => { db.close(); reject(tx.error); };
          };
        }) : [];
        const row = rows[0];
        const echoTexts = (status: string) =>
          [...document.querySelectorAll(`[aria-label="Shared replies"] article[data-status="${status}"]`)].map(node => node.textContent ?? "");
        return {
          ready: Boolean(document.querySelector('textarea[aria-label="Reply to session"]')),
          admissions: row?.admissions ?? [],
          items: row?.snapshot?.items ?? [],
          localIntentIds: row?.localIntentIds ?? [],
          errorNote: document.querySelector('[aria-label="Shared replies"] p[role="alert"].history-outgoing-note')?.textContent ?? null,
          submittedEchoTexts: echoTexts("submitted"),
          uploadingEchoTexts: echoTexts("uploading"),
        };
      },
    } });
  })();
} else {
  if (typeof importPairingLink !== "function") throw new Error("Native pairing import entry unavailable");
  mountApp(document.getElementById("root"), { extensions: [extension], scanPairingLink: async () => null });
}
