import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { createUiSsrHarness } from "./support/ssr.ts";

const snapshot = (enabled = true) => ({ ok: true, machines: [
  { name: "fixture-host", enabled, active: enabled, last_change: null },
] });
interface FixtureApi {
  list(): Promise<unknown>;
  write(...args: unknown[]): Promise<unknown>;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function fixture(api: FixtureApi) {
  const globals = globalThis as typeof globalThis & { __hostPreferenceLifecycleApi?: FixtureApi };
  const window = new Window({ url: "http://localhost" });
  const previous = { window: globalThis.window, document: globalThis.document,
    Element: globalThis.Element, HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event, MouseEvent: globalThis.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, Element: window.Element,
    HTMLElement: window.HTMLElement, Event: window.Event, MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true });
  globals.__hostPreferenceLifecycleApi = api;
  const harness = createUiSsrHarness([{
    name: "host-preference-lifecycle-api",
    transform(code, id) {
      if (!id.endsWith("/src/api.ts")) return;
      return code.replace("export async function listMachinePreferences(", "export async function originalListMachinePreferences(")
        .replace("export async function updateMachinePreference(", "export async function originalUpdateMachinePreference(")
        .replace("export async function listSessions(", "export async function originalListSessions(") + `
        export const listMachinePreferences = () => globalThis.__hostPreferenceLifecycleApi.list();
        export const updateMachinePreference = (...args) => globalThis.__hostPreferenceLifecycleApi.write(...args);
        export const listSessions = async () => ({ok:true,sessions:[],machines:[{name:"fixture-host",ok:true}]});
      `;
    },
  }]);
  const storage = await harness.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
  storage.setPrincipalStorageNamespace(null);
  const { HostPreferencesSettings } = await harness.loadModule<{
    HostPreferencesSettings: ComponentType<{ machines: readonly string[] }>;
  }>("/src/HostPreferencesSettings.tsx");
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  return { window, container, storage,
    async mount(machines: readonly string[]) {
      await act(async () => root.render(createElement(HostPreferencesSettings, { machines })));
    },
    async close() {
      await act(async () => root.unmount());
      storage.setPrincipalStorageNamespace(null);
      await harness.close();
      delete globals.__hostPreferenceLifecycleApi;
      Object.assign(globalThis, previous);
      await window.happyDOM.close();
    },
  };
}

test("successful slow polling progresses without overlapping refresh generations", async () => {
  const requests: Array<ReturnType<typeof deferred<unknown>>> = [];
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  const handle = {} as ReturnType<typeof setInterval>;
  let tick: (() => void) | undefined;
  globalThis.setInterval = ((callback: () => void, delay: number, ...args: unknown[]) => {
    if (delay === 4000) { tick = callback; return handle; }
    return Reflect.apply(originalSet, globalThis, [callback, delay, ...args]);
  }) as typeof setInterval;
  globalThis.clearInterval = ((value: ReturnType<typeof setInterval>) => {
    if (value !== handle) originalClear(value);
  }) as typeof clearInterval;
  const mounted = await fixture({ list: () => {
    const request = deferred<unknown>(); requests.push(request); return request.promise;
  }, write: async () => ({ ok: true }) });
  try {
    await mounted.mount(["fixture-host"]);
    assert.equal(requests.length, 1);
    assert.equal(typeof tick, "function");
    await act(async () => { tick?.(); tick?.(); });
    await act(async () => requests[0]?.resolve(snapshot()));
    assert.equal(Boolean(mounted.container.querySelector('[aria-label="Disable fixture-host"]')), true,
      "the successful request must render even after more than one poll interval");
    assert.equal(requests.length, 1, "ticks do not supersede an in-flight snapshot");
    await act(async () => tick?.());
    assert.equal(requests.length, 2, "polling continues after completion");
    await act(async () => requests[1]?.resolve(snapshot(false)));
    assert.equal(Boolean(mounted.container.querySelector('[aria-label="Enable fixture-host"]')), true);
  } finally {
    await act(async () => { for (const request of requests) request.resolve(snapshot()); });
    await mounted.close();
    globalThis.setInterval = originalSet;
    globalThis.clearInterval = originalClear;
  }
});

// #1003: a refused change says why, instead of only "Try again".
test("#1003 a refused host preference change names the cause", async () => {
  const mounted = await fixture({ list: async () => snapshot(), write: async () => ({ ok: false, error: "cross-origin request refused" }) });
  try {
    mounted.storage.setPrincipalStorageNamespace("principal-a");
    await mounted.mount(["fixture-host"]);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const toggle = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Disable fixture-host"]');
    assert.ok(toggle, "the host can be disabled");
    await act(async () => toggle.click());
    const input = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Host preference reason"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(mounted.window.HTMLInputElement.prototype, "value")!.set!.call(input, "Retired hardware");
      input.dispatchEvent(new mounted.window.Event("input", { bubbles: true }) as unknown as Event);
    });
    const apply = [...mounted.container.querySelectorAll("button")].find(row => row.textContent === "Apply to all devices")!;
    await act(async () => { apply.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.match(mounted.container.querySelector('[role="alert"]')?.textContent ?? "", /cross-origin request refused/);
  } finally { await mounted.close(); }
});

// #1002: Account hosts shows the host state, not its latest audit receipt.
test("#1002 Account hosts does not render a host's audit receipt", async () => {
  const change = { actor: "principal:fixture-owner", reason: "Planned maintenance", at: "2026-10-13T00:00:00.000Z", revision: 1 };
  const mounted = await fixture({ list: async () => ({ ok: true, machines: [
    { name: "fixture-host", enabled: false, active: false, last_change: change },
  ] }), write: async () => ({ ok: true }) });
  try {
    await mounted.mount(["fixture-host"]);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.ok(mounted.container.querySelector('button[aria-label="Enable fixture-host"]'), "the host switch still renders");
    const text = mounted.container.textContent ?? "";
    assert.match(text, /Disabled/, "the host state still renders");
    for (const value of [change.reason, change.actor, change.at]) assert.equal(text.includes(value), false, `audit receipt value is hidden: ${value}`);
  } finally { await mounted.close(); }
});
