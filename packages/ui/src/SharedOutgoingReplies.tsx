import { isActivityTurnWaitingPhase } from "@agent-console/shared/activity";
import { extractUploadedFiles } from "./attachmentPaths.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CLAUDE_COMPACTION_IN_PROGRESS, OUTBOX_COMPACTION_RETRY_EXHAUSTED,
  type SharedOutboxItem, type SharedOutboxState } from "@agent-console/shared/shared-outbox";
import { AUTH_QUARANTINED_CODE } from "./authQuarantine.ts";
import { listHistoryMessages } from "./api.ts";
import { TRANSCRIPT_CLOCK_SKEW_MS } from "./conversationOutbox.ts";
import { OutgoingBubble } from "./OutgoingBubble.tsx";
import { STRUCTURED_PROMPT_UNAVAILABLE_MESSAGE } from "./promptDelivery.ts";
import { useSharedOutbox, usesSharedOutbox } from "./sharedOutboxClient.ts";
import type { HistoryMessage, Session } from "./types.ts";

function refusalReason(item: SharedOutboxItem): string {
  switch (item.error_code ?? item.receipt?.code) {
    case OUTBOX_COMPACTION_RETRY_EXHAUSTED:
      return "Claude was still compacting when Salon last tried. Use Resend to try again.";
    case "composer-not-empty":
      return "Terminal has a draft. Clear it in the terminal, then Retry.";
    case "composer-unobservable":
      return item.receipt?.observation === "region-not-single-row"
        ? "Terminal has a multi-line draft. Send or clear it in the terminal, then Retry."
        : "Can't read the agent's input box. Check the terminal.";
    case "agent-blocked":
      return "The agent is waiting for permission or an answer.";
    case "busy":
      return "Slash commands need an idle session. Retry when the agent is idle.";
    case AUTH_QUARANTINED_CODE:
      return "Session is under authentication quarantine. Re-verify the account, then Retry.";
    case "outbox-authorization-changed":
      return "Your access to send this reply changed.";
    case "outbox-provider-changed":
      return "The session's current provider does not support replies.";
    case "structured-prompt-unavailable":
      return STRUCTURED_PROMPT_UNAVAILABLE_MESSAGE;
    case "keyed-prompt-unsupported":
    case "structured-prompt-unsupported":
      return "This session does not support reply delivery.";
    case "request-id-conflict":
      return "This delivery attempt conflicts with another reply.";
    default:
      return "The reply could not be sent.";
  }
}

/** Local echoes are immutable once sent. Provider receipts stay internal. */
/** One search for a consumed reply reads at most this many older pages, however often the conversation's cursor moves. */
const OLDER_PROOF_PAGES = 10;
/** A failed older read is retried after a growing pause, this many times. */
const OLDER_READ_ATTEMPTS = 3;

/** Where older history pages start: the conversation's own older cursor. */
export interface OlderHistory { readonly machine: string; readonly historyId: string; readonly cursor: string | undefined }

interface OlderSearch { readonly key: string; readonly root: string | undefined; readonly messages: readonly HistoryMessage[]; readonly cursor: string | undefined; readonly pages: number; readonly failures: number }

