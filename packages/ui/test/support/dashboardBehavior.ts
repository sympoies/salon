import { strict as assert } from "node:assert";
import { Window } from "happy-dom";
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Plugin } from "vite";
import type {
  LayoutOrderResult,
  MaintenanceActionApiResult,
  MaintenancePreviewResult,
  SendSessionInputBody,
  SessionInfo,
} from "../../src/api.ts";
import type {
  CreateBody,
  HistoryMessagesResponse,
  HistorySessionsResponse,
  Session,
  SessionsResponse,
} from "../../src/types.ts";
import type { AccountInventory, AccountProvider, StartupStatus } from "@agent-console/shared/api";
import type { SessionTitleState } from "@agent-console/shared/title";
import type { MaintenanceOperation, SessionMaintenanceActionRequest } from "@agent-console/shared/maintenance";
import { createUiSsrHarness } from "./ssr.ts";

export const MODE_STORAGE = "agent-console.layout.mode";
export const AUTO_STORAGE = "agent-console.layout.auto";
export const SLOTS_STORAGE = "agent-console.layout.slots";

export const cleanupStack: Array<() => Promise<void> | void> = [];

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export async function waitForCondition(
  condition: () => boolean,
  description: string,
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await flushPromises();
    });
  }
  assert.fail(`Timed out waiting for ${description}`);
}

export interface DashboardBehaviorApiMock {
  readonly listHistorySessions?: (
    machine: string,
    options: { readonly q?: string; readonly limit?: number },
  ) => Promise<HistorySessionsResponse>;
  readonly listHistoryMessages?: (machine: string, id: string) => Promise<HistoryMessagesResponse>;
  readonly resumeHistorySession?: (
    machine: string,
    historyId: string,
  ) => Promise<{ readonly ok: boolean; readonly id?: string; readonly error?: string }>;
  readonly archiveSession?: (
    machine: string,
    id: string,
    expectedSessionIncarnation: string,
    options?: { readonly starred?: boolean },
  ) => Promise<{ readonly ok: boolean; readonly error?: string; readonly starredAt?: string; readonly outcomeUnknown?: boolean }>;
  readonly createSession?: (
    machine: string,
    body: CreateBody,
  ) => Promise<{
    readonly ok: boolean;
    readonly id?: string;
    readonly session?: Session;
    readonly error?: string;
    readonly outcomeUnknown?: boolean;
    readonly startup?: StartupStatus | null;
    readonly runtimeRefusal?: string;
  }>;
  readonly getSessionInfo?: (session: { readonly id: string }) => Promise<SessionInfo | null>;
  readonly fetchLayoutOrder?: () => Promise<LayoutOrderResult>;
  readonly fetchRepoRemoteUrl?: (machine: string, cwd?: string | null) => Promise<string>;
  readonly killSession?: (machine: string, id: string) => Promise<{
    readonly ok: boolean;
    readonly error?: string;
    readonly cleanupPending?: boolean;
    readonly outcomeUnknown?: boolean;
  }>;
  readonly previewMainAgentGroupCleanup?: (
    machine: string,
    id: string,
  ) => Promise<any>;
  readonly executeMainAgentGroupCleanup?: (
    machine: string,
    id: string,
    request: unknown,
  ) => Promise<any>;
  readonly executeMainAgentGroupArchive?: (
    machine: string,
    id: string,
    request: unknown,
  ) => Promise<any>;
  readonly inspectSessionMaintenance?: (
    machine: string,
    id: string,
    operation: MaintenanceOperation,
    signal?: AbortSignal,
  ) => Promise<MaintenancePreviewResult>;
  readonly executeSessionMaintenanceAction?: (
    machine: string,
    id: string,
    request: SessionMaintenanceActionRequest,
  ) => Promise<MaintenanceActionApiResult>;
  readonly listSessions?: (machines?: readonly string[]) => Promise<SessionsResponse>;
  readonly resetSessionPollRequests?: () => void;
  readonly listAccounts?: (
    provider: AccountProvider,
    machine: string,
    signal?: AbortSignal,
  ) => Promise<AccountInventory>;
  readonly switchSessionAccount?: (
    provider: AccountProvider,
    machine: string,
    id: string,
    account: string,
    expectedSessionIncarnation: string,
  ) => Promise<{ readonly ok: boolean; readonly error?: string; readonly outcomeUnknown?: boolean }>;
  readonly putLayoutOrder?: (
    order: readonly string[],
    options?: { readonly baseRevision?: number | null; readonly reason?: string; readonly keepalive?: boolean },
  ) => Promise<LayoutOrderResult>;
  readonly resumeSession?: (machine: string, id: string) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  readonly restartRuntime?: (machine: string) => Promise<{
    readonly ok: boolean;
    readonly machine?: string;
    readonly error?: string;
  }>;
  readonly setSessionAutoResume?: (
    machine: string,
    id: string,
    enabled: boolean,
    signal?: AbortSignal,
    recoveryPolicy?: "wait_for_reset" | "next_account_then_resume",
  ) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  readonly cancelSessionAutoResume?: (
    machine: string,
    id: string,
  ) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  readonly searchWorkdirs?: (machine: string, query: string, limit?: number) => Promise<readonly unknown[]>;
  readonly sendSessionInput?: (
    machine: string,
    id: string,
    body: SendSessionInputBody,
  ) => Promise<{ readonly ok: boolean; readonly error?: string; readonly outcomeUnknown?: boolean }>;
  readonly submitSessionPrompt?: (
    machine: string,
    id: string,
    body: { readonly text: string; readonly expected_session_incarnation?: string },
  ) => Promise<{ readonly ok: boolean; readonly error?: string; readonly outcomeUnknown?: boolean }>;
  readonly updateSessionTitle?: (
    machine: string,
    id: string,
    title: string | null,
    signal?: AbortSignal,
    expectedTitleRevision?: number,
    expectedSessionIncarnation?: string,
    expectedSessionTitle?: string | null,
    titleState?: SessionTitleState | null,
  ) => Promise<{
    readonly ok: boolean;
    readonly error?: string;
    readonly titleRevision?: number;
  }>;
  readonly usage?: () => Promise<{ readonly providers: readonly unknown[]; readonly reachable: boolean; readonly error?: string }>;
}

