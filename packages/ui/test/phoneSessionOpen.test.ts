import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import { createUiSsrHarness } from "./support/ssr.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { makeSession } from "./support/fixtures.ts";
import { READ_ONLY_HINT } from "../src/readOnlySession.ts";
import type { Session } from "../src/types.ts";

declare global {
  var __phoneHistoryAvailable: boolean | undefined;
  var __phoneHistoryMessageError: boolean | undefined;
  var __phoneReadOnly: boolean | undefined;
  var __phoneSession: Partial<Session> | undefined;
}

const boundary: Plugin = {
  name: "phone-open-boundaries", enforce: "pre",
  resolveId(id, importer) {
    if (!importer?.includes("/src/")) return;
    if (id.endsWith("TerminalPane.tsx")) return "\0phone-terminal";
  },
  load(id) {
    if (id === "\0phone-terminal") return `import React from "react"; export function TerminalPane(){return React.createElement("div",{className:"terminal-pane"});}`;
  },
  transform(code, id) {
    if (!id.endsWith("/src/api.ts")) return;
    for (const name of ["listSessions", "listHistorySessions", "listHistoryMessages", "usage", "fetchLayoutOrder", "listAccounts"])
      code = code.replace(`export async function ${name}(`, `export async function original${name}(`);
    return code + `
      const phoneSession = ${JSON.stringify(makeSession({id:"phone",machine:"fixture",title:"Phone work",provider_resume:{provider:"codex",session_id:"thread"}}))};
      export const listSessions = async () => ({ok:true,sessions:[{ ...phoneSession, ...globalThis.__phoneSession, ...(globalThis.__phoneReadOnly === true ? { read_only: true } : {}) }],machines:[{name:"fixture",ok:true,capabilities:{history:globalThis.__phoneHistoryAvailable !== false}}]});
      export const listHistorySessions = async () => ({ok:true,truncated:false,latestMessagePaging:true,sessions:[{id:"history",machine:"fixture",provider:globalThis.__phoneSession?.agent ?? "codex",provider_session_id:"thread",title:"Phone work",cwd:"/workspace",created_at:"2026-10-15T00:00:00Z",updated_at:"2026-10-15T00:00:00Z",resumable:true}]});
      export const listHistoryMessages = async () => {
        if (globalThis.__phoneHistoryMessageError) throw new Error("Temporary message fetch failure; retry available");
        return {ok:true,messages:[{id:"m",role:"assistant",text:"Shared conversation answer"}]};
      };
      export const usage = async () => ({providers:[],reachable:false});
      export const fetchLayoutOrder = async () => ({order:[],revision:null,reachable:false,conflict:false});
      export const listAccounts = async () => ({accounts:[]});
    `;
  },
};

