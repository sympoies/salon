import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { createUiSsrHarness } from "./support/ssr.ts";

const ssr = createUiSsrHarness();
after(async () => ssr.close());

interface Mod {
  TOOLTIP_SHOW_DELAY_MS: number;
  tooltipDescribes: (text: string, name: string | null | undefined) => boolean;
  useTooltip: (text: string | null | undefined, options?: { describe?: boolean; describedBy?: string }) => {
    triggerProps: Record<string, unknown>; tooltip: unknown;
  };
}
interface IconMod { IconButton: (props: Record<string, unknown>) => unknown }

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withDom(run: (ctx: { window: Window; container: HTMLElement; mount: (node: unknown) => Promise<void>; mod: Mod; icon: IconMod }) => Promise<void>) {
  const window = new Window({ url: "http://localhost" });
  const previous = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
    Element: window.Element, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div"); window.document.body.append(container);
  const root = createRoot(container as unknown as Element);
  try {
    const mod = await ssr.loadModule<Mod>("/src/useTooltip.tsx");
    const icon = await ssr.loadModule<IconMod>("/src/IconButton.tsx");
    await run({ window, container: container as unknown as HTMLElement, mod, icon,
      mount: (node) => act(async () => root.render(node as never)) });
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous); window.close();
  }
}

const tip = (window: Window) => window.document.querySelectorAll('[role="tooltip"]');
const mouse = (window: Window, type: string) => new window.PointerEvent(type, { bubbles: true, pointerType: "mouse" });

function buttons(ctx: { mod: Mod; icon: IconMod }) {
  const { mod, icon } = ctx;
  function Summary() {
    const t = mod.useTooltip("Open session menu", { describe: true, describedBy: "desc-1" });
    return createElement("div", null,
      createElement("summary", { id: "sum", "aria-label": "Session menu for x", ...t.triggerProps }), t.tooltip as never);
  }
  return createElement("div", null,
    createElement(icon.IconButton, { id: "a", "aria-label": "Refresh conversation", tooltip: "Refresh conversation" }),
    createElement(icon.IconButton, { id: "b", "aria-label": "Reply", tooltip: "Write a reply" }),
    createElement(icon.IconButton, { id: "c", "aria-label": "Menu", tooltip: "Menu", "aria-haspopup": "menu", "aria-expanded": true }),
    createElement(Summary));
}

test("tooltipDescribes only differs from the accessible name after normalising whitespace", async () => {
  const mod = await ssr.loadModule<Mod>("/src/useTooltip.tsx");
  assert.equal(mod.TOOLTIP_SHOW_DELAY_MS, 400);
  assert.equal(mod.tooltipDescribes(" Refresh  now ", "Refresh now"), false);
  assert.equal(mod.tooltipDescribes("Refresh", "Refresh conversation"), true);
  assert.equal(mod.tooltipDescribes("Refresh", null), true);
});

test("mouse hover shows after the delay in a body portal and leaving hides it", async () => {
  await withDom(async (ctx) => {
    const { window, container, mount } = ctx;
    await mount(buttons(ctx));
    const a = container.querySelector<HTMLElement>("#a")!;
    assert.equal(a.hasAttribute("title"), false);
    assert.equal(a.getAttribute("data-tooltip"), "Refresh conversation");
    await act(async () => { a.dispatchEvent(mouse(window, "pointerover")); await wait(250); });
    assert.equal(tip(window).length, 0, "not before the delay");
    await act(async () => { await wait(200); });
    assert.equal(tip(window).length, 1);
    assert.equal(tip(window)[0]!.textContent, "Refresh conversation");
    assert.equal(tip(window)[0]!.parentElement?.tagName, "BODY");
    assert.equal(a.hasAttribute("aria-describedby"), false, "same text as the name is not described");
    await act(async () => a.dispatchEvent(mouse(window, "pointerout")));
    assert.equal(tip(window).length, 0);
  });
});

