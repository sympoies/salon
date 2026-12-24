import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { computeTooltipPosition } from "./useAnchoredFloating.ts";

export const TOOLTIP_SHOW_DELAY_MS = 400;

export interface TooltipTriggerProps {
  readonly onPointerOver?: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerLeave?: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  readonly onFocus?: (event: FocusEvent<HTMLElement>) => void;
  readonly onBlur?: (event: FocusEvent<HTMLElement>) => void;
  readonly "aria-describedby"?: string;
  readonly "data-tooltip"?: string;
}

const normalize = (value: string) => value.trim().replace(/\s+/g, " ");

/** True when the tooltip adds information beyond the control's accessible name. */
export function tooltipDescribes(text: string, accessibleName: string | null | undefined): boolean {
  return normalize(text) !== normalize(accessibleName ?? "");
}

export function composeHandlers<E>(...fns: readonly (((event: E) => void) | undefined)[]): (event: E) => void {
  return (event) => { for (const fn of fns) fn?.(event); };
}

// Focus after a mouse or touch press is not keyboard focus and never shows a tooltip.
let keyboardMode = false;
let inputDocument: Document | null = null;
let hideCurrent: (() => void) | null = null;

function trackInputMode() {
  if (typeof document === "undefined" || inputDocument === document) return;
  inputDocument = document;
  document.addEventListener("pointerdown", () => { keyboardMode = false; }, true);
  document.addEventListener("keydown", () => { keyboardMode = true; }, true);
}

function TooltipBubble({ anchor, text, id, onHide }: {
  readonly anchor: HTMLElement; readonly text: string; readonly id: string; readonly onHide: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number; placement: string } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = anchor.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    setPos(computeTooltipPosition(rect, { width: box.width, height: box.height },
      { width: window.innerWidth, height: window.innerHeight }));
  }, [anchor, text]);
  useEffect(() => {
    // Escape is observed, never consumed: the owning modal or menu still closes.
    // Enter or Space on the trigger activates it, and an opened popup owns the space under it.
    const onKey = (event: KeyboardEvent) => {
      const activates = (event.key === "Enter" || event.key === " ") && anchor.contains(event.target as Node | null);
      if (event.key === "Escape" || activates) onHide();
    };
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onHide, true);
    window.addEventListener("resize", onHide);
    return () => {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onHide, true);
      window.removeEventListener("resize", onHide);
    };
  }, [anchor, onHide]);
  return (
    <div ref={ref} id={id} role="tooltip" className="ui-tooltip" data-placement={pos?.placement}
      style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: "hidden" }}>{text}</div>
  );
}

/**
 * Themed replacement for a native `title` tooltip. Spread `triggerProps` on the
 * trigger and render `tooltip` anywhere; it portals to `document.body`.
 */
export function useTooltip(
  text: string | null | undefined,
  options: { readonly describe?: boolean; readonly describedBy?: string } = {},
): { readonly triggerProps: TooltipTriggerProps; readonly tooltip: ReactNode } {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hide = useCallback(() => {
    if (timer.current !== null) { clearTimeout(timer.current); timer.current = null; }
    setAnchor(null);
    if (hideCurrent === hide) hideCurrent = null;
  }, []);
  useEffect(() => hide, [hide]);
  // The pointer is on this trigger and not on a nested one; a dismissed tooltip stays away until it leaves.
  const hovered = useRef(false);
  useEffect(() => { if (!text) { hovered.current = false; hide(); } }, [text, hide]);
  trackInputMode();
  const show = (element: HTMLElement) => {
    // An open popup (aria-expanded, or the menu of an open <details>) owns the space under its trigger.
    if (element.getAttribute("aria-expanded") === "true" || element.parentElement?.matches("details[open]")) return;
    if (hideCurrent && hideCurrent !== hide) hideCurrent();
    hideCurrent = hide;
    setAnchor(element);
  };
  if (!text) return { triggerProps: {}, tooltip: null };
  const describedBy = [options.describedBy, anchor && options.describe ? id : undefined].filter(Boolean).join(" ");
  const triggerProps: TooltipTriggerProps = {
    "data-tooltip": text,
    "aria-describedby": describedBy || undefined,
    onPointerOver: (event) => {
      if (event.pointerType !== "mouse") return;
      const element = event.currentTarget;
      // Like a native title, the nearest trigger under the pointer wins.
      const nearest = (event.target as Element).closest("[data-tooltip]") === element;
      if (nearest === hovered.current) return;
      hovered.current = nearest;
      if (!nearest) { hide(); return; }
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => { timer.current = null; show(element); }, TOOLTIP_SHOW_DELAY_MS);
    },
    onPointerLeave: () => { hovered.current = false; hide(); },
    onPointerDown: hide,
    onFocus: (event) => { if (keyboardMode && event.target === event.currentTarget) show(event.currentTarget); },
    onBlur: hide,
  };
  const tooltip = anchor ? createPortal(<TooltipBubble anchor={anchor} text={text} id={id} onHide={hide} />, document.body) : null;
  return { triggerProps, tooltip };
}
