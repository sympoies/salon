import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { createElement } from "react";
import { act } from "react";
import { assertNoElement } from "./support/domAssert.ts";
import type { Session } from "../src/types.ts";
import { makeSession } from "./support/fixtures.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import {
  asyncPollMockPlugin,
  chooseHarness,
  cleanUpDashboard,
  cleanupStack,
  dashboardApiMockPlugin,
  extendedDashboard,
  flushPromises,
  installDom,
  openRepairConfirmation,
  openSessionFilters,
  setSessionFilter,
  terminalPaneMockPlugin,
  waitForCondition,
} from "./support/dashboardBehavior.ts";

afterEach(cleanUpDashboard);

test("the macOS title bar keeps the grid's status counts in the single-session view (#938)", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 1440 });
  cleanupStack.push(mounted.cleanup);
  const titleBarCounts = mounted.window.document.createElement("div");
  titleBarCounts.id = "mac-titlebar-counts";
  mounted.window.document.body.prepend(titleBarCounts);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const phase = (value: string) => ({ phase: value }) as Session["turn_state"];
  const sessions = [
    makeSession({ id: "alpha", machine: "fixture", title: "Alpha", turn_state: phase("working") }),
    makeSession({ id: "beta", machine: "fixture", title: "Beta", turn_state: phase("working") }),
    makeSession({ id: "gamma", machine: "fixture", title: "Gamma", turn_state: phase("waiting") }),
    makeSession({ id: "delta", machine: "fixture", title: "Delta", status: "stopped" }),
  ];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions, machines: [{ name: "fixture", ok: true }] }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => mounted.root.render(createElement(Dashboard, { active: true, machines: ["fixture"], enabledMachines: ["fixture"],
    machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} })));
  const counts = (scope: ParentNode) => [...scope.querySelectorAll(".session-status-count")].map(button => button.getAttribute("aria-label")).join(" | ");
  const gridCounts = "Working: 2 sessions | Waiting: 1 session | Needs attention: 0 sessions | Stopped: 1 session";
  await waitForCondition(() => counts(mounted.window.document) === gridCounts, "grid status counts");
  const open = mounted.container.querySelector<HTMLButtonElement>('[aria-label="Open Alpha"]');
  assert.ok(open);
  await act(async () => open.click());
  await waitForCondition(() => mounted.container.querySelector(".terminal-slot.is-focused") !== null, "single-session view");
  assert.equal(counts(titleBarCounts), gridCounts);
  assert.equal(counts(mounted.window.document), gridCounts, "the title bar shows the counts once");
  const working = titleBarCounts.querySelector<HTMLButtonElement>('.session-status-count[data-status-group="working"]')!;
  await act(async () => working.click());
  await waitForCondition(() => working.isConnected && working.getAttribute("aria-pressed") === "true", "status filter applied from the single-session view");
  assert.equal(counts(titleBarCounts), gridCounts, "a status filter keeps every group's count, as in the grid");
  assert.ok(mounted.container.querySelector(".terminal-slot.is-focused"), "the focused session stays open");
  await act(async () => working.click());
  await waitForCondition(() => working.getAttribute("aria-pressed") === "false", "a second click clears the status filter");
});

