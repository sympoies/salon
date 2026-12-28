import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { createElement } from "react";
import { act } from "react";
import type { Plugin } from "vite";
import { assertNoElement } from "./support/domAssert.ts";
import { sessionKey } from "../src/layout.ts";
import type { SessionsResponse } from "../src/types.ts";
import { makeSession } from "./support/fixtures.ts";
import { serializeActivitySseEvent } from "@agent-console/shared/activity";
import { createUiSsrHarness } from "./support/ssr.ts";
import {
  asyncPollMockPlugin,
  AUTO_STORAGE,
  chooseHarness,
  cleanUpDashboard,
  cleanupStack,
  dashboardApiMockPlugin,
  deferred,
  extendedDashboard,
  findAriaButton,
  findTextButton,
  flushPromises,
  historyPanelMockPlugin,
  installDom,
  MODE_STORAGE,
  openSessionFilters,
  setVisibleHosts,
  slotKeys,
  SLOTS_STORAGE,
  terminalPaneMockPlugin,
  waitForCondition,
} from "./support/dashboardBehavior.ts";

afterEach(cleanUpDashboard);

for (const width of [1280, 390]) {
  test(`claiming an unowned session confirms its incarnation and refreshes the list at ${width}px`, async () => {
    const mounted = installDom({ web: true });
    Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: width });
    cleanupStack.push(mounted.cleanup);
    const ssr = createUiSsrHarness([terminalPaneMockPlugin()]);
    cleanupStack.push(ssr.close);
    const originalFetch = globalThis.fetch;
    cleanupStack.push(async () => { globalThis.fetch = originalFetch; });
    const session = makeSession({ machine: "fixture", id: "sample", title: "Sample", session_incarnation: "runtime-42" });
    const claims: unknown[] = [];
    let owned = false;
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), "https://console.test").pathname;
      if (path === "/api/sessions") {
        const sessions = [
          owned ? session : { ...session, unowned: true },
          { ...session, id: "observer", title: "Observer", unowned: true, read_only: true },
        ];
        return Response.json({ ok: true, data: { sessions, machines: [{ name: "fixture", ok: true }] } });
      }
      if (path === "/api/sessions/fixture/sample/claim") {
        claims.push([init?.method, JSON.parse(String(init?.body))]);
        if (claims.length === 1) return Response.json({ ok: false, error: {
          code: "session-claim-refused", message: "daemon session runtime changed",
        } }, { status: 409 });
        if (claims.length === 2) return Response.json({ ok: false, error: {
          code: "session-claim-unavailable", message: "daemon inventory request failed",
        } }, { status: 502 });
        owned = true;
        return Response.json({ ok: true, data: { machine: "fixture", session_id: "sample", session_incarnation: "runtime-42" } });
      }
      return Response.json({ ok: false }, { status: 404 });
    };
    const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
    await act(async () => mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {},
      onDebug() {}, onUsage() {}, onSettings() {},
    })));
    const root = mounted.container;
    const menu = () => root.querySelector<HTMLElement>('[aria-label="Session menu for Sample"]');
    await waitForCondition(() => !!menu(), "the listed session");
    assert.equal(menu()?.querySelector(".unowned-badge")?.textContent, "Unowned");
    assert.equal(root.querySelectorAll(".unowned-badge").length, 1);
    const click = async (element: HTMLElement) => act(async () => { element.click(); await flushPromises(); });
    const open = async () => {
      await click(menu()!);
      await click(findTextButton(root, "Claim session"));
      const dialog = root.querySelector<HTMLElement>('[aria-labelledby="claim-session-title"]');
      assert.ok(dialog);
      assert.equal(dialog.querySelector("code")?.textContent, "runtime-42");
      return dialog;
    };
    await click(findTextButton(await open(), "Cancel"));
    assert.equal(claims.length, 0);
    const dialog = await open();
    const confirm = () => click(findTextButton(dialog, "Claim session"));
    await confirm();
    assert.match(dialog.querySelector('[role="alert"]')?.textContent ?? "", /Claim refused: daemon session runtime changed/);
    await confirm();
    assert.match(dialog.querySelector('[role="alert"]')?.textContent ?? "", /Claim unavailable.*daemon inventory/);
    await confirm();
    assert.deepEqual(claims, Array(3).fill(["POST", { expected_session_incarnation: "runtime-42" }]));
    await waitForCondition(() => !!menu() && !root.querySelector(".unowned-badge"), "the refreshed owned row");
    await click(menu()!);
    assert.doesNotMatch(root.textContent ?? "", /Claim session/);
  });
}

// A Dashboard with one listed session and a badge that exposes the refresh hook
// and the live session object the dashboard currently holds for it.
async function mountRefreshDashboard(refreshSessionInfo: () => Promise<unknown>, options: { readonly web?: boolean } = {}) {
  const mounted = installDom(options);
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const listed = makeSession({ id: "alpha", machine: "fixture", title: "Alpha", model: "model-a", session_incarnation: "inc-1" });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [listed], machines: [{ name: "fixture", ok: true }] }),
    refreshSessionInfo,
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const { UiExtensionsProvider, createUiExtensionRegistry, useSessionRefresh } =
    await ssr.loadModule<typeof import("../src/extensions.tsx")>("/src/extensions.tsx");
  let hook!: ReturnType<typeof useSessionRefresh>;
  let live: Record<string, unknown> | undefined;
  const Probe = () => { hook = useSessionRefresh(); return null; };
  const registry = createUiExtensionRegistry([{ id: "refresher", sessionBadges: [{ id: "probe", render: item => {
    live = item as Record<string, unknown>;
    return createElement(Probe);
  } }] }]);
  await act(async () => mounted.root.render(createElement(UiExtensionsProvider, { registry },
    createElement(Dashboard, { active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {},
      onDebug() {}, onUsage() {}, onSettings() {} }))));
  await waitForCondition(() => hook !== undefined && live !== undefined, "a mounted refresh consumer");
  return { mounted, refresh: (target: { machine: string; id: string }) => hook.refresh(target), live: () => live! };
}

