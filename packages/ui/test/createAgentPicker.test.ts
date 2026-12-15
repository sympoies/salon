import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { createAgentKinds, type DefaultHarness } from "../src/defaultHarness.ts";
import type { CreateBody } from "../src/types.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

const ssr = createUiSsrHarness();
after(async () => { await ssr.close(); });

test("the agent list puts the default harness first and the rest in alphabetical order", () => {
  const options = { agyCreate: true, resumeOnly: false };
  assert.deepEqual(createAgentKinds("claude", options), ["claude", "agy", "codex"]);
  assert.deepEqual(createAgentKinds("codex", options), ["codex", "agy", "claude"]);
  assert.deepEqual(createAgentKinds("agy", options), ["agy", "claude", "codex"]);
});

test("agy is listed only when the machine can launch it, even when it is the default", () => {
  const without = { agyCreate: false, resumeOnly: false };
  assert.deepEqual(createAgentKinds("claude", without), ["claude", "codex"]);
  assert.deepEqual(createAgentKinds("codex", without), ["codex", "claude"]);
  assert.deepEqual(createAgentKinds("agy", without), ["claude", "codex"]);
});

test("Resume by ID never lists agy", () => {
  assert.deepEqual(createAgentKinds("agy", { agyCreate: true, resumeOnly: true }), ["claude", "codex"]);
});

type DialogProps = Readonly<Record<string, unknown>>;

async function withDialog(
  props: DialogProps,
  stored: DefaultHarness | undefined,
  run: (helpers: {
    readonly container: HTMLElement;
    readonly click: (element: Element | null | undefined) => Promise<void>;
    readonly agentTrigger: () => Element | null;
    readonly agentOptions: () => string[];
    readonly chooseMachine: (name: string) => Promise<void>;
    readonly submitted: () => { machine: string; body: CreateBody } | undefined;
  }) => Promise<void>,
): Promise<void> {
  const { CreateDialog } = await ssr.loadModule<{ CreateDialog: ComponentType<DialogProps> }>("/src/CreateDialog.tsx");
  const window = new Window({ url: "http://localhost" });
  if (stored) window.localStorage.setItem("ac.defaultHarness", stored);
  const previous = {
    window: globalThis.window, document: globalThis.document, Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement, Event: globalThis.Event, MouseEvent: globalThis.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window, document: window.document, Element: window.Element, HTMLElement: window.HTMLElement,
    Event: window.Event, MouseEvent: window.MouseEvent, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  let submitted: { machine: string; body: CreateBody } | undefined;
  const click = async (element: Element | null | undefined) => {
    assert.ok(element);
    await act(async () => element.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true })));
  };
  const trigger = (label: string) => container.querySelector(`button[role="combobox"][aria-label^="${label}:"]`);
  try {
    await act(async () => root.render(createElement(CreateDialog, {
      accountsByProvider: { codex: { alpha: { accounts: [{ account: "sym" }] } }, claude: { alpha: { accounts: [{ account: "sym" }] } } },
      busy: false,
      onCreate: (machine: string, body: CreateBody) => { submitted = { machine, body }; },
      onClose: () => {},
      ...props,
    })));
    await run({
      container: container as unknown as HTMLElement,
      click,
      agentTrigger: () => trigger("Agent"),
      agentOptions: () => [...container.querySelectorAll('button[role="option"]')].map(option => option.getAttribute("aria-label") ?? ""),
      chooseMachine: async (name) => {
        await click(trigger("Machine"));
        await click([...container.querySelectorAll('button[role="option"]')].find(option => option.textContent?.trim() === name));
      },
      submitted: () => submitted,
    });
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
  }
}

const machines = { machines: ["alpha", "beta"], agyCreateMachines: new Set(["alpha"]) };

test("with no setting the picker lists claude, agy, codex on an agy machine and preselects claude", async () => {
  await withDialog(machines, undefined, async ({ click, agentTrigger, agentOptions, chooseMachine }) => {
    assert.match(agentTrigger()?.getAttribute("aria-label") ?? "", /^Agent: Claude/);
    await click(agentTrigger());
    assert.deepEqual(agentOptions(), ["Claude", "Antigravity", "Codex"]);
    await chooseMachine("beta");
    await click(agentTrigger());
    assert.deepEqual(agentOptions(), ["Claude", "Codex"], "a machine that does not report agy never lists it");
  });
});

test("a configured codex default is listed first and preselected", async () => {
  await withDialog(machines, "codex", async ({ click, agentTrigger, agentOptions }) => {
    assert.match(agentTrigger()?.getAttribute("aria-label") ?? "", /^Agent: Codex/);
    await click(agentTrigger());
    assert.deepEqual(agentOptions(), ["Codex", "Antigravity", "Claude"]);
  });
});

test("an agy default falls back to the first option on a machine without agy", async () => {
  await withDialog({ ...machines, defaultMachine: "beta" }, "agy", async ({ click, agentTrigger, agentOptions }) => {
    assert.match(agentTrigger()?.getAttribute("aria-label") ?? "", /^Agent: Claude/);
    await click(agentTrigger());
    assert.deepEqual(agentOptions(), ["Claude", "Codex"]);
  });
});

