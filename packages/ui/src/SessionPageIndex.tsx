import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useAutoHideScrollbar } from "./autoHideScrollbar.ts";
import { SessionActivityIndicator } from "./SessionActivityPopover.tsx";
import type { ActivityDeliveryState } from "./activityStream.ts";
import { AgentBadge } from "./AgentBadge.tsx";
import { SessionBadges } from "./extensions.tsx";
import { useSessionRow, type RowElement } from "./sessionRowPreference.ts";
import { RepoBadge } from "./RepoBadge.tsx";
import type { MachineColorMap } from "./machineColors.ts";
import { useTooltip } from "./useTooltip.tsx";
import type { SessionPageEntry, SessionPageSlice } from "./sessionListNavigation.ts";

export interface SessionPageIndexProps {
  readonly pages: readonly SessionPageSlice[];
  readonly currentPage: number;
  /** "menu" renders menu items for the page picker; "rail" renders plain buttons for the side rail. */
  readonly variant: "menu" | "rail";
  readonly activity?: {
    readonly reachableMachineNames: ReadonlySet<string>;
    readonly activityDeliveryByMachine: ReadonlyMap<string, ActivityDeliveryState>;
    readonly clockActive: boolean;
  };
  readonly machineColors: MachineColorMap;
  /** Choosing a page lands on it; its sessions are listed inside the one target. */
  readonly onSelect: (page: number) => void;
}

const chipLabel = (entry: SessionPageEntry) => [entry.label, entry.session.role, entry.repo].filter(Boolean).join(" · ");

let badgeMeasureContext: CanvasRenderingContext2D | null;
// The rail decides the repo badge once for all of its rows (#1085): every row keeps its badge when even the
// tightest row fits the fixed items, the four-character badge minimum and the title minimum beside them, so
// neighbouring rows never disagree because one title is longer. Each pass measures from the current layout
// and reads nothing the previous decision wrote, and a hidden badge is display:none, so the title follows the
// previous item with no gap. Watching the row and its other items covers a rail resize as well as a title or
// role change.
interface BadgeRowRoom { readonly badge: HTMLElement; readonly room: number; readonly floor: number }
// Every row's observer funnels into one scheduled pass per rail per frame: a rail resize fires every row's
// observer at once, and running the whole decision from each callback would measure every row once per row
// (the #1085 review found this quadratic on resize). The first row of a rail decides synchronously so the
// first paint is already correct; later callbacks coalesce into a single pass on the next frame.
const railBadgePasses = new WeakMap<HTMLElement, { scheduled: boolean }>();
function observeRepoBadge(row: HTMLSpanElement | null) {
  if (!row) return;
  const rail = row.closest<HTMLElement>(".session-page-rail");
  if (!rail || typeof ResizeObserver === "undefined") return;
  const context = badgeMeasureContext ??= document.createElement("canvas").getContext("2d");
  if (!context) return;
  const measure = (item: HTMLSpanElement): BadgeRowRoom | null => {
    const badge = item.querySelector<HTMLElement>(".repo-badge");
    const title = item.querySelector<HTMLElement>(".session-page-index-title");
    if (!badge || !title) return null;
    const style = window.getComputedStyle(badge);
    context.font = style.font;
    const text = badge.textContent ?? "";
    const label = Array.from(text);
    // Four characters and an ellipsis, or the whole label when that is narrower.
    const needed = Math.min(context.measureText(text).width, context.measureText(label.length > 4 ? label.slice(0, 4).join("") + "…" : text).width);
    const chrome = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"].reduce((sum, key) => sum + parseFloat(style[key as "paddingLeft"]), 0);
    const rowStyle = window.getComputedStyle(item);
    // The fixed items keep their natural width (scrollWidth ignores the row's overflow), the title keeps its
    // stylesheet minimum, and the gaps count the badge in the layout being decided, whatever the badge shows now.
    const fixed = [...item.children].reduce((sum, child) => child === badge || child === title ? sum : sum + child.scrollWidth, 0);
    const available = item.clientWidth - parseFloat(rowStyle.paddingLeft) - parseFloat(rowStyle.paddingRight) - (item.children.length - 1) * parseFloat(rowStyle.columnGap);
    return { badge, room: available - fixed - parseFloat(window.getComputedStyle(title).minWidth), floor: needed + chrome };
  };
  const decide = () => {
    const rooms = [...rail.querySelectorAll<HTMLSpanElement>(".session-page-index-session")]
      .map(measure)
      .filter((item): item is BadgeRowRoom => item !== null);
    const show = rooms.length > 0 && rooms.every(item => item.room >= item.floor - 1);
    for (const item of rooms) {
      item.badge.hidden = !show;
      // The floor keeps a visible badge at four characters while the title and role chip give way first. One
      // extra pixel so the enforced minimum is visible in glyphs too: at exactly the floor width, sub-pixel
      // rounding can ellipsize the label one character early.
      item.badge.style.minWidth = show ? `${item.floor + 1}px` : "";
    }
  };
  let pass = railBadgePasses.get(rail);
  if (!pass) {
    pass = { scheduled: false };
    railBadgePasses.set(rail, pass);
    decide();
  }
  const shared = pass;
  const schedule = () => {
    if (shared.scheduled) return;
    shared.scheduled = true;
    requestAnimationFrame(() => { shared.scheduled = false; decide(); });
  };
  const observer = new ResizeObserver(schedule);
  const badge = row.querySelector<HTMLElement>(".repo-badge");
  for (const element of [row, ...Array.from(row.children)]) if (element !== badge) observer.observe(element);
  return () => observer.disconnect();
}

