import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import type { MachineStatus } from "@agent-console/shared/api";
import { READ_ONLY_HINT } from "../src/readOnlySession.ts";
import type { CreateBody } from "../src/types.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import { makeSession } from "./support/fixtures.ts";
import { jsonResponse, restoreFetch, setFetchMock } from "./fetchHelper.ts";

const SESSIONS = Array.from({ length: 8 }, (_, index) => makeSession({ id: `s${index + 1}`, machine: "fixture", title: `Work ${index + 1}` }));

const shortcutBoundary = (sessions: typeof SESSIONS, mockHttp: boolean, machine: MachineStatus, stagedPrompt?: string): Plugin => ({
  name: "mac-shortcut-boundaries", enforce: "pre",
  resolveId(id, importer) {
    if (importer?.includes("/src/") && id.endsWith("TerminalPane.tsx")) return "\0mac-shortcut-terminal";
    if (stagedPrompt && importer?.includes("/src/") && id.endsWith("CreateDialog.tsx")) return "\0mac-shortcut-create";
  },
  load(id) {
    if (id === "\0mac-shortcut-terminal") return `import React from "react"; export function TerminalPane(){return React.createElement("div",{className:"terminal-pane"});}`;
    if (id === "\0mac-shortcut-create") return `
      import { createElement } from "react";
      export function CreateDialog({ agentProfilesByMachine, onCreate }) {
        const profile = agentProfilesByMachine.fixture?.find(profile => profile.agent === "agy");
        return createElement("button", {
          type: "button", disabled: !profile,
          onClick: () => onCreate("fixture", {
            agent: profile.agent,
            agent_profile: profile.id,
            prompt: ${JSON.stringify(stagedPrompt)},
          }),
        }, "Create with Agy");
      }
    `;
  },
  transform(code, id) {
    if (mockHttp && id.endsWith("/src/runtime.ts")) {
      return code.replace("export async function appFetch(", "export async function originalAppFetch(")
        + "\nexport const appFetch = (path, init) => fetch(path, init);";
    }
    if (!id.endsWith("/src/api.ts")) return;
    for (const name of ["listSessions", "usage", "fetchLayoutOrder", "listAccounts"])
      code = code.replace(`export async function ${name}(`, `export async function original${name}(`);
    return `${code}
      export const listSessions = async () => ({ok:true,sessions:${JSON.stringify(sessions)},machines:[${JSON.stringify(machine)}]});
      export const usage = async () => ({providers:[],reachable:false});
      export const fetchLayoutOrder = async () => ({order:[],revision:null,reachable:false,conflict:false});
      export const listAccounts = async () => ({accounts:[]});
    `;
  },
});

async function mountDashboard(macTauri = true, sessions = SESSIONS, mockHttp = false, createFixture?: {
  readonly machine: MachineStatus;
  readonly stagedPrompt: string;
}) {
  const window = new Window({ url: "http://localhost" });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  if (macTauri) Object.assign(window, { __TAURI_INTERNALS__: {} });
  const names = ["window", "document", "Element", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, globalThis[name]]));
  Object.assign(globalThis, {
    window, document: window.document, Element: window.Element, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    HTMLSelectElement: window.HTMLSelectElement, Event: window.Event, MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const ssr = createUiSsrHarness([shortcutBoundary(
    sessions, mockHttp, createFixture?.machine ?? { name: "fixture", ok: true }, createFixture?.stagedPrompt,
  )]);
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => root.render(createElement(Dashboard, {
    active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {}, defaultAutoResume: false,
    terminalRenderMode: "realtime", terminalSelectedPaneRealtime: true, onDebug() {}, onUsage() {}, onSettings() {},
  } as never)));
  const settle = async (condition: () => boolean, label: string) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (condition()) return;
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    }
    assert.fail(`${label}; body: ${container.textContent?.slice(0, 300)}`);
  };
  const press = async (init: { key: string; code: string; shiftKey?: boolean; metaKey?: boolean }, target: EventTarget = window.document.body) => {
    await act(async () => {
      target.dispatchEvent(new window.KeyboardEvent("keydown", { metaKey: true, bubbles: true, cancelable: true, ...init }) as unknown as Event);
    });
  };
  const pageLabel = () => container.querySelector(".session-list-page-label")?.textContent ?? null;
  const focusedSlot = () => container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey ?? null;
  await settle(() => pageLabel() === "1 / 2", "the two-page list did not render");
  return {
    window, container, press, settle, pageLabel, focusedSlot,
    async close() {
      await act(async () => root.unmount());
      await ssr.close();
      Object.assign(globalThis, previous);
      await window.happyDOM.close();
    },
  };
}