test("an agy default is applied again when the machine changes to one that reports agy", async () => {
  await withDialog({ ...machines, defaultMachine: "beta" }, "agy", async ({ agentTrigger, chooseMachine }) => {
    assert.match(agentTrigger()?.getAttribute("aria-label") ?? "", /^Agent: Claude/);
    await chooseMachine("alpha");
    assert.match(agentTrigger()?.getAttribute("aria-label") ?? "", /^Agent: Antigravity/);
    await chooseMachine("beta");
    assert.match(agentTrigger()?.getAttribute("aria-label") ?? "", /^Agent: Claude/);
  });
});

test("an explicit pick is kept across a machine change that still lists it", async () => {
  await withDialog(machines, undefined, async ({ container, click, agentTrigger, chooseMachine }) => {
    await click(agentTrigger());
    await click([...container.querySelectorAll('button[role="option"]')].find(option => option.getAttribute("aria-label") === "Codex"));
    await chooseMachine("beta");
    assert.match(agentTrigger()?.getAttribute("aria-label") ?? "", /^Agent: Codex/);
  });
});

test("an agy default is preselected on a machine that reports agy", async () => {
  await withDialog(machines, "agy", async ({ agentTrigger }) => {
    assert.match(agentTrigger()?.getAttribute("aria-label") ?? "", /^Agent: Antigravity/);
  });
});

test("creating an agy session sends agent agy and no provider account", async () => {
  await withDialog(machines, "agy", async ({ container, click, submitted }) => {
    assertNoElement(container, 'button[role="combobox"][aria-label*="account"]');
    await click([...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "Create"));
    assert.deepEqual(submitted(), { machine: "alpha", body: { agent: "agy" } });
  });
});

test("a chosen agy falls back when the machine changes to one without it", async () => {
  await withDialog(machines, undefined, async ({ container, click, agentTrigger, chooseMachine, submitted }) => {
    await click(agentTrigger());
    await click([...container.querySelectorAll('button[role="option"]')].find(option => option.getAttribute("aria-label") === "Antigravity"));
    assert.match(agentTrigger()?.getAttribute("aria-label") ?? "", /^Agent: Antigravity/);
    await chooseMachine("beta");
    assert.match(agentTrigger()?.getAttribute("aria-label") ?? "", /^Agent: Claude/);
    await click([...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "Create"));
    assert.deepEqual(submitted(), { machine: "beta", body: { agent: "claude" } });
  });
});

test("Resume by ID does not offer agy and leaves a chosen agy for the first option", async () => {
  await withDialog(machines, "agy", async ({ container, click, agentTrigger, agentOptions }) => {
    await click([...container.querySelectorAll('button[role="radio"]')].find(button => button.textContent?.trim() === "Resume by ID"));
    assert.match(agentTrigger()?.getAttribute("aria-label") ?? "", /^Agent: Claude/);
    await click(agentTrigger());
    assert.deepEqual(agentOptions(), ["Claude", "Codex"]);
  });
});

test("the default harness setting is a Settings field that persists the choice", async () => {
  const window = new Window({ url: "http://localhost" });
  const names = ["window", "document", "Element", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "Event", "MouseEvent", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = Object.fromEntries(names.map(name => [name, globalThis[name]]));
  Object.assign(globalThis, {
    window, document: window.document, Element: window.Element, HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
    HTMLSelectElement: window.HTMLSelectElement, Event: window.Event, MouseEvent: window.MouseEvent,
    localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  try {
    const { Settings } = await ssr.loadModule<typeof import("../src/Settings.tsx")>("/src/Settings.tsx");
    const mount = () => act(async () => root.render(createElement(Settings, {
      variant: "manage", machines: [], machineColors: {}, defaultAutoResume: false, attentionAlerts: false,
      terminalRenderMode: "realtime", terminalSelectedPaneRealtime: true,
      onMachineColorChange() {}, onMachineColorReset() {}, onDefaultAutoResumeChange() {}, onAttentionAlertsChange() {},
      onTerminalRenderModeChange() {}, onTerminalSelectedPaneRealtimeChange() {}, openAccess: false, onSignedOut() {},
    })));
    await mount();
    const field = () => container.querySelector<HTMLSelectElement>('select[aria-label="Default harness"]');
    assert.ok(field());
    assert.deepEqual([...field()!.options].map(option => option.value), ["claude", "agy", "codex"]);
    assert.equal(field()!.value, "claude", "claude is the default");
    field()!.value = "codex";
    await act(async () => field()!.dispatchEvent(new window.Event("change", { bubbles: true })));
    assert.equal(window.localStorage.getItem("ac.defaultHarness"), "codex");
    await act(async () => root.render(null));
    await mount();
    assert.equal(field()!.value, "codex", "the choice survives a reload");
    window.localStorage.setItem("ac.defaultHarness", "gemini");
    await act(async () => root.render(null));
    await mount();
    assert.equal(field()!.value, "claude", "an unknown stored value is the default");
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    await window.happyDOM.close();
  }
});
