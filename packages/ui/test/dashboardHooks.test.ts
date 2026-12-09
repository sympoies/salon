import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { createElement, useState } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Plugin } from "vite";
import type { LayoutOrderResult, UpdateSessionTitleResult } from "../src/api.ts";
import type { SlotKey } from "../src/layout.ts";
import type { Session, SessionsResponse } from "../src/types.ts";
import type { SessionTitleState } from "@agent-console/shared/title";
import { createUiSsrHarness } from "./support/ssr.ts";

interface ApiMock {
  readonly fetchLayoutOrder?: () => Promise<LayoutOrderResult>;
  readonly putLayoutOrder?: (
    order: readonly string[],
    options?: { readonly baseRevision?: number | null; readonly reason?: string; readonly keepalive?: boolean },
  ) => Promise<LayoutOrderResult>;
  readonly listSessions?: (machines?: readonly string[]) => Promise<SessionsResponse>;
  readonly updateSessionTitle?: (
    machine: string,
    id: string,
    title: string | null,
    signal?: AbortSignal,
    expectedTitleRevision?: number,
    expectedSessionIncarnation?: string,
    expectedSessionTitle?: string | null,
    titleState?: SessionTitleState | null,
  ) => Promise<UpdateSessionTitleResult>;
}

declare global {
  // eslint-disable-next-line no-var
  var __agentConsoleDashboardHooksApiMock: ApiMock | undefined;
}

type FakeTimer = {
  readonly __agentConsoleFakeTimer: true;
  readonly id: number;
  readonly at: number;
  readonly delayMs: number;
  readonly callback: () => void;
  cleared: boolean;
};

function mockApiPlugin(): Plugin {
  const mockId = "\0dashboard-hooks-api-mock";
  return {
    name: "dashboard-hooks-api-mock",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.endsWith("api.ts") && importer?.includes("/src/")) {
        return mockId;
      }
      return null;
    },
    load(id) {
      if (id !== mockId) {
        return null;
      }
      return `
        const mock = () => globalThis.__agentConsoleDashboardHooksApiMock ?? {};
        export const fetchLayoutOrder = (...args) => mock().fetchLayoutOrder(...args);
        export const putLayoutOrder = (...args) => mock().putLayoutOrder(...args);
        export const listSessions = (...args) => mock().listSessions(...args);
        export const updateSessionTitle = (...args) => mock().updateSessionTitle(...args);
      `;
    },
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "hs-1",
    machine: "summit",
    agent: "codex",
    status: "running",
    title: null,
    title_revision: 0,
    session_incarnation: "launch-hs-1",
    created_at: "2026-07-08T00:00:00Z",
    cwd: "/workspace/agent-console",
    repo_name: "agent-console",
    updated_at: "2026-07-08T00:00:00Z",
    ...overrides,
  };
}

const cleanupStack: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  delete globalThis.__agentConsoleDashboardHooksApiMock;
  while (cleanupStack.length > 0) {
    await cleanupStack.pop()?.();
  }
});

function installDom(): { root: Root; container: HTMLElement; cleanup(): Promise<void> } {
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    localStorage: globalThis.localStorage,
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    localStorage: window.localStorage,
  });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  let cleaned = false;
  return {
    root,
    container,
    async cleanup() {
      if (cleaned) {
        return;
      }
      cleaned = true;
      await act(async () => {
        root.unmount();
      });
      Object.assign(globalThis, previous);
    },
  };
}

function installFakeTimers(): {
  readonly timers: FakeTimer[];
  advance(ms: number): void;
  cleanup(): void;
} {
  const previous = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    dateNow: Date.now,
  };
  let now = 0;
  let nextId = 1;
  const timers: FakeTimer[] = [];
  Object.assign(globalThis, {
    setTimeout(callback: () => void, delayMs: number, ...args: unknown[]) {
      if (
        delayMs !== 800
        && delayMs !== 5_000
        && delayMs !== 10_000
        && delayMs !== 12_000
        && delayMs !== 15_000
      ) {
        return previous.setTimeout(callback, delayMs, ...args);
      }
      const timer: FakeTimer = {
        __agentConsoleFakeTimer: true,
        id: nextId++,
        at: now + delayMs,
        delayMs,
        callback,
        cleared: false,
      };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer: FakeTimer | ReturnType<typeof globalThis.setTimeout>) {
      if (timer && typeof timer === "object" && "__agentConsoleFakeTimer" in timer) {
        timer.cleared = true;
        return;
      }
      previous.clearTimeout(timer);
    },
  });
  Date.now = () => now;
  return {
    timers,
    advance(ms: number) {
      now += ms;
      for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
        if (!timer.cleared && timer.at <= now) {
          timer.cleared = true;
          timer.callback();
        }
      }
    },
    cleanup() {
      Object.assign(globalThis, {
        setTimeout: previous.setTimeout,
        clearTimeout: previous.clearTimeout,
      });
      Date.now = previous.dateNow;
    },
  };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

