import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useAutoHideScrollbar } from "./autoHideScrollbar.ts";
import { AgentBadge } from "./AgentBadge.tsx";
import { SessionBadges } from "./extensions.tsx";
import { RepoBadge } from "./RepoBadge.tsx";
import type { MachineColorMap } from "./machineColors.ts";
import type { SessionPageSlice } from "./sessionListNavigation.ts";

export interface SessionPageIndexProps {
  readonly pages: readonly SessionPageSlice[];
  readonly currentPage: number;
  /** "menu" renders menu items for the page picker; "rail" renders plain buttons for the side rail. */
  readonly variant: "menu" | "rail";
  readonly machineColors: MachineColorMap;
  /** Choosing a page lands on it; its sessions are listed inside the one target. */
  readonly onSelect: (page: number) => void;
}

/** Pages with the sessions on each, shared by the page picker menu and the left page rail. */
export function SessionPageIndex({ pages, currentPage, variant, machineColors, onSelect }: SessionPageIndexProps) {
  const role = variant === "menu" ? "menuitem" : undefined;
  return <>{pages.map(({ page, sessions }, index) => <button key={page} type="button" role={role}
    className={`control-menu slot-menu-item session-page-index-group${index % 2 ? " is-alt" : ""}`} aria-current={page === currentPage ? "true" : undefined}
    aria-label={`Page ${page}: ${sessions.map(session => session.label).join(", ")}`} onClick={() => onSelect(page)}>
    <span className="session-page-index-page">Page {page}</span>
    {sessions.map(session => <span key={session.key} className="session-page-index-session" title={session.label}>
      <AgentBadge agent={session.agent} decorative />
      {/* The row is one button target: the badge surface is decorative and gets no lineage navigation. */}
      <SessionBadges item={session.session} surface="page-index" />
      <RepoBadge label={session.repo} machine={session.session.machine} machineColors={machineColors} singleLine />
      <span className="session-page-index-title">{session.label}</span>
    </span>)}
  </button>)}</>;
}

export const RAIL_MIN_WIDTH = 128;
export const RAIL_MAX_WIDTH = 480;
const RAIL_DEFAULT_WIDTH = 224;
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
const RAIL_KEY_STEP = 16;
// The one maximum for keys, drags and aria-valuemax: 480px, or 40% of the viewport where that is narrower.
// The stylesheet keeps the same 40vw cap so a width set on a wide window cannot outgrow a narrowed one.
const railMaxWidth = () => typeof window === "undefined" ? RAIL_MAX_WIDTH
  : Math.max(RAIL_MIN_WIDTH, Math.min(RAIL_MAX_WIDTH, Math.floor(window.innerWidth * 0.4)));
const clampRailWidth = (width: number) => Math.min(railMaxWidth(), Math.max(RAIL_MIN_WIDTH, Math.round(width)));

/** The rail with a drag handle on its right edge. The width is local state, so closing the rail resets it to the stylesheet default. */
function ResizablePageRail({ children }: { readonly children: ReactNode }) {
  const navRef = useRef<HTMLElement>(null);
  useAutoHideScrollbar(navRef);
  const drag = useRef<{ readonly x: number; readonly width: number } | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  // The stylesheet default is responsive, so report what is rendered; the constant only covers unmeasurable environments.
  const [rendered, setRendered] = useState<number | null>(null);
  const measure = () => Math.round(navRef.current?.getBoundingClientRect().width ?? 0) || null;
  useEffect(() => {
    const update = () => setRendered(measure());
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  // Re-measure after the DOM reflects each width change (a layout effect, so it is not one render behind).
  useIsomorphicLayoutEffect(() => { setRendered(measure()); }, [width]);
  // Steps start from what is on screen: the stylesheet cap can differ from the stored width after a window resize.
  const current = () => measure() ?? width ?? rendered ?? RAIL_DEFAULT_WIDTH;
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const next = event.key === "ArrowLeft" ? current() - RAIL_KEY_STEP : event.key === "ArrowRight" ? current() + RAIL_KEY_STEP
      : event.key === "Home" ? RAIL_MIN_WIDTH : event.key === "End" ? railMaxWidth() : null;
    if (next === null) return;
    event.preventDefault();
    setWidth(clampRailWidth(next));
  };
  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    drag.current = { x: event.clientX, width: current() };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    if (drag.current) setWidth(clampRailWidth(drag.current.width + event.clientX - drag.current.x));
  };
  const endDrag = () => { drag.current = null; };
  return <>
    <nav ref={navRef} className="session-page-rail auto-hide-scrollbar" aria-label="Session pages" style={width === null ? undefined : { width }}>{children}</nav>
    <div className="session-page-rail-handle" role="separator" aria-orientation="vertical" aria-label="Resize page rail" tabIndex={0}
      aria-valuemin={RAIL_MIN_WIDTH} aria-valuemax={railMaxWidth()} aria-valuenow={rendered ?? width ?? RAIL_DEFAULT_WIDTH}
      onKeyDown={onKeyDown} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag} />
  </>;
}

/** Lays the rail beside the session workspace; without a rail the workspace renders unchanged. */
export function SessionPageRailFrame({ rail, children }: { readonly rail: ReactNode; readonly children: ReactNode }) {
  if (rail === null) return <>{children}</>;
  return <div className="session-page-rail-frame">
    <ResizablePageRail>{rail}</ResizablePageRail>
    {children}
  </div>;
}
