import { strict as assert } from "node:assert";
import { after, test, type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import type { Plugin } from "vite";
import { createUiSsrHarness } from "./support/ssr.ts";
import { assertNoElement } from "./support/domAssert.ts";

// #1618: the Shell page names an assistant CLI running in the shell's tmux
// foreground and blocks every terminal input path until the user confirms that
// run. The page reads the real TerminalPane; only the shell status API and the
// xterm instance behind it are replaced, so typing, paste and the key bar all
// travel through the production input gate.

const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

const base = { schema_version: "agent-session.shell.v1", owner: "alice", status: "running", incarnation: "shell-one", tmux_name: "ac-shell-alice" };
const withForeground = (foreground_command: unknown) => ({ ...base, foreground_command });

interface ForegroundState {
  reads: unknown[][];
  fail: boolean;
  shell: unknown;
  sent: unknown[];
  creations: number;
  // Counters for the focus/blur methods the pane effects call on the terminal.
  focuses: number;
  blurs: number;
  deps: { sendTextFrame(text: string): void } | null;
  // When hold is set, the next read resolves with the shell captured at request
  // time only after release() runs, so a test can keep a read in flight.
  hold: boolean;
  release: (() => void) | null;
}

// One harness serves the whole file; each test supplies its own status mock,
// window and captured terminal dependencies through globalThis.
let harness: ReturnType<typeof createUiSsrHarness> | null = null;
let ShellPageModule: ComponentType<{ machines: string[]; onExit(): void }> | null = null;

async function loadShellPage(): Promise<ComponentType<{ machines: string[]; onExit(): void }>> {
  if (ShellPageModule) return ShellPageModule;
  const plugin: Plugin = { name: "shell-foreground-fixture", enforce: "pre", resolveId(source, importer) {
    if (source === "./api.ts" && importer?.endsWith("/src/ShellPage.tsx")) return "\0fg-api";
    if (source === "./terminalInstance.ts" && importer?.endsWith("/src/TerminalPane.tsx")) return "\0fg-terminal";
    return null;
  }, load(id) {
    if (id === "\0fg-api") return "export const readEmergencyShell = (...args) => globalThis.__fgRead(...args);";
    if (id === "\0fg-terminal") return `
      export const BASE_TERMINAL_FONT_SIZE = 14;
      export function createTerminalInstance(_host, deps) {
        const state = globalThis.__fgState;
        state.creations += 1;
        state.deps = deps;
        // The real instance wires term.paste through xterm's onData into
        // sendTextFrame; the stub keeps that seam for the paste path and the
        // focus/blur methods the pane effects call.
        deps.termRef.current = {
          paste: (text) => deps.sendTextFrame(text),
          focus: () => { state.focuses += 1; }, blur: () => { state.blurs += 1; },
        };
        deps.transportRef.current = {
          connect: async () => {}, wake: () => {}, dispose: () => {}, sendResize: () => {}, currentWebSocket: () => null,
          sendInput: (body) => { state.sent.push(body); return Promise.resolve(); },
        };
        deps.setStatus("open");
        return () => { deps.transportRef.current = null; deps.termRef.current = null; state.deps = null; };
      }`;
    return null;
  } };
  harness = createUiSsrHarness([plugin]);
  const loaded = await harness.loadModule<{ ShellPage: ComponentType<{ machines: string[]; onExit(): void }> }>("/src/ShellPage.tsx");
  ShellPageModule = loaded.ShellPage;
  return ShellPageModule;
}

interface ForegroundPage {
  readonly window: Window;
  readonly container: HTMLElement;
  readonly state: ForegroundState;
  warning(): HTMLElement | null;
  button(text: string): HTMLButtonElement | undefined;
  clickKeyBar(label: string): Promise<void>;
  paste(text: string): Promise<void>;
  type(text: string): Promise<void>;
  tick(ms: number): Promise<void>;
  setHidden(hidden: boolean): Promise<void>;
}

async function mountForegroundPage(t: TestContext, initialShell: unknown): Promise<ForegroundPage> {
  const ShellPage = await loadShellPage();
  const state: ForegroundState = { reads: [], fail: false, shell: initialShell, sent: [], creations: 0, focuses: 0, blurs: 0, deps: null, hold: false, release: null };
  Object.assign(globalThis, {
    __fgState: state,
    __fgRead: async (...args: unknown[]) => {
      state.reads.push(args);
      if (state.fail) throw new Error("network unreachable");
      if (state.hold) {
        // The response reflects the shell as it was when the request went out.
        const snapshot = state.shell;
        state.hold = false;
        await new Promise<void>((resolve) => { state.release = resolve; });
        return snapshot;
      }
      return state.shell;
    },
  });
  const window = new Window({ url: "http://localhost" });
  const keys = ["window", "document", "HTMLElement", "Element", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(ShellPage, { machines: ["a"], onExit() {} })));
  } catch (failure) {
    await act(async () => root.unmount()).catch(() => {});
    keys.forEach((key, index) => previous[index] ? Object.defineProperty(globalThis, key, previous[index]!) : Reflect.deleteProperty(globalThis, key));
    for (const key of ["__fgState", "__fgRead"]) Reflect.deleteProperty(globalThis, key);
    await window.happyDOM.close();
    throw failure;
  }
  t.after(async () => {
    await act(async () => root.unmount());
    keys.forEach((key, index) => previous[index] ? Object.defineProperty(globalThis, key, previous[index]!) : Reflect.deleteProperty(globalThis, key));
    for (const key of ["__fgState", "__fgRead"]) Reflect.deleteProperty(globalThis, key);
    await window.happyDOM.close();
  });
  const button = (text: string) => [...container.querySelectorAll("button")].find(el => el.textContent === text);
  return {
    window, container, state,
    warning: () => container.querySelector(".shell-page-foreground-warning"),
    button,
    clickKeyBar: async (label) => {
      const key = [...container.querySelectorAll(".key-bar button")].find(el => el.textContent === label);
      assert.ok(key, `the key bar shows ${label}`);
      await act(async () => { key!.click(); await flush(); });
    },
    paste: async (text) => {
      const pane = container.querySelector(".terminal-pane");
      assert.ok(pane, "the terminal pane is mounted");
      const event = new window.Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { types: ["text/plain"], getData: () => text, files: [] } });
      await act(async () => { pane!.dispatchEvent(event); await flush(); });
    },
    type: async (text) => {
      assert.ok(state.deps, "the terminal instance captured its dependencies");
      await act(async () => { state.deps!.sendTextFrame(text); await flush(); });
    },
    tick: async (ms) => { await act(async () => { t.mock.timers.tick(ms); await flush(); }); },
    setHidden: async (hidden) => {
      // happy-dom derives visibilityState from the document's window and offers
      // no setter; shadow the getter for this test's own document.
      Object.defineProperty(window.document, "visibilityState", {
        configurable: true, get: () => (hidden ? "hidden" : "visible"),
      });
      await act(async () => { window.document.dispatchEvent(new window.Event("visibilitychange")); await flush(); });
    },
  };
}

