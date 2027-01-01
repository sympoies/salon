import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { after, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import type { SessionSlotProps } from "../src/SessionSlot.tsx";
import type { Session } from "../src/types.ts";
import { makeSession, makeSessionSlotProps } from "./support/fixtures.ts";
import { createUiSsrHarness, renderComponent } from "./support/ssr.ts";
import { uiSource } from "./support/source.ts";

type SessionSlotComponent = ComponentType<SessionSlotProps>;

const ssr = createUiSsrHarness([mockTerminalPanePlugin()]);

after(async () => {
  await ssr.close();
});

function mockTerminalPanePlugin(): Plugin {
  const mockId = "\0terminal-pane-mock";
  return {
    name: "mock-terminal-pane",
    enforce: "pre",
    resolveId(source, importer) {
      return source.endsWith("TerminalPane.tsx") && importer?.includes("/src/") ? mockId : null;
    },
    load(id) {
      if (id !== mockId) return null;
      return `
        import React from "react";
        export function TerminalPane() {
          return React.createElement("div", { className: "terminal-pane-mock" });
        }
      `;
    },
  };
}

async function loadSessionSlot(): Promise<SessionSlotComponent> {
  const module = await ssr.loadModule<{ SessionSlot: SessionSlotComponent }>("/src/SessionSlot.tsx");
  return module.SessionSlot;
}

test("desktop Conversation tiles mount the shared reply composer without a terminal", async () => {
  const SessionSlot = await loadSessionSlot();
  const session = makeSession();
  const props = makeSessionSlotProps({ session, options: [session] });
  const html = renderComponent(SessionSlot, {
    ...props, view: { ...props.view, sessionListDisplay: "conversation" as const },
  });
  assert.doesNotMatch(html, /terminal-pane-mock/, "Conversation mode must not mount TerminalPane");
  assert.match(html, /slot-conversation-pane/);
  assert.match(html, /conversation-composer/);
  assert.match(html, /aria-label="Attach files"[^>]*>[\s\S]*?<\/button><button[^>]*aria-label="Provider commands"/, "the tile composer carries the command toggle right of Attach");
  assert.match(html, /has not reported a provider session ID yet/);
});

test("keyboard-selected tiles keep the same blue focus outline in Terminal and Conversation modes", async () => {
  const SessionSlot = await loadSessionSlot();
  const session = makeSession();
  const props = makeSessionSlotProps({ session, options: [session] });
  const htmlByMode = ["terminal", "conversation"].map(sessionListDisplay => renderComponent(SessionSlot, {
    ...props,
    view: { ...props.view, gridFocusTarget: true, sessionListDisplay: sessionListDisplay as "terminal" | "conversation" },
  }));

  assert.deepEqual(htmlByMode.map(html => /class="terminal-slot [^"]*is-grid-focus/.test(html)), [true, true]);
  const styles = uiSource("styles.css");
  assert.match(styles, /\.terminal-slot\.is-cmd-focus-target::after,\s*\.session-workspace\.desktop \.terminal-slot\.is-grid-focus::after\s*\{[^}]*border:\s*1px solid var\(--accent\)/);
});

test("Terminal default and phone sessions keep their terminal view", async () => {
  const SessionSlot = await loadSessionSlot();
  const session = makeSession();
  for (const overrides of [
    {},
    { viewport: { mobile: true } },
  ]) {
    const props = makeSessionSlotProps({ session, options: [session], ...overrides });
    const html = renderComponent(SessionSlot, "viewport" in overrides
      ? { ...props, view: { ...props.view, sessionListDisplay: "conversation" as const } }
      : props);
    assert.match(html, /terminal-pane-mock/);
    assert.doesNotMatch(html, /slot-conversation-pane/);
  }
});

test("the session title menu offers Conversation only where history is available", async () => {
  const SessionSlot = await loadSessionSlot();
  const session = makeSession();
  const withHistory = renderComponent(SessionSlot, makeSessionSlotProps({
    session,
    options: [session],
    openSlotMenuKey: "slot-0",
    onConversation: () => {},
  }));
  const withoutHistory = renderComponent(SessionSlot, makeSessionSlotProps({
    session,
    options: [session],
    openSlotMenuKey: "slot-0",
  }));

  assert.match(withHistory, /<span class="slot-menu-label">Conversation<\/span>/);
  assert.doesNotMatch(withoutHistory, />Conversation</);
});