async function harness(width = 412, options: { readonly tauri?: boolean } = {}) {
  const window = new Window({url:"http://localhost"});
  Object.defineProperty(window,"innerWidth",{configurable:true,value:width});
  // The macOS app shell is what enables the ⌘ shortcuts the toggle tests drive.
  if (options.tauri) Object.defineProperty(window,"__TAURI__",{value:{},configurable:true});
  const names = ["window","document","Element","HTMLElement","HTMLInputElement","HTMLTextAreaElement","HTMLSelectElement","Event","MouseEvent","KeyboardEvent","localStorage","IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = Object.fromEntries(names.map(name => [name, globalThis[name]]));
  Object.assign(globalThis,{window,document:window.document,Element:window.Element,HTMLElement:window.HTMLElement,HTMLInputElement:window.HTMLInputElement,HTMLTextAreaElement:window.HTMLTextAreaElement,HTMLSelectElement:window.HTMLSelectElement,Event:window.Event,MouseEvent:window.MouseEvent,KeyboardEvent:window.KeyboardEvent,localStorage:window.localStorage,IS_REACT_ACT_ENVIRONMENT:true});
  const container = window.document.createElement("div"); window.document.body.append(container);
  const root = createRoot(container); const ssr = createUiSsrHarness([boundary]);
  return {window,container,root,ssr,async close(){await act(async()=>root.unmount());await ssr.close();Object.assign(globalThis,previous);await window.happyDOM.close();}};
}
async function waitFor(condition:()=>boolean) {
  for(let i=0;i<200;i++){if(condition())return;await act(async()=>{await new Promise(resolve=>setTimeout(resolve,5));});}
  assert.fail("phone fixture did not settle");
}

test("phone opens conversation by default with composer, then switches to terminal and back", async()=>{
  const h=await harness();
  try {
    const {Dashboard}=await h.ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
    await act(async()=>h.root.render(createElement(Dashboard,{active:true,machines:["fixture"],enabledMachines:["fixture"],machineColors:{},defaultAutoResume:false,terminalRenderMode:"realtime",terminalSelectedPaneRealtime:true,onDebug(){},onUsage(){},onSettings(){}})));
    await waitFor(()=>h.container.querySelector('[aria-label="Open Phone work"]')!==null);
    await act(async()=>h.container.querySelector<HTMLButtonElement>('[aria-label="Open Phone work"]')!.click());
    await waitFor(()=>h.container.querySelector(".phone-conversation-pane")!==null);
    await waitFor(()=>Boolean(h.container.textContent?.includes("Shared conversation answer")));
    assert.ok(h.container.querySelector('.conversation-composer:not([hidden])'),"composer is visible immediately");
    assertNoElement(h.container,".terminal-pane");
    const terminal=h.container.querySelector<HTMLButtonElement>('[aria-label="Switch to terminal"]');assert.ok(terminal);
    await act(async()=>terminal.click());
    await waitFor(()=>h.container.querySelector(".terminal-pane")!==null);
    const conversation=h.container.querySelector<HTMLButtonElement>('[aria-label="Switch to conversation"]');assert.ok(conversation);
    await act(async()=>conversation.click());
    await waitFor(()=>h.container.querySelector(".phone-conversation-pane")!==null);
  } finally {await h.close();}
});

async function openPhoneConversation(h: Awaited<ReturnType<typeof harness>>) {
  const {Dashboard}=await h.ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async()=>h.root.render(createElement(Dashboard,{active:true,machines:["fixture"],enabledMachines:["fixture"],machineColors:{},defaultAutoResume:false,terminalRenderMode:"realtime",terminalSelectedPaneRealtime:true,onDebug(){},onUsage(){},onSettings(){}})));
  await waitFor(()=>h.container.querySelector('[aria-label="Open Phone work"]')!==null);
  await act(async()=>h.container.querySelector<HTMLButtonElement>('[aria-label="Open Phone work"]')!.click());
  await waitFor(()=>h.container.querySelector(".phone-conversation-pane")!==null);
}

const pressConversationToggle = async (h: Awaited<ReturnType<typeof harness>>) => {
  await act(async()=>{h.window.dispatchEvent(new h.window.KeyboardEvent("keydown",{key:"y",metaKey:true,bubbles:true,cancelable:true}));});
};

test("the phone conversation-to-terminal shortcut ignores a read-only session and says why", async()=>{
  const h=await harness(412,{tauri:true});
  try {
    globalThis.__phoneReadOnly=true;
    await openPhoneConversation(h);
    await pressConversationToggle(h);
    // Let any state update settle before asserting what must stay closed.
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,20));});
    assertNoElement(h.container,".terminal-pane","the phone terminal must not open for a session the viewer does not own");
    assert.ok(h.container.querySelector(".phone-conversation-pane"),"the conversation stays open");
    await waitFor(()=>Boolean(h.container.querySelector(".connection-notice.is-transient")?.textContent?.includes(READ_ONLY_HINT)));
  } finally {delete globalThis.__phoneReadOnly;await h.close();}
});

test("the phone conversation-to-terminal shortcut opens the terminal of a writable session", async()=>{
  const h=await harness(412,{tauri:true});
  try {
    await openPhoneConversation(h);
    await pressConversationToggle(h);
    await waitFor(()=>h.container.querySelector(".terminal-pane")!==null);
    assertNoElement(h.container,".phone-conversation-pane","the terminal replaces the conversation view");
  } finally {await h.close();}
});

