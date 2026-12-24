import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { CLEAR_SESSION_FILTERS, type SessionFilters } from "../src/sessionFilters.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

const LONG = "workspace-with-an-exceptionally-long-descriptive-name-that-cannot-fit";
const CJK = "工作区甲";

async function mount(filters: SessionFilters, compactHeader: boolean, onChange: (next: SessionFilters) => void = () => {}, mobile = false) {
  const window = new Window({ url: "http://localhost", width: 390 });
  const globals = { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const container = window.document.createElement("div"); window.document.body.append(container);
  const root = createRoot(container), harness = createUiSsrHarness();
  const { SessionFiltersBar } = await harness.loadModule<typeof import("../src/SessionFiltersBar.tsx")>("/src/SessionFiltersBar.tsx");
  await act(() => root.render(createElement(SessionFiltersBar, { filters, mobile, compactHeader, machines: ["host-a", "host-b", "host-c"],
    roles: ["steward", "reviewer"], harnesses: [{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }, { id: "other", label: "Other" }], resultCount: 1, onChange })));
  return { container, async close() {
    await act(() => root.unmount()); await harness.close(); await window.happyDOM.close();
    for (const [key, descriptor] of previous) descriptor ? Object.defineProperty(globalThis, key, descriptor) : Reflect.deleteProperty(globalThis, key);
  } };
}

const chipOf = (container: Element, key: string) => container.querySelector<HTMLElement>(`.session-filter-chip[aria-label^="Remove ${key}"]`)!;
const labelOf = (chip: Element) => chip.querySelector<HTMLElement>(".session-filter-chip-label")!.textContent!;

for (const compactHeader of [false, true]) test(`session filter chips are compact one-line labels with the full list in title and name (${compactHeader ? "search bar" : "chip row"})`, async () => {
  const cases: [SessionFilters, string, string, string][] = [
    [{ ...CLEAR_SESSION_FILTERS, workspaces: ["alpha"] }, "Workspace", "Workspace: alpha", "Workspace: alpha"],
    [{ ...CLEAR_SESSION_FILTERS, workspaces: ["alpha", "beta", "gamma"] }, "Workspace", "Workspace: alpha +2", "Workspace: alpha, beta, gamma"],
    [{ ...CLEAR_SESSION_FILTERS, excludedWorkspaces: ["alpha", "beta"] }, "Workspace", "Workspace: All except alpha +1", "Workspace: All except alpha, beta"],
    [{ ...CLEAR_SESSION_FILTERS, workspaces: [LONG, "beta"] }, "Workspace", `Workspace: ${LONG} +1`, `Workspace: ${LONG}, beta`],
    [{ ...CLEAR_SESSION_FILTERS, workspaces: [CJK, "乙组"] }, "Workspace", `Workspace: ${CJK} +1`, `Workspace: ${CJK}, 乙组`],
    [{ ...CLEAR_SESSION_FILTERS, hosts: ["host-a", "host-b"] }, "Hosts", "Hosts: host-a +1", "Hosts: host-a, host-b"],
    [{ ...CLEAR_SESSION_FILTERS, roles: ["steward", "reviewer"] }, "Roles", "Roles: steward +1", "Roles: steward, reviewer"],
    [{ ...CLEAR_SESSION_FILTERS, harnesses: ["codex", "claude"] }, "Harness", "Harness: Codex +1", "Harness: Codex, Claude"],
  ];
  for (const [filters, key, compact, full] of cases) {
    const mounted = await mount(filters, compactHeader);
    try {
      // The search bar chip carries its accessible name on the dedicated remove button;
      // the chip row chip is itself the remove button.
      const remove = compactHeader
        ? mounted.container.querySelector<HTMLElement>(`.session-filter-search-chips .session-filter-chip-remove[aria-label="Remove ${full}"]`)
        : chipOf(mounted.container, key);
      assert.ok(remove, `${key} chip renders for ${full}`);
      const chip = remove.closest<HTMLElement>(".session-filter-chip")!;
      assert.ok(chip);
      assert.equal(labelOf(chip), compact);
      assert.equal(remove.getAttribute("aria-label"), `Remove ${full}`);
      assert.equal(chip.getAttribute("data-tooltip"), full, "the tooltip carries the full list");
    } finally { await mounted.close(); }
  }
});

test("a Roles selection whose roles no longer exist still reads as a labelled chip", async () => {
  const mounted = await mount({ ...CLEAR_SESSION_FILTERS, roles: ["vanished"] }, false);
  try {
    const chip = chipOf(mounted.container, "Roles");
    assert.equal(labelOf(chip), "Roles: None");
    assert.equal(chip.getAttribute("aria-label"), "Remove Roles: None");
  } finally { await mounted.close(); }
});

test("removing a compact chip still resets its whole dimension", async () => {
  let applied: SessionFilters | undefined;
  const mounted = await mount({ ...CLEAR_SESSION_FILTERS, workspaces: ["alpha", "beta"] }, false, next => { applied = next; });
  try {
    await act(() => chipOf(mounted.container, "Workspace").click());
    assert.equal(applied?.workspaces, null);
  } finally { await mounted.close(); }
});

test("the closed trigger summary uses the compact workspace form without joining every value", async () => {
  const mounted = await mount({ ...CLEAR_SESSION_FILTERS, workspaces: ["alpha", "beta", "gamma"] }, false);
  try {
    const summary = mounted.container.querySelector(".session-filters-trigger-summary")!;
    assert.match(summary.textContent!, /Workspace: alpha \+2/);
    assert.doesNotMatch(summary.textContent!, /beta/);
    assert.match(mounted.container.querySelector(".session-filters-trigger")!.getAttribute("aria-label")!, /Workspace: alpha, beta, gamma/,
      "the accessible name keeps the full list");
  } finally { await mounted.close(); }
});

test("the Harness facet selects two harnesses with Hosts-style counts, applies them, and Clear all resets them", async () => {
  let applied: SessionFilters = CLEAR_SESSION_FILTERS;
  const view = await mount(CLEAR_SESSION_FILTERS, false, next => { applied = next; });
  try {
    await act(() => view.container.querySelector<HTMLButtonElement>(".session-filters-trigger")!.click());
    const facet = '[data-filter-dimension="harnesses"]';
    assert.match(view.container.querySelector(`${facet} summary`)!.textContent!, /All harnesses \(/);
    for (const id of ["codex", "claude"]) await act(() => view.container.querySelector<HTMLInputElement>(`${facet} input[value="${id}"]`)!.click());
    assert.match(view.container.querySelector(`${facet} summary`)!.textContent!, /2 of 3/);
    await act(() => view.container.querySelector<HTMLButtonElement>(".session-filter-panel-actions .primary")!.click());
    assert.deepEqual(applied.harnesses, ["codex", "claude"]);
    await act(() => view.container.querySelector<HTMLButtonElement>(".session-filters-trigger")!.click());
    await act(() => view.container.querySelector<HTMLButtonElement>(".session-filter-panel-actions .btn")!.click());
    assert.equal(applied.harnesses, null);
  } finally { await view.close(); }
});

for (const mobile of [false, true]) test(`clicking a search bar chip label opens the filter panel without changing the filters (${mobile ? "phone" : "desktop"} header)`, async () => {
  let applied: SessionFilters | undefined;
  const mounted = await mount({ ...CLEAR_SESSION_FILTERS, workspaces: ["alpha"] }, true, next => { applied = next; }, mobile);
  try {
    assert.equal(Boolean(mounted.container.querySelector(".session-filter-panel")), false, "the panel starts closed");
    const label = mounted.container.querySelector<HTMLElement>('[data-filter-chip="workspace"] .session-filter-chip-label');
    assert.ok(label, "the chip renders a label");
    await act(() => label.click());
    assert.ok(mounted.container.querySelector(".session-filter-panel"), "clicking the chip label opens the filter panel");
    assert.equal(applied, undefined, "opening the panel leaves the applied filters unchanged");
  } finally { await mounted.close(); }
});

for (const mobile of [false, true]) test(`only the chip remove button removes the filter and keeps the panel state (${mobile ? "phone" : "desktop"} header)`, async () => {
  let applied: SessionFilters | undefined;
  const mounted = await mount({ ...CLEAR_SESSION_FILTERS, hosts: ["host-a"] }, true, next => { applied = next; }, mobile);
  try {
    await act(() => mounted.container.querySelector<HTMLElement>(".session-filter-search-open")!.click());
    assert.ok(mounted.container.querySelector(".session-filter-panel"), "the panel is open");
    const remove = mounted.container.querySelector<HTMLElement>('[data-filter-chip="hosts"] .session-filter-chip-remove');
    assert.ok(remove, "the chip renders its own remove button");
    assert.equal(remove.getAttribute("aria-label"), "Remove Hosts: host-a");
    const chip = remove.closest<HTMLElement>(".session-filter-chip")!;
    assert.equal(chip.querySelectorAll("button").length, 1, "the chip exposes exactly one focusable control, its remove button");
    await act(() => remove.click());
    assert.equal(applied?.hosts, null, "the remove button removes the hosts filter");
    assert.ok(mounted.container.querySelector(".session-filter-panel"), "removing does not change the open panel state");
  } finally { await mounted.close(); }
});