// All page strips share a width. Reserve a trailing count only when the full page cannot fit.
function pageChipCapacity(strip: HTMLElement) {
  const style = getComputedStyle(strip);
  const gap = parseFloat(style.columnGap);
  // The menu is as wide as its visible chips, so size against its cap; otherwise hiding chips would shrink the menu and hide more.
  const menu = strip.closest<HTMLElement>(".session-list-page-menu");
  const cap = menu ? parseFloat(getComputedStyle(menu).maxWidth) : NaN;
  const available = Number.isFinite(cap) ? cap - (menu!.offsetWidth - strip.clientWidth) : strip.clientWidth;
  const width = available - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const chip = parseFloat(getComputedStyle(strip.firstElementChild!).minWidth);
  const count = parseFloat(style.fontSize) * 2;
  return {
    full: Math.floor((width + gap) / (chip + gap)),
    withCount: Math.max(1, Math.floor((width - count) / (chip + gap))),
  };
}

export function PageIndexElement({ id, entry, machineColors, activity }: {
  readonly id: RowElement;
  readonly entry: SessionPageEntry;
  readonly machineColors: MachineColorMap;
  readonly activity?: SessionPageIndexProps["activity"];
}) {
  switch (id) {
    case "status": return <SessionActivityIndicator session={entry.session} clockActive={activity?.clockActive} ackLabel={`Mark ${entry.label} as seen`}
      machineReachable={activity?.reachableMachineNames.has(entry.session.machine) ?? true}
      activityDeliveryState={activity?.activityDeliveryByMachine.get(entry.session.machine) ?? "polling"} />;
    case "agent": return <AgentBadge agent={entry.agent} decorative />;
    case "role": return <SessionBadges item={entry.session} surface="page-index" />;
    case "repo": return <RepoBadge label={entry.repo} machine={entry.session.machine} machineColors={machineColors} singleLine ownTooltip={false} />;
    case "title": return <span className="session-page-index-title">{entry.label}</span>;
  }
}

/** One session row. The hover text is the shared tooltip; the row's button already carries the full text as its description.
 * Both variants show the session badges on the shared "page-index" surface (#1098) and the repo badge the
 * setting orders (#1027); only the rail decides badge fit from its fixed width, the menu widths follow its
 * chips, so from 420px up a menu badge yields space by truncating and below that width it hides whole, as
 * the rail hides it. */
