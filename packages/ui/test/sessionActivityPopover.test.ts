import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { createElement, type ComponentType } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SessionActivityPopoverProps } from "../src/SessionActivityPopover.tsx";
import type { DisplayDefaults } from "../src/extensions.tsx";
import { assertActiveElement, assertNoElement } from "./support/domAssert.ts";
import { makeSession } from "./support/fixtures.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

const cleanupStack: Array<() => Promise<void>> = [];
const ssr = createUiSsrHarness();

after(async () => ssr.close());

afterEach(async () => {
  while (cleanupStack.length > 0) await cleanupStack.pop()?.();
});

function installDom(): { window: Window; root: Root; container: HTMLElement; cleanup(): Promise<void> } {
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    Event: globalThis.Event,
    navigatorDescriptor: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    KeyboardEvent: window.KeyboardEvent,
    MouseEvent: window.MouseEvent,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  return {
    window,
    root,
    container,
    async cleanup() {
      await act(async () => root.unmount());
      const { navigatorDescriptor, ...globals } = previous;
      Object.assign(globalThis, globals);
      if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
      else delete (globalThis as { navigator?: Navigator }).navigator;
      window.close();
    },
  };
}

function fixture() {
  const nowMs = Date.parse("2026-07-10T12:10:00Z");
  const session = makeSession({
    created_at: "2026-07-10T11:00:00Z",
    activity_observed_at: "2026-07-10T12:10:00Z",
    runtime_started_at: "2026-07-10T11:44:02Z",
    turn_state: {
      schema_version: "agent-session.turn-state.v1",
      phase: "needs_input",
      phase_changed_at: "2026-07-10T12:09:18Z",
      revision: 4,
      source: { kind: "provider_hook", provider: "codex", confidence: "observed" },
      current_turn: {
        started_at: "2026-07-10T12:07:46Z",
        last_progress_at: "2026-07-10T12:09:30Z",
        attention: {
          kind: "clarification",
          requested_at: "2026-07-10T12:09:18Z",
          pending_count: 1,
          certainty: "exact",
        },
      },
    },
  });
  return { session, nowMs };
}

async function renderPopover(input: Partial<SessionActivityPopoverProps> = {}) {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const props = fixture();
  const module = await ssr.loadModule<{
    SessionActivityPopover: ComponentType<SessionActivityPopoverProps>;
  }>("/src/SessionActivityPopover.tsx");
  await act(async () => {
    mounted.root.render(
      createElement(module.SessionActivityPopover, {
        ...props,
        machineReachable: true,
        focused: true,
        terminalStatus: "open",
        ...input,
      }),
    );
  });
  return mounted;
}