for (const width of [1440, 390]) {
  test(`${width}px: the activity panel opens a parent on another machine, but never a session that reused its id`, async () => {
    const mounted = installDom();
    Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: width });
    Object.defineProperty(mounted.window, "innerHeight", { configurable: true, value: width <= 760 ? 844 : 900 });
    cleanupStack.push(mounted.cleanup);
    const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
    cleanupStack.push(ssr.close);
    const parent = { machine: "maple", session_id: "parent", session_created_at: "2026-07-01T00:00:00Z" };
    const opener = { machine: "maple", session_id: "reused", session_created_at: "2026-07-01T00:00:00Z" };
    globalThis.__agentConsoleDashboardBehaviorApiMock = {
      listSessions: async () => ({ ok: true, sessions: [
        makeSession({ id: "child", machine: "fixture", title: "Child" }),
        makeSession({ id: "parent", machine: "maple", title: "Parent", created_at: parent.session_created_at }),
        makeSession({ id: "reused", machine: "maple", title: "Replacement", created_at: "2026-07-02T00:00:00Z" }),
      ], machines: [{ name: "fixture", ok: true }, { name: "maple", ok: true }] }),
      getSessionInfo: async session => session.id === "child" ? { parent, opener } : null,
    };
    const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
    await act(async () => mounted.root.render(createElement(Dashboard, { active: true, machines: ["fixture", "maple"],
      enabledMachines: ["fixture", "maple"], machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} })));
    await waitForCondition(() => mounted.container.querySelector('[aria-label="Open Child"]') !== null, "the session list");
    const card = mounted.container.querySelector('[aria-label="Open Child"]')!.closest("li")!;
    await act(async () => { card.querySelector<HTMLButtonElement>(".session-activity-trigger")!.click(); await flushPromises(); });
    assert.match(card.textContent ?? "", /Openerreused/);
    assertNoElement(card, '[aria-label="Open opener session reused"]');
    await act(async () => { card.querySelector<HTMLButtonElement>('[aria-label="Open parent session parent"]')!.click(); await flushPromises(); });
    const focused = () => mounted.container.querySelector(".terminal-slot.is-focused");
    await waitForCondition(() => /Parent/.test(focused()?.textContent ?? ""), "the parent session view");
  });
}

const refreshReply = (id: string, incarnation: string) => ({ ok: true, changed: ["model"], unavailable: ["account"],
  session: { id, agent: "codex", session_incarnation: incarnation, model: "model-b" } });

test("the dashboard refresh control reports an unapplied reply as failed and applies a matching one", async () => {
  let answer = refreshReply("gone", "inc-1");
  const { refresh, live } = await mountRefreshDashboard(async () => answer);

  let state!: Awaited<ReturnType<typeof refresh>>;
  await act(async () => { state = await refresh({ machine: "fixture", id: "gone" }); });
  assert.equal(state.status, "failed", "a reply for a session the list no longer has is not reported as updated");

  answer = refreshReply("alpha", "inc-1");
  await act(async () => { state = await refresh({ machine: "fixture", id: "alpha" }); });
  assert.equal(state.status, "updated");
  assert.equal(live().model, "model-b");
});

test("a refresh that resolves while an activity update is still queued keeps both", async () => {
  const realFetch = globalThis.fetch;
  cleanupStack.push(async () => { globalThis.fetch = realFetch; });
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  globalThis.fetch = (async (input: unknown) => String(input).startsWith("/api/activity/events")
    ? new Response(new ReadableStream<Uint8Array>({ start(controller) { feed = controller; } }),
      { headers: { "content-type": "text/event-stream" } })
    : new Response("{}", { status: 404 })) as typeof fetch;
  let release!: (reply: unknown) => void;
  const { refresh, live } = await mountRefreshDashboard(() => new Promise(resolve => { release = resolve; }), { web: true });
  await waitForCondition(() => feed !== undefined, "the activity stream connection");

  const activity = serializeActivitySseEvent({
    schema_version: "agent-session.activity-stream.event.v1", type: "snapshot", stream_id: "boot-a", sequence: 1,
    machine: "fixture", observed_at: "2026-10-29T00:00:00Z",
    sessions: [{ id: "alpha", turn_state: {
      schema_version: "agent-session.turn-state.v1", phase: "working", phase_changed_at: "2026-10-29T00:00:00Z", revision: 1,
      source: { kind: "provider_hook", provider: "codex", confidence: "authoritative" },
      current_turn: { started_at: "2026-10-29T00:00:00Z" }, last_turn: null,
    } }],
  } as Parameters<typeof serializeActivitySseEvent>[0]);
  let state!: Awaited<ReturnType<typeof refresh>>;
  await act(async () => {
    const pending = refresh({ machine: "fixture", id: "alpha" });
    feed.enqueue(new TextEncoder().encode(activity));
    // Let the stream deliver the event so its state update is queued, unrendered, before the refresh resolves.
    for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setTimeout(resolve, 0));
    release(refreshReply("alpha", "inc-1"));
    state = await pending;
  });
  assert.equal(state.status, "updated");
  assert.equal((live().turn_state as { phase?: string } | undefined)?.phase, "working", "the queued activity update survives");
  assert.equal(live().model, "model-b", "and the refreshed facts are applied");
  feed.close();
});

