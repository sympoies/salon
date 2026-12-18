import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, useState, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createUiSsrHarness, renderComponent } from "./support/ssr.ts";

interface UsageHarnessFilterRowProps {
  readonly options: readonly string[];
  readonly active: string;
  readonly counts?: Readonly<Record<string, number>>;
  readonly onChoose: (option: string) => void;
  readonly idPrefix?: string;
  readonly panelId?: string;
}

const ssr = createUiSsrHarness();
const cleanupStack: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupStack.length > 0) await cleanupStack.pop()?.();
});

after(async () => {
  await ssr.close();
});

function installDom(): {
  readonly window: Window;
  readonly root: Root;
  readonly container: HTMLElement;
  cleanup(): Promise<void>;
} {
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    MouseEvent: window.MouseEvent,
    KeyboardEvent: window.KeyboardEvent,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  return {
    window,
    root,
    container,
    async cleanup() {
      await act(async () => root.unmount());
      Object.assign(globalThis, previous);
    },
  };
}

async function loadFilterRow() {
  return (await ssr.loadModule<{
    UsageHarnessFilterRow: ComponentType<UsageHarnessFilterRowProps>;
  }>("/src/UsagePanel.tsx")).UsageHarnessFilterRow;
}

test("AllProvidersIcon renders a 2x2 grid SVG using currentColor", async () => {
  const icons = await ssr.loadModule<{ AllProvidersIcon?: ComponentType }>("/src/icons.tsx");
  assert.equal(typeof icons.AllProvidersIcon, "function", "AllProvidersIcon should be exported from icons.tsx");
  const html = renderComponent(icons.AllProvidersIcon!, {});
  assert.match(html, /<svg\b[^>]*aria-hidden="true"/);
  assert.match(html, /currentColor/);
  const rects = html.match(/<rect\b/g) ?? [];
  assert.equal(rects.length, 4, "2x2 grid icon should contain 4 rect elements");
});

test("UsageHarnessFilterRow renders underline tabs with roles, roving tabIndex, counts, and All icon", async () => {
  const UsageHarnessFilterRow = await loadFilterRow();
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);

  await act(async () => {
    mounted.root.render(createElement(UsageHarnessFilterRow, {
      options: ["codex", "claude", "agy"],
      active: "claude",
      counts: { all: 5, codex: 2, claude: 2, agy: 1 },
      onChoose: () => {},
      idPrefix: "fixture-usage",
      panelId: "fixture-usage-panel",
    }));
  });

  const tablist = mounted.container.querySelector('[role="tablist"]');
  assert.ok(tablist, "filter row must have role=tablist");
  assert.ok((tablist.getAttribute("aria-label") ?? "").trim().length > 0, "tablist must have an accessible label");

  const tabs = [...mounted.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  assert.equal(tabs.length, 4, "expected All plus 3 provider tabs");

  assert.deepEqual(
    tabs.map((tab) => tab.getAttribute("aria-label")),
    ["All providers", "Codex", "Claude", "Antigravity"],
  );
  assert.deepEqual(
    tabs.map((tab) => tab.getAttribute("data-tooltip")),
    ["All providers", "Codex", "Claude", "Antigravity"],
  );
  assert.deepEqual(
    tabs.map((tab) => tab.hasAttribute("title")),
    [false, false, false, false],
    "tabs must use the themed tooltip instead of native title",
  );
  assert.deepEqual(
    tabs.map((tab) => tab.hasAttribute("aria-pressed")),
    [false, false, false, false],
    "tabs must use aria-selected instead of aria-pressed",
  );
  assert.deepEqual(
    tabs.map((tab) => tab.getAttribute("aria-selected")),
    ["false", "false", "true", "false"],
  );
  assert.deepEqual(
    tabs.map((tab) => tab.tabIndex),
    [-1, -1, 0, -1],
  );
  assert.deepEqual(
    tabs.map((tab) => tab.getAttribute("aria-controls")),
    ["fixture-usage-panel", "fixture-usage-panel", "fixture-usage-panel", "fixture-usage-panel"],
  );
  assert.deepEqual(
    tabs.map((tab) => tab.querySelector(".usage-harness-filter-count")?.textContent?.trim()),
    ["5", "2", "2", "1"],
  );

  // "All" tab uses the round agent-badge frame with the 2x2 grid SVG, not plain "All" text.
  const allTab = tabs[0]!;
  assert.ok(!allTab.textContent?.includes("All"), 'All tab should not render plain "All" text');
  assert.equal(allTab.querySelectorAll(".agent-badge svg rect").length, 4);
  assert.equal(tabs.every((tab) => tab.querySelector(".agent-badge") !== null), true);
});

test("UsageHarnessFilterRow supports Left, Right, Home, and End keyboard navigation with wrapping", async () => {
  const UsageHarnessFilterRow = await loadFilterRow();
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const chosen: string[] = [];

  function Harness() {
    const [active, setActive] = useState("all");
    return createElement(UsageHarnessFilterRow, {
      options: ["codex", "claude", "agy"],
      active,
      counts: { all: 5, codex: 2, claude: 2, agy: 1 },
      onChoose: (next) => {
        chosen.push(next);
        setActive(next);
      },
      idPrefix: "kbd",
    });
  }

  await act(async () => {
    mounted.root.render(createElement(Harness));
  });

  const tabs = () => [...mounted.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const activeId = () => mounted.window.document.activeElement?.id ?? null;
  const press = async (key: string) => {
    const target = mounted.window.document.activeElement as HTMLElement;
    const event = new mounted.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    await act(async () => {
      target.dispatchEvent(event);
    });
    return event.defaultPrevented;
  };

  tabs()[0]!.focus();
  assert.equal(activeId(), "kbd-tab-all");

  assert.equal(await press("ArrowRight"), true);
  assert.equal(activeId(), "kbd-tab-codex");
  assert.equal(tabs()[1]!.getAttribute("aria-selected"), "true");
  assert.equal(tabs()[1]!.tabIndex, 0);
  assert.equal(tabs()[0]!.tabIndex, -1);

  assert.equal(await press("End"), true);
  assert.equal(activeId(), "kbd-tab-agy");

  // Wrap from last to first
  assert.equal(await press("ArrowRight"), true);
  assert.equal(activeId(), "kbd-tab-all");

  // Wrap from first to last
  assert.equal(await press("ArrowLeft"), true);
  assert.equal(activeId(), "kbd-tab-agy");

  assert.equal(await press("Home"), true);
  assert.equal(activeId(), "kbd-tab-all");

  assert.deepEqual(chosen, ["codex", "agy", "all", "agy", "all"]);
});