test("keyboard focus shows at once and merges aria-describedby", async () => {
  await withDom(async (ctx) => {
    const { window, container, mount } = ctx;
    await mount(buttons(ctx));
    window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    const sum = container.querySelector<HTMLElement>("#sum")!;
    await act(async () => sum.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true })));
    assert.equal(tip(window).length, 1);
    const ids = (sum.getAttribute("aria-describedby") ?? "").split(" ");
    assert.ok(ids.includes("desc-1"));
    assert.ok(ids.includes(tip(window)[0]!.id));
    await act(async () => sum.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true })));
    assert.equal(tip(window).length, 0);
    assert.equal(sum.getAttribute("aria-describedby"), "desc-1");
    const b = container.querySelector<HTMLElement>("#b")!;
    await act(async () => b.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true })));
    assert.ok((b.getAttribute("aria-describedby") ?? "").includes(tip(window)[0]!.id), "differing text is described");
  });
});

test("Escape, scroll, resize and trigger pointerdown hide it; Escape is not swallowed", async () => {
  await withDom(async (ctx) => {
    const { window, container, mount } = ctx;
    await mount(buttons(ctx));
    const b = container.querySelector<HTMLElement>("#b")!;
    const show = async () => {
      window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      await act(async () => b.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true })));
      assert.equal(tip(window).length, 1);
    };
    let seen: KeyboardEvent | null = null;
    await show();
    // Registered on window after the tooltip's own document listener, so it only fires if Escape still propagates.
    window.addEventListener("keydown", (event) => { if (event.key === "Escape") seen = event as unknown as KeyboardEvent; });
    await act(async () => window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    assert.equal(tip(window).length, 0);
    assert.ok(seen, "Escape still reaches other listeners");
    assert.equal((seen as unknown as Event).defaultPrevented, false);
    await show();
    const nested = window.document.createElement("div"); container.append(nested as never);
    await act(async () => nested.dispatchEvent(new window.Event("scroll", { bubbles: false })));
    assert.equal(tip(window).length, 0, "scroll in a nested container hides");
    await show();
    await act(async () => window.dispatchEvent(new window.Event("resize")));
    assert.equal(tip(window).length, 0);
    await show();
    await act(async () => b.dispatchEvent(mouse(window, "pointerdown")));
    assert.equal(tip(window).length, 0);
  });
});

test("a focus tooltip hides when Enter or Space activates the trigger, other keys leave it", async () => {
  await withDom(async (ctx) => {
    const { window, container, mount } = ctx;
    await mount(buttons(ctx));
    const sum = container.querySelector<HTMLElement>("#sum")!;
    const focus = async () => {
      window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      await act(async () => sum.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true })));
      assert.equal(tip(window).length, 1);
    };
    const press = (key: string) => act(async () => sum.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true })));
    await focus();
    await press("ArrowDown");
    assert.equal(tip(window).length, 1, "a navigation key does not hide it");
    await press("Enter");
    assert.equal(tip(window).length, 0, "Enter opens the popup, so the tooltip must not stay over it");
    await act(async () => sum.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true })));
    await focus();
    await press(" ");
    assert.equal(tip(window).length, 0, "Space activates too");
  });
});

test("touch never shows the tooltip, on hover or on focus after a tap", async () => {
  await withDom(async (ctx) => {
    const { window, container, mount } = ctx;
    await mount(buttons(ctx));
    const a = container.querySelector<HTMLElement>("#a")!;
    await act(async () => { a.dispatchEvent(new window.PointerEvent("pointerover", { bubbles: true, pointerType: "touch" })); await wait(500); });
    assert.equal(tip(window).length, 0);
    const b = container.querySelector<HTMLElement>("#b")!;
    window.document.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    await act(async () => b.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true })));
    assert.equal(tip(window).length, 0);
  });
});

test("at most one tooltip is visible and an expanded trigger never shows one", async () => {
  await withDom(async (ctx) => {
    const { window, container, mount } = ctx;
    await mount(buttons(ctx));
    const a = container.querySelector<HTMLElement>("#a")!;
    const b = container.querySelector<HTMLElement>("#b")!;
    const c = container.querySelector<HTMLElement>("#c")!;
    await act(async () => { a.dispatchEvent(mouse(window, "pointerover")); await wait(450); });
    window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    await act(async () => b.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true })));
    assert.equal(tip(window).length, 1);
    assert.equal(tip(window)[0]!.textContent, "Write a reply");
    await act(async () => b.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true })));
    await act(async () => { c.dispatchEvent(mouse(window, "pointerover")); await wait(450); });
    await act(async () => c.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true })));
    assert.equal(tip(window).length, 0);
    assert.equal(c.hasAttribute("title"), false);
  });
});

