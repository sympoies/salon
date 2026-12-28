import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { assertNoElement } from "./support/domAssert.ts";
import { sessionKey } from "../src/layout.ts";
import type { Session } from "../src/types.ts";
import { makeSession } from "./support/fixtures.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import {
  asyncPollMockPlugin,
  AUTO_STORAGE,
  cleanUpDashboard,
  cleanupStack,
  dashboardApiMockPlugin,
  extendedDashboard,
  findAriaButton,
  findTextButton,
  flushPromises,
  installDom,
  metaKey,
  MODE_STORAGE,
  openSessionFilters,
  setVisibleHosts,
  slotKeys,
  SLOTS_STORAGE,
  terminalPaneMockPlugin,
  waitForCondition,
} from "./support/dashboardBehavior.ts";

afterEach(cleanUpDashboard);

for (const [width, autoLayout] of [[390, "0"], [390, "1"], [1280, "0"], [1280, "1"]] as const) {
  test(`${width}px auto-layout ${autoLayout}: focused title menu navigates by id without reordering (#870)`, async () => {
    const mounted = installDom();
    Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: width });
    Object.defineProperty(mounted.window, "innerHeight", { configurable: true, value: 844 });
    cleanupStack.push(mounted.cleanup);
    const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
    cleanupStack.push(ssr.close);

    const sessions: Session[] = ["a", "b", "c"].map((id) =>
      makeSession({ id, machine: "summit", title: `Session ${id.toUpperCase()}`, status: "running" }),
    );
    const persistedOrders: string[][] = [];
    let ranking = { order: sessions.map(sessionKey), revision: 1 };
    globalThis.__agentConsoleDashboardBehaviorApiMock = {
      fetchLayoutOrder: async () => ({ ...ranking, order: [...ranking.order], reachable: true, conflict: false }),
      putLayoutOrder: async (nextOrder) => {
        persistedOrders.push([...nextOrder]);
        return { reachable: true, order: nextOrder, revision: 2 };
      },
      listSessions: async () => ({ ok: true, sessions, machines: [{ name: "summit", ok: true }] }),
    };
    mounted.window.localStorage.setItem(MODE_STORAGE, "4");
    mounted.window.localStorage.setItem(AUTO_STORAGE, autoLayout);
    mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["summit/a", "summit/b", "summit/c", null]));

    const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
    await act(async () => {
      mounted.root.render(createElement(Dashboard, {
        active: true, machines: ["summit"], enabledMachines: ["summit"], machineColors: {},
        onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
      }));
      await flushPromises();
    });
    const focusedSlot = () => mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused");
    const ordinal = () => focusedSlot()?.querySelector<HTMLButtonElement>(".slot-ordinal")?.textContent?.replace(/\s+/g, " ").trim();
    await act(async () => {
      mounted.window.dispatchEvent(metaKey(mounted.window, "2"));
      await flushPromises();
    });
    assert.equal(focusedSlot()?.dataset.slotKey, "summit/b");
    assert.equal(ordinal(), "2 / 3");
    const slotsBefore = slotKeys(mounted.container);

    await act(async () => {
      focusedSlot()?.querySelector<HTMLElement>("summary.slot-title")?.click();
      await flushPromises();
    });
    const menu = focusedSlot()!.querySelector<HTMLElement>(".slot-title-dropdown")!;
    assert.deepEqual(
      [...menu.querySelectorAll<HTMLElement>(".slot-menu-ordinal")].map((item) => item.textContent),
      ["1", "2", "3"],
      "the header dropdown lists every session in sorted order with its index",
    );
    await act(async () => {
      findTextButton(focusedSlot()!, "Session C").click();
      await flushPromises();
    });
    assert.equal(focusedSlot()?.dataset.slotKey, "summit/c", "selection navigates to the chosen session");
    assert.equal(ordinal(), "3 / 3", "the counter becomes the chosen session's sorted position");
    await flushPromises();
    assert.deepEqual(persistedOrders, [], "selection never writes a new ranking");
    if (width > 760) assert.deepEqual(slotKeys(mounted.container), slotsBefore, "selection never swaps grid slots");

    // A ranking update (another device's sort) moves C to the front: focus
    // follows the id and the counter follows its new position.
    ranking = { order: ["summit/c", "summit/a", "summit/b"], revision: 2 };
    await act(async () => {
      mounted.window.dispatchEvent(new mounted.window.Event("focus"));
      await flushPromises();
    });
    assert.equal(focusedSlot()?.dataset.slotKey, "summit/c", "focus stays on the session id after a reorder");
    assert.equal(ordinal(), "1 / 3", "the counter reflects the reordered position");
  });
}

