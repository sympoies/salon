import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { SettingsProps } from "../src/Settings.tsx";
import { assertNoElement } from "./support/domAssert.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import { uiSource, uiStyles } from "./support/source.ts";

const settingsSource = uiSource("Settings.tsx");
const css = uiStyles();
const ssr = createUiSsrHarness();
const cleanupStack: Array<() => Promise<void> | void> = [];

function versionSettingsProps(): SettingsProps {
  return {
    onSaved() {}, onCancel() {}, machines: [], machineColors: {},
    defaultAutoResume: false, attentionAlerts: false,
    terminalRenderMode: "realtime", terminalSelectedPaneRealtime: true,
    onMachineColorChange() {}, onMachineColorReset() {}, machineOrderSaved: false, onMachineOrderChange() {}, onMachineOrderRestore() {}, onDefaultAutoResumeChange() {},
    onAttentionAlertsChange() {},
    onTerminalRenderModeChange() {}, onTerminalSelectedPaneRealtimeChange() {},
    openAccess: true, onSignedOut() {},
  };
}

test("Settings offers manual account host toggles with a required reason for online and offline hosts", async () => {
  const writes: unknown[] = [];
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  globals.__hostPreferenceWrites = writes;
  globals.__hostPreferenceAvailable = true;
  const harness = createUiSsrHarness([{
    name: "host-preference-api-boundary",
    transform(code, id) {
      if (!id.endsWith("/src/api.ts")) return;
      return code.replace("export async function listMachinePreferences(", "export async function originalListMachinePreferences(")
        .replace("export async function updateMachinePreference(", "export async function originalUpdateMachinePreference(")
        .replace("export async function listSessions(", "export async function originalListSessions(") + `
        export const listMachinePreferences = async () => globalThis.__hostPreferenceAvailable ? ({ok:true,machines:[
          {name:"fixture-online",enabled:true,active:true,last_change:null},
          {name:"fixture-offline",enabled:true,active:true,last_change:null}]}) : ({ok:false,machines:[]});
        export const listSessions = async () => ({ok:true,sessions:[],machines:[
          {name:"fixture-online",ok:true},{name:"fixture-offline",ok:false}]});
        export const updateMachinePreference = async (...args) => {
          globalThis.__hostPreferenceWrites.push(args);
          return {ok:true,machine:{name:args[0],enabled:args[1],active:args[1],last_change:null}};
        };
      `;
    },
  }]);
  cleanupStack.push(async () => { await harness.close(); delete globals.__hostPreferenceWrites; delete globals.__hostPreferenceAvailable; });
  const { Settings } = await harness.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  await act(async () => mounted.root.render(createElement(Settings, { ...versionSettingsProps(), machines: ["fixture-online", "fixture-offline"] })));
  const section = mounted.container.querySelector('[aria-label="Account host preferences"]');
  assert.ok(section, "shared manual host preferences belong in Settings");
  assert.match(section.textContent ?? "", /Online/);
  assert.match(section.textContent ?? "", /Offline/);
  const toggle = section.querySelector<HTMLButtonElement>('[aria-label="Disable fixture-offline"]');
  assert.ok(toggle, "offline reachability does not disable manual controls");
  await act(async () => toggle.click());
  const reason = section.querySelector<HTMLInputElement>('[aria-label="Host preference reason"]');
  assert.ok(reason); assert.equal(reason.required, true);
  const save = section.querySelector<HTMLButtonElement>('[type="submit"]'); assert.ok(save);
  assert.equal(save.disabled, true); assert.equal(writes.length, 0);
  reason.value = "Planned month-long maintenance";
  await act(async () => reason.dispatchEvent(new mounted.window.Event("input", { bubbles: true })));
  assert.equal(save.disabled, false);
  await act(async () => save.click());
  assert.deepEqual(writes, [["fixture-offline", false, "Planned month-long maintenance"]]);
  globals.__hostPreferenceAvailable = false;
  await act(async () => mounted.root.render(createElement(Settings, { ...versionSettingsProps(), machines: ["fixture-online", "fixture-offline"] })));
  assert.match(section.querySelector('[role="alert"]')?.textContent ?? "", /unavailable/);
  globals.__hostPreferenceAvailable = true;
  await act(async () => mounted.root.render(createElement(Settings, { ...versionSettingsProps(), machines: ["fixture-online", "fixture-offline"] })));
  assertNoElement(section, '[role="alert"]', "a successful account refresh clears its earlier availability error");
});

