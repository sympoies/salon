import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import { createUiSsrHarness } from "./support/ssr.ts";

const code = "ABCDEFGHJKLMNPQRSTUV";
const link = `https://pairing.example.test:9443/#pair=${code}`;
type Runtime = typeof import("../src/runtime.ts") & { importPairingLink(url: string): void };

async function waitFor(condition: () => boolean, description: string) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${description}`);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
  }
}

async function fixture(status?: (url: string) => Response | Promise<Response>) {
  const window = new Window({ url: "http://tauri.localhost" });
  Object.assign(window, { agentConsoleAndroidBoot: { elapsedMs: () => 500 } });
  const globals = { window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
    Element: window.Element, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
    Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const calls: { url: string; init: RequestInit & { maxRedirections?: number } }[] = [];
  let release!: () => void;
  let entered!: () => void;
  let exchangeHandled = false;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const exchanged = new Promise<void>(resolve => { entered = resolve; });
  const credential = `salon_device_${"X".repeat(43)}`;
  const transport = async (url: string, init: RequestInit & { maxRedirections?: number }) => {
    if (status && url.endsWith("/api/auth/status")) return status(url);
    if (!url.includes("/pairings/")) return Response.json({ ok: true, authenticated: false, openAccess: false });
    calls.push({ url, init });
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/claim")) return Response.json({ data: { id: "pairing-fixture", principal: "example-principal",
      challenge: body.challenge, origin: new URL(url).origin, delivery: "native", verification: "ABCDEFGH", expires_at: Date.now() + 300_000 } });
    entered(); await pending;
    const issued = { data: { id: "device-fixture", principal: "example-principal", credential, expires_at: Date.now() + 86_400_000 } };
    // The body resolves in microtasks, so the recipient has installed or dropped the credential before this macrotask runs.
    setImmediate(() => { exchangeHandled = true; });
    return Object.assign(Response.json(issued), { json: async () => issued });
  };
  Object.assign(globalThis, { __pairingLinkFetch: transport });
  const boundary: Plugin = { name: "pairing-link-transport", enforce: "pre",
    resolveId(id) {
      if (status && id === "./Dashboard.tsx") return "\0pairing-dashboard";
      if (id === "@tauri-apps/plugin-http") return "\0pairing-link-http";
      if (id.endsWith("TerminalPane.tsx")) return "\0pairing-link-terminal";
    },
    load(id) {
      if (id === "\0pairing-dashboard") return 'export function Dashboard(){return "Paired dashboard"}';
      if (id === "\0pairing-link-http") return "export const fetch=(url,init)=>globalThis.__pairingLinkFetch(url,init);";
      if (id === "\0pairing-link-terminal") return "export function TerminalPane(){return null}";
    },
  };
  const harness = createUiSsrHarness({ plugins: [boundary], ssr: { noExternal: ["@tauri-apps/plugin-http"] } });
  const container = window.document.createElement("div"); window.document.body.append(container);
  const root = createRoot(container);
  const runtime = await harness.loadModule<Runtime>("/src/runtime.ts");
  runtime.saveServerUrl("https://previous.example.test"); runtime.saveToken("previous-synthetic-token");
  return { window, harness, container, root, runtime, calls, credential, release, exchanged, exchangeHandled: () => exchangeHandled,
    async close() {
      release(); await act(async () => root.unmount()); await harness.close();
      for (const [key, descriptor] of previous) descriptor ? Object.defineProperty(globalThis, key, descriptor) : Reflect.deleteProperty(globalThis, key);
      Reflect.deleteProperty(globalThis, "__pairingLinkFetch"); await window.happyDOM.close();
    } };
}

test("browser landing keeps both code forms while native import rejects grouped URLs", async () => {
  const f = await fixture();
  try {
    const grouped = code.match(/.{4}/g)!.join("-");
    const landing = await f.harness.loadModule<typeof import("../src/pairingLanding.ts")>("/src/pairingLanding.ts");
    for (const value of [code, grouped]) {
      f.window.location.href = `https://pairing.example.test/#pair=${value}`;
      landing.capturePairingLanding(f.window as unknown as Window);
      assert.equal(landing.landingPairingCode(), value);
      f.window.location.href = "http://tauri.localhost";
      if (value === code) {
        f.runtime.importPairingLink(link.replace(code, value));
        assert.equal(f.runtime.pendingPairingLink()?.code, code);
      } else assert.throws(() => f.runtime.importPairingLink(link.replace(code, value)), { message: "Invalid pairing link." });
    }
    for (const value of [grouped.replace("-", ""), grouped + "-", grouped.replace("-", "--"),
      grouped.toLowerCase(), grouped.replace("A", "I"), grouped.replace("ABCD-", "ABC-D")]) {
      assert.throws(() => f.runtime.importPairingLink(link.replace(code, value)), { message: "Invalid pairing link." });
    }
  } finally { await f.close(); }
});