for (const fixedOrder of [false, true]) {
  test(`focused dropdown Move here ${fixedOrder ? "is absent while ordering is automatic" : "swaps a session into the focused position"} (#870)`, async () => {
    const mounted = installDom();
    Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 1280 });
    cleanupStack.push(mounted.cleanup);
    const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
    cleanupStack.push(ssr.close);
    const sessions: Session[] = ["a", "b", "c", "d", "e"].map((id) =>
      makeSession({ id, machine: "summit", title: `Session ${id.toUpperCase()}`, status: "running" }),
    );
    const persistedOrders: string[][] = [];
    globalThis.__agentConsoleDashboardBehaviorApiMock = {
      fetchLayoutOrder: async () => ({ reachable: true, order: sessions.map(sessionKey), revision: 1 }),
      putLayoutOrder: async (nextOrder) => {
        persistedOrders.push([...nextOrder]);
        return { reachable: true, order: nextOrder, revision: 2 };
      },
      listSessions: async () => ({ ok: true, sessions, machines: [{ name: "summit", ok: true }] }),
    };
    // Two panes: D and E live past the visible grid, on a later page.
    mounted.window.localStorage.setItem(MODE_STORAGE, "2");
    mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
    mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["summit/a", "summit/b"]));
    const Dashboard = await extendedDashboard(ssr, { sessionOrdering: { subscribe: () => () => {}, snapshot: () => "", fixed: () => fixedOrder, order: rows => [...rows] } });
    await act(async () => {
      mounted.root.render(createElement(Dashboard, {
        active: true, machines: ["summit"], enabledMachines: ["summit"], machineColors: {},
        onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
      }));
      await flushPromises();
    });
    const focusedSlot = () => mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused");
    const ordinal = () => focusedSlot()?.querySelector<HTMLButtonElement>(".slot-ordinal")?.textContent?.replace(/\s+/g, " ").trim();
    const openMenu = async () => act(async () => {
      focusedSlot()?.querySelector<HTMLElement>("summary.slot-title")?.click();
      await flushPromises();
    });
    await act(async () => {
      mounted.window.dispatchEvent(metaKey(mounted.window, "2"));
      await flushPromises();
    });
    assert.equal(focusedSlot()?.dataset.slotKey, "summit/b");
    await openMenu();
    const moveButtons = focusedSlot()!.querySelectorAll<HTMLButtonElement>(".slot-menu-move");
    if (fixedOrder) {
      assert.equal(moveButtons.length, 0, "automatic ordering offers no Move here");
      return;
    }
    assert.deepEqual([...moveButtons].map((button) => button.getAttribute("aria-label")),
      ["Move Session A here", "Move Session C here", "Move Session D here", "Move Session E here"],
      "every other session offers Move here, including later pages");
    await act(async () => {
      findAriaButton(focusedSlot()!, "Move Session E here").click();
      await flushPromises();
    });
    await waitForCondition(() => persistedOrders.length > 0, "Move here persists the ranking");
    assert.deepEqual(persistedOrders.at(-1), ["summit/a", "summit/e", "summit/c", "summit/d", "summit/b"]);
    assert.equal(focusedSlot()?.dataset.slotKey, "summit/e", "the moved session takes focus");
    assert.equal(ordinal(), "2 / 5", "it now occupies the focused position");

    // Clicking a row itself still only navigates.
    await openMenu();
    await act(async () => {
      findTextButton(focusedSlot()!, "Session D").click();
      await flushPromises();
    });
    await flushPromises();
    assert.equal(focusedSlot()?.dataset.slotKey, "summit/d");
    assert.equal(ordinal(), "4 / 5");
    assert.equal(persistedOrders.length, 1, "row selection writes no ranking");
  });
}

test("fixed layout can focus a hidden session without mutating the fixed slots", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);

  const sessions: Session[] = ["a", "b", "c"].map((id) =>
    makeSession({
      id,
      machine: "summit",
      title: `Session ${id.toUpperCase()}`,
      status: "running",
    }),
  );
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions,
      machines: [{ name: "summit", ok: true }],
    }),
  };

  mounted.window.localStorage.setItem(MODE_STORAGE, "2");
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["summit/a", "summit/b"]));

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(
      createElement(Dashboard, {
        active: true,
        machines: ["summit"],
        enabledMachines: ["summit"],
        machineColors: {},
        onDebug: () => {},
        onUsage: () => {},
        onSettings: () => {},
      }),
    );
    await flushPromises();
  });

  assert.deepEqual(slotKeys(mounted.container), ["summit/a", "summit/b"]);

  await act(async () => {
    mounted.window.dispatchEvent(metaKey(mounted.window, "3"));
    await flushPromises();
  });

  assert.deepEqual(slotKeys(mounted.container), ["summit/a", "summit/b", "summit/c"]);
  const focusedSlot = mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused");
  assert.equal(focusedSlot?.dataset.slotKey, "summit/c");

  assert.ok(focusedSlot);
  await act(async () => {
    findAriaButton(focusedSlot, "Back to session list")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });

  assertNoElement(mounted.container, ".terminal-slot.is-focused");
  assert.deepEqual(slotKeys(mounted.container), ["summit/a", "summit/b"]);
  assert.equal(mounted.window.localStorage.getItem(SLOTS_STORAGE), JSON.stringify(["summit/a", "summit/b"]));
});