function PageIndexRow({ entry, elements, machineColors, activity }: {
  readonly entry: SessionPageEntry;
  readonly elements: readonly RowElement[];
  readonly machineColors: MachineColorMap;
  readonly activity: SessionPageIndexProps["activity"];
}) {
  const { triggerProps, tooltip } = useTooltip(chipLabel(entry));
  // Reattach when the set of fixed items changes so newly shown items are measured too.
  const observe = useCallback((row: HTMLSpanElement | null) => observeRepoBadge(row), [elements]);
  return <span ref={elements.includes("repo") ? observe : undefined} className="session-page-index-session" {...triggerProps}>
    {elements.map(id => <PageIndexElement key={id} id={id} entry={entry} machineColors={machineColors} activity={activity} />)}
    {tooltip}
  </span>;
}

function PageIndexMore({ entries }: { readonly entries: readonly SessionPageEntry[] }) {
  const { triggerProps, tooltip } = useTooltip(entries.map(chipLabel).join(", "));
  return <span className="session-page-index-more" {...triggerProps}>+{entries.length}{tooltip}</span>;
}

/** Pages with the sessions on each, shared by the page picker menu and the left page rail. */
export function SessionPageIndex({ pages, currentPage, variant, machineColors, activity, onSelect }: SessionPageIndexProps) {
  const menu = variant === "menu";
  const row = useSessionRow();
  const elements = useMemo(() => row.order.filter(id => id === "title" || !row.hidden.includes(id)), [row]);
  const strip = useRef<HTMLSpanElement>(null);
  const [capacity, setCapacity] = useState<ReturnType<typeof pageChipCapacity> | null>(null);
  useIsomorphicLayoutEffect(() => {
    const element = strip.current;
    if (!element?.firstElementChild || typeof ResizeObserver === "undefined") return;
    const update = () => setCapacity(previous => {
      const next = pageChipCapacity(element);
      return previous && previous.full === next.full && previous.withCount === next.withCount ? previous : next;
    });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [menu, pages]);

  // Each subgrid spans the same tracks, including the overflow count when needed.
  const largest = menu ? pages.reduce((max, page) => Math.max(max, page.sessions.length), 1) : 0;
  const columns = capacity && largest > capacity.full ? capacity.withCount + 1 : largest;
  return <>{pages.map(({ page, sessions }, index) => {
    const visible = menu && capacity && sessions.length > capacity.full ? sessions.slice(0, capacity.withCount) : sessions;
    const rows = visible.map(session => <PageIndexRow key={session.key} entry={session} elements={elements} machineColors={machineColors} activity={activity} />);
    // The page button covers the group and the rows sit above it, so a row's own acknowledge button is a sibling of the
    // page button, never inside it. A click on a row lands on the group and selects the page like a click on the button.
    return <div key={page} style={menu ? { gridColumn: `1 / span ${columns}` } : undefined} className={`control-menu slot-menu-item session-page-index-group${index % 2 ? " is-alt" : ""}${page === currentPage ? " is-current" : ""}`}
      onClick={() => onSelect(page)}>
      <button type="button" role={menu ? "menuitem" : undefined} className="session-page-index-hit" aria-current={page === currentPage ? "true" : undefined}
        aria-label={`Page ${page}: ${sessions.map(session => session.label).join(", ")}`} aria-description={sessions.map(chipLabel).join(", ")} />
      <span className="session-page-index-page">Page {page}</span>
      {menu ? <span className="session-page-index-chips" ref={index === 0 ? strip : undefined}>
        {rows}
        {visible.length < sessions.length && <PageIndexMore entries={sessions.slice(visible.length)} />}
      </span> : rows}
    </div>;
  })}</>;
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
  return <div className="session-page-rail-frame">
    {rail !== null && <ResizablePageRail>{rail}</ResizablePageRail>}
    {children}
  </div>;
}
