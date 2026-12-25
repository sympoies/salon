import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import type { SessionSlotProps } from "../src/SessionSlot.tsx";
import type { ReverifyOutcome } from "../src/authQuarantine.ts";
import type { Session } from "../src/types.ts";
import { makeSession, makeSessionSlotProps } from "./support/fixtures.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

const terminalMock: Plugin = {
  name: "mock-terminal-pane",
  enforce: "pre",
  resolveId(source, importer) {
    return source.endsWith("TerminalPane.tsx") && importer?.includes("/src/") ? "\0terminal-pane-mock" : null;
  },
  load(id) {
    return id === "\0terminal-pane-mock"
      ? 'import React from "react"; export function TerminalPane() { return React.createElement("div", { className: "terminal-pane-mock" }); }'
      : null;
  },
};
const ssr = createUiSsrHarness([terminalMock]);
after(async () => { await ssr.close(); });

const boundClaude = {
  schema_version: "agent-session.claude-account.v1", supported: true, state: "bound", selected_account: "alpha",
  selection_source: "explicit", revision: 2, applied_runtime_id: "launch-hs-1",
} as const;
const quarantined = { auth_incident: { status: "auth_failed" } } as const;
const claude = (overrides: Partial<Session> = {}) =>
  makeSession({ agent: "claude", claude_account: boundClaude, ...quarantined, ...overrides });

async function mount(session: () => Session, onReverify: SessionSlotProps["onReverify"], view: "terminal" | "conversation") {
  const { SessionSlot } = await ssr.loadModule<{ SessionSlot: ComponentType<SessionSlotProps> }>("/src/SessionSlot.tsx");
  const window = new Window({ url: "http://localhost" });
  const previous = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement, Event: globalThis.Event, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, Element: window.Element,
    HTMLElement: window.HTMLElement, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const render = async () => {
    const current = session();
    const props = makeSessionSlotProps({ session: current, options: [current], onReverify });
    await act(async () => root.render(createElement(SessionSlot, view === "conversation"
      ? { ...props, view: { ...props.view, sessionListDisplay: "conversation" as const } } : props)));
  };
  await render();
  return {
    container, render,
    button: (label = "Re-verify") => [...container.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === label),
    published: () => container.querySelector('[data-testid="auth-quarantine"] time')?.getAttribute("datetime"),
    notice: () => container.querySelector('[data-testid="auth-quarantine"]')?.textContent ?? "",
    async close() { await act(async () => root.unmount()); Object.assign(globalThis, previous); window.close(); },
  };
}

for (const view of ["terminal", "conversation"] as const) {
  test(`${view}: a quarantined bound Claude session names the cause and offers one Re-verify`, async () => {
    const seen: Session[] = [];
    const h = await mount(() => claude(), async s => { seen.push(s); return { error: null }; }, view);
    try {
      assert.match(h.notice(), /authentication quarantine/i);
      assert.equal(h.container.querySelectorAll("button").length > 0 && [...h.container.querySelectorAll("button")].filter(b => b.textContent === "Re-verify").length, 1);
      await act(async () => h.button()!.click());
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.claude_account?.state === "bound" && seen[0]!.claude_account.selected_account, "alpha");
      assert.match(h.notice(), /not released/i, "the refreshed session still reports the incident");
    } finally { await h.close(); }
  });
}

test("a read-only quarantined session offers no Re-verify and names the read-only cause", async () => {
  const seen: Session[] = [];
  const h = await mount(() => claude({ read_only: true }), async s => { seen.push(s); return { error: null }; }, "terminal");
  try {
    assert.match(h.notice(), /authentication quarantine/i);
    assert.equal([...h.container.querySelectorAll("button")].filter(button => button.textContent === "Re-verify").length, 0,
      "the edge refuses a re-verify on a session the viewer does not own");
    assert.match(h.notice(), /Read-only/, "the reader learns why the action is missing");
    assert.equal(seen.length, 0);
  } finally { await h.close(); }
});

test("a refused Re-verify shows the edge's safe text and keeps the action", async () => {
  const h = await mount(() => claude(), async () => ({ error: "the account credentials have not been republished yet; the authentication quarantine was left unchanged" }), "terminal");
  try {
    await act(async () => h.button()!.click());
    assert.match(h.notice(), /have not been republished yet/);
    assert.ok(h.button());
  } finally { await h.close(); }
});