test("Settings offers migration once, seeds only untouched account hosts and can discard without writes", async () => {
  const writes: unknown[] = [];
  const rows = [
    { name: "fixture-a", enabled: false, active: false, last_change: { actor: "owner-local:fixture", reason: "Owner maintenance", at: "2026-10-13T00:00:00Z", revision: 1 } },
    { name: "fixture-b", enabled: true, active: true, last_change: null as unknown },
  ];
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  globals.__hostMigrationRows = rows;
  globals.__hostMigrationWrite = (name: string, enabled: boolean, reason: string, initial: boolean) => {
    writes.push([name, enabled, reason, initial]);
    const row = rows.find(row => row.name === name)!;
    row.enabled = enabled; row.active = enabled;
    row.last_change = { actor: "principal:fixture", reason, at: "2026-10-13T00:00:01Z", revision: 1 };
  };
  const harness = createUiSsrHarness([{
    name: "host-migration-api-boundary",
    transform(code, id) {
      if (!id.endsWith("/src/api.ts")) return;
      return code.replace("export async function listMachinePreferences(", "export async function originalListMachinePreferences(")
        .replace("export async function updateMachinePreference(", "export async function originalUpdateMachinePreference(")
        .replace("export async function listSessions(", "export async function originalListSessions(") + `
        export const listMachinePreferences = async () => ({ok:true,machines:globalThis.__hostMigrationRows});
        export const listSessions = async () => ({ok:true,sessions:[],machines:[]});
        export const updateMachinePreference = async (...args) => { globalThis.__hostMigrationWrite(...args); return {ok:true}; };
      `;
    },
  }]);
  cleanupStack.push(async () => { await harness.close(); delete globals.__hostMigrationRows; delete globals.__hostMigrationWrite; });
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  const storage = await harness.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
  storage.setPrincipalStorageNamespace(null);
  const legacyKey = "ac.enabledMachines.optIn";
  mounted.window.localStorage.setItem(legacyKey, '["fixture-a","not-granted"]');
  const { Settings } = await harness.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const props = { ...versionSettingsProps(), machines: ["fixture-a", "fixture-b"] };
  await act(async () => mounted.root.render(createElement(Settings, props)));
  const button = (text: string) => [...mounted.container.querySelectorAll<HTMLButtonElement>("button")].find(row => row.textContent === text);
  assert.equal(writes.length, 0, "reading old device storage never changes account preferences");
  const apply = button("Import device preference"); assert.ok(apply);
  await act(async () => apply.click());
  assert.deepEqual(writes, [["fixture-b", false, "Imported this device's previous host preference", true]]);
  assert.equal(rows[0].enabled, false, "existing owner-local disable is preserved");
  assert.equal(mounted.window.localStorage.getItem(legacyKey), null);
  assert.equal(Boolean(button("Import device preference")), false);
  await act(async () => mounted.root.render(null));
  await act(async () => mounted.root.render(createElement(Settings, props)));
  assert.equal(Boolean(button("Import device preference")), false, "remount does not offer a completed migration");
  await act(async () => mounted.root.render(null));
  mounted.window.localStorage.removeItem("ac.machinePreferences.migrationSeen");
  mounted.window.localStorage.setItem(legacyKey, "[]");
  await act(async () => mounted.root.render(createElement(Settings, props)));
  const keep = button("Keep account preferences"); assert.ok(keep);
  await act(async () => keep.click());
  assert.equal(writes.length, 1, "discarding old intent makes no server writes");
  assert.equal(mounted.window.localStorage.getItem(legacyKey), null);
});

test("Settings offers persistent session list display with Terminal as the default", async () => {
  const { Settings } = await ssr.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const changes: string[] = [];
  const props = { ...versionSettingsProps(), onSessionListDisplayChange: (value: string) => changes.push(value) };
  await act(async () => mounted.root.render(createElement(Settings, props)));
  const select = mounted.container.querySelector<HTMLSelectElement>('select[aria-label="Session list display"]');
  assert.ok(select, "the view choice belongs in Settings");
  assert.equal(select.value, "terminal");
  assert.deepEqual([...select.options].map(option => [option.value, option.textContent]),
    [["terminal", "Terminal"], ["conversation", "Conversation"]]);
  select.value = "conversation";
  await act(async () => select.dispatchEvent(new mounted.window.Event("change", { bubbles: true })));
  assert.deepEqual(changes, ["conversation"]);
  await act(async () => mounted.root.render(createElement(Settings, { ...props, sessionListDisplay: "conversation" })));
  assert.equal(mounted.container.querySelector<HTMLSelectElement>('select[aria-label="Session list display"]')?.value, "conversation");
});