for (const width of [412,1440]) test(`Settings shows only the layout preference at ${width}`,async()=>{
  const h=await harness(width);
  try {
    const {Settings}=await h.ssr.loadModule<typeof import("../src/Settings.tsx")>("/src/Settings.tsx");
    await act(async()=>h.root.render(createElement(Settings,{onSaved(){},machines:[],machineColors:{},defaultAutoResume:false,attentionAlerts:false,pinCoordinators:false,terminalRenderMode:"realtime",terminalSelectedPaneRealtime:true,onMachineColorChange(){},onMachineColorReset(){},onDefaultAutoResumeChange(){},onAttentionAlertsChange(){},onPinCoordinatorsChange(){},onTerminalRenderModeChange(){},onTerminalSelectedPaneRealtimeChange(){},openAccess:true,onSignedOut(){}})));
    const phone=h.container.querySelector<HTMLSelectElement>('[aria-label="Open session as"]');
    const desktop=h.container.querySelector<HTMLSelectElement>('[aria-label="Session list display"]');
    assert.equal(Boolean(phone),width===412);assert.equal(Boolean(desktop),width!==412);
    assert.equal((phone??desktop)?.value,width===412?"conversation":"terminal");
  } finally {await h.close();}
});

test("phone Terminal preference preserves terminal open", async()=>{
  const h=await harness();
  try {
    globalThis.__phoneHistoryAvailable = true;
    const {Dashboard}=await h.ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
    await act(async()=>h.root.render(createElement(Dashboard,{phoneSessionOpen:"terminal",active:true,machines:["fixture"],enabledMachines:["fixture"],machineColors:{},defaultAutoResume:false,terminalRenderMode:"realtime",terminalSelectedPaneRealtime:true,onDebug(){},onUsage(){},onSettings(){}})));
    await waitFor(()=>h.container.querySelector('[aria-label="Open Phone work"]')!==null);
    await act(async()=>h.container.querySelector<HTMLButtonElement>('[aria-label="Open Phone work"]')!.click());
    await waitFor(()=>h.container.querySelector(".terminal-pane")!==null);
    assertNoElement(h.container,".phone-conversation-pane");

  } finally {delete globalThis.__phoneHistoryAvailable;await h.close();}
});

test("unavailable phone history opens terminal with a short notice", async()=>{
  const h=await harness();
  try {
    globalThis.__phoneHistoryAvailable = false;
    const {Dashboard}=await h.ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
    await act(async()=>h.root.render(createElement(Dashboard,{active:true,machines:["fixture"],enabledMachines:["fixture"],machineColors:{},defaultAutoResume:false,terminalRenderMode:"realtime",terminalSelectedPaneRealtime:true,onDebug(){},onUsage(){},onSettings(){}})));
    await waitFor(()=>h.container.querySelector('[aria-label="Open Phone work"]')!==null);
    await act(async()=>h.container.querySelector<HTMLButtonElement>('[aria-label="Open Phone work"]')!.click());
    await waitFor(()=>h.container.querySelector(".terminal-pane")!==null);
    assertNoElement(h.container,".phone-conversation-pane");
    assert.match(h.container.querySelector('[role="status"]')?.textContent??"",/history is unavailable.*terminal/);
  } finally {delete globalThis.__phoneHistoryAvailable;await h.close();}
});