test("the notice disappears once the refreshed session carries no quarantining incident", async () => {
  let session = claude();
  const h = await mount(() => session, async () => { session = claude({ auth_incident: { status: "recovered" } }); return { error: null }; }, "terminal");
  try {
    await act(async () => h.button()!.click());
    await h.render();
    assert.equal(h.notice(), "");
    assert.equal(Boolean(h.button()), false);
  } finally { await h.close(); }
});

const RESTART = "Restart with refreshed sign-in";
const UNCHANGED = "; the authentication quarantine was left unchanged";

test("restart available: a deferred same-account restart relabels the control and shows its progress and result", async () => {
  const seen: Session[] = [];
  let finish!: (outcome: ReverifyOutcome) => void;
  const session = claude({ auth_incident: { status: "auth_failed",
    auto_settle: { attempts: [{ result: "credentials_not_republished" }, { result: "restart_deferred" }] } } });
  const h = await mount(() => session, s => { seen.push(s); return new Promise(resolve => { finish = resolve; }); }, "terminal");
  try {
    assert.equal(Boolean(h.button()), false);
    assert.match(h.notice(), /Newer credentials are published; the session restarts with them once it is idle with an empty composer\./);
    await act(async () => h.button(RESTART)!.click());
    assert.equal(seen.length, 1);
    assert.equal(h.button("Restarting…")?.disabled, true);
    await act(async () => finish({ error: `the restart with refreshed sign-in did not reach readiness${UNCHANGED}`,
      recheck: { state: "restart_failed", last_published_at: "2026-01-02T03:04:05Z" } }));
    assert.match(h.notice(), /did not reach readiness/);
    assert.equal(h.button(RESTART)?.disabled, false);
  } finally { await h.close(); }
});

test("restart available: a recheck that defers the restart offers it from then on", async () => {
  const h = await mount(() => claude(), async () => ({
    error: `newer credentials are published; the session restarts with them once it is idle with an empty composer (a turn is running)${UNCHANGED}`,
    recheck: { state: "restart_deferred", last_published_at: "2026-01-02T03:04:05Z" },
  }), "conversation");
  try {
    await act(async () => h.button()!.click());
    assert.match(h.notice(), /idle with an empty composer \(a turn is running\)/);
    assert.ok(h.button(RESTART));
    assert.equal(Boolean(h.button()), false);
  } finally { await h.close(); }
});

test("waiting: unpublished credentials show the last publication time instead of a refusal, and the notice clears without a click", async () => {
  let session = claude({ auth_incident: { status: "auth_failed",
    same_account_recovery: { state: "waiting_generation", last_published_at: null } } });
  const h = await mount(() => session, async () => ({
    error: `the account credentials have not been republished yet${UNCHANGED}`,
    recheck: { state: "waiting_for_credential_sync", last_published_at: "2026-01-02T03:04:05Z" },
  }), "terminal");
  try {
    assert.match(h.notice(), /Waiting for credential sync/);
    assert.match(h.notice(), /No credential publication is known yet/);
    await act(async () => h.button()!.click());
    assert.match(h.notice(), /Waiting for credential sync/);
    assert.equal(h.published(), "2026-01-02T03:04:05.000Z");
    assert.doesNotMatch(h.notice(), /republished yet|not released|No credential publication/);
    session = claude({ auth_incident: { status: "recovered" } });
    await h.render();
    assert.equal(h.notice(), "");
  } finally { await h.close(); }
});

test("restart available: a scheduled restart that failed says so instead of promising a restart", async () => {
  const h = await mount(() => claude({ auth_incident: { status: "auth_failed",
    auto_settle: { attempts: [{ result: "restart_deferred" }, { result: "restart_failed" }] } } }), async () => ({ error: null }), "terminal");
  try {
    assert.ok(h.button(RESTART));
    assert.match(h.notice(), /The last restart with refreshed sign-in did not reach readiness\./);
    assert.doesNotMatch(h.notice(), /restarts with them once it is idle/);
  } finally { await h.close(); }
});

