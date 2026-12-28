import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import {
  createElement,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type Dispatch,
  type SetStateAction,
} from "react";
import { act } from "react";
import type { Plugin } from "vite";
import { assertNoElement } from "./support/domAssert.ts";
import { resolveToggleFocusTarget } from "../src/dashboardShortcuts.ts";
import { useDashboardKeyboard } from "../src/useDashboardKeyboard.ts";
import type { LayoutMode } from "../src/layout.ts";
import type { Session } from "../src/types.ts";
import { makeSession, makeSessionSlotProps } from "./support/fixtures.ts";
import { sharedAdmissionFixture } from "./support/sharedAdmissionFixture.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import {
  asyncPollMockPlugin,
  AUTO_STORAGE,
  cleanUpDashboard,
  cleanupStack,
  dashboardApiMockPlugin,
  type DashboardBehaviorApiMock,
  deferred,
  doubleClick,
  findAriaButton,
  findTextButton,
  flushPromises,
  installDom,
  metaKey,
  MODE_STORAGE,
  primaryPointerDown,
  slotKeys,
  SLOTS_STORAGE,
  terminalPaneMockPlugin,
  waitForCondition,
} from "./support/dashboardBehavior.ts";

afterEach(cleanUpDashboard);

const keys = ["summit/a", "summit/b", "summit/c", "summit/d"] as const;

test("Conversation grid Open enters the focused terminal without opening the panel", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 1440 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const session = makeSession({ id: "conversation-tile", machine: "fixture", title: "Conversation tile",
    provider_resume: { provider: "codex", session_id: "thread" } });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [session], machines: [{ name: "fixture", ok: true, capabilities: { history: true } }] }),
    listHistorySessions: async machine => ({ ok: true, truncated: false, latestMessagePaging: true, sessions: [{
      id: "history", machine, provider: "codex", provider_session_id: "thread", title: "Conversation tile",
      cwd: "/workspace", created_at: "2026-10-11T00:00:00Z", updated_at: "2026-10-11T00:00:00Z", resumable: true,
    }] }),
    listHistoryMessages: async () => ({ ok: true, messages: [
      { id: "user", role: "user", text: "the original question" },
      { id: "assistant", role: "assistant", text: "the complete answer" },
    ] }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const props = { active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {},
    defaultAutoResume: false, terminalRenderMode: "realtime" as const, terminalSelectedPaneRealtime: true,
    onDebug() {}, onUsage() {}, onSettings() {} };
  await act(async () => mounted.root.render(createElement(Dashboard, { ...props, sessionListDisplay: "conversation" })));
  await waitForCondition(() => mounted.container.querySelectorAll(".slot-conversation-pane .history-message").length === 2, "tile history");
  assertNoElement(mounted.container, ".terminal-pane");
  assert.ok(mounted.container.querySelector(".slot-conversation-pane .conversation-composer"), "Conversation tiles include the shared reply composer");
  assertNoElement(mounted.container, 'select[aria-label="Session list display"]');
  const open = mounted.container.querySelector<HTMLButtonElement>('[aria-label="Open Conversation tile"]');
  assert.ok(open);
  await act(async () => open.click());
  await waitForCondition(() => mounted.container.querySelector(".terminal-slot.is-focused .terminal-pane") !== null, "focused terminal");
  assertNoElement(mounted.container, ".conversation-dock");
  assertNoElement(mounted.container, ".slot-conversation-pane");
  const back = mounted.container.querySelector<HTMLButtonElement>('[aria-label="Back to session list"]');
  assert.ok(back);
  await act(async () => back.click());
  await waitForCondition(() => mounted.container.querySelector(".slot-conversation-pane") !== null, "conversation grid restored");
  await act(async () => mounted.root.render(createElement(Dashboard, { ...props, sessionListDisplay: "terminal" })));
  await waitForCondition(() => mounted.container.querySelector(".terminal-pane") !== null, "terminal restored");
  assertNoElement(mounted.container, ".slot-conversation-pane");
});

