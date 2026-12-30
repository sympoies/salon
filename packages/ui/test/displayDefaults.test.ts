import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import type { DisplayDefaults } from "../src/extensions.tsx";
import { createUiSsrHarness } from "./support/ssr.ts";

// #1315: a host application learns its display defaults after sign-in, so they
// arrive after the app has mounted and loaded the device's saved choices.
const scoped = (key: string) => `agent-console.principal.fixture-viewer.${key}`;
const colorsKey = scoped("ac.machineColors");
const orderKey = scoped("ac.machineOrder");

const boundaries: Plugin = {
  name: "display-defaults-boundaries", enforce: "pre",
  resolveId(id, importer) {
    if (!importer?.includes("/src/")) return;
    if (id === "./Dashboard.tsx") return "\0display-defaults-dashboard";
    if (id === "./ShellPage.tsx") return "\0display-defaults-shell";
  },
  load(id) {
    if (id === "\0display-defaults-shell") return "export function ShellPage() { return null; }";
    if (id === "\0display-defaults-dashboard") return `
      import React from "react";
      import { MachineBadge } from "/src/MachineBadge.tsx";
      export function Dashboard({ machines, machineColors, onSettings }) {
        return React.createElement("div", { "data-dashboard": machines.join(",") },
          machines.map(machine => React.createElement("div", { key: machine, "data-host": machine }, React.createElement(MachineBadge, { machine, machineColors }))),
          React.createElement("button", { onClick: () => onSettings(), "aria-label": "Open Settings" }));
      }
    `;
  },
  transform(code, id) {
    if (!id.endsWith("/src/api.ts")) return;
    for (const name of ["getAuthStatus", "listMachineNames", "listMachinePreferences", "listSessions"]) {
      code = code.replace(`export async function ${name}(`, `export async function original_${name}(`);
    }
    return code + `
      export const getAuthStatus = async () => ({ authenticated: true, openAccess: true, principal: { id: "fixture-viewer", permissions: [] } });
      export const listMachineNames = async () => ["cedar", "mesa", "summit"];
      export const listMachinePreferences = async () => ({ ok: true, machines: ["cedar", "mesa", "summit"]
        .map(name => ({ name, enabled: true, active: true, last_change: null })) });
      export const listSessions = async () => ({ ok: true, sessions: [], machines: [] });
    `;
  },
};

function liveDefaults() {
  let current: DisplayDefaults = {};
  const listeners = new Set<() => void>();
  return {
    source: {
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      snapshot: () => current,
    },
    set(next: DisplayDefaults) { current = next; for (const listener of listeners) listener(); },
  };
}

async function mountApp(saved: Record<string, unknown> = {}) {
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window, document: globalThis.document, Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement, Event: globalThis.Event, MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, { window, document: window.document, Element: window.Element,
    HTMLElement: window.HTMLElement, Event: window.Event, MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container as unknown as HTMLElement);
  const ssr = createUiSsrHarness([boundaries]);
  const storage = await ssr.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
  storage.setPrincipalStorageNamespace(null);
  for (const [key, value] of Object.entries(saved)) window.localStorage.setItem(key, JSON.stringify(value));
  const waitFor = async (selector: string) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const found = container.querySelector(selector) as unknown as HTMLElement | null;
      if (found) return found;
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
    return assert.fail(`${selector} did not appear`);
  };
  const { default: App } = await ssr.loadModule<typeof import("../src/App.tsx")>("/src/App.tsx");
  const { createUiExtensionRegistry, UiExtensionsProvider } = await ssr.loadModule<typeof import("../src/extensions.tsx")>("/src/extensions.tsx");
  const live = liveDefaults();
  const registry = createUiExtensionRegistry([{ id: "display", displayDefaults: live.source }]);
  await act(async () => root.render(createElement(UiExtensionsProvider, { registry }, createElement(App))));
  await waitFor('[data-dashboard="cedar,mesa,summit"], [data-dashboard="summit,cedar,mesa"]');
  return {
    waitFor,
    arrive: (next: DisplayDefaults) => act(async () => live.set(next)),
    order: () => container.querySelector("[data-dashboard]")!.getAttribute("data-dashboard"),
    colors: () => Object.fromEntries([...container.querySelectorAll("[data-host]")]
      .map(host => [host.getAttribute("data-host"), /--machine-accent:\s*([^;]+)/.exec(host.innerHTML)?.[1]])),
    savedColors: () => JSON.parse(window.localStorage.getItem(colorsKey) ?? "{}") as Record<string, string>,
    /** Opens Settings and picks a color without committing it; returns the input. */
    async draftColor(machine: string, color: string) {
      const open = container.querySelector('[aria-label="Open Settings"]') as unknown as HTMLElement;
      await act(async () => open.click());
      const input = await waitFor(`[aria-label="Color for ${machine}"]`) as HTMLInputElement;
      const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
      await act(async () => {
        input.focus();
        setValue.call(input, color);
        input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
        // React loads before the test window exists, so it reads typed values on key events.
        input.dispatchEvent(new window.Event("keyup", { bubbles: true }) as unknown as Event);
      });
      return input;
    },
    async pickColor(machine: string, color: string) {
      const input = await this.draftColor(machine, color);
      await act(async () => input.blur());
    },
    async close() {
      await act(async () => root.unmount());
      storage.setPrincipalStorageNamespace(null);
      await ssr.close();
      Object.assign(globalThis, previous);
      await window.happyDOM.close();
    },
  };
}

