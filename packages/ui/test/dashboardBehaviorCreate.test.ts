import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { createElement } from "react";
import { act } from "react";
import type { Plugin } from "vite";
import { assertActiveElement, assertNoElement } from "./support/domAssert.ts";
import type { CreateBody, Session, SessionsResponse } from "../src/types.ts";
import { makeSession } from "./support/fixtures.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import { createRequestTimeoutMs } from "../src/createLifecycle.ts";
import {
  asyncPollMockPlugin,
  cleanUpDashboard,
  cleanupStack,
  dashboardApiMockPlugin,
  deferred,
  findTextButton,
  flushPromises,
  installDom,
  metaKey,
  stagedPromptCreateDialogMockPlugin,
  terminalPaneMockPlugin,
  waitForCondition,
} from "./support/dashboardBehavior.ts";

afterEach(cleanUpDashboard);

// The browser deadline of a default (Codex) create, with or without a prompt.
function isCodexCreateDeadline(timeout: number | undefined): boolean {
  return timeout === createRequestTimeoutMs({ agent: "codex" })
    || timeout === createRequestTimeoutMs({ agent: "codex", prompt: "x" });
}

function queuedPromptCreateDialogMockPlugin(): Plugin {
  const mockId = "\0dashboard-behavior-queued-create-dialog-mock";
  return {
    name: "dashboard-behavior-queued-create-dialog-mock",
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
        const prompts = [
          "First retained prompt",
          "Second retained prompt",
          "Third retained prompt",
          "Fourth retained prompt",
          "Fifth retained prompt",
        ];
        let nextPrompt = 0;
        export function CreateDialog(props) {
          return createElement("button", {
            onClick: () => props.onCreate("summit", {
              agent: "codex",
              prompt: prompts[nextPrompt++] ?? "Unexpected prompt",
            }),
          }, "Create");
        }
      `;
    },
  };
}

test("Dashboard lists agy in New session only for a machine that reports agy_create", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [makeSession({ id: "one", machine: "summit", title: "Existing session" })],
      machines: [
        { name: "summit", ok: true, observed_at: "2026-07-18T00:00:00Z", capabilities: { agy_create: true } },
        { name: "mesa", ok: true, observed_at: "2026-07-18T00:00:00Z", capabilities: { history: true } },
      ],
    }),
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit", "mesa"],
      enabledMachines: ["summit", "mesa"],
      machineColors: {},
      defaultAutoResume: false,
      terminalRenderMode: "fit",
      terminalSelectedPaneRealtime: false,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });
  const click = async (element: Element | null | undefined) => {
    assert.ok(element);
    await act(async () => {
      element.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
      await flushPromises();
    });
  };
  const trigger = (label: string) => mounted.container.querySelector(`button[role="combobox"][aria-label^="${label}:"]`);
  const optionLabels = () => [...mounted.container.querySelectorAll('button[role="option"]')]
    .map((option) => option.getAttribute("aria-label") ?? "");
  await click(findTextButton(mounted.container, "New"));
  await click(trigger("Agent"));
  assert.deepEqual(optionLabels(), ["Claude", "Antigravity", "Codex"]);
  await click(trigger("Machine"));
  await click([...mounted.container.querySelectorAll('button[role="option"]')].find((option) => option.textContent?.trim() === "mesa"));
  await click(trigger("Agent"));
  assert.deepEqual(optionLabels(), ["Claude", "Codex"]);
});

test("an open New session form keeps the selected launch profile across a failed poll and creates with it", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), asyncPollMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  let offline = false;
  const creates: unknown[] = [];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [makeSession({ id: "one", machine: "summit", title: "Existing session" })],
      machines: [offline
        ? { name: "summit", ok: false, error: "offline" }
        : { name: "summit", ok: true, agent_profiles: [{ id: "work", label: "Work profile", agent: "claude" }] }],
    }),
    createSession: async (machine: string, body: unknown) => {
      creates.push({ machine, body });
      return { ok: false, error: "create refused" };
    },
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["summit"], enabledMachines: ["summit"], machineColors: {}, defaultAutoResume: false,
      terminalRenderMode: "fit", terminalSelectedPaneRealtime: false, onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
    }));
    await flushPromises();
  });
  const click = async (element: Element | null | undefined) => {
    assert.ok(element);
    await act(async () => {
      element.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
      await flushPromises();
    });
  };
  const agent = () => mounted.container.querySelector('button[role="combobox"][aria-label^="Agent:"]');
  await click(findTextButton(mounted.container, "New"));
  await click(agent());
  await click([...mounted.container.querySelectorAll('button[role="option"]')].find(option => option.textContent?.trim() === "Work profile"));
  assert.equal(agent()?.getAttribute("aria-label"), "Agent: Work profile");
  offline = true;
  await act(async () => { await globalThis.__agentConsoleDashboardPollTask?.(); await flushPromises(); });
  assert.match(mounted.container.textContent ?? "", /summit.*offline/s, "the failed poll reached the dashboard");
  assert.equal(agent()?.getAttribute("aria-label"), "Agent: Work profile");
  await click(findTextButton(mounted.container, "Create"));
  assert.deepEqual(creates, [{ machine: "summit", body: { agent: "claude", agent_profile: "work" } }]);
});

test("Dashboard reads the modes again each time New session opens, and a refused mode stays in the form", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  let reads = 0;
  let preset: "terminal" | "structured" = "terminal";
  const creates: unknown[] = [];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => {
      reads += 1;
      return {
        ok: true, sessions: [makeSession({ id: "one", machine: "summit", title: "Existing session" })],
        machines: [{ name: "summit", ok: true, observed_at: `2026-07-18T00:00:${String(reads).padStart(2, "0")}Z`, capabilities: { session_modes: {
          claude: { default: preset, modes: [{ id: "terminal", supported: true }, { id: "structured", supported: true }] },
        } } }],
      };
    },
    createSession: async (_machine: string, body: unknown) => {
      creates.push(body);
      return { ok: false, error: "This machine does not offer structured sessions.", errorCode: "session-mode-unsupported" };
    },
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true, machines: ["summit"], enabledMachines: ["summit"], machineColors: {}, defaultAutoResume: false,
      terminalRenderMode: "fit", terminalSelectedPaneRealtime: false, onDebug: () => {}, onUsage: () => {}, onSettings: () => {},
    }));
    await flushPromises();
  });
  const click = async (element: Element) => act(async () => {
    element.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  const selected = () => mounted.container.querySelector('[aria-label="Runs as"] [aria-checked="true"]')?.textContent;
  let before = reads;
  await click(findTextButton(mounted.container, "New"));
  assert.equal(reads, before + 1, "one read for the first open");
  assert.equal(selected(), "Terminal");
  await click(findTextButton(mounted.container, "Cancel"));
  preset = "structured";
  before = reads;
  await click(findTextButton(mounted.container, "New"));
  assert.equal(reads, before + 1, "one read for the second open");
  assert.equal(selected(), "Structured", "the changed default is shown");
  await click(findTextButton(mounted.container, "Create"));
  assert.deepEqual(creates, [{ agent: "claude", session_mode: "structured" }], "one create, no retry with the other mode");
  assert.match(mounted.container.querySelector('[role="dialog"] .err')?.textContent ?? "", /does not offer structured sessions/);
  assert.equal(selected(), "Structured");
});

test("Dashboard Copy feeds Resume by ID with the selected managed profile", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
  cleanupStack.push(ssr.close);
  const clipboardWrites: string[] = [];
  const webClipboardWrites: string[] = [];
  Object.defineProperty(mounted.window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: {
      invoke: async (command: string, args: { text?: string }) => {
        assert.equal(command, "write_macos_clipboard_text");
        assert.equal(typeof args.text, "string");
        clipboardWrites.push(args.text!);
      },
    },
  });
  Object.defineProperty(mounted.window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (value: string) => {
        webClipboardWrites.push(value);
      },
    },
  });
  const profiled = makeSession({
    id: "managed-profile",
    machine: "summit",
    title: "Profiled session",
    agent: "claude",
    agent_profile: "custom-claude",
    status: "stopped",
    resumable: true,
    provider_resume: {
      provider: "claude",
      session_id: "profile-provider-id",
    },
  });
  let submitted: { machine: string; body: CreateBody } | undefined;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => ({
      ok: true,
      sessions: [profiled],
      machines: [{
        name: "summit",
        ok: true,
        observed_at: "2026-07-18T00:00:00Z",
        capabilities: {
          profile_resume_import: true,
          managed_resume_command: false,
          resume_blocked_reason: true,
        },
        agent_profiles: [{
          id: "custom-claude",
          label: "Custom Claude",
          agent: "claude",
          provider_resume_import_supported: true,
        }],
      }],
    }),
    createSession: async (machine, body) => {
      submitted = { machine, body };
      return {
        ok: true,
        id: "imported-profile",
        session: makeSession({
          id: "imported-profile",
          machine,
          agent: "claude",
          agent_profile: "custom-claude",
        }),
      };
    },
  };

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit"],
      enabledMachines: ["summit"],
      machineColors: {},
      defaultAutoResume: false,
      terminalRenderMode: "fit",
      terminalSelectedPaneRealtime: false,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });

  const copy = mounted.container.querySelector<HTMLButtonElement>(
    '[aria-label="Copy provider session ID for Profiled session"]',
  );
  assert.ok(copy, "the rendered session must expose its provider-id copy action");
  await act(async () => {
    copy.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.deepEqual(clipboardWrites, [], "opening the copy menu must not write");
  const copyChoice = [...mounted.window.document.body.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Copy session actions"] [role="menuitem"]')]
    .find((button) => button.textContent?.includes("Copy provider session ID"));
  assert.ok(copyChoice);
  assert.equal(copyChoice.querySelector("code")?.textContent, "profile-provider-id");
  await act(async () => {
    copyChoice.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.deepEqual(clipboardWrites, ["profile-provider-id"]);
  assert.deepEqual(webClipboardWrites, [], "desktop copy uses the native clipboard writer");
  assert.match(mounted.window.document.body.querySelector(".session-copy-feedback")?.textContent ?? "", /Copied provider session ID/);

  await act(async () => {
    findTextButton(mounted.container, "New")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  const resumeMode = [...mounted.container.querySelectorAll<HTMLButtonElement>('button[role="radio"]')]
    .find((button) => button.textContent?.trim() === "Resume by ID");
  assert.ok(resumeMode);
  await act(async () => {
    resumeMode.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });

  const agentSelect = mounted.container.querySelector<HTMLButtonElement>(
    'button[role="combobox"][aria-label^="Agent:"]',
  );
  assert.ok(agentSelect);
  await act(async () => {
    agentSelect.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  const profileOption = [...mounted.container.querySelectorAll<HTMLButtonElement>('button[role="option"]')]
    .find((option) => option.textContent?.trim() === "Custom Claude");
  assert.ok(profileOption);
  await act(async () => {
    profileOption.dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });

  const resumeInput = mounted.container.querySelector<HTMLInputElement>(
    'input[placeholder="Session ID or pasted resume command"]',
  );
  assert.ok(resumeInput);
  await act(async () => {
    const paste = new mounted.window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: {
        getData: (type: string) => type === "text" ? clipboardWrites[0] ?? "" : "",
      },
    });
    resumeInput.dispatchEvent(paste);
    await flushPromises();
  });

  await act(async () => {
    findTextButton(mounted.container, "Create")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  assert.deepEqual(submitted, {
    machine: "summit",
    body: {
      agent: "claude",
      agent_profile: "custom-claude",
      provider_resume_id: "profile-provider-id",
    },
  });
});

test("Dashboard creates blank, enables default auto-resume, then submits a nonblank prompt", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const calls: string[] = [];
  const promptSubmission = deferred<{ readonly ok: boolean }>();
  let created = false;
  const session = makeSession({
    id: "created-auto",
    machine: "summit",
    agent: "codex",
    status: "running",
    auto_resume_control_available: true,
    auto_resume: {
      schema_version: "agent-session.auto-resume.v1",
      supported: true,
      enabled: true,
      state: "enabled",
    },
    codex_account: {
      schema_version: "agent-session.codex-account.v1",
      supported: true,
      state: "bound",
      selected_account: "account-a",
      effective_account: "account-a",
      selection_source: "default_at_launch",
      revision: 1,
      applied_runtime_id: "created-auto-incarnation",
    },
  });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async (_machine, body) => {
      calls.push(`create ${body.prompt ?? ""}`);
      created = true;
      return { ok: true, id: session.id, session };
    },
    listSessions: async () => ({
      ok: true,
      sessions: created ? [session] : [],
      machines: [{ name: "summit", ok: true }],
    }),
    setSessionAutoResume: async (machine, id, enabled, _signal, recoveryPolicy) => {
      calls.push(`auto-resume ${machine}/${id} ${enabled} ${recoveryPolicy ?? "default"}`);
      return { ok: true };
    },
    sendSessionInput: async () => {
      calls.push("unsafe-terminal-send");
      return { ok: true };
    },
    submitSessionPrompt: async (machine, id, body) => {
      calls.push(`structured ${machine}/${id} ${body.text}`);
      return promptSubmission.promise;
    },
  };

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit"],
      enabledMachines: ["summit"],
      machineColors: {},
      defaultAutoResume: true,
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

  assert.deepEqual(calls, [
    "create ",
    "auto-resume summit/created-auto true next_account_then_resume",
    "structured summit/created-auto Inspect startup ordering",
  ]);
  assert.equal(
    mounted.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Initial prompt"]')?.value,
    "Inspect startup ordering",
  );
  await act(async () => {
    promptSubmission.resolve({ ok: true });
    await flushPromises();
  });
  await waitForCondition(
    () => !mounted.container.querySelector('textarea[aria-label="Initial prompt"]'),
    "the successful initial prompt to clear",
  );
  assertNoElement(mounted.container, 'textarea[aria-label="Initial prompt"]');
});

test("Dashboard turns a create-time startup failure into one durable session without downstream mutations", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const calls: string[] = [];
  const startup = {
    schema_version: "agent-session.startup.v1",
    state: "failed",
    stage: "runtime",
    started_at: "2026-07-14T10:00:00Z",
    failure_code: "agent-binary-unavailable",
    message: "The selected agent CLI could not be started.",
    occurred_at: "2026-07-14T10:00:01Z",
    retry_safe: false,
  } as const;
  const session = makeSession({
    id: "created-failed",
    machine: "summit",
    status: "stopped",
    startup,
  });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      calls.push("create");
      return { ok: true, id: session.id, startup };
    },
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{ name: "summit", ok: true }],
    }),
    setSessionAutoResume: async () => {
      calls.push("auto-resume");
      return { ok: true };
    },
    sendSessionInput: async () => {
      calls.push("submit");
      return { ok: true };
    },
    updateSessionTitle: async () => {
      calls.push("title");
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
      defaultAutoResume: true,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "New").click();
    await flushPromises();
    findTextButton(mounted.container, "Create").click();
    await flushPromises();
  });

  assert.deepEqual(calls, ["create"]);
  assert.match(mounted.container.textContent ?? "", /Session failed to start/);
  assert.match(mounted.container.textContent ?? "", /default auto-resume and the initial prompt were not submitted/i);
  assert.equal(
    mounted.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Unsubmitted initial prompt"]')?.value,
    "Inspect startup ordering",
  );
});

test("Dashboard submits multiline initialization through the structured route", async () => {
  const prompt = "Inspect first line\nthen second line";
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin(prompt),
  ]);
  cleanupStack.push(ssr.close);
  const calls: string[] = [];
  const submission = deferred<{ readonly ok: boolean }>();
  let created = false;
  const session = makeSession({
    id: "created-structured",
    machine: "summit",
    agent: "codex",
    status: "running",
    title: "New Codex session",
    title_revision: 0,
    session_incarnation: "created-structured-incarnation",
  });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async (_machine, body) => {
      calls.push(`create ${body.prompt ?? ""}`);
      created = true;
      return { ok: true, id: session.id, session };
    },
    listSessions: async () => ({
      ok: true,
      sessions: created ? [session] : [],
      machines: [{ name: "summit", ok: true }],
    }),
    sendSessionInput: async () => {
      calls.push("unsafe-terminal-send");
      return { ok: true };
    },
    submitSessionPrompt: async (machine, id, body) => {
      calls.push(`structured ${machine}/${id} ${body.text}`);
      return submission.promise;
    },
    updateSessionTitle: async () => {
      calls.push("title");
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
      defaultAutoResume: false,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "New").click();
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Create").click();
    await flushPromises();
  });

  assert.deepEqual(calls, ["create ", `structured summit/created-structured ${prompt}`]);
  assert.equal(calls.includes("unsafe-terminal-send"), false);

  await act(async () => {
    submission.resolve({ ok: true });
    await flushPromises();
  });
  assert.deepEqual(calls, [
    "create ",
    `structured summit/created-structured ${prompt}`,
  ]);
  assertNoElement(mounted.container, ".create-prompt-recovery");
});

test("Dashboard retains multiline initialization when the structured endpoint is unavailable", async () => {
  const prompt = "Inspect first line\nthen second line";
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin(prompt),
  ]);
  cleanupStack.push(ssr.close);
  const calls: string[] = [];
  const session = makeSession({ id: "created-old-daemon", machine: "summit", agent: "codex", status: "running" });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => ({ ok: true, id: session.id, session }),
    listSessions: async () => ({ ok: true, sessions: [session], machines: [{ name: "summit", ok: true }] }),
    sendSessionInput: async () => {
      calls.push("unsafe-terminal-send");
      return { ok: true };
    },
    submitSessionPrompt: async () => {
      calls.push("structured");
      return { ok: false, error: "daemon status 404" };
    },
    updateSessionTitle: async () => {
      calls.push("title");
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
      defaultAutoResume: false,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "New").click();
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Create").click();
    await flushPromises();
  });
  await waitForCondition(
    () => calls.includes("structured"),
    "the fenced prompt rejection",
  );

  assert.deepEqual(calls, ["structured"]);
  assert.equal(
    mounted.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Unsubmitted initial prompt"]')?.value,
    prompt,
  );
  assert.match(mounted.container.textContent ?? "", /daemon status 404/i);
});

test("Dashboard isolates a shortcut-opened busy create modal from the focused terminal", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  globalThis.__agentConsoleTerminalKeys = [];
  const autoResumeInitialization = deferred<{ readonly ok: boolean }>();
  const existingSession = makeSession({ id: "existing", machine: "summit", agent: "codex", status: "running" });
  const createdSession = makeSession({ id: "created-isolated", machine: "summit", agent: "codex", status: "running" });
  let created = false;
  let sendCalls = 0;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      created = true;
      return { ok: true, id: createdSession.id, session: createdSession };
    },
    listSessions: async () => ({
      ok: true,
      sessions: created ? [existingSession, createdSession] : [existingSession],
      machines: [{ name: "summit", ok: true }],
    }),
    setSessionAutoResume: async () => autoResumeInitialization.promise,
    sendSessionInput: async () => {
      sendCalls += 1;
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
      defaultAutoResume: true,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });

  const terminalInput = mounted.container.querySelector<HTMLTextAreaElement>(".terminal-input");
  assert.ok(terminalInput);
  terminalInput.focus();
  assertActiveElement(mounted.window, terminalInput);
  await act(async () => {
    terminalInput.dispatchEvent(metaKey(mounted.window, "t"));
    await flushPromises();
  });

  const dialog = mounted.container.querySelector<HTMLElement>('[role="dialog"]');
  const promptInput = dialog?.querySelector<HTMLTextAreaElement>("textarea");
  assert.ok(dialog);
  assert.ok(promptInput);
  assert.equal(dialog.contains(mounted.window.document.activeElement), true);
  assertActiveElement(mounted.window, dialog);
  await act(async () => {
    dialog.dispatchEvent(new mounted.window.KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    }));
    await flushPromises();
  });
  assertActiveElement(mounted.window, findTextButton(dialog, "Create"));
  dialog.focus();
  await act(async () => {
    findTextButton(dialog, "Create").click();
    await flushPromises();
  });
  await waitForCondition(
    () => promptInput.disabled,
    "the create modal to enter its busy state",
  );

  assert.equal(sendCalls, 0);
  assert.equal(promptInput.disabled, true);
  assert.equal(
    [...dialog.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement>(
      "input, select, textarea, button",
    )].every((control) => control.disabled),
    true,
  );
  assert.equal(mounted.container.querySelector(".session-workspace")?.hasAttribute("inert"), true);
  assert.equal(dialog.contains(mounted.window.document.activeElement), true);
  const valueSetter = Object.getOwnPropertyDescriptor(
    mounted.window.HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  assert.ok(valueSetter);
  await act(async () => {
    valueSetter.call(promptInput, "Edited while busy");
    promptInput.dispatchEvent(new mounted.window.Event("input", { bubbles: true, cancelable: true }));
    mounted.window.document.activeElement?.dispatchEvent(
      new mounted.window.KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true }),
    );
    mounted.window.dispatchEvent(new mounted.window.Event("resize"));
    await flushPromises();
  });
  assert.equal(promptInput.value, "");
  assert.deepEqual(globalThis.__agentConsoleTerminalKeys, []);

  await act(async () => {
    autoResumeInitialization.resolve({ ok: true });
    await flushPromises();
  });
});

test("Dashboard recovers a failed authoritative prompt", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const calls: string[] = [];
  let created = false;
  const session = makeSession({
    id: "created-send-failed",
    machine: "summit",
    agent: "codex",
    status: "running",
  });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      calls.push("create");
      created = true;
      return { ok: true, id: session.id, session };
    },
    listSessions: async () => ({
      ok: true,
      sessions: created ? [session] : [],
      machines: [{ name: "summit", ok: true }],
    }),
    sendSessionInput: async () => {
      calls.push("unsafe-terminal-send");
      return { ok: true };
    },
    submitSessionPrompt: async () => {
      calls.push("structured");
      return { ok: false, error: "send failed" };
    },
    updateSessionTitle: async () => {
      calls.push("title");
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
      defaultAutoResume: false,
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
    () => calls.includes("structured"),
    "the failed fenced prompt submission",
  );

  assert.deepEqual(calls, ["create", "structured"]);
  assert.match(mounted.container.textContent ?? "", /send failed/i);
  assert.equal(
    mounted.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Unsubmitted initial prompt"]')?.value,
    "Inspect startup ordering",
  );
});

test("Dashboard keeps multiple prompt recoveries independently copyable and dismissible", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    queuedPromptCreateDialogMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const clipboardWrites: string[] = [];
  Object.defineProperty(mounted.window.navigator, "clipboard", {
    value: { writeText: async (value: string) => { clipboardWrites.push(value); } },
    configurable: true,
  });
  const sessions: Session[] = [];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      const id = `created-failed-${sessions.length + 1}`;
      const session = makeSession({ id, machine: "summit", agent: "codex", status: "running",
        session_incarnation: `incarnation-${id}` });
      sessions.push(session);
      return { ok: true, id, session };
    },
    listSessions: async () => ({
      ok: true,
      sessions,
      machines: [{ name: "summit", ok: true }],
    }),
    submitSessionPrompt: async (_machine, id) => id === "created-failed-1"
      ? { ok: false, code: "structured-prompt-unavailable", error: "Codex can't accept prompts from Salon right now. Use the terminal to send this prompt." }
      : { ok: false, error: "send failed" },
  };

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit"],
      enabledMachines: ["summit"],
      machineColors: {},
      defaultAutoResume: false,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await act(async () => {
      findTextButton(mounted.container, "New")
        .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
      await flushPromises();
      findTextButton(mounted.container, "Create")
        .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
      await flushPromises();
    });
    await waitForCondition(
      () => mounted.container.querySelectorAll(".create-prompt-recovery").length === attempt + 1,
      `prompt recovery ${attempt + 1}`,
    );
  }

  let recoveries = [...mounted.container.querySelectorAll<HTMLElement>(".create-prompt-recovery")];
  assert.deepEqual(
    recoveries.map((entry) => entry.querySelector<HTMLTextAreaElement>("textarea")?.value),
    ["First retained prompt", "Second retained prompt"],
  );
  assert.match(recoveries[0]!.textContent ?? "", /summit \/ created-failed-1/);
  assert.match(recoveries[1]!.textContent ?? "", /summit \/ created-failed-2/);
  assert.match(recoveries[0]!.textContent ?? "", /Codex can't accept prompts from Salon right now/);
  assert.doesNotMatch(recoveries[1]!.textContent ?? "", /Codex can't accept prompts from Salon right now/);

  await act(async () => {
    findTextButton(recoveries[0]!, "Copy prompt").click();
    findTextButton(recoveries[1]!, "Copy prompt").click();
    await flushPromises();
  });
  assert.deepEqual(clipboardWrites, ["First retained prompt", "Second retained prompt"]);

  await act(async () => {
    findTextButton(recoveries[0]!, "Dismiss").click();
    await flushPromises();
  });
  recoveries = [...mounted.container.querySelectorAll<HTMLElement>(".create-prompt-recovery")];
  assert.deepEqual(
    recoveries.map((entry) => entry.querySelector<HTMLTextAreaElement>("textarea")?.value),
    ["Second retained prompt"],
  );
});

test("Dashboard bounds retained prompt recovery and re-enables create after dismissal", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    queuedPromptCreateDialogMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const sessions: Session[] = [];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      const id = `created-cap-${sessions.length + 1}`;
      sessions.push(makeSession({ id, machine: "summit", agent: "codex", status: "running" }));
      return { ok: true, id };
    },
    listSessions: async () => ({
      ok: true,
      sessions,
      machines: [{ name: "summit", ok: true }],
    }),
    submitSessionPrompt: async () => ({ ok: false, error: "send failed" }),
  };

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit"],
      enabledMachines: ["summit"],
      machineColors: {},
      defaultAutoResume: false,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });

  for (let attempt = 0; attempt < 4; attempt += 1) {
    await act(async () => {
      findTextButton(mounted.container, "New").click();
      await flushPromises();
      findTextButton(mounted.container, "Create").click();
      await flushPromises();
    });
    await waitForCondition(
      () => mounted.container.querySelectorAll(".create-prompt-recovery").length === attempt + 1,
      `bounded prompt recovery ${attempt + 1}`,
    );
  }

  assert.equal(mounted.container.querySelectorAll(".create-prompt-recovery").length, 4);
  const newButton = [...mounted.container.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.getAttribute("aria-label") === "New session");
  assert.ok(newButton);
  assert.equal(newButton.hasAttribute("disabled"), true);
  assert.match(mounted.container.textContent ?? "", /dismiss a retained prompt/i);

  await act(async () => {
    findTextButton(mounted.container, "Dismiss").click();
    await flushPromises();
  });
  assert.equal(newButton.hasAttribute("disabled"), false);
});

test("Dashboard bounds an unknown auto-resume outcome, retains the prompt, and unlocks create", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const nativeSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => (
    nativeSetTimeout(handler, timeout === 15_000 ? 5 : timeout, ...args)
  )) as typeof globalThis.setTimeout;
  cleanupStack.push(() => { globalThis.setTimeout = nativeSetTimeout; });
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const session = makeSession({ id: "created-timeout", machine: "summit", agent: "codex", status: "running" });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => ({ ok: true, id: session.id, session }),
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{ name: "summit", ok: true }],
    }),
    setSessionAutoResume: async () => new Promise(() => {}),
  };

  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, {
      active: true,
      machines: ["summit"],
      enabledMachines: ["summit"],
      machineColors: {},
      defaultAutoResume: true,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "New").click();
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Create").click();
    await flushPromises();
  });
  await waitForCondition(
    () => /outcome is unknown/i.test(mounted.container.textContent ?? ""),
    "the bounded auto-resume timeout",
  );

  assert.match(mounted.container.textContent ?? "", /outcome is unknown/i);
  assert.equal(
    mounted.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Unsubmitted initial prompt"]')?.value,
    "Inspect startup ordering",
  );
  assert.equal(findTextButton(mounted.container, "New").hasAttribute("disabled"), false);
});

test("Dashboard retains an unknown creation prompt, blocks retry, and performs no downstream mutations", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const nativeSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => (
    nativeSetTimeout(handler, isCodexCreateDeadline(timeout) ? 5 : timeout, ...args)
  )) as typeof globalThis.setTimeout;
  cleanupStack.push(() => { globalThis.setTimeout = nativeSetTimeout; });
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const calls: string[] = [];
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      calls.push("create");
      return new Promise(() => {});
    },
    setSessionAutoResume: async () => {
      calls.push("auto-resume");
      return { ok: true };
    },
    sendSessionInput: async () => {
      calls.push("submit");
      return { ok: true };
    },
    updateSessionTitle: async () => {
      calls.push("title");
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
      defaultAutoResume: true,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "New").click();
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Create").click();
    await flushPromises();
  });
  await waitForCondition(
    () => /session creation timed out/i.test(mounted.container.textContent ?? ""),
    "the bounded creation timeout",
  );

  assert.deepEqual(calls, ["create"]);
  assert.match(mounted.container.textContent ?? "", /session creation timed out/i);
  assert.match(mounted.container.textContent ?? "", /creation may have completed without this prompt/i);
  assert.equal(
    mounted.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Unsubmitted initial prompt"]')?.value,
    "Inspect startup ordering",
  );
  const newButton = findTextButton(mounted.container, "New");
  assert.equal(newButton.hasAttribute("disabled"), true);
  await act(async () => {
    findTextButton(mounted.container, "Dismiss").click();
    await flushPromises();
  });
  assert.equal(newButton.hasAttribute("disabled"), false);
  assert.deepEqual(calls, ["create"]);
});

test("Dashboard unlocks a new session after a post-incident refresh and explicit acknowledgement", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const nativeSetTimeout = globalThis.setTimeout;
  const heldPollTimers = new Set<ReturnType<typeof setTimeout>>();
  let nextPoll: (() => void) | null = null;
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (timeout === 4_000 && typeof handler === "function") {
      // Drive the poll explicitly: elapsed wall time must not reconcile the
      // incident while this test is checking the stale response.
      const timer = nativeSetTimeout(() => {}, 60_000);
      heldPollTimers.add(timer);
      nextPoll = () => {
        clearTimeout(timer);
        heldPollTimers.delete(timer);
        handler(...args);
      };
      return timer;
    }
    return nativeSetTimeout(handler, isCodexCreateDeadline(timeout) ? 200 : timeout, ...args);
  }) as typeof globalThis.setTimeout;
  cleanupStack.push(() => {
    for (const timer of heldPollTimers) clearTimeout(timer);
    globalThis.setTimeout = nativeSetTimeout;
  });
  const runNextPoll = async () => {
    await waitForCondition(() => nextPoll !== null, "the scheduled session poll");
    await act(async () => {
      const poll = nextPoll;
      nextPoll = null;
      assert.ok(poll);
      poll();
      await flushPromises();
    });
  };
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const calls: string[] = [];
  const reachable: SessionsResponse = { ok: true, sessions: [], machines: [{ name: "summit", ok: true }] };
  let createStarted = false;
  let incidentRetained = false;
  let listsAfterIncident = 0;
  // The first read issued while the create is pending is held until after the
  // incident is retained: it answers, but it was issued before the failure.
  const preIncidentRead = deferred<SessionsResponse>();
  let preIncidentReadIssued = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    listSessions: async () => {
      if (createStarted && !incidentRetained && !preIncidentReadIssued) {
        preIncidentReadIssued = true;
        return preIncidentRead.promise;
      }
      if (incidentRetained) listsAfterIncident += 1;
      return reachable;
    },
    resetSessionPollRequests: () => {
      calls.push("reset-poll");
      incidentRetained = true;
    },
    createSession: async () => {
      calls.push("create");
      createStarted = true;
      return new Promise(() => {});
    },
    setSessionAutoResume: async () => {
      calls.push("auto-resume");
      return { ok: true };
    },
    sendSessionInput: async () => {
      calls.push("submit");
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
      defaultAutoResume: false,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "New").click();
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Create").click();
    await flushPromises();
  });
  await runNextPoll();
  await waitForCondition(
    () => /creation may have completed without this prompt/i.test(mounted.container.textContent ?? ""),
    "the retained unknown-create incident",
  );
  const newButton = findTextButton(mounted.container, "New");
  assert.equal(newButton.hasAttribute("disabled"), true);
  assert.equal(preIncidentReadIssued, true);
  assert.equal(findTextButton(mounted.container, "Allow new session").hasAttribute("disabled"), true);

  // An answer to a read issued before the failure cannot reconcile the incident.
  await act(async () => {
    listsAfterIncident = 0;
    preIncidentRead.resolve(reachable);
    await flushPromises();
  });
  assert.equal(listsAfterIncident, 0);
  assert.equal(findTextButton(mounted.container, "Allow new session").hasAttribute("disabled"), true);

  // The next regular poll is issued after the incident and answers for the machine.
  await runNextPoll();
  await waitForCondition(
    () => !findTextButton(mounted.container, "Allow new session").hasAttribute("disabled"),
    "the post-incident poll",
  );
  assert.ok(listsAfterIncident >= 1);
  assert.match(mounted.container.textContent ?? "", /session list has been refreshed/i);

  await act(async () => {
    findTextButton(mounted.container, "Allow new session").click();
    await flushPromises();
  });
  assert.equal(findTextButton(mounted.container, "New").hasAttribute("disabled"), false);
  // The incident and its prompt remain visible and dismissible.
  assert.equal(
    mounted.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Unsubmitted initial prompt"]')?.value,
    "Inspect startup ordering",
  );
  assert.match(mounted.container.textContent ?? "", /creation may have completed without this prompt/i);
  assert.ok(findTextButton(mounted.container, "Dismiss"));
  assert.equal(mounted.container.textContent?.includes("Allow new session"), false);
  assert.deepEqual(calls, ["create", "reset-poll"]);
});

test("Dashboard retains an authoritative prompt with unknown send outcome", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const nativeSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => (
    nativeSetTimeout(handler, timeout === 15_000 ? 5 : timeout, ...args)
  )) as typeof globalThis.setTimeout;
  cleanupStack.push(() => { globalThis.setTimeout = nativeSetTimeout; });
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const calls: string[] = [];
  const session = makeSession({ id: "created-send-timeout", machine: "summit", agent: "codex", status: "running" });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      calls.push("create");
      return { ok: true, id: session.id, session };
    },
    listSessions: async () => ({
      ok: true,
      sessions: [session],
      machines: [{ name: "summit", ok: true }],
    }),
    sendSessionInput: async () => {
      calls.push("unsafe-terminal-send");
      return { ok: true };
    },
    submitSessionPrompt: async () => {
      calls.push("structured");
      return new Promise(() => {});
    },
    updateSessionTitle: async () => {
      calls.push("title");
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
      defaultAutoResume: false,
      onDebug: () => {},
      onUsage: () => {},
      onSettings: () => {},
    }));
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "New").click();
    await flushPromises();
  });
  await act(async () => {
    findTextButton(mounted.container, "Create").click();
    await flushPromises();
  });
  await waitForCondition(
    () => /submission outcome is unknown/i.test(mounted.container.textContent ?? ""),
    "the bounded provider submission timeout",
  );

  assert.deepEqual(calls, ["create", "structured"]);
  assert.match(mounted.container.textContent ?? "", /submission outcome is unknown/i);
  const recovery = mounted.container.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Unsubmitted initial prompt"]',
  );
  assert.equal(recovery?.value, "Inspect startup ordering");
  assert.match(
    recovery?.closest(".create-prompt-recovery")?.textContent ?? "",
    /may have been submitted.*summit \/ created-send-timeout/is,
  );
  assert.equal(findTextButton(mounted.container, "New").hasAttribute("disabled"), false);
});

test("Dashboard refuses to initialize a no-id created session from an uncorrelated list result", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const submitCreate = () => {
    const dialog = mounted.container.querySelector('textarea[aria-label="Initial prompt"]')?.parentElement;
    assert.ok(dialog, "the create dialog is open");
    findTextButton(dialog, "Create").click();
  };
  const calls: string[] = [];
  let created = false;
  let createAttempts = 0;
  const session = makeSession({ id: "resolved-auto", machine: "summit", agent: "claude", status: "running" });
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      calls.push("create");
      createAttempts += 1;
      if (createAttempts === 2) {
        return { ok: false, error: "replacement create failed" };
      }
      created = true;
      return createAttempts === 1 ? { ok: true } : { ok: true, id: session.id };
    },
    listSessions: async () => ({
      ok: true,
      sessions: created ? [session] : [],
      machines: [{ name: "summit", ok: true }],
    }),
    putLayoutOrder: async (order) => {
      calls.push("layout");
      return { order, revision: 1, reachable: true, conflict: false };
    },
    updateSessionTitle: async () => {
      calls.push("title");
      return { ok: true };
    },
    setSessionAutoResume: async (machine, id, enabled) => {
      calls.push(`auto-resume ${machine}/${id} ${enabled}`);
      return { ok: true };
    },
    sendSessionInput: async (machine, id) => {
      calls.push(`submit ${machine}/${id}`);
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
      defaultAutoResume: true,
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
    submitCreate();
    await flushPromises();
  });
  await waitForCondition(
    () => /created session identity was not confirmed/i.test(mounted.container.textContent ?? ""),
    "the uncorrelated create result to fail closed",
  );

  assert.deepEqual(calls, ["create"]);
  assert.match(mounted.container.textContent ?? "", /created session identity was not confirmed/i);
  assert.match(mounted.container.textContent ?? "", /initial prompt was not submitted/i);
  const recovery = mounted.container.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Unsubmitted initial prompt"]',
  );
  assert.equal(recovery?.value, "Inspect startup ordering");

  await act(async () => {
    findTextButton(mounted.container, "New")
      .dispatchEvent(new mounted.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
  });
  await act(async () => {
    submitCreate();
    await flushPromises();
  });

  assert.deepEqual(calls, ["create", "create"]);
  assert.equal(
    mounted.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Unsubmitted initial prompt"]')?.value,
    "Inspect startup ordering",
  );

  await act(async () => {
    submitCreate();
    await flushPromises();
  });
  await waitForCondition(
    () => mounted.container.querySelectorAll(".create-prompt-recovery").length === 2,
    "the second unfenced prompt recovery",
  );
  assert.equal(
    mounted.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Unsubmitted initial prompt"]')?.value,
    "Inspect startup ordering",
  );
});

test("Dashboard surfaces an unsent staged prompt when no-id reconciliation fails", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([
    dashboardApiMockPlugin(),
    terminalPaneMockPlugin(),
    stagedPromptCreateDialogMockPlugin(),
  ]);
  cleanupStack.push(ssr.close);
  const calls: string[] = [];
  let created = false;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => {
      calls.push("create");
      created = true;
      return { ok: true };
    },
    listSessions: async () => {
      if (created) {
        throw new Error("list failed");
      }
      return { ok: true, sessions: [], machines: [{ name: "summit", ok: true }] };
    },
    setSessionAutoResume: async () => {
      calls.push("auto-resume");
      return { ok: true };
    },
    sendSessionInput: async () => {
      calls.push("submit");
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
      defaultAutoResume: true,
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
    () => /initial prompt was not submitted/i.test(mounted.container.textContent ?? ""),
    "the failed no-id reconciliation recovery",
  );

  assert.deepEqual(calls, ["create"]);
  assert.match(mounted.container.textContent ?? "", /initial prompt was not submitted/i);
});

test("Dashboard leaves the runtime refusal visible in the dialog while guarding an unknown creation", async () => {
  const mounted = installDom();
  cleanupStack.push(mounted.cleanup);
  const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin(), stagedPromptCreateDialogMockPlugin()]);
  cleanupStack.push(ssr.close);
  const refusal = "start-failed / startup-trust-required: Review folder trust before retrying.";
  let creates = 0;
  globalThis.__agentConsoleDashboardBehaviorApiMock = {
    createSession: async () => { creates++; return { ok: false, error: refusal, runtimeRefusal: refusal, outcomeUnknown: true }; },
  };
  const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
  await act(async () => {
    mounted.root.render(createElement(Dashboard, { active: true, machines: ["fixture"], enabledMachines: ["fixture"],
      machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} }));
    await flushPromises();
  });
  await act(async () => { findTextButton(mounted.container, "New").click(); await flushPromises(); });
  await act(async () => { findTextButton(mounted.container, "Create").click(); await flushPromises(); });
  assert.equal(creates, 1);
  assert.equal(mounted.container.querySelector('textarea[aria-label="Initial prompt"]') !== null, true);
  assert.equal(mounted.container.textContent?.includes(refusal), true);
  await act(async () => { findTextButton(mounted.container, "Create").click(); await flushPromises(); });
  assert.equal(creates, 1);
});

for (const outcomeUnknown of [false, true]) {
  test(`Dashboard closes a failed create and ${outcomeUnknown ? "keeps the unknown outcome warning" : "reopens without the error"}`, async () => {
    const mounted = installDom();
    cleanupStack.push(mounted.cleanup);
    const ssr = createUiSsrHarness([dashboardApiMockPlugin(), terminalPaneMockPlugin()]);
    cleanupStack.push(ssr.close);
    const error = "Review folder trust before retrying.";
    globalThis.__agentConsoleDashboardBehaviorApiMock = {
      createSession: async () => outcomeUnknown
        ? { ok: false, error, runtimeRefusal: error, outcomeUnknown: true }
        : { ok: false, error },
    };
    const { Dashboard } = await ssr.loadModule<typeof import("../src/Dashboard.tsx")>("/src/Dashboard.tsx");
    await act(async () => {
      mounted.root.render(createElement(Dashboard, { active: true, machines: ["summit"], enabledMachines: ["summit"],
        machineColors: {}, onDebug() {}, onUsage() {}, onSettings() {} }));
      await flushPromises();
    });
    const click = async (label: string) => {
      await act(async () => {
        findTextButton(mounted.container, label).click();
        await flushPromises();
      });
    };
    await click("New");
    await click("Create");
    assert.equal(mounted.container.querySelector(".modal .err")?.textContent, error);
    await click("Cancel");
    assert.equal(mounted.container.textContent?.includes(error), false);
    if (outcomeUnknown) {
      assert.match(mounted.container.textContent ?? "", /Check the session list for the unknown creation outcome/);
      assert.equal(findTextButton(mounted.container, "New").disabled, true);
    } else {
      await click("New");
      assert.equal(findTextButton(mounted.container, "Create").disabled, false);
      assert.equal(mounted.container.textContent?.includes(error), false, "reopened dialog still shows the previous error");
    }
  });
}