test("mounted existing Conversation tiles select on pointer and keyboard focus", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 1440 });
  cleanupStack.push(mounted.cleanup);
  const first = makeSession({ id: "conversation-first", machine: "fixture", title: "First conversation",
    provider_resume: { provider: "codex", session_id: "thread-first" } });
  const second = makeSession({ id: "conversation-second", machine: "fixture", title: "Second conversation",
    provider_resume: { provider: "codex", session_id: "thread-second" } });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [first, second], machines: [{ name: "fixture", ok: true, capabilities: { history: true } }] }),
    listHistorySessions: async machine => ({ ok: true, truncated: false, latestMessagePaging: true, sessions: [first, second].map((session, index) => ({
      id: `history-${index}`, machine, provider: "codex" as const,
      provider_session_id: session.provider_resume?.session_id ?? "", title: session.title,
      cwd: "/workspace", created_at: "2026-10-11T00:00:00Z", updated_at: "2026-10-11T00:00:00Z", resumable: true,
    })) }),
    listHistoryMessages: async (_machine, id) => ({ ok: true, messages: [
      { id: `message-${id}`, role: "assistant" as const, text: "[Keyboard target](https://example.test)" },
    ] }),
  };
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const props = { active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {},
    defaultAutoResume: false, terminalRenderMode: "realtime" as const, terminalSelectedPaneRealtime: true,
    onDebug() {}, onUsage() {}, onSettings() {} };
  await act(async () => mounted.root.render(createElement(Dashboard, { ...props, sessionListDisplay: "terminal" })));
  await waitForCondition(() => mounted.container.querySelectorAll(".terminal-slot .terminal-pane").length === 2, "two existing Terminal tiles");

  const firstKey = "fixture/conversation-first";
  const secondKey = "fixture/conversation-second";
  const firstTerminalInput = mounted.container.querySelector<HTMLTextAreaElement>(
    `.terminal-slot[data-slot-key="${firstKey}"] .terminal-input`,
  );
  assert.ok(firstTerminalInput);
  await act(async () => firstTerminalInput.focus());
  await waitForCondition(() => mounted.container.querySelector(`.terminal-slot[data-slot-key="${firstKey}"].is-cmd-focus-target`) !== null,
    "Terminal pane focus to select the first existing tile");
  const secondOpenButton = mounted.container.querySelector<HTMLButtonElement>(
    `.terminal-slot[data-slot-key="${secondKey}"] .slot-open`,
  );
  assert.ok(secondOpenButton);
  await act(async () => secondOpenButton.focus());
  assert.ok(mounted.container.querySelector(`.terminal-slot[data-slot-key="${firstKey}"].is-cmd-focus-target`),
    "keyboard focus on another Terminal tile's header must preserve the selected terminal");

  const terminalTarget = mounted.container.querySelector<HTMLElement>(`.terminal-slot[data-slot-key="${secondKey}"] .slot-terminal-wrap`);
  assert.ok(terminalTarget);
  await act(async () => terminalTarget.dispatchEvent(new mounted.window.MouseEvent("pointerdown", { bubbles: true, button: 0 })));
  await waitForCondition(() => mounted.container.querySelector(`.terminal-slot[data-slot-key="${secondKey}"].is-cmd-focus-target`) !== null,
    "Terminal mode to select the clicked existing tile");

  await act(async () => mounted.root.render(createElement(Dashboard, { ...props, sessionListDisplay: "conversation" })));
  await waitForCondition(() => mounted.container.querySelectorAll(".slot-conversation-pane").length === 2, "two existing Conversation tiles");
  const firstConversation = mounted.container.querySelector<HTMLElement>(`.terminal-slot[data-slot-key="${firstKey}"] .slot-conversation-pane`);
  assert.ok(firstConversation);
  await act(async () => firstConversation.dispatchEvent(new mounted.window.MouseEvent("pointerdown", { bubbles: true, button: 0 })));
  await waitForCondition(() => mounted.container.querySelector(`.terminal-slot[data-slot-key="${firstKey}"].is-cmd-focus-target`) !== null,
    "Conversation mode to select the clicked existing tile");
  assertNoElement(mounted.container, ".conversation-dock");

  const secondLink = mounted.container.querySelector<HTMLAnchorElement>(`.terminal-slot[data-slot-key="${secondKey}"] .slot-conversation-pane a`);
  assert.ok(secondLink);
  await act(async () => secondLink.focus());
  await waitForCondition(() => mounted.container.querySelector(`.terminal-slot[data-slot-key="${secondKey}"].is-cmd-focus-target`) !== null,
    "Conversation mode to select the tile receiving keyboard focus");
});

function createHarness(SessionSlot: ComponentType<ReturnType<typeof makeSessionSlotProps>>) {
  return function Harness() {
  const [focusedKey, setFocusedKey] = useState<string | null>(keys[0]);
  const [lastInteractedKey, setLastInteractedKey] = useState<string | null>(null);
  const lastFocusedKeyRef = useRef<string | null>(keys[0]);
  const lastInteractedKeyRef = useRef<string | null>(null);
  const sessions: Session[] = keys.map((key) => {
    const id = key.split("/")[1] ?? key;
    return makeSession({
      id,
      machine: "summit",
      title: `Session ${id.toUpperCase()}`,
      status: "running",
    });
  });

  useEffect(() => {
    if (focusedKey !== null) {
      lastFocusedKeyRef.current = focusedKey;
    }
  }, [focusedKey]);

  const openSessionByShortcutIndex = (index: number) => {
    const key = keys[index] ?? null;
    if (key) {
      rememberSessionInteraction(key);
      setFocusedKey(key);
    }
  };
  const toggleFocusList = () => {
    if (focusedKey !== null) {
      setFocusedKey(null);
      return;
    }
    const target = resolveToggleFocusTarget({
      selectedKey: lastInteractedKeyRef.current,
      activeTerminalKey: null,
      rememberedKey: lastFocusedKeyRef.current,
      shortcutSessionKeys: keys,
    });
    if (target) {
      openSessionByShortcutIndex(keys.indexOf(target as (typeof keys)[number]));
    }
  };
  const rememberSessionInteraction = (key: string) => {
    lastInteractedKeyRef.current = key;
    setLastInteractedKey(key);
  };
  const cmdFocusTargetKey =
    focusedKey === null
      ? resolveToggleFocusTarget({
          selectedKey: lastInteractedKey,
          activeTerminalKey: null,
          rememberedKey: lastFocusedKeyRef.current,
          shortcutSessionKeys: keys,
        })
      : null;

  useDashboardKeyboard({
    active: true,
    autoLayout: false,
    autoDesktopMode: 4,
    closeFocusedSession: async () => {},
    closeOpenSlotMenus: () => {},
    focusAdjacentSession: () => {},
    isEditableShortcutTarget: () => false,
    isTerminalShortcutTarget: () => false,
    onUsage: () => {},
    onPagePrevious: () => {},
    onPageNext: () => {},
    openSessionByShortcutIndex,
    reconnectFocusedSession: () => {},
    renameFocusedSession: () => {},
    repairSessions: async () => {},
    setAutoLayout: () => {},
    setFocusedKey,
    setLayoutMode: (() => {}) as Dispatch<SetStateAction<LayoutMode>>,
    setPendingSlot: () => {},
    setShowCreate: () => {},
    toggleFocusList,
  });

  return createElement(
    "ol",
    { className: `session-workspace desktop${focusedKey ? " is-focused" : ""}` },
    keys.map((slot, index) =>
      createElement(SessionSlot, {
        key: slot,
        ...makeSessionSlotProps({
          slot,
          index,
          session: sessions[index],
          options: sessions,
          focused: focusedKey === slot,
          cmdFocusTarget: cmdFocusTargetKey === slot,
          focusedKey,
          sessionOrdinal: index + 1,
          sessionCount: keys.length,
          setFocusedKey,
          rememberSessionInteraction,
        }),
      }),
    ),
  );
  };
}

