import { strict as assert } from "node:assert";
import { afterEach, mock, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { SCROLLBAR_VISIBLE_MS, createScrollbarReveal, useAutoHideScrollbar } from "../src/autoHideScrollbar.ts";
import { makeCssRuleLookup, uiSource, uiStyles } from "./support/source.ts";

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

afterEach(() => mock.timers.reset());

test("the reveal adds is-scrolling on activity and removes it SCROLLBAR_VISIBLE_MS after the last one", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const window = new Window();
  const target = window.document.createElement("div");
  const reveal = createScrollbarReveal(() => target);
  assert.equal(SCROLLBAR_VISIBLE_MS, 3000);
  reveal.show();
  assert.ok(target.classList.contains("is-scrolling"));
  mock.timers.tick(SCROLLBAR_VISIBLE_MS - 1);
  reveal.show();
  mock.timers.tick(SCROLLBAR_VISIBLE_MS - 1);
  assert.ok(target.classList.contains("is-scrolling"), "later activity restarts the timeout");
  mock.timers.tick(1);
  assert.equal(target.classList.contains("is-scrolling"), false);
});

test("dispose hides the thumb and cancels the pending hide timer", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const window = new Window();
  const target = window.document.createElement("div");
  const reveal = createScrollbarReveal(() => target);
  reveal.show();
  reveal.dispose();
  assert.equal(target.classList.contains("is-scrolling"), false);
  target.classList.add("is-scrolling");
  mock.timers.tick(SCROLLBAR_VISIBLE_MS);
  assert.ok(target.classList.contains("is-scrolling"), "a disposed reveal no longer touches the element");
});

test("useAutoHideScrollbar reveals the scrolled element and detaches on unmount", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const window = new Window();
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, { window, document: window.document });
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host as unknown as Element);
  function Probe({ active }: { readonly active: boolean }) {
    const ref = useRef<HTMLDivElement | null>(null);
    useAutoHideScrollbar(ref, active);
    return createElement("div", { ref, className: "auto-hide-scrollbar", id: "probe" });
  }
  await act(async () => root.render(createElement(Probe, { active: true })));
  const probe = host.querySelector("#probe")!;
  probe.dispatchEvent(new window.Event("scroll"));
  assert.ok(probe.classList.contains("is-scrolling"));
  mock.timers.tick(SCROLLBAR_VISIBLE_MS);
  assert.equal(probe.classList.contains("is-scrolling"), false);
  mock.timers.tick(SCROLLBAR_VISIBLE_MS);
  Object.defineProperties(probe, { offsetWidth: { value: 200 }, clientWidth: { value: 190 } });
  probe.getBoundingClientRect = () => ({ right: 300 }) as DOMRect;
  const move = (clientX: number, pointerType = "mouse") =>
    probe.dispatchEvent(new window.PointerEvent("pointermove", { clientX, pointerType }));
  move(150);
  assert.equal(probe.classList.contains("is-scrolling"), false, "a mouse over the interior does not reveal the thumb");
  move(299, "touch");
  assert.equal(probe.classList.contains("is-scrolling"), false, "only a mouse reveals through the gutter");
  move(295);
  assert.ok(probe.classList.contains("is-scrolling"), "a mouse in the scrollbar gutter reveals the thumb");
  mock.timers.tick(SCROLLBAR_VISIBLE_MS);
  assert.equal(probe.classList.contains("is-scrolling"), false);
  await act(async () => root.render(createElement(Probe, { active: false })));
  probe.dispatchEvent(new window.Event("scroll"));
  assert.equal(probe.classList.contains("is-scrolling"), false, "inactive hook ignores scroll");
  await act(async () => root.unmount());
  Object.assign(globalThis, previous);
});

test("the shared CSS pair hides the thumb at rest and shows it while scrolling, without changing the gutter", () => {
  const css = uiStyles();
  const rule = makeCssRuleLookup(css);
  assert.match(rule(".auto-hide-scrollbar,\n.auto-hide-scrollbar .xterm-viewport"), /scrollbar-color: transparent transparent;/);
  assert.match(rule(".auto-hide-scrollbar.is-scrolling,\n.auto-hide-scrollbar.is-scrolling .xterm-viewport"), /scrollbar-color: rgba\(var\(--edge-rgb\), 0\.5\) transparent;/);
  assert.doesNotMatch(css, /\.auto-hide-scrollbar[^{]*\{[^}]*scrollbar-width/, "hidden and visible states share one gutter width");
});

const containers: ReadonlyArray<readonly [string, string, RegExp]> = [
  ["session list", "MobileSessionList.tsx", /useAutoHideScrollbar\(listRef\)[\s\S]*className="mobile-session-list auto-hide-scrollbar"/],
  ["conversation history", "HistoryConversation.tsx", /useAutoHideScrollbar\(conversation\.viewportRef\)[\s\S]*className="history-messages auto-hide-scrollbar"/],
  ["page picker menu", "SessionListNavigator.tsx", /useAutoHideScrollbar\(menuRef, pagePickerOpen\)[\s\S]*className="session-list-page-menu auto-hide-scrollbar"/],
  ["page rail", "SessionPageIndex.tsx", /useAutoHideScrollbar\(navRef\)[\s\S]*ref=\{navRef\} className="session-page-rail auto-hide-scrollbar"/],
  ["terminal pane", "TerminalPane.tsx", /auto-hide-scrollbar/],
];
for (const [name, file, pattern] of containers) {
  test(`${name} uses the shared auto-hide scrollbar`, () => {
    assert.match(uiSource(file), pattern);
  });
}

test("the terminal instance uses the shared reveal instead of its own timer", () => {
  const source = uiSource("terminalInstance.ts");
  assert.match(source, /createScrollbarReveal\(\(\) => deps\.paneRef\.current\)/);
  assert.doesNotMatch(source, /SCROLLBAR_VISIBLE_MS|scrollbarTimer|is-scrolling/);
});
