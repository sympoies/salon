import type { ReactNode } from "react";
import { AgentBadge } from "./AgentBadge.tsx";
import type { SessionPageSlice } from "./sessionListNavigation.ts";

export interface SessionPageIndexProps {
  readonly pages: readonly SessionPageSlice[];
  readonly currentPage: number;
  /** "menu" renders menu items for the page picker; "rail" renders plain buttons for the side rail. */
  readonly variant: "menu" | "rail";
  /** Choosing a page or one of its sessions lands on that page. */
  readonly onSelect: (page: number, sessionKey?: string) => void;
}

/** Pages with the sessions on each, shared by the page picker menu and the left page rail. */
export function SessionPageIndex({ pages, currentPage, variant, onSelect }: SessionPageIndexProps) {
  const role = variant === "menu" ? "menuitem" : undefined;
  return <>{pages.map(({ page, sessions }) => <div key={page} className="session-page-index-group">
    <button type="button" role={role} className="control-menu slot-menu-item session-page-index-page" aria-current={page === currentPage ? "true" : undefined}
      onClick={() => onSelect(page)}>Page {page}</button>
    {sessions.map(session => <button key={session.key} type="button" role={role} className="control-menu slot-menu-item session-page-index-session"
      title={session.label} aria-label={session.label} onClick={() => onSelect(page, session.key)}>
      <AgentBadge agent={session.agent} decorative /><span className="session-page-index-title">{session.label}</span>
    </button>)}
  </div>)}</>;
}

/** Lays the rail beside the session workspace; without a rail the workspace renders unchanged. */
export function SessionPageRailFrame({ rail, children }: { readonly rail: ReactNode; readonly children: ReactNode }) {
  if (rail === null) return <>{children}</>;
  return <div className="session-page-rail-frame">
    <nav className="session-page-rail" aria-label="Session pages">{rail}</nav>
    {children}
  </div>;
}