test("mobile hidden focused session keeps out-of-range slot actions functional", async () => {
  const mounted = installDom();
  Object.defineProperty(mounted.window, "innerWidth", { configurable: true, value: 390 });
  Object.defineProperty(mounted.window, "innerHeight", { configurable: true, value: 844 });
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);

  const sessions: Session[] = ["a", "b", "c", "d", "e"].map((id) =>
    makeSession({
      id,
      machine: "summit",
      title: `Session ${id.toUpperCase()}`,
      status: "running",
    }),
  );
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions,
      machines: [{ name: "summit", ok: true }],
    }),
  };

  mounted.window.localStorage.setItem(MODE_STORAGE, "2");
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(
    SLOTS_STORAGE,
    JSON.stringify(["summit/a", "summit/b", "summit/c", "summit/d"]),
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
    findAriaButton(mounted.container, "Open Session E").click();
    await flushPromises();
  });
  const focusedSlot = mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused");
  assert.equal(focusedSlot?.dataset.slotKey, "summit/e");

  await act(async () => {
    focusedSlot?.querySelector<HTMLElement>("summary.slot-title")?.click();
    await flushPromises();
  });
  await act(async () => {
    findTextButton(focusedSlot!, "+ New session...").click();
    await flushPromises();
  });
  assert.ok(mounted.container.querySelector('[role="dialog"][aria-label="New session"]'));

  await act(async () => {
    findTextButton(mounted.container, "Cancel").click();
    await flushPromises();
  });
  const refocusedSlot = mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused");
  assert.equal(refocusedSlot?.dataset.slotKey, "summit/e");
  await act(async () => {
    findAriaButton(refocusedSlot!, "Back to session list").click();
    await flushPromises();
  });

  assertNoElement(mounted.container, ".terminal-slot.is-focused");
  assert.ok(mounted.container.querySelector(".mobile-session-list"));
  assert.equal(
    mounted.window.localStorage.getItem(SLOTS_STORAGE),
    JSON.stringify(["summit/a", "summit/b", "summit/c", "summit/d"]),
  );
});

for (const fixedOrder of [true, false]) {
  test(`overview title menu ${fixedOrder ? "selection navigates without replacing the card" : "Move here replaces the card and stays interactive"} (#870)`, async () => {
    const mounted = installDom();
    cleanupStack.push(mounted.cleanup);
    const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
    cleanupStack.push(ssr.close);

    const sessions: Session[] = ["a", "b", "c", "d", "e", "f", "g"].map((id) =>
      makeSession({ id, machine: "summit", title: `Session ${id.toUpperCase()}`, status: "running" }),
    );
    const writes: string[][] = [];
    globalThis.__agentConsoleDashboardBehaviorApiMock = {
      fetchLayoutOrder: async () => ({ reachable: true, order: sessions.map(sessionKey), revision: 1 }),
      listSessions: async () => ({ ok: true, sessions, machines: [{ name: "summit", ok: true }] }),
      putLayoutOrder: async (order) => {
        writes.push([...order]);
        return { reachable: true, order, revision: 2 };
      },
    };
    mounted.window.localStorage.setItem(MODE_STORAGE, "6");
    mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
    mounted.window.localStorage.setItem(SLOTS_STORAGE,
      JSON.stringify(["summit/a", "summit/b", "summit/c", "summit/d", "summit/e", "summit/f"]));

    const Dashboard = await extendedDashboard(ssr, { sessionOrdering: { subscribe: () => () => {}, snapshot: () => "", fixed: () => fixedOrder, order: rows => [...rows] } });
    await act(async () => {
      mounted.root.render(createElement(Dashboard, {
        active: true, machines: ["summit"], enabledMachines: ["summit"], machineColors: {},
        onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
      }));
      await flushPromises();
    });
    const slotAt = (index: number) => mounted.container.querySelector<HTMLElement>(`[data-slot-index="${index}"]`);
    const openMenu = async (slot: HTMLElement) => act(async () => {
      slot.querySelector<HTMLElement>("summary.slot-title")!
        .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
      await flushPromises();
    });
    assert.equal(slotAt(4)?.dataset.slotKey, "summit/e");
    await openMenu(slotAt(4)!);
    assert.deepEqual(
      [...slotAt(4)!.querySelectorAll<HTMLElement>(".slot-menu-ordinal")].map((item) => item.textContent),
      ["1", "2", "3", "4", "5", "6", "7"],
      "the card menu lists every session in sorted order with its index",
    );

    if (fixedOrder) {
      assertNoElement(slotAt(4)!, ".slot-menu-move");
      await act(async () => {
        findTextButton(slotAt(4)!, "Session G")
          .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
        await flushPromises();
      });
      await flushPromises();
      assert.equal(mounted.container.querySelector<HTMLElement>(".terminal-slot.is-focused")?.dataset.slotKey, "summit/g",
        "selecting an off-page session opens it");
      assert.deepEqual(writes, [], "selection never writes the ranking");
      assert.equal(slotAt(4)?.dataset.slotKey, "summit/e", "the card keeps its session");
      return;
    }

    await act(async () => {
      findAriaButton(slotAt(4)!, "Move Session G here")
        .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
      await flushPromises();
    });
    await waitForCondition(() => writes.length > 0, "Move here persists the ranking");
    assert.deepEqual(writes.at(-1), ["summit/a", "summit/b", "summit/c", "summit/d", "summit/g", "summit/f", "summit/e"]);
    assertNoElement(mounted.container, ".terminal-slot.is-focused");
    assert.equal(slotAt(4)?.dataset.slotKey, "summit/g");
    const replacementMenu = slotAt(4)!.querySelector<HTMLDetailsElement>("details.slot-title-menu");
    await openMenu(slotAt(4)!);
    assert.equal(replacementMenu?.open, true);
  });
}