/** A bubble with its own tooltip around a control with another one, like an attachment chip in a sent reply. */
function nested({ mod, icon }: { mod: Mod; icon: IconMod }) {
  function Outer() {
    const t = mod.useTooltip("Reply actions", { describe: true });
    return createElement("div", null, createElement("div", { id: "outer", tabIndex: 0, ...t.triggerProps },
      createElement("span", { id: "text" }, "Reply"),
      createElement(icon.IconButton, { id: "inner", "aria-label": "Copy path notes.txt", tooltip: "Copy path" })), t.tooltip as never);
  }
  return createElement(Outer);
}

test("hovering nested triggers shows only the nearest one and returns to the outer one", async () => {
  await withDom(async (ctx) => {
    const { window, container, mount } = ctx;
    await mount(nested(ctx));
    const over = (selector: string) => act(async () => {
      container.querySelector(selector)!.dispatchEvent(mouse(window, "pointerover") as never); await wait(450);
    });
    const shown = () => [...tip(window)].map((element) => element.textContent);
    await over("#text");
    assert.deepEqual(shown(), ["Reply actions"]);
    await act(async () => container.querySelector("#inner")!.dispatchEvent(mouse(window, "pointerover") as never));
    assert.deepEqual(shown(), [], "the outer tooltip hides as soon as the inner control is entered");
    await act(async () => { await wait(450); });
    assert.deepEqual(shown(), ["Copy path"]);
    await act(async () => container.querySelector("#inner")!.dispatchEvent(new window.PointerEvent("pointerout",
      { bubbles: true, pointerType: "mouse", relatedTarget: window.document.querySelector("#text") }) as never));
    await over("#text");
    assert.deepEqual(shown(), ["Reply actions"], "back on the outer text, its tooltip returns");
  });
});

test("keyboard focus on an inner control shows its own tooltip, not the outer one", async () => {
  await withDom(async (ctx) => {
    const { window, container, mount } = ctx;
    await mount(nested(ctx));
    window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    await act(async () => container.querySelector("#inner")!.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true }) as never));
    assert.deepEqual([...tip(window)].map((element) => element.textContent), ["Copy path"]);
  });
});

test("a tooltip whose text goes away does not come back without a new hover", async () => {
  await withDom(async (ctx) => {
    const { window, container, mount, icon } = ctx;
    const render = (tooltip?: string) => mount(createElement(icon.IconButton, { id: "r", "aria-label": "Stop", tooltip }));
    await render("The session is busy");
    const r = () => container.querySelector<HTMLElement>("#r")!;
    await act(async () => { r().dispatchEvent(mouse(window, "pointerover")); await wait(450); });
    assert.equal(tip(window).length, 1);
    await render();
    await act(async () => r().dispatchEvent(mouse(window, "pointerout")));
    await render("The session is busy");
    assert.equal(tip(window).length, 0, "the pointer already left");
    await act(async () => { r().dispatchEvent(mouse(window, "pointerover")); await wait(450); });
    assert.equal(tip(window).length, 1, "a new hover still works");
  });
});

test("unmounting during the pending delay leaves nothing behind", async () => {
  await withDom(async (ctx) => {
    const { window, container, mount } = ctx;
    await mount(buttons(ctx));
    const a = container.querySelector<HTMLElement>("#a")!;
    await act(async () => a.dispatchEvent(mouse(window, "pointerover")));
    await mount(createElement("div"));
    await act(async () => { await wait(500); });
    assert.equal(tip(window).length, 0);
  });
});

test("empty text attaches no handlers and renders no tooltip", async () => {
  await withDom(async (ctx) => {
    const { window, container, mount, icon } = ctx;
    await mount(createElement(icon.IconButton, { id: "z", "aria-label": "Plain" }));
    const z = container.querySelector<HTMLElement>("#z")!;
    assert.equal(z.hasAttribute("data-tooltip"), false);
    await act(async () => { z.dispatchEvent(mouse(window, "pointerover")); await wait(450); });
    assert.equal(tip(window).length, 0);
  });
});

test("the package exports the tooltip hook so a consumer can tip a non-button trigger", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, Record<string, string>> };
  assert.deepEqual(pkg.exports["./tooltip"], {
    source: "./src/useTooltip.tsx",
    types: "./dist-package/src/useTooltip.d.ts",
    default: "./dist-package/src/useTooltip.js",
  });
});
