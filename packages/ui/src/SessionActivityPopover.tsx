import { CloseIcon } from "./icons.tsx";
import { IconButton } from "./IconButton.tsx";
import { usePromptDeliveryFailure } from "./promptDelivery.ts";
import {CardStatusIcon} from "./CardStatusIcon.tsx";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type MouseEvent,
} from "react";
import type { TerminalConnectionStatus } from "./TerminalPane.tsx";
import {
  buildSessionActivityDetails,
  completionAcknowledgementKey,
  formatActivityHeaderText,
  formatActivityDuration,
  cardActivityPresentation,
  selectSessionActivity,
  type SelectSessionActivityInput,
} from "./sessionActivity.ts";
import { sessionKey } from "./layout.ts";
import { localStorageGetItem, localStorageSetItem } from "./storage.ts";
import { DASHBOARD_ATTENTION_REASON, type DashboardSession } from "./types.ts";
import { useSharedClock } from "./useSharedClock.ts";
import { useTooltip } from "./useTooltip.tsx";
import type { ActivityDeliveryState } from "./activityStream.ts";
import { writeTerminalClipboardText } from "./terminalClipboard.ts";
import { getSessionInfo, type SessionInfo } from "./api.ts";
import { useDisplayDefaults } from "./extensions.tsx";
import type { SessionLineageRef } from "@agent-console/shared/lineage";

const PREVIEW_DELAY_MS = 260;
const PREVIEW_CLOSE_MS = 120;
const COMPLETION_ACK_STORAGE = "agent-console.activity-acknowledgements.v1";
const MAX_COMPLETION_ACKNOWLEDGEMENTS = 256;
let completionAcknowledgementCache: Record<string, string> | null = null;

function loadCompletionAcknowledgements(): Record<string, string> {
  if (completionAcknowledgementCache) return completionAcknowledgementCache;
  const raw = localStorageGetItem(COMPLETION_ACK_STORAGE);
  if (!raw || raw.length > 256 * 1024) {
    completionAcknowledgementCache = {};
    return completionAcknowledgementCache;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      completionAcknowledgementCache = {};
      return completionAcknowledgementCache;
    }
    completionAcknowledgementCache = Object.fromEntries(
      Object.entries(parsed)
        .filter((entry): entry is [string, string] =>
          entry[0].length <= 1024 && typeof entry[1] === "string" && entry[1].length <= 2048)
        .slice(-MAX_COMPLETION_ACKNOWLEDGEMENTS),
    );
  } catch {
    completionAcknowledgementCache = {};
  }
  return completionAcknowledgementCache;
}

function readCompletionAcknowledgement(key: string): string | null {
  return loadCompletionAcknowledgements()[key] ?? null;
}

const completionAcknowledgementListeners = new Set<() => void>();
function subscribeCompletionAcknowledgements(listener: () => void): () => void {
  completionAcknowledgementListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== COMPLETION_ACK_STORAGE) return;
    completionAcknowledgementCache = null;
    listener();
  };
  const target = window;
  target.addEventListener("storage", onStorage);
  return () => {
    completionAcknowledgementListeners.delete(listener);
    target.removeEventListener("storage", onStorage);
  };
}

/** The device-local acknowledged completion of one session; every surface showing it re-renders on a write. */
function useCompletionAcknowledgement(session: DashboardSession): string | null {
  const key = sessionKey(session);
  return useSyncExternalStore(subscribeCompletionAcknowledgements, () => readCompletionAcknowledgement(key), () => null);
}

function writeCompletionAcknowledgement(key: string, value: string): boolean {
  const entries = Object.entries(loadCompletionAcknowledgements())
    .filter(([entryKey]) => entryKey !== key)
    .slice(-(MAX_COMPLETION_ACKNOWLEDGEMENTS - 1));
  entries.push([key, value]);
  const next = Object.fromEntries(entries);
  if (!localStorageSetItem(COMPLETION_ACK_STORAGE, JSON.stringify(next))) return false;
  completionAcknowledgementCache = next;
  for (const listener of completionAcknowledgementListeners) listener();
  return true;
}

