import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, type ComponentType } from "react";
import type { Root } from "react-dom/client";
import { createUiSsrHarness } from "./support/ssr.ts";
import { uiStyles } from "./support/source.ts";

interface InlineTitleEditorProps {
  readonly initialValue: string;
  readonly formClassName: string;
  readonly inputClassName: string;
  readonly onSave: (title: string | null) => void | Promise<void>;
  readonly onCancel: () => void;
  readonly stopClickPropagation?: boolean;
}

const SAVE_LABEL = "Save title";
const CANCEL_LABEL = "Cancel rename";

const ssr = createUiSsrHarness();
const styles = uiStyles();

async function loadInlineTitleEditor(): Promise<ComponentType<InlineTitleEditorProps>> {
  const module = await ssr.loadModule<{ InlineTitleEditor: ComponentType<InlineTitleEditorProps> }>("/src/InlineTitleEditor.tsx");
  return module.InlineTitleEditor;
}

after(async () => {
  await ssr.close();
});

// Live-render harness (SSR-loaded component + happy-dom client render) for the
// interactive paths that static SSR markup cannot exercise.
const cleanupStack: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanupStack.length > 0) {
    await cleanupStack.pop()?.();
  }
});

async function installDom(): Promise<{
  readonly window: Window;
  readonly root: Root;
  readonly container: HTMLElement;
  cleanup(): Promise<void>;
}> {
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    MouseEvent: globalThis.MouseEvent,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    MouseEvent: window.MouseEvent,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  // react-dom must load after the happy-dom globals: a statically imported
  // react-dom misses the window during its module initialization, and the
  // controlled-input change events then never reach the component.
  const { createRoot } = await import("react-dom/client");
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  let cleaned = false;
  return {
    window,
    root,
    container,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await act(async () => {
        root.unmount();
      });
      Object.assign(globalThis, previous);
    },
  };
}

interface EditorHandle {
  readonly window: Window;
  readonly container: HTMLElement;
  readonly form: HTMLFormElement;
  readonly input: HTMLInputElement;
  readonly saved: Array<string | null>;
  cancelCount(): number;
  button(label: string): HTMLButtonElement | null;
}