after(async () => { await harness?.close(); harness = null; ShellPageModule = null; });

test("a shell with an assistant in the foreground names it and blocks typing, paste and the key bar until confirmed", async (t) => {
  const page = await mountForegroundPage(t, withForeground("claude"));
  assert.ok(page.container.querySelector(".terminal-pane"), "the terminal stays mounted");
  const warning = page.warning();
  assert.ok(warning, "the warning names the assistant");
  assert.match(warning!.textContent!, /Claude/);
  assert.equal(page.state.sent.length, 0);

  // Typing, paste and the key bar all reach the transport gate and stop there.
  await page.type("whoami\n");
  await page.paste("ls\n");
  await page.clickKeyBar("Enter");
  assert.deepEqual(page.state.sent, [], "no input reaches the shell while the run is unconfirmed");

  await act(async () => { page.button("Allow input")!.click(); await flush(); });
  assertNoElement(page.container, ".shell-page-foreground-warning", "the warning ends with the confirmation");

  await page.type("whoami\n");
  await page.paste("ls\n");
  await page.clickKeyBar("Enter");
  assert.deepEqual(page.state.sent, [{ text: "whoami\n" }, { text: "ls\n" }, { keys: ["enter"] }],
    "confirmed input flows through every path");
  assert.equal(page.state.creations, 1, "confirming never remounts the terminal");
});