test("Cmd+F focuses the session pane clicked in list mode instead of the remembered session", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const { SessionSlot } = await ssr.loadModule<typeof import("../src/SessionSlot.tsx")>("/src/SessionSlot.tsx");
  const Harness = createHarness(SessionSlot);

  await act(async () => {
    mounted.root.render(createElement(Harness));
  });
  assert.equal(
    mounted.container.querySelector(".terminal-slot.is-focused")?.getAttribute("data-slot-key"),
    "summit/a",
  );

  await act(async () => {
    window.dispatchEvent(metaKey(mounted.window, "f"));
  });
  assertNoElement(mounted.container, ".terminal-slot.is-focused");
  assert.equal(
    mounted.container.querySelector(".terminal-slot.is-cmd-focus-target")?.getAttribute("data-slot-key"),
    "summit/a",
  );

  const fourthSlot = mounted.container.querySelectorAll(".terminal-slot").item(3);
  assert.equal(fourthSlot.getAttribute("data-slot-key"), "summit/d");

  await act(async () => {
    fourthSlot.dispatchEvent(primaryPointerDown(mounted.window));
  });
  assert.equal(
    mounted.container.querySelector(".terminal-slot.is-cmd-focus-target")?.getAttribute("data-slot-key"),
    "summit/d",
  );

  await act(async () => {
    window.dispatchEvent(metaKey(mounted.window, "f"));
  });
  assert.equal(
    mounted.container.querySelector(".terminal-slot.is-focused")?.getAttribute("data-slot-key"),
    "summit/d",
  );
});

test("double-clicking a session pane in list mode focuses that session", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const { SessionSlot } = await ssr.loadModule<typeof import("../src/SessionSlot.tsx")>("/src/SessionSlot.tsx");
  const Harness = createHarness(SessionSlot);

  await act(async () => {
    mounted.root.render(createElement(Harness));
  });

  await act(async () => {
    window.dispatchEvent(metaKey(mounted.window, "f"));
  });
  assertNoElement(mounted.container, ".terminal-slot.is-focused");

  const fourthSlot = mounted.container.querySelectorAll(".terminal-slot").item(3);
  assert.equal(fourthSlot.getAttribute("data-slot-key"), "summit/d");

  await act(async () => {
    fourthSlot.dispatchEvent(doubleClick(mounted.window));
  });
  assert.equal(
    mounted.container.querySelector(".terminal-slot.is-focused")?.getAttribute("data-slot-key"),
    "summit/d",
  );
});

test("double-clicking the focused session pane returns to the session list", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const { SessionSlot } = await ssr.loadModule<typeof import("../src/SessionSlot.tsx")>("/src/SessionSlot.tsx");
  const Harness = createHarness(SessionSlot);

  await act(async () => {
    mounted.root.render(createElement(Harness));
  });

  const focusedSlot = mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused");
  assert.equal(focusedSlot?.dataset.slotKey, "summit/a");
  const focusedTerminal = focusedSlot.querySelector<HTMLElement>(".terminal-pane");
  assert.ok(focusedTerminal);

  await act(async () => {
    focusedTerminal.dispatchEvent(doubleClick(mounted.window));
  });
  assertNoElement(mounted.container, ".terminal-slot.is-focused");
  assert.equal(
    mounted.container.querySelector(".terminal-slot.is-cmd-focus-target")?.getAttribute("data-slot-key"),
    "summit/a",
  );
});

test("double-clicking a focused session menu trigger does not return to the session list", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const { SessionSlot } = await ssr.loadModule<typeof import("../src/SessionSlot.tsx")>("/src/SessionSlot.tsx");
  const Harness = createHarness(SessionSlot);

  await act(async () => {
    mounted.root.render(createElement(Harness));
  });

  const focusedSlot = mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused");
  assert.equal(focusedSlot?.dataset.slotKey, "summit/a");
  const menuTrigger = focusedSlot.querySelector<HTMLElement>("summary.slot-title");
  assert.ok(menuTrigger);

  await act(async () => {
    menuTrigger.dispatchEvent(doubleClick(mounted.window));
  });
  assert.equal(
    mounted.container.querySelector(".terminal-slot.is-focused")?.getAttribute("data-slot-key"),
    "summit/a",
  );
});