export function SharedOutgoingReplies({ session, messages: loaded = [], older, historyPending = false }: {
  readonly session: Session;
  readonly messages?: readonly HistoryMessage[];
  readonly older?: OlderHistory;
  readonly historyPending?: boolean;
}) {
  // Older pages are read only to prove replies; the visible conversation is unchanged (#785).
  // The cursor is a boundary in the transcript and moves as the newest page moves, so a new
  // cursor restarts the search from it (the rows read so far no longer touch the loaded page)
  // while the page budget carries on until a search ends.
  const conversationKey = older ? `${older.machine}/${older.historyId}` : "";
  const [extra, setExtra] = useState<OlderSearch>({ key: "", root: undefined, messages: [], cursor: undefined, pages: 0, failures: 0 });
  const paged: OlderSearch = extra.key !== conversationKey ? { key: conversationKey, root: older?.cursor, messages: [], cursor: older?.cursor, pages: 0, failures: 0 }
    : extra.root !== older?.cursor ? { ...extra, root: older?.cursor, messages: [], cursor: older?.cursor, failures: 0 } : extra;
  const messages = useMemo(() => {
    const held = new Set(loaded.map(message => message.id));
    return paged.messages.length ? [...paged.messages.filter(message => !held.has(message.id)), ...loaded] : loaded;
  }, [loaded, paged.messages]);
  const provider = session.provider_resume?.provider ?? session.agent;
  const deliveryLabel = {
    queued: "Sending",
    sending: "Sending",
    submitted: provider === "claude" ? "Queued for Claude; read after the current step."
      : provider === "codex" ? "Sent into the current turn."
      : "Handed to the agent",
    refused: "Refused",
    unknown: "Unknown outcome",
    command_dispatched: null,
    cancelled: null,
  } satisfies Record<SharedOutboxState, string | null>;
  const client = useSharedOutbox(session);
  const rows = client.targets(session);
  const retainedEdits = client.retainedEdits(session);
  const section = useRef<HTMLElement>(null);
  const following = useRef(true);
  // A provider receipt can precede the first history page. Keep the local
  // echo until this view actually has the matching user turn (#1094).
  const visibleRows = rows.map(row => {
    const current = row.target.incarnation === session.session_incarnation;
    const ambiguous = new Set<string>();
    const proven = current ? client.submittedProof(row, messages, ambiguous) : {};
    return { ...row, current, ambiguous, admissions: row.admissions.filter(item => !Object.hasOwn(proven, item.id)), items: client.outgoingItems(row).filter(item => item.state !== "cancelled" && item.state !== "command_dispatched" && !client.isDismissed(row, item)
      && (item.state !== "submitted" || current)
      // Transcript proof outranks an unsent or uncertain row, so no Retry can duplicate it (#181).
      && !Object.hasOwn(proven, item.id)) };
  });
  // A reply no loaded page can prove needs history back to its admission time. Until that search
  // ends (a page reaches before the reply, or no older page remains), nothing is known about it.
  const pendingSince = visibleRows.reduce((oldest, row) => row.current
    ? row.items.reduce((at, item) => ["submitted", "unknown", "refused"].includes(item.state) ? Math.min(at, item.created_at) : at, oldest) : oldest, Infinity);
  const earliestOf = (rows: readonly HistoryMessage[]) => rows.reduce((at, message) => Math.min(at, Date.parse(message.timestamp ?? "") || Infinity), Infinity);
  const searching = historyPending || (older !== undefined && paged.cursor !== undefined && pendingSince !== Infinity
    && earliestOf(messages) > pendingSince - TRANSCRIPT_CLOCK_SKEW_MS);
  // A search ends when its replies are proven, dismissed or resolved; the budget renews with the next one.
  useEffect(() => {
    if (pendingSince === Infinity && paged.pages !== 0) setExtra({ ...paged, pages: 0 });
  }, [pendingSince, paged.pages]);
  const canRead = !historyPending && searching && paged.pages < OLDER_PROOF_PAGES && paged.failures < OLDER_READ_ATTEMPTS;
  useEffect(() => {
    if (!canRead || !older) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void listHistoryMessages(older.machine, older.historyId, { direction: "older", cursor: paged.cursor }, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        if (!result.ok) { setExtra({ ...paged, failures: paged.failures + 1 }); return; }
        const rows = [...result.messages, ...paged.messages];
        const reached = earliestOf([...rows, ...loaded]) <= pendingSince - TRANSCRIPT_CLOCK_SKEW_MS;
        setExtra({ ...paged, messages: rows, cursor: result.olderCursor, pages: reached ? 0 : paged.pages + 1, failures: 0 });
      }).catch(() => {});
    }, paged.failures * 3000);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [canRead, conversationKey, paged.root, paged.cursor, paged.pages, paged.failures]);
  // The grace for an unresolved reply ends with the clock, not with new data.
  const [, tick] = useState(0);
  const checking = visibleRows.some(row => row.current && row.items.some(item => item.state === "unknown")) && (searching || visibleRows.some(row => row.current && row.items.some(item => item.state === "unknown" && client.unknownOutcome(session, item) === "checking")));
  useEffect(() => {
    if (!checking) return;
    const timer = setInterval(() => tick(value => value + 1), 1000);
    return () => clearInterval(timer);
  }, [checking]);
  useEffect(() => {
    for (const row of rows) if (row.target.incarnation === session.session_incarnation && messages.length) {
      void client.confirmSubmitted(row.target, messages).catch(() => {});
    }
  }, [client, rows, messages, session.session_incarnation]);
  let count = 0;
  let newestRefused = false;
  for (const { admissions, items } of visibleRows) {
    count += admissions.length + items.length;
    if (admissions.length || items.length) newestRefused = items.at(-1)?.state === "refused";
  }
  useLayoutEffect(() => {
    const viewport = section.current?.closest<HTMLElement>(".history-messages");
    if (!viewport) return;
    const followBottom = () => { if (following.current) viewport.scrollTop = viewport.scrollHeight; };
    followBottom();
    // A refusal expands the existing row. Keep its actions visible when the
    // composer grows and gives the message viewport less room.
    const observer = newestRefused && typeof ResizeObserver !== "undefined" ? new ResizeObserver(followBottom) : undefined;
    observer?.observe(viewport);
    const onScroll = () => { following.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 48; };
    viewport.addEventListener("scroll", onScroll);
    return () => {
      observer?.disconnect();
      viewport.removeEventListener("scroll", onScroll);
    };
  }, [count, newestRefused]);
  if (!usesSharedOutbox(session) || (count === 0 && retainedEdits.length === 0 && rows.every(row => !client.error(row.target)))) return null;
  return <section ref={section} className="history-outgoing history-shared-outgoing" aria-label="Shared replies">
    {retainedEdits.map(draft => <div key={draft.id} className="history-outgoing-body">
      <p role="alert" className="history-outgoing-note">An earlier edit was not confirmed. Its text is preserved below.</p>
      <OutgoingBubble text={draft.text} uploadSessionId={session.id} />
    </div>)}
    {visibleRows.map(row => <div key={row.key}>
      {client.error(row.target) ? <div><p role="alert" className="history-outgoing-note">{client.error(row.target)}</p>
        {row.admissions.length ? <button type="button" className="btn ghost" onClick={() => void client.sync(row.target)}>Retry now</button> : null}</div> : null}
      {row.admissions.map(item => <article key={item.id} className="history-message is-user history-outgoing-reply" data-status="uploading">
        <div className="history-outgoing-body">
          <OutgoingBubble text={item.text} uploadSessionId={session.id} attachments={row.attachments?.[item.id]} />
          {row.current ? <p role="status" className="history-outgoing-status">Uploading</p> : null}
        </div>
      </article>)}
      {row.items.map(item => {
        // Earlier held replies need their existing pause note instead of an in-flight label.
        // While the older search is unfinished the transcript has not been fully read, so an unknown reply is never Not delivered.
        const uploaded = extractUploadedFiles(item.text, row.target.id);
        const phase = session.turn_state?.phase;
        const busyAttachment = uploaded.files.length > 0 && !uploaded.text.trim() && phase != null && !isActivityTurnWaitingPhase(phase);
        const waiting = searching || row.ambiguous.has(item.id) || busyAttachment;
        const unresolved = item.state === "unknown" && row.current ? (waiting ? "checking" as const : client.unknownOutcome(session, item)) : undefined;
        const waitingForCompaction = row.current && (item.state === "queued" || item.state === "sending")
          && item.error_code === CLAUDE_COMPACTION_IN_PROGRESS;
        const compactionRetryExhausted = item.state === "refused" && item.error_code === OUTBOX_COMPACTION_RETRY_EXHAUSTED;
        const label = waitingForCompaction ? "Waiting for Claude to finish compacting"
          : compactionRetryExhausted ? "Not delivered"
          : unresolved ? (unresolved === "not_delivered" ? "Not delivered" : "Checking delivery")
          : item.state === "queued" && (item.edit_hold || !row.current) ? null : deliveryLabel[item.state];
        return <article key={item.id} className="history-message is-user history-outgoing-reply" data-status={item.state}>
          <div className="history-outgoing-body">
            <OutgoingBubble uploadSessionId={session.id} text={item.text} attachments={row.attachments?.[item.id]} onDismiss={client.canDismiss(row, item) ? () => { void client.dismiss(row.target, item.id).catch(() => {}); } : undefined} />
            {label ? <p role="status" className="history-outgoing-status">{label}</p> : null}
            {item.state === "refused" ? <>
              <p role="alert" className="history-outgoing-note">{refusalReason(item)}</p>
              <div className="history-outgoing-actions">
                <button type="button" className="btn ghost" onClick={() => void client.actOnRefused(session, row.target, item, "discard_refused")}>Discard</button>
                {row.current
                  ? <button type="button" className="btn ghost" onClick={() => void client.actOnRefused(session, row.target, item, "retry_refused")}>{compactionRetryExhausted ? "Resend" : "Retry"}</button> : null}
              </div>
            </> : null}
            {unresolved ? <>
              <p role="alert" className="history-outgoing-note">{unresolved === "not_delivered"
                ? "This reply did not reach the session."
                : "Salon is checking whether this reply arrived. Resending now may send it twice."}</p>
              {waiting ? null : <div className="history-outgoing-actions">
                <button type="button" className="btn ghost" onClick={() => void client.resend(session, row.target, item, messages)}>Resend</button>
              </div>}
            </> : null}
            {item.edit_hold ? <p role="alert" className="history-outgoing-note">This older message was paused before the update and has not been sent.</p> : null}
            {!row.current ? <p role="alert" className="history-outgoing-note">This message belongs to the previous session.</p> : null}
          </div>
        </article>;
      })}
    </div>)}
  </section>;
}
