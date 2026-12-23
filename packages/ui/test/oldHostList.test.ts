import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import { createUiSsrHarness } from "./support/ssr.ts";

const oldKey = "ac.enabledMachines.optIn";
const scopedOldKey = `agent-console.principal.fixture-viewer.${oldKey}`;
const globals = globalThis as typeof globalThis & { __oldHostListWrites?: unknown[][] };

const boundaries: Plugin = {
  name: "old-host-list-boundaries", enforce: "pre",
  resolveId(id, importer) {
    if (!importer?.includes("/src/")) return;
    if (id === "./Dashboard.tsx") return "\0old-host-list-dashboard";
    if (id === "./ShellPage.tsx") return "\0old-host-list-shell";
  },
  load(id) {
    if (id === "\0old-host-list-shell") return "export function ShellPage() { return null; }";
    if (id === "\0old-host-list-dashboard") return `
      import React from "react";
      export function Dashboard({ onSettings }) {
        return React.createElement("div", { "data-dashboard": "" },
          React.createElement("button", { onClick: () => onSettings(), "aria-label": "Open Settings" }),
          React.createElement("button", { onClick: () => onSettings("account-hosts"), "aria-label": "Open Account hosts" }));
      }
    `;
  },
  transform(code, id) {
    if (!id.endsWith("/src/api.ts")) return;
    for (const name of ["getAuthStatus", "listMachineNames", "listMachinePreferences", "updateMachinePreference", "listSessions"]) {
      code = code.replace(`export async function ${name}(`, `export async function original_${name}(`);
    }
    return code + `
      export const getAuthStatus = async () => ({ authenticated: true, openAccess: true, principal: { id: "fixture-viewer", permissions: [] } });
      export const listMachineNames = async () => ["fixture-a", "fixture-b"];
      export const listMachinePreferences = async () => ({ ok: true, machines: ["fixture-a", "fixture-b"]
        .map(name => ({ name, enabled: true, active: true, last_change: null })) });
      export const updateMachinePreference = async (...args) => { globalThis.__oldHostListWrites.push(args); return { ok: true }; };
      export const listSessions = async () => ({ ok: true, sessions: [], machines: [] });
    `;
  },
};

async function mountApp(seed: (storage: Window["localStorage"]) => void) {
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window, document: globalThis.document, Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement, Event: globalThis.Event, MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, { window, document: window.document, Element: window.Element,
    HTMLElement: window.HTMLElement, Event: window.Event, MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent, IS_REACT_ACT_ENVIRONMENT: true });
  const writes: unknown[][] = globals.__oldHostListWrites = [];
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const ssr = createUiSsrHarness([boundaries]);
  const storage = await ssr.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
  storage.setPrincipalStorageNamespace(null);
  seed(window.localStorage);
  const waitFor = async (selector: string) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const found = container.querySelector<HTMLElement>(selector);
      if (found) return found;
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
    return assert.fail(`${selector} did not appear`);
  };
  const { default: App } = await ssr.loadModule<typeof import("../src/App.tsx")>("/src/App.tsx");
  await act(async () => root.render(createElement(App)));
  return {
    window, container, writes, waitFor,
    async open(label: string) {
      const button = await waitFor(`[aria-label="${label}"]`);
      await act(async () => button.click());
      await waitFor('[aria-label="Disable fixture-a"]');
    },
    async close() {
      await act(async () => root.unmount());
      storage.setPrincipalStorageNamespace(null);
      await ssr.close();
      delete globals.__oldHostListWrites;
      Object.assign(globalThis, previous);
      await window.happyDOM.close();
    },
  };
}

for (const [label, list] of [["an empty", "[]"], ["an unknown-name", '["retired-host"]']] as const) {
  test(`#1307 ${label} old host list never changes account preferences and is removed at sign-in`, { timeout: 15_000 }, async () => {
    const app = await mountApp(storage => { storage.setItem(oldKey, list); storage.setItem(scopedOldKey, list); });
    try {
      await app.open("Open Settings");
      const offer = [...app.container.querySelectorAll("button")].find(button => button.textContent === "Import device preference");
      await act(async () => { offer?.click(); await new Promise(resolve => setTimeout(resolve, 20)); });
      assert.deepEqual(app.writes, [], "an old device list writes no account preference");
      assert.equal(Boolean(offer), false, "Settings does not offer the import");
      assert.equal(app.window.localStorage.getItem(scopedOldKey), null);
      assert.equal(app.window.localStorage.getItem(oldKey), null);
    } finally { await app.close(); }
  });
}

test("#1307 the Account hosts link opens Settings on the host switches, whatever category was open last", { timeout: 15_000 }, async () => {
  const app = await mountApp(storage => storage.setItem("agent-console.principal.fixture-viewer.ac.settingsCategory", "Display"));
  const scrolled: (string | null)[] = [];
  app.window.HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.getAttribute("aria-label")); };
  try {
    await app.open("Open Account hosts");
    const section = await app.waitFor('[aria-label="Account host preferences"]');
    assert.equal(Boolean(section.closest("[hidden]")), false, "the category that holds Account hosts is open");
    assert.deepEqual(scrolled, ["Account host preferences"]);
  } finally { await app.close(); }
});
