import { useEffect, type RefObject } from "react";

/** How long a scrollbar thumb stays visible after the last scroll activity. */
export const SCROLLBAR_VISIBLE_MS = 3000;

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
 * it scrolls. Pass `active=false` while the element is not rendered.
 */
export function useAutoHideScrollbar(ref: RefObject<HTMLElement | null>, active = true): void {
  useEffect(() => {
    const element = ref.current;
    if (!active || !element) return undefined;
    const reveal = createScrollbarReveal(() => element);
    element.addEventListener("scroll", reveal.show, { passive: true });
    return () => {
      element.removeEventListener("scroll", reveal.show);
      reveal.dispose();
    };
  }, [ref, active]);
}
