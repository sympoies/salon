import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import { assertNoElement } from "./support/domAssert.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

declare global { var __connectAppStatus: unknown; var __startupResponse: () => Response; }

const fixture: Plugin = {
  name: "connect-app-boundaries", enforce: "pre",
  resolveId(id, importer) {
    if (!importer?.includes("/src/")) return;
    if (id === "./Dashboard.tsx") return "\0connect-dashboard";
    if (id === "./ShellPage.tsx") return "\0connect-shell";
  },
  load(id) {
    if (id === "\0connect-shell") return "export function ShellPage() { return null; }";
    if (id === "\0connect-dashboard") return `
      import React from "react";
      export function Dashboard() { return React.createElement("div", { "data-testid": "dashboard" }); }
    `;
  },
};

const mockStatus: Plugin = {
  name: "connect-status",
  transform(code, id) {
    if (!id.endsWith("/src/api.ts")) return;
    return code.replace("export async function getAuthStatus(", "export async function fixtureOriginalGetAuthStatus(")
      .replace("export async function listMachineNames(", "export async function fixtureOriginalListMachineNames(") + `
      export const getAuthStatus = async () => globalThis.__connectAppStatus;
      export const listMachineNames = async () => [];
    `;
  },
};

const nativeFixture: Plugin = {
  name: "startup-http", enforce: "pre",
  resolveId(id) {
    if (id === "@tauri-apps/plugin-http") return "\0startup-http";
  },
  load(id) {
    if (id === "\0startup-http") return `
      export const fetch = async url => url.endsWith("/api/auth/status")
        ? globalThis.__startupResponse() : Response.json({ ok: true });
    `;
  },
};