test("double-clicking a session menu trigger in list mode does not focus that session", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const { SessionSlot } = await ssr.loadModule<typeof import("../src/SessionSlot.tsx")>("/src/SessionSlot.tsx");
  const Harness = createHarness(SessionSlot);

  await act(async () => {
    mounted.root.render(createElement(Harness));
  });

  await act(async () => {
    window.dispatchEvent(metaKey(mounted.window, "f"));
  });
  assertNoElement(mounted.container, ".terminal-slot.is-focused");

  const fourthSlot = mounted.container.querySelectorAll(".terminal-slot").item(3);
  const menuTrigger = fourthSlot.querySelector("summary");
  assert.ok(menuTrigger);

  await act(async () => {
    menuTrigger.dispatchEvent(doubleClick(mounted.window));
  });
  assertNoElement(mounted.container, ".terminal-slot.is-focused");
});

// Component-only seam that holds a reply in flight; the real journal and HTTP
// admission are covered by sharedOutboxClient.test.ts.
function sharedReplyAdmissionMockPlugin(): Plugin {
  const mockId = "\0dashboard-behavior-shared-admission";
  return {
    name: "dashboard-behavior-shared-admission",
    enforce: "pre",
    resolveId: (source) => (source.endsWith("sharedOutboxClient.ts") ? mockId : null),
    load: (id) => (id === mockId
      ? sharedAdmissionFixture("(...args) => globalThis.__agentConsoleDashboardBehaviorApiMock.submitSessionPrompt(...args)")
      : null),
  };
}

// Two history-capable sessions and one without a conversation view on a desktop
// dashboard. The wrapper keeps the per-tile overrides the way App does.
async function mountTileDisplayDashboard(options: {
  readonly width?: number;
  readonly readOnlyA?: boolean;
  readonly sessionA?: Partial<Session>;
  readonly defaultDisplay?: "terminal" | "conversation";
  readonly stored?: ReadonlyMap<string, "terminal" | "conversation">;
  readonly submitSessionPrompt?: DashboardBehaviorApiMock["submitSessionPrompt"];
} = {}) {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: options.width ?? 1440 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin(), sharedReplyAdmissionMockPlugin()]);
  cleanupStack.push(ssr.close);
  const live = [
    makeSession({ id: "a", machine: "summit", title: "Live A", session_incarnation: "inc-a", provider_resume: { provider: "codex", session_id: "provider-a" }, ...(options.readOnlyA ? { read_only: true } : {}), ...options.sessionA }),
    makeSession({ id: "b", machine: "summit", title: "Live B", session_incarnation: "inc-b", provider_resume: { provider: "codex", session_id: "provider-b" } }),
  ];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: live, machines: [{ name: "summit", ok: true, capabilities: { history: true } }] }),
    listHistorySessions: async (machine) => ({
      ok: true, truncated: false, latestMessagePaging: true,
      sessions: ["a", "b"].map((id) => ({
        id: `history-${id}`, machine, provider: "codex" as const, provider_session_id: `provider-${id}`, cwd: "/work",
        created_at: "2026-09-26T00:00:00Z", updated_at: "2026-09-26T00:00:00Z", resumable: false,
      })),
    }),
    listHistoryMessages: async (_machine, id) => ({
      ok: true, messages: [{ id: `message-${id}`, role: "assistant", text: `report ${id.slice(-1).toUpperCase()}` }],
    }),
    submitSessionPrompt: options.submitSessionPrompt,
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  let tiles = options.stored ?? new Map<string, "terminal" | "conversation">();
  let defaultDisplay = options.defaultDisplay ?? "terminal";
  const dashboardElement = () => createElement(Dashboard, {
    active: true, machines: ["summit"], enabledMachines: ["summit"], machineColors: {}, defaultAutoResume: false,
    sessionListDisplay: defaultDisplay, sessionTileDisplays: tiles,
    onSessionTileDisplayChange: (key: string, display: "terminal" | "conversation") => {
      tiles = new Map(tiles).set(key, display);
      // The change arrives from a click inside the test's act scope: re-render
      // synchronously so the update joins that scope instead of starting a
      // second, un-awaited act.
      mounted.root.render(dashboardElement());
    },
    terminalRenderMode: "realtime" as const, terminalSelectedPaneRealtime: true,
    onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
  });
  const render = async () => {
    await act(async () => {
      mounted.root.render(dashboardElement());
      await flushPromises();
    });
  };
  await render();
  const slot = (id: string) => `.terminal-slot[data-slot-key="summit/${id}"]`;
  const isConversation = (id: string) => mounted.container.querySelector(`${slot(id)} .slot-conversation-pane`) !== null;
  const isTerminal = (id: string) => mounted.container.querySelector(`${slot(id)} .terminal-pane`) !== null;
  const choose = async (title: string, item: "Conversation" | "Terminal") => {
    const summary = mounted.container.querySelector<HTMLElement>(`summary[aria-label="Session menu for ${title}"]`);
    assert.ok(summary, `menu of ${title}`);
    await act(async () => { summary.click(); await flushPromises(); });
    await act(async () => {
      findTextButton(summary.closest(".slot-title-menu")!, item).click();
      await flushPromises();
    });
  };
  const select = async (id: string) => {
    const target = mounted.container.querySelector<HTMLElement>(`${slot(id)} .slot-terminal-wrap, ${slot(id)} .slot-conversation-pane`);
    assert.ok(target, `tile ${id}`);
    await act(async () => { target.dispatchEvent(primaryPointerDown(mounted.window)); await flushPromises(); });
  };
  const draftEditor = (id: string) => {
    const node = mounted.container.querySelector<HTMLTextAreaElement>(`${slot(id)} textarea[aria-label="Reply to session"]`);
    assert.ok(node, `tile ${id} offers a reply editor`);
    return node;
  };
  const writeDraft = (id: string, text: string) => act(async () => {
    const node = draftEditor(id);
    const key = Object.keys(node).find((item) => item.startsWith("__reactProps$"))!;
    (node as unknown as Record<string, { onChange(event: { target: { value: string } }): void }>)[key].onChange({ target: { value: text } });
    await flushPromises();
  });
  const setDefault = async (display: "terminal" | "conversation") => { defaultDisplay = display; await render(); };
  const remount = async () => { await act(async () => mounted.root.render(null)); await render(); };
  return { mounted, choose, select, isConversation, isTerminal, draftEditor, writeDraft, setDefault, remount, stored: () => tiles, render };
}