for (const phase of ["initial read", "refresh"]) {
  test(`supported phone conversation keeps ${phase} errors visible and recovers with Refresh`, async () => {
    const h = await harness();
    try {
      globalThis.__phoneHistoryAvailable = true;
      globalThis.__phoneHistoryMessageError = phase === "initial read";
      const { Dashboard } = await h.ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
      await act(async () => h.root.render(createElement(Dashboard, {
        active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {},
        defaultAutoResume: false, terminalRenderMode: "realtime", terminalSelectedPaneRealtime: true,
        onDebug() {}, onUsage() {}, onSettings() {},
      })));
      await waitFor(() => h.container.querySelector('[aria-label="Open Phone work"]') !== null);
      await act(async () => h.container.querySelector<HTMLButtonElement>('[aria-label="Open Phone work"]')!.click());
      if (phase === "refresh") {
        await waitFor(() => Boolean(h.container.textContent?.includes("Shared conversation answer")));
        globalThis.__phoneHistoryMessageError = true;
        const refresh = h.container.querySelector<HTMLButtonElement>('[aria-label="Refresh conversation"]');
        assert.ok(refresh);
        await act(async () => refresh.click());
      }
      await waitFor(() => Boolean(h.container.textContent?.includes("Temporary message fetch failure"))
        || h.container.querySelector(".terminal-pane") !== null);
      assert.equal(Boolean(h.container.querySelector(".phone-conversation-pane")), true,
        "a supported history request error must keep Conversation open");
      assertNoElement(h.container, ".terminal-pane");
      assert.match(h.container.querySelector('[role="alert"]')?.textContent ?? "", /Temporary message fetch failure/);
      assert.equal(h.container.textContent?.includes("Conversation history is unavailable"), false);
      assert.ok(h.container.querySelector('[aria-label="Switch to terminal"]'), "explicit Terminal stays available");
      const refresh = h.container.querySelector<HTMLButtonElement>('[aria-label="Refresh conversation"]');
      assert.ok(refresh);
      assert.equal(refresh.disabled, false);
      globalThis.__phoneHistoryMessageError = false;
      await act(async () => refresh.click());
      await waitFor(() => Boolean(h.container.textContent?.includes("Shared conversation answer"))
        && h.container.querySelector('[role="alert"]') === null);
      assert.equal(Boolean(h.container.querySelector(".phone-conversation-pane")), true);
      assertNoElement(h.container, ".terminal-pane");
    } finally {
      delete globalThis.__phoneHistoryAvailable;
      delete globalThis.__phoneHistoryMessageError;
      await h.close();
    }
  });
}

// A session whose host reports `terminal_input: "read_only"` has no terminal view (#1372).
const NO_TERMINAL: Partial<Session> = { agent: "agy", terminal_input: "read_only", provider_resume: { provider: "agy", session_id: "thread" } };

async function openNoTerminalSession(h: Awaited<ReturnType<typeof harness>>, phoneSessionOpen: "conversation" | "terminal", session: Partial<Session> = {}) {
  globalThis.__phoneSession = { ...NO_TERMINAL, ...session };
  const { Dashboard } = await h.ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => h.root.render(createElement(Dashboard, {
    phoneSessionOpen, active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {},
    defaultAutoResume: false, terminalRenderMode: "realtime", terminalSelectedPaneRealtime: true,
    onDebug() {}, onUsage() {}, onSettings() {},
  })));
  await waitFor(() => h.container.querySelector('[aria-label="Open Phone work"]') !== null);
  await act(async () => h.container.querySelector<HTMLButtonElement>('[aria-label="Open Phone work"]')!.click());
  await waitFor(() => h.container.querySelector(".terminal-slot.is-focused") !== null);
}

async function assertCanReply(h: Awaited<ReturnType<typeof harness>>) {
  const reply = h.container.querySelector<HTMLTextAreaElement>('[aria-label="Reply to session"]');
  assert.ok(reply);
  const props = Object.keys(reply).find(key => key.startsWith("__reactProps$"))!;
  await act(async () => (reply as unknown as Record<string, { onChange(event: { target: { value: string } }): void }>)[props]!.onChange({ target: { value: "Continue" } }));
  assert.equal(h.container.querySelector<HTMLButtonElement>('[aria-label="Send reply"]')?.disabled, false, "a reply can be sent");
}

test("the owner of a session without a terminal view can reply and close while it waits for a permission", async () => {
  const h = await harness();
  try {
    const at = "2026-10-15T00:00:00Z";
    await openNoTerminalSession(h, "terminal", { turn_state: {
      schema_version: "agent-session.turn-state.v1", phase: "needs_input", revision: 1, phase_changed_at: at,
      source: { kind: "provider_hook", provider: "agy", confidence: "authoritative" },
      current_turn: { started_at: at, attention: { kind: "approval", requested_at: at, pending_count: 1, certainty: "exact" } },
    } as Session["turn_state"] });
    assert.ok(h.container.querySelector(".phone-conversation-pane"));
    await assertCanReply(h);
    assert.ok(h.container.querySelector('[aria-label="Kill Phone work"]'));
  } finally { delete globalThis.__phoneSession; await h.close(); }
});

