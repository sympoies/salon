import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { SessionModeChoice } from "@agent-console/shared/api";
import type { CreateDialogProps } from "../src/CreateDialog.tsx";
import type { CreateBody } from "../src/types.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

const ssr = createUiSsrHarness();
after(async () => { await ssr.close(); });

const GROUP = '[role="radiogroup"][aria-label="Runs as"]';
const both = (preset: SessionModeChoice["default"]): SessionModeChoice => ({ default: preset, modes: [{ id: "terminal", supported: true }, { id: "structured", supported: true }] });
const terminalOnly = (reason_code: string): SessionModeChoice => ({ default: "terminal", modes: [{ id: "terminal", supported: true }, { id: "structured", supported: false, reason_code }] });
const AGY: SessionModeChoice = { default: "structured", modes: [{ id: "terminal", supported: false, reason_code: "terminal-not-supported" }, { id: "structured", supported: true }] };

async function openForm(props: Partial<CreateDialogProps>) {
  const { CreateDialog } = await ssr.loadModule<typeof import("../src/CreateDialog.tsx")>("/src/CreateDialog.tsx");
  const window = new Window({ url: "http://localhost" });
  const names = ["window", "document", "Element", "HTMLElement", "Event", "MouseEvent", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = Object.fromEntries(names.map(name => [name, globalThis[name]]));
  Object.assign(globalThis, { window, document: window.document, Element: window.Element, HTMLElement: window.HTMLElement, Event: window.Event, MouseEvent: window.MouseEvent, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div") as unknown as HTMLElement;
  (window.document.body as unknown as HTMLElement).append(container);
  const root = createRoot(container);
  const created: CreateBody[] = [];
  const render = (next: Partial<CreateDialogProps>) => act(async () => root.render(createElement(CreateDialog, {
    machines: ["maple"], busy: false, onCreate: (_machine, body) => { created.push(body); }, onClose: () => {}, ...next,
  })));
  await render(props);
  const click = async (element: Element | null | undefined) => {
    assert.ok(element);
    await act(async () => { element.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event); });
  };
  const button = (text: string) => [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === text);
  return {
    container, created, render, click, button,
    mode: (label: string) => [...container.querySelectorAll<HTMLButtonElement>(`${GROUP} button`)].find(item => item.textContent === label),
    selected: () => container.querySelector(`${GROUP} [aria-checked="true"]`)?.textContent ?? null,
    async choose(select: string, label: string) {
      await click(container.querySelector(`button[role="combobox"][aria-label^="${select}:"]`));
      await click([...container.querySelectorAll('button[role="option"]')].find(item => item.textContent?.trim() === label));
    },
    async close() { await act(async () => root.unmount()); Object.assign(globalThis, previous); await window.happyDOM.close(); },
  };
}

test("Claude with both modes preselects the reported default and sends the picked mode", async () => {
  const f = await openForm({ sessionModesByMachine: { maple: { claude: both("terminal") } } });
  try {
    assert.equal(f.selected(), "Terminal");
    assert.match(f.container.textContent ?? "", /you talk to it in the message box, and it has no terminal/);
    await f.click(f.button("Create"));
    await f.click(f.mode("Structured"));
    assert.equal(f.selected(), "Structured");
    await f.click(f.button("Create"));
    assert.deepEqual(f.created, [{ agent: "claude", session_mode: "terminal" }, { agent: "claude", session_mode: "structured" }]);
  } finally { await f.close(); }
});

test("agy selects Structured and shows why Terminal is disabled", async () => {
  const f = await openForm({ agyCreateMachines: new Set(["maple"]), sessionModesByMachine: { maple: { agy: AGY } } });
  try {
    await f.choose("Agent", "Antigravity");
    assert.equal(f.selected(), "Structured");
    const terminal = f.mode("Terminal");
    assert.equal(terminal?.disabled, true);
    const reason = f.container.querySelector(`#${terminal?.getAttribute("aria-describedby")}`);
    assert.equal(reason?.textContent, "Terminal is unavailable. This agent does not run in a terminal.");
    await f.click(f.button("Create"));
    assert.deepEqual(f.created, [{ agent: "agy", session_mode: "structured" }]);
  } finally { await f.close(); }
});

test("Codex, a host without modes and Resume by ID show no choice and send no mode", async () => {
  const f = await openForm({ sessionModesByMachine: { maple: { claude: both("structured") } } });
  try {
    await f.choose("Agent", "Codex");
    assertNoElement(f.container, GROUP);
    await f.click(f.button("Create"));
    await f.choose("Agent", "Claude");
    assert.equal(f.selected(), "Structured");
    await f.click(f.button("Resume by ID"));
    assertNoElement(f.container, GROUP);
    await f.click(f.button("New"));
    await f.render({ sessionModesByMachine: {} });
    assertNoElement(f.container, GROUP);
    await f.click(f.button("Create"));
    assert.deepEqual(f.created, [{ agent: "codex" }, { agent: "claude" }]);
  } finally { await f.close(); }
});

test("a null default selects nothing and blocks Create until the user picks a supported mode", async () => {
  const f = await openForm({ sessionModesByMachine: { maple: { claude: both(null) } } });
  try {
    assert.equal(f.selected(), null);
    assert.equal(f.button("Create")?.disabled, true);
    await f.click(f.button("Create"));
    assert.deepEqual(f.created, []);
    await f.click(f.mode("Terminal"));
    assert.equal(f.button("Create")?.disabled, false);
    await f.click(f.button("Create"));
    assert.deepEqual(f.created, [{ agent: "claude", session_mode: "terminal" }]);
  } finally { await f.close(); }
});

test("a launch profile uses its own modes, and one without modes shows no choice", async () => {
  const f = await openForm({
    sessionModesByMachine: { maple: { claude: both("structured") } },
    agentProfilesByMachine: { maple: [
      { id: "work", label: "Work profile", agent: "claude", session_modes: terminalOnly("profile-not-supported") },
      { id: "old", label: "Old profile", agent: "claude" },
    ] },
  });
  try {
    await f.choose("Agent", "Work profile");
    assert.equal(f.selected(), "Terminal");
    assert.equal(f.mode("Structured")?.disabled, true);
    assert.match(f.container.textContent ?? "", /Launch profiles run in a terminal only\./);
    await f.click(f.button("Create"));
    await f.choose("Agent", "Old profile");
    assertNoElement(f.container, GROUP);
    await f.click(f.button("Create"));
    assert.deepEqual(f.created, [{ agent: "claude", agent_profile: "work", session_mode: "terminal" }, { agent: "claude", agent_profile: "old" }]);
  } finally { await f.close(); }
});

test("an unknown reason code gets the general text", async () => {
  const f = await openForm({ sessionModesByMachine: { maple: { claude: terminalOnly("future-reason") } } });
  try {
    assert.match(f.container.textContent ?? "", /Structured is unavailable\. This mode is not available on this machine\./);
    assert.doesNotMatch(f.container.textContent ?? "", /future-reason/);
  } finally { await f.close(); }
});

test("a picked mode that becomes unsupported clears the selection instead of moving to the other mode", async () => {
  const f = await openForm({ sessionModesByMachine: { maple: { claude: both("terminal") } } });
  try {
    await f.click(f.mode("Structured"));
    await f.render({ sessionModesByMachine: { maple: { claude: terminalOnly("provider-cli-missing") } } });
    assert.equal(f.selected(), null);
    assert.equal(f.button("Create")?.disabled, true);
  } finally { await f.close(); }
});

test("changing the agent or the machine drops an earlier pick", async () => {
  const modes = { claude: both("terminal") };
  const props = { machines: ["maple", "cedar"], sessionModesByMachine: { maple: modes, cedar: modes } };
  const f = await openForm(props);
  try {
    await f.click(f.mode("Structured"));
    await f.choose("Agent", "Codex");
    await f.choose("Agent", "Claude");
    assert.equal(f.selected(), "Terminal");
    await f.click(f.mode("Structured"));
    await f.choose("Machine", "cedar");
    assert.equal(f.selected(), "Terminal");
  } finally { await f.close(); }
});
