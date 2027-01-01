import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { createElement } from "react";
import { act } from "react";
import { assertNoElement } from "./support/domAssert.ts";
import type { MaintenanceActionApiResult } from "../src/api.ts";
import { sessionKey } from "../src/layout.ts";
import type { Session, SessionsResponse } from "../src/types.ts";
import type { MaintenanceOperation, SessionMaintenancePreview } from "@agent-console/shared/maintenance";
import { makeSession } from "./support/fixtures.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import {
  asyncPollMockPlugin,
  AUTO_STORAGE,
  chooseHarness,
  cleanUpDashboard,
  cleanupStack,
  dashboardApiMockPlugin,
  deferred,
  doubleClick,
  findAriaButton,
  findTextButton,
  flushPromises,
  installDom,
  MODE_STORAGE,
  openRepairConfirmation,
  openSessionFilters,
  setSessionFilter,
  setVisibleHosts,
  slotKeys,
  SLOTS_STORAGE,
  terminalPaneMockPlugin,
  waitForCondition,
} from "./support/dashboardBehavior.ts";

afterEach(cleanUpDashboard);

async function assertSessionRemovalCompactsFocusedGrid(operation: "archive" | "delete"): Promise<void> {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  let liveSessions: Session[] = ["a", "b", "c", "d", "e", "f"].map((id) => makeSession({
    id,
    machine: "summit",
    title: `Session ${id.toUpperCase()}`,
    status: "stopped",
    session_incarnation: `${id}-incarnation`,
    provider_resume: { provider: "codex", session_id: `provider-${id}` },
  }));
  const order = liveSessions.map(sessionKey);
  const persistedOrders: string[][] = [];
  const remove = (id: string) => {
    liveSessions = liveSessions.filter((session) => session.id !== id);
    return Promise.resolve({ ok: true } as const);
  };
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    fetchLayoutOrder: async () => ({ reachable: true, order, revision: 1 }),
    putLayoutOrder: async (nextOrder) => {
      persistedOrders.push([...nextOrder]);
      return { reachable: true, order: nextOrder, revision: 2 };
    },
    listSessions: async () => ({
      ok: true,
      sessions: liveSessions,
      machines: [{
        name: "summit",
        ok: true,
        capabilities: { history: true, archive: true },
      }],
    }),
    archiveSession: async (_machine, id) => remove(id),
    killSession: async (_machine, id) => remove(id),
  };
  mounted.window.localStorage.setItem(MODE_STORAGE, "4");
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(order.slice(0, 4)));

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
    mounted.container.querySelectorAll<HTMLButtonElement>(".slot-action.danger")[1]?.click();
    await flushPromises();
  });
  if (operation === "delete") {
    const deleteInstead = mounted.container.querySelector<HTMLInputElement>(
      '.close-session-delete-option input[type="checkbox"]',
    );
    assert.ok(deleteInstead);
    await act(async () => {
      deleteInstead.click();
      await flushPromises();
    });
  }
  await act(async () => {
    findTextButton(mounted.container, operation === "archive" ? "Archive session" : "Delete session").click();
    await flushPromises();
  });

  const expected = ["summit/a", "summit/c", "summit/d", "summit/e"];
  await waitForCondition(
    () => JSON.stringify(slotKeys(mounted.container)) === JSON.stringify(expected),
    `${operation} overview to compact`,
  );
  const expectedSharedOrder = [...expected, "summit/f"];
  await waitForCondition(
    () => JSON.stringify(persistedOrders[persistedOrders.length - 1]) === JSON.stringify(expectedSharedOrder),
    `${operation} shared order to retain ranked overflow`,
  );
  assert.deepEqual(persistedOrders[persistedOrders.length - 1], expectedSharedOrder);
  const sessionC = mounted.container.querySelector<HTMLElement>('[data-slot-key="summit/c"]');
  assert.ok(sessionC);
  await act(async () => {
    sessionC.dispatchEvent(doubleClick(mounted.window));
    await flushPromises();
  });

  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey,
    "summit/c",
  );
  assert.deepEqual(slotKeys(mounted.container), expected);
  assert.equal(mounted.window.localStorage.getItem(SLOTS_STORAGE), JSON.stringify(expected));
}

async function confirmSessionRepair(mounted: ReturnType<typeof installDom>): Promise<void> {
  await act(async () => {
    findTextButton(mounted.container.querySelector('[aria-labelledby="repair-session-title"]')!, "Repair sessions").click();
    await flushPromises();
  });
}

function maintenancePreview(
  session: Session,
  operation: MaintenanceOperation,
  digestByte = "8",
): SessionMaintenancePreview {
  const retry = operation === "delete"
    ? {
        id: "retry_delete" as const,
        label: "Retry delete",
        destructive: true,
        requires_confirmation: true,
        preserves_session_metadata: false,
      }
    : {
        id: "retry_resume" as const,
        label: "Retry resume",
        destructive: false,
        requires_confirmation: false,
        preserves_session_metadata: true,
      };
  const terminate = operation === "delete"
    ? {
        id: "terminate_runtime_then_delete" as const,
        label: "Terminate recorded runtime, then delete",
        destructive: true,
        requires_confirmation: true,
        preserves_session_metadata: false,
      }
    : {
        id: "terminate_runtime_then_resume" as const,
        label: "Terminate recorded runtime, then resume",
        destructive: true,
        requires_confirmation: true,
        preserves_session_metadata: true,
      };
  return {
    schema_version: "agent-session.session-maintenance.v1",
    session_id: session.id,
    operation,
    state: "repairable",
    session_incarnation: session.session_incarnation ?? "launch-1",
    session_generation: 1,
    issue: {
      kind: "process_boundary_live",
      operation,
      retryable: true,
      preserves_session_metadata: true,
      message: "the recorded runtime process boundary is still live",
    },
    boundary: { kind: "managed_scope", safe_process_count: 2 },
    preservation: {
      session_metadata_retained_until_success: true,
      provider_conversation_retained: true,
      destructive_scope: "verified_recorded_runtime_only",
    },
    actions: [retry, terminate],
    preview_digest: `sha256:${digestByte.repeat(64)}`,
  };
}