// #962: the Usage panel, like every overlay, backgrounds the Dashboard. On macOS
// the status counts stayed in the title bar only while it was active, so they
// fell back into the header row and compacted it until the panel closed.
test("the macOS title bar keeps the status counts while an overlay backgrounds the Dashboard (#962)", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 1440 });
  cleanupStack.push(mounted.cleanup);
  const titleBarCounts = mounted.window.document.createElement("div");
  titleBarCounts.id = "mac-titlebar-counts";
  mounted.window.document.body.prepend(titleBarCounts);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const sessions = [
    makeSession({ id: "alpha", machine: "fixture", title: "Alpha", turn_state: { phase: "working" } as Session["turn_state"] }),
    makeSession({ id: "delta", machine: "fixture", title: "Delta", status: "stopped" }),
  ];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions, machines: [{ name: "fixture", ok: true }] }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const render = (active: boolean) => act(async () => mounted.root.render(createElement(Dashboard, { active, machines: ["fixture"],
    enabledMachines: ["fixture"], machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} })));
  const counts = (scope: ParentNode) => [...scope.querySelectorAll(".session-status-count")].map(button => button.getAttribute("aria-label")).join(" | ");
  const gridCounts = "Working: 1 session | Waiting: 0 sessions | Needs attention: 0 sessions | Stopped: 1 session";
  await render(true);
  await waitForCondition(() => counts(titleBarCounts) === gridCounts, "title bar status counts");
  const header = mounted.container.querySelector<HTMLElement>(".workspace-head")!;
  assert.equal(header.classList.contains("has-native-counts"), true);
  await render(false);
  assert.equal(counts(titleBarCounts), gridCounts, "the counts stay in the title bar");
  assertNoElement(header, ".session-status-counts");
  assert.equal(header.classList.contains("has-native-counts"), true, "the header row keeps its macOS layout");
  assert.equal(titleBarCounts.hasAttribute("inert"), true, "the counts cannot be used behind the overlay");
  await render(true);
  assert.equal(counts(titleBarCounts), gridCounts);
  assert.equal(titleBarCounts.hasAttribute("inert"), false, "usable again once the overlay closes");
});

// Web and phone have no native title bar: a focused session carries its own
// count strip, with the logo on desktop and counts only on phones (#938).
async function mountFocusedCountsDashboard(width: number, props: Record<string, unknown> = {}) {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(mounted.window, "innerHeight", { configurable: true, value: width <= 760 ? 844 : 900 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const phase = (value: string) => ({ phase: value }) as Session["turn_state"];
  const sessions = [
    makeSession({ id: "alpha", machine: "fixture", title: "Alpha", turn_state: phase("working") }),
    makeSession({ id: "beta", machine: "fixture", title: "Beta", turn_state: phase("working") }),
    makeSession({ id: "gamma", machine: "fixture", title: "Gamma", turn_state: phase("waiting") }),
    makeSession({ id: "delta", machine: "fixture", title: "Delta", status: "stopped" }),
  ];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions, machines: [{ name: "fixture", ok: true }] }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => mounted.root.render(createElement(Dashboard, { active: true, machines: ["fixture"], enabledMachines: ["fixture"],
    machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {}, ...props })));
  const gridCounts = "Working: 2 sessions | Waiting: 1 session | Needs attention: 0 sessions | Stopped: 1 session";
  await waitForCondition(() => titleBarCountLabels(mounted.window.document.body).includes(gridCounts), "grid status counts");
  await openFirstSession(mounted, "Open Alpha");
  return { mounted, gridCounts, strip: () => mounted.container.querySelector(".terminal-slot.is-focused > .slot-focus-strip") };
}

test("the web single-session view shows the grid's status counts in a title strip with the logo (#938)", async () => {
  const { mounted, gridCounts, strip } = await mountFocusedCountsDashboard(1440);
  assert.ok(strip(), "the focused session has a title strip");
  assert.equal(titleBarCountLabels(strip()!), gridCounts);
  assert.ok(strip()!.querySelector("img.brand-title-icon"), "the strip leads with the logo");
  assertNoElement(mounted.container, ".slot-head .session-status-counts");
  const working = strip()!.querySelector<HTMLButtonElement>('.session-status-count[data-status-group="working"]')!;
  await act(async () => working.click());
  await waitForCondition(() => working.isConnected && working.getAttribute("aria-pressed") === "true", "status filter applied from the strip");
  assert.equal(titleBarCountLabels(strip()!), gridCounts, "a status filter keeps every group's count, as in the grid");
  assert.ok(mounted.container.querySelector(".terminal-slot.is-focused"), "the focused session stays open");
});

test("the phone single-session view shows the counts in a third row without the logo (#938)", async () => {
  const { gridCounts, strip } = await mountFocusedCountsDashboard(390);
  assert.ok(strip(), "the focused phone session has a count row");
  assert.equal(titleBarCountLabels(strip()!), gridCounts);
  assertNoElement(strip()!, "img.brand-title-icon");
});