test("a session promoted from page 2 retains its authoritative title menu", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    asyncPollMockPlugin(),
    terminalPaneMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);

  const sessions: Session[] = ["a", "b", "c", "d", "e", "f", "g", "h"].map((id) =>
    makeSession({
      id,
      machine: "summit",
      title: `Session ${id.toUpperCase()}`,
      status: "running",
    }),
  );
  let listedSessions = sessions;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: listedSessions,
      machines: [{ name: "summit", ok: true }],
    }),
  };

  mounted.window.localStorage.setItem(MODE_STORAGE, "6");
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(
    SLOTS_STORAGE,
    JSON.stringify(sessions.slice(0, 6).map(sessionKey)),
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
    findAriaButton(mounted.container, "Next page").click();
    await flushPromises();
  });
  assert.deepEqual(slotKeys(mounted.container), ["summit/g", "summit/h", null, null, null, null]);

  listedSessions = sessions.slice(1);
  await act(async () => {
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  await act(async () => {
    findAriaButton(mounted.container, "Previous page").click();
    await flushPromises();
  });

  assert.deepEqual(slotKeys(mounted.container), [
    "summit/b",
    "summit/c",
    "summit/d",
    "summit/e",
    "summit/f",
    "summit/g",
  ]);
  const promotedSlot = mounted.container.querySelector<HTMLElement>('[data-slot-key="summit/g"]');
  assert.ok(promotedSlot);
  await act(async () => {
    promotedSlot.querySelector<HTMLElement>("summary.slot-title")?.click();
    await flushPromises();
  });

  await act(async () => {
    findAriaButton(promotedSlot, "Move Session H here").click();
    await flushPromises();
  });

  assert.deepEqual(slotKeys(mounted.container), [
    "summit/b",
    "summit/c",
    "summit/d",
    "summit/e",
    "summit/f",
    "summit/h",
  ]);
});

function revisionedLayoutStore(initialOrder: readonly string[]): {
  readonly writes: string[][];
  readonly api: {
    fetchLayoutOrder: () => Promise<{ order: string[]; revision: number; reachable: boolean; conflict: boolean }>;
    putLayoutOrder: (order: readonly string[]) => Promise<{ order: string[]; revision: number; reachable: boolean; conflict: boolean }>;
  };
} {
  let stored = { order: [...initialOrder], revision: 1 };
  const writes: string[][] = [];
  return {
    writes,
    api: {
      fetchLayoutOrder: async () => ({ ...stored, order: [...stored.order], reachable: true, conflict: false }),
      putLayoutOrder: async (order) => {
        writes.push([...order]);
        stored = { order: [...order], revision: stored.revision + 1 };
        return { ...stored, order: [...stored.order], reachable: true, conflict: false };
      },
    },
  };
}