const NEXT = { key: ".", code: "Period" };
const PREVIOUS = { key: ",", code: "Comma" };

test("Command-Period and Command-Comma move the list pager like its arrows, also from the reply composer", async () => {
  const h = await mountDashboard();
  try {
    await h.press(NEXT);
    await h.settle(() => h.pageLabel() === "2 / 2", "Command-Period did not show the next page");
    await h.press(PREVIOUS);
    await h.settle(() => h.pageLabel() === "1 / 2", "Command-Comma did not show the previous page");
    const composer = h.window.document.createElement("textarea");
    h.container.append(composer);
    await h.press(NEXT, composer);
    await h.settle(() => h.pageLabel() === "2 / 2", "Command-Period did nothing from the reply composer");
    await h.press({ key: ">", code: "Period", shiftKey: true });
    assert.equal(h.pageLabel(), "2 / 2");
  } finally { await h.close(); }
});

test("Command-Period and Command-Comma move a focused session view across list pages and keep the list in step", async () => {
  const h = await mountDashboard();
  try {
    await h.press({ key: "2", code: "Digit2" });
    await h.settle(() => h.focusedSlot() !== null, "Command-2 did not focus a session");
    const pageOneSession = h.focusedSlot()!;
    assert.match(pageOneSession, /s2$/);

    await h.press(NEXT);
    await h.settle(() => /s5$/.test(h.focusedSlot() ?? ""), "Command-Period left the focused session in place");
    await h.press(PREVIOUS);
    await h.settle(() => /s1$/.test(h.focusedSlot() ?? ""), "Command-Comma left the focused session in place");
    await h.press(PREVIOUS);
    await h.settle(() => /s5$/.test(h.focusedSlot() ?? ""), "Command-Comma did not wrap like the list pager");
    const composer = h.window.document.createElement("textarea");
    h.container.append(composer);
    await h.press(NEXT, composer);
    await h.settle(() => /s1$/.test(h.focusedSlot() ?? ""), "Command-Period did nothing from the reply composer");
    await h.press(PREVIOUS);
    await h.settle(() => /s5$/.test(h.focusedSlot() ?? ""), "Command-Comma did not wrap again");

    await h.press({ key: "`", code: "Backquote" });
    await h.settle(() => h.pageLabel() === "2 / 2", "the list did not return on the page the shortcut reached");
  } finally { await h.close(); }
});

const COMMAND_T = { key: "t", code: "KeyT" };
const dialog = (h: Awaited<ReturnType<typeof mountDashboard>>) => h.window.document.querySelector<HTMLElement>('[aria-label="New session"][role="dialog"]');

test("Command-T closes the New session dialog from its inputs and reopens it empty", async () => {
  const h = await mountDashboard();
  try {
    await h.press(COMMAND_T);
    await h.settle(() => dialog(h) !== null, "Command-T did not open the dialog");
    const input = dialog(h)!.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(h.window.HTMLInputElement.prototype, "value")!.set!.call(input, "half entered");
      input.dispatchEvent(new h.window.Event("input", { bubbles: true }) as unknown as Event);
    });

    await h.press(COMMAND_T, input);
    await h.settle(() => dialog(h) === null, "Command-T did not close the dialog from its input");

    await h.press(COMMAND_T);
    await h.settle(() => dialog(h) !== null, "Command-T did not reopen the dialog");
    assert.equal(dialog(h)!.querySelector("input")!.value, "");
  } finally { await h.close(); }
});

test("Command-T leaves the New session dialog open outside the macOS app", async () => {
  const h = await mountDashboard(false);
  try {
    await act(async () => h.container.querySelector<HTMLButtonElement>('button[aria-label="New session"]')!.click());
    await h.settle(() => dialog(h) !== null, "the header button did not open the dialog");
    await h.press(COMMAND_T, dialog(h)!.querySelector("input")!);
    assert.ok(dialog(h));
  } finally { await h.close(); }
});