/** Returns the action that opens the referenced session, or undefined when the console does not list it. */
export type SessionOpener = (ref: SessionLineageRef) => (() => void) | undefined;

export interface SessionActivityPopoverProps {
  readonly session: DashboardSession;
  readonly machineReachable: boolean;
  readonly focused: boolean;
  /** The selected pane in the grid: reading it acknowledges its completed turn, as focusing does. */
  readonly selected?: boolean;
  readonly terminalStatus?: TerminalConnectionStatus;
  readonly clockActive?: boolean;
  readonly nowMs?: number;
  readonly monotonicNowMs?: number;
  readonly activityDeliveryState?: ActivityDeliveryState;
  readonly onOpenChange?: (open: boolean) => void;
  readonly sessionOpener?: SessionOpener;
}

function ActivityIdentityRow({ label, value, copyLabel, onCopyStart }: {
  readonly label: string;
  readonly value?: string;
  readonly copyLabel: string;
  readonly onCopyStart: () => void;
}) {
  const [copyState, setCopyState] = useState<"copying" | "copied" | "failed" | null>(null);
  const copy = async () => {
    if (!value || copyState === "copying") return;
    onCopyStart();
    setCopyState("copying");
    try {
      await writeTerminalClipboardText(value);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };
  return <span className="session-activity-row">
    <span className="session-activity-label">{label}</span>
    <span className="session-activity-value">
      {value ? <button type="button" className="control-reference session-activity-id-copy" aria-label={copyLabel}
        title={copyLabel} aria-disabled={copyState === "copying"}
        onClick={event => { event.stopPropagation(); void copy(); }}>{value}</button> : "Unavailable"}
      {copyState ? <span className="session-activity-copy-feedback" role="status">
        {copyState === "copying" ? "Copying…" : copyState === "copied" ? "Copied" : "Copy failed. Select and copy manually."}
      </span> : null}
    </span>
  </span>;
}

/** Mounted only while the panel is open; shows nothing until the edge answers, and nothing when it cannot. */
function SessionLineageRows({ machine, id, createdAt, sessionOpener, onOpenSession }: {
  readonly machine: string;
  readonly id: string;
  readonly createdAt: string;
  readonly sessionOpener?: SessionOpener;
  readonly onOpenSession: () => void;
}) {
  const [info, setInfo] = useState<SessionInfo | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void getSessionInfo({ machine, id, created_at: createdAt }, controller.signal)
      .then(result => { if (!controller.signal.aborted) setInfo(result); });
    return () => controller.abort();
  }, [machine, id, createdAt]);
  const sessionRow = (label: string, ref: SessionLineageRef | undefined) => {
    if (!ref) return null;
    const openSession = sessionOpener?.(ref);
    return <span className="session-activity-row">
      <span className="session-activity-label">{label}</span>
      <span className="session-activity-value">
        {openSession ? <button type="button" className="control-reference session-activity-session-link"
          aria-label={`Open ${label.toLowerCase()} session ${ref.session_id}`}
          onClick={event => { event.stopPropagation(); onOpenSession(); openSession(); }}>{ref.session_id}</button> : ref.session_id}
      </span>
    </span>;
  };
  const source = info?.badgeSource;
  return <>
    {sessionRow("Parent", info?.parent)}
    {sessionRow("Opener", info?.opener)}
    {source ? <span className="session-activity-row">
      <span className="session-activity-label">Badge source</span>
      <span className="session-activity-value">
        {source.kind === "role" ? `Explicit role (${source.role})` : `Derived from parent (depth ${source.depth})`}
      </span>
    </span> : null}
  </>;
}