test("useLayoutSync does not flush a pending reorder when reachability identity changes", async () => {
  const timers = installFakeTimers();
  cleanupStack.push(timers.cleanup);
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([mockApiPlugin()]);
  cleanupStack.push(ssr.close);

  const sessions = [
    makeSession({ id: "hs-1" }),
    makeSession({ id: "hs-2", title: "Second" }),
  ];
  const puts: Array<{ order: readonly string[]; keepalive?: boolean; reason?: string }> = [];
  globalThis.__agentConsoleDashboardHooksApiMock = {
    fetchLayoutOrder: async () => ({ reachable: true, order: ["summit/hs-1", "summit/hs-2"], revision: 1 }),
    putLayoutOrder: async (order, options) => {
      puts.push({ order: [...order], keepalive: options?.keepalive, reason: options?.reason });
      return { reachable: true, order: [...order], revision: 2, conflict: false };
    },
  };
  const { useLayoutSync } = await ssr.loadModule<typeof import("../src/useLayoutSync.ts")>("/src/useLayoutSync.ts");
  // A third session the stored ranking does not cover is what arms the debounced
  // publish: the complete order gained a key, so this device owes the store a PUT.
  const grownSessions = [...sessions, makeSession({ id: "hs-3", title: "Third" })];

  function Probe({
    reachableVersion,
    liveSessions,
  }: {
    readonly reachableVersion: number;
    readonly liveSessions: readonly Session[];
  }) {
    void reachableVersion;
    const [slots, setSlotState] = useState<SlotKey[]>(["summit/hs-1", "summit/hs-2"]);
    useLayoutSync({
      sessions: liveSessions,
      visible: liveSessions,
      slotCount: 2,
      reachableMachineNames: new Set(["summit"]),
      getKnownMachineNames: () => new Set(["summit"]),
      setSlots: setSlotState,
    });
    return null;
  }

  await act(async () => {
    mounted.root.render(createElement(Probe, { reachableVersion: 1, liveSessions: sessions }));
    await flushPromises();
  });
  await act(async () => {
    mounted.root.render(createElement(Probe, { reachableVersion: 1, liveSessions: grownSessions }));
    await flushPromises();
  });
  assert.equal(timers.timers.some((timer) => !timer.cleared && timer.delayMs === 800), true);

  await act(async () => {
    mounted.root.render(createElement(Probe, { reachableVersion: 2, liveSessions: grownSessions }));
    await flushPromises();
  });

  assert.deepEqual(puts, []);
});

test("useManualSessionTitle refuses a manual write with no PATCH once title revision support disappears", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([mockApiPlugin()]);
  cleanupStack.push(ssr.close);

  const supported = makeSession({ title: "Upgraded title", title_revision: 4 });
  let patchCalls = 0;
  globalThis.__agentConsoleDashboardHooksApiMock = {
    listSessions: async () => ({ ok: true, sessions: [], machines: [] }),
    updateSessionTitle: async () => {
      patchCalls += 1;
      return { ok: true, titleRevision: 5 };
    },
  };
  const { useManualSessionTitle } = await ssr.loadModule<
    typeof import("../src/useManualSessionTitle.ts")
  >("/src/useManualSessionTitle.ts");
  let updateManualSessionTitle:
    | ((session: Session, title: string | null) => Promise<{ ok: boolean; error?: string }>)
    | null = null;
  let setProbeSessions: ((sessions: Session[]) => void) | null = null;

  function Probe() {
    const [sessions, setSessions] = useState<Session[]>([supported]);
    setProbeSessions = setSessions;
    const hook = useManualSessionTitle({
      applyLiveSessionList: () => undefined,
      enabledMachinesRef: { current: ["summit"] },
      liveRef: { current: true },
      refresh: async () => undefined,
      sessionsByKey: new Map(sessions.map((item) => [`${item.machine}/${item.id}`, item])),
      setSessions,
    });
    updateManualSessionTitle = hook.updateManualSessionTitle;
    return null;
  }

  await act(async () => {
    mounted.root.render(createElement(Probe));
  });
  // The daemon rolls back: it no longer reports a title revision or incarnation.
  const rolledBack = { ...supported, title_revision: undefined, session_incarnation: undefined };
  await act(async () => {
    setProbeSessions?.([rolledBack]);
    await flushPromises();
  });
  let result: { ok: boolean; error?: string } | undefined;
  await act(async () => {
    result = await updateManualSessionTitle?.(rolledBack, "Unsafe old-daemon write");
  });

  assert.equal(result?.ok, false);
  assert.match(result?.error ?? "", /revision support/);
  assert.equal(patchCalls, 0);
});