test("Settings places extension panels in their requested sections", async () => {
  const { Settings } = await ssr.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const { createUiExtensionRegistry, UiExtensionsProvider } = await ssr.loadModule<typeof import("../src/extensions.tsx")>("/src/extensions.tsx");
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  const registry = createUiExtensionRegistry([{ id: "fixture", settingsPanels: [
    { id: "preferences", render: () => createElement("p", { "data-testid": "preferences-panel" }, "Preferences panel") },
    { id: "version", location: "version", render: () => createElement("p", { "data-testid": "version-panel" }, "Version panel") },
  ] }]);
  await act(async () => mounted.root.render(createElement(UiExtensionsProvider, { registry }, createElement(Settings, versionSettingsProps()))));
  const version = mounted.container.querySelector('[aria-label="Version information"]'); assert.ok(version);
  const versionPanel = version.querySelector('[data-testid="version-panel"]'); assert.ok(versionPanel);
  assert.equal(version.lastElementChild === versionPanel, true, "the contribution follows the version content");
  const preferencesPanel = mounted.container.querySelector('[data-testid="preferences-panel"]'); assert.ok(preferencesPanel);
  assert.equal(preferencesPanel.closest("section")?.querySelector("h2")?.textContent, "Sessions");
  assertNoElement(version, '[data-testid="preferences-panel"]');
});

test("Settings keeps the Version markup unchanged without extensions", async () => {
  const { Settings } = await ssr.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  await act(async () => mounted.root.render(createElement(Settings, versionSettingsProps())));
  const section = mounted.container.querySelector('[aria-label="Version information"]'); assert.ok(section);
  assert.equal(section.innerHTML, '<h2 class="settings-section-title">Version</h2><p>Client version: Unavailable</p><p>Client build: Unavailable</p><p>Surface: web</p><p>Server version: Unavailable</p><p class="settings-hint">The server does not provide Console version metadata.</p><div class="settings-actions"><button class="btn ghost">Copy version information</button></div>');
});