async function mountNative(saved = false) {
  const window = new Window({ url: "http://localhost" });
  Object.assign(window, { __TAURI_INTERNALS__: {}, agentConsoleAndroidBoot: { elapsedMs: () => 500 } });
  const previous = {
    window: globalThis.window, document: globalThis.document, Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement, Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, { window, document: window.document, Element: window.Element,
    HTMLElement: window.HTMLElement, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const ssr = createUiSsrHarness({ plugins: [fixture, saved ? nativeFixture : mockStatus], ssr: { noExternal: ["@tauri-apps/plugin-http"] } });
  const waitFor = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (condition()) return;
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
    assert.fail("native connect fixture did not settle");
  };
  const cleanup = async () => {
    await act(async () => root.unmount());
    await ssr.close();
    Object.assign(globalThis, previous);
    await window.happyDOM.close();
  };
  try {
    const { default: App } = await ssr.loadModule<typeof import("../src/App.tsx")>("/src/App.tsx");
    const runtime = await ssr.loadModule<typeof import("../src/runtime.ts")>("/src/runtime.ts");
    if (saved) await runtime.saveConnectionValues("https://console.example.test", "saved-fixture");
    await act(async () => root.render(createElement(StrictMode, null, createElement(App))));
    return { window, container, runtime, waitFor, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test("native App: a rejected Connect shows its outcome, a later successful Connect leaves onboarding", { timeout: 15_000 }, async () => {
  const { window, container, waitFor, cleanup } = await mountNative();
  try {
    await waitFor(() => container.querySelector('[data-testid="console-sign-in"]') !== null);
    const submit = async (tokenText: string) => {
      const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setValue.call(container.querySelector('input[type="url"]'), "https://new.example.test:8791");
      setValue.call(container.querySelector('[data-testid="console-access-token"]'), tokenText);
      await act(async () => container.querySelector("form")!
        .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    };
    globalThis.__connectAppStatus = { authenticated: false, openAccess: false, principal: null, connectFailure: "rejected" };
    await submit("fixture-wrong-token");
    await waitFor(() => /token was rejected/i.test(container.querySelector('[role="alert"]')?.textContent ?? ""));
    assertNoElement(container, '[data-testid="dashboard"]');
    globalThis.__connectAppStatus = { authenticated: true, openAccess: false, principal: { id: "viewer", permissions: [] } };
    await submit("fixture-right-token");
    await waitFor(() => container.querySelector('[data-testid="dashboard"]') !== null);
    assertNoElement(container, '[data-testid="console-sign-in"]', "onboarding is left");
  } finally {
    await cleanup();
  }
});

for (const [failure, trigger] of [
  ["timeout", "Retry"], ["network", "online"], ["server", "focus"], ["server", "timer"], ["network", "edit"],
] as const) {
  test(`native startup recovers from ${failure} via ${trigger}`, { timeout: 20_000 }, async () => {
    globalThis.__startupResponse = () => {
      if (failure === "timeout") throw new DOMException("Timed out", "TimeoutError");
      if (failure === "network") throw new TypeError("Offline");
      return new Response("Unavailable", { status: 502 });
    };
    const { window, container, runtime, waitFor, cleanup } = await mountNative(true);
    try {
      await waitFor(() => Boolean(container.querySelector(".login-card")));
      const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent === label);
      assert.match(container.textContent, failure === "timeout" ? /timed out/i : /could not reach/i);
      assert.ok(button("Retry"), "startup offers Retry");
      assertNoElement(container, 'input[type="password"]');
      assert.equal(runtime.loadToken(), "saved-fixture");
      if (trigger === "edit") {
        await act(async () => button("Edit connection")!.click());
        container.querySelector("input[type=url]")!.value = "https://replacement.example.test";
        container.querySelector("input[type=password]")!.value = "replacement-fixture";
        await act(async () => container.querySelector("form")!
          .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
        assert.equal(runtime.loadServerUrl(), "https://replacement.example.test");
        assert.equal(runtime.loadToken(), "replacement-fixture");
        return;
      }
      globalThis.__startupResponse = () => Response.json({ ok: true, authenticated: true, principal: { id: "viewer", permissions: [] } });
      await act(async () => {
        if (trigger === "Retry") button("Retry")!.click();
        else if (trigger === "timer") await new Promise(resolve => setTimeout(resolve, 5_100));
        else window.dispatchEvent(new window.Event(trigger));
      });
      await waitFor(() => Boolean(container.querySelector('[data-testid="dashboard"]')));
      assert.equal(runtime.loadToken(), "saved-fixture");
    } finally {
      await cleanup();
    }
  });
}

test("native startup clears a refused credential and shows Connect", async () => {
  globalThis.__startupResponse = () => Response.json({ ok: true, authenticated: false });
  const { container, runtime, waitFor, cleanup } = await mountNative(true);
  try {
    await waitFor(() => Boolean(container.querySelector('[data-testid="console-sign-in"]')));
    assert.equal(runtime.loadToken(), "");
    assert.match(container.textContent, /device was signed out/i);
  } finally {
    await cleanup();
  }
});

for (const status of [401, 403, 200, "200 with malformed JSON"] as const) {
  test(`native startup and retry keep the credential after an inconclusive HTTP ${status}`, async () => {
    let checks = 0;
    globalThis.__startupResponse = () => {
      checks++;
      if (typeof status === "string") return new Response("{", { status: 200 });
      return Response.json({ authenticated: false }, { status });
    };
    const { container, runtime, waitFor, cleanup } = await mountNative(true);
    try {
      const retry = () => [...container.querySelectorAll("button")].find(item => item.textContent === "Retry");
      await waitFor(() => Boolean(container.querySelector(".login-card")));
      assert.equal(runtime.loadToken(), "saved-fixture");
      assert.ok(retry(), "an incomplete status response offers Retry");
      await act(async () => retry()!.click());
      await waitFor(() => checks === 2 && Boolean(retry()));
      assert.equal(runtime.loadToken(), "saved-fixture");
      assert.match(container.textContent, /Edit connection/);
    } finally {
      await cleanup();
    }
  });
}