test("Dashboard drives durable auto-resume controls and a shared-clock scheduled countdown", async () => {
  const mounted = installDom();
  const originalDateNow = Date.now;
  const originalSetInterval = mounted.window.setInterval.bind(mounted.window);
  const originalClearInterval = mounted.window.clearInterval.bind(mounted.window);
  let now = Date.parse("2026-07-12T12:30:00Z");
  let sharedTick: (() => void) | null = null;
  Date.now = () => now;
  mounted.window.setInterval = ((callback: TimerHandler, delay?: number) => {
    if (delay === 1_000) {
      sharedTick = callback as () => void;
      return 991;
    }
    return originalSetInterval(callback, delay);
  }) as typeof mounted.window.setInterval;
  mounted.window.clearInterval = ((id?: number) => {
    if (id !== 991) originalClearInterval(id);
  }) as typeof mounted.window.clearInterval;
  cleanupStack.push(() => {
    Date.now = originalDateNow;
    mounted.window.setInterval = originalSetInterval;
    mounted.window.clearInterval = originalClearInterval;
  });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);

  const enableGate = deferred<{ readonly ok: boolean }>();
  let enableAttempts = 0;
  const calls: string[] = [];
  let session = makeSession({
    id: "auto",
    machine: "summit",
    agent: "codex",
    status: "stopped",
    auto_resume_control_available: true,
    auto_resume: {
      schema_version: "agent-session.auto-resume.v1",
      supported: true,
      enabled: false,
      state: "disabled",
    },
    codex_account: {
      schema_version: "agent-session.codex-account.v1",
      supported: true,
      state: "unbound",
      revision: 0,
    },
  });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{ name: "summit", ok: true }],
    }),
    setSessionAutoResume: async (machine, id, enabled, _signal, recoveryPolicy) => {
      calls.push(`PUT ${machine}/${id} ${enabled} ${recoveryPolicy ?? "default"}`);
      enableAttempts += 1;
      if (enableAttempts === 1) {
        return enableGate.promise;
      }
      session = {
        ...session,
        auto_resume: { ...session.auto_resume!, enabled: true, state: "enabled", scheduled_at: undefined },
      };
      return { ok: true };
    },
    cancelSessionAutoResume: async (machine, id) => {
      calls.push(`DELETE ${machine}/${id}`);
      session = {
        ...session,
        auto_resume: { ...session.auto_resume!, enabled: false, state: "cancelled" },
        codex_account: {
          schema_version: "agent-session.codex-account.v1",
          supported: true,
          state: "bound",
          selected_account: "account-a",
          effective_account: "account-a",
          selection_source: "explicit",
          revision: 1,
          applied_runtime_id: "auto-incarnation",
        },
      };
      return { ok: true };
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

  const enable = findAriaButton(mounted.container, "Enable auto-resume for Test session");
  await act(async () => {
    enable.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.deepEqual(calls, ["PUT summit/auto true default"]);

  const pending = findAriaButton(mounted.container, "Enable auto-resume for Test session");
  assert.equal(pending.disabled, true);
  assert.equal(pending.getAttribute("aria-busy"), "true");

  session = {
    ...session,
    auto_resume: {
      ...session.auto_resume!,
      enabled: true,
      state: "scheduled",
      scheduled_at: new Date(now + 5 * 60_000).toISOString(),
    },
  };
  await act(async () => {
    enableGate.resolve({ ok: true });
    await flushPromises();
  });
  assert.match(mounted.container.textContent ?? "", /Auto-resume enabled for Test session/);
  assert.match(mounted.container.textContent ?? "", /Auto-resume scheduled in 5m/);

  now += 61_000;
  await act(async () => sharedTick?.());
  assert.match(mounted.container.textContent ?? "", /Auto-resume scheduled in 4m/);

  const cancel = findAriaButton(mounted.container, "Cancel auto-resume for Test session");
  await act(async () => {
    cancel.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.deepEqual(calls, ["PUT summit/auto true default", "DELETE summit/auto"]);
  // Cancelled is a lingering resting state, so it collapses to the glyph-only
  // badge; its label lives on the accessible attributes rather than visible text.
  const cancelledBadge = mounted.container.querySelector(".auto-resume-status.auto-resume-cancelled");
  assert.ok(cancelledBadge, "expected the badge to reflect the cancelled state");
  assert.ok(cancelledBadge.classList.contains("auto-resume-icon-only"));
  assert.equal(cancelledBadge.getAttribute("aria-label"), "Enable auto-resume for Test session");
  assert.match(cancelledBadge.getAttribute("data-tooltip") ?? "", /Auto-resume cancelled/);
  assert.match(mounted.container.textContent ?? "", /Auto-resume cancelled for Test session/);

  const reenable = findAriaButton(mounted.container, "Enable auto-resume for Test session");
  await act(async () => {
    reenable.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.deepEqual(calls, [
    "PUT summit/auto true default",
    "DELETE summit/auto",
    "PUT summit/auto true next_account_then_resume",
  ]);
  const reenabledBadge = mounted.container.querySelector(".auto-resume-status.auto-resume-enabled");
  assert.ok(reenabledBadge, "expected the badge to reflect the re-enabled state");
  assert.equal(reenabledBadge.getAttribute("aria-label"), "Cancel auto-resume for Test session");
  assert.match(reenabledBadge.getAttribute("data-tooltip") ?? "", /Auto-resume on/);
  assert.match(mounted.container.textContent ?? "", /Auto-resume enabled for Test session/);
});

test("Dashboard disables completed auto-resume without cancelling an already-submitted continuation", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const calls: string[] = [];
  let session = makeSession({
    id: "auto-resumed",
    machine: "summit",
    agent: "claude",
    status: "stopped",
    auto_resume_control_available: true,
    auto_resume: {
      schema_version: "agent-session.auto-resume.v1",
      supported: true,
      enabled: true,
      state: "resumed",
    },
  });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{ name: "summit", ok: true }],
    }),
    setSessionAutoResume: async (machine, id, enabled) => {
      calls.push(`PUT ${machine}/${id} ${enabled}`);
      session = {
        ...session,
        auto_resume: { ...session.auto_resume!, enabled: false, state: "disabled" },
      };
      return { ok: true };
    },
    cancelSessionAutoResume: async (machine, id) => {
      calls.push(`DELETE ${machine}/${id}`);
      return { ok: false, error: "the continuation was already submitted" };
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

  const disable = findAriaButton(mounted.container, "Disable auto-resume for Test session");
  assert.match(disable.getAttribute("data-tooltip") ?? "", /Auto-resume resumed/);
  await act(async () => {
    disable.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });

  assert.deepEqual(calls, ["PUT summit/auto-resumed false"]);
  assert.ok(mounted.container.querySelector(".auto-resume-status.auto-resume-disabled"));
  assert.doesNotMatch(mounted.container.textContent ?? "", /already submitted/);
});

test("Dashboard controls auto-resume from the mobile overview card", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 390 });
  Object.defineProperty(mounted.window, "innerHeight", { configurable: true, value: 844 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);

  const enableGate = deferred<{ readonly ok: boolean }>();
  const calls: string[] = [];
  let session = makeSession({
    id: "mobile-auto",
    machine: "summit",
    agent: "claude",
    status: "running",
    auto_resume_control_available: true,
    auto_resume: {
      schema_version: "agent-session.auto-resume.v1",
      supported: true,
      enabled: false,
      state: "disabled",
    },
  });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{ name: "summit", ok: true }],
    }),
    setSessionAutoResume: async (machine, id, enabled) => {
      calls.push(`PUT ${machine}/${id} ${enabled}`);
      const result = await enableGate.promise;
      session = {
        ...session,
        auto_resume: { ...session.auto_resume!, enabled: true, state: "enabled" },
      };
      return result;
    },
    cancelSessionAutoResume: async (machine, id) => {
      calls.push(`DELETE ${machine}/${id}`);
      session = {
        ...session,
        auto_resume_control_available: false,
        auto_resume: { ...session.auto_resume!, enabled: false, state: "cancelled" },
      };
      return { ok: true };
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
  assert.ok(mounted.container.querySelector(".mobile-session-list"));

  const enable = findAriaButton(mounted.container, "Enable auto-resume for Test session");
  await act(async () => {
    enable.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.deepEqual(calls, ["PUT summit/mobile-auto true"]);
  assert.equal(findAriaButton(mounted.container, "Enable auto-resume for Test session").disabled, true);

  await act(async () => {
    enableGate.resolve({ ok: true });
    await flushPromises();
  });
  assert.match(mounted.container.textContent ?? "", /Auto-resume enabled for Test session/);

  const cancel = findAriaButton(mounted.container, "Cancel auto-resume for Test session");
  await act(async () => {
    cancel.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.deepEqual(calls, ["PUT summit/mobile-auto true", "DELETE summit/mobile-auto"]);
  assert.match(mounted.container.textContent ?? "", /Auto-resume cancelled for Test session/);
  assert.equal(
    [...mounted.container.querySelectorAll("button")].some((button) => /auto-resume/.test(button.getAttribute("aria-label") ?? "")),
    false,
  );
  const readOnly = mounted.container.querySelector<HTMLElement>(".auto-resume-status[role='status']");
  assert.ok(readOnly);
  assert.match(readOnly.getAttribute("aria-label") ?? "", /Auto-resume cancelled: Controls unavailable/);
});

test("Dashboard surfaces auto-resume mutation failures without changing daemon-owned state", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const session = makeSession({
    id: "auto-fail",
    machine: "summit",
    agent: "claude",
    status: "stopped",
    auto_resume_control_available: true,
    auto_resume: {
      schema_version: "agent-session.auto-resume.v1",
      supported: true,
      enabled: false,
      state: "disabled",
    },
  });
  let enableAttempts = 0;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [session], machines: [{ name: "summit", ok: true }] }),
    setSessionAutoResume: async () => {
      enableAttempts += 1;
      return { ok: false, error: "enable denied" };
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
  const announcement = mounted.container.querySelector<HTMLElement>(
    ".auto-resume-status-button ~ [role='status'][aria-live='polite']",
  );
  assert.ok(announcement);
  const announcedResults: string[] = [];
  const observer = new mounted.window.MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        const message = node.textContent?.trim();
        if (message) announcedResults.push(message);
      }
    }
  });
  observer.observe(announcement, { childList: true, subtree: true });
  await act(async () => {
    findAriaButton(mounted.container, "Enable auto-resume for Test session")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  await act(async () => {
    findAriaButton(mounted.container, "Enable auto-resume for Test session")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  observer.disconnect();
  assert.equal(enableAttempts, 2);
  assert.deepEqual(announcedResults, [
    "Could not enable auto-resume for Test session",
    "Could not enable auto-resume for Test session",
  ]);
  assert.match(mounted.container.textContent ?? "", /enable denied/);
  // The steady "off" state renders as a glyph-only badge, so its label lives on
  // the accessible attributes rather than in visible text. The daemon-owned
  // state must remain disabled after the failed enable.
  const badge = mounted.container.querySelector(".auto-resume-status.auto-resume-disabled");
  assert.ok(badge, "expected the badge to stay in the disabled state");
  assert.ok(badge.classList.contains("auto-resume-icon-only"));
  assert.equal(badge.getAttribute("aria-label"), "Enable auto-resume for Test session");
  assert.match(badge.getAttribute("data-tooltip") ?? "", /Auto-resume off/);
  assert.match(mounted.container.textContent ?? "", /Could not enable auto-resume for Test session/);
});

test("Dashboard switches the next Codex account with incarnation and reconciles success or unknown outcome", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const accountSession = makeSession({
    id: "account-session",
    machine: "machine-a",
    title: "Account session",
    status: "running",
    session_incarnation: "incarnation-a",
    turn_state: {
      schema_version: "agent-session.turn-state.v1",
      phase: "waiting",
      phase_changed_at: "2026-07-22T12:00:00Z",
      revision: 2,
      source: { kind: "provider", provider: "codex", confidence: "exact" },
    },
    codex_account: {
      schema_version: "agent-session.codex-account.v1",
      supported: true,
      state: "bound",
      selected_account: "account-a",
      revision: 3,
      applied_runtime_id: "incarnation-a",
    },
  });
  const firstSwitch = deferred<{ readonly ok: boolean }>();
  const switchCalls: Array<readonly [string, string, string, string]> = [];
  let listCalls = 0;
  let listProjection: Session = accountSession;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => {
      listCalls += 1;
      return {
        ok: true,
        sessions: [listProjection],
        machines: [{ name: "machine-a", ok: true }],
      };
    },
    listAccounts: async (provider) => provider !== "codex" ? { accounts: [] } : ({ accounts: [
      { account: "account-a", label: "Account A", plan: "plan-a" },
      { account: "account-b", label: "Account B", plan: "plan-b" },
      { account: "account-c", label: "Account C", plan: "plan-c" },
    ] }),
    switchSessionAccount: async (provider, machine, id, account, incarnation) => {
      assert.equal(provider, "codex");
      switchCalls.push([machine, id, account, incarnation]);
      if (switchCalls.length === 1) {
        return firstSwitch.promise.then((result) => {
          if (result.ok) {
            listProjection = {
              ...accountSession,
              codex_account: {
                ...accountSession.codex_account!,
                next: { account: "account-b", revision: 1, state: "queued" },
              },
            };
          }
          return result;
        });
      }
      return { ok: false, error: "switch outcome is uncertain", outcomeUnknown: true };
    },
  };
  mounted.window.localStorage.setItem(MODE_STORAGE, "1");
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["machine-a/account-session"]));

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["machine-a"],
      enabledMachines: ["machine-a"],
      machineColors: {},
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });

  const openPopover = async () => {
    const trigger = mounted.container.querySelector<HTMLButtonElement>("button.account-status-codex");
    assert.ok(trigger);
    if (trigger.getAttribute("aria-expanded") !== "true") {
      await act(async () => {
        trigger.click();
        await flushPromises();
      });
    }
  };
  const switchButton = (account = "account-b") => {
    const button = mounted.container.querySelector<HTMLButtonElement>(
      `button[aria-label="Queue Codex account ${account} for the next prompt"]`,
    );
    assert.ok(button);
    return button;
  };

  await openPopover();
  await act(async () => {
    switchButton().click();
    await flushPromises();
  });
  assert.deepEqual(switchCalls, [["machine-a", "account-session", "account-b", "incarnation-a"]]);

  assert.equal(switchButton().disabled, true);
  const callsBeforeSuccessRefresh = listCalls;
  await act(async () => {
    firstSwitch.resolve({ ok: true });
    await flushPromises();
  });
  assert.ok(listCalls > callsBeforeSuccessRefresh);
  assert.equal(switchButton().disabled, true);
  const currentBadge = mounted.container.querySelector<HTMLButtonElement>("button.account-status-codex");
  assert.ok(currentBadge);
  assert.equal(currentBadge.textContent, "account-a");
  assert.match(currentBadge.getAttribute("aria-label") ?? "", /Next account account-b/);

  await act(async () => {
    switchButton("account-c").click();
    await flushPromises();
  });
  assert.equal(switchCalls.length, 2);
  assert.ok(listCalls > callsBeforeSuccessRefresh + 1);
  assert.match(mounted.container.textContent ?? "", /switch outcome is uncertain/);

  await openPopover();
  assert.equal(switchButton("account-c").disabled, false);
});