test("a phone with counts off collapses the transient history notice row after dismissal (#938)", async () => {
  const { mounted, strip } = await mountFocusedCountsDashboard(390, { phoneFocusCounts: false });
  assert.ok(strip()?.querySelector('.connection-notice.is-info'), "history fallback temporarily uses the count row");
  assertNoElement(mounted.container, ".terminal-slot.is-focused .session-status-counts");
  const dismiss = strip()!.querySelector<HTMLButtonElement>('[aria-label="Dismiss status notice"]');
  assert.ok(dismiss);
  await act(async () => dismiss.click());
  assertNoElement(mounted.container, ".terminal-slot.is-focused > .slot-focus-strip");
  assertNoElement(mounted.container, ".terminal-slot.is-focused .session-status-counts");
});

test("hiding the phone count row does not hide the desktop strip (#938)", async () => {
  const { gridCounts, strip } = await mountFocusedCountsDashboard(1280, { phoneFocusCounts: false });
  assert.equal(titleBarCountLabels(strip()!), gridCounts);
});

const titleBarCountLabels = (titleBar: Element) => [...titleBar.querySelectorAll(".session-status-count")]
  .map(button => button.getAttribute("aria-label")).join(" | ");

async function openFirstSession(mounted: ReturnType<typeof installDom>, label = "Open Test session") {
  await act(async () => {
    [...mounted.container.querySelectorAll<HTMLButtonElement>(`[aria-label="${label}"]`)].at(-1)!.click();
    await flushPromises();
  });
  await waitForCondition(() => mounted.container.querySelector(".terminal-slot.is-focused") !== null, "single-session view");
}

test("the macOS title bar counts ignore the single-session host select, like the grid (#938 review F1)", async () => {
  const dashboard = await mountHeldCountsDashboard(undefined, { macTitleBar: true });
  const gridCounts = titleBarCountLabels(dashboard.titleBarCounts);
  assert.match(gridCounts, /Working: 2 sessions/);
  await openFirstSession(dashboard.mounted);
  assert.equal(titleBarCountLabels(dashboard.titleBarCounts), gridCounts);
  const hostSelect = dashboard.mounted.container.querySelector<HTMLSelectElement>('select[aria-label="Filter sessions by machine"]')!;
  await setSessionFilter(dashboard.mounted, "Filter sessions by machine", [...hostSelect.options].at(-1)!.value);
  assert.equal(titleBarCountLabels(dashboard.titleBarCounts), gridCounts, "picking one host in the single-session view keeps the grid's counts");
});

test("the macOS title bar counts mark partial and unknown hosts while a session is open (#938 review F2)", async () => {
  const dashboard = await mountHeldCountsDashboard(undefined, { macTitleBar: true });
  const observed = titleBarCountLabels(dashboard.titleBarCounts);
  assert.match(observed, /Working: 2 sessions/);
  await openFirstSession(dashboard.mounted);
  dashboard.setHostCooling(true);
  await dashboard.poll();
  assert.equal(titleBarCountLabels(dashboard.titleBarCounts), observed.split(" | ").map(label => `${label} (partial counts)`).join(" | "));
  assert.ok(dashboard.titleBarCounts.querySelector(".header-counts-notice"), "the offline-host notice travels with the counts");
  dashboard.advance(60_001);
  await dashboard.poll();
  assert.equal(titleBarCountLabels(dashboard.titleBarCounts), "Working: 1 session (partial counts) | Waiting: 0 sessions (partial counts) | Needs attention: 0 sessions (partial counts) | Stopped: 0 sessions (partial counts)",
    "an expired host stops contributing");
});

test("the macOS title bar counts show unknown totals, not zero, when no host can be counted (#938 review F2)", async () => {
  const dashboard = await mountHeldCountsDashboard(undefined, { macTitleBar: true, firstHostOnly: true });
  await openFirstSession(dashboard.mounted);
  dashboard.setHostCooling(true);
  await dashboard.poll();
  dashboard.advance(60_001);
  await dashboard.poll();
  assert.ok(dashboard.mounted.container.querySelector(".terminal-slot.is-focused"), "the focused session stays open");
  assert.equal(titleBarCountLabels(dashboard.titleBarCounts).replaceAll(" (partial counts)", ""),
    "Working: – sessions | Waiting: – sessions | Needs attention: – sessions | Stopped: – sessions");
});