test("native pairing imports reject malformed and non-fragment links with a fixed secret-free error", async () => {
  const f = await fixture();
  try {
    assert.equal(typeof f.runtime.importPairingLink, "function", "shells need a callable pairing-link import entry");
    for (const invalid of ["not-a-url", link.replace("https:", "http:"), link.replace("https:", "tauri:"),
      link.replace("/#", "/?"), link.replace("/#", "/?extra=1#"), link + "&extra=1",
      link.replace("/#", "/path#"), link.replace("/#", "/path/..#"), link.replace("//", "//user:password@"),
      link.replace(code, "I".repeat(20)), link.replace(code, "A".repeat(81)), `${link}${"x".repeat(2048)}`,
      `https://${"a".repeat(2048)}.example.test/#pair=${code}`,
      ` ${link}`, link.replace("https://", "https:\\"), `${link}\n`]) {
      assert.throws(() => f.runtime.importPairingLink(invalid), { message: "Invalid pairing link." });
    }
    assert.equal(f.calls.length, 0);
    assert.equal(f.runtime.loadServerUrl(), "https://previous.example.test");
    assert.equal(f.runtime.loadToken(), "previous-synthetic-token");
  } finally { await f.close(); }
});

function signedIn() {
  return Response.json({ ok: true, authenticated: true, principal: { id: "example-principal", permissions: [] } });
}

test("native startup recovers after cancelling a pending pairing link", async () => {
  let online = false;
  const f = await fixture(() => {
    if (!online) throw new TypeError("Offline");
    return signedIn();
  });
  try {
    f.runtime.importPairingLink(link);
    const { default: App } = await f.harness.loadModule<typeof import("../src/App.tsx")>("/src/App.tsx");
    await act(async () => f.root.render(createElement(StrictMode, null, createElement(App))));
    const button = (label: string) => Array.from(f.container.querySelectorAll("button")).find(b => b.textContent === label);
    await waitFor(() => Boolean(button("Sign in as example-principal")), "pairing consent");
    await act(async () => button("Cancel")!.click());
    await waitFor(() => Boolean(f.container.querySelector(".login-card")), "startup result");
    assert.ok(button("Retry"), "cancelling pairing exposes Retry");
    assert.match(f.container.textContent, /could not reach/i);
    online = true;
    await act(async () => f.window.dispatchEvent(new f.window.Event("online")));
    await waitFor(() => f.container.textContent.includes("Paired dashboard"), "automatic reconnection");
    assert.equal(f.runtime.loadToken(), "previous-synthetic-token");
  } finally { await f.close(); }
});

for (const outcome of ["retry", "502", "network error", "refusal", "success", "Android deadline"])
test(`native startup ${outcome} from the previous server leaves the paired dashboard open`, async () => {
  let checks = 0;
  const pending = Promise.withResolvers<Response>();
  const f = await fixture(url => {
    if (new URL(url).origin === new URL(link).origin) return signedIn();
    if (++checks === 1 && outcome === "retry") throw new TypeError("Offline");
    return pending.promise;
  });
  try {
    let deadline: (() => void) | undefined;
    if (outcome === "Android deadline") {
      Object.defineProperty(f.window.navigator, "userAgent", { value: "Android" });
      const schedule = f.window.setTimeout.bind(f.window);
      Object.assign(f.window, { setTimeout(callback: () => void, delay: number, ...args: unknown[]) {
        if (delay === 5_500 && !deadline) deadline = callback;
        return schedule(callback, delay, ...args);
      } });
    }
    const { default: App } = await f.harness.loadModule<typeof import("../src/App.tsx")>("/src/App.tsx");
    await act(async () => f.root.render(createElement(StrictMode, null, createElement(App))));
    const button = (label: string) => Array.from(f.container.querySelectorAll("button")).find(b => b.textContent === label);
    if (outcome === "retry") {
      await waitFor(() => Boolean(button("Retry")), "startup recovery");
      await act(async () => button("Retry")!.click());
      await waitFor(() => checks === 2, "pending retry");
    } else {
      await waitFor(() => checks === 1, "pending first check");
    }
    await act(async () => f.runtime.importPairingLink(link));
    await waitFor(() => Boolean(button("Sign in as example-principal")), "pairing consent");
    await act(async () => { button("Sign in as example-principal")!.click(); await f.exchanged; f.release(); });
    await waitFor(() => f.container.textContent.includes("Paired dashboard"), "new dashboard");
    await act(async () => {
      if (outcome === "Android deadline") {
        assert.ok(deadline);
        deadline();
      }
      if (outcome === "network error") pending.reject(new TypeError("Offline"));
      else if (outcome === "refusal") pending.resolve(Response.json({ ok: true, authenticated: false }));
      else if (outcome === "success") pending.resolve(signedIn());
      else pending.resolve(new Response("Unavailable", { status: 502 }));
    });
    assert.equal(f.runtime.loadToken(), f.credential);
    assert.match(f.container.textContent, /Paired dashboard/, `late ${outcome} preserves the dashboard`);
  } finally { await f.close(); }
});