function assertNoDesktopPanel(container: ParentNode): void {
  for (const selector of [".conversation-dock", ".conversation-modal", ".has-conversation-dock"]) {
    assertNoElement(container, selector);
  }
}

function tileDisplayActions(container: HTMLElement) {
  return [...container.querySelectorAll('.terminal-slot[data-slot-key="summit/a"] .slot-menu-label')]
    .map(node => node.textContent?.trim()).filter(label => label === "Conversation" || label === "Terminal");
}

test("a desktop tile menu switches only that tile to Conversation in place and offers a switch back", async () => {
  const { mounted, choose, isConversation, isTerminal, stored } = await mountTileDisplayDashboard();
  await waitForCondition(() => isTerminal("a") && isTerminal("b"), "two terminal tiles");
  await choose("Live A", "Conversation");
  await waitForCondition(() => isConversation("a") && (mounted.container.textContent ?? "").includes("report A"), "tile A conversation");
  assert.ok(isTerminal("b"), "the other tile keeps its terminal");
  assert.equal(isTerminal("a"), false);
  assertNoDesktopPanel(mounted.container);
  assert.deepEqual([...stored()], [["summit/a", "conversation"]]);

  await act(async () => {
    mounted.container.querySelector<HTMLElement>('summary[aria-label="Session menu for Live A"]')?.click();
    await flushPromises();
  });
  assert.deepEqual(tileDisplayActions(mounted.container), ["Terminal"]);

  await choose("Live A", "Terminal");
  await waitForCondition(() => isTerminal("a"), "tile A back to terminal");
  assert.equal(isConversation("a"), false);
  assert.ok(isTerminal("b"));
});

test("tile choices survive a remount and Settings default changes never rewrite them", async () => {
  const { mounted, choose, isConversation, isTerminal, setDefault, remount, stored } = await mountTileDisplayDashboard({
    defaultDisplay: "conversation",
    stored: new Map([["summit/a", "terminal" as const]]),
  });
  await waitForCondition(() => isTerminal("a") && isConversation("b"), "override A terminal, default B conversation");
  await setDefault("terminal");
  await waitForCondition(() => isTerminal("b"), "tile B follows the new default");
  assert.ok(isTerminal("a"));
  assert.deepEqual([...stored()], [["summit/a", "terminal"]], "the default change keeps the stored overrides");

  await choose("Live B", "Conversation");
  await waitForCondition(() => isConversation("b"), "tile B conversation");
  await remount();
  await waitForCondition(() => isConversation("b") && isTerminal("a"), "tiles restore their stored modes");
  assertNoDesktopPanel(mounted.container);
});

test("an unsent conversation draft survives switching a tile to Terminal and back", async () => {
  const { mounted, choose, isConversation, isTerminal, draftEditor, writeDraft } = await mountTileDisplayDashboard({
    stored: new Map([["summit/a", "conversation" as const]]),
  });
  await waitForCondition(() => isConversation("a"), "tile A conversation");
  await writeDraft("a", "draft for A");
  await choose("Live A", "Terminal");
  await waitForCondition(() => isTerminal("a"), "tile A terminal");
  await choose("Live A", "Conversation");
  await waitForCondition(() => isConversation("a") && (mounted.container.textContent ?? "").includes("report A"), "tile A conversation again");
  assert.equal(draftEditor("a").value, "draft for A");
});