test("Dashboard lists Claude accounts only for capable machines and refreshes after a Claude switch", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const claudeSession = makeSession({
    id: "claude-session",
    agent: "claude",
    machine: "machine-a",
    title: "Claude session",
    status: "running",
    session_incarnation: "incarnation-c",
    claude_account: {
      schema_version: "agent-session.claude-account.v1",
      supported: true,
      state: "bound",
      selected_account: "alpha",
      selection_source: "explicit",
      revision: 1,
      applied_runtime_id: "incarnation-c",
    },
  });
  const accountMachines: string[] = [];
  const switchCalls: Array<readonly [string, string, string, string]> = [];
  let listCalls = 0;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => {
      listCalls += 1;
      return {
        ok: true,
        sessions: [claudeSession],
        machines: [
          { name: "machine-a", ok: true, capabilities: { claude_account_switch: true } },
          { name: "machine-b", ok: true },
        ],
      };
    },
    listAccounts: async (provider, machine) => {
      if (provider !== "claude") return { accounts: [] };
      accountMachines.push(machine);
      return { accounts: [{ account: "alpha", label: "Alpha" }, { account: "beta", label: "Beta" }] };
    },
    switchSessionAccount: async (provider, machine, id, account, incarnation) => {
      assert.equal(provider, "claude");
      switchCalls.push([machine, id, account, incarnation]);
      return { ok: true };
    },
  };
  mounted.window.localStorage.setItem(MODE_STORAGE, "1");
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["machine-a/claude-session"]));

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["machine-a", "machine-b"],
      enabledMachines: ["machine-a", "machine-b"],
      machineColors: {},
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });

  assert.ok(accountMachines.length > 0);
  assert.deepEqual([...new Set(accountMachines)], ["machine-a"]);
  const trigger = mounted.container.querySelector<HTMLButtonElement>("button.account-status-claude");
  assert.ok(trigger);
  await act(async () => {
    trigger.click();
    await flushPromises();
  });
  const choice = mounted.container.querySelector<HTMLButtonElement>(
    'button[aria-label="Switch Claude account to beta"]',
  );
  assert.ok(choice);
  const callsBeforeSwitch = listCalls;
  await act(async () => {
    choice.click();
    await flushPromises();
  });
  assert.deepEqual(switchCalls, [["machine-a", "claude-session", "beta", "incarnation-c"]]);
  assert.ok(listCalls > callsBeforeSwitch);
});