test("Dashboard joins its initial session read when polling starts", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), asyncPollMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const initial = deferred<SessionsResponse>();
  let calls = 0;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => {
      calls += 1;
      return calls === 1 ? initial.promise : { ok: true, sessions: [], machines: [] };
    },
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit"],
      enabledMachines: ["summit"],
      machineColors: {},
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });
  assert.equal(calls, 1);
  const poll = globalThis.__agentConsoleDashboardPollTask?.();
  await flushPromises();
  assert.equal(calls, 1, "the first poll shares the in-flight initial read");
  initial.resolve({ ok: true, sessions: [], machines: [] });
  await act(async () => { await poll; });
  await act(async () => { await globalThis.__agentConsoleDashboardPollTask?.(); });
  assert.equal(calls, 2, "a later poll starts a fresh read");
});

test("performance capture marks a usable list only after the dashboard commits a successful result", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), asyncPollMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const initial = deferred<SessionsResponse>();
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => initial.promise,
  };
  const { startPerformanceCapture } = await ssr.loadModule<typeof import("../src/performanceSummary.ts")>("/src/performanceSummary.ts");
  const { debugEvents } = await ssr.loadModule<typeof import("../src/debugLog.ts")>("/src/debugLog.ts");
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  startPerformanceCapture("normal");
  const props = {
    machines: ["summit"], enabledMachines: ["summit"], machineColors: {},
    onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
  };
  await act(async () => {
    mounted.root.render(createElement(Dashboard, { ...props, active: false }));
    await flushPromises();
  });
  const usable = () => debugEvents().filter((row) => row.route === "/performance/session-list" && row.phase === "usable");
  assert.equal(usable().length, 0);
  initial.resolve({ ok: true, sessions: [], machines: [{ name: "summit", ok: true }] });
  await act(async () => { await flushPromises(); });
  assert.equal(usable().length, 0, "a backgrounded dashboard is not yet usable");
  await act(async () => { mounted.root.render(createElement(Dashboard, { ...props, active: true })); });
  assert.equal(usable().length, 1);
  await act(async () => { await globalThis.__agentConsoleDashboardPollTask?.(); });
  assert.equal(usable().length, 1);
});

test("an old enabled-machine poll cannot mutate a replacement activity generation", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const oldPoll = deferred<SessionsResponse>();
  const oldSession = makeSession({ id: "old", machine: "summit", title: "Old Summit" });
  const newSession = makeSession({ id: "new", machine: "mesa", title: "Current MESA" });
  const calls: string[][] = [];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async (machines = []) => {
      calls.push([...machines]);
      return machines.includes("summit")
        ? oldPoll.promise
        : { ok: true, sessions: [newSession], machines: [{ name: "mesa", ok: true }] };
    },
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const props = {
    active: true,
    machines: ["summit", "mesa"],
    machineColors: {},
    onDebug: () => {},
    onUsage: () => {},
    onSettings: () => {},
  } as const;

  await act(async () => {
    mounted.root.render(createElement(Dashboard, { ...props, enabledMachines: ["summit"] }));
    await flushPromises();
  });
  await act(async () => {
    mounted.root.render(createElement(Dashboard, { ...props, enabledMachines: ["mesa"] }));
    await flushPromises();
  });
  assert.match(mounted.container.textContent ?? "", /Current MESA/);

  await act(async () => {
    oldPoll.resolve({ ok: true, sessions: [oldSession], machines: [{ name: "summit", ok: true }] });
    await flushPromises();
  });

  assert.equal(calls.some((machines) => machines.includes("summit")), true);
  assert.doesNotMatch(mounted.container.textContent ?? "", /Old Summit/);
  assert.match(mounted.container.textContent ?? "", /Current MESA/);
});

test("shared host filters expose permitted hosts and filter rendered sessions", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const primary = makeSession({ id: "primary", machine: "summit", title: "Primary Session" });
  const studio = makeSession({ id: "studio", machine: "studio-mac", title: "Studio Session" });
  const pollRequests: string[][] = [];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async (machines = []) => {
      pollRequests.push([...machines]);
      return ({
      ok: true,
      sessions: [primary, studio],
      machines: [
        { name: "summit", ok: true },
        { name: "studio-mac", ok: true },
      ],
      });
    },
  };
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["studio-mac/studio"]));

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit", "studio-mac"],
      enabledMachines: ["summit", "studio-mac"],
      machineColors: {},
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });

  await openSessionFilters(mounted);
  const hosts = [...mounted.container.querySelectorAll<HTMLInputElement>(".session-filter-host input")];
  assert.deepEqual(hosts.map(input => input.value), ["summit", "studio-mac"]);
  assert.match(mounted.container.textContent ?? "", /Primary Session/);
  assert.match(mounted.container.textContent ?? "", /Studio Session/);

  await setVisibleHosts(mounted, ["summit"]);

  assert.match(mounted.container.textContent ?? "", /Primary Session/);
  assert.deepEqual(pollRequests.at(-1), ["summit", "studio-mac"], "an excluded host with a retained overview slot stays in the poll allowlist");
});