test("the macOS title bar counts keep the applied filters while a session is open (#938 review F2)", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const titleBarCounts = mounted.window.document.createElement("div");
  titleBarCounts.id = "mac-titlebar-counts";
  mounted.window.document.body.prepend(titleBarCounts);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const lead = makeSession({ id: "lead", machine: "host-a", title: "Coordinator", role: "coordinator", coordinator_tree: { depth: 0 } });
  const child = makeSession({ id: "child", machine: "host-a", title: "Child", turn_state: { phase: "working" } as Session["turn_state"],
    dispatched_by: { machine: "host-a", session_id: "lead", repo_name: "example" }, coordinator_tree: { depth: 1 } });
  const outside = makeSession({ id: "outside", machine: "host-a", title: "Outside", agent: "claude", turn_state: { phase: "working" } as Session["turn_state"] });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [lead, child, outside], machines: [{ name: "host-a", ok: true }] }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, { active: true, machines: ["host-a"], enabledMachines: ["host-a"], machineColors: {},
      onDebug: () => {}, onUsage: () => {}, onSettings: () => {} }));
    await flushPromises();
  });
  await openSessionFilters(mounted);
  await chooseHarness(mounted, "codex");
  await act(async () => {
    [...mounted.container.querySelectorAll<HTMLButtonElement>(".session-filter-panel-actions button")]
      .find(button => button.textContent === "Apply filters")!.click();
    await flushPromises();
  });
  const gridCounts = titleBarCountLabels(titleBarCounts);
  assert.match(gridCounts, /^Working: 1 session \|/, "the harness filter counts only the matching working child");
  await openFirstSession(mounted, "Open Child");
  assert.equal(titleBarCountLabels(titleBarCounts), gridCounts);
});

test("mounted Dashboard measures header compaction as usage arrives and expands on resize", async () => {
  const mounted = installDom();
  let width = 1920;
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, get: () => width });
  mounted.window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 760px") ? width <= 760 : false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  })) as typeof mounted.window.matchMedia;
  let observedHeader: Node | null = null;
  let observedOptions: MutationObserverInit | undefined;
  let notifyMutation!: () => void;
  class HeaderMutationObserver {
    constructor(callback: MutationCallback) {
      notifyMutation = () => {
        if (observedHeader !== null) callback([], this as unknown as MutationObserver);
      };
    }
    observe(target: Node, options?: MutationObserverInit) {
      observedHeader = target;
      observedOptions = options;
    }
    disconnect() {}
    takeRecords(): MutationRecord[] { return []; }
  }
  Object.defineProperty(mounted.window, "MutationObserver", {
    configurable: true,
    value: HeaderMutationObserver,
  });

  // Happy DOM supplies no CSS geometry. Controlled bounds verify that the real
  // effect re-measures after insertion and resize; Chrome owns real fit tests.
  const nativeBounds = mounted.window.HTMLElement.prototype.getBoundingClientRect;
  mounted.window.HTMLElement.prototype.getBoundingClientRect = function () {
    const stage = Number(this.closest<HTMLElement>(".workspace-head")?.dataset.headerCompact ?? 0);
    const isHeader = this.classList.contains("workspace-head");
    const needsLayout = this.classList.contains("layout-picker") && width < 1500 && stage < 1;
    const needsUsage = this.classList.contains("header-usage") && width < 1000 && stage < 2;
    const w = isHeader ? width : needsLayout || needsUsage ? width + 10 : 0;
    return { x:0,y:0,left:0,top:0,right:w,bottom:40,width:w,height:40,toJSON:()=>({}) } as DOMRect;
  };
  cleanupStack.push(() => { mounted.window.HTMLElement.prototype.getBoundingClientRect = nativeBounds; });
  cleanupStack.push(mounted.cleanup);

  let releaseUsage!: (value: { readonly providers: readonly unknown[]; readonly reachable: boolean }) => void;
  let usageRequested = false;
  const usagePromise = new Promise<{ readonly providers: readonly unknown[]; readonly reachable: boolean }>((resolve) => {
    releaseUsage = resolve;
  });
  const session = makeSession({ id: "header-responsive", status: "running" });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{ name: "summit", ok: true, capabilities: { history: true } }],
    }),
    usage: async () => {
      usageRequested = true;
      return usagePromise;
    },
  };
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const { DashboardUsageProvider } = await ssr.loadModule<typeof import("../src/HeaderUsage.tsx")>("/src/HeaderUsage.tsx");
  await act(async () => {
    const dashboard = createElement(Dashboard, {
      active: true,
      machines: ["summit"],
      enabledMachines: ["summit"],
      machineColors: {},
      defaultAutoResume: false,
      onDebug() {},
      onUsage() {},
      onSettings() {},
    });
    mounted.root.render(createElement(DashboardUsageProvider, { children: dashboard }));
    await flushPromises();
  });
  await waitForCondition(() => usageRequested, "the initial usage request");
  assert.equal(mounted.container.querySelector(".workspace-head")?.getAttribute("data-header-compact"), "0");
  const mountedHeader = mounted.container.querySelector(".workspace-head");
  assert.equal(mountedHeader !== null, true, "mounted Dashboard renders its header");
  if (mountedHeader === null) assert.fail("mounted Dashboard header is missing");
  await waitForCondition(() => observedHeader === mountedHeader, "Dashboard header MutationObserver subscription");
  const observesHeader = observedHeader === mountedHeader;
  assert.equal(observesHeader, true, "Dashboard subscribes its MutationObserver to the mounted header");
  assert.equal(observedOptions?.childList, true, "header subscription observes child insertion");
  assert.equal(observedOptions?.subtree, true, "header subscription observes nested usage insertion");
  assert.equal(observedOptions?.characterData, true, "header subscription observes label updates");

  const changeWidth = async (nextWidth: number, expectedStage: string | null) => {
    width = nextWidth;
    await act(async () => {
      mounted.window.dispatchEvent(new mounted.window.Event("resize"));
      await flushPromises();
    });
    await waitForCondition(
      () => mounted.container.querySelector(".workspace-head")?.getAttribute("data-header-compact") === expectedStage,
      `header stage ${expectedStage ?? "expanded mobile layout"} at ${nextWidth}px`,
    );
  };
  await changeWidth(800, "1");
  await act(async () => {
    releaseUsage({ providers: [{ provider:"codex",account:null,label:"Codex",ok:true,stale:false,plan:null,
      windows:[{key:"5h",label:"5h",used_percent:30,window_minutes:300,resets_at:null}],updated_at:Date.now()/1000,
      note:null,error:null,reason_code:null }], reachable:true });
    await flushPromises();
  });
  await waitForCondition(() => mounted.container.querySelector(".header-usage") !== null, "usage arrival");
  await act(async () => notifyMutation());
  assert.equal(mountedHeader.dataset.headerCompact,"2","late Usage insertion triggers measurement");
  await changeWidth(1920,"0");
  // Phones keep the fixed two-row header (#930) and are not measured.
  await changeWidth(390, null);
});