test("Dashboard keeps the title editor open after a rejected rename and retries on the next submit", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const session = makeSession({
    id: "rename-fail",
    machine: "summit",
    title: "Existing intent - Current action",
    title_revision: 0,
    created_at: "2026-07-08T00:00:00Z",
  });
  let titleUpdates = 0;
  const firstRename = deferred<{ ok: false; error: string }>();
  const retryRename = deferred<{ ok: false; error: string }>();
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{ name: "summit", ok: true }],
    }),
    updateSessionTitle: async () => {
      titleUpdates += 1;
      if (titleUpdates === 1) return firstRename.promise;
      if (titleUpdates === 2) return retryRename.promise;
      return { ok: true, titleRevision: 1 };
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

  const menuTrigger = mounted.container.querySelector<HTMLElement>("summary.slot-title");
  assert.ok(menuTrigger);
  await act(async () => {
    menuTrigger.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Rename title")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  const input = mounted.container.querySelector<HTMLInputElement>(".slot-title-input");
  assert.ok(input);
  await act(async () => {
    const valueSetter = Object.getOwnPropertyDescriptor(
      mounted.window.HTMLInputElement.prototype,
      "value",
    )?.set;
    assert.ok(valueSetter);
    valueSetter.call(input, "Rejected rename");
    input.dispatchEvent(new mounted.window.Event("input", { bubbles: true, cancelable: true }));
    mounted.container.querySelector<HTMLFormElement>(".slot-title-form")
      ?.dispatchEvent(new mounted.window.Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();
    await flushPromises();
  });
  // The first rename is in flight; it will be rejected below.
  assert.equal(titleUpdates, 1);
  await act(async () => {
    firstRename.resolve({ ok: false, error: "title update was not confirmed" });
    await flushPromises();
    await flushPromises();
  });
  assert.equal(titleUpdates, 1);
  // A rejected rename keeps the editor mounted so the user can correct and retry.
  assert.ok(
    mounted.container.querySelector(".slot-title-form"),
    "a rejected rename should keep the title editor open",
  );

  // A second submit retries the rename from the same open editor.
  await act(async () => {
    mounted.container.querySelector<HTMLFormElement>(".slot-title-form")
      ?.dispatchEvent(new mounted.window.Event("submit", { bubbles: true, cancelable: true }));
    await flushPromises();
    await flushPromises();
  });
  assert.equal(titleUpdates, 2);
  await act(async () => {
    retryRename.resolve({ ok: false, error: "title update was not confirmed" });
    await flushPromises();
    await flushPromises();
  });
  assert.ok(
    mounted.container.querySelector(".slot-title-form"),
    "a rejected retry should keep the title editor open",
  );
});

test("Dashboard removes a producer-tombstoned card immediately and keeps cleanup pending maintenance-only", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const session = makeSession({
    id: "direct-tombstone",
    machine: "summit",
    title: "Direct Tombstone",
    status: "stopped",
    session_incarnation: "launch-direct",
  });
  let deleted = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: deleted ? [] : [session],
      machines: [{ name: "summit", ok: true }],
    }),
    killSession: async () => {
      deleted = true;
      return { ok: true, cleanupPending: true };
    },
  };
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["summit/direct-tombstone"]));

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
    mounted.container.querySelector<HTMLButtonElement>(".slot-action.danger")?.click();
    await flushPromises();
    findTextButton(mounted.container, "Delete session").click();
    await flushPromises();
  });

  assert.equal(mounted.container.textContent?.includes("Direct Tombstone"), false);
  assertNoElement(mounted.container, '.terminal-slot[data-slot-key="summit/direct-tombstone"]');
  assert.match(mounted.container.querySelector(".repair-toast")?.textContent ?? "", /cleanup is pending/i);
  await act(async () => {
    findTextButton(mounted.container.querySelector(".repair-toast")!, "View failures").click();
    await flushPromises();
  });
  const cleanupDrawer = mounted.container.querySelector<HTMLElement>(".maintenance-drawer");
  assert.match(cleanupDrawer?.textContent ?? "", /cleanup pending/i);
  assert.equal(
    [...(cleanupDrawer?.querySelectorAll("button") ?? [])].some((button) => button.textContent?.includes("Inspect again")),
    false,
  );
});

test("Dashboard makes archive the single default action and locks its delete selector while busy", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    asyncPollMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const session = makeSession({
    id: "archive-race",
    machine: "summit",
    title: "Archive race",
    status: "stopped",
    session_incarnation: "archive-incarnation",
    provider_resume: { provider: "codex", session_id: "provider-archive-race" },
  });
  const archive = deferred<{ readonly ok: boolean }>();
  let deleteCalls = 0;
  let archiveAvailable = true;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{
        name: "summit",
        ok: true,
        capabilities: { history: true, archive: archiveAvailable },
      }],
    }),
    archiveSession: async () => archive.promise,
    killSession: async () => {
      deleteCalls += 1;
      return { ok: true };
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
  await act(async () => {
    mounted.container.querySelector<HTMLButtonElement>(".slot-action.danger")?.click();
    await flushPromises();
  });

  const deleteInstead = mounted.container.querySelector<HTMLInputElement>(
    '.close-session-delete-option input[type="checkbox"]',
  );
  assert.ok(deleteInstead);
  assert.equal(deleteInstead.checked, false);
  assert.ok(findAriaButton(mounted.container, "Cancel close session"));
  assert.equal(
    [...mounted.container.querySelectorAll("button")]
      .some((button) => button.textContent?.includes("Delete session")),
    false,
  );

  await act(async () => {
    deleteInstead.click();
    await flushPromises();
  });
  assert.equal(deleteInstead.checked, true);
  assert.equal(
    [...mounted.container.querySelectorAll("button")]
      .some((button) => button.textContent?.includes("Archive session")),
    false,
  );
  assert.ok(findTextButton(mounted.container, "Delete session"));

  archiveAvailable = false;
  await act(async () => {
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  const unavailableDelete = findTextButton(mounted.container, "Delete session");
  assert.equal(unavailableDelete.disabled, true);
  assert.equal(deleteInstead.disabled, true);
  assert.match(mounted.container.textContent ?? "", /Archive became unavailable/i);
  assert.equal(
    [...mounted.container.querySelectorAll("button")]
      .some((button) => button.textContent?.includes("Archive session")),
    false,
  );
  unavailableDelete.click();
  assert.equal(deleteCalls, 0);

  archiveAvailable = true;
  await act(async () => {
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  await act(async () => {
    deleteInstead.click();
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Archive session").click();
    await flushPromises();
  });

  assert.equal(deleteInstead.disabled, true);
  deleteInstead.click();
  assert.equal(deleteInstead.checked, false);
  assert.equal(
    [...mounted.container.querySelectorAll("button")]
      .some((button) => button.textContent?.includes("Delete session")),
    false,
  );
  assert.equal(deleteCalls, 0);

  await act(async () => {
    archive.resolve({ ok: true });
    await flushPromises();
  });
});

for (const operation of ["delete", "archive"] as const) {
  for (const gone of [true, false]) {
    test(`Dashboard reads the sessions again after a timed-out ${operation} when the session is ${gone ? "gone" : "still listed"}`, async () => {
      const mounted = installDom();
      cleanupStack.push(mounted.cleanup);
      const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin(), asyncPollMockPlugin()]);
      cleanupStack.push(ssr.close);
      const session = makeSession({
        id: "slow-removal",
        machine: "summit",
        title: "Slow removal",
        status: "stopped",
        session_incarnation: "launch-slow",
        ...(operation === "archive" ? { provider_resume: { provider: "codex", session_id: "provider-slow" } } : {}),
      });
      let removalCalls = 0;
      let listCallsAfterRemoval = 0;
      const timedOut = async () => {
        removalCalls += 1;
        return { ok: false, error: `Session ${operation} timed out. The outcome is unknown.`, outcomeUnknown: true };
      };
      globalThis.__agentConsoleDashboardBehaviorApiMock = {
        listSessions: async () => {
          if (removalCalls > 0) listCallsAfterRemoval += 1;
          return {
            ok: true,
            sessions: removalCalls > 0 && gone ? [] : [session],
            machines: [{ name: "summit", ok: true, capabilities: { history: true, archive: true } }],
          };
        },
        killSession: timedOut,
        archiveSession: timedOut,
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
        mounted.container.querySelector<HTMLButtonElement>(".slot-action.danger")?.click();
        await flushPromises();
      });
      await act(async () => {
        findTextButton(mounted.container, `${operation === "delete" ? "Delete" : "Archive"} session`).click();
        await flushPromises();
      });

      assert.equal(removalCalls, 1);
      assert.ok(listCallsAfterRemoval > 0, "the session list is read again");
      assert.match(mounted.container.textContent ?? "", /outcome is unknown/i);
      assert.equal(mounted.container.textContent?.includes("Slow removal"), !gone);
      assert.equal(mounted.container.querySelector(".close-session-modal") !== null, !gone);
    });
  }
}

