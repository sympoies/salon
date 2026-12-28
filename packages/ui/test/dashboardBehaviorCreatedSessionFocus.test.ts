import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { createElement } from "react";
import { act } from "react";
import { assertNoElement } from "./support/domAssert.ts";
import type { LayoutMode } from "../src/layout.ts";
import type { SessionsResponse } from "../src/types.ts";
import { makeSession } from "./support/fixtures.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import {
  asyncPollMockPlugin,
  AUTO_STORAGE,
  cleanUpDashboard,
  cleanupStack,
  dashboardApiMockPlugin,
  deferred,
  findTextButton,
  flushPromises,
  historyPanelMockPlugin,
  installDom,
  metaKey,
  MODE_STORAGE,
  openSessionFilters,
  primaryPointerDown,
  setVisibleHosts,
  slotKeys,
  SLOTS_STORAGE,
  stagedPromptCreateDialogMockPlugin,
  terminalPaneMockPlugin,
  waitForCondition,
} from "./support/dashboardBehavior.ts";

afterEach(cleanUpDashboard);

async function assertCreateFocusesOverflowSession(input: {
  readonly autoLayout: boolean;
  readonly layoutMode: LayoutMode;
  readonly existingCount: number;
  readonly firstReconciliationFails?: boolean;
  readonly firstReconciliationOmitsCreated?: boolean;
  readonly mobile?: boolean;
}): Promise<void> {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  if (input.mobile) {
    Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 390 });
    Object.defineProperty(mounted.window, "innerHeight", { configurable: true, value: 844 });
  }
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin("Focus the created session"),
  ]);
  cleanupStack.push(ssr.close);

  const existingSessions = Array.from({ length: input.existingCount }, (_, index) => makeSession({
    id: `existing-${index + 1}`,
    machine: "summit",
    title: `Existing ${index + 1}`,
    status: "running",
  }));
  const createdSession = makeSession({
    id: "created-overflow",
    machine: "summit",
    title: "New Codex session",
    status: "running",
  });
  let created = false;
  let postCreateListCalls = 0;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      created = true;
      return { ok: true, id: createdSession.id, session: createdSession };
    },
    listSessions: async () => {
      if (created) {
        postCreateListCalls += 1;
        if (input.firstReconciliationFails && postCreateListCalls === 1) {
          throw new Error("reconciliation unavailable");
        }
      }
      return {
        ok: true,
        sessions: created && !(input.firstReconciliationOmitsCreated && postCreateListCalls === 1)
          ? [...existingSessions, createdSession]
          : existingSessions,
        machines: [{ name: "summit", ok: true }],
      };
    },
    sendSessionInput: async () => ({ ok: true }),
  };

  mounted.window.localStorage.setItem(MODE_STORAGE, String(input.layoutMode));
  mounted.window.localStorage.setItem(AUTO_STORAGE, input.autoLayout ? "1" : "0");
  mounted.window.localStorage.setItem(
    SLOTS_STORAGE,
    JSON.stringify(existingSessions.slice(0, input.layoutMode).map((session) => `${session.machine}/${session.id}`)),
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

  await act(async () => {
    mounted.window.dispatchEvent(metaKey(mounted.window, "1"));
    await flushPromises();
    mounted.window.dispatchEvent(metaKey(mounted.window, "f"));
    await flushPromises();
  });

  await act(async () => {
    findTextButton(mounted.container, "New")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Create")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  await waitForCondition(
    () => mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey
      === "summit/created-overflow",
    "the created session to receive focus",
  );

  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey,
    "summit/created-overflow",
  );
  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-grid-focus")?.dataset.slotKey ?? null,
    null,
  );

  await act(async () => {
    mounted.window.dispatchEvent(metaKey(mounted.window, "f"));
    await flushPromises();
  });
  await act(async () => {
    mounted.window.dispatchEvent(metaKey(mounted.window, "f"));
    await flushPromises();
  });
  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey,
    "summit/created-overflow",
  );
}

