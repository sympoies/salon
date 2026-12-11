import "fake-indexeddb/auto";
import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";
import type { ComponentType } from "react";
import type { Plugin } from "vite";
import type { MobileSessionListProps } from "../src/MobileSessionList.tsx";
import type { SessionSlotProps } from "../src/SessionSlot.tsx";
import { getAuthStatus, killSession, listSessions, resetSessionPollRequests } from "../src/api.ts";
import { READ_ONLY_HINT, READ_ONLY_REFUSAL } from "../src/readOnlySession.ts";
import type { Session } from "../src/types.ts";
import { jsonResponse, restoreFetch, setFetchMock } from "./fetchHelper.ts";
import { makeSession, makeSessionSlotProps } from "./support/fixtures.ts";
import { createUiSsrHarness, renderComponent } from "./support/ssr.ts";

// A read-only global viewer sees sessions it does not own. The edge marks each
// such row `read_only` and refuses every write; the UI hides or disables
// the write and control actions for those rows and keeps owned rows unchanged.

const terminalPaneMock: Plugin = {
  name: "mock-terminal-pane",
  enforce: "pre",
  resolveId: (source, importer) => source.endsWith("TerminalPane.tsx") && importer?.includes("/src/") ? "\0terminal-pane-mock" : null,
  load: (id) => id === "\0terminal-pane-mock"
    ? `import React from "react"; export function TerminalPane() { return React.createElement("div", { className: "terminal-pane-mock" }); }`
    : null,
};
const ssr = createUiSsrHarness([terminalPaneMock]);
after(async () => ssr.close());
afterEach(() => { restoreFetch(); resetSessionPollRequests(); });

const foreign = (overrides: Partial<Session> = {}) => makeSession({ read_only: true, ...overrides });
const AUTO_RESUME = {
  auto_resume_control_available: true,
  auto_resume: { schema_version: "agent-session.auto-resume.v1", supported: true, enabled: false, state: "disabled" },
} as const;

async function renderSlot(session: Session, view: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}): Promise<string> {
  const { SessionSlot } = await ssr.loadModule<{ SessionSlot: ComponentType<SessionSlotProps> }>("/src/SessionSlot.tsx");
  const props = makeSessionSlotProps({ session, options: [session], ...overrides });
  return renderComponent(SessionSlot, { ...props, view: { ...props.view, ...view } });
}

test("a read-only session's composer offers no reply, attach or voice, only the Read-only hint", async () => {
  const html = await renderSlot(foreign(), { sessionListDisplay: "conversation" });
  assert.doesNotMatch(html, /Reply to session/);
  assert.doesNotMatch(html, /Attach files/);
  assert.doesNotMatch(html, /aria-label="Voice"/);
  assert.match(html, /slot-conversation-pane/);
  assert.ok(html.includes(READ_ONLY_HINT), "the hint explains why nothing can be sent");
});

