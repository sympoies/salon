import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { normalizeSessionModelSettings, type SessionModelSettings } from "@agent-console/shared/session-model";
import type { AgentSessionContextUsage } from "@agent-console/shared/api";
import { formatContextUsage } from "./contextUsage.ts";
import { useDisplayDefaults } from "./extensions.tsx";

type SessionModelDisplay = SessionModelSettings & {
  readonly context_usage?: AgentSessionContextUsage | null;
  readonly turn_state?: { readonly phase?: string } | null;
};

export function SessionModelBadge({ session, interactive = true }: { readonly session: SessionModelDisplay; readonly interactive?: boolean }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const popoverRef = useRef<HTMLSpanElement>(null);
  const popoverId = useId();
  const close = useCallback(() => { if (timerRef.current !== null) clearTimeout(timerRef.current); timerRef.current = null; setOpen(false); }, []);
  useEffect(() => () => { if (timerRef.current !== null) clearTimeout(timerRef.current); }, []);
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      const badge = rootRef.current?.getBoundingClientRect();
      const popover = popoverRef.current;
      if (!badge || !popover) return;
      const panel = popover.getBoundingClientRect();
      popover.style.left = `${Math.max(8, Math.min(badge.left, window.innerWidth - panel.width - 8))}px`;
      popover.style.top = `${Math.max(8, Math.min(badge.bottom + 6, window.innerHeight - panel.height - 8))}px`;
    };
    position();
    // The badge text and the panel are both live, so either can change size while the panel is
    // open. Reposition on a size change, or a longer label pushes the open panel past the bottom.
    const observer = typeof window.ResizeObserver === "function" ? new window.ResizeObserver(position) : null;
    if (rootRef.current) observer?.observe(rootRef.current);
    if (popoverRef.current) observer?.observe(popoverRef.current);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!rootRef.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); close(); } };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [close, open]);
  const { models } = useDisplayDefaults();
  const settings = normalizeSessionModelSettings(session);
  const display = settings.model ? models.get(settings.model) : undefined;
  const shownModel = display?.label ?? settings.model ?? "unknown";
  const label = settings.reasoning_effort ? `${shownModel} · ${settings.reasoning_effort}` : shownModel;
  const usage = formatContextUsage(session.context_usage, Date.now(), session.turn_state?.phase === "working",
    (model) => models.get(model)?.label);
  const title = [`Model · reasoning effort: ${label}`, ...(display?.detail ? [display.detail] : []), usage && `Context usage: ${usage.detail}`].filter(Boolean).join("\n");
  return (
    <span className="slot-meta session-model-badge" ref={rootRef} aria-label={`${label}${usage ? ` ${usage.text}` : ""}`}
      tabIndex={interactive ? 0 : undefined} aria-describedby={open ? popoverId : undefined} style={{ display: "flex" }}
      onPointerEnter={interactive ? event => { if (event.pointerType !== "mouse") return; if (timerRef.current !== null) clearTimeout(timerRef.current); timerRef.current = setTimeout(() => setOpen(true), 200); } : undefined}
      onPointerLeave={interactive ? event => { if (event.pointerType === "mouse") close(); } : undefined} onFocus={interactive ? () => setOpen(true) : undefined}
      onBlur={interactive ? close : undefined}
      onClick={interactive ? event => { event.stopPropagation(); if (timerRef.current !== null) clearTimeout(timerRef.current); timerRef.current = null; setOpen(true); } : undefined}>
      <span className="session-model-name">{shownModel}</span>
      {settings.reasoning_effort ? <span className="session-model-effort">{` · ${settings.reasoning_effort}`}</span> : null}
      {usage ? (
        <span data-context-usage="true" style={{ flex: "none", whiteSpace: "nowrap", ...(usage.stale ? { opacity: 0.55 } : {}) }}>
          <span data-context-sep="true">{" · "}</span>
          {usage.percentText}
          <span data-context-tokens="true">{` ${usage.tokensText}`}</span>
        </span>
      ) : null}
      {open && rootRef.current ? createPortal(<span className="session-activity-popover session-model-popover" ref={popoverRef} id={popoverId} role="tooltip">{title}</span>, document.body) : null}
    </span>
  );
}