test("Settings shows and copies injected client metadata while server version is unavailable", async () => {
  const copied: string[] = [];
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  globals.__AGENT_CONSOLE_APP_VERSION__ = "0.3.30";
  globals.__AGENT_CONSOLE_BUILD_SHA__ = "ad41d7963b261dd51261f7259376e09bc510d8ad";
  globals.__versionTestWrite = (text: string) => copied.push(text);
  const harness = createUiSsrHarness([{
    name: "version-clipboard-boundary",
    transform(_code, id) {
      if (id.endsWith("/src/terminalClipboard.ts")) {
        return "export async function writeTerminalClipboardText(text) { globalThis.__versionTestWrite(text); }";
      }
    },
  }]);
  cleanupStack.push(async () => {
    await harness.close();
    delete globals.__AGENT_CONSOLE_APP_VERSION__;
    delete globals.__AGENT_CONSOLE_BUILD_SHA__;
    delete globals.__versionTestWrite;
  });
  const module = await harness.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  await act(async () => mounted.root.render(createElement(module.Settings, versionSettingsProps())));
  const section = mounted.container.querySelector('[aria-label="Version information"]');
  assert.ok(section, "Settings needs a version section independent of backend requests");
  assert.match(section.textContent ?? "", /Client version.*0\.3\.30/);
  assert.match(section.textContent ?? "", /Client build.*ad41d7963b26/);
  assert.match(section.textContent ?? "", /Server version.*Unavailable/);
  const copy = section.querySelector<HTMLButtonElement>("button");
  assert.ok(copy);
  await act(async () => copy.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  assert.deepEqual(copied, ["Client version: 0.3.30\nClient build: ad41d7963b26\nSurface: web"]);
  assert.match(section.textContent ?? "", /Copied/);
});

test("Settings displays and copies server metadata", async () => {
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const copied: string[] = [];
  globals.__serverVersionCopy = (text: string) => copied.push(text);
  const harness = createUiSsrHarness([{ name: "server-version-boundary", transform(code, id) {
    if (id.endsWith("/src/terminalClipboard.ts")) return "export async function writeTerminalClipboardText(text) { globalThis.__serverVersionCopy(text); }";
    if (id.endsWith("/src/api.ts")) return code.replace("export async function getServerVersion(", "export async function originalGetServerVersion(") + `\nexport async function getServerVersion() { return { version: "1.2.3", build: "abc123" }; }`;
  }}]);
  cleanupStack.push(async () => { await harness.close(); delete globals.__serverVersionCopy; });
  const { Settings } = await harness.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  await act(async () => mounted.root.render(createElement(Settings, versionSettingsProps())));
  const section = mounted.container.querySelector('[aria-label="Version information"]'); assert.ok(section);
  assert.match(section.textContent ?? "", /Server version.*1\.2\.3/);
  assert.match(section.textContent ?? "", /Server build.*abc123/);
  const button = section.querySelector<HTMLButtonElement>("button"); assert.ok(button);
  await act(async () => button.click());
  assert.match(copied[0] ?? "", /Server version: 1\.2\.3\nServer build: abc123/);
});

const serverVersionReadBoundary = {
  name: "server-version-read-boundary",
  transform(code: string, id: string) {
    if (id.endsWith("/src/api.ts")) return code.replace("export async function getServerVersion(", "export async function originalGetServerVersion(") + `\nexport async function getServerVersion() { return globalThis.__serverVersionRead(); }`;
  },
};

test("Settings refreshes the server version when the page becomes visible again", async () => {
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  let reads = 0;
  let answer: { version: string; build: string } = { version: "1.0.0", build: "oldbuild" };
  globals.__serverVersionRead = async () => { reads += 1; return answer; };
  const harness = createUiSsrHarness([serverVersionReadBoundary]);
  cleanupStack.push(async () => { await harness.close(); delete globals.__serverVersionRead; });
  const { Settings } = await harness.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  await act(async () => mounted.root.render(createElement(Settings, versionSettingsProps())));
  const section = mounted.container.querySelector('[aria-label="Version information"]'); assert.ok(section);
  assert.match(section.textContent ?? "", /Server version.*1\.0\.0/);
  assert.equal(reads, 1, "mount reads the server version once");
  // The edge was redeployed while the page stayed open; the next read answers B.
  answer = { version: "2.0.0", build: "newbuild" };
  Object.defineProperty(mounted.window.document, "visibilityState", { configurable: true, value: "hidden" });
  await act(async () => mounted.window.document.dispatchEvent(new mounted.window.Event("visibilitychange")));
  assert.equal(reads, 1, "a hidden document does not re-read");
  Object.defineProperty(mounted.window.document, "visibilityState", { configurable: true, value: "visible" });
  await act(async () => mounted.window.document.dispatchEvent(new mounted.window.Event("visibilitychange")));
  assert.equal(reads, 2, "becoming visible again re-reads without a remount");
  assert.match(section.textContent ?? "", /Server version.*2\.0\.0/);
  assert.match(section.textContent ?? "", /Server build.*newbuild/);
});

test("Settings shows Unavailable after a failed server version read", async () => {
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  let reads = 0;
  let failNext = false;
  globals.__serverVersionRead = async () => {
    reads += 1;
    if (failNext) throw new Error("synthetic network failure");
    return { version: "1.0.0", build: "abc123" };
  };
  const harness = createUiSsrHarness([serverVersionReadBoundary]);
  cleanupStack.push(async () => { await harness.close(); delete globals.__serverVersionRead; });
  const { Settings } = await harness.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  await act(async () => mounted.root.render(createElement(Settings, versionSettingsProps())));
  const section = mounted.container.querySelector('[aria-label="Version information"]'); assert.ok(section);
  assert.match(section.textContent ?? "", /Server version.*1\.0\.0/);
  failNext = true;
  await act(async () => mounted.window.document.dispatchEvent(new mounted.window.Event("visibilitychange")));
  assert.equal(reads, 2, "a visibility change re-reads even when the previous answer was shown");
  assert.match(section.textContent ?? "", /Server version: Unavailable/);
  assert.doesNotMatch(section.textContent ?? "", /1\.0\.0|abc123/, "a failed read never keeps the previously displayed value");
});

test("Settings re-reads the server version when the connection changes and ignores a late old-connection response", async () => {
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  let reads = 0;
  let releaseOld: (() => void) | undefined;
  globals.__serverVersionRead = () => {
    reads += 1;
    if (reads === 1) return new Promise<{ version: string }>(resolve => {
      releaseOld = () => resolve({ version: "1.0.0" });
    });
    return Promise.resolve({ version: "2.0.0" });
  };
  const harness = createUiSsrHarness([serverVersionReadBoundary]);
  cleanupStack.push(async () => { await harness.close(); delete globals.__serverVersionRead; });
  const runtime = await harness.loadModule<typeof import("../src/runtime.ts")>("/src/runtime.ts");
  const { Settings } = await harness.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  await act(async () => mounted.root.render(createElement(Settings, versionSettingsProps())));
  const section = mounted.container.querySelector('[aria-label="Version information"]'); assert.ok(section);
  assert.equal(reads, 1, "the connection is still the one mount read against");
  assert.doesNotMatch(section.textContent ?? "", /Server version: 1\.0\.0/, "the first read is still pending");
  // Switch the device to another server while the first read is in flight.
  await act(async () => { runtime.saveServerUrl("https://other.example.test"); });
  assert.equal(reads, 2, "a connection change triggers a new read");
  assert.match(section.textContent ?? "", /Server version.*2\.0\.0/);
  // The old connection's response arrives late and must be ignored.
  await act(async () => { releaseOld?.(); });
  assert.match(section.textContent ?? "", /Server version.*2\.0\.0/);
  assert.doesNotMatch(section.textContent ?? "", /1\.0\.0/, "a late response for the old connection is not shown");
});

test("Settings ignores an older server version response that arrives after a newer one", async () => {
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  let reads = 0;
  let releaseOld: (() => void) | undefined;
  globals.__serverVersionRead = () => {
    reads += 1;
    if (reads === 1) return new Promise<{ version: string }>(resolve => {
      releaseOld = () => resolve({ version: "1.0.0" });
    });
    return Promise.resolve({ version: "2.0.0" });
  };
  const harness = createUiSsrHarness([serverVersionReadBoundary]);
  cleanupStack.push(async () => { await harness.close(); delete globals.__serverVersionRead; });
  const { Settings } = await harness.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  await act(async () => mounted.root.render(createElement(Settings, versionSettingsProps())));
  const section = mounted.container.querySelector('[aria-label="Version information"]'); assert.ok(section);
  assert.equal(reads, 1, "mount starts the first read");
  assert.doesNotMatch(section.textContent ?? "", /Server version: 1\.0\.0/, "the first read is still pending");
  // The first read is superseded by a newer one on the same connection.
  Object.defineProperty(mounted.window.document, "visibilityState", { configurable: true, value: "visible" });
  await act(async () => mounted.window.document.dispatchEvent(new mounted.window.Event("visibilitychange")));
  assert.equal(reads, 2, "the visibility change starts a newer read");
  assert.match(section.textContent ?? "", /Server version.*2\.0\.0/, "the newer response is shown");
  // The older response arrives late and must not overwrite the newer value.
  await act(async () => { releaseOld?.(); });
  assert.match(section.textContent ?? "", /Server version.*2\.0\.0/);
  assert.doesNotMatch(section.textContent ?? "", /1\.0\.0/, "an older response is ignored once a newer read exists");
});

test("Settings missing metadata stays explicit and usable without a backend", async () => {
  const module = await ssr.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  await act(async () => mounted.root.render(createElement(module.Settings, versionSettingsProps())));
  const section = mounted.container.querySelector('[aria-label="Version information"]');
  assert.ok(section);
  assert.match(section.textContent ?? "", /Client version.*Unavailable/);
  assert.match(section.textContent ?? "", /Client build.*Unavailable/);
  assert.match(section.textContent ?? "", /Server version.*Unavailable/);
  assert.equal(section.querySelector<HTMLButtonElement>("button")?.disabled, false);
});

test("Settings reports clipboard failure without exposing the underlying error", async () => {
  const harness = createUiSsrHarness([{
    name: "version-clipboard-failure",
    transform(_code, id) {
      if (id.endsWith("/src/terminalClipboard.ts")) {
        return 'export async function writeTerminalClipboardText() { throw new Error("test-private-error"); }';
      }
    },
  }]);
  cleanupStack.push(() => harness.close());
  const module = await harness.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  await act(async () => mounted.root.render(createElement(module.Settings, versionSettingsProps())));
  const section = mounted.container.querySelector('[aria-label="Version information"]');
  assert.ok(section);
  const copy = section.querySelector<HTMLButtonElement>("button");
  assert.ok(copy);
  await act(async () => copy.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  assert.match(section.textContent ?? "", /Could not copy version information/);
  assert.doesNotMatch(section.textContent ?? "", /test-private-error/);
  assert.equal(copy.disabled, false);
});


test("native onboarding exposes a masked, labelled credential target for testcred", async () => {
  const { Settings } = await ssr.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  await act(async () => mounted.root.render(createElement(Settings, { ...versionSettingsProps(), variant: "connect" })));
  const input = mounted.container.querySelector<HTMLInputElement>('[data-testid="console-access-token"]');
  assert.ok(input, "automation needs a stable credential field");
  assert.equal(input.type, "password");
  assert.equal(input.getAttribute("aria-label"), "Console access token");
  const submit = mounted.container.querySelector<HTMLButtonElement>('[data-testid="console-sign-in"]');
  assert.ok(submit);
  assert.equal(submit.type, "submit");
  assert.equal(submit.textContent?.trim(), "Connect");
});

after(async () => {
  await ssr.close();
});

afterEach(async () => {
  while (cleanupStack.length > 0) {
    await cleanupStack.pop()?.();
  }
});

function installDom(): { readonly window: Window; readonly root: Root; readonly container: HTMLElement; cleanup(): Promise<void> } {
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    MouseEvent: globalThis.MouseEvent,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    MouseEvent: window.MouseEvent,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  let cleaned = false;
  return {
    window,
    root,
    container,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await act(async () => root.unmount());
      Object.assign(globalThis, previous);
      await window.happyDOM.close();
    },
  };
}

test("Settings supports a connect variant and a manage variant", () => {
  assert.match(settingsSource, /variant\?: "connect" \| "manage"/);
  assert.match(settingsSource, /if \(variant === "connect"\)/);
});

test("Settings connect variant keeps the server onboarding form", () => {
  assert.match(settingsSource, /Connect to your server\./);
  assert.match(settingsSource, /normalizeServerUrl\(server\)/);
  assert.match(settingsSource, /Connecting…"\s*:\s*"Connect"/);
});

test("Settings manage page shows Connection only in the native app", () => {
  assert.match(settingsSource, /const native = isTauri\(\);/);
  assert.match(settingsSource, /\{native \? \(/);
  assert.match(settingsSource, /Server URL/);
  assert.match(settingsSource, /Access token/);
});

test("Settings directs host visibility to shared Session filters", () => {
  assert.match(settingsSource, /\{machines\.length > 0 \? \(/);
  assert.match(settingsSource, /Choose visible hosts in Session filters/);
  assert.doesNotMatch(settingsSource, /optInMachines|onToggleMachine/);
  assert.match(settingsSource, /<MachineOrderList machines=\{machines\}/);
});

test("Settings manage page exposes machine color overrides", () => {
  assert.match(settingsSource, /readonly machineColors: MachineColorMap;/);
  assert.match(settingsSource, /createMachineColorMap,/);
  assert.match(settingsSource, /machineColorOverride,/);
  assert.match(settingsSource, /const \[draftMachineColors, setDraftMachineColors\] = useState<Record<string, string>>\(\(\) => createMachineColorMap\(\)\);/);
  assert.match(settingsSource, /useEffect\(\(\) => \{[\s\S]*?const next = createMachineColorMap\(\);[\s\S]*?next\[machine\] = resolveMachineColor\(machine, machineColors, machineColorDefaults\);/);
  assert.match(settingsSource, /resolveMachineColor\(machine, machineColors, machineColorDefaults\)/);
  assert.match(settingsSource, /const \{ machineColorDefaults \} = useUiExtensions\(\);/);
  assert.match(settingsSource, /type="color"/);
  assert.match(settingsSource, /className="settings-color-input"/);
  assert.match(settingsSource, /const color = machineColorOverride\(draftMachineColors, machine\) \?\? resolveMachineColor\(machine, machineColors, machineColorDefaults\);/);
  assert.match(settingsSource, /onChange=\{\(e\) => \{[\s\S]*?const draft = createMachineColorMap\(Object\.entries\(prev\)\);[\s\S]*?draft\[machine\] = next;[\s\S]*?return draft;/);
  assert.match(settingsSource, /onBlur=\{\(e\) => commitMachineColor\(machine, e\.currentTarget\.value\)\}/);
  assert.match(settingsSource, /onClick=\{\(\) => \{[\s\S]*?const draft = createMachineColorMap\(Object\.entries\(prev\)\);[\s\S]*?draft\[machine\] = resolveMachineColor\(machine, \{\}, machineColorDefaults\);[\s\S]*?return draft;[\s\S]*?onMachineColorReset\(machine\);/);
  assert.doesNotMatch(settingsSource, /onChange=\{\(e\) => onMachineColorChange/);
});

test("Settings manage page exposes the default auto-resume preference", () => {
  assert.match(settingsSource, /readonly defaultAutoResume: boolean;/);
  assert.match(settingsSource, /readonly onDefaultAutoResumeChange: \(enabled: boolean\) => void;/);
  assert.match(settingsSource, /Default auto-resume/);
  assert.match(settingsSource, /New supported sessions will enable auto-resume before their first prompt is submitted\./);
  assert.match(settingsSource, /aria-checked=\{defaultAutoResume\}/);
  assert.match(settingsSource, /onDefaultAutoResumeChange\(!defaultAutoResume\)/);
});



test("Settings manage page exposes terminal rendering preference contracts", () => {
  assert.match(settingsSource, /readonly terminalRenderMode: TerminalRenderMode;/);
  assert.match(settingsSource, /readonly terminalSelectedPaneRealtime: boolean;/);
});

test("Settings renders terminal profiles and wires selected-pane priority behavior", async () => {
  const module = await ssr.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const modeChanges: string[] = [];
  const priorityChanges: boolean[] = [];
  const alertChanges: boolean[] = [];
  const baseProps: SettingsProps = {
    onSaved: () => undefined,
    onCancel: () => undefined,
    variant: "manage",
    machines: [],
    optInMachines: new Set(),
    machineColors: {},
    defaultAutoResume: false,
    attentionAlerts: false,
    terminalRenderMode: "realtime",
    terminalSelectedPaneRealtime: true,
    onToggleMachine: () => undefined,
    onMachineColorChange: () => undefined,
    onMachineColorReset: () => undefined,
    machineOrderSaved: false,
    onMachineOrderChange: () => undefined,
    onMachineOrderRestore: () => undefined,
    onDefaultAutoResumeChange: () => undefined,
    onAttentionAlertsChange: (enabled) => alertChanges.push(enabled),
    onTerminalRenderModeChange: (mode) => modeChanges.push(mode),
    onTerminalSelectedPaneRealtimeChange: (enabled) => priorityChanges.push(enabled),
    openAccess: true,
    onSignedOut: () => undefined,
  };
  const render = async (props: SettingsProps) => {
    await act(async () => mounted.root.render(createElement(module.Settings, props)));
  };

  await render(baseProps);
  const select = mounted.container.querySelector<HTMLSelectElement>('select[aria-label="Output rendering"]');
  assert.ok(select);
  assert.deepEqual(
    Array.from(select.options).map((option) => [option.value, option.textContent]),
    [
      ["realtime", "Realtime"],
      ["focus-aware-smooth", "Focus-aware · Smooth (100 ms)"],
      ["focus-aware-balanced", "Focus-aware · Balanced (250 ms)"],
      ["focus-aware-efficient", "Focus-aware · Efficient (500 ms)"],
    ],
  );
  const priority = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'))
    .find((button) => button.closest(".settings-preference-row")?.textContent?.includes("Selected pane"));
  assert.ok(priority);
  assert.equal(priority.disabled, true);

  await render({ ...baseProps, terminalRenderMode: "focus-aware-balanced" });
  const activeSelect = mounted.container.querySelector<HTMLSelectElement>('select[aria-label="Output rendering"]');
  assert.ok(activeSelect);
  activeSelect.value = "focus-aware-efficient";
  await act(async () => activeSelect.dispatchEvent(new mounted.window.Event("change", { bubbles: true })));
  assert.deepEqual(modeChanges, ["focus-aware-efficient"]);

  const activePriority = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'))
    .find((button) => button.closest(".settings-preference-row")?.textContent?.includes("Selected pane"));
  assert.ok(activePriority);
  assert.equal(activePriority.disabled, false);
  await act(async () => activePriority.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  assert.deepEqual(priorityChanges, [false]);

  const alerts = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'))
    .find((button) => button.closest(".settings-preference-row")?.textContent?.includes("Attention alerts"));
  assert.ok(alerts);
  assert.equal(alerts.getAttribute("aria-checked"), "false");
  await act(async () => alerts.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true })));
  assert.deepEqual(alertChanges, [true]);
  await render({ ...baseProps, terminalRenderMode: "focus-aware-balanced", attentionAlerts: true });
  const enabledAlerts = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'))
    .find((button) => button.closest(".settings-preference-row")?.textContent?.includes("Attention alerts"));
  assert.equal(enabledAlerts?.getAttribute("aria-checked"), "true");



});

test("Settings manage page offers Sign out unless open-access", () => {
  assert.match(settingsSource, /\{!openAccess \? \(/);
  assert.match(settingsSource, /const signOut = async \(\) => \{[\s\S]*?await logout\(\);[\s\S]*?onSignedOut\(\);/);
  assert.match(settingsSource, />\s*Sign out\s*<\/AsyncButton>/);
});

test("Settings styles define sectioned layout and the machine switch", () => {
  assert.match(css, /\.settings-section \{/);
  assert.match(css, /\.settings-section-title \{/);
  assert.match(css, /\.settings-machine-color \{/);
  assert.match(css, /\.settings-color-input \{/);
  assert.match(css, /\.settings-switch \{/);
});

test("Settings machine color controls align in a shared column", () => {
  const reorderCss = uiSource("ReorderList.css");
  assert.match(reorderCss, /\.reorder-list \{[\s\S]*?grid-template-columns: auto minmax\(0, 1fr\) auto auto;/);
  assert.match(reorderCss, /\.reorder-row \{[\s\S]*?grid-template-columns: subgrid;/);
  assert.match(reorderCss, /\.reorder-row-actions \{[\s\S]*?display: contents;/);
  assert.match(css, /\.settings-machine-color \{[\s\S]*?justify-self: start;/);
  assert.match(css, /\.settings-row-note,\n\.settings-switch \{[\s\S]*?justify-self: end;/);
});


test("connection settings distinguish startup timeout and transport failure without exposing credentials", async () => {
  const module = await ssr.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const props: SettingsProps = {
    onSaved: () => undefined, variant: "connect", machines: [], machineColors: {},
    terminalRenderMode: "realtime", terminalSelectedPaneRealtime: true,
    onMachineColorChange: () => undefined, onMachineColorReset: () => undefined,
    onDefaultAutoResumeChange: () => undefined, onAttentionAlertsChange: () => undefined,
    onTerminalSelectedPaneRealtimeChange: () => undefined,
    openAccess: false, onSignedOut: () => undefined,
  };
  for (const [startupFailure, expected] of [
    ["timeout", /timed out/i], ["transport", /could not reach/i],
  ] as const) {
    await act(async () => mounted.root.render(createElement(module.Settings, {
      ...props, startupFailure, startupTimeoutElapsedMs: 6_012, startupRecoveryElapsedMs: 6_148,
    })));
    const notice = mounted.container.querySelector('[role="alert"]');
    assert.ok(notice, "connection recovery states why startup failed");
    assert.match(notice.textContent ?? "", expected);
    assert.ok(mounted.container.querySelector('input[type="password"]'), "the retry form stays available");
    if (startupFailure === "timeout") {
      assert.match(mounted.container.textContent ?? "", /Timeout fired at 6\.01 s/);
      assert.match(mounted.container.textContent ?? "", /Recovery rendered at 6\.15 s/);
    }
  }
  await act(async () => mounted.root.render(createElement(module.Settings, {
    ...props, startupFailure: "timeout", startupTimeoutElapsedMs: null, startupRecoveryElapsedMs: null,
  })));
  assertNoElement(mounted.container, ".startup-timing",
    "a retry timeout without startup timing must not display values from the first attempt");
  await act(async () => mounted.root.render(createElement(module.Settings, props)));
  assert.equal(Boolean(mounted.container.querySelector('[role="alert"]')), false, "first-run onboarding has no startup error");
});

test("Settings offers System / Dark / Paper (default System) and applies the choice without reload", async () => {
  const harness = createUiSsrHarness();
  cleanupStack.push(() => harness.close());
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  const stored = new Map<string, string>();
  Object.defineProperty(mounted.window, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) },
  });
  const { Settings } = await harness.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  await act(async () => mounted.root.render(createElement(Settings, versionSettingsProps())));
  const select = [...mounted.container.querySelectorAll<HTMLSelectElement>("select")]
    .find(candidate => candidate.closest("label")?.textContent?.startsWith("Theme"));
  assert.ok(select, "Settings has a Theme control");
  assert.deepEqual([...select.options].map(option => [option.value, option.textContent]), [["system", "System"], ["dark", "Dark"], ["paper", "Paper"]]);
  assert.equal(select.value, "system");
  await act(async () => {
    select.value = "paper";
    select.dispatchEvent(new mounted.window.Event("change", { bubbles: true }));
  });
  assert.equal(mounted.window.document.documentElement.getAttribute("data-theme"), "paper");
  assert.equal(mounted.window.document.documentElement.getAttribute("data-theme-mode"), "paper");
  assert.equal(select.value, "paper");
  assert.equal([...stored.values()].includes("paper"), true, "the choice is persisted on the device");
});

test("Settings lists machines in the given order and offers Restore defaults only with a saved order", async () => {
  const { Settings } = await ssr.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const render = (machineOrderSaved: boolean) => renderToStaticMarkup(createElement(Settings, { ...versionSettingsProps(), machines: ["mesa", "cedar"], machineOrderSaved }));
  const saved = render(true);
  assert.ok(saved.indexOf('data-reorder-key="mesa"') < saved.indexOf('data-reorder-key="cedar"'), "rows follow the given order");
  assert.match(saved, /<button type="button" class="btn ghost">Restore defaults<\/button>/);
  assert.match(render(false), /<button type="button" class="btn ghost" disabled="">Restore defaults<\/button>/);
});

test("Settings calls the restore handler when Restore defaults is clicked", async () => {
  const { Settings } = await ssr.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  let restores = 0;
  await act(async () => mounted.root.render(createElement(Settings, { ...versionSettingsProps(), machines: ["mesa", "cedar"], machineOrderSaved: true, onMachineOrderRestore() { restores += 1; } })));
  const restore = [...mounted.container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Restore defaults");
  assert.ok(restore, "Restore defaults is offered with a saved order");
  await act(async () => restore.click());
  assert.equal(restores, 1);
});

test("Settings offers Show page rail, off by default, and saves the choice on this device", async () => {
  const harness = createUiSsrHarness();
  cleanupStack.push(() => harness.close());
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  const stored = new Map<string, string>();
  Object.defineProperty(mounted.window, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) },
  });
  const { Settings } = await harness.loadModule<{ Settings: ComponentType<SettingsProps> }>("/src/Settings.tsx");
  await act(async () => mounted.root.render(createElement(Settings, versionSettingsProps())));
  const toggle = () => mounted.container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Show page rail"]');
  assert.ok(toggle(), "Settings has a Show page rail switch");
  assert.equal(toggle()!.getAttribute("aria-checked"), "false");
  await act(async () => toggle()!.click());
  assert.equal(toggle()!.getAttribute("aria-checked"), "true");
  assert.equal(stored.get("ac.showPageRail"), "1");
});