for (const interruption of ["none", "cancel", "connection", "replacement"]) test(`imported link reaches consent and fences credential installation (${interruption})`, async () => {
  const f = await fixture();
  try {
    assert.equal(typeof f.runtime.importPairingLink, "function", "shells need a callable pairing-link import entry");
    f.runtime.importPairingLink(link);
    const { default: App } = await f.harness.loadModule<typeof import("../src/App.tsx")>("/src/App.tsx");
    await act(async () => f.root.render(createElement(StrictMode, null, createElement(App))));
    const button = (label: RegExp) => Array.from(f.container.querySelectorAll("button")).find(b => label.test(b.textContent ?? ""))!;
    const consentShown = () => Boolean(button(/Sign in as example-principal/));
    await waitFor(consentShown, "the consent screen");
    assert.match(f.container.textContent ?? "", /https:\/\/pairing\.example\.test:9443/);
    assert.match(f.container.textContent ?? "", /example-principal/);
    assert.equal(f.calls.length, 1, "claim cannot install or exchange without recipient consent");
    assert.equal(Boolean(f.container.querySelector('[aria-label="Pairing code"]')), false, "link import needs no code typing");
    assert.equal(f.runtime.loadToken(), "previous-synthetic-token");
    assert.equal(f.runtime.loadServerUrl(), "https://previous.example.test");
    await act(async () => { button(/Sign in as example-principal/).click(); await f.exchanged; });
    if (interruption === "cancel") await act(async () => button(/^Cancel$/).click());
    if (interruption === "connection") await act(async () => f.runtime.saveServerUrl("https://changed.example.test"));
    if (interruption === "replacement") {
      await act(async () => f.runtime.importPairingLink(link.replace(code, "A".repeat(20))));
      await waitFor(consentShown, "the replacement consent screen");
    }
    await act(async () => f.release());
    await waitFor(f.exchangeHandled, "the recipient to handle the exchange response");
    if (interruption !== "replacement") await waitFor(() => f.container.querySelector('[data-testid="console-sign-in"]') !== null, "the connect screen");
    assert.equal(f.runtime.loadToken(), interruption === "none" ? f.credential : "previous-synthetic-token");
    assert.equal(f.runtime.loadServerUrl(), interruption === "none" ? "https://pairing.example.test:9443"
      : interruption === "connection" ? "https://changed.example.test" : "https://previous.example.test");
    if (interruption === "replacement") assert.ok(button(/Sign in as example-principal/), "replacement requires fresh consent");
    for (const call of f.calls) {
      assert.equal(new URL(call.url).origin, "https://pairing.example.test:9443");
      assert.equal(call.init.credentials, "omit"); assert.equal(call.init.maxRedirections, 0);
      assert.equal(call.init.redirect, "error");
      for (const header of ["authorization", "cookie", "origin"]) assert.equal(new Headers(call.init.headers).has(header), false);
      assert.equal(JSON.parse(String(call.init.body)).delivery, "native");
    }
    assert.equal(f.container.innerHTML.includes(f.credential), false);
    assert.equal(JSON.stringify(f.window.localStorage).includes(code), false);
  } finally { await f.close(); }
});