// The layout still has a free slot, so the new session stays in the grid list and
// only its pane becomes the keyboard target (no jump into the full-session view).
async function assertCreateGridFocusesSession(input: {
  readonly layoutMode: LayoutMode;
  readonly existingCount: number;
}): Promise<void> {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin("Focus the created session"),
  ]);
  cleanupStack.push(ssr.close);

  const existingSessions = Array.from({ length: input.existingCount }, (_, index) => makeSession({
    id: `existing-${index + 1}`,
    machine: "summit",
    title: `Existing ${index + 1}`,
    status: "running",
  }));
  const createdSession = makeSession({
    id: "created-grid",
    machine: "summit",
    title: "New Codex session",
    status: "running",
  });
  let created = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      created = true;
      return { ok: true, id: createdSession.id, session: createdSession };
    },
    listSessions: async () => ({
      ok: true,
      sessions: created ? [...existingSessions, createdSession] : existingSessions,
      machines: [{ name: "summit", ok: true }],
    }),
    sendSessionInput: async () => ({ ok: true }),
  };

  mounted.window.localStorage.setItem(MODE_STORAGE, String(input.layoutMode));
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(
    SLOTS_STORAGE,
    JSON.stringify(existingSessions.map((session) => `${session.machine}/${session.id}`)),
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

  await act(async () => {
    findTextButton(mounted.container, "New")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Create")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  await waitForCondition(
    () => mounted.container.querySelector<HTMLElement>(".terminal-slot.is-grid-focus")?.dataset.slotKey
      === "summit/created-grid",
    "the created session to receive grid focus",
  );

  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey ?? null,
    null,
  );
  assert.ok(slotKeys(mounted.container).includes("summit/created-grid"));
  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-grid-focus")?.dataset.slotKey,
    "summit/created-grid",
  );
  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-grid-focus .terminal-pane")?.dataset.autoFocus,
    "true",
  );
}

test("manual 2-pane layout enters a third newly created session", async () => {
  await assertCreateFocusesOverflowSession({ autoLayout: false, layoutMode: 2, existingCount: 2 });
});

test("Auto 6-pane layout enters a seventh newly created session", async () => {
  await assertCreateFocusesOverflowSession({ autoLayout: true, layoutMode: 6, existingCount: 6 });
});

test("mobile enters a newly created session even when it fits the slot projection", async () => {
  await assertCreateFocusesOverflowSession({ autoLayout: false, layoutMode: 4, existingCount: 0, mobile: true });
});

for (const hasIdentity of [true, false]) {
  test(`unknown create ${hasIdentity ? "focuses the claimed session" : "does not focus an unconfirmed session"} after a later poll`, async () => {
    const mounted = installDom();
    cleanupStack.push(mounted.cleanup);
    Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 390 });
    const ssr = createUiSsrHarness([
      dashboardApiMockPlugin(), asyncPollMockPlugin(), terminalPaneMockPlugin(),
      stagedPromptCreateDialogMockPlugin(),
    ]);
    cleanupStack.push(ssr.close);
    const session = makeSession({ id: "claimed", machine: "summit", status: "running" });
    let appears = false;
    globalThis.__agentConsoleDashboardBehaviorApiMock = {
      createSession: async () => ({ ok: false, error: "creation incomplete", errorCode: "create-outcome-unknown",
        outcomeUnknown: true, ...(hasIdentity ? { id: session.id } : {}) }),
      listSessions: async () => ({ ok: true, sessions: appears ? [session] : [], machines: [{ name: "summit", ok: true }] }),
    };
    const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
    await act(async () => {
      mounted.root.render(createElement(Dashboard, {
        active: true, machines: ["summit"], enabledMachines: ["summit"], machineColors: {},
        onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
      }));
      await flushPromises();
      await globalThis.__agentConsoleDashboardPollTask?.();
      await flushPromises();
    });
    await act(async () => {
      findTextButton(mounted.container, "New").click();
      await flushPromises();
      findTextButton(mounted.container, "Create").click();
      await flushPromises();
    });
    appears = true;
    await act(async () => {
      await globalThis.__agentConsoleDashboardPollTask?.();
      await flushPromises();
    });
    assert.equal(mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey ?? null,
      hasIdentity ? "summit/claimed" : null);
  });
}

test("newly created session focuses after reconciliation recovers", async () => {
  await assertCreateFocusesOverflowSession({
    autoLayout: false,
    layoutMode: 2,
    existingCount: 2,
    firstReconciliationFails: true,
  });
});

test("newly created session focuses after stale reconciliation catches up", async () => {
  await assertCreateFocusesOverflowSession({
    autoLayout: false,
    layoutMode: 2,
    existingCount: 2,
    firstReconciliationOmitsCreated: true,
  });
});

test("manual layout with a free slot keeps the created session in the grid list", async () => {
  await assertCreateGridFocusesSession({ layoutMode: 4, existingCount: 1 });
});

test("manual layout with spare capacity grid-focuses the created session", async () => {
  await assertCreateGridFocusesSession({ layoutMode: 4, existingCount: 2 });
});