test("a newer scheduled attempt replaces a stored restart answer within one incident", async () => {
  let session = claude();
  const h = await mount(() => session, async () => ({
    error: `newer credentials are published; the session restarts with them once it is idle with an empty composer (a turn is running)${UNCHANGED}`,
    recheck: { state: "restart_deferred", last_published_at: "2026-01-02T03:04:05Z" },
  }), "terminal");
  try {
    await act(async () => h.button()!.click());
    assert.match(h.notice(), /idle with an empty composer \(a turn is running\)/);
    session = claude({ auth_incident: { status: "auth_failed", auto_settle: { attempts: [{ result: "restart_failed" }] } } });
    await h.render();
    assert.ok(h.button(RESTART));
    assert.match(h.notice(), /The last restart with refreshed sign-in did not reach readiness\./);
    assert.doesNotMatch(h.notice(), /idle with an empty composer/);
  } finally { await h.close(); }
});

test("a click answer from a released incident does not carry over to a new quarantine", async () => {
  let session = claude();
  const h = await mount(() => session, async () => ({
    error: `newer credentials are published; the session restarts with them once it is idle with an empty composer (a turn is running)${UNCHANGED}`,
    recheck: { state: "restart_deferred", last_published_at: "2026-01-02T03:04:05Z" },
  }), "terminal");
  try {
    await act(async () => h.button()!.click());
    assert.ok(h.button(RESTART));
    session = claude({ auth_incident: { status: "recovered" } });
    await h.render();
    assert.equal(h.notice(), "");
    session = claude();
    await h.render();
    assert.ok(h.button(), "a new incident starts from Re-verify");
    assert.equal(Boolean(h.button(RESTART)), false);
    assert.doesNotMatch(h.notice(), /Newer credentials|idle with an empty composer/);
  } finally { await h.close(); }
});

test("waiting: a recovery stage that moved past waiting replaces a stored waiting answer", async () => {
  let session = claude({ auth_incident: { status: "auth_failed",
    same_account_recovery: { state: "waiting_generation", last_published_at: null } } });
  const h = await mount(() => session, async () => ({
    error: `the account credentials have not been republished yet${UNCHANGED}`,
    recheck: { state: "waiting_for_credential_sync", last_published_at: "2026-01-02T03:04:05Z" },
  }), "terminal");
  try {
    await act(async () => h.button()!.click());
    assert.match(h.notice(), /Waiting for credential sync/);
    session = claude({ auth_incident: { status: "auth_failed",
      same_account_recovery: { state: "verifying", last_published_at: "2026-01-02T04:00:00Z" } } });
    await h.render();
    assert.doesNotMatch(h.notice(), /Waiting for credential sync/);
    assert.equal(h.published(), undefined);
  } finally { await h.close(); }
});

test("an older daemon's waiting stage without a publication time keeps the plain Re-verify", async () => {
  const h = await mount(() => claude({ auth_incident: { status: "auth_failed",
    same_account_recovery: { state: "waiting_generation" } } }), async () => ({ error: null }), "terminal");
  try {
    assert.ok(h.button());
    assert.doesNotMatch(h.notice(), /Waiting for credential sync|No credential publication/);
  } finally { await h.close(); }
});

for (const [name, session] of [
  ["a Codex session", makeSession({ agent: "codex", ...quarantined })],
  ["an unbound Claude session", claude({ claude_account: { ...boundClaude, state: "unbound", selected_account: undefined } as Session["claude_account"] })],
] as const) {
  test(`${name} shows the cause without a Re-verify action`, async () => {
    const h = await mount(() => session, async () => ({ error: null }), "terminal");
    try {
      assert.match(h.notice(), /authentication quarantine/i);
      assert.equal(Boolean(h.button()), false);
    } finally { await h.close(); }
  });
}

test("a session without a quarantining incident shows no notice", async () => {
  const h = await mount(() => claude({ auth_incident: undefined }), async () => ({ error: null }), "terminal");
  try { assert.equal(h.notice(), ""); } finally { await h.close(); }
});

test("agy does not show an authentication quarantine notice", async () => {
  const h = await mount(() => makeSession({ agent: "agy", ...quarantined }), async () => ({ error: null }), "terminal");
  try { assert.equal(h.notice(), ""); assert.equal(Boolean(h.button()), false); } finally { await h.close(); }
});