test("Dashboard deletes an archive-capable session only after the explicit delete selection", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const session = makeSession({
    id: "delete-instead",
    machine: "summit",
    title: "Delete instead",
    status: "stopped",
    session_incarnation: "delete-instead-incarnation",
    provider_resume: { provider: "codex", session_id: "provider-delete-instead" },
  });
  let archiveCalls = 0;
  let deleteCalls = 0;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{
        name: "summit",
        ok: true,
        capabilities: { history: true, archive: true },
      }],
    }),
    archiveSession: async () => {
      archiveCalls += 1;
      return { ok: true };
    },
    killSession: async () => {
      deleteCalls += 1;
      return { ok: true };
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
  await act(async () => {
    mounted.container.querySelector<HTMLButtonElement>(".slot-action.danger")?.click();
    await flushPromises();
  });

  const deleteInstead = mounted.container.querySelector<HTMLInputElement>(
    '.close-session-delete-option input[type="checkbox"]',
  );
  assert.ok(deleteInstead);
  await act(async () => {
    deleteInstead.click();
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Delete session").click();
    await flushPromises();
  });

  assert.equal(deleteCalls, 1);
  assert.equal(archiveCalls, 0);
  assertNoElement(mounted.container, ".close-session-modal");
});

test("Dashboard archive compacts every later focused-grid pane across overflow", async () => {
  await assertSessionRemovalCompactsFocusedGrid("archive");
});

test("Dashboard delete compacts every later focused-grid pane across overflow", async () => {
  await assertSessionRemovalCompactsFocusedGrid("delete");
});

test("Dashboard retains failed Delete context and serializes stale-fenced recovery actions", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const nativeSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => (
    nativeSetTimeout(handler, timeout === 3200 ? 50 : timeout, ...args)
  )) as typeof globalThis.setTimeout;
  cleanupStack.push(() => { globalThis.setTimeout = nativeSetTimeout; });
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);

  const session = makeSession({
    id: "recovery-delete",
    machine: "summit",
    agent: "codex",
    title: "Recovery Delete",
    status: "stopped",
    session_incarnation: "launch-1",
  });
  let deleted = false;
  let currentPreview = maintenancePreview(session, "delete", "8");
  const staleAction = deferred<MaintenanceActionApiResult>();
  let actionCalls = 0;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: deleted ? [] : [session],
      machines: [{ name: "summit", ok: true }],
    }),
    killSession: async () => ({ ok: false, error: "session metadata was retained" }),
    inspectSessionMaintenance: async () => ({ ok: true, maintenance: currentPreview }),
    executeSessionMaintenanceAction: async (_machine, _id, request) => {
      actionCalls += 1;
      if (actionCalls === 1) return staleAction.promise;
      deleted = true;
      return {
        ok: true,
        result: {
          schema_version: "agent-session.session-maintenance.v1",
          session_id: session.id,
          operation: "delete",
          action: request.action,
          outcome: "deleted",
          session_incarnation: null,
          session_generation: null,
          status: "deleted",
          cleanup_pending: true,
        },
      };
    },
  };
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["summit/recovery-delete"]));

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
    mounted.container.querySelector<HTMLButtonElement>(".slot-action.danger")?.click();
    await flushPromises();
    findTextButton(mounted.container, "Delete session").click();
    await flushPromises();
  });
  assert.ok(mounted.container.querySelector(".close-session-modal"));
  assert.match(mounted.container.textContent ?? "", /session metadata was retained/);

  await act(async () => {
    findTextButton(mounted.container, "Review recovery").click();
    await flushPromises();
  });
  const drawer = mounted.container.querySelector<HTMLElement>(".maintenance-drawer");
  assert.ok(drawer);
  const retryRow = [...drawer.querySelectorAll<HTMLElement>(".maintenance-action-row")]
    .find((row) => row.textContent?.includes("Retry delete"));
  assert.ok(retryRow);
  const confirm = retryRow.querySelector<HTMLInputElement>('input[type="checkbox"]');
  assert.ok(confirm);
  await act(async () => {
    confirm.click();
    retryRow.querySelector<HTMLButtonElement>("button.btn.danger")?.click();
    await flushPromises();
  });
  assert.equal(findTextButton(drawer, "Inspect again").disabled, true);
  assert.equal(drawer.querySelector<HTMLButtonElement>('button[aria-label="Close maintenance"]')?.disabled, true);
  assert.equal(retryRow.querySelector<HTMLButtonElement>("button.btn.danger")?.disabled, true);

  currentPreview = maintenancePreview(session, "delete", "9");
  await act(async () => {
    staleAction.resolve({
      ok: false,
      error: "Session state changed. Inspect it again before retrying.",
      maintenance: currentPreview,
    });
    await flushPromises();
  });
  assert.ok(mounted.container.querySelector(".maintenance-drawer"));
  const refreshedRetryRow = [...mounted.container.querySelectorAll<HTMLElement>(".maintenance-action-row")]
    .find((row) => row.textContent?.includes("Retry delete"));
  assert.ok(refreshedRetryRow);
  const refreshedConfirm = refreshedRetryRow.querySelector<HTMLInputElement>('input[type="checkbox"]');
  assert.equal(refreshedConfirm?.checked, false);

  await act(async () => {
    refreshedConfirm?.click();
    refreshedRetryRow.querySelector<HTMLButtonElement>("button.btn.danger")?.click();
    await flushPromises();
  });
  assertNoElement(mounted.container, ".maintenance-drawer");
  assert.match(mounted.container.querySelector(".repair-toast")?.textContent ?? "", /cleanup is pending/);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  assert.ok(mounted.container.querySelector(".repair-toast"), "cleanup acknowledgement remains actionable");
  await act(async () => {
    findTextButton(mounted.container.querySelector(".repair-toast")!, "Dismiss").click();
    await flushPromises();
  });
  assertNoElement(mounted.container, ".repair-toast");
});