test("an owned session keeps its composer and its controls", async () => {
  const session = makeSession({ ...AUTO_RESUME });
  const html = await renderSlot(session, { sessionListDisplay: "conversation" });
  assert.match(html, /Reply to session/);
  assert.match(html, /Attach files/);
  assert.doesNotMatch(html, /Read-only/);
  assert.match(html, /aria-label="Kill /);
  assert.match(html, /Enable auto-resume for/);
});

test("a read-only session has no kill, auto-resume toggle or terminal, and says why", async () => {
  const html = await renderSlot(foreign({ ...AUTO_RESUME }));
  assert.doesNotMatch(html, /aria-label="Kill /);
  assert.doesNotMatch(html, /Enable auto-resume for/);
  assert.doesNotMatch(html, /terminal-pane-mock/, "the edge refuses the attach, so none is attempted");
  assert.match(html, /auto-resume-status/, "the auto-resume state is still shown");
  assert.ok(html.includes(READ_ONLY_HINT));
});

test("a read-only stopped session offers no Recover; an owned one does", async () => {
  const stopped = { status: "stopped", resumable: true } as const;
  const readOnly = await renderSlot(foreign(stopped));
  assert.doesNotMatch(readOnly, /Recover/);
  assert.ok(readOnly.includes(READ_ONLY_HINT));
  assert.match(await renderSlot(makeSession(stopped)), /Recover/);
});

test("a read-only session's title menu has no rename, terminal or account switch; an owned one does", async () => {
  const menu = { openSlotMenuKey: "slot-0" };
  const readOnly = await renderSlot(foreign(), menu, { onConversation: () => {}, focused: true, focusedKey: "summit/hs-1", viewport: { mobile: true } });
  assert.doesNotMatch(readOnly, /Rename title/);
  assert.match(readOnly, />Conversation</, "reading stays available");
  const owned = await renderSlot(makeSession(), menu, { onConversation: () => {} });
  assert.match(owned, /Rename title/);
});

test("a read-only session card on the phone list offers no Recover or auto-resume toggle", async () => {
  const { MobileSessionList } = await ssr.loadModule<{ MobileSessionList: ComponentType<MobileSessionListProps> }>("/src/MobileSessionList.tsx");
  const render = (session: Session) => renderComponent(MobileSessionList, {
    sessions: [session], options: [session], cardPreview: "latest-message", editingTitleKey: null,
    beginTitleEdit: () => {}, saveTitleEdit: async () => {}, cancelTitleEdit: () => {},
    onNewSession: () => {}, machineColors: {}, reachableMachineNames: new Set(["summit"]),
    activityDeliveryByMachine: new Map(), clockActive: false, resumingKey: null, autoResumePendingKey: null,
    accountPendingKey: null, accountsByProvider: { codex: {}, claude: {} }, initialScrollTop: 0,
    onScrollTopChange: () => {}, onOpen: () => {}, onResume: () => {}, onAutoResume: async () => true, onAccount: async () => {},
  });
  const stopped = { status: "stopped", resumable: true, ...AUTO_RESUME } as const;
  const readOnly = render(foreign(stopped));
  assert.doesNotMatch(readOnly, /Recover/);
  assert.doesNotMatch(readOnly, /Enable auto-resume for/);
  assert.match(readOnly, /Read-only/);
  const owned = render(makeSession(stopped));
  assert.match(owned, /Recover/);
  assert.match(owned, /Enable auto-resume for/);
});

test("the session list keeps the edge's read-only mark, and the auth status keeps globalRead", async () => {
  setFetchMock(async () => jsonResponse({ ok: true, data: { sessions: [
    { id: "theirs", agent: "codex", status: "running", machine: "summit", read_only: true },
    { id: "mine", agent: "codex", status: "running", machine: "summit" },
  ], machines: [{ name: "summit", ok: true }] } }));
  const result = await listSessions();
  assert.ok(result.ok);
  assert.deepEqual(result.sessions.map((session) => [session.id, session.read_only]), [["theirs", true], ["mine", undefined]]);
  setFetchMock(async () => jsonResponse({ ok: true, authenticated: true, openAccess: false,
    principal: { id: "observer", permissions: [], globalRead: true } }));
  assert.equal((await getAuthStatus()).principal?.globalRead, true);
});

test("a write refused for a read-only viewer reads as a clear refusal, once, and does not change for other viewers", async () => {
  let calls = 0;
  setFetchMock(async (url) => {
    if (url.endsWith("/api/auth/status")) {
      return jsonResponse({ ok: true, authenticated: true, openAccess: false, principal: { id: "observer", permissions: [], globalRead: true } });
    }
    calls += 1;
    return jsonResponse({ ok: false, error: { message: "session not found" } }, { status: 404 });
  });
  await getAuthStatus();
  assert.deepEqual(await killSession("summit", "theirs"), { ok: false, error: READ_ONLY_REFUSAL });
  assert.equal(calls, 1, "the refusal is reported, never retried");

  setFetchMock(async (url) => url.endsWith("/api/auth/status")
    ? jsonResponse({ ok: true, authenticated: true, openAccess: false, principal: { id: "dana", permissions: [] } })
    : jsonResponse({ ok: false, error: { message: "session not found" } }, { status: 404 }));
  await getAuthStatus();
  assert.deepEqual(await killSession("summit", "gone"), { ok: false, error: "session not found" }, "an ordinary viewer keeps the edge's own message");
});