// The rule reads the host's report, not the provider: tile A is the same Codex fixture as tile B.
for (const sessionA of [{ terminal_input: "read_only" }, { terminal: "none" }] as const) test(`a tile that reports ${JSON.stringify(sessionA)} stays a conversation against the default, a saved Terminal choice and Cmd+Y`, async () => {
  const { mounted, select, isConversation, isTerminal, stored } = await mountTileDisplayDashboard({
    sessionA, defaultDisplay: "terminal", stored: new Map([["summit/a", "terminal" as const]]),
  });
  await waitForCondition(() => isConversation("a") && isTerminal("b"), "tile A conversation beside tile B terminal");
  assert.deepEqual(tileDisplayActions(mounted.container), [], "nothing to switch to");
  await select("a");
  await act(async () => { mounted.window.document.dispatchEvent(metaKey(mounted.window, "y")); await flushPromises(); });
  assert.deepEqual([...stored()], [["summit/a", "terminal"]], "the shortcut makes no choice");

  await act(async () => {
    mounted.container.querySelector<HTMLButtonElement>('[aria-label="Open Live A"]')!.click();
    await flushPromises();
  });
  await waitForCondition(() => mounted.container.querySelector('.terminal-slot.is-focused[data-slot-key="summit/a"]') !== null, "tile A focused");
  assert.ok(isConversation("a"), "the focused session is a conversation too");
  assert.equal(isTerminal("a"), false);
});

test("Cmd+Y toggles the selected tile in place without a panel", async () => {
  const { mounted, select, isConversation, isTerminal } = await mountTileDisplayDashboard();
  await waitForCondition(() => isTerminal("a") && isTerminal("b"), "two terminal tiles");
  await select("b");
  await act(async () => { mounted.window.document.dispatchEvent(metaKey(mounted.window, "y")); await flushPromises(); });
  await waitForCondition(() => isConversation("b"), "tile B conversation");
  assert.ok(isTerminal("a"));
  assertNoDesktopPanel(mounted.container);
  await act(async () => { mounted.window.document.dispatchEvent(metaKey(mounted.window, "y")); await flushPromises(); });
  await waitForCondition(() => isTerminal("b"), "tile B terminal again");
});

test("double-clicking a Conversation tile focuses it instead of opening a panel", async () => {
  const { mounted, isTerminal } = await mountTileDisplayDashboard({ defaultDisplay: "conversation" });
  await waitForCondition(() => mounted.container.querySelectorAll(".slot-conversation-pane").length === 2, "two conversation tiles");
  await act(async () => {
    mounted.container.querySelector<HTMLElement>('.terminal-slot[data-slot-key="summit/a"]')!
      .dispatchEvent(doubleClick(mounted.window));
    await flushPromises();
  });
  await waitForCondition(() => mounted.container.querySelector('.terminal-slot[data-slot-key="summit/a"].is-focused') !== null, "tile A focused");
  assert.ok(isTerminal("a"), "a focused tile without its own choice shows the terminal");
  assertNoDesktopPanel(mounted.container);
});

test("a phone's Conversation menu item keeps the phone conversation mode and writes no tile choice", async () => {
  const { mounted, stored } = await mountTileDisplayDashboard({ width: 390 });
  await waitForCondition(() => mounted.container.querySelector('summary[aria-label="Session menu for Live A"]') !== null, "the phone list");
  await act(async () => {
    mounted.container.querySelector<HTMLElement>('summary[aria-label="Session menu for Live A"]')!.click();
    await flushPromises();
  });
  const menu = mounted.container.querySelector<HTMLElement>('summary[aria-label="Session menu for Live A"]')!.closest(".slot-title-menu")!;
  assert.equal(menu.querySelectorAll('[role="menuitemradio"]').length, 0, "the phone menu keeps plain items");
  await act(async () => { findTextButton(menu, "Conversation").click(); await flushPromises(); });
  await waitForCondition(() => mounted.container.querySelector(".phone-conversation-pane") !== null, "the phone conversation");
  assert.equal(stored().size, 0);
  assertNoDesktopPanel(mounted.container);
});

test("a read-only tile is always a conversation and its menu offers only the Conversation action", async () => {
  const { mounted, isConversation, isTerminal } = await mountTileDisplayDashboard({
    readOnlyA: true, stored: new Map([["summit/a", "terminal" as const]]),
  });
  await waitForCondition(() => isConversation("a") && isTerminal("b"), "read-only A conversation, B terminal");
  await act(async () => {
    mounted.container.querySelector<HTMLElement>('summary[aria-label="Session menu for Live A"]')?.click();
    await flushPromises();
  });
  assert.deepEqual(tileDisplayActions(mounted.container), ["Conversation"]);
});

test("a mid-width dashboard switches in place too and renders no modal", async () => {
  const { mounted, choose, isConversation } = await mountTileDisplayDashboard({ width: 900 });
  await waitForCondition(() => mounted.container.querySelectorAll(".terminal-slot .terminal-pane").length > 0, "terminal tiles");
  await choose("Live A", "Conversation");
  await waitForCondition(() => isConversation("a"), "tile A conversation");
  assertNoDesktopPanel(mounted.container);
});