test("a plain prompt, an ordinary program, a null field and a missing field all accept input directly", async (t) => {
  for (const shell of [withForeground("zsh"), withForeground("vim"), withForeground("less"), withForeground(null), base]) {
    await t.test(`foreground ${JSON.stringify((shell as { foreground_command?: unknown }).foreground_command) ?? "missing"}`, async (st) => {
      const page = await mountForegroundPage(st, shell);
      assertNoElement(page.container, ".shell-page-foreground-warning", "no warning for a non-assistant foreground");
      await page.type("ls\n");
      assert.deepEqual(page.state.sent, [{ text: "ls\n" }], "input is accepted directly");
    });
  }
});

test("an assistant started after the page opened is caught at the next status read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = await mountForegroundPage(t, withForeground("zsh"));
  assert.equal(page.state.reads.length, 1, "the page reads once on entry");
  await page.tick(5000);
  assert.equal(page.state.reads.length, 2, "the visible running shell is re-read on the interval");

  // An assistant started inside the shell shows up at the next read.
  page.state.shell = withForeground("codex");
  await page.tick(5000);
  const warning = page.warning();
  assert.ok(warning, "the next status read catches the assistant");
  assert.match(warning!.textContent!, /Codex/);
  await page.type("ls\n");
  assert.deepEqual(page.state.sent, [], "input is blocked from the catching read onward");
  assert.equal(page.state.creations, 1, "catching the assistant does not remount the terminal");
});

test("confirmation covers one foreground run and a later run blocks again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = await mountForegroundPage(t, withForeground("claude"));
  await act(async () => { page.button("Allow input")!.click(); await flush(); });
  await page.type("ls\n");
  assert.deepEqual(page.state.sent, [{ text: "ls\n" }], "the confirmed run accepts input");

  // Refreshes keep the confirmation for the same run.
  page.state.shell = withForeground("claude");
  await page.tick(5000);
  assertNoElement(page.container, ".shell-page-foreground-warning", "a refresh of the same run does not re-block");

  // The page sees the foreground return to the shell, then a new assistant run.
  page.state.shell = withForeground("zsh");
  await page.tick(5000);
  assertNoElement(page.container, ".shell-page-foreground-warning", "the plain prompt is not blocked");
  page.state.shell = withForeground("claude");
  await page.tick(5000);
  assert.ok(page.warning(), "a new assistant run blocks again");
  await page.type("ls\n");
  assert.deepEqual(page.state.sent, [{ text: "ls\n" }], "the earlier confirmation does not carry over");
  await act(async () => { page.button("Allow input")!.click(); await flush(); });
  await page.type("ls\n");
  assert.deepEqual(page.state.sent, [{ text: "ls\n" }, { text: "ls\n" }], "the new run confirms on its own");
  assert.equal(page.state.creations, 1, "the whole cycle keeps one terminal instance");
});

test("status reads stop while the page is hidden and resume when it is visible", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = await mountForegroundPage(t, withForeground("zsh"));
  await page.tick(5000);
  assert.equal(page.state.reads.length, 2);

  await page.setHidden(true);
  await page.tick(15_000);
  assert.equal(page.state.reads.length, 2, "a hidden page reads nothing");

  await page.setHidden(false);
  assert.equal(page.state.reads.length, 3, "resuming reads once at once");
  await page.tick(5000);
  assert.equal(page.state.reads.length, 4, "the interval continues while visible");
});

