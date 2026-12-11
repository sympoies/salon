import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createUiSsrHarness } from "./support/ssr.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length > 0) await cleanups.pop()?.(); });

test("the page rail setting is off by default, persists on the device and drives the shared preference", async () => {
  const window = new Window({ url: "http://localhost" });
  const saved = { window: globalThis.window, document: globalThis.document, Event: globalThis.Event, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true });
  const ssr = createUiSsrHarness();
  cleanups.push(async () => { await ssr.close(); Object.assign(globalThis, saved); window.close(); });
  const { useShowPageRail, saveShowPageRail } = await ssr.loadModule<typeof import("../src/pageRailPreference.ts")>("/src/pageRailPreference.ts");
  function Probe() { return createElement("output", null, String(useShowPageRail())); }
  const mountProbe = async () => {
    const container = window.document.createElement("div");
    window.document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(createElement(Probe)));
    return { text: () => container.textContent, unmount: () => act(async () => root.unmount()) };
  };
  const first = await mountProbe();
  assert.equal(first.text(), "false", "off by default");
  assert.equal(window.localStorage.getItem("ac.showPageRail"), null);
  await act(async () => saveShowPageRail(true));
  assert.equal(first.text(), "true", "a mounted consumer follows the change");
  assert.equal(window.localStorage.getItem("ac.showPageRail"), "1");
  await first.unmount();
  const second = await mountProbe();
  assert.equal(second.text(), "true", "persisted across mounts");
  await act(async () => saveShowPageRail(false));
  assert.equal(second.text(), "false");
  await second.unmount();
});