test("a reply in flight is still delivered after its tile switches to Terminal", async () => {
  const submission = deferred<{ readonly ok: boolean }>();
  const submitted: string[] = [];
  const { mounted, choose, isConversation, isTerminal, writeDraft } = await mountTileDisplayDashboard({
    stored: new Map([["summit/a", "conversation" as const]]),
    submitSessionPrompt: async (...args) => { submitted.push(JSON.stringify(args)); return submission.promise; },
  });
  await waitForCondition(() => isConversation("a"), "tile A conversation");
  await writeDraft("a", "working on it");
  await act(async () => {
    findAriaButton(mounted.container.querySelector<HTMLElement>('.terminal-slot[data-slot-key="summit/a"]')!, "Send reply").click();
    await flushPromises();
  });
  await choose("Live A", "Terminal");
  await waitForCondition(() => isTerminal("a"), "tile A terminal");
  await act(async () => { submission.resolve({ ok: true }); await flushPromises(); });
  await waitForCondition(() => submitted.length === 1, "the admitted reply to reach the submit");
  assert.match(submitted[0]!, /working on it/);
});

async function mountOverviewShortcutDashboard(ids = ["a", "b", "c"]) {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), asyncPollMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const calls: string[] = [];
  let sessions = ids.map((id) => makeSession({
    id, title: `Session ${id.toUpperCase()}`, session_incarnation: `${id}-incarnation`,
    status: id === "c" ? "stopped" : "running",
  }));
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions, machines: [{ name: "summit", ok: true }] }),
    updateSessionTitle: async (_machine, id) => { calls.push(`title:${id}`); return { ok: true }; },
    killSession: async (_machine, id) => { calls.push(`kill:${id}`); return { ok: true }; },
  };
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(MODE_STORAGE, "2");
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["summit/a", "summit/b"]));
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["summit"], enabledMachines: ["summit"], machineColors: {},
      onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
    }));
    await flushPromises();
  });
  const selectedSlot = mounted.container.querySelector<HTMLElement>('[data-slot-key="summit/b"]');
  const selectedInput = selectedSlot?.querySelector<HTMLTextAreaElement>(".terminal-input");
  assert.ok(selectedSlot);
  assert.ok(selectedInput);
  await act(async () => { selectedInput.focus(); await flushPromises(); });
  assert.ok(selectedSlot.classList.contains("is-cmd-focus-target"));
  await act(async () => { findAriaButton(mounted.container, "Next page").focus(); });
  const closeSession = async (id: string) => {
    sessions = sessions.filter(session => session.id !== id);
    await act(async () => { await globalThis.__agentConsoleDashboardPollTask!(); await flushPromises(); });
  };
  return { ...mounted, calls, selectedSlot, closeSession };
}

test("overview follows the selected session across pages until it closes", async () => {
  const mounted = await mountOverviewShortcutDashboard(["a", "b", "c", "d"]);
  const selected = () => mounted.container.querySelector<HTMLElement>(".is-cmd-focus-target")?.dataset.slotKey;
  await act(async () => { findAriaButton(mounted.container, "Next page").click(); await flushPromises(); });
  assert.deepEqual(slotKeys(mounted.container), ["summit/c", "summit/d"]);
  await act(async () => { mounted.window.dispatchEvent(metaKey(mounted.window, "l")); await flushPromises(); });
  assert.equal(selected(), "summit/c");

  await mounted.closeSession("a");
  assert.equal(selected(), "summit/c");
  assert.equal(mounted.container.querySelector(".session-list-page-label")?.textContent?.trim(), "1 / 2");

  await mounted.closeSession("c");
  assert.deepEqual(slotKeys(mounted.container), ["summit/b", "summit/d"]);
  assertNoElement(mounted.container, ".is-cmd-focus-target");
});

for (const key of ["e", "r", "w"] as const) {
  test(`overview session shortcut ${key} retains selection after DOM focus leaves the terminal`, async () => {
    const mounted = await mountOverviewShortcutDashboard();
    const beforeReconnect = mounted.selectedSlot.querySelector<HTMLElement>(".terminal-pane")?.dataset.reconnectToken;
    await act(async () => {
      mounted.window.dispatchEvent(metaKey(mounted.window, key));
      await flushPromises();
    });
    assertNoElement(mounted.container, ".terminal-slot.is-focused");
    if (key === "e") {
      const editor = mounted.selectedSlot.querySelector<HTMLInputElement>(".slot-title-input");
      assert.equal(editor?.value, "Session B");
      assertNoElement(mounted.container, '[data-slot-key="summit/a"] .slot-title-input');
    } else if (key === "r") {
      assert.equal(Number(mounted.selectedSlot.querySelector<HTMLElement>(".terminal-pane")?.dataset.reconnectToken), Number(beforeReconnect) + 1);
      assert.equal(mounted.container.querySelector<HTMLElement>('[data-slot-key="summit/a"] .terminal-pane')?.dataset.reconnectToken, "0");
    } else {
      const dialog = mounted.container.querySelector(".close-session-modal");
      assert.ok(dialog);
      assert.match(dialog.textContent ?? "", /Session B/);
      assert.deepEqual(mounted.calls, [], "closing must wait for confirmation");
    }
  });
}

test("overview session shortcut navigation wraps within the current page and Command-F opens its selection", async () => {
  const mounted = await mountOverviewShortcutDashboard();
  for (const [key, expected] of [["l", "summit/a"], ["h", "summit/b"]]) {
    await act(async () => {
      mounted.window.dispatchEvent(metaKey(mounted.window, key));
      await flushPromises();
    });
    assert.equal(mounted.container.querySelector<HTMLElement>(".is-cmd-focus-target")?.dataset.slotKey, expected);
    assertNoElement(mounted.container, ".terminal-slot.is-focused");
  }
  await act(async () => {
    mounted.window.dispatchEvent(metaKey(mounted.window, "f"));
    await flushPromises();
  });
  assert.equal(mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey, "summit/b");
});