for (const [agent, provider] of [["codex", "Codex"], ["claude", "Claude"]]) {
  test(`Activity identities distinguish ${provider} IDs and report exact copy only after success`, async () => {
    const managedId = `managed-${agent}-exact-full-identifier`;
    const providerId = `${agent}-conversation-exact-full-identifier`;
    const mounted = await renderPopover({ session: makeSession({
      id: managedId, agent, provider_resume: { provider: agent, session_id: providerId },
    }) });
    const writes: string[] = [];
    let completeWrite!: () => void;
    const pending = new Promise<void>(resolve => { completeWrite = resolve; });
    Object.defineProperty(mounted.window.navigator, "clipboard", { configurable: true, value: {
      writeText: (text: string) => { writes.push(text); return writes.length === 1 ? pending : Promise.resolve(); },
    } });
    await act(async () => mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
    const managed = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Copy Agent-session ID"]');
    const conversation = mounted.container.querySelector<HTMLButtonElement>(`button[aria-label="Copy ${provider} provider session ID"]`);
    assert.ok(managed && conversation, "both identities have distinct keyboard-accessible buttons");
    assert.equal(managed.textContent, managedId);
    assert.equal(conversation.textContent, providerId);
    await act(async () => managed.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
    assert.deepEqual(writes, [managedId]);
    assert.doesNotMatch(mounted.container.querySelector('[role="dialog"]')?.textContent ?? "", /Copied/);
    assert.equal(managed.getAttribute("aria-disabled"), "true", "pending state remains accessible and focusable");
    await act(async () => managed.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
    assert.deepEqual(writes, [managedId], "pending copy cannot repeat");
    await act(async () => completeWrite());
    assert.match(managed.closest(".session-activity-row")?.textContent ?? "", /Copied/);
    await act(async () => conversation.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
    assert.deepEqual(writes, [managedId, providerId]);
    assert.match(conversation.closest(".session-activity-row")?.textContent ?? "", /Copied/);
    assert.ok(mounted.container.querySelector('[role="dialog"]'), "copy does not dismiss the panel");
  });
}

for (const providerResume of [null, { provider: "claude" }]) {
  test(`Activity identities keep missing provider ID unavailable (${providerResume?.provider ?? "absent"})`, async () => {
    const mounted = await renderPopover({ session: makeSession({ id: "managed-only", provider_resume: providerResume }) });
    await act(async () => mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
    const row = [...mounted.container.querySelectorAll(".session-activity-row")]
      .find(element => element.querySelector(".session-activity-label")?.textContent?.startsWith("Provider session ID"));
    assert.ok(row, "missing identity still has its own field");
    assert.equal(row.querySelector(".session-activity-value")?.textContent, "Unavailable");
    assertNoElement(row, "button", "missing provider identity is not copyable or substituted");
    assert.equal(mounted.container.querySelector('button[aria-label="Copy Agent-session ID"]')?.textContent, "managed-only");
  });
}

test("Activity identities use the existing macOS clipboard writer", async () => {
  const mounted = await renderPopover({ session: makeSession({ id: "native-full-identity" }) });
  const writes: Array<{ command: string; text: string }> = [];
  Object.defineProperty(mounted.window, "__TAURI_INTERNALS__", { configurable: true, value: {
    invoke: async (command: string, args: { text: string }) => { writes.push({ command, text: args.text }); },
  } });
  Object.defineProperty(mounted.window.navigator, "clipboard", { configurable: true, value: {
    writeText: async () => { throw new Error("native fixture must not use browser clipboard"); },
  } });
  await act(async () => mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!
    .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  const button = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Copy Agent-session ID"]');
  assert.ok(button);
  await act(async () => button.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  assert.deepEqual(writes, [{ command: "write_macos_clipboard_text", text: "native-full-identity" }]);
  assert.match(button.closest(".session-activity-row")?.textContent ?? "", /Copied/);
});

test("Activity identities keep a preview open when fallback copy moves focus outside", async () => {
  const mounted = await renderPopover({ session: makeSession({ id: "fallback-full-identity" }) });
  const writes: string[] = [];
  Object.defineProperty(mounted.window.navigator, "clipboard", { configurable: true, value: undefined });
  Object.defineProperty(mounted.window.document, "execCommand", { configurable: true, value: () => {
    const textarea = mounted.window.document.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.focus();
    writes.push(textarea.value);
    return true;
  } });
  const popupRoot = mounted.container.querySelector<HTMLElement>(".session-activity-root")!;
  await act(async () => {
    popupRoot.dispatchEvent(new mounted.window.MouseEvent("mouseover", { bubbles: true }));
    await new Promise(resolve => mounted.window.setTimeout(resolve, 300));
  });
  assert.ok(mounted.container.querySelector('[role="tooltip"]'));
  const button = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Copy Agent-session ID"]');
  assert.ok(button);
  await act(async () => button.focus());
  await act(async () => button.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  await act(async () => { await new Promise(resolve => mounted.window.setTimeout(resolve, 150)); });
  assert.deepEqual(writes, ["fallback-full-identity"]);
  assert.ok(mounted.container.querySelector('[role="dialog"]'), "copy pins the preview despite temporary fallback focus");
  assert.match(mounted.container.textContent ?? "", /Copied/);
});

test("Activity identities retain the exact selectable value after clipboard rejection", async () => {
  const mounted = await renderPopover({ session: makeSession({ id: "copy-rejected-full-id" }) });
  Object.defineProperty(mounted.window.navigator, "clipboard", { configurable: true, value: {
    writeText: async () => { throw new Error("fixture clipboard denied"); },
  } });
  await act(async () => mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!
    .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  const button = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Copy Agent-session ID"]');
  assert.ok(button);
  await act(async () => button.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  assert.equal(button.textContent, "copy-rejected-full-id");
  assert.equal(button.disabled, false);
  assert.match(button.closest(".session-activity-row")?.textContent ?? "", /Copy failed/);
  assert.doesNotMatch(button.closest(".session-activity-row")?.textContent ?? "", /Copied/);
  assert.ok(mounted.container.querySelector('[role="dialog"]'));
});

const parentRef = { machine: "maple", session_id: "parent-1", session_created_at: "2026-07-10T10:00:00Z" };
const openerRef = { machine: "summit", session_id: "opener-1", session_created_at: "2026-07-10T09:00:00Z" };

/** Opens the panel on a child session while the session-info endpoint gives `answer`. */
async function openLineagePanel(answer: () => Promise<Response>, input: Partial<SessionActivityPopoverProps> = {}) {
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (request: unknown) => { requests.push(String(request)); return answer(); }) as typeof fetch;
  cleanupStack.push(async () => { globalThis.fetch = realFetch; });
  const mounted = await renderPopover({ session: makeSession({ id: "child-1", created_at: "2026-07-10T11:00:00Z" }), ...input });
  assert.deepEqual(requests, [], "a closed panel requests nothing");
  await act(async () => {
    mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  const identifiers = mounted.container.querySelector(".session-activity-group")!;
  const rows = [...identifiers.querySelectorAll(".session-activity-row")].map(row => [
    row.querySelector(".session-activity-label")?.textContent, row.querySelector(".session-activity-value")?.textContent,
  ]);
  return { mounted, requests, rows };
}
const infoReply = (data: object) => async () => new Response(JSON.stringify({ ok: true, data }), { status: 200 });
const todaysRows = [["Agent-session ID", "child-1"], ["Provider session ID (Codex)", "Unavailable"]];

test("the panel links the parent of exactly this session creation and explains a derived badge", async () => {
  const opened: unknown[] = [];
  const { mounted, requests, rows } = await openLineagePanel(infoReply({ parent: parentRef, badge_source: { kind: "parent", depth: 2 } }),
    { sessionOpener: ref => () => opened.push(ref) });
  assert.deepEqual(requests, ["/api/sessions/summit/child-1/info?created_at=2026-07-10T11%3A00%3A00Z"]);
  assert.deepEqual(rows, [...todaysRows, ["Parent", "parent-1"], ["Badge source", "Derived from parent (depth 2)"]]);
  const link = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Open parent session parent-1"]');
  assert.ok(link);
  await act(async () => link.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  assert.deepEqual(opened, [parentRef]);
  assertNoElement(mounted.container, ".session-activity-popover", "following the link closes the panel");
});

test("the panel links a separate opener and names an explicit role", async () => {
  const opened: unknown[] = [];
  const { mounted, rows } = await openLineagePanel(
    infoReply({ parent: parentRef, opener: openerRef, badge_source: { kind: "role", role: "ops" } }),
    { sessionOpener: ref => () => opened.push(ref) });
  assert.deepEqual(rows, [...todaysRows, ["Parent", "parent-1"], ["Opener", "opener-1"], ["Badge source", "Explicit role (ops)"]]);
  await act(async () => mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Open opener session opener-1"]')!
    .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  assert.deepEqual(opened, [openerRef]);
});

test("a parent the console cannot open is named without a dead link", async () => {
  const { mounted, rows } = await openLineagePanel(infoReply({ parent: parentRef, badge_source: null }), { sessionOpener: () => undefined });
  assert.deepEqual(rows, [...todaysRows, ["Parent", "parent-1"]]);
  assertNoElement(mounted.container, 'button[aria-label^="Open parent session"]');
});

for (const [name, answer] of [
  ["no parent, opener or badge", infoReply({ parent: null, badge_source: null })],
  ["a hidden parent behind a derived badge", infoReply({ parent: null, badge_source: { kind: "parent", depth: 1 } })],
  ["a refused request", async () => new Response(JSON.stringify({ ok: false, error: { message: "session not found" } }), { status: 404 })],
  ["an unreachable server", async () => { throw new TypeError("fixture offline"); }],
] as const) {
  test(`the panel keeps today's rows for ${name}`, async () => {
    const { requests, rows } = await openLineagePanel(answer);
    assert.equal(requests.length, 1);
    assert.deepEqual(rows, todaysRows);
  });
}

for (const machineReachable of [true, false]) {
  test(`missing timing keeps a placeholder beside the activity icon (reachable=${machineReachable})`, async () => {
    const mounted = await renderPopover({
      session: makeSession({ status: "stopped", created_at: undefined, updated_at: undefined,
        runtime_started_at: undefined, last_terminal_activity_at: undefined, activity_observed_at: undefined, turn_state: null }),
      machineReachable, focused: false,
    });
    const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!;
    assert.equal(trigger.querySelector(".session-activity-text")?.textContent, "—");
    assert.ok(trigger.querySelector(".session-activity-marker"), "state icon remains identifiable");
    assert.ok(trigger.getAttribute("aria-label")?.startsWith("Session activity:"), "details remain accessible");
  });
}

test("Working header keeps continuous phase age while current turn details advance", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const module = await ssr.loadModule<{ SessionActivityPopover: ComponentType<SessionActivityPopoverProps> }>("/src/SessionActivityPopover.tsx");
  const { nowMs } = fixture();
  for (const age of [180, 90, 53]) {
    await act(async () => mounted.root.render(createElement(module.SessionActivityPopover, {
      session: makeSession({ turn_state: {
        schema_version: "agent-session.turn-state.v1", phase: "working", phase_changed_at: "2026-07-10T11:27:00Z", revision: age,
        source: { kind: "provider_hook", provider: "codex", confidence: "observed" },
        semantic_event: { kind: "turn_started", observed_at: new Date(nowMs - age * 1000).toISOString() },
        current_turn: { started_at: new Date(nowMs - age * 1000).toISOString() },
      } }), nowMs, machineReachable: true, focused: false,
    })));
    const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!;
    assert.equal(trigger.querySelector(".session-activity-text")?.textContent, "43m");
    assert.equal(trigger.getAttribute("aria-label"), "Session activity: Working 43m");
    if (trigger.getAttribute("aria-expanded") !== "true") {
      await act(async () => trigger.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
    }
    const row = [...mounted.container.querySelectorAll(".session-activity-row")].find(el => el.querySelector(".session-activity-label")?.textContent === "Current turn");
    assert.ok(row?.querySelector(".session-activity-value")?.textContent?.endsWith(age === 180 ? "3m ago" : age === 90 ? "1m 30s ago" : "53s ago"));
  }
});

test("failed waiting turns render the card status chip as Attention", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const module = await ssr.loadModule<{ SessionActivityPopover: ComponentType<SessionActivityPopoverProps> }>("/src/SessionActivityPopover.tsx");
  const session = makeSession({ status: "running", turn_state: {
    schema_version: "agent-session.turn-state.v1", phase: "waiting", phase_changed_at: "2026-07-10T12:09:18Z", revision: 5,
    source: { kind: "provider_hook", provider: "codex", confidence: "observed" },
    last_turn: { started_at: "2026-07-10T12:07:46Z", completed_at: "2026-07-10T12:09:18Z", outcome: "failed" },
  } });
  await act(async () => mounted.root.render(createElement(module.SessionActivityPopover, {
    session, nowMs: Date.parse("2026-07-10T12:10:00Z"), machineReachable: true, focused: false,
  })));
  const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!;
  assert.ok(trigger.classList.contains("card-state-blocked"));
  assert.equal(trigger.getAttribute("aria-label"), "Session activity: Blocked: provider failed");
});

// #937: a usage-limit failure read as "Waiting" in the details; the current state names the failure.
test("failed turn details read Failed, with the daemon's failure kind when sent", async () => {
  const module = await ssr.loadModule<{ SessionActivityPopover: ComponentType<SessionActivityPopoverProps> }>("/src/SessionActivityPopover.tsx");
  for (const [kind, state, aria] of [
    [undefined, "Failed 42s", "Session activity: Blocked: provider failed"],
    ["authentication", "Failed (sign-in required) 42s", "Session activity: Blocked: provider failed (sign-in required)"],
  ] as const) {
    const mounted = installDom();
    cleanupStack.push(mounted.cleanup);
    const session = makeSession({ status: "running", turn_state: {
      schema_version: "agent-session.turn-state.v1", phase: "waiting", phase_changed_at: "2026-07-10T12:09:18Z", revision: 5,
      source: { kind: "provider_hook", provider: "codex", confidence: "authoritative" },
      last_turn: { started_at: "2026-07-10T12:07:46Z", completed_at: "2026-07-10T12:09:18Z", outcome: "failed", ...(kind ? { provider_failure_kind: kind } : {}) },
    } });
    await act(async () => mounted.root.render(createElement(module.SessionActivityPopover, {
      session, nowMs: Date.parse("2026-07-10T12:10:00Z"), machineReachable: true, focused: false,
    })));
    const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!;
    assert.equal(trigger.getAttribute("aria-label"), aria);
    await act(async () => trigger.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
    const row = [...mounted.container.querySelectorAll(".session-activity-row")].find(el => el.querySelector(".session-activity-label")?.textContent === "Current state");
    assert.equal(row?.querySelector(".session-activity-value")?.textContent, state);
  }
});

test("activity trigger pins metadata-only details and dismisses with Escape", async () => {
  const mounted = await renderPopover();
  const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger");
  assert.ok(trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(
    trigger.getAttribute("aria-label"),
    "Session activity: Needs input: clarification requested; Working 2m 14s; input requested 42s; 1 pending",
  );
  assert.equal(
    trigger.querySelector(".session-activity-text")?.textContent,
    "0m",
    "a pending request is timed from the request (42s), not the turn start (#873)",
  );
  assertNoElement(mounted.container, ".session-activity-attention", "card row contains only icon and time");

  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  const dialog = mounted.container.querySelector('[role="dialog"]');
  assert.ok(dialog);
  assertActiveElement(mounted.window, dialog);
  assert.match(dialog.textContent ?? "", /Working 2m 14s/);
  assert.match(dialog.textContent ?? "", /Input requested 42s/);
  assert.match(dialog.textContent ?? "", /Observed/);
  assert.match(dialog.textContent ?? "", /Clarification/);
  assert.doesNotMatch(dialog.textContent ?? "", /prompt|assistant|tool input|tool output/i);

  await act(async () => {
    mounted.window.document.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  assertNoElement(mounted.container, '[role="dialog"]');
  assertActiveElement(mounted.window, trigger);
});

test("the details read the live model display defaults and append a detail when there is one", async () => {
  const { UiExtensionsProvider, createUiExtensionRegistry } = await ssr.loadModule<
    typeof import("../src/extensions.tsx")
  >("/src/extensions.tsx");
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const props = fixture();
  const session = { ...props.session, model: "gpt-example" };
  const module = await ssr.loadModule<{
    SessionActivityPopover: ComponentType<SessionActivityPopoverProps>;
  }>("/src/SessionActivityPopover.tsx");
  let defaults: DisplayDefaults = { models: { "gpt-example": { label: "Example GPT", detail: "Serves the example model" } } };
  const listeners = new Set<() => void>();
  const registry = createUiExtensionRegistry([{ id: "models", displayDefaults: {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    snapshot: () => defaults,
  } }]);
  await act(async () => {
    mounted.root.render(createElement(UiExtensionsProvider, { registry }, createElement(module.SessionActivityPopover, {
      ...props,
      session,
      machineReachable: true,
      focused: true,
      terminalStatus: "open",
    })));
  });
  await act(async () => mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!
    .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  const modelRow = () => [...mounted.container.querySelectorAll(".session-activity-row")]
    .find(row => row.querySelector(".session-activity-label")?.textContent === "Model")
    ?.querySelector(".session-activity-value")?.textContent;

  assert.equal(modelRow(), "Example GPT · Serves the example model", "the popover names the model through its own source");

  const publish = async (next: DisplayDefaults) => {
    defaults = next;
    await act(async () => { for (const listener of [...listeners]) listener(); });
  };

  await publish({ models: { "gpt-example": { label: "Example GPT" } } });
  assert.equal(modelRow(), "Example GPT", "an entry without a detail adds no second line");

  await publish({});
  assert.equal(modelRow(), "gpt-example", "a model with no entry keeps its id");
});

test("exact clear removes attention and starts the new Working phase timer", async () => {
  const mounted = await renderPopover();
  const module = await ssr.loadModule<{
    SessionActivityPopover: ComponentType<SessionActivityPopoverProps>;
  }>("/src/SessionActivityPopover.tsx");
  const { session, nowMs } = fixture();
  const cleared = {
    ...session,
    turn_state: {
      ...session.turn_state,
      phase: "working",
      phase_changed_at: "2026-07-10T12:09:31Z",
      current_turn: {
        started_at: "2026-07-10T12:07:46Z",
        last_progress_at: "2026-07-10T12:09:31Z",
      },
    },
  };
  await act(async () => {
    mounted.root.render(
      createElement(module.SessionActivityPopover, {
        session: cleared,
        nowMs,
        machineReachable: true,
        focused: true,
        terminalStatus: "open",
      }),
    );
  });

  const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger");
  assert.ok(trigger);
  assert.match(trigger.className, /activity-working/);
  assert.equal(trigger.getAttribute("aria-label"), "Session activity: Working 29s");
  assertNoElement(mounted.container, ".session-activity-attention");
  assert.equal(
    trigger.querySelector(".session-activity-text")?.textContent,
    "0m",
  );
});

test("dismissing the attention pill hides it until a new attention arrives", async () => {
  const mounted = await renderPopover();
  const module = await ssr.loadModule<{
    SessionActivityPopover: ComponentType<SessionActivityPopoverProps>;
  }>("/src/SessionActivityPopover.tsx");
  const { session, nowMs } = fixture();

  await act(async () => {
    mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!.dispatchEvent(new mounted.window.MouseEvent("click", {bubbles:true}));
  });
  const dismiss = mounted.container.querySelector<HTMLButtonElement>(".session-activity-attention-dismiss");
  assert.ok(dismiss, "the attention pill exposes a dismiss control");
  assert.match(dismiss.getAttribute("aria-label") ?? "", /dismiss/i);

  await act(async () => {
    dismiss.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  assertNoElement(mounted.container, ".session-activity-attention", "clicking dismiss suppresses the pill");
  const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger");
  assert.ok(trigger);
  assert.equal(trigger.querySelector(".session-activity-text")?.textContent, "0m");
  assert.doesNotMatch(trigger.textContent ?? "", /Input requested/);

  // A new attention (different requested_at + pending_count) must reappear so a
  // fresh input request is never silently muted by the stale dismissal.
  const renewed = {
    ...session,
    turn_state: {
      ...session.turn_state,
      current_turn: {
        ...session.turn_state.current_turn,
        last_progress_at: "2026-07-10T12:09:50Z",
        attention: {
          kind: "clarification",
          requested_at: "2026-07-10T12:09:45Z",
          pending_count: 4,
          certainty: "exact",
        },
      },
    },
  };
  await act(async () => {
    mounted.root.render(
      createElement(module.SessionActivityPopover, {
        session: renewed,
        nowMs,
        machineReachable: true,
        focused: true,
        terminalStatus: "open",
      }),
    );
  });
  const restored = mounted.container.querySelector(".session-activity-attention");
  assert.ok(restored, "a new attention fingerprint restores the pill");
  assert.match(restored.textContent ?? "", /Input requested/);
});

test("focusing a completed session acknowledges only that completion on this device", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const module = await ssr.loadModule<{
    SessionActivityPopover: ComponentType<SessionActivityPopoverProps>;
  }>("/src/SessionActivityPopover.tsx");
  const nowMs = Date.parse("2026-07-10T12:10:00Z");
  const completed = makeSession({
    machine: "summit",
    id: "completed-1",
    activity_observed_at: "2026-07-10T12:10:00Z",
    session_incarnation: "incarnation-a",
    turn_state: {
      schema_version: "agent-session.turn-state.v1",
      phase: "waiting",
      phase_changed_at: "2026-07-10T12:09:00Z",
      revision: 8,
      source: { kind: "provider_hook", provider: "codex", confidence: "authoritative" },
      last_turn: {
        provider_turn_id: "turn-8",
        completed_at: "2026-07-10T12:09:00Z",
        outcome: "completed",
      },
    },
  });

  await act(async () => {
    mounted.root.render(createElement(module.SessionActivityPopover, {
      session: completed,
      machineReachable: true,
      focused: true,
      nowMs,
    }));
  });
  assert.equal(
    mounted.container.querySelector(".session-activity-trigger")?.textContent?.trim(),
    "1m",
  );
  assert.match(
    mounted.window.localStorage.getItem("agent-console.activity-acknowledgements.v1") ?? "",
    /completed-1/,
  );

  await act(async () => {
    mounted.root.render(createElement(module.SessionActivityPopover, {
      session: {
        ...completed,
        turn_state: {
          ...completed.turn_state,
          revision: 9,
          last_turn: {
            provider_turn_id: "turn-9",
            completed_at: "2026-07-10T12:09:50Z",
            outcome: "completed",
          },
        },
      },
      machineReachable: true,
      focused: false,
      nowMs,
    }));
  });
  assert.equal(
    mounted.container.querySelector(".session-activity-trigger")?.textContent?.trim(),
    "0m",
  );
  assert.match(
    mounted.container.querySelector(".session-activity-trigger")?.getAttribute("aria-label") ?? "",
    /Done 10s/,
  );
  assert.equal(mounted.container.querySelector(".session-activity-trigger")?.classList.contains("has-ripple"), false, "a fresh check must be static");
});

function completedSession(id: string, title: string) {
  return makeSession({
    machine: "summit", id, title, session_incarnation: `incarnation-${id}`,
    turn_state: {
      schema_version: "agent-session.turn-state.v1", phase: "waiting", phase_changed_at: "2026-07-10T12:09:00Z", revision: 8,
      source: { kind: "provider_hook", provider: "codex", confidence: "authoritative" },
      last_turn: { provider_turn_id: `turn-${id}`, completed_at: "2026-07-10T12:09:00Z", outcome: "completed" },
    },
  });
}

test("selecting a pane acknowledges only that pane's completion, in its header and in the page rail", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const module = await ssr.loadModule<{
    SessionActivityPopover: ComponentType<SessionActivityPopoverProps>;
    SessionActivityIndicator: ComponentType<Pick<SessionActivityPopoverProps, "session" | "machineReachable" | "clockActive">>;
  }>("/src/SessionActivityPopover.tsx");
  const one = completedSession("pane-one", "Pane one");
  const two = completedSession("pane-two", "Pane two");
  const render = async (selectedId: string | null) => act(async () => {
    const pane = (session: typeof one) => createElement(module.SessionActivityPopover, {
      key: session.id, session, machineReachable: true, focused: false, selected: session.id === selectedId, nowMs: Date.parse("2026-07-10T12:10:00Z"),
    });
    const rail = (session: typeof one) => createElement(module.SessionActivityIndicator, {
      key: `rail-${session.id}`, session, machineReachable: true, clockActive: false,
    });
    mounted.root.render(createElement("div", null, pane(one), pane(two), rail(one), rail(two)));
  });
  const states = () => [
    ...mounted.container.querySelectorAll(".session-activity-trigger, .session-activity-fixed"),
  ].map((element) => /Done/.test(element.getAttribute("aria-label") ?? "") ? "Done" : "Waiting");

  await render(null);
  assert.deepEqual(states(), ["Done", "Done", "Done", "Done"], "no selected pane acknowledges nothing");
  await render("pane-one");
  assert.deepEqual(states(), ["Waiting", "Done", "Waiting", "Done"]);
  await render("pane-two");
  assert.deepEqual(states(), ["Waiting", "Waiting", "Waiting", "Waiting"]);
});

test("a completion arriving while the pane is selected is acknowledged on arrival", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const module = await ssr.loadModule<{ SessionActivityPopover: ComponentType<SessionActivityPopoverProps> }>("/src/SessionActivityPopover.tsx");
  const running = makeSession({ machine: "summit", id: "arrives", session_incarnation: "incarnation-arrives" });
  const completed = completedSession("arrives", "Arrives");
  const render = (session: typeof running) => act(async () => {
    mounted.root.render(createElement(module.SessionActivityPopover, {
      session, machineReachable: true, focused: false, selected: true, nowMs: Date.parse("2026-07-10T12:10:00Z"),
    }));
  });
  await render(running);
  await render(completed);
  assert.doesNotMatch(mounted.container.querySelector(".session-activity-trigger")?.getAttribute("aria-label") ?? "", /Done/);
});

test("the page rail check is its own button that acknowledges one session without selecting the page", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const module = await ssr.loadModule<{ SessionPageIndex: ComponentType<any> }>("/src/SessionPageIndex.tsx");
  const one = completedSession("rail-one", "Rail one");
  const two = completedSession("rail-two", "Rail two");
  const working = makeSession({
    machine: "summit", id: "rail-working", title: "Rail working", session_incarnation: "incarnation-rail-working",
    turn_state: {
      schema_version: "agent-session.turn-state.v1", phase: "working", phase_changed_at: "2026-07-10T12:09:00Z", revision: 2,
      source: { kind: "provider_hook", provider: "codex", confidence: "authoritative" },
    },
  });
  const entry = (session: typeof one) => ({ key: `summit/${session.id}`, session, label: session.title, agent: "codex", repo: "" });
  const selected: number[] = [];
  await act(async () => {
    mounted.root.render(createElement(module.SessionPageIndex, {
      pages: [{ page: 1, sessions: [entry(one), entry(two), entry(working)] }], currentPage: 2, variant: "rail", machineColors: {},
      onSelect: (page: number) => selected.push(page),
    }));
  });
  const acks = () => [...mounted.container.querySelectorAll("button.session-activity-ack")];
  assert.deepEqual(acks().map((button) => button.getAttribute("aria-label")), ["Mark Rail one as seen", "Mark Rail two as seen"]);
  assert.equal(mounted.container.querySelectorAll("button button, [role=button] button, button [role=button]").length, 0, "no nested interactive elements");
  assert.ok(mounted.container.querySelector("button.session-page-index-hit"), "the page button is a sibling of the check buttons");

  await act(async () => { (acks()[0] as HTMLElement).click(); });
  assert.deepEqual(selected, [], "acknowledging does not change the page");
  assert.deepEqual(acks().map((button) => button.getAttribute("aria-label")), ["Mark Rail two as seen"], "only the clicked row is acknowledged");
  assert.equal(mounted.container.querySelectorAll(".session-page-index-session [aria-label*='Waiting']").length, 1);

  await act(async () => { (mounted.container.querySelector(".session-page-index-session") as HTMLElement).click(); });
  assert.deepEqual(selected, [1], "a row click still selects the page");
});

test("acknowledged Waiting is a hollow ring distinct from the working dot and the unknown ring", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const module = await ssr.loadModule<{ CardStatusIcon: ComponentType<{ state: string }> }>("/src/CardStatusIcon.tsx");
  const icon = (state: string) => renderToStaticMarkup(createElement(module.CardStatusIcon, { state }));
  assert.match(icon("working"), /<circle[^>]*fill="currentColor"/);
  assert.doesNotMatch(icon("waiting"), /fill="currentColor"|stroke-dasharray/);
  assert.match(icon("waiting"), /<circle/);
  assert.match(icon("unknown"), /stroke-dasharray/);
  assert.match(icon("completed"), /<path d="m5 12 5 5L20 7"/);
});

test("a failed device-local acknowledgement write does not hide Done", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const module = await ssr.loadModule<{
    SessionActivityPopover: ComponentType<SessionActivityPopoverProps>;
  }>("/src/SessionActivityPopover.tsx");
  const completed = makeSession({
    machine: "summit",
    id: "storage-failure",
    session_incarnation: "incarnation-storage-failure",
    turn_state: {
      schema_version: "agent-session.turn-state.v1",
      phase: "waiting",
      phase_changed_at: "2026-07-10T12:09:00Z",
      revision: 8,
      source: { kind: "provider_hook", provider: "codex", confidence: "authoritative" },
      last_turn: {
        provider_turn_id: "turn-storage-failure",
        completed_at: "2026-07-10T12:09:00Z",
        outcome: "completed",
      },
    },
  });
  Object.defineProperty(mounted.window.localStorage, "setItem", {
    configurable: true,
    value: () => {
      throw new Error("storage unavailable");
    },
  });

  await act(async () => {
    mounted.root.render(createElement(module.SessionActivityPopover, {
      session: completed,
      machineReachable: true,
      focused: true,
      nowMs: Date.parse("2026-07-10T12:10:00Z"),
    }));
  });

  assert.match(
    mounted.container.querySelector(".session-activity-trigger")?.getAttribute("aria-label") ?? "",
    /Done 1m/,
  );
});

test("mixed activity CSS keeps non-color cues and honors reduced motion", async () => {
  const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.session-activity-attention\s*\{[\s\S]*?border:\s*1px solid var\(--warn\)/);
  assert.match(css, /\.session-activity-attention-mark[\s\S]*?font-weight:\s*var\(--weight-heavy\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.card-state-working \.card-status-icon\s*\{\s*animation: none/);
  assert.match(css, /\.terminal-slot\s*\{[^}]*container-type:\s*inline-size[^}]*container-name:\s*terminal-slot/);
  assert.match(
    css,
    /@container terminal-slot \(max-width: 420px\)\s*\{\s*\.session-activity-attention-copy\s*\{[^}]*display:\s*none/,
  );
  assert.match(css, /\.session-workspace\.mobile \.session-activity-attention-copy[\s\S]*?display:\s*none/);
});

test("keyboard focus opens an associated tooltip and blur closes it", async () => {
  const mounted = await renderPopover();
  const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger");
  assert.ok(trigger);
  assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");

  await act(async () => {
    trigger.focus();
    await new Promise((resolve) => mounted.window.setTimeout(resolve, 300));
  });
  const tooltip = mounted.container.querySelector<HTMLElement>('[role="tooltip"]');
  assert.ok(tooltip);
  assert.equal(trigger.getAttribute("aria-describedby"), tooltip.id);

  const outside = mounted.window.document.createElement("button");
  mounted.window.document.body.append(outside);
  await act(async () => {
    outside.focus();
    await new Promise((resolve) => mounted.window.setTimeout(resolve, 150));
  });
  assertNoElement(mounted.container, '[role="tooltip"]');
});

test("hover preview is delayed while click-pinned content survives pointer leave and closes outside", async () => {
  const mounted = await renderPopover();
  const root = mounted.container.querySelector<HTMLElement>(".session-activity-root");
  const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger");
  assert.ok(root && trigger);

  await act(async () => {
    root.dispatchEvent(new mounted.window.MouseEvent("mouseover", { bubbles: true }));
    await new Promise((resolve) => mounted.window.setTimeout(resolve, 300));
  });
  assert.ok(mounted.container.querySelector('[role="tooltip"]'));

  await act(async () => {
    trigger.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  assert.ok(mounted.container.querySelector('[role="dialog"]'));
  await act(async () => {
    root.dispatchEvent(new mounted.window.MouseEvent("mouseout", { bubbles: true }));
    await new Promise((resolve) => mounted.window.setTimeout(resolve, 150));
  });
  assert.ok(mounted.container.querySelector('[role="dialog"]'));

  const outside = mounted.window.document.createElement("button");
  mounted.window.document.body.append(outside);
  await act(async () => {
    outside.dispatchEvent(new mounted.window.Event("pointerdown", { bubbles: true, cancelable: true }));
  });
  assertNoElement(mounted.container, '[role="dialog"]');
});

test("desktop popovers stay inside the viewport and recompute after resize", async () => {
  const mounted = await renderPopover();
  let left = -110;
  let position = "absolute";
  const originalRect = mounted.window.HTMLElement.prototype.getBoundingClientRect;
  const originalComputedStyle = mounted.window.getComputedStyle.bind(mounted.window);
  mounted.window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList.contains("session-activity-popover")) {
      return { left, right: left + 360, width: 360, top: 50, bottom: 300, height: 250, x: left, y: 50, toJSON() {} };
    }
    return originalRect.call(this);
  };
  mounted.window.getComputedStyle = ((element: Element) => {
    const style = originalComputedStyle(element);
    if (element.classList.contains("session-activity-popover")) {
      // happy-dom 21 makes computed style declarations read-only, so return a
      // view that overrides position instead of mutating the declaration.
      return new Proxy(style, {
        get: (target, property) => (property === "position" ? position : Reflect.get(target, property)),
      });
    }
    return style;
  }) as typeof mounted.window.getComputedStyle;
  const trigger = mounted.container.querySelector(".session-activity-trigger")!;
  await act(async () => {
    trigger.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true }));
  });
  const popover = mounted.container.querySelector<HTMLElement>(".session-activity-popover")!;
  assert.equal(popover.style.transform, "translateX(118px)");
  left = mounted.window.innerWidth - 200;
  await act(async () => mounted.window.dispatchEvent(new mounted.window.Event("resize")));
  assert.equal(popover.style.transform, "translateX(-168px)");
  left = 100;
  await act(async () => mounted.window.dispatchEvent(new mounted.window.Event("resize")));
  assert.equal(popover.style.transform, "");
  position = "fixed";
  left = -110;
  await act(async () => mounted.window.dispatchEvent(new mounted.window.Event("resize")));
  assert.equal(popover.style.transform, "", "mobile bottom sheets keep their safe-area positioning");
});

test("a completion uses daemon time despite client skew", async () => {
  const { nowMs } = fixture();
  const { withDashboardActivityObservation } = await ssr.loadModule<typeof import("../src/dashboardSessions.ts")>("/src/dashboardSessions.ts");
  const session = withDashboardActivityObservation(makeSession({ turn_state: {
    schema_version: "agent-session.turn-state.v1", phase: "waiting", revision: 1,
    phase_changed_at: "2026-07-10T12:08:00Z",
    source: { kind: "provider_hook", provider: "codex", confidence: "observed" },
    last_turn: { completed_at: "2026-07-10T12:09:50Z", outcome: "completed" },
  } }), { daemonObservedAt: new Date(nowMs).toISOString(), receivedMonotonicMs: 0, transport: "stream" });
  const mounted = await renderPopover({ session, nowMs: nowMs + 3600_000, monotonicNowMs: 0, focused: false });
  const trigger = mounted.container.querySelector(".session-activity-trigger")!;
  assert.ok(trigger.querySelector(".card-status-icon path"));

  assert.equal(trigger.querySelector(".session-activity-text")?.textContent, "0m");
});

test("stale observations and prompt failures take precedence over Not responding", async () => {
  const { nowMs } = fixture();
  const { withDashboardActivityObservation } = await ssr.loadModule<typeof import("../src/dashboardSessions.ts")>("/src/dashboardSessions.ts");
  const { notePromptDelivery } = await ssr.loadModule<typeof import("../src/promptDelivery.ts")>("/src/promptDelivery.ts");
  const session = withDashboardActivityObservation(makeSession({ id: "expired", turn_state: {
    schema_version: "agent-session.turn-state.v1", phase: "unresponsive", revision: 1,
    phase_changed_at: "2026-07-10T12:08:00Z",
    source: { kind: "provider_hook", provider: "codex", confidence: "observed" },
  } }), { daemonObservedAt: new Date(nowMs).toISOString(), receivedMonotonicMs: 1000, transport: "poll" });
  const module = await ssr.loadModule<typeof import("../src/SessionActivityPopover.tsx")>("/src/SessionActivityPopover.tsx");
  const props = { session, nowMs: Date.now() + 150_000, machineReachable: true, focused: false };
  const mounted = await renderPopover({ ...props, monotonicNowMs: 1000 });
  const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!;
  assert.equal(trigger.querySelector(".session-activity-text")?.textContent, "Not responding");
  await act(async () => mounted.root.render(createElement(module.SessionActivityPopover, {
    ...props, monotonicNowMs: 61_000,
  })));
  assert.match(trigger.title, /observation expired/);
  assert.match(trigger.getAttribute("aria-label") ?? "", /Not responding/);
  assert.ok(trigger.classList.contains("card-state-unknown"));
  assert.equal(trigger.classList.contains("activity-unresponsive"), false);
  assert.equal(trigger.querySelector(".session-activity-text")?.textContent, "1m");
  const args = [session.machine, session.id, session.session_incarnation] as const;
  try {
    await act(async () => notePromptDelivery(...args, { ok: false }));
    assert.match(trigger.title, /prompt was not sent/);
    assert.equal(trigger.querySelector(".session-activity-text")?.textContent, "2m");
  } finally {
    await act(async () => notePromptDelivery(...args, { ok: true }));
  }
});

test("page indexes follow a card dismissal, including a picker opened afterwards", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const { SessionActivityPopover } = await ssr.loadModule<typeof import("../src/SessionActivityPopover.tsx")>("/src/SessionActivityPopover.tsx");
  const { SessionPageIndex } = await ssr.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
  const { session, nowMs } = fixture();
  const originalNow = Date.now;
  Date.now = () => nowMs;
  cleanupStack.push(async () => { Date.now = originalNow; });
  const active = { ...session, turn_state: { ...session.turn_state, phase_changed_at: "2026-07-10T12:08:00Z" } };
  const render = async (open: boolean, current = active) => {
    const pages = [{ page: 1, sessions: [current, { ...active, id: "other" }].map(item => ({
      session: item, key: item.id, agent: item.agent, label: item.id, repo: "workspace",
    })) }];
    await act(async () => mounted.root.render(createElement("div", null,
      createElement(SessionActivityPopover, { session: current, focused: false, machineReachable: true }),
      ...(["rail", "menu"] as const).slice(0, open ? 2 : 1).map(variant =>
        createElement(SessionPageIndex, { key: variant, pages, currentPage: 1, machineColors: {}, variant, onSelect() {} })))));
  };
  await render(false);
  const states = () => [...mounted.container.querySelectorAll(".session-activity-trigger")].map(pill =>
    [pill.classList.contains("activity-working"), pill.textContent]);
  assert.deepEqual(states(), [[false, "0m"], [false, "0m"], [false, "0m"]]);
  await act(async () => mounted.container.querySelector<HTMLButtonElement>(".session-activity-trigger")!.click());
  await act(async () => mounted.container.querySelector<HTMLButtonElement>(".session-activity-attention-dismiss")!.click());
  assert.deepEqual(states(), [[true, "2m"], [true, "2m"], [false, "0m"]]);
  await render(true);
  assert.deepEqual(states(), [[true, "2m"], [true, "2m"], [false, "0m"], [true, "2m"], [false, "0m"]]);
  const turn = active.turn_state.current_turn;
  await render(true, { ...active, turn_state: { ...active.turn_state, current_turn: {
    ...turn, attention: { ...turn.attention, pending_count: 2 },
  } } });
  assert.deepEqual(states(), Array(5).fill([false, "0m"]));
  assert.equal(mounted.container.querySelectorAll(".card-state-blocked").length, 5);
});