test("the session title menu has no Empty slot item on desktop or mobile", async () => {
  const SessionSlot = await loadSessionSlot();
  const session = makeSession();
  for (const mobile of [false, true]) {
    const html = renderComponent(SessionSlot, makeSessionSlotProps({
      session,
      options: [session],
      openSlotMenuKey: "slot-0",
      focused: mobile,
      viewport: { mobile },
      slotAssignmentEnabled: true,
    }));
    // Slot reconciliation refills an emptied pane from the synced session order
    // on the next list update, so the item could never keep a pane empty.
    assert.match(html, /Rename title/);
    assert.doesNotMatch(html, /Empty slot/);
  }
});

test("choosing Conversation closes the menu and passes that session to the callback", async () => {
  const SessionSlot = await loadSessionSlot();
  const session = makeSession();
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const opened: Session[] = [];
  const menuKeys: Array<string | null> = [];
  try {
    await act(async () => {
      root.render(createElement(SessionSlot, makeSessionSlotProps({
        session,
        options: [session],
        openSlotMenuKey: "slot-0",
        setOpenSlotMenuKey: (value) => {
          menuKeys.push(typeof value === "function" ? value("slot-0") : value);
        },
        onConversation: (target) => opened.push(target),
      })));
    });
    const item = [...container.querySelectorAll<HTMLButtonElement>(".slot-menu-item")]
      .find((candidate) => candidate.textContent?.trim() === "Conversation");
    assert.ok(item);
    await act(async () => {
      item.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(opened, [session]);
    assert.ok(menuKeys.includes(null), "the menu closes before the callback runs");
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    window.close();
  }
});

const displayItems = (html: string) => [...html.matchAll(/<button[^>]*role="(menuitemradio|menuitem)"[^>]*>(?:(?!<\/button>).)*?<span class="slot-menu-label">(Conversation|Terminal)<\/span>/g)]
    .map((match) => [match[2], match[1], /aria-checked="(true|false)"/.exec(match[0])?.[1] ?? null]);

for (const [display, other] of [["terminal", "Conversation"], ["conversation", "Terminal"]] as const) {
  test(`a desktop tile menu in ${display} offers only ${other} as a plain action`, async () => {
    const SessionSlot = await loadSessionSlot();
    const session = makeSession();
    const props = makeSessionSlotProps({ session, options: [session], openSlotMenuKey: "slot-0", onConversation: () => {}, onTerminal: () => {} });
    const html = renderComponent(SessionSlot, { ...props, view: { ...props.view, sessionListDisplay: display } });
    assert.deepEqual(displayItems(html), [[other, "menuitem", null]]);
  });
}

test("the provider icon offers no Terminal switch for a read-only conversation tile", async () => {
  const SessionSlot = await loadSessionSlot();
  const iconDisabled = (overrides: Partial<Session>) => {
    const session = makeSession(overrides);
    const props = makeSessionSlotProps({ session, options: [session], onConversation: () => {}, onTerminal: () => {} });
    const html = renderComponent(SessionSlot, { ...props, view: { ...props.view, sessionListDisplay: "conversation" as const } });
    return /<button[^>]*agent-retitle-button[^>]*>/.exec(html)![0].includes("disabled");
  };
  assert.equal(iconDisabled({}), false, "a writable tile can switch to the terminal");
  assert.equal(iconDisabled({ read_only: true }), true, "the title menu hides Terminal for a read-only session");
});

test("the phone conversation view carries the Provider commands button right of Attach", async () => {
  const SessionSlot = await loadSessionSlot();
  const session = makeSession();
  const props = makeSessionSlotProps({ session, options: [session], focused: true, viewport: { mobile: true }, onTerminal: () => {} });
  const html = renderComponent(SessionSlot, { ...props, view: { ...props.view, phoneConversation: true, sessionListDisplay: "conversation" as const } });
  assert.match(html, /aria-label="Attach files"[^>]*>[\s\S]*?<\/button><button[^>]*aria-label="Provider commands"/);
});

test("the phone title menu keeps a plain Conversation action", async () => {
  const SessionSlot = await loadSessionSlot();
  const session = makeSession();
  const phone = makeSessionSlotProps({ session, options: [session], openSlotMenuKey: "slot-0", viewport: { mobile: true }, onConversation: () => {} });
  const phoneHtml = renderComponent(SessionSlot, phone);
  assert.deepEqual(displayItems(phoneHtml), [["Conversation", "menuitem", null]]);
  assert.doesNotMatch(phoneHtml, /aria-checked/);
});

test("#921 a stopped Conversation tile offers Recover through the slot's resume", async () => {
  const SessionSlot = await loadSessionSlot();
  const session = makeSession({ status: "stopped", resumable: true });
  const render = (resumingKey: string | null) => {
    const props = makeSessionSlotProps({ session, options: [session], resumingKey });
    return renderComponent(SessionSlot, { ...props, view: { ...props.view, sessionListDisplay: "conversation" as const } });
  };
  const idle = render(null);
  assert.match(idle, /This session stopped\./);
  assert.match(idle, /<button[^>]*aria-busy="false"[^>]*>Recover<\/button>/);
  assert.match(render("summit/hs-1"), /<button[^>]*aria-busy="true"[^>]*disabled=""[^>]*>Recover<\/button>/, "the slot's pending resume");
});

test("the removed live conversation panel is gone from the package", () => {
  assert.equal(existsSync(new URL("../src/LiveConversationPanel.tsx", import.meta.url)), false);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };
  assert.equal("./live-conversation-panel" in pkg.exports, false);
});

test("#921 the phone pane and the tile pane get the same Recover", () => {
  const slot = uiSource("SessionSlot.tsx");
  assert.match(slot, /const conversationRecovery = s \? \{ onRecover: \(\) => void onResume\(s\), pending: resumingKey === sessionKey\(s\) \|\| repairingSessions \}/);
  assert.match(slot, /<PhoneConversationPane[^>]*recovery=\{conversationRecovery\}/);
  assert.match(slot, /<SessionConversationPane[^>]*recovery=\{conversationRecovery\}/);
  assert.doesNotMatch(uiSource("Dashboard.tsx"), /LiveConversationPanel/);
});

test("#921 the phone pane passes its terminal switch to Possibly stuck", () => {
  const slot = uiSource("SessionSlot.tsx");
  assert.match(slot, /<PhoneConversationPane[^>]*onTerminal=\{onTerminal \? \(\) => onTerminal\(s\) : undefined\}/);
  assert.match(uiSource("PhoneConversationPane.tsx"), /<ConversationComposer[^>]*onTerminal=\{onTerminal\}/);
});

// A session whose host reports `terminal_input: "read_only"` has no terminal view (#1372).
const noTerminal = (overrides: Partial<Session> = {}) => makeSession({ agent: "agy", terminal_input: "read_only", ...overrides });
const conversationSurfaces = [["tile", {}], ["phone", { focused: true, viewport: { mobile: true } }]] as const;

async function renderConversation(session: Session, surface: (typeof conversationSurfaces)[number][1], overrides: Record<string, unknown> = {}) {
  const SessionSlot = await loadSessionSlot();
  const props = makeSessionSlotProps({ session, options: [session], openSlotMenuKey: "slot-0",
    onConversation: () => {}, onTerminal: () => {}, ...surface, ...overrides });
  return renderComponent(SessionSlot, { ...props, view: { ...props.view, phoneConversation: true, sessionListDisplay: "conversation" as const } });
}

for (const [name, surface] of conversationSurfaces) {
  test(`a ${name} without a terminal view has a plain provider icon and no display item in its menu`, async () => {
    const html = await renderConversation(noTerminal(), surface);
    assert.deepEqual(displayItems(html), []);
    assert.match(html, /Rename title/, "the other menu items stay");
    assert.doesNotMatch(html, /agent-retitle-button|Switch to (terminal|conversation)/);
    assert.match(html, /<span[^>]*agent-badge agy[^>]*role="img"[^>]*aria-label="Antigravity"/);
    assert.match(html, /aria-label="Kill /);
    assert.match(html, /<textarea[^>]*aria-label="Reply to session"/);
  });

  test(`a failed start shows its details and actions above a ${name} conversation without a terminal view`, async () => {
    const startup = { schema_version: "agent-session.startup.v1", state: "failed", stage: "tmux", started_at: "2026-08-01T02:00:00Z",
      failure_code: "terminal-runtime-create-failed", message: "The terminal runtime could not be created.", occurred_at: "2026-08-01T02:00:04Z", retry_safe: true } as const;
    const failed = { status: "stopped", resumable: true, startup } as const;
    const html = await renderConversation(noTerminal(failed), surface);
    assert.match(html, /<p class="startup-failure-message">The terminal runtime could not be created\.<\/p>/);
    assert.match(html, />Review recovery</);
    assert.match(html, /conversation-composer/);
    assert.doesNotMatch(html, /Return to the terminal/);
    // The panel offers Retry on the host's `resumable` alone, so a stopped agy session the host
    // can resume gets the same Retry Claude and Codex get.
    assert.match(html, />Retry</);
    assert.doesNotMatch(html, />Copy diagnostics</);
    // When the host will not resume the session, the panel falls back to diagnostics.
    assert.match(await renderConversation(noTerminal({ ...failed, resumable: false }), surface), />Copy diagnostics</);
    assert.match(await renderConversation(noTerminal({ ...failed, agent: "claude" }), surface), />Retry</);
    assert.doesNotMatch(await renderConversation(makeSession(failed), surface), /startup-failure-panel/, "other conversations are unchanged");
  });
}

test("a stopped session without a terminal view offers Recover, or says why it cannot", async () => {
  assert.match(await renderConversation(noTerminal({ agent: "claude", status: "stopped", resumable: true }), {}), /This session stopped\.[\s\S]*>Recover</);
  assert.match(await renderConversation(noTerminal({ agent: "claude", status: "stopped", resumable: false, resume_blocked_reason: "agent-profile-unavailable" }), {}),
    /Recovery unavailable: the launch profile is no longer ready\./);
});

for (const [stop, session, reason, actions] of [
  ["a failed start", { resumable: true, startup: { schema_version: "agent-session.startup.v1", state: "failed", stage: "tmux", started_at: "2026-08-01T02:00:00Z",
    failure_code: "terminal-runtime-create-failed", message: "The terminal runtime could not be created.", occurred_at: "2026-08-01T02:00:04Z", retry_safe: true } },
  /The terminal runtime could not be created\./, ["Copy diagnostics"]],
  ["a blocked resume", { resumable: false, resume_blocked_reason: "agent-profile-unavailable" }, /Recovery unavailable: the launch profile is no longer ready\./, []],
] as const) test(`a read-only viewer sees the reason for ${stop} on a tile without a terminal view, and no resume action`, async () => {
  const html = await renderConversation(noTerminal({ agent: "claude", status: "stopped", read_only: true, ...session }), {});
  assert.match(html, reason);
  assert.deepEqual([...html.matchAll(/>(Retry|Recover|Review recovery|Copy diagnostics)</g)].map(match => match[1]), actions);
});

test("a session without a terminal view hides the title menu button when no item is left", async () => {
  const trigger = /<summary[^>]*aria-label="Session menu for /;
  const noItems = await renderConversation(noTerminal({ read_only: true }), {}, { slotAssignmentEnabled: false });
  assert.doesNotMatch(noItems, trigger);
  assert.match(noItems, /Test session/, "the title stays");
  assert.match(await renderConversation(noTerminal(), {}, { slotAssignmentEnabled: false }), trigger, "Rename is still an item");
});

for (const [name, surface] of conversationSurfaces) {
  test(`a ${name} whose host reports only terminal "none" has no Terminal item, and a Claude terminal session keeps it`, async () => {
    const structured = await renderConversation(makeSession({ agent: "claude", session_mode: "structured", terminal: "none" }), surface);
    assert.deepEqual(displayItems(structured), []);
    assert.doesNotMatch(structured, /agent-retitle-button|Switch to (terminal|conversation)/);
    assert.match(structured, /<textarea[^>]*aria-label="Reply to session"/);
    const terminal = await renderConversation(makeSession({ agent: "claude", session_mode: "terminal", terminal: "attachable" }), surface);
    assert.deepEqual(displayItems(terminal), displayItems(await renderConversation(makeSession({ agent: "claude" }), surface)));
    assert.ok(displayItems(terminal).some(([label]) => label === "Terminal"));
  });
}