export function usePreviewPinnedPopover(onOpenChange?: (open: boolean) => void) {
  const [open, setOpenState] = useState(false);
  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  }, [onOpenChange]);
  const [pinned, setPinned] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLSpanElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const popoverId = useId();

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    openTimerRef.current = null;
    closeTimerRef.current = null;
  }, []);
  const close = useCallback(() => {
    clearTimers();
    setOpen(false);
    setPinned(false);
  }, [clearTimers, setOpen]);
  const pin = useCallback(() => {
    clearTimers();
    setOpen(true);
    setPinned(true);
  }, [clearTimers, setOpen]);
  const preview = useCallback(() => {
    if (pinned) return;
    clearTimers();
    openTimerRef.current = window.setTimeout(() => setOpen(true), PREVIEW_DELAY_MS);
  }, [clearTimers, pinned, setOpen]);
  const scheduleClose = useCallback(() => {
    if (pinned) return;
    clearTimers();
    closeTimerRef.current = window.setTimeout(() => setOpen(false), PREVIEW_CLOSE_MS);
  }, [clearTimers, pinned, setOpen]);
  const onClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    clearTimers();
    const next = !pinned;
    setPinned(next);
    setOpen(next);
  }, [clearTimers, pinned, setOpen]);
  const onBlur = useCallback((event: FocusEvent<HTMLSpanElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) scheduleClose();
  }, [scheduleClose]);

  // Absolute desktop panels can extend left of the viewport when their
  // trigger is in the first slot. Mobile panels already use safe-area insets.
  useLayoutEffect(() => {
    if (!open) return;
    const popover = popoverRef.current;
    const root = rootRef.current;
    if (!popover || !root) return;
    const reposition = () => {
      popover.style.transform = "";
      if (window.getComputedStyle(popover).position !== "absolute") return;
      const rect = popover.getBoundingClientRect();
      const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
      const left = Math.max(8, Math.min(rect.left, viewportWidth - rect.width - 8));
      const offset = left - rect.left;
      if (offset !== 0) popover.style.transform = `translateX(${offset}px)`;
    };
    reposition();
    const observer = typeof window.ResizeObserver === "function"
      ? new window.ResizeObserver(reposition)
      : null;
    observer?.observe(root);
    observer?.observe(popover);
    window.addEventListener("resize", reposition);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", reposition);
    };
  }, [open]);

  useEffect(() => clearTimers, [clearTimers]);
  useEffect(() => () => onOpenChange?.(false), [onOpenChange]);
  useEffect(() => {
    if (open && pinned) {
      clearTimers();
      const popover = popoverRef.current;
      if (!popover?.contains(document.activeElement)) popover?.focus();
    }
  }, [open, pinned, clearTimers]);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        close();
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [close, open]);

  return {
    open,
    pinned,
    popoverId,
    rootRef,
    triggerRef,
    popoverRef,
    preview,
    scheduleClose,
    close,
    onClick,
    onBlur,
    pin,
  };
}

// A dismissal lives only while this session incarnation has a mounted card or index entry.
const attentionDismissals = new Map<string, { key: string | null; listeners: Set<() => void> }>();

function useAttentionDismissal(session: DashboardSession) {
  const identity = JSON.stringify([sessionKey(session), session.session_incarnation]);
  const subscribe = useCallback((listener: () => void) => {
    let entry = attentionDismissals.get(identity);
    if (!entry) {
      entry = { key: null, listeners: new Set() };
      attentionDismissals.set(identity, entry);
    }
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      if (!entry.listeners.size) attentionDismissals.delete(identity);
    };
  }, [identity]);
  const dismissedAttentionKey = useSyncExternalStore(subscribe, () => attentionDismissals.get(identity)?.key ?? null, () => null);
  function dismissAttention(key: string | undefined) {
    const entry = attentionDismissals.get(identity);
    if (!entry || !key) return;
    entry.key = key;
    for (const listener of entry.listeners) listener();
  }
  return { dismissedAttentionKey, dismissAttention };
}