test("a phone session without a terminal view opens the conversation under the Terminal preference and offers no terminal", async () => {
  const h = await harness(412, { tauri: true });
  try {
    await openNoTerminalSession(h, "terminal");
    assertNoElement(h.container, ".terminal-pane");
    assert.ok(h.container.querySelector(".phone-conversation-pane"));
    await waitFor(() => Boolean(h.container.textContent?.includes("Shared conversation answer")));
    for (const name of ["Switch to terminal", "Switch to conversation"]) assertNoElement(h.container, `[aria-label="${name}"]`);
    await pressConversationToggle(h);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    assertNoElement(h.container, ".terminal-pane", "the shortcut has nothing to switch to");
    assert.ok(h.container.querySelector(".phone-conversation-pane"));
  } finally { delete globalThis.__phoneSession; await h.close(); }
});

test("a phone session whose host reports only terminal \"none\" opens the conversation under the Terminal preference", async () => {
  const h = await harness();
  try {
    await openNoTerminalSession(h, "terminal", { agent: "claude", session_mode: "structured", terminal: "none", terminal_input: undefined,
      provider_resume: { provider: "claude", session_id: "thread" } });
    assertNoElement(h.container, ".terminal-pane");
    assert.ok(h.container.querySelector(".phone-conversation-pane"));
    assertNoElement(h.container, '[aria-label="Switch to terminal"]');
  } finally { delete globalThis.__phoneSession; await h.close(); }
});

for (const preference of ["conversation", "terminal"] as const) {
  test(`without machine history a phone session without a terminal view stays on the conversation (${preference} preference)`, async () => {
    const h = await harness();
    try {
      globalThis.__phoneHistoryAvailable = false;
      await openNoTerminalSession(h, preference);
      assertNoElement(h.container, ".terminal-pane");
      const pane = h.container.querySelector(".phone-conversation-pane");
      assert.ok(pane);
      assert.match(pane.textContent ?? "", /Conversation history is unavailable/);
      assert.doesNotMatch(h.container.textContent ?? "", /Opened terminal/);
      await assertCanReply(h);
    } finally { delete globalThis.__phoneHistoryAvailable; delete globalThis.__phoneSession; await h.close(); }
  });
}

const noTerminalStops = {
  "a failed start": { session: { status: "stopped", resumable: true, startup: { schema_version: "agent-session.startup.v1", state: "failed", stage: "tmux",
    started_at: "2026-08-01T02:00:00Z", failure_code: "terminal-runtime-create-failed", message: "The terminal runtime could not be created.",
    occurred_at: "2026-08-01T02:00:04Z", retry_safe: true } }, reason: /The terminal runtime could not be created\./, ownerActions: ["Recover", "Retry", "Review recovery"], viewerActions: ["Copy diagnostics"] },
  "a blocked resume": { session: { status: "stopped", resumable: false, resume_blocked_reason: "agent-profile-unavailable" },
    reason: /Recovery unavailable: the launch profile is no longer ready\./, ownerActions: [], viewerActions: [] },
} as const;
for (const [stop, { session, reason, ownerActions, viewerActions }] of Object.entries(noTerminalStops)) {
  for (const [situation, preference, history] of [["under the Terminal preference", "terminal", true], ["without machine history", "conversation", false]] as const) {
    for (const viewer of ["a read-only viewer", "the owner"] as const) {
      test(`${viewer} sees the reason for ${stop} on a phone ${situation}, without a terminal view`, async () => {
        const h = await harness();
        try {
          globalThis.__phoneHistoryAvailable = history;
          // Salon resumes Claude sessions, so only the viewer decides who gets the resume actions.
          await openNoTerminalSession(h, preference, { agent: "claude", provider_resume: { provider: "claude", session_id: "thread" }, ...session,
            ...(viewer === "a read-only viewer" ? { read_only: true } : {}) });
          assert.ok(h.container.querySelector(".phone-conversation-pane"));
          assert.match(h.container.textContent ?? "", reason);
          const offered = [...h.container.querySelectorAll("button")].map(button => button.textContent ?? "")
            .filter(label => ["Retry", "Recover", "Review recovery", "Copy diagnostics"].includes(label));
          assert.deepEqual(offered, viewer === "the owner" ? ownerActions : viewerActions);
        } finally { delete globalThis.__phoneHistoryAvailable; delete globalThis.__phoneSession; await h.close(); }
      });
    }
  }
}