test("filtered polls retain capabilities for permitted hosts omitted from the response", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin(), historyPanelMockPlugin()]);
  cleanupStack.push(ssr.close);
  const profile = { id: "studio-codex", label: "Studio Codex", agent: "codex", provider_resume_import_supported: true };
  const pollRequests: string[][] = [];
  const accountRequests: string[] = [];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async (machines = []) => {
      pollRequests.push([...machines]);
      return {
        ok: true,
        sessions: [],
        machines: machines.map(name => name === "studio-mac"
          ? { name, ok: true, capabilities: { history: true, codex_account_switch: true }, agent_profiles: [profile] }
          : { name, ok: true }),
      };
    },
    listAccounts: async (_provider, machine) => { accountRequests.push(machine); return { accounts: [{ id: `${machine}-account`, label: `${machine} account` }] }; },
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["summit", "studio-mac"], enabledMachines: ["summit", "studio-mac"], machineColors: {},
      onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
    }));
    await flushPromises();
  });
  await openSessionFilters(mounted);
  await setVisibleHosts(mounted, ["summit"]);
  assert.deepEqual(pollRequests.at(-1), ["summit", "studio-mac"], "excluded hosts stay current for facet counts");
  await act(async () => {
    mounted.container.querySelector<HTMLElement>(".header-menu-trigger")!.click();
    findTextButton(mounted.container, "History").click();
    await flushPromises();
  });
  assert.deepEqual(mounted.container.querySelector(".history-resume-stub")?.getAttribute("data-machines"), "studio-mac");
  await act(async () => {
    mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Close history"]')!.click();
    await flushPromises();
    findTextButton(mounted.container, "New").click();
    await flushPromises();
  });
  await act(async () => {
    mounted.container.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label^="Machine:"]')!.click();
    await flushPromises();
    [...mounted.container.querySelectorAll<HTMLButtonElement>('button[role="option"]')].find(option => option.textContent?.includes("studio-mac"))!.click();
    await flushPromises();
  });
  assert.ok(accountRequests.includes("studio-mac"), "retained capability metadata keeps the excluded host's account inventory active");
  await act(async () => {
    mounted.container.querySelector<HTMLButtonElement>('button[role="combobox"][aria-label^="Agent:"]')!.click();
    await flushPromises();
  });
  assert.match(mounted.container.textContent ?? "", /Studio Codex/);
});

test("shared host and harness filters compose and clear together", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const control = makeSession({ id: "control-1", machine: "host-a", agent: "claude", role: "coordinator", repo_name: "control", coordinator_tree: { depth: 0 } });
  const child = makeSession({
    id: "control-child", machine: "host-b", role: "reviewer", repo_name: "agent-console",
    dispatched_by: { machine: "host-a", session_id: "control-1", repo_name: "control" },
    coordinator_tree: { depth: 1 },
  });
  const plain = makeSession({ id: "plain", machine: "host-b", role: "worker", repo_name: "agent-console" });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [control, child, plain], machines: [{ name: "host-a", ok: true }, { name: "host-b", ok: true }] }),
    fetchLayoutOrder: async () => ({ reachable: true, order: [control, child, plain].map(sessionKey), revision: 1 }),
    putLayoutOrder: async (order) => ({ reachable: true, order, revision: 2 }),
  };
  mounted.window.localStorage.setItem(AUTO_STORAGE, "1");
  const Dashboard = await extendedDashboard(ssr, { sessionRole: () => (row: { session_id: string }) => row.session_id === "plain" ? "lead" : null });
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["host-a", "host-b"], enabledMachines: ["host-a", "host-b"], machineColors: {},
      onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
    }));
    await flushPromises();
  });
  assert.deepEqual(new Set(slotKeys(mounted.container)), new Set(["host-a/control-1", "host-b/control-child", "host-b/plain"]));
  await openSessionFilters(mounted);
  await setVisibleHosts(mounted, ["host-a"]);
  assert.deepEqual(slotKeys(mounted.container), ["host-a/control-1"]);
  await openSessionFilters(mounted);
  await chooseHarness(mounted, "codex");
  await act(async () => {
    [...mounted.container.querySelectorAll<HTMLButtonElement>(".session-filter-panel-actions button")]
      .find(button => button.textContent === "Apply filters")!.click();
    await flushPromises();
  });
  assert.match(mounted.container.querySelector(".session-list-empty")!.textContent!, /No matching sessions/);
  await act(async () => { findTextButton(mounted.container, "Clear all").click(); await flushPromises(); });
  assert.deepEqual(new Set(slotKeys(mounted.container)), new Set(["host-a/control-1", "host-b/control-child", "host-b/plain"]));

  await openSessionFilters(mounted);
  const rolesGroup = mounted.container.querySelector<HTMLDetailsElement>('[data-filter-dimension="roles"]')!;
  rolesGroup.open = true;
  const roleValues = [...rolesGroup.querySelectorAll<HTMLInputElement>("input")].map(input => input.value);
  assert.ok(roleValues.includes("lead") && !roleValues.includes("worker"), "the host role hook names the Roles facet");
  // Every session has a role, so isolating "No role" matches nothing; an empty selection can never apply.
  const noRole = rolesGroup.querySelector<HTMLInputElement>('input[value=""]')!;
  await act(async () => { noRole.click(); await flushPromises(); });
  await act(async () => {
    [...mounted.container.querySelectorAll<HTMLButtonElement>(".session-filter-panel-actions button")]
      .find(button => button.textContent === "Apply filters")!.click();
    await flushPromises();
  });
  assert.match(mounted.container.querySelector(".session-list-empty")!.textContent!, /No matching sessions/);
  assert.ok([...mounted.container.querySelectorAll<HTMLButtonElement>(".session-list-empty button")]
    .some(button => button.textContent === "Clear all"), "a roles-only empty state keeps the Clear all action");
});