for (const width of [390, 1200]) for (const entrypoint of ["menu", "icon"] as const) {
  test(`Dashboard ${entrypoint} confirms only filtered repair targets and cancellation runs nothing at ${width}px`, async () => {
    const mounted = installDom();
    Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: width });
    cleanupStack.push(mounted.cleanup);
    const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
    cleanupStack.push(ssr.close);
    const target = makeSession({ id: "repair-target", machine: "host-a", agent: "codex", repo_name: "alpha", status: "stopped", resumable: true });
    const others = [
      makeSession({ ...target, id: "other-repo", repo_name: "beta" }),
      makeSession({ ...target, id: "other-host", machine: "host-b" }),
      makeSession({ ...target, id: "other-harness", agent: "claude" }),
    ];
    const resumed: string[] = [];
    const repair = deferred<{ ok: boolean }>();
    globalThis.__agentConsoleDashboardBehaviorApiMock = {
      listSessions: async () => ({ ok: true, sessions: [target, ...others], machines: [{ name: "host-a", ok: true }, { name: "host-b", ok: true }] }),
      resumeSession: async (machine, id) => { resumed.push(`${machine}/${id}`); return repair.promise; },
    };
    const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
    await act(async () => {
      mounted.root.render(createElement(Dashboard, {
        active: true, machines: ["host-a", "host-b"], enabledMachines: ["host-a", "host-b"], machineColors: {},
        onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
      }));
      await flushPromises();
    });
    await openSessionFilters(mounted);
    await chooseHarness(mounted, "codex");
    await act(async () => {
      const repo = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Repository"]')!;
      repo.focus();
      Object.getOwnPropertyDescriptor(mounted.window.HTMLInputElement.prototype, "value")?.set?.call(repo, "alpha");
      repo.dispatchEvent(new mounted.window.Event("input", { bubbles: true }));
      repo.dispatchEvent(new mounted.window.KeyboardEvent("keyup", { key: "a", bubbles: true }));
      await flushPromises();
    });
    await setVisibleHosts(mounted, ["host-a"]);
    assert.ok(mounted.container.querySelector('button[aria-label="Remove Repository: alpha"]'), "repository filter is active before repair");
    assert.ok(mounted.container.querySelector('button[aria-label="Remove Harness: Codex"]'), "harness filter is active before repair");

    await openRepairConfirmation(mounted, entrypoint);
    assert.deepEqual(resumed, [], "opening repair must not resume any session before confirmation");
    const confirmation = mounted.container.querySelector<HTMLElement>('[role="dialog"][aria-labelledby="repair-session-title"]');
    assert.ok(confirmation);
    assert.equal(confirmation.querySelector("#repair-session-title")?.textContent, "Repair sessions");
    assert.equal(mounted.container.querySelector<HTMLButtonElement>(".brand-title-mark-button")?.disabled, true);
    assert.equal(findTextButton(mounted.container.querySelector(".header-menu-dropdown")!, "Repair").disabled, true);
    assert.match(confirmation.textContent ?? "", /1 session/);
    assert.match(confirmation.textContent ?? "", /host-a/);
    assert.match(confirmation.textContent ?? "", /alpha/);
    await act(async () => { findTextButton(confirmation, "Cancel").click(); await flushPromises(); });
    assertNoElement(mounted.container, '[aria-labelledby="repair-session-title"]');
    assert.deepEqual(resumed, [], "cancelling repair must perform no session action");
    assertNoElement(mounted.container, ".repair-toast");
    assert.equal(mounted.container.querySelector<HTMLButtonElement>(".brand-title-mark-button")?.disabled, false);

    await openRepairConfirmation(mounted, entrypoint);
    await confirmSessionRepair(mounted);
    assert.deepEqual(resumed, ["host-a/repair-target"], "confirmed repair must exclude other repositories, hosts and harnesses");
    assert.equal(mounted.container.querySelector<HTMLButtonElement>(".brand-title-mark-button")?.disabled, true);
    assert.equal(mounted.container.querySelector(".brand-title-mark-button")?.getAttribute("aria-busy"), "true");
    assert.equal(findTextButton(mounted.container.querySelector(".header-menu-dropdown")!, "Repair").disabled, true);
    await act(async () => { repair.resolve({ ok: true }); await flushPromises(); });
    assertNoElement(mounted.container, '[aria-labelledby="repair-session-title"]');
    assert.equal(mounted.container.querySelector<HTMLButtonElement>(".brand-title-mark-button")?.disabled, false);
  });
}

test("Dashboard drops the card when a maintenance delete times out and the session is gone", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin(), asyncPollMockPlugin()]);
  cleanupStack.push(ssr.close);
  const session = makeSession({
    id: "slow-maintenance",
    machine: "summit",
    title: "Slow maintenance",
    status: "stopped",
    session_incarnation: "launch-1",
  });
  let actionCalls = 0;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: actionCalls > 0 ? [] : [session],
      machines: [{ name: "summit", ok: true }],
    }),
    killSession: async () => ({ ok: false, error: "session metadata was retained" }),
    inspectSessionMaintenance: async () => actionCalls > 0
      ? { ok: false, error: "Session was not found." }
      : { ok: true, maintenance: maintenancePreview(session, "delete") },
    executeSessionMaintenanceAction: async () => {
      actionCalls += 1;
      return { ok: false, error: "The maintenance outcome is unknown.", outcomeUnknown: true };
    },
  };
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["summit/slow-maintenance"]));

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
    mounted.container.querySelector<HTMLButtonElement>(".slot-action.danger")?.click();
    await flushPromises();
    findTextButton(mounted.container, "Delete session").click();
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Review recovery").click();
    await flushPromises();
  });
  const retryRow = [...mounted.container.querySelectorAll<HTMLElement>(".maintenance-action-row")]
    .find((row) => row.textContent?.includes("Retry delete"));
  assert.ok(retryRow);
  assert.ok(mounted.container.querySelector('.terminal-slot[data-slot-key="summit/slow-maintenance"]'));
  await act(async () => {
    retryRow.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
    retryRow.querySelector<HTMLButtonElement>("button.btn.danger")?.click();
    await flushPromises();
  });

  assert.equal(actionCalls, 1);
  assert.match(mounted.container.textContent ?? "", /outcome is unknown/i);
  assertNoElement(mounted.container, '.terminal-slot[data-slot-key="summit/slow-maintenance"]');
});

test("Dashboard repair uses the machine selected when its delayed preview resolves", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 1200 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const sessions = [
    makeSession({ id: "repair-a", machine: "host-a", status: "stopped", resumable: true }),
    makeSession({ id: "repair-b", machine: "host-b", status: "stopped", resumable: true }),
  ];
  const response: SessionsResponse = { ok: true, sessions, machines: [{ name: "host-a", ok: true }, { name: "host-b", ok: true }] };
  const delayed = deferred<SessionsResponse>();
  let delayList = false;
  const resumed: string[] = [];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => delayList ? delayed.promise : { ...response, sessions: sessions.map(session => ({ ...session, status: "running" as const })) },
    resumeSession: async (machine, id) => { resumed.push(`${machine}/${id}`); return { ok: true }; },
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["host-a", "host-b"], enabledMachines: ["host-a", "host-b"], machineColors: {},
      onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
    }));
    await flushPromises();
  });
  await act(async () => {
    mounted.container.querySelector<HTMLElement>('[data-slot-key="host-a/repair-a"]')!.dispatchEvent(
      new mounted.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }),
    );
    await flushPromises();
  });
  await setSessionFilter(mounted, "Filter sessions by machine", "host-a");
  const machineSelector = mounted.container.querySelector<HTMLSelectElement>('[aria-label="Filter sessions by machine"]')!;
  delayList = true;
  await openRepairConfirmation(mounted);
  assertNoElement(mounted.container, '[aria-labelledby="repair-session-title"]');
  await setSessionFilter(mounted, "Filter sessions by machine", "host-b");
  assert.equal(machineSelector.value, "host-b", "machine scope changed while repair was awaiting the list");
  await act(async () => { delayed.resolve(response); await flushPromises(); });
  const confirmation = mounted.container.querySelector<HTMLElement>('[aria-labelledby="repair-session-title"]');
  assert.ok(confirmation);
  assert.match(confirmation.textContent ?? "", /Machines: host-b/, "preview must use the current machine scope");
  assert.deepEqual(resumed, []);
  await confirmSessionRepair(mounted);
  assert.deepEqual(resumed, ["host-b/repair-b"]);
});

test("Dashboard repair skips the sessions a read-only viewer cannot write", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 1200 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const sessions = [
    makeSession({ id: "mine", machine: "host-a", status: "stopped", resumable: true }),
    makeSession({ id: "theirs-stopped", machine: "host-a", status: "stopped", resumable: true, read_only: true }),
    makeSession({ id: "theirs-running", machine: "host-a", status: "running", read_only: true }),
  ];
  const resumed: string[] = [];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions, machines: [{ name: "host-a", ok: true }] }),
    resumeSession: async (machine, id) => { resumed.push(`${machine}/${id}`); return { ok: true }; },
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["host-a"], enabledMachines: ["host-a"], machineColors: {},
      onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
    }));
    await flushPromises();
  });
  await openRepairConfirmation(mounted);
  const confirmation = mounted.container.querySelector<HTMLElement>('[role="dialog"][aria-labelledby="repair-session-title"]');
  assert.ok(confirmation);
  const text = confirmation.textContent ?? "";
  assert.match(text, /Check 1 session matching/, "repair checks only the sessions the viewer can write");
  assert.match(text, /Resume 1 stopped session and reconnect 0 running terminals/);
  await confirmSessionRepair(mounted);
  assert.deepEqual(resumed, ["host-a/mine"], "bulk Repair skips sessions the caller cannot write");
});