test("host order and colors follow the live source without a remount, for hosts the server lists", { timeout: 15_000 }, async () => {
  const app = await mountApp();
  try {
    assert.deepEqual([app.order(), app.colors()], ["cedar,mesa,summit", { cedar: "#82aaff", mesa: "#82aaff", summit: "#82aaff" }]);
    await app.arrive({ machineOrder: ["summit", "retired", "mesa"], machineColors: { mesa: "#ef5350", retired: "#ffffff" } });
    assert.deepEqual([app.order(), app.colors()], ["summit,mesa,cedar", { cedar: "#82aaff", mesa: "#ef5350", summit: "#82aaff" }]);
    await app.arrive({ machineOrder: ["mesa"], machineColors: { cedar: "#fff68f" } });
    assert.deepEqual([app.order(), app.colors()], ["mesa,cedar,summit", { cedar: "#fff68f", mesa: "#82aaff", summit: "#82aaff" }]);
  } finally { await app.close(); }
});

test("a saved order and saved colors win over defaults that arrive later", { timeout: 15_000 }, async () => {
  const app = await mountApp({ [orderKey]: ["summit"], [colorsKey]: { mesa: "#addb67" } });
  try {
    await app.arrive({ machineOrder: ["mesa"], machineColors: { mesa: "#ef5350", cedar: "#fff68f" } });
    assert.deepEqual([app.order(), app.colors()], ["summit,cedar,mesa", { cedar: "#fff68f", mesa: "#addb67", summit: "#82aaff" }]);
  } finally { await app.close(); }
});

test("a saved color equal to the core color survives late defaults and a later change", { timeout: 15_000 }, async () => {
  const app = await mountApp({ [colorsKey]: { mesa: "#82aaff" } });
  try {
    await app.arrive({ machineColors: { mesa: "#ef5350" } });
    assert.equal(app.colors().mesa, "#82aaff", "the saved choice still shows");
    await app.pickColor("cedar", "#123456");
    assert.deepEqual(app.savedColors(), { mesa: "#82aaff", cedar: "#123456" });
  } finally { await app.close(); }
});

test("changing another host's color before the defaults arrive keeps a saved core color", { timeout: 15_000 }, async () => {
  const app = await mountApp({ [colorsKey]: { mesa: "#82aaff" } });
  try {
    await app.pickColor("cedar", "#123456");
    assert.deepEqual(app.savedColors(), { mesa: "#82aaff", cedar: "#123456" });
    await app.arrive({ machineColors: { mesa: "#ef5350" } });
    assert.equal(app.colors().mesa, "#82aaff");
  } finally { await app.close(); }
});

test("a color being picked survives a snapshot that only adds model names", { timeout: 15_000 }, async () => {
  const app = await mountApp();
  try {
    const machineColors = { mesa: "#ef5350" };
    await app.arrive({ machineColors });
    const input = await app.draftColor("cedar", "#123456");
    await app.arrive({ machineColors: { ...machineColors }, models: { "example-model": { label: "Example Model" } } });
    assert.equal(input.value, "#123456");
    await act(async () => input.blur());
    assert.deepEqual(app.savedColors(), { cedar: "#123456" });
  } finally { await app.close(); }
});

test("a color being picked survives an update that does not change any default color", { timeout: 15_000 }, async () => {
  const app = await mountApp();
  try {
    const machineColors = { mesa: "#ef5350" };
    await app.arrive({ workspaceLabels: { alpha: "Alpha" }, machineColors });
    const input = await app.draftColor("cedar", "#123456");
    await app.arrive({ workspaceLabels: { alpha: "Alpha", beta: "Beta" }, machineColors: { ...machineColors } });
    assert.equal(input.value, "#123456");
    await act(async () => input.blur());
    assert.deepEqual(app.savedColors(), { cedar: "#123456" });
  } finally { await app.close(); }
});