declare global {
  // eslint-disable-next-line no-var
  var __agentConsoleDashboardBehaviorApiMock: DashboardBehaviorApiMock | undefined;
  // eslint-disable-next-line no-var
  var __agentConsoleDashboardPollTask: (() => Promise<void> | void) | undefined;
  // eslint-disable-next-line no-var
  var __agentConsoleTerminalKeys: string[] | undefined;
}

export function terminalPaneMockPlugin(): Plugin {
  const mockId = "\0dashboard-behavior-terminal-pane-mock";
  return {
    name: "dashboard-behavior-terminal-pane-mock",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.endsWith("TerminalPane.tsx") && importer?.includes("/src/")) {
        return mockId;
      }
      return null;
    },
    load(id) {
      if (id !== mockId) {
        return null;
      }
      return `
        import { createElement, useEffect, useRef } from "react";
        export function TerminalPane(props) {
          const inputRef = useRef(null);
          const handledFocusRequestRef = useRef(0);
          useEffect(() => {
            if (!props.focusRequestToken || handledFocusRequestRef.current === props.focusRequestToken) {
              return;
            }
            handledFocusRequestRef.current = props.focusRequestToken;
            inputRef.current?.focus();
          }, [props.focusRequestToken]);
          return createElement("div", {
            className: "terminal-pane",
            "data-terminal-id": props.id,
            "data-auto-focus": String(props.autoFocus),
            "data-interactive": String(props.interactive),
            "data-layout-sync-key": props.layoutSyncKey,
            "data-focus-request-token": String(props.focusRequestToken ?? 0),
            "data-reconnect-token": String(props.reconnectToken ?? 0),
          }, createElement("textarea", {
            ref: inputRef,
            className: "terminal-input",
            onFocus: props.onPromptFocus,
            onKeyDown: (event) => {
              if (!event.metaKey && !event.ctrlKey && !event.altKey) {
                globalThis.__agentConsoleTerminalKeys?.push(event.key);
              }
            },
          }));
        }
      `;
    },
  };
}

export function asyncPollMockPlugin(): Plugin {
  const mockId = "\0dashboard-behavior-async-poll-mock";
  return {
    name: "dashboard-behavior-async-poll-mock",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.endsWith("useAsyncPoll.ts") && importer?.includes("/src/Dashboard.tsx")) {
        return mockId;
      }
      return null;
    },
    load(id) {
      if (id !== mockId) {
        return null;
      }
      return `
        export function useAsyncPoll(task) {
          globalThis.__agentConsoleDashboardPollTask = () => task({
            signal: new AbortController().signal,
            isCurrent: () => true,
          });
        }
      `;
    },
  };
}