test("a device with a spoke disabled keeps that spoke's ranked sessions in the shared order", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    asyncPollMockPlugin(),
    terminalPaneMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);

  const sessions = ["a", "b", "c"].map((id) =>
    makeSession({ id, machine: "summit", title: `Session ${id.toUpperCase()}`, status: "running" }),
  );
  const store = revisionedLayoutStore(["summit/a", "cedar/spoke", "summit/b", "summit/c"]);
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    ...store.api,
    // cedar is configured but disabled on this device, so the edge is never asked
    // about it and the session list carries no cedar status at all.
    listSessions: async () => ({
      ok: true,
      sessions,
      machines: [{ name: "summit", ok: true }],
    }),
  };
  mounted.window.localStorage.setItem(MODE_STORAGE, "2");
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit", "cedar"],
      enabledMachines: ["summit"],
      machineColors: {},
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });

  const first = mounted.container.querySelector<HTMLElement>('[data-slot-key="summit/a"]');
  assert.ok(first);
  await act(async () => {
    first.querySelector<HTMLElement>("summary.slot-title")?.click();
    await flushPromises();
  });
  await act(async () => {
    findAriaButton(first, "Move Session C here").click();
    await flushPromises();
  });

  assert.deepEqual(store.writes.at(-1), ["summit/c", "cedar/spoke", "summit/b", "summit/a"]);
});

test("Auto layout button toggles automatic layout off and back on", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const session = makeSession({ id: "auto-toggle", machine: "summit", status: "running" });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{ name: "summit", ok: true }],
    }),
  };
  mounted.window.localStorage.setItem(MODE_STORAGE, "2");
  mounted.window.localStorage.setItem(AUTO_STORAGE, "1");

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

  const autoButton = mounted.container.querySelector<HTMLButtonElement>('button[aria-label="Auto layout"]');
  assert.ok(autoButton);
  assert.equal(autoButton.getAttribute("aria-pressed"), "true");

  await act(async () => {
    autoButton.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.equal(autoButton.getAttribute("aria-pressed"), "false");
  assert.equal(mounted.window.localStorage.getItem(AUTO_STORAGE), "0");

  await act(async () => {
    autoButton.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.equal(autoButton.getAttribute("aria-pressed"), "true");
  assert.equal(mounted.window.localStorage.getItem(AUTO_STORAGE), "1");
});

test("an empty slot on a later overview page creates a session on that page", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), asyncPollMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const sessions = ["a", "b", "c"].map((id) => makeSession({ id, title: `Session ${id.toUpperCase()}` }));
  const createdSession = makeSession({ id: "d", title: "Session D" });
  let created = false;
  let omitCreated = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      created = true;
      return { ok: true, id: createdSession.id, session: createdSession };
    },
    listSessions: async () => ({
      ok: true,
      sessions: created && !omitCreated ? [...sessions, createdSession] : sessions,
      machines: [{ name: "summit", ok: true }],
    }),
  };
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(MODE_STORAGE, "2");
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["summit/a", "summit/b"]));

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
    findAriaButton(mounted.container, "Next page")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });

  assert.deepEqual(slotKeys(mounted.container), ["summit/c", null]);
  const emptySlot = mounted.container.querySelector<HTMLElement>('[data-slot-index="1"]');
  assert.ok(emptySlot);
  await act(async () => {
    emptySlot.querySelector<HTMLElement>('summary[aria-label="Session menu for slot 2"]')?.click();
    await flushPromises();
  });
  assertNoElement(emptySlot, ".slot-menu-item .repo-badge", "the empty projection cannot reassign page-one slots");
  await act(async () => {
    findTextButton(emptySlot, "+ New session...").click();
    await flushPromises();
  });
  assert.ok(mounted.container.querySelector('[role="dialog"][aria-label="New session"]'));
  await act(async () => {
    findTextButton(mounted.container, "Create").click();
    await flushPromises();
  });
  await waitForCondition(
    () => mounted.container.querySelector<HTMLElement>(".terminal-slot.is-grid-focus")?.dataset.slotKey
      === "summit/d",
    "the created session to receive grid focus on page two",
  );
  assert.deepEqual(slotKeys(mounted.container), ["summit/c", "summit/d"]);
  assertNoElement(mounted.container, ".terminal-slot.is-focused");
  assert.equal(mounted.window.localStorage.getItem(SLOTS_STORAGE), JSON.stringify(["summit/a", "summit/b"]));

  await act(async () => {
    omitCreated = true;
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  assert.deepEqual(slotKeys(mounted.container), ["summit/c", null]);
  await act(async () => {
    omitCreated = false;
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  assert.deepEqual(slotKeys(mounted.container), ["summit/c", "summit/d"]);
  assert.equal(mounted.container.querySelector<HTMLElement>(".terminal-slot.is-grid-focus")?.dataset.slotKey, "summit/d");
  assertNoElement(mounted.container, ".terminal-slot.is-focused");
  assert.equal(mounted.window.localStorage.getItem(SLOTS_STORAGE), JSON.stringify(["summit/a", "summit/b"]));

  await act(async () => {
    findAriaButton(mounted.container, "Previous page").click();
    await flushPromises();
  });
  await act(async () => {
    omitCreated = true;
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  assert.deepEqual(slotKeys(mounted.container), ["summit/a", "summit/b"]);
  await act(async () => {
    omitCreated = false;
    await globalThis.__agentConsoleDashboardPollTask?.();
    await flushPromises();
  });
  assert.deepEqual(slotKeys(mounted.container), ["summit/a", "summit/b"]);
  assertNoElement(mounted.container, ".terminal-slot.is-focused");
  assertNoElement(mounted.container, ".terminal-slot.is-grid-focus");
});

test("overview paging cycles past the last page back to the first", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const sessions = ["a", "b", "c"].map((id) => makeSession({ id, title: `Session ${id.toUpperCase()}` }));
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions,
      machines: [{ name: "summit", ok: true }],
    }),
  };
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(MODE_STORAGE, "2");
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["summit/a", "summit/b"]));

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
  const pageLabel = () => mounted.container
    .querySelector<HTMLElement>(".session-list-page-label")
    ?.textContent
    ?.replace(/\s+/g, " ")
    .trim();
  const clickPage = async (label: "Previous page" | "Next page") => {
    await act(async () => {
      findAriaButton(mounted.container, label)
        .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
      await flushPromises();
    });
  };
  assert.equal(pageLabel(), "1 / 2");

  await clickPage("Next page");
  assert.equal(pageLabel(), "2 / 2");

  await clickPage("Next page");
  assert.equal(pageLabel(), "1 / 2");
  assert.deepEqual(slotKeys(mounted.container), ["summit/a", "summit/b"]);

  await clickPage("Previous page");
  assert.equal(pageLabel(), "2 / 2", "stepping back from the first page should cycle to the last");
  assert.deepEqual(slotKeys(mounted.container), ["summit/c", null]);
});