// Recover is the tile's one route to the resume endpoint: one click, one call. A host can
// report a stopped session as resumable and still refuse to resume it, so the refusal has to
// stay visible and leave the same action available for when the host accepts.
test("Dashboard recovers a stopped agy session through the resume route and offers it again after a refusal", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 1200 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const session = makeSession({
    id: "agy-stopped", machine: "host-a", agent: "agy", title: "Agys work", status: "stopped", resumable: true,
  });
  const resumed: string[] = [];
  // The refusal a host gives a session it will not resume, which it reports as resumable.
  const refusal = "coordination-runtime-unverified";
  let refuse = true;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [session], machines: [{ name: "host-a", ok: true }] }),
    resumeSession: async (machine, id) => {
      resumed.push(`${machine}/${id}`);
      return refuse ? { ok: false, error: refusal } : { ok: true };
    },
  };
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["host-a/agy-stopped"]));

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["host-a"], enabledMachines: ["host-a"], machineColors: {},
      onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
    }));
    await flushPromises();
  });

  const recover = findAriaButton(mounted.container, "Recover Agys work");
  await act(async () => { recover.click(); await flushPromises(); });
  assert.deepEqual(resumed, ["host-a/agy-stopped"], "one Recover click calls the resume route once");
  assert.ok(
    mounted.container.textContent?.includes(refusal),
    "the host's refusal reaches the user",
  );

  refuse = false;
  const retry = findAriaButton(mounted.container, "Recover Agys work");
  await act(async () => { retry.click(); await flushPromises(); });
  assert.deepEqual(resumed, ["host-a/agy-stopped", "host-a/agy-stopped"], "Recover is offered again after the refusal");
});

test("Dashboard mounts actionable Repair All failures and auto-dismisses successful summaries", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const nativeSetTimeout = globalThis.setTimeout;
  let autoDismissRepairToast: (() => void) | null = null;
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => (
    timeout === 3200 && typeof handler === "function"
      ? (autoDismissRepairToast = () => handler(...args), nativeSetTimeout(() => {}, 60_000))
      : nativeSetTimeout(handler, timeout, ...args)
  )) as typeof globalThis.setTimeout;
  cleanupStack.push(() => { globalThis.setTimeout = nativeSetTimeout; });
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);

  const session = makeSession({
    id: "repair-all",
    machine: "summit",
    agent: "codex",
    title: "Repair All",
    status: "stopped",
    resumable: true,
    session_incarnation: "launch-1",
  });
  let listed: Session[] = [session];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: listed,
      machines: [{ name: "summit", ok: true }],
    }),
    resumeSession: async () => ({ ok: false, error: "resume remained fenced" }),
    inspectSessionMaintenance: async () => ({ ok: true, maintenance: maintenancePreview(session, "resume") }),
  };
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["summit/repair-all"]));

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

  await openRepairConfirmation(mounted);
  await confirmSessionRepair(mounted);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  let toast = mounted.container.querySelector<HTMLElement>(".repair-toast");
  assert.match(toast?.textContent ?? "", /1 failed/);
  assert.ok(findTextButton(toast!, "View failures"));
  assert.ok(findTextButton(toast!, "Dismiss"));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  assert.ok(mounted.container.querySelector(".repair-toast"), "attention toast does not auto-dismiss");

  await act(async () => {
    findTextButton(mounted.container.querySelector(".repair-toast")!, "View failures").click();
    await flushPromises();
  });
  assert.ok(mounted.container.querySelector(".maintenance-drawer"));
  await act(async () => {
    mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Close maintenance"]')?.click();
    await flushPromises();
    findTextButton(mounted.container.querySelector(".repair-toast")!, "Dismiss").click();
    await flushPromises();
  });
  assertNoElement(mounted.container, ".repair-toast");

  listed = [];
  await openRepairConfirmation(mounted);
  await confirmSessionRepair(mounted);
  await waitForCondition(
    () => /nothing to repair/.test(mounted.container.querySelector<HTMLElement>(".repair-toast")?.textContent ?? ""),
    "the nothing-to-repair success summary",
  );
  toast = mounted.container.querySelector<HTMLElement>(".repair-toast");
  assert.match(toast?.textContent ?? "", /nothing to repair/);
  assert.equal(autoDismissRepairToast !== null, true, "successful summary schedules auto-dismiss");
  await act(async () => {
    autoDismissRepairToast?.();
    await flushPromises();
  });
  assertNoElement(mounted.container, ".repair-toast");
});

test("Dashboard keeps the selected maintenance incident through unrelated reconciliation", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    asyncPollMockPlugin(),
    terminalPaneMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);

  const sessionA = makeSession({
    id: "repair-a",
    machine: "summit",
    agent: "codex",
    title: "Repair A",
    status: "stopped",
    resumable: true,
    session_incarnation: "launch-a",
  });
  const sessionB = makeSession({
    id: "repair-b",
    machine: "summit",
    agent: "claude",
    title: "Repair B",
    status: "stopped",
    resumable: true,
    session_incarnation: "launch-b",
  });
  let listed: Session[] = [sessionA, sessionB];
  const action = deferred<MaintenanceActionApiResult>();
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: listed,
      machines: [{ name: "summit", ok: true }],
    }),
    resumeSession: async () => ({ ok: false, error: "resume remained fenced" }),
    inspectSessionMaintenance: async (_machine, id) => ({
      ok: true,
      maintenance: maintenancePreview(id === sessionA.id ? sessionA : sessionB, "resume"),
    }),
    executeSessionMaintenanceAction: async () => action.promise,
  };
  mounted.window.localStorage.setItem(
    SLOTS_STORAGE,
    JSON.stringify(["summit/repair-a", "summit/repair-b"]),
  );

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

  await openRepairConfirmation(mounted);
  await confirmSessionRepair(mounted);
  await act(async () => {
    findTextButton(mounted.container.querySelector(".repair-toast")!, "View failures").click();
    await flushPromises();
  });
  assert.match(
    mounted.container.querySelector(".maintenance-drawer")?.textContent ?? "",
    /Recover Repair A/,
  );
  await act(async () => {
    findTextButton(mounted.container.querySelector(".maintenance-incident-list")!, "Repair B").click();
    await flushPromises();
  });

  let drawer = mounted.container.querySelector<HTMLElement>(".maintenance-drawer");
  assert.match(drawer?.textContent ?? "", /Recover Repair B/);
  assert.match(
    drawer?.querySelector(".maintenance-incident-list")?.textContent ?? "",
    /Repair B · recovery/,
  );
  const operation = [...drawer!.querySelectorAll<HTMLElement>(".maintenance-summary dl > div")]
    .find((row) => row.querySelector("dt")?.textContent === "Operation");
  assert.equal(operation?.querySelector("dd")?.textContent, "recovery");
  const retryB = [...drawer!.querySelectorAll<HTMLElement>(".maintenance-action-row")]
    .find((row) => row.textContent?.includes("Retry recovery"));
  assert.ok(retryB);
  await act(async () => {
    retryB.querySelector<HTMLButtonElement>("button.btn.primary")?.click();
    await flushPromises();
  });
  assert.equal(retryB.querySelector<HTMLButtonElement>("button.btn.primary")?.getAttribute("aria-busy"), "true");

  listed = [sessionB];
  await act(async () => {
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  drawer = mounted.container.querySelector<HTMLElement>(".maintenance-drawer");
  assert.ok(drawer, "reconciling Repair A must not close the selected Repair B incident");
  assert.match(drawer.textContent ?? "", /Recover Repair B/);

  await act(async () => {
    action.resolve({
      ok: false,
      error: "Session state changed. Inspect it again before retrying.",
      maintenance: maintenancePreview(sessionB, "resume", "9"),
    });
    await flushPromises();
  });
  assert.match(mounted.container.querySelector(".maintenance-drawer")?.textContent ?? "", /Recover Repair B/);
});

