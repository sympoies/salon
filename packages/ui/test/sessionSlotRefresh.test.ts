import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import type { SessionSlotProps } from "../src/SessionSlot.tsx";
import { assertNoElement } from "./support/domAssert.ts";
import { createBadgeSsrHarness } from "./support/neutralBadges.ts";
import { makeSession, makeSessionSlotProps } from "./support/fixtures.ts";

// #1061: the card's Refresh sits right before Copy and runs the action that matches the visible pane.
function mockPanes(): Plugin {
  return {
    name: "mock-panes",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer?.includes("/src/")) return null;
      if (source.endsWith("TerminalPane.tsx")) return "\0terminal-pane-mock";
      if (source.endsWith("SessionConversationPane.tsx")) return "\0conversation-pane-mock";
      return null;
    },
    load(id) {
      if (id === "\0terminal-pane-mock") return `import React from "react"; export function TerminalPane() { return React.createElement("div", { className: "terminal-pane-mock" }); }`;
      if (id === "\0conversation-pane-mock") return `import React, { useEffect } from "react";
        export function SessionConversationPane({ refreshRef }) {
          useEffect(() => { refreshRef.current = () => { globalThis.__conversationRefreshes = (globalThis.__conversationRefreshes ?? 0) + 1; }; return () => { refreshRef.current = null; }; }, [refreshRef]);
          return React.createElement("section", { className: "conversation-pane-mock" });
        }`;
      return null;
    },
  };
}

const ssr = createBadgeSsrHarness([mockPanes()]);
after(async () => ssr.close());

async function mount(props: Partial<SessionSlotProps>, extra: { sessionListDisplay?: "terminal" | "conversation" }, run: (container: HTMLElement) => Promise<void>) {
  const { SessionSlot } = await ssr.loadModule<{ SessionSlot: ComponentType<SessionSlotProps> }>("/src/SessionSlot.tsx");
  const window = new Window({ url: "http://localhost" });
  const previous = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element, HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event, MouseEvent: globalThis.MouseEvent, KeyboardEvent: globalThis.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, Element: window.Element, HTMLElement: window.HTMLElement, Event: window.Event,
    MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const session = makeSession({ id: "refresh-1", title: "Refresh fixture", attach_command: "agent attach refresh-1" });
  try {
    await act(async () => root.render(createElement(SessionSlot, (() => { const built = makeSessionSlotProps({ session, options: [session], ...props }); return { ...built, view: { ...built.view, ...extra } }; })())));
    await run(container);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    delete (globalThis as { __conversationRefreshes?: number }).__conversationRefreshes;
    window.close();
  }
}

test("a non-focused desktop card shows Refresh before Copy and reconnects the terminal", async () => {
  let reconnects = 0;
  await mount({ focused: false, viewport: { mobile: false }, onReconnect: () => { reconnects += 1; } }, {}, async container => {
    const row = container.querySelector(".slot-session-card-row-one")!;
    const refresh = row.querySelector<HTMLButtonElement>(".slot-refresh");
    assert.ok(refresh, "Refresh is in the first row");
    const copy = row.querySelector(".session-command-copy-button");
    assert.ok(copy, "Copy is in the first row");
    assert.ok(refresh.compareDocumentPosition(copy) & 4, "Refresh comes immediately before Copy");
    assert.equal(refresh.nextElementSibling?.contains(copy), true, "nothing sits between Refresh and Copy");
    assert.match(refresh.getAttribute("aria-label")!, /^Refresh /);
    await act(async () => { refresh.click(); });
    assert.equal(reconnects, 1);
  });
});

test("a conversation tile Refresh runs the conversation refresh, not a terminal reconnect", async () => {
  let reconnects = 0;
  await mount({ focused: false, viewport: { mobile: false }, onReconnect: () => { reconnects += 1; } }, { sessionListDisplay: "conversation" }, async container => {
    const refresh = container.querySelector<HTMLButtonElement>(".slot-session-card-row-one .slot-refresh");
    assert.ok(refresh);
    assert.equal(refresh.getAttribute("aria-label"), "Refresh conversation");
    await act(async () => { refresh.click(); });
    assert.equal((globalThis as { __conversationRefreshes?: number }).__conversationRefreshes, 1);
    assert.equal(reconnects, 0);
  });
});

test("a non-focused phone card still has no Refresh button", async () => {
  await mount({ focused: false, viewport: { mobile: true } }, {}, async container => {
    assertNoElement(container, ".slot-refresh");
  });
});