for (const [from, target] of [[1, 3], [1, 4], [4, 1]] as const) {
  test(`#982 header picker jumps directly from page ${from} to ${target}`, async () => {
    const mounted = installDom();
    cleanupStack.push(mounted.cleanup);
    const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
    cleanupStack.push(ssr.close);
    const sessions = Array.from({ length: 8 }, (_, index) => makeSession({
      id: `page-${index + 1}`, machine: "fixture", title: `Page fixture ${index + 1}`,
    }));
    globalThis.__agentConsoleDashboardBehaviorApiMock = {
      listSessions: async () => ({ ok: true, sessions, machines: [{ name: "fixture", ok: true }] }),
    };
    const savedSlots = JSON.stringify(["fixture/page-1", "fixture/page-2"]);
    mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
    mounted.window.localStorage.setItem(MODE_STORAGE, "2");
    mounted.window.localStorage.setItem(SLOTS_STORAGE, savedSlots);
    const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
    await act(async () => {
      mounted.root.render(createElement(Dashboard, {
        active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {},
        onDebug() {}, onUsage() {}, onSettings() {},
      }));
      await flushPromises();
    });
    const pageLabel = () => mounted.container.querySelector(".session-list-page-label")?.textContent?.trim();
    await waitForCondition(() => pageLabel() === "1 / 4", "four-page overview");
    for (let page = 1; page < from; page += 1) {
      await act(async () => { findAriaButton(mounted.container, "Next page").click(); await flushPromises(); });
    }
    assert.equal(pageLabel(), `${from} / 4`);
    const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-list-page-label");
    assert.ok(trigger);
    await act(async () => { trigger.click(); await flushPromises(); });
    const option = [...mounted.container.querySelectorAll<HTMLElement>(".session-list-page-menu .session-page-index-group")]
      .find(item => item.querySelector(".session-page-index-page")?.textContent === `Page ${target}`)
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    assert.ok(option, "the requested page is offered");
    await act(async () => { option.click(); await flushPromises(); });
    assert.equal(pageLabel(), `${target} / 4`, "the selected page is an absolute destination");
    assert.deepEqual(slotKeys(mounted.container), [`fixture/page-${target * 2 - 1}`, `fixture/page-${target * 2}`]);
    assertNoElement(mounted.container, ".session-list-page-menu");
    assertNoElement(mounted.container, ".terminal-slot.is-focused");
    assert.equal(mounted.window.localStorage.getItem(SLOTS_STORAGE), savedSlots, "paging does not rewrite the layout");
  });
}