test("Dashboard offers the supported archive star and retains it after a child-guard refusal", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    asyncPollMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const session = makeSession({
    id: "archive-star",
    machine: "summit",
    title: "Archive star",
    status: "stopped",
    session_incarnation: "archive-incarnation",
    provider_resume: { provider: "codex", session_id: "provider-archive-star" },
  });
  let historyStar = false;
  let childGuard = true;
  const archiveCalls: Array<{ readonly starred?: boolean }> = [];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{
        name: "summit",
        ok: true,
        capabilities: { history: true, archive: true, history_star: historyStar },
      }],
    }),
    archiveSession: async (_machine, _id, _incarnation, options) => {
      archiveCalls.push({ ...(options?.starred ? { starred: true } : {}) });
      if (childGuard) return {
        ok: false,
        error: "this session still has child sessions; close them before archiving or deleting it",
      };
      return options?.starred ? { ok: true, starredAt: "2026-09-01T00:00:00Z" } : { ok: true };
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

  // A machine whose daemon has no star offers no star.
  await act(async () => {
    mounted.container.querySelector<HTMLButtonElement>(".slot-action.danger")?.click();
    await flushPromises();
  });
  assertNoElement(mounted.container, ".close-session-star-option");
  await act(async () => {
    findAriaButton(mounted.container, "Cancel close session").click();
    await flushPromises();
  });

  historyStar = true;
  await act(async () => {
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  await act(async () => {
    mounted.container.querySelector<HTMLButtonElement>(".slot-action.danger")?.click();
    await flushPromises();
  });

  const star = mounted.container.querySelector<HTMLInputElement>(
    '.close-session-star-option input[type="checkbox"]',
  );
  assert.ok(star);
  assert.equal(star.checked, false);

  // The star refines the default action, so it reads before the option that
  // replaces that action with a delete.
  const options = [...mounted.container.querySelectorAll(
    ".close-session-star-option, .close-session-delete-option",
  )].map((element) => element.className.split(" ")[0]);
  assert.deepEqual(options, ["close-session-star-option", "close-session-delete-option"]);

  // Both options put their checkbox on the same line as their title, rather
  // than relying on grid placement that a narrow WebView renders stacked.
  for (const option of [".close-session-star-option", ".close-session-delete-option"]) {
    const head = mounted.container.querySelector(`${option} .close-session-option-head`);
    assert.ok(head, `${option} has an option head`);
    assert.deepEqual(
      [...head.children].map((child) => child.tagName.toLowerCase()),
      ["input", "strong"],
      `${option} keeps its checkbox beside its title`,
    );
    assert.equal(
      mounted.container.querySelector(`${option} > small`)?.parentElement?.className.split(" ")[0],
      option.slice(1),
      `${option} keeps its description on its own line`,
    );
  }

  // The label carries the same filled star the History rows use, so the option
  // is recognisable as the control behind that badge before reading the text.
  const starLabel = mounted.container.querySelector(".close-session-star-option strong");
  assert.ok(starLabel);
  assert.equal(starLabel.firstElementChild?.tagName.toLowerCase(), "svg");
  assert.ok(starLabel.firstElementChild?.classList.contains("star-icon"));
  assert.equal(starLabel.firstElementChild?.getAttribute("fill"), "currentColor");
  assert.match(starLabel.textContent ?? "", /Star it in History/);

  // The star belongs to archiving, so choosing delete instead disables it.
  const deleteInstead = mounted.container.querySelector<HTMLInputElement>(
    '.close-session-delete-option input[type="checkbox"]',
  );
  assert.ok(deleteInstead);
  await act(async () => {
    deleteInstead.click();
    await flushPromises();
  });
  assert.equal(star.disabled, true);
  await act(async () => {
    deleteInstead.click();
    await flushPromises();
  });
  assert.equal(star.disabled, false);

  await act(async () => {
    star.click();
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Archive session").click();
    await flushPromises();
  });

  assert.deepEqual(archiveCalls, [{ starred: true }]);
  assert.match(mounted.container.textContent ?? "", /close them before archiving or deleting it/);
  assert.doesNotMatch(mounted.container.textContent ?? "", /archived and starred/i);
  assert.ok([...mounted.container.querySelectorAll(".slot-title-text")]
    .some((element) => element.textContent === "Archive star"), "the refused session remains in its tile");
  assert.equal(mounted.container.querySelector<HTMLInputElement>(
    '.close-session-star-option input[type="checkbox"]',
  )?.checked, true, "the selected Star intent survives the refusal");
  assert.equal(findTextButton(mounted.container, "Archive session").disabled, false);
  await act(async () => { await flushPromises(); });
  assert.equal(archiveCalls.length, 1, "the refusal does not trigger an automatic retry");

  // After the child has been closed elsewhere, only an explicit confirmation
  // sends another archive; its successful acknowledgement owns the toast.
  childGuard = false;
  await act(async () => {
    findTextButton(mounted.container, "Archive session").click();
    await flushPromises();
  });
  assert.deepEqual(archiveCalls, [{ starred: true }, { starred: true }]);
  assert.match(mounted.container.textContent ?? "", /archived and starred/i);
});

test("#994 Dashboard repair shows the pending replies it will clear and reports failed and unchecked clears", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const stuck = makeSession({ id: "stuck-session", machine: "host-a", agent: "codex", status: "running" });
  const unchecked = makeSession({ id: "unchecked-session", machine: "host-a", agent: "codex", status: "running" });
  const quiet = makeSession({ id: "quiet-session", machine: "host-a", agent: "codex", status: "running" });
  const reply = (id: string) => ({ id, text: `reply ${id}`, session_incarnation: "inc-1", state: "submitted" as const, revision: 2,
    created_at: 1, updated_at: 1, request_id: id, receipt: null, edit_hold: null, error_code: null });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions: [stuck, unchecked, quiet], machines: [{ name: "host-a", ok: true }] }),
  };
  const outbox = await ssr.loadModule<typeof import("../src/sharedOutboxClient.ts")>("/src/sharedOutboxClient.ts");
  const client = outbox.sharedOutboxClient();
  const cleared: string[] = [];
  Object.assign(client, {
    stuckSentReplies: async (session: Session) => session.id === "stuck-session" ? [reply("a"), reply("b")]
      : session.id === "unchecked-session" ? null : [],
    clearStuckSentReplies: async (session: Session, items: readonly { id: string }[]) => {
      cleared.push(`${session.id}:${items.map(item => item.id).join(",")}`);
      return { cleared: 1, failed: 1, unchecked: false };
    },
  });
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["host-a"], enabledMachines: ["host-a"], machineColors: {},
      onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
    }));
    await flushPromises();
  });
  await openRepairConfirmation(mounted);
  const confirmation = mounted.container.querySelector<HTMLElement>('[role="dialog"][aria-labelledby="repair-session-title"]');
  assert.ok(confirmation);
  assert.match(confirmation.textContent ?? "", /Clear 2 pending replies with no matching message in the conversation\./);
  assert.match(confirmation.textContent ?? "", /Could not check pending replies for 1 session\./);
  assert.deepEqual(cleared, [], "opening the dialog clears nothing");
  await confirmSessionRepair(mounted);
  assert.deepEqual(cleared, ["stuck-session:a,b"]);
  const toast = mounted.container.querySelector(".repair-toast");
  assert.match(toast?.textContent ?? "", /cleared 1 Sent reply; 1 reply clear failed; could not check replies in 1 session\./);
  assert.match(toast?.className ?? "", /is-attention/);
});