async function mountHeldCountsDashboard(machines: readonly string[] = ["summit", "mesa"], { macTitleBar = false, firstHostOnly = false } = {}) {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const titleBarCounts = mounted.window.document.createElement("div");
  titleBarCounts.id = "mac-titlebar-counts";
  if (macTitleBar) mounted.window.document.body.prepend(titleBarCounts);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), asyncPollMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const realNow = Date.now;
  let nowMs = realNow();
  Date.now = () => nowMs;
  cleanupStack.push(() => { Date.now = realNow; });
  const sessions = [
    makeSession({ id: "work", machine: "summit", turn_state: { phase: "working" } as Session["turn_state"] }),
    makeSession({ id: "stop", machine: "summit", status: "stopped" }),
    makeSession({ id: "mesa-work", machine: "mesa", turn_state: { phase: "working" } as Session["turn_state"] }),
  ];
  let exampleOrgCooling = false;
  let exampleOrgRetired = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async (requested = []) => ({
      ok: true,
      sessions: sessions.filter(session => !(exampleOrgCooling || exampleOrgRetired) || session.machine !== "summit"),
      machines: requested.map(name => name === "summit" && exampleOrgRetired
        ? { name, ok: false, active: false }
        : name === "summit" && exampleOrgCooling
        ? { name, ok: false, error: "offline (cooling down after a failed probe)" }
        : { name, ok: true }),
    }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const render = async (visibleMachines: readonly string[]) => {
    await act(async () => {
      mounted.root.render(createElement(Dashboard, {
        active: true, machines: [...visibleMachines], enabledMachines: [...visibleMachines], machineColors: {},
        onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
      }));
      await flushPromises();
    });
  };
  await render(firstHostOnly ? machines.slice(0, 1) : machines);
  return {
    mounted,
    render,
    counts: () => [...mounted.container.querySelectorAll(".session-status-count")]
      .map(button => button.getAttribute("aria-label")).join(" | "),
    partialDetail: () => mounted.container.querySelector(".header-counts-notice")?.textContent ?? "",
    titleBarCounts,
    setHostCooling: (cooling: boolean) => { exampleOrgCooling = cooling; },
    setHostRetired: (retired: boolean) => { exampleOrgRetired = retired; },
    advance: (ms: number) => { nowMs += ms; },
    poll: async () => {
      await act(async () => { await globalThis.__agentConsoleDashboardPollTask?.(); await flushPromises(); });
    },
  };
}