test("Dashboard renders every filtered mobile session and hides the single-page header pager", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 390 });
  Object.defineProperty(mounted.window, "innerHeight", { configurable: true, value: 844 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);

  const sessions = Array.from({ length: 6 }, (_, index) => makeSession({
    id: `mobile-list-${index + 1}`,
    title: `Mobile list ${index + 1}`,
    created_at: `2026-07-23T00:0${index}:00Z`,
  }));
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions,
      machines: [{ name: "summit", ok: true }],
    }),
  };

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit"],
      enabledMachines: ["summit"],
      machineColors: {},
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });

  assert.equal(mounted.container.querySelectorAll(".mobile-session-card").length, 6);
  assert.ok(!mounted.container.querySelector(".session-list-pagination"), "a phone with one page hides the pager");
  assert.match(mounted.container.textContent ?? "", /Mobile list 6/);
});

test("Dashboard restores the mobile session list scroll position after leaving a session", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 390 });
  Object.defineProperty(mounted.window, "innerHeight", { configurable: true, value: 844 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);

  const sessions = Array.from({ length: 6 }, (_, index) => makeSession({
    id: `mobile-scroll-${index + 1}`,
    title: `Mobile scroll ${index + 1}`,
    created_at: `2026-07-23T00:0${index}:00Z`,
  }));
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions,
      machines: [{ name: "summit", ok: true }],
    }),
  };

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit"],
      enabledMachines: ["summit"],
      machineColors: {},
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });

  const list = mounted.container.querySelector<HTMLOListElement>(".mobile-session-list");
  assert.equal(list !== null, true, "expected the mobile overview list");
  if (!list) return;
  list.scrollTop = 320;
  list.dispatchEvent(new mounted.window.Event("scroll"));

  const openTarget = mounted.container.querySelector<HTMLElement>(".mobile-session-card-open-action");
  assert.equal(openTarget !== null, true, "expected the mobile preview Open action");
  if (!openTarget) return;
  await act(async () => {
    openTarget.click();
    await flushPromises();
  });
  assertNoElement(mounted.container, ".mobile-session-list");

  const backButton = mounted.container.querySelector<HTMLButtonElement>("[aria-label='Back to session list']");
  assert.equal(backButton !== null, true, "expected the focused-session back button");
  if (!backButton) return;
  await act(async () => {
    backButton.click();
    await flushPromises();
  });

  const restoredList = mounted.container.querySelector<HTMLOListElement>(".mobile-session-list");
  assert.equal(restoredList?.scrollTop ?? null, 320);
});

test("Dashboard ignores the retired Board capability while retaining overview sessions", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    asyncPollMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const existingSession = makeSession({ id: "existing", machine: "summit", title: "Existing" });
  const otherSession = makeSession({ id: "other", machine: "summit", title: "Other" });
  let advertised = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [existingSession, otherSession],
      machines: [{ name: "summit", ok: true }],
      capabilities: advertised ? { session_board: true } : {},
    }),
  };
  const menuItems = () => [...mounted.container.querySelectorAll<HTMLButtonElement>(".header-menu-item")]
    .map((item) => item.textContent?.trim());
  const toggleMenu = async () => {
    await act(async () => {
      mounted.container.querySelector<HTMLElement>(".header-menu-trigger")
        ?.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
      await flushPromises();
    });
  };

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit"],
      enabledMachines: ["summit"],
      machineColors: {},
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });
  await act(async () => {
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });

  await toggleMenu();
  assert.equal(menuItems().includes("Board"), false, "no Board entry before the edge advertises the route");
  await toggleMenu();

  advertised = true;
  await act(async () => {
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  await toggleMenu();
  assert.equal(menuItems().includes("Board"), false, "shared backend capability never restores the retired UI");
  assertNoElement(mounted.container, ".board-modal");
  assert.ok(mounted.container.querySelector('[data-slot-key="summit/existing"]'), "overview sessions remain available");
  for (const item of ["Usage", "Debug", "Settings"]) assert.ok(menuItems().includes(item), `${item} remains available`);
});