test("Command-B hides and shows the page rail without touching Settings, and the rail follows Settings again", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const sessions = Array.from({ length: 8 }, (_, index) => makeSession({
    id: `page-${index + 1}`, machine: "fixture", title: `Page fixture ${index + 1}`,
  }));
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions, machines: [{ name: "fixture", ok: true }] }),
  };
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(MODE_STORAGE, "2");
  mounted.window.localStorage.setItem("ac.showPageRail", "1");
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const { saveShowPageRail } = await ssr.loadModule<typeof import("../src/pageRailPreference.ts")>("/src/pageRailPreference.ts");
  const mount = async () => act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {},
      onDebug() {}, onUsage() {}, onSettings() {},
    }));
    await flushPromises();
  });
  const rail = () => mounted.container.querySelector(".session-page-rail");
  const press = async () => act(async () => { mounted.window.dispatchEvent(metaKey(mounted.window, "b")); await flushPromises(); });
  await mount();
  await waitForCondition(() => rail() !== null, "rail shown from Settings");
  await press();
  assertNoElement(mounted.container, ".session-page-rail");
  assert.equal(mounted.window.localStorage.getItem("ac.showPageRail"), "1", "the toggle never writes the Settings value");
  await press();
  assert.ok(rail(), "the second press shows the rail again");
  await press();
  assertNoElement(mounted.container, ".session-page-rail");
  await act(async () => { saveShowPageRail(false); await flushPromises(); });
  assertNoElement(mounted.container, ".session-page-rail");
  await act(async () => { saveShowPageRail(true); await flushPromises(); });
  assert.ok(rail(), "Settings changes take over from the toggle");
  await press();
  await act(async () => { mounted.root.unmount(); await flushPromises(); });
  const remounted = createRoot(mounted.container);
  // The remounted Dashboard keeps its session poll and activity stream on real
  // timers; unmount it with the other fixtures or those loops keep firing into
  // later tests.
  cleanupStack.push(async () => { await act(async () => { remounted.unmount(); }); });
  await act(async () => {
    remounted.render(createElement(Dashboard, {
      active: true, machines: ["fixture"], enabledMachines: ["fixture"], machineColors: {},
      onDebug() {}, onUsage() {}, onSettings() {},
    }));
    await flushPromises();
  });
  await waitForCondition(() => rail() !== null, "a remount follows Settings");
  // Where the rail cannot show, Cmd+B does nothing: it must not leave the rail hidden on return.
  await act(async () => { mounted.window.dispatchEvent(metaKey(mounted.window, "f")); await flushPromises(); });
  await waitForCondition(() => mounted.container.querySelector(".terminal-slot.is-focused") !== null, "a session is focused");
  assertNoElement(mounted.container, ".session-page-rail");
  await press();
  await act(async () => { mounted.window.dispatchEvent(metaKey(mounted.window, "`")); await flushPromises(); });
  await waitForCondition(() => mounted.container.querySelector(".terminal-slot.is-focused") === null, "back on the overview");
  assert.ok(rail(), "Cmd+B on a focused session did not change what the overview shows");
});

test("Command-B on an empty filtered overview does not hide the rail once the filters are cleared", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const sessions = Array.from({ length: 8 }, (_, index) => makeSession({
    id: `page-${index + 1}`, machine: "fixture", title: `Page fixture ${index + 1}`,
  }));
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({ ok: true, sessions, machines: [{ name: "fixture", ok: true }, { name: "idle", ok: true }] }),
  };
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(MODE_STORAGE, "2");
  mounted.window.localStorage.setItem("ac.showPageRail", "1");
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["fixture", "idle"], enabledMachines: ["fixture", "idle"], machineColors: {},
      onDebug() {}, onUsage() {}, onSettings() {},
    }));
    await flushPromises();
  });
  await waitForCondition(() => mounted.container.querySelector(".session-page-rail") !== null, "the rail on the unfiltered overview");
  // A host filter that matches no session leaves the overview without pages, so the rail is gone.
  await openSessionFilters(mounted);
  await setVisibleHosts(mounted, ["idle"]);
  assert.match(mounted.container.querySelector(".session-list-empty")!.textContent!, /No matching sessions/);
  assertNoElement(mounted.container, ".session-page-rail");
  await act(async () => { mounted.window.dispatchEvent(metaKey(mounted.window, "b")); await flushPromises(); });
  await act(async () => { findTextButton(mounted.container, "Clear all").click(); await flushPromises(); });
  await waitForCondition(() => mounted.container.querySelector(".session-page-rail") !== null, "the rail follows Settings after the filters are cleared");
});