const PLACEHOLDER_COUNTS = /^Working: – sessions \| Waiting: – sessions \| Needs attention: – sessions \| Stopped: – sessions$/;

const PARTIAL_REACHABLE_COUNTS = "Working: 1 session (partial counts) | Waiting: 0 sessions (partial counts) | Needs attention: 0 sessions (partial counts) | Stopped: 0 sessions (partial counts)";

test("status counts hold last-known values for up to 60 s while an observed machine is unreachable", async () => {
  const dashboard = await mountHeldCountsDashboard();
  const observed = dashboard.counts();
  assert.match(observed, /Working: 2 sessions/);
  assert.match(observed, /Stopped: 1 session\b/);
  dashboard.setHostCooling(true);
  await dashboard.poll();
  assert.equal(dashboard.counts().replaceAll(" (partial counts)", ""), observed, "a breaker trip keeps the last-known counts instead of placeholders");
  assert.match(dashboard.partialDetail(), /summit.*offline since.*last-known counts included/s);
  dashboard.advance(60_000);
  await dashboard.poll();
  assert.equal(dashboard.counts().replaceAll(" (partial counts)", ""), observed, "the hold covers 60 s of unavailability");
  dashboard.advance(1);
  await dashboard.poll();
  assert.equal(dashboard.counts(), PARTIAL_REACHABLE_COUNTS, "a longer outage excludes only the unavailable host's contribution");
  assert.match(dashboard.partialDetail(), /summit.*offline since.*\(excluded\)/s);
  dashboard.setHostCooling(false);
  await dashboard.poll();
  assert.equal(dashboard.counts(), observed, "an answer restores the counts");
  assert.equal(dashboard.partialDetail(), "", "recovery removes the partial marker");
});

test("a machine never observed since the last reset cannot contribute held counts", async () => {
  const dashboard = await mountHeldCountsDashboard();
  dashboard.setHostCooling(true);
  await dashboard.render(["summit", "mesa", "cedar"]);
  assert.equal(dashboard.counts(), PARTIAL_REACHABLE_COUNTS, "a machine-set change forgets earlier answers without hiding reachable counts");
  assert.match(dashboard.partialDetail(), /\(excluded\)/);
});

test("browser offline resets stale contributions while newly reachable counts stay visible", async () => {
  const dashboard = await mountHeldCountsDashboard();
  dashboard.setHostCooling(true);
  await act(async () => { globalThis.window.dispatchEvent(new globalThis.window.Event("offline")); await flushPromises(); });
  await dashboard.poll();
  assert.equal(dashboard.counts(), PARTIAL_REACHABLE_COUNTS, "going offline forgets earlier answers but fresh hosts still contribute");
  assert.match(dashboard.partialDetail(), /\(excluded\)/);
});

test("online recovery resets stale contributions without hiding answering hosts", async () => {
  const dashboard = await mountHeldCountsDashboard();
  await act(async () => { globalThis.window.dispatchEvent(new globalThis.window.Event("offline")); await flushPromises(); });
  await dashboard.poll();
  assert.match(dashboard.counts(), /Working: 2 sessions/, "answers while offline are counted again");
  dashboard.setHostCooling(true);
  await act(async () => { globalThis.window.dispatchEvent(new globalThis.window.Event("online")); await flushPromises(); });
  assert.equal(dashboard.counts(), PARTIAL_REACHABLE_COUNTS, "the recovery wake forgets earlier answers but keeps fresh counts");
  assert.match(dashboard.partialDetail(), /\(excluded\)/);
});