test("mobile session ordinal and pager follow the list when local slots have a different order", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window,"innerWidth",{configurable:true,value:390});
  Object.defineProperty(mounted.window,"innerHeight",{configurable:true,value:844});
  cleanupStack.push(mounted.cleanup);
  const slotOrderPlugin: Plugin = { name:"navigation-slot-order",enforce:"pre",
    resolveId(source, importer) { return source === "./useLayoutSync.ts" && importer?.endsWith("/Dashboard.tsx") ? "\0navigation-layout" : null; },
    load(id) { return id === "\0navigation-layout" ? `import {useEffect} from "react";
      export function useLayoutSync({setSlots}) {
        useEffect(() => { setSlots(["summit/c","summit/b","summit/a",null]); },[setSlots]);
        return {orderedSessionKeys:["summit/a","summit/b","summit/c"],applyLayoutLocalOrder(){},persistLayoutLocalOrder(){},cancelPendingLayoutDebounce(){}};
      }` : null; }
  };
  const ssr = createUiSsrHarness([slotOrderPlugin,dashboardApiMockPlugin(),terminalPaneMockPlugin()]); cleanupStack.push(ssr.close);
  const sessions = ["a","b","c"].map(id => makeSession({id,title:`Order ${id}`,created_at:"2026-09-30T00:00:00Z"}));
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions:async () => ({ok:true,sessions,machines:[{name:"summit",ok:true}]}),
    fetchLayoutOrder:async () => ({reachable:false,order:[],revision:null}),
  };
  mounted.window.localStorage.setItem(MODE_STORAGE,"4"); mounted.window.localStorage.setItem(AUTO_STORAGE,"0");
  mounted.window.localStorage.setItem(SLOTS_STORAGE,JSON.stringify(["summit/a","summit/b","summit/c",null]));
  const {Dashboard} = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => { mounted.root.render(createElement(Dashboard,{active:true,machines:["summit"],enabledMachines:["summit"],machineColors:{},onDebug(){},onUsage(){},onSettings(){}})); await flushPromises(); });
  const cards = [...mounted.container.querySelectorAll<HTMLElement>(".mobile-session-card")];
  assert.equal(cards.length,3);
  const labels = cards.map(card => card.querySelector(".mobile-session-card-title")?.textContent ?? "");
  await act(async () => { cards[0].querySelector<HTMLButtonElement>(".mobile-session-card-open-action")!.click(); await flushPromises(); });
  assert.equal(mounted.container.querySelector(".slot-ordinal")?.textContent?.replace(/\s+/g," ").trim(),"1 / 3");
  await act(async () => { findAriaButton(mounted.container,"Next session").click(); await flushPromises(); });
  assert.equal(mounted.container.querySelector(".slot-ordinal")?.textContent?.replace(/\s+/g," ").trim(),"2 / 3");
  const focused = mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused");
  assert.equal(focused?.dataset.slotKey,`summit/${labels[1].slice(-1)}`);
});

test("phone cards show neutral role chips for every session without extensions", async () => {
  const sessions = ["coordinator", "domain-coordinator", "reviewer"].map((role, index) => makeSession({ id: role, machine: "host-a", title: role, role, created_at: `2026-10-01T00:00:0${index}Z` }));
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 360 });
  Object.defineProperty(mounted.window, "innerHeight", { configurable: true, value: 800 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions, machines: [{ name: "host-a", ok: true }] }),
    fetchLayoutOrder: async () => ({ reachable: false, order: [], revision: null }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, { active: true, machines: ["host-a"], enabledMachines: ["host-a"], machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} }));
    await flushPromises();
  });
  const cards = [...mounted.container.querySelectorAll(".mobile-session-card")];
  assert.equal(cards.length, sessions.length);
  for (const session of sessions) assert.ok(mounted.container.querySelector(`[data-session-key="${session.machine}/${session.id}"]`) || [...cards].some(card => card.textContent?.includes(session.id)));
  assert.deepEqual([...mounted.container.querySelectorAll(".session-role-chip")].map(chip => chip.textContent).sort(), ["coordinator", "domain-coordinator", "reviewer"].sort());
});

test("#987 Workspace selections save through Dashboard, survive remount and stay isolated per principal", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 1440 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const storage = await ssr.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
  cleanupStack.push(() => storage.setPrincipalStorageNamespace(null));
  storage.setPrincipalStorageNamespace("workspace-one");
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [
      makeSession({ id: "team-a", machine: "fixture", workspace: "team-a" }),
      makeSession({ id: "team-b", machine: "fixture", workspace: "team-b" }),
      makeSession({ id: "legacy", machine: "fixture" }),
    ], machines: [{ name: "fixture", ok: true }] }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const props = { active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {},
    defaultAutoResume: false, terminalRenderMode: "realtime" as const, terminalSelectedPaneRealtime: true,
    onDebug() {}, onUsage() {}, onSettings() {} };
  const count = () => mounted.container.querySelectorAll('.terminal-slot[data-slot-key]').length;
  const mount = async (expected: number) => {
    await act(async () => mounted.root.render(createElement(Dashboard, props)));
    await waitForCondition(() => count() === expected, "workspace filtered cards");
  };
  const open = async () => {
    const trigger = mounted.container.querySelector<HTMLButtonElement>('.session-filters-trigger'); assert.ok(trigger);
    await act(async () => trigger.click());
  };
  await mount(3);
  await open();
  const teamA = mounted.container.querySelector<HTMLInputElement>('[data-filter-dimension="workspaces"] input[value="team-a"]'); assert.ok(teamA);
  await act(async () => teamA.click());
  await act(async () => mounted.container.querySelector<HTMLButtonElement>('.session-filter-panel-actions .primary')!.click());
  assert.equal(count(), 1);
  const key = "agent-console.principal.workspace-one.agent-console.workspaces.v2";
  assert.equal(mounted.window.localStorage.getItem(key), '["team-a"]');
  await act(async () => mounted.root.render(null));
  await mount(1);
  assert.ok(mounted.container.querySelector('.terminal-slot[data-slot-key="fixture/team-a"]'));
  await act(async () => mounted.root.render(null));
  storage.setPrincipalStorageNamespace("workspace-two");
  await mount(3);
  await act(async () => mounted.root.render(null));
  storage.setPrincipalStorageNamespace("workspace-one");
  await mount(1);
  await open();
  await act(async () => mounted.container.querySelector<HTMLButtonElement>('.session-filter-panel-actions .btn')!.click());
  assert.equal(count(), 3);
  assert.equal(mounted.window.localStorage.getItem(key), "null");
  await act(async () => mounted.root.render(null));
  await mount(3);
});