test("a failed refresh keeps the last known state", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = await mountForegroundPage(t, withForeground("claude"));
  assert.ok(page.warning(), "the assistant is named from the first read");
  page.state.fail = true;
  await page.tick(5000);
  await page.tick(5000);
  assert.ok(page.warning(), "a failed refresh keeps the warning");
  assert.equal(page.state.creations, 1, "a failed refresh never remounts the terminal");
  await page.type("ls\n");
  assert.deepEqual(page.state.sent, [], "the block survives a failed refresh");
  page.state.fail = false;
  page.state.shell = withForeground("zsh");
  await page.tick(5000);
  assertNoElement(page.container, ".shell-page-foreground-warning", "a successful refresh updates the state again");
});

test("a poll read still in flight when End Shell lands never restores the pre-action state", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = await mountForegroundPage(t, base);
  assert.equal(page.state.reads.length, 1, "the page reads once on entry");

  // The next interval read stays in flight across the End action.
  page.state.hold = true;
  await page.tick(5000);
  assert.equal(page.state.reads.length, 2, "the interval read is in flight");

  // End Shell completes while that read is still outstanding.
  await act(async () => { page.button("End Shell")!.click(); await flush(); });
  const dialog = page.window.document.querySelector('[role="dialog"][aria-label="End shell"]');
  assert.ok(dialog, "End Shell opens the in-app confirmation");
  const confirmButton = [...dialog.querySelectorAll("button")].find(el => el.textContent === "End Shell");
  assert.ok(confirmButton, "the confirmation offers End Shell");
  page.state.shell = { ...base, status: "stopped", incarnation: null };
  await act(async () => { confirmButton!.click(); await flush(); });
  assert.match(page.container.textContent!, /Stopped/, "the page shows the stopped shell");
  assert.equal(page.state.creations, 1, "ending the shell unmounts the terminal");

  // Release the held read: it resolves with the pre-action running snapshot.
  await act(async () => { page.state.release!(); await flush(); });
  // Never hand a raw DOM node to an assertion operand: project to scalars.
  const actions = [...page.container.querySelectorAll(".shell-page-actions button")].map(el => el.textContent);
  assert.deepEqual(actions, ["Open Shell"], "the stale poll result is dropped and the stopped shell stays");
  assert.doesNotMatch(page.container.textContent!, /ac-shell-alice/, "no tmux session name while stopped");
  assert.equal(page.state.creations, 1, "the stale poll result never remounts the terminal");
});

test("a poll read held across hide and resume never reopens a blocked run", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = await mountForegroundPage(t, base);
  assert.equal(page.state.reads.length, 1, "the page reads once on entry");

  // The interval read goes in flight and stays held across the whole sequence.
  page.state.hold = true;
  await page.tick(5000);
  assert.equal(page.state.reads.length, 2, "the interval read is in flight");

  // The page hides, an assistant starts, and resuming reads the fresh state.
  await page.setHidden(true);
  page.state.shell = withForeground("claude");
  await page.setHidden(false);
  assert.ok(page.warning(), "resuming reads the assistant and shows the warning");

  // The old held read resolves with its pre-hide plain-prompt snapshot.
  await act(async () => { page.state.release!(); await flush(); });
  assert.ok(page.warning(), "the stale poll result never clears the warning");
  assert.match(page.warning()!.textContent!, /Claude/);
  await page.type("ls\n");
  assert.deepEqual(page.state.sent, [], "the stale poll result never reopens the input gate");
  assert.equal(page.state.creations, 1, "the terminal instance is never remounted");
});

test("a status read that blocks an assistant run never moves terminal focus", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = await mountForegroundPage(t, withForeground("zsh"));
  assertNoElement(page.container, ".shell-page-foreground-warning", "the plain prompt is not blocked");
  const focusesBefore = page.state.focuses;
  const blursBefore = page.state.blurs;

  page.state.shell = withForeground("claude");
  await page.tick(5000);
  assert.ok(page.warning(), "the status read names the assistant");
  // A status update closes the send gate; it must not take or give focus.
  assert.equal(page.state.focuses, focusesBefore, "blocking on a status update never focuses the terminal");
  assert.equal(page.state.blurs, blursBefore, "blocking on a status update never blurs the terminal");
  await page.type("ls\n");
  assert.deepEqual(page.state.sent, [], "the send gate stays closed without blurring");
});