test("all expired offline contributions remain unknown instead of inventing zero totals", async () => {
  const dashboard = await mountHeldCountsDashboard(["summit"]);
  dashboard.setHostCooling(true);
  await dashboard.poll();
  dashboard.advance(60_001);
  await dashboard.poll();
  assert.match(dashboard.counts().replaceAll(" (partial counts)", ""), PLACEHOLDER_COUNTS);
  assert.match(dashboard.partialDetail(), /summit.*\(excluded\)/s);
});

test("host retirement removes cached contributions and the offline marker", async () => {
  const dashboard = await mountHeldCountsDashboard();
  dashboard.setHostRetired(true);
  await dashboard.poll();
  assert.equal(dashboard.counts(), "Working: 1 session | Waiting: 0 sessions | Needs attention: 0 sessions | Stopped: 0 sessions");
  assert.equal(dashboard.partialDetail(), "");
});

test("focused counts and card reasons follow coverage and replacement snapshots", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), asyncPollMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const session = makeSession({ id: "review", title: "Review", turn_state: { phase: "waiting" } as Session["turn_state"] });
  let ext: Record<string, unknown> = { flagged: true };
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [session], machines: [{ name: "summit", ok: true }], ext }),
  };
  const Dashboard = await extendedDashboard(ssr, {
    sessionAttention: (_: readonly Session[], data?: Record<string, unknown>) => {
      if (data?.failed) throw new Error("private check failed");
      return data?.flagged ? { reasonFor: () => "Review requested" } : undefined;
    },
  });
  await act(async () => {
    mounted.root.render(createElement(Dashboard, { active: true, machines: ["summit"], enabledMachines: ["summit"],
      machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} }));
    await flushPromises();
  });
  await openFirstSession(mounted, "Open Review");
  const count = () => mounted.container.querySelector('.slot-focus-strip [data-status-group="attention"]')?.getAttribute("aria-label");
  assert.equal(count(), "Needs attention: 1 session");
  assert.equal(mounted.container.querySelector(".session-attention-reason")?.textContent, "Review requested");
  const poll = async () => act(async () => { await globalThis.__agentConsoleDashboardPollTask?.(); await flushPromises(); });
  ext = { failed: true };
  await poll();
  assert.equal(count(), "Needs attention: – sessions (partial counts)");
  assert.match(mounted.container.textContent ?? "", /summit: coverage unknown/);
  assert.doesNotMatch(mounted.container.textContent ?? "", /private check failed|Review requested/);
  ext = {};
  await poll();
  assert.equal(count(), "Needs attention: 0 sessions");
  assertNoElement(mounted.container, ".header-counts-notice");
});

test("attention coverage excludes account-disabled hosts on display and repair", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), asyncPollMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const machines = ["summit", "mesa"];
  let active = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [makeSession({ machine: "summit" })],
      machines: [{ name: "summit", ok: true }, { name: "mesa", ok: false, active }] }),
  };
  const inputs: string[][] = [];
  const Dashboard = await extendedDashboard(ssr, {
    sessionAttention: (_: readonly Session[], _ext: unknown, names: readonly string[]) => {
      inputs.push([...names]);
      return { coverageByMachine: new Map([["mesa", "unknown"]]) };
    },
  });
  await act(async () => {
    mounted.root.render(createElement(Dashboard, { active: true, machines, enabledMachines: machines,
      machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} }));
    await flushPromises();
  });
  const count = () => mounted.container.querySelector('[data-status-group="attention"]')?.getAttribute("aria-label");
  assert.equal(count(), "Needs attention: 0 sessions");
  assertNoElement(mounted.container, ".header-counts-notice");
  assert.deepEqual(inputs.at(-1), ["summit"]);
  inputs.length = 0;
  await openRepairConfirmation(mounted);
  assert.ok(inputs.length > 0);
  for (const names of inputs) assert.deepEqual(names, ["summit"]);
  active = true;
  await act(async () => { await globalThis.__agentConsoleDashboardPollTask?.(); await flushPromises(); });
  assert.deepEqual(inputs.at(-1), machines);
  assert.match(mounted.container.textContent ?? "", /mesa: coverage unknown/);
});
