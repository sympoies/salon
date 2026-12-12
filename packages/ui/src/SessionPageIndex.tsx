import type { ReactNode } from "react";
import { AgentBadge } from "./AgentBadge.tsx";
import type { SessionPageSlice } from "./sessionListNavigation.ts";

export interface SessionPageIndexProps {
  readonly pages: readonly SessionPageSlice[];
  readonly currentPage: number;
  /** "menu" renders menu items for the page picker; "rail" renders plain buttons for the side rail. */
  readonly variant: "menu" | "rail";
  /** Choosing a page lands on it; its sessions are listed inside the one target. */
  readonly onSelect: (page: number) => void;
}

/** Pages with the sessions on each, shared by the page picker menu and the left page rail. */
export function SessionPageIndex({ pages, currentPage, variant, onSelect }: SessionPageIndexProps) {
  const role = variant === "menu" ? "menuitem" : undefined;
  return <>{pages.map(({ page, sessions }, index) => <button key={page} type="button" role={role}
    className={`control-menu slot-menu-item session-page-index-group${index % 2 ? " is-alt" : ""}`} aria-current={page === currentPage ? "true" : undefined}
    aria-label={`Page ${page}: ${sessions.map(session => session.label).join(", ")}`} onClick={() => onSelect(page)}>
    <span className="session-page-index-page">Page {page}</span>
    {sessions.map(session => <span key={session.key} className="session-page-index-session" title={session.label}>
      <AgentBadge agent={session.agent} decorative /><span className="session-page-index-title">{session.label}</span>
    </span>)}
  </button>)}</>;
}

/** Lays the rail beside the session workspace; without a rail the workspace renders unchanged. */
export function SessionPageRailFrame({ rail, children }: { readonly rail: ReactNode; readonly children: ReactNode }) {
  if (rail === null) return <>{children}</>;
  return <div className="session-page-rail-frame">
    <nav className="session-page-rail" aria-label="Session pages">{rail}</nav>
    {children}
  </div>;
}