test("a newly created session stays attached while outside the visible-host filter", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin("Focus the created session", "mesa"),
  ]);
  cleanupStack.push(ssr.close);
  const existingSession = makeSession({ id: "existing", machine: "summit", status: "running" });
  const createdSession = makeSession({ id: "created-filtered", machine: "mesa", status: "running" });
  let created = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async (machine) => {
      assert.equal(machine, "mesa");
      created = true;
      return { ok: true, id: createdSession.id, session: createdSession };
    },
    listSessions: async () => ({
      ok: true,
      sessions: created ? [existingSession, createdSession] : [existingSession],
      machines: [
        { name: "summit", ok: true },
        { name: "mesa", ok: true },
      ],
    }),
    sendSessionInput: async () => ({ ok: true }),
  };

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit", "mesa"],
      enabledMachines: ["summit", "mesa"],
      machineColors: {},
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });

  await openSessionFilters(mounted);
  await setVisibleHosts(mounted, ["summit"]);
  await act(async () => {
    findTextButton(mounted.container, "New")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
    assert.equal(mounted.container.querySelector<HTMLElement>("[data-create-machines]")?.dataset.createMachines, "summit,mesa",
      "creation remains available on permitted hosts outside the visible session filter");
    findTextButton(mounted.container, "Create")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.equal(created, true, "the create request completed on the selected machine");
  assert.equal(mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey, "mesa/created-filtered");
});

test("newly created session grid-focuses after a late stale pre-create poll", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    asyncPollMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin("Focus the created session"),
  ]);
  cleanupStack.push(ssr.close);
  const existingSession = makeSession({ id: "existing", machine: "summit", status: "running" });
  const createdSession = makeSession({ id: "created-late-poll", machine: "summit", status: "running" });
  const stalePoll = deferred<SessionsResponse>();
  let beforeCreateCalls = 0;
  let created = false;
  let omitCreated = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      created = true;
      return { ok: true, id: createdSession.id, session: createdSession };
    },
    listSessions: async () => {
      if (!created) {
        beforeCreateCalls += 1;
        if (beforeCreateCalls > 1) {
          return stalePoll.promise;
        }
        return { ok: true, sessions: [existingSession], machines: [{ name: "summit", ok: true }] };
      }
      return {
        ok: true,
        sessions: omitCreated ? [existingSession] : [existingSession, createdSession],
        machines: [{ name: "summit", ok: true }],
      };
    },
    sendSessionInput: async () => ({ ok: true }),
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
  assert.ok(globalThis.__agentConsoleDashboardPollTask);
  void globalThis.__agentConsoleDashboardPollTask();
  await flushPromises();
  await act(async () => {
    findTextButton(mounted.container, "New")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
    findTextButton(mounted.container, "Create")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  await waitForCondition(
    () => mounted.container.querySelector<HTMLElement>(".terminal-slot.is-grid-focus")?.dataset.slotKey
      === "summit/created-late-poll",
    "the created session to receive grid focus before the stale poll resolves",
  );
  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey ?? null,
    null,
  );
  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-grid-focus")?.dataset.slotKey,
    "summit/created-late-poll",
  );

  await act(async () => {
    stalePoll.resolve({
      ok: true,
      sessions: [existingSession],
      machines: [{ name: "summit", ok: true }],
    });
    await flushPromises();
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey ?? null,
    null,
  );
  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-grid-focus")?.dataset.slotKey,
    "summit/created-late-poll",
  );

  const existingSlot = mounted.container.querySelector<HTMLElement>('[data-slot-key="summit/existing"]');
  assert.ok(existingSlot);
  await act(async () => {
    existingSlot.dispatchEvent(primaryPointerDown(mounted.window));
    await flushPromises();
  });
  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-grid-focus")?.dataset.slotKey ?? null,
    null,
  );
  assert.equal(
    mounted.container.querySelector<HTMLElement>('[data-slot-key="summit/created-late-poll"] .terminal-pane')
      ?.dataset.autoFocus,
    "false",
  );

  await act(async () => {
    omitCreated = true;
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  assert.equal(
    mounted.container.querySelector<HTMLElement>('[data-slot-key="summit/created-late-poll"]')?.dataset.slotKey ?? null,
    null,
  );

  await act(async () => {
    omitCreated = false;
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-grid-focus")?.dataset.slotKey ?? null,
    null,
  );
  assert.equal(
    mounted.container.querySelector<HTMLElement>('[data-slot-key="summit/created-late-poll"] .terminal-pane')
      ?.dataset.autoFocus,
    "false",
  );
});

test("explicit session entry cancels a pending created-session focus", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin("Focus the created session"),
  ]);
  cleanupStack.push(ssr.close);
  const existingSession = makeSession({ id: "existing-choice", machine: "summit", status: "running" });
  const createdSession = makeSession({ id: "created-delayed", machine: "summit", status: "running" });
  const delayedRefresh = deferred<SessionsResponse>();
  let postCreateCalls = 0;
  let created = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      created = true;
      return { ok: true, id: createdSession.id, session: createdSession };
    },
    listSessions: async () => {
      if (!created) {
        return { ok: true, sessions: [existingSession], machines: [{ name: "summit", ok: true }] };
      }
      postCreateCalls += 1;
      if (postCreateCalls === 1) {
        return { ok: true, sessions: [existingSession], machines: [{ name: "summit", ok: true }] };
      }
      return delayedRefresh.promise;
    },
    sendSessionInput: async () => ({ ok: true }),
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
    findTextButton(mounted.container, "New")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
    findTextButton(mounted.container, "Create")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  await waitForCondition(
    () => postCreateCalls >= 1,
    "the first post-create reconciliation",
  );

  const openExisting = mounted.container.querySelector<HTMLButtonElement>("button.slot-open");
  assert.ok(openExisting);
  await act(async () => {
    openExisting.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
    delayedRefresh.resolve({
      ok: true,
      sessions: [existingSession, createdSession],
      machines: [{ name: "summit", ok: true }],
    });
    await flushPromises();
  });
  assert.equal(
    mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey,
    "summit/existing-choice",
  );
});