test("a staged initial prompt for an advertised Agy profile requires idle", async () => {
  const createRequests: CreateBody[] = [];
  const promptRequests: unknown[] = [];
  setFetchMock((path, init) => {
    if (path === "/api/sessions/fixture" && init?.method === "POST") {
      createRequests.push(JSON.parse(String(init.body)));
      return jsonResponse({ ok: true, data: { session: { id: "created-agy", agent: "agy", session_incarnation: "created-runtime" } } });
    }
    if (path === "/api/sessions/fixture/created-agy/prompt/v2") {
      promptRequests.push(JSON.parse(String(init?.body)));
      return jsonResponse({ ok: false, error: { code: "busy", message: "The session is busy." } }, { status: 409 });
    }
    return jsonResponse({ ok: false }, { status: 404 });
  });
  let h: Awaited<ReturnType<typeof mountDashboard>> | undefined;
  try {
    h = await mountDashboard(true, SESSIONS, true, {
      machine: { name: "fixture", ok: true, agent_profiles: [{ id: "restricted-agy", label: "Restricted Agy", agent: "agy" }] },
      stagedPrompt: "Review the fixture",
    });
    const mounted = h;
    await mounted.press(COMMAND_T);
    const create = () => [...mounted.container.querySelectorAll("button")].find(button => button.textContent === "Create with Agy");
    await mounted.settle(() => create()?.disabled === false, "the daemon profile did not reach the create dialog");
    await act(async () => create()!.click());
    await mounted.settle(() => createRequests.length > 0, "the create request was not submitted");
    assert.deepEqual(createRequests.map(({ agent, agent_profile, prompt }) => ({ agent, agent_profile, prompt })), [
      { agent: "agy", agent_profile: "restricted-agy", prompt: undefined },
    ]);
    await mounted.settle(() => promptRequests.length > 0, "the initial prompt was not submitted");
    assert.deepEqual(promptRequests, [{
      text: "Review the fixture",
      expected_session_incarnation: "created-runtime",
      require_idle: true,
    }]);
  } finally {
    await h?.close();
    restoreFetch();
  }
});

const has = (h: Awaited<ReturnType<typeof mountDashboard>>, selector: string) => h.window.document.querySelector<HTMLElement>(selector);

test("Command-5 closes the Repair sessions confirmation from its buttons", async () => {
  const h = await mountDashboard();
  try {
    await h.press({ key: "5", code: "Digit5" });
    await h.settle(() => has(h, '[role="dialog"]') !== null, "Command-5 did not open the confirmation");
    await h.press({ key: "5", code: "Digit5" }, has(h, '[role="dialog"] button')!);
    await h.settle(() => has(h, '[role="dialog"]') === null, "Command-5 did not close the confirmation");
  } finally { await h.close(); }
});

test("Command-E closes the inline rename editor from its input", async () => {
  const h = await mountDashboard();
  try {
    await h.press({ key: "2", code: "Digit2" });
    await h.settle(() => h.focusedSlot() !== null, "Command-2 did not focus a session");
    await h.press({ key: "e", code: "KeyE" });
    await h.settle(() => has(h, ".slot-title-input") !== null, "Command-E did not open the editor");
    await h.press({ key: "e", code: "KeyE" }, has(h, ".slot-title-input")!);
    await h.settle(() => has(h, ".slot-title-input") === null, "Command-E did not close the editor");
  } finally { await h.close(); }
});

test("Command-I closes the Voice prompt from inside it", async () => {
  const h = await mountDashboard();
  try {
    await h.press({ key: "2", code: "Digit2" });
    await h.settle(() => h.focusedSlot() !== null, "Command-2 did not focus a session");
    await h.press({ key: "i", code: "KeyI" });
    await h.settle(() => has(h, '[aria-label="Voice prompt"]') !== null, "Command-I did not open the prompt");
    await h.press({ key: "i", code: "KeyI" }, has(h, '[aria-label="Voice prompt"] button')!);
    await h.settle(() => has(h, '[aria-label="Voice prompt"]') === null, "Command-I did not close the prompt");
  } finally { await h.close(); }
});

test("a read-only session ignores the rename, close and voice shortcuts and says why", async () => {
  const sessions = SESSIONS.map((session, index) => index === 0 ? { ...session, read_only: true } : session);
  const h = await mountDashboard(true, sessions);
  try {
    await h.press({ key: "1", code: "Digit1" });
    await h.settle(() => /s1$/.test(h.focusedSlot() ?? ""), "Command-1 did not focus the read-only session");
    // The transient hint notice repeats the message in its full and compact spans,
    // so check containment on the notice rather than exact text on one span.
    const hint = () => [...h.container.querySelectorAll(".connection-notice.is-transient")]
      .some((node) => Boolean(node.textContent?.includes(READ_ONLY_HINT)));
    await h.press({ key: "e", code: "KeyE" });
    assertNoElement(h.container, ".slot-title-input", "rename stays hidden for a session the viewer does not own");
    await h.settle(() => hint(), "the rename shortcut showed no read-only hint");
    await h.press({ key: "w", code: "KeyW" });
    assertNoElement(h.window.document, ".close-session-modal", "close stays hidden for a session the viewer does not own");
    await h.settle(() => hint(), "the close shortcut showed no read-only hint");
    await h.press({ key: "i", code: "KeyI" });
    assertNoElement(h.window.document, '[aria-label="Voice prompt"]', "voice stays hidden for a session the viewer does not own");
    await h.settle(() => hint(), "the voice shortcut showed no read-only hint");
  } finally { await h.close(); }
});