function useActivityPill(input: SelectSessionActivityInput, surface: "card" | "page" = "card") {
  const { session, machineReachable, nowMs: effectiveNowMs } = input;
  const { dismissedAttentionKey, dismissAttention } = useAttentionDismissal(session);
  const effective = selectSessionActivity({ ...input, dismissedAttentionKey });
  const promptFailure = usePromptDeliveryFailure(session);
  const presentation = cardActivityPresentation(effective, session, machineReachable, promptFailure);
  const statusClass = (presentation.state === "working" || presentation.state === "waiting")
    && (presentation.group === "working" || presentation.group === "waiting")
    ? presentation.group : presentation.state;
  const iconState = statusClass === "working" ? "working" : statusClass === "waiting" ? "waiting"
    : statusClass === "unknown" ? "unknown" : statusClass === "completed" ? "completed"
      : statusClass === "stopped" ? "stopped" : "blocked";
  const activityClass = effective.kind === "unresponsive" && !presentation.headerText ? presentation.state : effective.kind;
  const timerNow = promptFailure ? effectiveNowMs : effective.observationNowMs ?? effectiveNowMs;
  const duration = surface === "page" && formatActivityDuration(presentation.timerStartedAt, timerNow);
  const statusDescription = duration ? `${presentation.description} · ${duration}` : presentation.description;
  const className = `control-counter session-activity-trigger activity-${activityClass} card-state-${statusClass}`;
  const contents = <>
    <span className="session-activity-marker" aria-hidden="true">
      <CardStatusIcon state={iconState} />
    </span>
    <span className="session-activity-text">
      {formatActivityHeaderText(presentation, timerNow, surface)}
    </span>
  </>;
  return { effective, statusDescription, className, contents, dismissAttention };
}

// The enclosing page control owns the row's interaction. Only the indicator subscribes to the shared clock.
// A completed turn's check is its own button when `ackLabel` is given, a sibling of the page button.
export const SessionActivityIndicator = memo(function SessionActivityIndicator({
  session, machineReachable, activityDeliveryState, clockActive = true, ackLabel,
}: Pick<SessionActivityPopoverProps, "session" | "machineReachable" | "activityDeliveryState" | "clockActive"> & {
  readonly ackLabel?: string;
}) {
  const nowMs = useSharedClock(clockActive);
  const acknowledgedCompletionKey = useCompletionAcknowledgement(session);
  const { className, statusDescription, contents } = useActivityPill({
    session, machineReachable, activityDeliveryState, nowMs, focused: false, acknowledgedCompletionKey,
  }, "page");
  const completionKey = completionAcknowledgementKey(session);
  const { triggerProps, tooltip } = useTooltip("Mark as seen");
  if (ackLabel && completionKey && className.includes("card-state-completed")) {
    return <button type="button" {...triggerProps} className={`${className} session-activity-fixed session-activity-ack`}
      aria-label={ackLabel} onClick={(event) => { event.stopPropagation(); writeCompletionAcknowledgement(sessionKey(session), completionKey); }}>
      {contents}{tooltip}
    </button>;
  }
  return <span className={`${className} session-activity-fixed`} role="img" title={statusDescription} aria-label={statusDescription}>
    {contents}
  </span>;
});