test("a visible later-page terminal can become the overview prompt target", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const sessions = ["a", "b", "c"].map((id) => makeSession({ id, title: `Session ${id.toUpperCase()}` }));
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions,
      machines: [{ name: "summit", ok: true }],
    }),
  };
  mounted.window.localStorage.setItem(AUTO_STORAGE, "0");
  mounted.window.localStorage.setItem(MODE_STORAGE, "2");
  mounted.window.localStorage.setItem(SLOTS_STORAGE, JSON.stringify(["summit/a", "summit/b"]));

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
    findAriaButton(mounted.container, "Next page")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });

  const laterPageSlot = mounted.container.querySelector<HTMLElement>('[data-slot-key="summit/c"]');
  const input = laterPageSlot?.querySelector<HTMLTextAreaElement>(".terminal-input");
  assert.ok(laterPageSlot);
  assert.ok(input);
  await act(async () => {
    input.focus();
    await flushPromises();
  });
  assert.ok(
    laterPageSlot.classList.contains("is-cmd-focus-target"),
    "the current overview page should own prompt-target focus",
  );
});

test("Auto layout shortcuts step from the mode displayed on the current overview page", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const sessions = ["a", "b", "c", "d", "e", "f", "g"]
    .map((id) => makeSession({ id, title: `Session ${id.toUpperCase()}` }));
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions,
      machines: [{ name: "summit", ok: true }],
    }),
  };
  mounted.window.localStorage.setItem(AUTO_STORAGE, "1");
  mounted.window.localStorage.setItem(MODE_STORAGE, "6");
  mounted.window.localStorage.setItem(
    SLOTS_STORAGE,
    JSON.stringify(sessions.slice(0, 6).map((session) => `summit/${session.id}`)),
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
  // Wait for the loaded first page: the seven fixture sessions fill page 1 with
  // six panes in automatic layout. Waiting on rendered state, rather than a
  // fixed number of microtask flushes, keeps the click below from racing the
  // load.
  await waitForCondition(
    () => mounted.container.querySelector(".session-workspace.mode-6") !== null,
    "the first overview page in the automatic six-pane mode",
  );
  await act(async () => {
    findAriaButton(mounted.container, "Next page")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  // Page 2 holds the seventh session, which automatic layout shows as one pane.
  await waitForCondition(
    () => mounted.container.querySelector(".session-workspace.mode-1") !== null,
    "the second overview page in the one-pane mode",
  );
  assert.ok(mounted.container.querySelector(".session-workspace.mode-1"));

  await act(async () => {
    mounted.window.dispatchEvent(metaKey(mounted.window, "n"));
    await flushPromises();
  });

  assert.equal(mounted.window.localStorage.getItem(AUTO_STORAGE), "0");
  assert.equal(mounted.window.localStorage.getItem(MODE_STORAGE), "6");
  assert.ok(
    mounted.container.querySelector(".session-workspace.mode-6"),
    "decreasing from the displayed one-pane mode should wrap to six panes",
  );
});

test("focusing a session does not change its terminal layout invalidation key", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const sessions = ["a", "b", "c", "d", "e", "f", "g"]
    .map((id) => makeSession({ id, title: `Session ${id.toUpperCase()}` }));
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions,
      machines: [{ name: "summit", ok: true }],
    }),
  };
  mounted.window.localStorage.setItem(AUTO_STORAGE, "1");
  mounted.window.localStorage.setItem(MODE_STORAGE, "6");
  mounted.window.localStorage.setItem(
    SLOTS_STORAGE,
    JSON.stringify(sessions.slice(0, 6).map((session) => `summit/${session.id}`)),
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
    findAriaButton(mounted.container, "Next page")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });

  const laterPageSlot = mounted.container.querySelector<HTMLElement>('[data-slot-key="summit/g"]');
  const terminal = laterPageSlot?.querySelector<HTMLElement>(".terminal-pane");
  assert.ok(laterPageSlot);
  assert.ok(terminal);
  const beforeFocus = terminal.dataset.layoutSyncKey;
  assert.match(beforeFocus ?? "", /^1:/);

  await act(async () => {
    laterPageSlot.dispatchEvent(
      new mounted.window.MouseEvent("dblclick", { bubbles: true, cancelable: true }),
    );
    await flushPromises();
  });

  const focusedTerminal = mounted.container.querySelector<HTMLElement>(
    '[data-slot-key="summit/g"] .terminal-pane',
  );
  assert.ok(mounted.container.querySelector('[data-slot-key="summit/g"].is-focused'));
  assert.equal(focusedTerminal?.dataset.layoutSyncKey, beforeFocus);
});