export function stagedPromptCreateDialogMockPlugin(
  prompt = "Inspect startup ordering",
  machine = "summit",
  createBody: Partial<CreateBody> = { agent: "codex" },
): Plugin {
  const mockId = "\0dashboard-behavior-create-dialog-mock";
  return {
    name: "dashboard-behavior-create-dialog-mock",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.endsWith("CreateDialog.tsx") && importer?.includes("/src/")) {
        return mockId;
      }
      return null;
    },
    load(id) {
      if (id !== mockId) {
        return null;
      }
      return `
        import { createElement } from "react";
        const stagedPrompt = ${JSON.stringify(prompt)};
        const targetMachine = ${JSON.stringify(machine)};
        const createBody = ${JSON.stringify(createBody)};
        export function CreateDialog(props) {
          return createElement("div", null,
            createElement("span", { "data-create-machines": props.machines.join(",") }),
            createElement("textarea", {
              "aria-label": "Initial prompt",
              readOnly: true,
              value: stagedPrompt,
            }),
            props.error ? createElement("p", null, props.error) : null,
            createElement("button", {
              onClick: () => props.onCreate(targetMachine, {
                ...createBody,
                prompt: stagedPrompt,
              }),
            }, "Create"),
          );
        }
      `;
    },
  };
}

export function dashboardApiMockPlugin(): Plugin {
  const mockId = "\0dashboard-behavior-api-mock";
  return {
    name: "dashboard-behavior-api-mock",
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
        const mock = () => globalThis.__agentConsoleDashboardBehaviorApiMock ?? {};
        const ok = async () => ({ ok: true });
        const layout = (order = []) => ({ order, revision: null, reachable: false, conflict: false });
        export const claimSession = () => { throw new Error("Unexpected claim"); };
        export const archiveSession = (...args) => mock().archiveSession?.(...args) ?? ok();
        export const createSession = (...args) => mock().createSession?.(...args) ?? ok();
        export const fetchLayoutOrder = (...args) => mock().fetchLayoutOrder?.(...args) ?? Promise.resolve(layout());
        export const fetchRepoRemoteUrl = (...args) => mock().fetchRepoRemoteUrl?.(...args) ?? Promise.resolve("");
        export const killSession = (...args) => mock().killSession?.(...args) ?? ok();
        export const previewMainAgentGroupCleanup = (...args) => mock().previewMainAgentGroupCleanup?.(...args) ?? Promise.resolve({ ok: false, error: "group cleanup unavailable" });
        export const executeMainAgentGroupCleanup = (...args) => mock().executeMainAgentGroupCleanup?.(...args) ?? Promise.resolve({ ok: false, error: "group cleanup unavailable" });
        export const executeMainAgentGroupArchive = (...args) => mock().executeMainAgentGroupArchive?.(...args) ?? Promise.resolve({ ok: false, error: "group archive unavailable" });
        export const inspectSessionMaintenance = (...args) => mock().inspectSessionMaintenance?.(...args) ?? Promise.resolve({ ok: false, error: "maintenance unavailable", unsupported: true });
        export const executeSessionMaintenanceAction = (...args) => mock().executeSessionMaintenanceAction?.(...args) ?? Promise.resolve({ ok: false, error: "maintenance unavailable" });
        export const listHistorySessions = (...args) => mock().listHistorySessions?.(...args) ?? Promise.resolve({ ok: true, sessions: [], truncated: false });
        export const listHistoryMessages = (...args) => mock().listHistoryMessages?.(...args) ?? Promise.resolve({ ok: true, messages: [] });
        export const resumeHistorySession = (...args) => mock().resumeHistorySession?.(...args) ?? Promise.resolve({ ok: false, error: "history resume unavailable" });
        export const listSessions = (...args) => mock().listSessions?.(...args) ?? Promise.resolve({ ok: true, sessions: [], machines: [] });
        export const resetSessionPollRequests = (...args) => mock().resetSessionPollRequests?.(...args);
        export const listAccounts = (...args) => mock().listAccounts?.(...args) ?? Promise.resolve({ accounts: [] });
        export const switchSessionAccount = (...args) => mock().switchSessionAccount?.(...args) ?? ok();
        export const putLayoutOrder = (order, ...args) => mock().putLayoutOrder?.(order, ...args) ?? Promise.resolve(layout(order));
        export const getSessionInfo = (...args) => mock().getSessionInfo?.(...args) ?? Promise.resolve(null);
        export const refreshSessionInfo = (...args) => mock().refreshSessionInfo?.(...args) ?? Promise.resolve({ ok: false, error: "refresh unavailable" });
        export const resumeSession = (...args) => mock().resumeSession?.(...args) ?? ok();
        export const restartRuntime = (...args) => mock().restartRuntime?.(...args) ?? ok();
        export const setSessionAutoResume = (...args) => mock().setSessionAutoResume?.(...args) ?? ok();
        export const cancelSessionAutoResume = (...args) => mock().cancelSessionAutoResume?.(...args) ?? ok();
        export const searchWorkdirs = (...args) => mock().searchWorkdirs?.(...args) ?? Promise.resolve([]);
        export const sendSessionInput = (...args) => mock().sendSessionInput?.(...args) ?? ok();
        export const submitSessionPrompt = (...args) => mock().submitSessionPrompt?.(...args) ?? ok();
        export const updateSessionTitle = (...args) => mock().updateSessionTitle?.(...args) ?? ok();
        export const usage = (...args) => mock().usage?.(...args) ?? Promise.resolve({ providers: [], reachable: false });
      `;
    },
  };
}

export function installDom(options: { readonly web?: boolean } = {}): {
  readonly window: Window;
  readonly root: Root;
  readonly container: HTMLElement;
  cleanup(): Promise<void>;
} {
  const window = new Window({ url: options.web ? "https://console.test" : "tauri://localhost" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    KeyboardEvent: globalThis.KeyboardEvent,
    MouseEvent: globalThis.MouseEvent,
    Event: globalThis.Event,
    localStorage: globalThis.localStorage,
    navigatorDescriptor: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.defineProperty(window.navigator, "platform", { value: "MacIntel", configurable: true });
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    HTMLSelectElement: window.HTMLSelectElement,
    KeyboardEvent: window.KeyboardEvent,
    MouseEvent: window.MouseEvent,
    Event: window.Event,
    localStorage: window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
  if (!options.web) Object.defineProperty(window, "__TAURI__", { value: {}, configurable: true });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  let cleaned = false;
  return {
    window,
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
      Object.assign(globalThis, {
        window: previous.window,
        document: previous.document,
        Element: previous.Element,
        HTMLElement: previous.HTMLElement,
        HTMLInputElement: previous.HTMLInputElement,
        HTMLTextAreaElement: previous.HTMLTextAreaElement,
        HTMLSelectElement: previous.HTMLSelectElement,
        KeyboardEvent: previous.KeyboardEvent,
        MouseEvent: previous.MouseEvent,
        Event: previous.Event,
        localStorage: previous.localStorage,
        IS_REACT_ACT_ENVIRONMENT: previous.IS_REACT_ACT_ENVIRONMENT,
      });
      if (previous.navigatorDescriptor) {
        Object.defineProperty(globalThis, "navigator", previous.navigatorDescriptor);
      } else {
        delete (globalThis as { navigator?: Navigator }).navigator;
      }
      await window.happyDOM.close();
    },
  };
}

export async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

export function metaKey(window: Window, key: string): KeyboardEvent {
  return new window.KeyboardEvent("keydown", {
    key,
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
}

export function primaryPointerDown(window: Window): Event {
  const event = new window.Event("pointerdown", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "button", { value: 0 });
  return event;
}

export function doubleClick(window: Window): MouseEvent {
  return new window.MouseEvent("dblclick", { bubbles: true, cancelable: true });
}

export function slotKeys(container: HTMLElement): Array<string | null> {
  return [...container.querySelectorAll<HTMLElement>(".terminal-slot")].map((slot) => slot.dataset.slotKey ?? null);
}

export function findTextButton(root: ParentNode, text: string): HTMLButtonElement {
  const button = [...root.querySelectorAll("button")].find((candidate) => candidate.textContent?.includes(text));
  assert.ok(button, `expected button containing "${text}"`);
  return button;
}

export function findAriaButton(root: ParentNode, label: string): HTMLButtonElement {
  const button = [...root.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.getAttribute("aria-label") === label);
  assert.ok(button, `expected button labelled "${label}"`);
  return button;
}

export async function openSessionFilters(mounted: Awaited<ReturnType<typeof installDom>>): Promise<void> {
  await act(async () => {
    const trigger = mounted.container.querySelector<HTMLButtonElement>(".session-filters-trigger");
    if (trigger) trigger.click();
    else assert.ok(mounted.container.querySelector(".session-filter-inline"), "desktop filters are already expanded");
    await flushPromises();
  });
}

export async function chooseHarness(mounted: Awaited<ReturnType<typeof installDom>>, id: string): Promise<void> {
  await act(async () => {
    mounted.container.querySelector<HTMLInputElement>(`[data-filter-dimension="harnesses"] input[value="${id}"]`)!.click();
    await flushPromises();
  });
}

export async function setSessionFilter(mounted: Awaited<ReturnType<typeof installDom>>, label: string, value: string): Promise<void> {
  await act(async () => {
    const select = mounted.container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    select.value = value;
    select.dispatchEvent(new mounted.window.Event("change", { bubbles: true }));
    await flushPromises();
  });
}

export async function openRepairConfirmation(
  mounted: ReturnType<typeof installDom>,
  entrypoint: "menu" | "icon" = "menu",
): Promise<void> {
  await act(async () => {
    if (entrypoint === "icon") {
      const icon = mounted.container.querySelector<HTMLButtonElement>('.brand-title-mark-button');
      assert.ok(icon, "the app icon offers the repair confirmation shortcut");
      icon.click();
    } else {
      mounted.container.querySelector<HTMLElement>(".header-menu-trigger")!.click();
      await flushPromises();
      const repair = findTextButton(mounted.container.querySelector(".header-menu-dropdown")!, "Repair");
      assert.equal(repair.textContent?.trim(), "Repair");
      repair.click();
    }
    await flushPromises();
  });
}

export async function setVisibleHosts(mounted: Awaited<ReturnType<typeof installDom>>, visible: readonly string[]): Promise<void> {
  const inputs = [...mounted.container.querySelectorAll<HTMLInputElement>(".session-filter-host input")];
  for (const input of inputs) {
    const name = input.value;
    const shouldShow = name !== undefined && visible.includes(name);
    if (input.checked !== shouldShow) await act(async () => {
      input.click();
      await flushPromises();
    });
  }
  await act(async () => {
    const show = [...mounted.container.querySelectorAll<HTMLButtonElement>(".session-filter-panel-actions button")]
      .find(button => button.textContent === "Apply filters");
    assert.ok(show, "filter sheet offers a Show action");
    show.click();
    await flushPromises();
  });
}

export function historyPanelMockPlugin(options: { readonly originalAccountUnknown?: true } = {}): Plugin {
  const mockId = "\0dashboard-behavior-history-panel-mock";
  return {
    name: "dashboard-behavior-history-panel-mock",
    enforce: "pre",
    resolveId(source, importer) {
      return source.endsWith("HistoryPanel.tsx") && importer?.includes("/src/") ? mockId : null;
    },
    load(id) {
      if (id !== mockId) return null;
      // Stands in for the real panel's resume: hand a live session up, then
      // close, which is the order the panel itself uses. The flag mirrors the
      // panel's handoff for a resume whose original account is unknown.
      return `
        import { createElement } from "react";
        export function HistoryPanel(props) {
          return createElement("div", null,
          createElement("button", {
            type: "button",
            className: "history-resume-stub",
            "data-machines": props.machines.join(","),
            onClick: () => {
              void Promise.resolve(props.onResumed({ machine: "summit", id: "resumed-1"${options.originalAccountUnknown ? ", originalAccountUnknown: true" : ""} }));
              props.onClose();
            },
          }, "Resume from History"),
          createElement("button", { type: "button", "aria-label": "Close history", onClick: props.onClose }, "Close"));
        }
      `;
    },
  };
}

export async function extendedDashboard(ssr: ReturnType<typeof createUiSsrHarness>, extension: Record<string, unknown>) {
  const { Dashboard } = await ssr.loadModule<typeof import("../../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  const { UiExtensionsProvider, createUiExtensionRegistry } = await ssr.loadModule<typeof import("../../src/extensions.tsx")>("/src/extensions.tsx");
  const registry = createUiExtensionRegistry([{ id: "fixture", ...extension }]);
  return (props: Parameters<typeof Dashboard>[0]) => createElement(UiExtensionsProvider, { registry }, createElement(Dashboard, props));
}

// Every test file that uses this module registers it with `afterEach`.
export async function cleanUpDashboard(): Promise<void> {
  delete globalThis.__agentConsoleDashboardBehaviorApiMock;
  delete globalThis.__agentConsoleDashboardPollTask;
  delete globalThis.__agentConsoleTerminalKeys;
  while (cleanupStack.length > 0) {
    await cleanupStack.pop()?.();
  }
}
