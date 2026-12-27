import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import type { ConversationSwitchReason } from "@agent-console/shared/api";
import type { ConversationOwnerLookup } from "../src/ConversationSwitchNotice.tsx";
import type { SessionSlotProps } from "../src/SessionSlot.tsx";
import { sessionAccountView } from "../src/sessionAccounts.ts";
import type { DashboardSession } from "../src/types.ts";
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

async function mount(session: DashboardSession, options: { conversationOwner?: ConversationOwnerLookup; view?: "terminal" | "conversation";
  writeText?: (text: string) => Promise<void> } = {}) {
  const { SessionSlot } = await ssr.loadModule<{ SessionSlot: ComponentType<SessionSlotProps> }>("/src/SessionSlot.tsx");
  const window = new Window({ url: "http://localhost" });
  const previous = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement, Event: globalThis.Event, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  const navigator = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  Object.assign(globalThis, { window, document: window.document, Element: window.Element,
    HTMLElement: window.HTMLElement, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { ...(options.writeText ? { clipboard: { writeText: options.writeText } } : {}) } });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const props = makeSessionSlotProps({ session, options: [session], ...(options.conversationOwner ? { conversationOwner: options.conversationOwner } : {}) });
  await act(async () => root.render(createElement(SessionSlot, options.view === "conversation"
    ? { ...props, view: { ...props.view, sessionListDisplay: "conversation" as const } } : props)));
  const notice = () => container.querySelector('[data-testid="conversation-switch"]');
  return {
    text: () => notice()?.textContent ?? "",
    button: (label: string) => [...notice()?.querySelectorAll("button") ?? []].find(node => node.textContent === label),
    async close() {
      await act(async () => root.unmount());
      Object.assign(globalThis, previous);
      Object.defineProperty(globalThis, "navigator", navigator);
      window.close();
    },
  };
}

/** A session whose switch the list first reported at 00:00:00 and last at `readAt`. */
async function switched(reason: ConversationSwitchReason, readAt: string): Promise<DashboardSession> {
  // The symbol key must come from the module graph that the view loads from.
  const { DASHBOARD_CONVERSATION_SWITCH_SINCE } = await ssr.loadModule<typeof import("../src/types.ts")>("/src/types.ts");
  return { ...makeSession({ conversation_switch: { reason }, activity_observed_at: readAt }), [DASHBOARD_CONVERSATION_SWITCH_SINCE]: "2026-07-06T00:00:00Z" };
}

for (const view of ["terminal", "conversation"] as const) {
  test(`${view}: each reason says that the provider is in another conversation, why, and how to get out`, async () => {
    for (const [reason, explanation] of [
      ["conversation-live-elsewhere", /Another active session holds that conversation\./],
      ["conversation-owner-unknown", /records could not be read/],
      ["conversation-identity-hidden", /did not report the id/],
      ["conversation-rebind-required", /has not followed the switch/],
      ["unknown", /could not follow the switch/],
    ] as const) {
      const h = await mount(await switched(reason, "2026-07-06T00:00:30Z"), { view });
      try {
        assert.match(h.text(), /^The provider is in another conversation than the one this session is bound to\./, reason);
        assert.match(h.text(), explanation, reason);
        assert.match(h.text(), /Resume the previous conversation in the provider, or .*agent-session rebind/, reason);
      } finally { await h.close(); }
    }
  });
}

test("a session without the fields, or with a switch that may still be followed, shows no notice", async () => {
  for (const session of [makeSession(), await switched("conversation-rebind-required", "2026-07-06T00:00:01Z")]) {
    const h = await mount(session);
    try { assert.equal(h.text(), ""); } finally { await h.close(); }
  }
});

test("the owning session is named and opens, and an unlisted one is only named", async () => {
  const opened: string[] = [];
  const session = makeSession({ conversation_switch: { reason: "conversation-live-elsewhere", owner_session_id: "hs-2" } });
  const listed = await mount(session, { conversationOwner: (machine, id) => ({ label: "Other work", open: () => { opened.push(`${machine}/${id}`); } }) });
  try {
    assert.match(listed.text(), /holds that conversation: Other work\./);
    await act(async () => listed.button("Other work")!.click());
    assert.deepEqual(opened, ["summit/hs-2"]);
  } finally { await listed.close(); }
  const unlisted = await mount(session, { conversationOwner: () => undefined });
  try {
    assert.match(unlisted.text(), /holds that conversation: hs-2\./);
    assert.equal(unlisted.button("hs-2"), undefined);
  } finally { await unlisted.close(); }
});

test("a stopped session names Recover as the way out", async () => {
  const h = await mount(makeSession({ status: "stopped", conversation_switch: { reason: "conversation-owner-unknown" } }));
  try {
    assert.match(h.text(), /^Before it stopped, the provider was in another conversation/);
    assert.match(h.text(), /Recover opens the bound conversation\./);
    assert.doesNotMatch(h.text(), /rebind/);
  } finally { await h.close(); }
});

test("a resume that did not open the shown conversation warns and offers its command to copy", async () => {
  const written: string[] = [];
  const open = await mount(makeSession({ conversation_not_opened: { reason: "conversation-rebind-required", open_command: "/resume synthetic-thread" } }),
    { writeText: async text => { written.push(text); } });
  try {
    assert.match(open.text(), /^The session resumed in the conversation it is bound to\./);
    assert.match(open.text(), /was not opened\..*type this in the session: \/resume synthetic-thread/);
    await act(async () => open.button("Copy command")!.click());
    assert.deepEqual(written, ["/resume synthetic-thread"]);
    assert.match(open.text(), /Copied/);
  } finally { await open.close(); }
  const attach = await mount(makeSession({ conversation_not_opened: { reason: "conversation-live-elsewhere", owner_session_id: "hs-2",
    open_command: "agent-session attach hs-2" } }));
  try {
    assert.match(attach.text(), /holds that conversation: hs-2\..*run this on the session's machine: agent-session attach hs-2/);
    await act(async () => attach.button("Copy command")!.click());
    assert.match(attach.text(), /Copy failed/);
  } finally { await attach.close(); }
  const hidden = await mount(makeSession({ conversation_not_opened: { reason: "conversation-identity-hidden" } }));
  try {
    assert.match(hidden.text(), /was not opened\. The provider did not report the id/);
    assert.equal(hidden.button("Copy command"), undefined);
  } finally { await hidden.close(); }
});

test("a queued Claude switch that waits for the conversation says so and stays queued", () => {
  const next = { account: "beta", revision: 3, state: "queued" } as const;
  const view = (blocked: boolean, status = "running") => sessionAccountView(makeSession({ agent: "claude", status,
    conversation_switch: { reason: "conversation-live-elsewhere" }, claude_account: { schema_version: "agent-session.claude-account.v1",
      supported: true, state: "bound", selected_account: "alpha", selection_source: "explicit", revision: 2, applied_runtime_id: "launch-hs-1",
      next: blocked ? { ...next, blocking_reason: "conversation_switch_unfollowed" } : next } }), [{ account: "alpha" }, { account: "beta" }])?.next;
  assert.deepEqual([view(true)?.account, view(true)?.confirmed], ["beta", true]);
  assert.match(view(true)!.copy, /^Queued\. It waits because the provider is in another conversation.*agent-session rebind/);
  assert.match(view(true, "stopped")!.copy, /^Queued\. Before it stopped, .* Recover opens the bound conversation and applies this account\.$/);
  assert.doesNotMatch(view(true, "stopped")!.copy, /rebind/);
  assert.equal(view(false)?.copy, "Queued. It applies when this session next restarts and resumes.");
});