async function mountEditor(options: {
  readonly initialValue?: string;
  readonly stopClickPropagation?: boolean;
  readonly onOuterClick?: () => void;
} = {}): Promise<EditorHandle> {
  const InlineTitleEditor = await loadInlineTitleEditor();
  const mounted = await installDom();
  cleanupStack.push(mounted.cleanup);
  const saved: Array<string | null> = [];
  let cancelled = 0;
  const props: InlineTitleEditorProps = {
    initialValue: options.initialValue ?? "Sample title",
    formClassName: "slot-title-form",
    inputClassName: "slot-title-input",
    onSave: (title) => { saved.push(title); },
    onCancel: () => { cancelled += 1; },
  };
  if (options.stopClickPropagation !== undefined) props.stopClickPropagation = options.stopClickPropagation;
  await act(async () => {
    mounted.root.render(
      createElement("div", { onClick: options.onOuterClick }, createElement(InlineTitleEditor, props)),
    );
  });
  const form = mounted.container.querySelector<HTMLFormElement>(".slot-title-form");
  const input = form?.querySelector<HTMLInputElement>("input");
  assert.ok(form, "the editor renders its form");
  assert.ok(input, "the editor renders its input");
  return {
    window: mounted.window,
    container: mounted.container,
    form,
    input,
    saved,
    cancelCount: () => cancelled,
    button: (label) => form.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`),
  };
}

function actionButton(handle: EditorHandle, label: string): HTMLButtonElement {
  const found = handle.button(label);
  assert.ok(found, `the editor renders a button labelled "${label}"`);
  return found;
}

async function typeDraft(handle: EditorHandle, value: string): Promise<void> {
  const valueSetter = Object.getOwnPropertyDescriptor(
    handle.window.HTMLInputElement.prototype,
    "value",
  )?.set;
  assert.ok(valueSetter);
  await act(async () => {
    valueSetter!.call(handle.input, value);
    handle.input.dispatchEvent(new handle.window.Event("input", { bubbles: true, cancelable: true }));
  });
}

async function click(handle: EditorHandle, target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new handle.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

async function blurTo(handle: EditorHandle, relatedTarget: EventTarget | null): Promise<void> {
  await act(async () => {
    handle.form.dispatchEvent(new handle.window.FocusEvent("focusout", { bubbles: true, relatedTarget }));
  });
}

// document.hasFocus() separates a window/app blur (the document loses focus)
// from a click on non-focusable page content (the document keeps focus). Both
// arrive as a blur with relatedTarget null, so the tests stub it to exercise
// each branch deterministically.
async function withHasFocus(handle: EditorHandle, value: boolean, run: () => Promise<void>): Promise<void> {
  const doc = handle.window.document as Document & { hasFocus: () => boolean };
  const original = doc.hasFocus;
  doc.hasFocus = () => value;
  try {
    await run();
  } finally {
    doc.hasFocus = original;
  }
}

async function pressEscapeFrom(handle: EditorHandle, target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new handle.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
}

test("Confirm saves the normalised title and does not cancel", async () => {
  const handle = await mountEditor();
  await typeDraft(handle, "  padded title  ");
  await click(handle, actionButton(handle, SAVE_LABEL));
  assert.deepEqual(handle.saved, ["padded title"]);
  assert.equal(handle.cancelCount(), 0);
});

test("Cancel restores the old title and never saves the draft", async () => {
  const handle = await mountEditor();
  await typeDraft(handle, "discarded draft");
  await click(handle, actionButton(handle, CANCEL_LABEL));
  assert.equal(handle.cancelCount(), 1);
  assert.deepEqual(handle.saved, []);
});

test("Focus moving between the input and the action buttons does not cancel", async () => {
  const handle = await mountEditor();
  const confirm = actionButton(handle, SAVE_LABEL);
  const cancel = actionButton(handle, CANCEL_LABEL);
  await blurTo(handle, confirm);
  await blurTo(handle, cancel);
  await blurTo(handle, handle.input);
  assert.equal(handle.cancelCount(), 0, "focus inside the editor must keep the edit alive");
  assert.deepEqual(handle.saved, []);
});

test("Blur to outside the editor cancels and never saves the draft", async () => {
  const handle = await mountEditor();
  await typeDraft(handle, "unsaved draft");
  const outside = handle.window.document.createElement("button");
  handle.container.append(outside);
  await blurTo(handle, outside);
  assert.equal(handle.cancelCount(), 1, "leaving the editor cancels the edit");
  assert.deepEqual(handle.saved, [], "blur must never save the draft");
});

test("Window or app blur keeps the edit open", async () => {
  const handle = await mountEditor();
  await withHasFocus(handle, false, async () => {
    await blurTo(handle, null);
  });
  assert.equal(handle.cancelCount(), 0, "switching away from the window must not discard the draft");
  assert.deepEqual(handle.saved, []);
});

test("A click on non-focusable page content cancels the edit", async () => {
  const handle = await mountEditor();
  await typeDraft(handle, "background draft");
  await withHasFocus(handle, true, async () => {
    await blurTo(handle, null);
  });
  assert.equal(handle.cancelCount(), 1, "clicking elsewhere in the page cancels the edit");
  assert.deepEqual(handle.saved, [], "blur must never save the draft");
});

// In a webview where a press does not focus the button (macOS Safari and
// Firefox), an unguarded press blurs the input with a null relatedTarget
// while the document keeps focus, and the blur handler cancels the edit
// before the click completes. Preventing the press's default keeps focus on
// the input so the click always finishes; headless Chrome focuses buttons on
// click, so only this unit-level assertion can protect the guard.
async function pressMouseDown(handle: EditorHandle, target: HTMLElement): Promise<MouseEvent> {
  const event = new handle.window.MouseEvent("mousedown", { bubbles: true, cancelable: true });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

test("A press on the action buttons prevents the press default so the input keeps focus", async () => {
  const handle = await mountEditor();
  await typeDraft(handle, "webview draft");
  const pressSave = await pressMouseDown(handle, actionButton(handle, SAVE_LABEL));
  assert.equal(pressSave.defaultPrevented, true, "the Save press's default is prevented so the input keeps focus");
  const pressCancel = await pressMouseDown(handle, actionButton(handle, CANCEL_LABEL));
  assert.equal(pressCancel.defaultPrevented, true, "the Cancel press's default is prevented too");
  assert.equal(handle.cancelCount(), 0, "a guarded press alone must not cancel");
  assert.deepEqual(handle.saved, []);
  // The guard must not break activation: the click still submits.
  await click(handle, actionButton(handle, SAVE_LABEL));
  assert.deepEqual(handle.saved, ["webview draft"], "Save still submits after the guarded press");
  assert.equal(handle.cancelCount(), 0);
});

test("Enter submits the normalised draft", async () => {
  const handle = await mountEditor();
  await typeDraft(handle, "  enter rename  ");
  await act(async () => {
    handle.form.dispatchEvent(new handle.window.Event("submit", { bubbles: true, cancelable: true }));
  });
  assert.deepEqual(handle.saved, ["enter rename"]);
  assert.equal(handle.cancelCount(), 0);
});

test("Escape cancels the edit", async () => {
  const handle = await mountEditor();
  await pressEscapeFrom(handle, handle.input);
  assert.equal(handle.cancelCount(), 1);
  assert.deepEqual(handle.saved, []);
});

test("Escape from the Save button cancels the edit", async () => {
  const handle = await mountEditor();
  await pressEscapeFrom(handle, actionButton(handle, SAVE_LABEL));
  assert.equal(handle.cancelCount(), 1, "Escape cancels from the Confirm button too");
  assert.deepEqual(handle.saved, []);
});

test("Escape from the Cancel button cancels the edit", async () => {
  const handle = await mountEditor();
  await pressEscapeFrom(handle, actionButton(handle, CANCEL_LABEL));
  assert.equal(handle.cancelCount(), 1, "Escape cancels from the Cancel button too");
  assert.deepEqual(handle.saved, []);
});

test("Editor buttons keep their accessible labels, submit types, compact tokens and gain themed tooltips", async () => {
  const handle = await mountEditor();
  const confirm = actionButton(handle, SAVE_LABEL);
  const cancel = actionButton(handle, CANCEL_LABEL);
  assert.equal(confirm.getAttribute("aria-label"), SAVE_LABEL, "the Confirm accessible name is unchanged");
  assert.equal(cancel.getAttribute("aria-label"), CANCEL_LABEL, "the Cancel accessible name is unchanged");
  assert.equal(confirm.getAttribute("type"), "submit", "Confirm and Enter share the submit path");
  assert.equal(cancel.getAttribute("type"), "button");
  assert.match(confirm.className, /control-icon--compact/, "Confirm keeps the compact icon geometry and touch size");
  assert.match(cancel.className, /control-icon--compact/, "Cancel keeps the compact icon geometry and touch size");
  assert.equal(confirm.getAttribute("data-tooltip"), "Save title (Enter)", "Confirm carries the shared themed tooltip");
  assert.equal(cancel.getAttribute("data-tooltip"), "Cancel (Esc)", "Cancel carries the shared themed tooltip");
  assert.equal(confirm.getAttribute("title"), null, "the themed tooltip replaces a native title, never adds one");
  assert.equal(cancel.getAttribute("title"), null, "the themed tooltip replaces a native title, never adds one");
});

test("stopClickPropagation keeps editor clicks from bubbling; unset keeps them propagating", async () => {
  let outerStopped = 0;
  const stopped = await mountEditor({ stopClickPropagation: true, onOuterClick: () => { outerStopped += 1; } });
  await click(stopped, actionButton(stopped, CANCEL_LABEL));
  await click(stopped, stopped.input);
  assert.equal(outerStopped, 0, "with the prop, editor clicks stay inside the editor");

  let outerPlain = 0;
  const plain = await mountEditor({ onOuterClick: () => { outerPlain += 1; } });
  await click(plain, actionButton(plain, CANCEL_LABEL));
  assert.equal(outerPlain, 1, "without the prop, clicks keep bubbling as before");
});

test("editor action buttons read as field controls: accent Confirm, muted Cancel, no tile-header surface", () => {
  const base = styles.match(/\.title-editor-action\s*\{([^}]*)\}/s)?.[1];
  assert.ok(base, "styles define the editor action button class");
  assert.doesNotMatch(base!, /var\(--surface-control\)/, "the actions drop the tile-header surface");
  assert.doesNotMatch(base!, /var\(--border-default\)/, "the actions drop the tile-header border");
  const confirm = styles.match(/\.title-editor-action--confirm\s*\{([^}]*)\}/s)?.[1];
  assert.ok(confirm, "styles define the Confirm modifier");
  assert.match(confirm!, /var\(--accent\)/, "Confirm uses the accent token");
  assert.match(confirm!, /var\(--accent-fg\)/, "Confirm uses the accent foreground token");
  const cancel = styles.match(/\.title-editor-action--cancel\s*\{([^}]*)\}/s)?.[1];
  assert.ok(cancel, "styles define the Cancel modifier");
  assert.match(cancel!, /var\(--muted\)/, "Cancel uses a muted token");
  // The input must reserve the cluster width so a long title never runs under
  // the buttons; the reservation covers both compact buttons, the cluster
  // inset and gap, plus breathing room.
  for (const input of [".slot-title-input", ".term-title-input"]) {
    const rule = styles.match(new RegExp(`${input.replace(".", "\\.")}\\s*\\{([^}]*)\\}`, "s"))?.[1];
    assert.ok(rule, `styles define ${input}`);
    assert.match(rule!, /padding-right:\s*calc\(var\(--icon-compact-size\) \* 2/, `${input} reserves the action cluster`);
  }
});