test("Dashboard lands on the session a History resume created", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    asyncPollMockPlugin(),
    historyPanelMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const existingSession = makeSession({
    id: "existing",
    machine: "summit",
    title: "Existing",
  });
  const resumedSession = makeSession({
    id: "resumed-1",
    machine: "summit",
    title: "Resumed",
  });
  let resumedIsLive = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: resumedIsLive ? [existingSession, resumedSession] : [existingSession],
      machines: [{ name: "summit", ok: true, capabilities: { history: true } }],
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
  await act(async () => {
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });

  await act(async () => {
    mounted.container.querySelector<HTMLElement>(".header-menu-trigger")
      ?.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
    findTextButton(mounted.container, "History")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.ok(mounted.container.querySelector(".history-resume-stub"));

  // The resume only reports the session; it becomes listable on the next poll.
  resumedIsLive = true;
  await act(async () => {
    findTextButton(mounted.container, "Resume from History")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assertNoElement(mounted.container, ".history-resume-stub");

  await waitForCondition(
    () => mounted.container.querySelector<HTMLElement>(
      ".terminal-slot.is-grid-focus, .terminal-slot.is-focused",
    )?.dataset.slotKey === "summit/resumed-1",
    "the resumed session to receive focus once it is listed",
  );
});

async function resumeFromHistoryWithFlag(originalAccountUnknown: true | undefined): Promise<void> {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    asyncPollMockPlugin(),
    historyPanelMockPlugin(originalAccountUnknown ? { originalAccountUnknown: true } : {}),
  ]);
  cleanupStack.push(ssr.close);
  const existingSession = makeSession({ id: "existing", machine: "summit", title: "Existing" });
  const resumedSession = makeSession({ id: "resumed-1", machine: "summit", title: "Resumed" });
  let resumedIsLive = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: resumedIsLive ? [existingSession, resumedSession] : [existingSession],
      machines: [{ name: "summit", ok: true, capabilities: { history: true } }],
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
  await act(async () => {
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  await act(async () => {
    mounted.container.querySelector<HTMLElement>(".header-menu-trigger")
      ?.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
    findTextButton(mounted.container, "History")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  resumedIsLive = true;
  await act(async () => {
    findTextButton(mounted.container, "Resume from History")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  await waitForCondition(
    () => mounted.container.querySelector<HTMLElement>(
      ".terminal-slot.is-grid-focus, .terminal-slot.is-focused",
    )?.dataset.slotKey === "summit/resumed-1",
    "the resumed session to receive focus once it is listed",
  );
  if (originalAccountUnknown) {
    await waitForCondition(
      () => mounted.container.querySelector(".connection-notice")?.getAttribute("role") === "status"
        && (mounted.container.querySelector(".connection-notice")?.textContent ?? "").includes(
          "The original account for this conversation is unknown; the host login is used."),
      "the unknown-original-account notice to appear",
    );
    assert.ok(mounted.container.querySelector('.connection-notice[role="status"]'));
  } else {
    // original_account_known true, missing, and non-boolean all arrive here
    // without the flag (covered by the api and panel tests), so no notice shows.
    assertNoElement(mounted.container, ".connection-notice");
  }
}

test("a History resume with an unknown original account focuses the session and notices the host login", async () => {
  await resumeFromHistoryWithFlag(true);
});

test("a History resume without the unknown-account flag shows no notice", async () => {
  await resumeFromHistoryWithFlag(undefined);
});