test("Command-I fences Agy dictation and requires acknowledgement before retrying an uncertain send", async () => {
  const now = new Date().toISOString();
  const sessions = SESSIONS.map((session, index) => index !== 1 ? session : {
    ...session,
    agent: "agy",
    turn_state: {
      schema_version: "agent-session.turn-state.v1",
      phase: "working",
      phase_changed_at: now,
      revision: 1,
      source: { kind: "runtime", provider: "agy", confidence: "authoritative" },
      current_turn: { started_at: now },
    } as const,
  });
  const requests: unknown[] = [];
  let loseReply = false;
  setFetchMock((path, init) => {
    if (path === "/api/speech/providers") {
      return jsonResponse({ ok: true, data: { providers: [
        { id: "speech", label: "Example speech service", max_duration_seconds: 90, max_bytes: 1000 },
      ] } });
    }
    if (path === "/api/speech/speech/transcriptions") {
      return jsonResponse({ ok: true, data: { text: "Voice transcript", language: "English", provider: "speech" } });
    }
    if (path === "/api/sessions/fixture/s2/prompt/v2") {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      if (loseReply) return jsonResponse({ ok: false }, { status: 500 });
      return body.require_idle === true
        ? jsonResponse({ ok: false, error: { code: "busy", message: "The session is busy." } }, { status: 409 })
        : jsonResponse({ ok: true, data: { submitted: true, session_incarnation: sessions[1]!.session_incarnation } });
    }
    return jsonResponse({ ok: false }, { status: 404 });
  });
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const recorderDescriptor = Object.getOwnPropertyDescriptor(globalThis, "MediaRecorder");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      userAgent: "Mozilla/5.0 (Macintosh)",
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) },
    },
  });
  Object.defineProperty(globalThis, "MediaRecorder", {
    configurable: true,
    value: class {
      static isTypeSupported() { return true; }
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable?: (event: { data: Blob }) => void;
      onstop?: () => void;
      start() { this.state = "recording"; }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["sample audio"], { type: "audio/webm" }) });
        this.onstop?.();
      }
    },
  });
  let h: Awaited<ReturnType<typeof mountDashboard>> | undefined;
  try {
    h = await mountDashboard(true, sessions, true);
    const mounted = h;
    const voice = () => has(mounted, '[role="dialog"][aria-label="Voice prompt"]');
    const click = async (label: string) => {
      const button = () => [...(voice()?.querySelectorAll("button") ?? [])]
        .find(candidate => candidate.textContent === label && !candidate.disabled);
      await mounted.settle(() => Boolean(button()), `Voice action "${label}" was not available`);
      await act(async () => button()!.click());
    };
    await mounted.press({ key: "2", code: "Digit2" });
    await mounted.settle(() => /s2$/.test(mounted.focusedSlot() ?? ""), "Agy session was not focused");
    await mounted.press({ key: "i", code: "KeyI" });
    await click("Record");
    await click("Stop recording");
    await click("Send");
    assert.deepEqual(requests, [{
      text: "🎙️ Voice transcript",
      expected_session_incarnation: sessions[1]!.session_incarnation,
      require_idle: true,
    }], "the voice shortcut must require idle on the fenced request");
    assert.match(voice()?.querySelector('[role="alert"]')?.textContent ?? "", /session is busy/i);
    assert.equal(voice()?.querySelector("textarea")?.value, "Voice transcript");

    loseReply = true;
    await click("Send");
    await mounted.settle(
      () => /may have been sent/i.test(voice()?.querySelector('[role="alert"]')?.textContent ?? ""),
      "The voice dialog did not report uncertain delivery",
    );
    assert.equal(requests.length, 2);
    await mounted.press({ key: "Enter", code: "Enter", metaKey: false }, voice()!);
    assert.equal(requests.length, 2, "Enter must not resend an uncertain Agy transcript");
    assert.equal(voice()?.querySelector("textarea")?.value, "Voice transcript");
    assert.ok([...(voice()?.querySelectorAll("button") ?? [])].every(button => button.textContent !== "Send" || button.disabled));

    await click("I checked the session");
    loseReply = false;
    await click("Send");
    assert.equal(requests.length, 3);
  } finally {
    await h?.close();
    if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    else Reflect.deleteProperty(globalThis, "navigator");
    if (recorderDescriptor) Object.defineProperty(globalThis, "MediaRecorder", recorderDescriptor);
    else Reflect.deleteProperty(globalThis, "MediaRecorder");
    restoreFetch();
  }
});