export function SessionActivityPopover({
  session,
  machineReachable,
  focused,
  selected = false,
  terminalStatus,
  clockActive = true,
  nowMs,
  monotonicNowMs,
  activityDeliveryState,
  onOpenChange,
  sessionOpener,
}: SessionActivityPopoverProps) {
  const acknowledgementSessionKey = sessionKey(session);
  const completionKey = completionAcknowledgementKey(session);
  const acknowledgedCompletionKey = useCompletionAcknowledgement(session);
  const {
    open,
    pinned,
    popoverId,
    rootRef,
    triggerRef,
    popoverRef,
    preview,
    scheduleClose,
    close,
    onClick,
    onBlur,
    pin,
  } = usePreviewPinnedPopover(onOpenChange);
  const sharedNowMs = useSharedClock(clockActive && nowMs === undefined);
  const effectiveNowMs = nowMs ?? sharedNowMs;
  useEffect(() => {
    if ((focused || selected) && completionKey) writeCompletionAcknowledgement(acknowledgementSessionKey, completionKey);
  }, [acknowledgementSessionKey, completionKey, focused, selected]);
  const { effective, statusDescription, className, contents, dismissAttention } = useActivityPill({
    session,
    machineReachable,
    focused,
    terminalStatus,
    nowMs: effectiveNowMs,
    monotonicNowMs,
    activityDeliveryState,
    acknowledgedCompletionKey,
  });

  const provider = session.provider_resume?.provider || session.agent;
  const providerName = provider === "codex" ? "Codex" : provider === "claude" ? "Claude" : provider;
  const { models } = useDisplayDefaults();
  const details = open
    ? buildSessionActivityDetails({
        session,
        effective,
        machineReachable,
        focused,
        terminalStatus,
        nowMs: effectiveNowMs,
        monotonicNowMs,
        activityDeliveryState,
        models,
      })
    : [];


  return (
    <span
      className="slot-meta session-activity-root"
      ref={rootRef}
      onMouseEnter={preview}
      onMouseLeave={scheduleClose}
      onFocus={preview}
      onBlur={onBlur}
    >
      <button
        type="button"
        ref={triggerRef}
        className={className}
        aria-label={`Session activity: ${statusDescription}`}
        title={statusDescription}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-describedby={open && !pinned ? popoverId : undefined}
        onClick={onClick}
      >
        {contents}
      </button>
      {open ? (
        <span
          className={`session-activity-popover ${pinned ? "is-pinned" : "is-preview"}`}
          ref={popoverRef}
          id={popoverId}
          role={pinned ? "dialog" : "tooltip"}
          tabIndex={pinned ? -1 : undefined}
          aria-label="Session activity details"
        >
          <span className="session-activity-group">
            <span className="session-activity-group-title">Identifiers</span>
            <ActivityIdentityRow key={`managed:${session.id}`} label="Agent-session ID" value={session.id}
              copyLabel="Copy Agent-session ID" onCopyStart={pin} />
            <ActivityIdentityRow key={`provider:${session.provider_resume?.session_id ?? ""}`}
              label={`Provider session ID (${providerName})`} value={session.provider_resume?.session_id}
              copyLabel={`Copy ${providerName} provider session ID`} onCopyStart={pin} />
            {session.created_at ? <SessionLineageRows key={JSON.stringify([session.machine, session.id, session.created_at])}
              machine={session.machine} id={session.id} createdAt={session.created_at}
              sessionOpener={sessionOpener} onOpenSession={close} /> : null}
          </span>
          {session[DASHBOARD_ATTENTION_REASON] && <span className="session-activity-group">
            <span className="session-activity-group-title">Needs attention</span>
            <span className="session-activity-value">{session[DASHBOARD_ATTENTION_REASON]}</span>
          </span>}
          {effective.attentionText ? <span className="session-activity-attention">
            <span>{effective.attentionText}</span>
            <IconButton preset="compact" type="button" className="session-activity-attention-dismiss" aria-label="Dismiss the input-requested notice" onClick={event=>{event.stopPropagation();dismissAttention(effective.attentionDismissKey)}}><CloseIcon /></IconButton>
          </span> : null}
          {details.map((group) => (
            <span className="session-activity-group" key={group.title}>
              <span className="session-activity-group-title">{group.title}</span>
              {group.rows.map((row) => (
                <span className="session-activity-row" key={`${group.title}:${row.label}`}>
                  <span className="session-activity-label">{row.label}</span>
                  <span className="session-activity-value">{row.value}</span>
                </span>
              ))}
            </span>
          ))}
        </span>
      ) : null}
    </span>
  );
}