test("a complete empty poll preserves a saved workspace when another appears later", async () => {
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]); cleanupStack.push(ssr.close);
  mounted.window.localStorage.setItem("agent-console.workspaces.v2", '["team-a"]');
  const sessions: ReturnType<typeof makeSession>[] = [];
  let calls = 0;
  globalThis.__agentConsoleDashboardBehaviorApiMock = { listSessions: async () => { calls++; return { ok: true, sessions, machines: [{ name: "fixture", ok: true }] }; } };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const props = { active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} };
  await act(async () => { mounted.root.render(createElement(Dashboard, props)); await flushPromises(); });
  await waitForCondition(() => calls > 0, "empty session poll");
  assert.equal(mounted.window.localStorage.getItem("agent-console.workspaces.v2"), '["team-a"]');
  await act(async () => mounted.root.render(null));
  sessions.push(makeSession({ id: "b", machine: "fixture", workspace: "team-b" }));
  await act(async () => { mounted.root.render(createElement(Dashboard, props)); await flushPromises(); });
  await waitForCondition(() => calls > 1, "later session poll");
  assert.equal(Boolean(mounted.container.querySelector('.terminal-slot[data-slot-key="fixture/b"]')), false);
  assert.equal(mounted.window.localStorage.getItem("agent-console.workspaces.v2"), '["team-a"]');
});

for (const [key, saved, expected] of [
  ["excluded-workspaces.v1", '["team-a"]', ["fixture/b", "fixture/legacy"]],
  ["excluded-workspaces.v1", "[]", ["fixture/a", "fixture/b", "fixture/legacy"]],
  ["workspaces.v2", '["team-a","team-b",null]', ["fixture/a", "fixture/b", "fixture/legacy"]],
] as const) test(`#987 Dashboard migrates ${key} ${saved} before rendering the first list`, async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  mounted.window.localStorage.setItem(`agent-console.${key}`, saved);
  const sessions = [makeSession({ id: "a", machine: "fixture", workspace: "team-a" }),
    makeSession({ id: "b", machine: "fixture", workspace: "team-b" }),
    makeSession({ id: "legacy", machine: "fixture" })];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions, machines: [{ name: "fixture", ok: true }] }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const props = { active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {},
    onDebug() {}, onUsage() {}, onSettings() {} };
  await act(async () => { mounted.root.render(createElement(Dashboard, props)); await flushPromises(); });
  await waitForCondition(() => slotKeys(mounted.container).filter(Boolean).length === expected.length, "migrated matching slots");
  assert.deepEqual(slotKeys(mounted.container).filter(Boolean), [...expected]);
  const canonical = saved === '["team-a"]' ? '["team-b",null]' : key === "workspaces.v2" ? saved : "null";
  assert.equal(mounted.window.localStorage.getItem("agent-console.workspaces.v2"), canonical);
  await act(async () => mounted.root.render(null));
  sessions.push(makeSession({ id: "c", machine: "fixture", workspace: "team-c" }));
  await act(async () => { mounted.root.render(createElement(Dashboard, props)); await flushPromises(); });
  await waitForCondition(() => slotKeys(mounted.container).filter(Boolean).length === expected.length + (canonical === "null" ? 1 : 0), "new workspace after canonical reload");
  assert.equal(Boolean(mounted.container.querySelector('.terminal-slot[data-slot-key="fixture/c"]')), canonical === "null");
});

for (const mobile of [false, true]) test(`reviewer990 initial migration preserves staged repo ${mobile}`, async () => {
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: mobile ? 384 : 1440 });
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]); cleanupStack.push(ssr.close);
  mounted.window.localStorage.setItem("agent-console.excluded-workspaces.v1", '["team-a"]');
  const pending = deferred<SessionsResponse>();
  globalThis.__agentConsoleDashboardBehaviorApiMock = { listSessions: () => pending.promise };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, { active: true, machines: ["fixture"], enabledMachines: ["fixture"],
      machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} }));
    await flushPromises();
  });
  const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-filters-trigger"); assert.ok(trigger);
  await act(async () => { trigger.click(); await flushPromises(); });
  const repo = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Repository"]'); assert.ok(repo);
  await act(async () => {
    repo.focus();
    Object.getOwnPropertyDescriptor(mounted.window.HTMLInputElement.prototype, "value")?.set?.call(repo, "staged-repo");
    repo.dispatchEvent(new mounted.window.Event("input", { bubbles: true }));
    repo.dispatchEvent(new mounted.window.KeyboardEvent("keyup", { key: "a", bubbles: true }));
    await flushPromises();
  });
  await act(async () => {
    pending.resolve({ ok: true, sessions: [makeSession({ id: "a", machine: "fixture", workspace: "team-a" }),
      makeSession({ id: "b", machine: "fixture", workspace: "team-b" }), makeSession({ id: "u", machine: "fixture" })],
    machines: [{ name: "fixture", ok: true }] });
    await flushPromises();
  });
  assert.equal(repo.value, "staged-repo", "first-list migration cannot discard unrelated staged repo");
  await act(async () => { mounted.container.querySelector<HTMLButtonElement>(".session-filter-panel-actions .primary")!.click(); await flushPromises(); });
  assert.equal(mounted.window.localStorage.getItem("agent-console.workspaces.v2"), '["team-b",null]',
    "Apply must not overwrite migrated exclusion with the old draft");
});