test("useManualSessionTitle writes structured title state only when the daemon reports support", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([mockApiPlugin()]);
  cleanupStack.push(ssr.close);

  const supported = makeSession({
    id: "sup",
    title: "Old title",
    title_revision: 0,
    title_state_supported: true,
  });
  const unsupported = makeSession({ id: "unsup", title: "Old title", title_revision: 0 });
  const captured: Array<{ title: string | null; titleState: SessionTitleState | null | undefined }> = [];
  globalThis.__agentConsoleDashboardHooksApiMock = {
    listSessions: async () => ({ ok: true, sessions: [supported, unsupported], machines: [] }),
    updateSessionTitle: async (
      _machine,
      _id,
      title,
      _signal,
      _expectedTitleRevision,
      _expectedSessionIncarnation,
      _expectedSessionTitle,
      titleState,
    ) => {
      captured.push({ title, titleState });
      return { ok: true, titleRevision: 1 };
    },
  };
  const { useManualSessionTitle } = await ssr.loadModule<
    typeof import("../src/useManualSessionTitle.ts")
  >("/src/useManualSessionTitle.ts");
  let updateManualSessionTitle:
    | ((session: Session, title: string | null) => Promise<{ ok: boolean; error?: string }>)
    | null = null;

  function Probe() {
    const [sessions, setSessions] = useState<Session[]>([supported, unsupported]);
    const hook = useManualSessionTitle({
      applyLiveSessionList: () => undefined,
      enabledMachinesRef: { current: ["summit"] },
      liveRef: { current: true },
      refresh: async () => undefined,
      sessionsByKey: new Map(sessions.map((item) => [`${item.machine}/${item.id}`, item])),
      setSessions,
    });
    updateManualSessionTitle = hook.updateManualSessionTitle;
    return null;
  }

  await act(async () => {
    mounted.root.render(createElement(Probe));
  });
  await act(async () => {
    await updateManualSessionTitle?.(supported, "My title");
    await updateManualSessionTitle?.(unsupported, "My title");
  });

  assert.equal(captured.length, 2);
  assert.equal(captured[0]?.title, "My title");
  assert.deepEqual(captured[0]?.titleState, {
    topic: "My title",
    topic_source: "user",
    references: [],
    activity: null,
  });
  assert.equal(captured[1]?.titleState, undefined);
});

test("useManualSessionTitle aborts a stalled manual PATCH after the timeout and releases the queue", async () => {
  const timers = installFakeTimers();
  cleanupStack.push(timers.cleanup);
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([mockApiPlugin()]);
  cleanupStack.push(ssr.close);

  const session = makeSession({ title: "Original title", title_revision: 0 });
  let stalledSignal: AbortSignal | undefined;
  let patchCalls = 0;
  globalThis.__agentConsoleDashboardHooksApiMock = {
    listSessions: async () => ({ ok: true, sessions: [session], machines: [] }),
    updateSessionTitle: async (_machine, _id, _title, signal, expectedTitleRevision) => {
      patchCalls += 1;
      if (patchCalls === 1) {
        stalledSignal = signal;
        return new Promise<UpdateSessionTitleResult>(() => undefined);
      }
      return { ok: true, titleRevision: (expectedTitleRevision ?? 0) + 1 };
    },
  };
  const { useManualSessionTitle } = await ssr.loadModule<
    typeof import("../src/useManualSessionTitle.ts")
  >("/src/useManualSessionTitle.ts");
  let updateManualSessionTitle:
    | ((session: Session, title: string | null) => Promise<{ ok: boolean; error?: string }>)
    | null = null;

  function Probe() {
    const [sessions, setSessions] = useState<Session[]>([session]);
    const hook = useManualSessionTitle({
      applyLiveSessionList: () => undefined,
      enabledMachinesRef: { current: ["summit"] },
      liveRef: { current: true },
      refresh: async () => undefined,
      sessionsByKey: new Map(sessions.map((item) => [`${item.machine}/${item.id}`, item])),
      setSessions,
    });
    updateManualSessionTitle = hook.updateManualSessionTitle;
    return null;
  }

  await act(async () => {
    mounted.root.render(createElement(Probe));
  });
  let firstResult: { ok: boolean; error?: string } | undefined;
  await act(async () => {
    const pending = updateManualSessionTitle?.(session, "First stalled title")
      ?? Promise.resolve({ ok: false, error: "manual title hook not mounted" });
    await flushPromises();
    await flushPromises();
    timers.advance(15_000);
    firstResult = await pending;
    await flushPromises();
  });

  assert.equal(patchCalls, 1);
  assert.equal(stalledSignal?.aborted, true);
  assert.equal(firstResult?.ok, false);
  assert.match(firstResult?.error ?? "", /timed out/);

  // The queue is released: a second rename is dispatched and succeeds.
  let secondResult: { ok: boolean; error?: string } | undefined;
  await act(async () => {
    secondResult = await updateManualSessionTitle?.(session, "Second title");
    await flushPromises();
  });
  assert.equal(patchCalls, 2);
  assert.equal(secondResult?.ok, true);
});