for (const outcome of ["valid", "cancel", "error", "connection", "replacement", "unmount", "invalid"]) test(`consumer Scan QR hook imports only a current successful scan (${outcome})`, async () => {
  const f = await fixture();
  try {
    const { PairingLinkContext, ScanPairingLinkButton } = await f.harness.loadModule<typeof import("../src/PairingLinkActions.tsx")>("/src/PairingLinkActions.tsx");
    let resolve!: (value: string | null) => void;
    let reject!: (reason: Error) => void;
    const scanned = new Promise<string | null>((yes, no) => { resolve = yes; reject = no; });
    await act(async () => f.root.render(createElement(PairingLinkContext.Provider, { value: { scanPairingLink: () => scanned } }, createElement(ScanPairingLinkButton))));
    await act(async () => f.container.querySelector("button")!.click());
    if (outcome === "connection") f.runtime.saveToken("replacement-synthetic-token");
    if (outcome === "replacement") f.runtime.importPairingLink(link.replace(code, "A".repeat(20)));
    if (outcome === "unmount") await act(async () => f.root.render(null));
    await act(async () => {
      if (outcome === "error") reject(new Error(link));
      else resolve(outcome === "cancel" ? null : outcome === "invalid" ? `${link} ` : link);
    });
    assert.equal(f.runtime.pendingPairingLink()?.code, outcome === "valid" ? code : outcome === "replacement" ? "A".repeat(20) : undefined);
    assert.equal(f.calls.length, 0, "scanning hands off input without performing claim or exchange itself");
    assert.equal((f.container.textContent ?? "").includes(code), false);
    if (outcome === "error" || outcome === "invalid") assert.equal(f.container.querySelector('[role="alert"]')?.textContent, "QR scan unavailable. Please try again.");
  } finally { await f.close(); }
});

test("browser Open in app hook receives the scrubbed fragment only on an explicit action before claim", async () => {
  const f = await fixture();
  try {
    f.window.location.href = `https://pairing.example.test/#pair=${code}`;
    const { capturePairingLanding } = await f.harness.loadModule<typeof import("../src/pairingLanding.ts")>("/src/pairingLanding.ts");
    capturePairingLanding(f.window as unknown as Window);
    const { PairingLinkContext } = await f.harness.loadModule<typeof import("../src/PairingLinkActions.tsx")>("/src/PairingLinkActions.tsx");
    const { PairingRecipient } = await f.harness.loadModule<typeof import("../src/PairingRecipient.tsx")>("/src/PairingRecipient.tsx");
    const received: string[] = [];
    await act(async () => f.root.render(createElement(PairingLinkContext.Provider, { value: {
      openPairingLinkInApp(url: string) { received.push(url); throw new Error(url); },
    } }, createElement(PairingRecipient, { onCancel() {}, onSignedIn() {} }))));
    assert.equal(f.window.location.hash, ""); assert.equal(received.length, 0);
    assert.throws(() => f.runtime.importPairingLink(link), { message: "Pairing link import requires a native shell." });
    await act(async () => Array.from(f.container.querySelectorAll("button")).find(button => button.textContent === "Open in app")!.click());
    assert.deepEqual(received, [`https://pairing.example.test/#pair=${code}`]);
    assert.equal(f.calls.length, 0); assert.equal(f.runtime.loadToken(), "previous-synthetic-token");
    assert.equal(f.container.querySelector('[role="alert"]')?.textContent, "App handoff unavailable. Please try again.");
  } finally { await f.close(); }
});


test("invalid replacement clears the previous import and whitespace is rejected", async () => {
  const f = await fixture();
  try {
    for (const invalid of [` ${link}`, `${link} `, `\t${link}`, `${link}\n`, link.replace("#pair=", "#pair= ")]) {
      f.runtime.importPairingLink(link);
      assert.throws(() => f.runtime.importPairingLink(invalid), { message: "Invalid pairing link." });
      assert.equal(f.runtime.pendingPairingLink(), undefined);
    }
  } finally { await f.close(); }
});

test("adapter actions appear only in their supported environment and reparse handoff links", async () => {
  const f = await fixture();
  try {
    const { PairingLinkContext, ScanPairingLinkButton, OpenPairingLinkInAppButton } = await f.harness.loadModule<typeof import("../src/PairingLinkActions.tsx")>("/src/PairingLinkActions.tsx");
    const received: string[] = [];
    const render = async (options: { scanPairingLink?: () => Promise<string | null>; openPairingLinkInApp?: (url: string) => void }, value: string | undefined) => {
      await act(async () => f.root.render(createElement(PairingLinkContext.Provider, { value: options },
        createElement(ScanPairingLinkButton), createElement(OpenPairingLinkInAppButton, { code: value, disabled: false }))));
    };
    const options = { scanPairingLink: async () => link, openPairingLinkInApp: (url: string) => { received.push(url); } };
    await render({}, code);
    assert.equal(f.container.querySelectorAll("button").length, 0);
    await render(options, code);
    assert.equal(f.container.textContent, "Scan QR");
    f.window.location.href = "https://pairing.example.test/";
    await render({}, code);
    assert.equal(f.container.querySelectorAll("button").length, 0);
    await render(options, "invalid");
    assert.equal(f.container.querySelectorAll("button").length, 0);
    await render(options, code);
    assert.equal(f.container.textContent, "Open in app");
    await act(async () => f.container.querySelector("button")!.click());
    assert.deepEqual(received, [`https://pairing.example.test/#pair=${code}`]);
  } finally { await f.close(); }
});