for (const [key, saved] of [["excluded-workspaces.v1", '["team-b"]'], ["workspaces.v2", '["team-a",null]']] as const)
  test(`reviewer990 partial snapshot recovery preserves ${key}`, async () => {
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), asyncPollMockPlugin(), terminalPaneMockPlugin()]); cleanupStack.push(ssr.close);
  mounted.window.localStorage.setItem(`agent-console.${key}`, saved);
  let recovered = false;
  const online = [makeSession({ id: "a", machine: "host-a", workspace: "team-a" }), makeSession({ id: "u", machine: "host-a" })];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true,
      sessions: recovered ? [...online, makeSession({ id: "b", machine: "host-b", workspace: "team-b" })] : online,
      machines: [{ name: "host-a", ok: true }, { name: "host-b", ok: recovered }] }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, { active: true, machines: ["host-a", "host-b"], enabledMachines: ["host-a", "host-b"],
      machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} }));
    await flushPromises();
  });
  await waitForCondition(() => slotKeys(mounted.container).filter(Boolean).length === 2, "first partial list");
  // An untouched editor must not normalize an explicit subset against partial choices either.
  await openSessionFilters(mounted);
  await act(async () => { mounted.container.querySelector<HTMLButtonElement>(".session-filter-panel-actions .primary")!.click(); await flushPromises(); });
  if (key === "workspaces.v2") assert.equal(mounted.window.localStorage.getItem("agent-console.workspaces.v2"), saved);
  await act(async () => { recovered = true; await globalThis.__agentConsoleDashboardPollTask?.(); await flushPromises(); });
  assertNoElement(mounted.container, '.terminal-slot[data-slot-key="host-b/b"]',
    "an excluded workspace must not become visible merely because its host recovers");
});

test("reviewer990-extra unrelated Apply retains an explicit workspace restriction", async () => {
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 1440 });
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), asyncPollMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  mounted.window.localStorage.setItem("agent-console.workspaces.v2", '["team-a",null]');
  let phase = 0;
  const online = [makeSession({ id: "a", machine: "host-a", workspace: "team-a", repo_name: "staged-repo" }),
    makeSession({ id: "u", machine: "host-a", repo_name: "staged-repo" })];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true,
      sessions: phase === 2 ? [...online, makeSession({ id: "b", machine: "host-b", workspace: "team-b", repo_name: "staged-repo" })] : online,
      machines: [{ name: "host-a", ok: true }, { name: "host-b", ok: phase > 0 }] }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, { active: true, machines: ["host-a", "host-b"], enabledMachines: ["host-a", "host-b"],
      machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} }));
    await flushPromises();
  });
  await waitForCondition(() => slotKeys(mounted.container).filter(Boolean).length === 2, "initial partial list");
  await openSessionFilters(mounted);
  const repo = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Repository"]'); assert.ok(repo);
  await act(async () => {
    repo.focus();
    Object.getOwnPropertyDescriptor(mounted.window.HTMLInputElement.prototype, "value")!.set!.call(repo, "staged-repo");
    repo.dispatchEvent(new mounted.window.Event("input", { bubbles: true }));
    repo.dispatchEvent(new mounted.window.KeyboardEvent("keyup", { key: "a", bubbles: true }));
    await flushPromises();
  });
  await act(async () => { mounted.container.querySelector<HTMLButtonElement>(".session-filter-panel-actions .primary")!.click(); await flushPromises(); });
  await act(async () => { phase = 1; await globalThis.__agentConsoleDashboardPollTask?.(); await flushPromises(); });
  const afterComplete = mounted.window.localStorage.getItem("agent-console.workspaces.v2");
  await act(async () => { phase = 2; await globalThis.__agentConsoleDashboardPollTask?.(); await flushPromises(); });
  assertNoElement(mounted.container, '.terminal-slot[data-slot-key="host-b/b"]',
    "an explicit selection must continue excluding newly visible workspaces");
  assert.equal(afterComplete, '["team-a",null]');
});

test("#1307 an empty list whose hosts are all disabled says so and links to Account hosts", async () => {
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(() => ssr.close());
  const mounted = installDom(); cleanupStack.push(mounted.cleanup);
  const active = new Map([["host-a", false], ["host-b", false]]);
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [],
      machines: [...active].map(([name, on]) => on ? { name, ok: true } : { name, ok: false, active: false }) }),
  };
  const opened: unknown[][] = [];
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const render = async (machines: readonly string[]) => act(async () => {
    mounted.root.render(createElement(Dashboard, { active: true, machines, enabledMachines: machines, machineColors: {},
      onDebug() {}, onUsage() {}, onSettings: (...args: unknown[]) => { opened.push(args); } }));
    await flushPromises();
  });
  await render(["host-a", "host-b"]);
  const empty = () => mounted.container.querySelector(".empty")?.textContent ?? "";
  assert.match(empty(), /All hosts are disabled/);
  assert.doesNotMatch(empty(), /New/, "creating a session cannot help while every host is disabled");
  await act(async () => findTextButton(mounted.container, "Open Account hosts").click());
  assert.deepEqual(opened, [["account-hosts"]]);
  // A saved filter must not hide the cause.
  await openSessionFilters(mounted);
  await setVisibleHosts(mounted, ["host-a"]);
  assert.match(empty(), /All hosts are disabled/);
  // One enabled host is enough for the ordinary empty state.
  await openSessionFilters(mounted);
  await act(async () => { findTextButton(mounted.container, "Clear all").click(); await flushPromises(); });
  active.set("host-b", true);
  await render(["host-b", "host-a"]);
  assert.match(empty(), /No sessions/);
});
