import { useEffect, type RefObject } from "react";

/** How long a scrollbar thumb stays visible after the last scroll activity. */
export const SCROLLBAR_VISIBLE_MS = 3000;

const GUTTER_SLACK_PX = 4;

/**
 * Marks an element as scrolling for SCROLLBAR_VISIBLE_MS after each `show()`.
 * The `.auto-hide-scrollbar.is-scrolling` CSS pair paints the thumb only while
 * the class is present.
 */
export function createScrollbarReveal(getTarget: () => Element | null | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    show() {
      getTarget()?.classList.add("is-scrolling");
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        getTarget()?.classList.remove("is-scrolling");
      }, SCROLLBAR_VISIBLE_MS);
    },
    /** Cancels the pending hide and hides the thumb now. */
    dispose() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      getTarget()?.classList.remove("is-scrolling");
    },
  };
}

/**
 * Reveals the scrollbar of the referenced `.auto-hide-scrollbar` element while
 * it scrolls or a mouse pointer moves within its scrollbar gutter. Pass `active=false` while the element is not rendered.
 */
export function useAutoHideScrollbar(ref: RefObject<HTMLElement | null>, active = true): void {
  useEffect(() => {
    const element = ref.current;
    if (!active || !element) return undefined;
    const reveal = createScrollbarReveal(() => element);
    // A mouse resting near the scrollbar gutter keeps the thumb grabbable.
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const gutter = element.offsetWidth - element.clientWidth;
      if (gutter > 0 && event.clientX >= element.getBoundingClientRect().right - gutter - GUTTER_SLACK_PX) reveal.show();
    };
    element.addEventListener("scroll", reveal.show, { passive: true });
    element.addEventListener("pointermove", onPointerMove, { passive: true });
    return () => {
      element.removeEventListener("scroll", reveal.show);
      element.removeEventListener("pointermove", onPointerMove);
      reveal.dispose();
    };
  }, [ref, active]);
}