test("overview session shortcut after paging never acts on the previous page selection", async () => {
  const mounted = await mountOverviewShortcutDashboard();
  await act(async () => {
    findAriaButton(mounted.container, "Next page").click();
    await flushPromises();
  });
  await act(async () => {
    mounted.window.dispatchEvent(metaKey(mounted.window, "w"));
    await flushPromises();
  });
  assertNoElement(mounted.container, ".close-session-modal");
  assert.deepEqual(mounted.calls, []);
  await act(async () => {
    mounted.window.dispatchEvent(metaKey(mounted.window, "h"));
    await flushPromises();
  });
  await act(async () => {
    mounted.window.dispatchEvent(metaKey(mounted.window, "w"));
    await flushPromises();
  });
  const dialog = mounted.container.querySelector(".close-session-modal");
  assert.ok(dialog);
  assert.match(dialog.textContent ?? "", /Session C/);
  assert.doesNotMatch(dialog.textContent ?? "", /Session B/);
  assert.deepEqual(mounted.calls, []);
});

test("overview session shortcuts cannot retain an invisible target in a narrow macOS window", async () => {
  const mounted = await mountOverviewShortcutDashboard();
  await act(async () => {
    Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 700 });
    mounted.window.dispatchEvent(new mounted.window.Event("resize"));
    await flushPromises();
  });
  await waitForCondition(() => Boolean(mounted.container.querySelector(".mobile-session-list")), "narrow overview cards");
  for (const key of ["l", "e", "r", "w"]) {
    await act(async () => {
      mounted.window.dispatchEvent(metaKey(mounted.window, key));
      await flushPromises();
    });
  }
  assertNoElement(mounted.container, ".close-session-modal");
  assertNoElement(mounted.container, ".slot-title-input");
  assert.deepEqual(mounted.calls, []);
  await act(async () => {
    mounted.window.dispatchEvent(metaKey(mounted.window, "f"));
    await flushPromises();
  });
  assert.ok(mounted.container.querySelector(".terminal-slot.is-focused"));
  await act(async () => {
    mounted.window.dispatchEvent(metaKey(mounted.window, "e"));
    await flushPromises();
  });
  assert.ok(mounted.container.querySelector(".terminal-slot.is-focused .slot-title-input"));
});

test("a focused page shortcut keeps its destination after a list refresh", async () => {
  const mounted = await mountOverviewShortcutDashboard(["a", "b", "c", "d"]);
  const press = async (key: string) => {
    await act(async () => { mounted.window.dispatchEvent(metaKey(mounted.window, key)); await flushPromises(); });
  };
  await press(".");
  await press("l");
  await press("f");
  assert.equal(mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey, "summit/c");
  await mounted.closeSession("a");
  await press(".");
  assert.equal(mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey, "summit/d");
  await press("f");
  assert.equal(mounted.container.querySelector(".session-list-page-label")?.textContent?.trim(), "2 / 2");
});

test("page shortcuts wrap in overview", async () => {
  const mounted = await mountOverviewShortcutDashboard();
  const pageLabel = () => mounted.container.querySelector(".session-list-page-label")?.textContent?.trim();
  const press = async (key: string) => {
    await act(async () => { mounted.window.dispatchEvent(metaKey(mounted.window, key)); await flushPromises(); });
  };
  assert.equal(pageLabel(), "1 / 2");
  await press(",");
  assert.equal(pageLabel(), "2 / 2");
  await press(".");
  assert.equal(pageLabel(), "1 / 2");
});

test("non-macOS editable shortcut leaves the event and slot menus untouched", async () => {
  const mounted = installDom({ web: true });
  cleanupStack.push(mounted.cleanup);
  let menuOpen = true;
  function Host() {
    useDashboardKeyboard({
      active: true, autoLayout: false, autoDesktopMode: 1,
      closeFocusedSession: async () => {}, closeOpenSlotMenus: () => { menuOpen = false; },
      focusAdjacentSession: () => {}, isEditableShortcutTarget: target => target instanceof mounted.window.HTMLInputElement,
      isTerminalShortcutTarget: () => false, onUsage: () => {}, onPagePrevious: () => {}, onPageNext: () => {},
      onVoice: () => {}, onConversation: () => {}, onShortcutHelp: () => {}, openSessionByShortcutIndex: () => {},
      reconnectFocusedSession: () => {}, renameFocusedSession: () => {}, repairSessions: async () => {},
      setAutoLayout: () => {}, setFocusedKey: () => {}, setLayoutMode: () => {},
      setPendingSlot: () => {}, setShowCreate: () => {}, toggleFocusList: () => {},
    });
    return createElement("input");
  }
  await act(async () => mounted.root.render(createElement(Host)));
  const input = mounted.container.querySelector("input")!;
  input.focus();
  const event = new mounted.window.KeyboardEvent("keydown", { key: "S", code: "KeyS", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
  await act(async () => input.dispatchEvent(event));
  assert.equal(event.defaultPrevented, false);
  assert.equal(menuOpen, true);
});
