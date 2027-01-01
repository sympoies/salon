import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { CLAUDE_COMPACTION_IN_PROGRESS, OUTBOX_COMPACTION_RETRY_EXHAUSTED,
  deliveryState, isSlashCommandReply, resendPredecessor, type SharedOutboxItem } from "@agent-console/shared/shared-outbox";
import { AUTH_QUARANTINED_CODE } from "./authQuarantine.ts";
import { listHistoryMessages, type SharedOutboxTarget } from "./api.ts";
import { isLateCancel, provenByReceiptOnly, TRANSCRIPT_CLOCK_SKEW_MS } from "./conversationOutbox.ts";
import { OutgoingBubble } from "./OutgoingBubble.tsx";
import { STRUCTURED_PROMPT_UNAVAILABLE_MESSAGE } from "./promptDelivery.ts";
import { sharedOutboxTarget, useSharedOutbox, usesSharedOutbox, type SharedClientTarget, type SharedOutboxClient, type TakenBackReply, type UnknownRecovery } from "./sharedOutboxClient.ts";
import { isReadOnlySession } from "./readOnlySession.ts";
import type { HistoryMessage, Session } from "./types.ts";
import { useConfirmation } from "./useConfirmation.tsx";
import { appendToReplyDraft, restoreTakenBack, useDraftTakenBack, type ConversationReplyDrafts } from "./ConversationComposer.tsx";

function refusalReason(item: SharedOutboxItem, session: Session): string {
  switch (item.error_code ?? item.receipt?.code) {
    case "prompt-not-delivered":
      return "The session did not receive this reply.";
    case "outbox-transfer-overtaken":
      return "This reply may have been overtaken while this browser was offline. Choose Send or Discard.";
    case OUTBOX_COMPACTION_RETRY_EXHAUSTED:
      return "Claude was still compacting when Salon last tried. Use Resend to try again.";
    case "composer-not-empty":
      return "Terminal has a draft. Clear it in the terminal, then resend.";
    case "composer-unobservable":
      return item.receipt?.observation === "region-not-single-row"
        ? "Terminal has a multi-line draft. Send or clear it in the terminal, then resend."
        : "Can't read the agent's input box. Check the terminal.";
    case "agent-blocked":
      return "The agent is waiting for permission or an answer.";
    case "busy":
      return "Slash commands need an idle session. Resend when the agent is idle.";
    case AUTH_QUARANTINED_CODE:
      return "Session is under authentication quarantine. Re-verify the account, then resend.";
    case "outbox-authorization-changed":
      return "Your access to send this reply changed.";
    case "outbox-provider-changed":
      return "The session's current provider does not support replies.";
    case "structured-prompt-unavailable":
      return STRUCTURED_PROMPT_UNAVAILABLE_MESSAGE;
    case "outbox-reply-blocked":
      return "This reply expired while an earlier reply had unconfirmed delivery. Once the queue continues, use Resend to send this reply.";
    case "outbox-reply-stale":
      return "This reply waited too long to be sent automatically.";
    case "structured-prompt-unsupported":
      return "This session cannot receive queued replies.";
    case "outbox-shell-unavailable":
    case "agy-shell-unsupported":
    case "codex-shell-unsupported":
      return `This session cannot run a shell command from a reply.${(session.provider_resume?.provider ?? session.agent) === "codex"
        ? " Shell commands are available in the terminal view." : ""}`;
    case "invalid-shell-command":
      return "This is not a valid shell command.";
    case "agy-shell-input-blocked":
    case "codex-shell-input-blocked":
      return "This session is not accepting input, so the command did not run.";
    case "agy-shell-unavailable":
    case "codex-shell-unavailable":
      return "The session was not ready, so the command did not run.";
    case "codex-shell-rejected":
      return "Codex refused the command, so it did not run.";
    case "agy-shell-workspace-unavailable":
      return "The session's working directory could not be checked, so the command did not run.";
    case "agy-shell-history-unavailable":
      return "The command could not be recorded in the conversation, so it did not run.";
    case "agy-shell-wait-timeout":
      return "The session stayed busy, so the command did not run.";
    case "agy-shell-spawn-failed":
      return "The shell could not start, so the command did not run.";
    case "agy-worker-unsettled":
      return "The session is still closing its previous run, so nothing was sent. It is safe to resend. If this keeps happening, stop and resume the session outside Salon.";
    case "prompt-attempts-saturated":
      return "Too many replies are waiting in this session. Resend later.";
    case "prompt-attempt-abandoned":
      return "The wait was interrupted before this reply was sent.";
    case "keyed-prompt-unsupported":
      return "This session does not support reply delivery.";
    case "request-id-conflict":
      return "This delivery attempt conflicts with another reply.";
    default:
      return "The reply could not be sent.";
  }
}

/** One line on why the last check left the reply unknown. The phase is this browser's view, not the runtime's reason. */
function recoveryReason(recovery: UnknownRecovery, session: Session): string {
  if (recovery.error) return recovery.error;
  switch (recovery.code) {
    case "outbox-settle-unsupported":
      return "This session cannot check delivery. Review the conversation or ask the operator to update the runtime.";
    case "session-incarnation-conflict":
      return "This session restarted. Check the earlier conversation for your reply.";
    case "prompt-receipt-not-found":
      return "No receipt is available for this reply. Check again later.";
    case "composer-not-empty":
      return "Another draft is open. Check again after it clears.";
    case "structured-prompt-outcome-unknown":
      return session.turn_state?.phase === "working" ? "The agent is still working. Salon could not confirm delivery."
        : session.turn_state?.phase === "needs_input" ? "The agent is waiting for an answer. Salon could not confirm delivery."
        : "Salon could not confirm delivery. Look at the session before you send this again.";
    case "outbox-authorization-changed":
      return "Your access changed after this reply was sent, so Salon cannot check it. Look at the session, then copy the text if you need it.";
    default:
      return "The check did not finish, so the reply may have arrived. Check again.";
  }
}

function UnknownReplyActions({ session, client, target, requestId, resend, recovery, discard }: {
  readonly session: Session;
  readonly client: SharedOutboxClient;
  readonly target: SharedOutboxTarget;
  readonly requestId: string;
  /** False when a settled reply must not be sent again, so the button only checks. */
  readonly resend: boolean;
  readonly recovery: UnknownRecovery | undefined;
  readonly discard: ReactNode;
}) {
  const { confirmation, requestConfirmation } = useConfirmation();
  const running = recovery?.running === true;
  const checkable = recovery?.code !== "outbox-settle-unsupported" && recovery?.code !== "session-incarnation-conflict";
  return <>
    {recovery && !running ? <p role="status" className="history-outgoing-note">{recoveryReason(recovery, session)}</p> : null}
    <div className="history-outgoing-actions">
      {checkable ? <button type="button" className={resend ? "btn primary" : "btn ghost"} disabled={running}
        onClick={() => void client.recoverUnknown(session, target, requestId)}>{running ? "Checking…" : resend ? "Check and resend" : "Check"}</button> : null}
      {resend && recovery?.sendAnyway ? <button type="button" className="btn ghost" onClick={() => {
        void requestConfirmation({ title: "Send this reply again?", confirmLabel: "Send again",
          message: "This reply may already have arrived. If it did, the agent will receive it twice." })
          .then(confirmed => confirmed ? client.sendUnconfirmed(session, target, requestId) : undefined);
      }}>Send again anyway</button> : null}
      {running ? null : discard}
    </div>
    {confirmation}
  </>;
}

/** One search for a consumed reply reads at most this many older pages, however often the conversation's cursor moves. */
export const OLDER_PROOF_PAGES = 10;
/** A failed older read is retried after a growing pause, this many times. */
const OLDER_READ_ATTEMPTS = 3;

/** Where older history pages start: the conversation's own older cursor. */
export interface OlderHistory { readonly machine: string; readonly historyId: string; readonly cursor: string | undefined }

interface OlderSearch { readonly key: string; readonly root: string | undefined; readonly messages: readonly HistoryMessage[]; readonly cursor: string | undefined; readonly pages: number; readonly failures: number }

/**
 * Sending Claude replies that one new history turn already shows. Claude can write the turn before the
 * send is acknowledged, and that turn may name no request (#23). This only hides the row: nothing is
 * stored, so a reply that ends refused or unknown shows again with its text, files and actions.
 */
function sendingInHistory(client: SharedOutboxClient, session: Session, row: SharedClientTarget,
  proven: Readonly<Record<string, string>>, messages: readonly HistoryMessage[]): ReadonlySet<string> {
  const open = client.outgoingItems(row).filter(item => !Object.hasOwn(proven, item.id)
    && (item.state === "sending" || item.state === "submitted" || item.state === "unknown"));
  if ((session.provider_resume?.provider ?? session.agent) !== "claude" || !open.some(item => item.state === "sending")) return new Set();
  const turns = messages.filter(message => message.role === "user" && !message.row_class && !message.prompt_request);
  // Would this turn prove the reply if it were submitted? Turns spent on other replies stay spent.
  const matches = (item: SharedOutboxItem, turn: HistoryMessage) => Object.hasOwn(client.submittedProof(session,
    { ...row, submittedProofs: proven, snapshot: { ...row.snapshot, items: [{ ...item, state: "submitted" }] } }, [turn]), item.id);
  return new Set(open.filter(item => {
    if (item.state !== "sending") return false;
    const [turn, another] = turns.filter(candidate => matches(item, candidate));
    return turn && !another && !open.some(other => other !== item && matches(other, turn));
  }).map(item => item.id));
}

export function SharedOutgoingReplies({ session, messages: loaded = [], older, historyPending = false, replyDrafts, onEdit, viewportRef }: {
  /** The scrolling message list that shows these replies. */
  readonly viewportRef?: RefObject<HTMLElement | null>;
  /** The composer's drafts, where a reply the session cannot receive can be edited. */
  readonly replyDrafts?: ConversationReplyDrafts;
  /** The composer now holds a taken-back reply, so the view can open and focus it. */
  readonly onEdit?: () => void;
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
  const client = useSharedOutbox(session);
  const rows = client.targets(session);
  const queueTarget = usesSharedOutbox(session) ? sharedOutboxTarget(session) : undefined;
  const blockers = queueTarget ? client.blockers(queueTarget) : [];
  const retirements = queueTarget ? client.retirements(queueTarget) : [];
  const blockerError = queueTarget ? client.blockerError(queueTarget) : false;
  const retainedEdits = client.retainedEdits(session);
  const inDraft = useDraftTakenBack(replyDrafts, session);
  const takenBack = client.takenBack(session).filter(({ copy }) => !inDraft.includes(copy.id));
  const [moveFailure, setMoveFailure] = useState<{ key: string; id: string; note: string }>();
  const [blockedEdit, setBlockedEdit] = useState<string>();
  const openCopy = (copy: TakenBackReply | undefined) => {
    if (!copy || !replyDrafts) return;
    const opened = restoreTakenBack(replyDrafts, session, copy);
    setBlockedEdit(opened ? undefined : copy.id);
    if (opened) onEdit?.();
  };
  const section = useRef<HTMLElement>(null);
  const following = useRef(true);
  // A provider receipt can precede the first history page. Keep the local
  // echo until this view actually has the matching user turn (#1094).
  const visibleRows = rows.map(row => {
    const current = row.target.incarnation === session.session_incarnation;
    const ambiguous = new Set<string>();
    const proven = current ? client.submittedProof(session, row, messages, ambiguous) : {};
    const inHistory = current ? sendingInHistory(client, session, row, proven, messages) : new Set<string>();
    const unproven = row.admissions.filter(item => !Object.hasOwn(proven, item.id));
    // Hidden slash admissions still need the sync retry when their upload fails (#952).
    const items = client.outgoingItems(row).filter(item => item.state !== "cancelled" && item.state !== "command_dispatched"
      // A slash command is not echoed: it never reaches the transcript. Only a refusal or a lost submit stays visible (#952).
      && (item.state === "refused" || item.state === "unknown" || !isSlashCommandReply(item.text))
      && (item.state === "unknown" && current || !client.isDismissed(row, item))
      && (item.state !== "submitted" || current)
      && !inHistory.has(item.id)
      && (item.state === "unknown" || isLateCancel(item) || !Object.hasOwn(proven, item.id)));
    const waiting = items.filter(item => item.state === "queued" && item.request_id === null);
    return { ...row, current, ambiguous, proven, unsent: unproven.length > 0,
      admissions: unproven.filter(item => !isSlashCommandReply(item.text)), items, waiting };
  });
  // A reply no loaded page can prove needs history back to its admission time. Until that search
  // ends (a page reaches before the reply, or no older page remains), nothing is known about it.
  const pendingSince = visibleRows.reduce((oldest, row) => row.current
    ? row.items.reduce((at, item) => ["submitted", "unknown", "refused"].includes(item.state) && !(isLateCancel(item) && Object.hasOwn(row.proven, item.id)) && !provenByReceiptOnly(session, item) ? Math.min(at, item.created_at) : at, oldest) : oldest, Infinity);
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
  useEffect(() => {
    for (const row of rows) if (row.target.incarnation === session.session_incarnation && messages.length) {
      void client.confirmSubmitted(session, row.target, messages).catch(() => {});
    }
  }, [client, rows, messages, session.session_incarnation]);
  let count = takenBack.length;
  let newestHasActions = false;
  let checkedReplies = 0;
  let cancelRows = 0;
  for (const row of visibleRows) {
    const { target, admissions, items, missing } = row;
    count += admissions.length + items.length + (missing?.length ?? 0);
    cancelRows += items.filter(item => client.mayCancelQueued(session, row, item) || client.cancelNote(target, item)).length;
    checkedReplies += items.filter(item => item.request_id && client.recovery(target, item.request_id)?.running === false).length;
    if (admissions.length || items.length) {
      const newest = items.at(-1);
      newestHasActions = newest !== undefined && (newest.state === "refused" || client.mayCancelQueued(session, row, newest));
    }
  }
  if (takenBack.length) newestHasActions = true;
  useLayoutEffect(() => {
    const viewport = section.current?.closest<HTMLElement>(".history-messages");
    if (!viewport) return;
    // A refusal, a finished check or a Cancel button expands the existing row.
    if (following.current) viewport.scrollTop = viewport.scrollHeight;
  }, [count, newestHasActions, checkedReplies, cancelRows]);
  // Track the reader before the first reply is listed, so adding it does not move a reader who scrolled up.
  useEffect(() => {
    const viewport = viewportRef?.current;
    if (!viewport) return;
    const atBottom = (height: number) => viewport.scrollHeight - viewport.scrollTop - height < 48;
    // Opening a block takes the reader off the bottom without a scroll event. Expect that from any
    // click, because a resize can come first, and check on the next frame.
    let opened = false;
    let height = viewport.clientHeight, width = viewport.clientWidth, scrollTop = viewport.scrollTop;
    // Widening unwraps text, so the browser can lower scrollTop on its own. A reader who was at the bottom is then
    // still there, measured with the height before the resize. Not so when the view also gets taller: it can be
    // taller still for a moment, which moves the reader in the same way as scrolling up.
    const scrolledUp = () => viewport.scrollTop < scrollTop - 1 && (viewport.clientWidth > width
      ? viewport.clientHeight <= height && !atBottom(height)
      : !atBottom(viewport.clientHeight));
    const onScroll = () => {
      // While the window edge is dragged, the event of the last step can arrive after the next one has
      // resized the view. The observer has yet to handle that size, so ignore it unless the reader scrolled up,
      // or down to the bottom as it was before the resize.
      if (viewport.clientWidth !== width || viewport.clientHeight !== height) {
        if (scrolledUp()) following.current = false;
        else if (viewport.scrollTop > scrollTop + 1 && atBottom(height)) following.current = true;
        return;
      }
      // The scroll from sending can arrive after the preview has grown but before its load event.
      if (following.current && !opened && viewport.scrollTop >= scrollTop && section.current?.querySelector(".outgoing-attachment-preview")) {
        scrollTop = viewport.scrollTop;
        return;
      }
      following.current = atBottom(viewport.clientHeight);
      scrollTop = viewport.scrollTop;
      opened = false;
    };
    const onImageLoad = (event: Event) => {
      if (!(event.target instanceof HTMLImageElement)
        || !event.target.matches(".outgoing-attachment-preview, .history-message.is-user .conversation-image-thumbnail img")) return;
      // History thumbnails apply their natural aspect ratio in the image load handler.
      requestAnimationFrame(() => {
        if (following.current && !opened && !scrolledUp()) viewport.scrollTop = viewport.scrollHeight;
      });
    };
    const onClick = () => {
      opened = true;
      requestAnimationFrame(() => { opened = !atBottom(viewport.clientHeight); });
    };
    onScroll();
    viewport.addEventListener("scroll", onScroll);
    viewport.addEventListener("click", onClick);
    viewport.addEventListener("load", onImageLoad, true);
    // A growing composer gives the messages less room. That is not the reader leaving the bottom.
    // Compare with the height before the resize. A new width also wraps the text again and changes the
    // content height, so only an opened block counts then.
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      if (scrolledUp()) following.current = false;
      const stays = viewport.clientWidth === width ? atBottom(height) : !opened;
      if (following.current && stays) viewport.scrollTop = viewport.scrollHeight;
      height = viewport.clientHeight;
      width = viewport.clientWidth;
      scrollTop = viewport.scrollTop;
    });
    observer?.observe(viewport);
    return () => {
      observer?.disconnect();
      viewport.removeEventListener("scroll", onScroll);
      viewport.removeEventListener("click", onClick);
      viewport.removeEventListener("load", onImageLoad, true);
    };
  }, [viewportRef]);
  const failure = moveFailure && visibleRows.find(row => row.current && row.key === moveFailure.key);
  const moveAlert = failure ? <>
    <p role="alert" className="history-outgoing-note">{moveFailure.note}</p>
    <div className="history-outgoing-actions">
      <button type="button" className="btn ghost" onClick={() => setMoveFailure(undefined)}>Dismiss</button>
    </div>
  </> : null;
  if (!usesSharedOutbox(session) || (!failure && count === 0 && blockers.length === 0 && !blockerError && retainedEdits.length === 0 && rows.every(row => !client.error(row.target)))) return null;
  return <section ref={section} className="history-outgoing history-shared-outgoing" aria-label="Shared replies">
    {failure && !failure.items.some(item => item.id === moveFailure?.id) ? moveAlert : null}
    {blockerError ? <p role="status" className="history-outgoing-note">Queue status is unavailable. Reconnect to check it.</p> : null}
    {queueTarget ? blockers.map(blocker => <div key={blocker.id} className="history-outgoing-body queue-blocker">
      <p role="alert" className="history-outgoing-note">{blocker.kind === "hold"
        ? `An edit hold has paused the queue since ${new Date(blocker.since).toLocaleString()}.`
        : `${blocker.own ? "Your earlier reply" : "An earlier reply"} has unconfirmed delivery, recorded ${new Date(blocker.since).toLocaleString()}. It may already have arrived.`}</p>
      {blocker.can_release ? <button type="button" className="btn ghost" onClick={() => void client.releaseBlocker(session, queueTarget, blocker)}>{blocker.kind === "hold" ? "Release hold" : "Continue queue"}</button> : null}
    </div>) : null}
    {retainedEdits.map(draft => <div key={draft.id} className="history-outgoing-body">
      <p role="alert" className="history-outgoing-note">An earlier edit was not confirmed. Its text is preserved below.</p>
      <OutgoingBubble text={draft.text} uploadSessionId={session.id} />
    </div>)}
    {visibleRows.map(row => <div key={row.key}>
      {client.error(row.target) ? <div><p role="alert" className="history-outgoing-note">{client.error(row.target)}</p>
        {row.unsent ? <button type="button" className="btn ghost" onClick={() => void client.sync(row.target)}>Retry now</button> : null}</div> : null}
      {row.missing?.map(item => <article key={`missing:${item.id}`} className="history-message is-user history-outgoing-reply" data-status="refused">
        <div className="history-outgoing-body">
          <OutgoingBubble uploadSessionId={session.id} text={item.text} attachments={row.attachments?.[item.id]} />
          <p role="alert" className="history-outgoing-note">Not on the server; it may have been sent.</p>
          <div className="history-outgoing-actions">
            <button type="button" className="btn ghost" onClick={() => void client.discardMissing(row.target, item.id)}>Discard</button>
          </div>
        </div>
      </article>)}
      {row.items.map(item => {
        // A held reply shows its pause note rather than a sending label.
        const waitingForCompaction = row.current && (item.state === "queued" || item.state === "sending")
          && item.error_code === CLAUDE_COMPACTION_IN_PROGRESS;
        const recovery = row.current && item.request_id ? client.recovery(row.target, item.request_id) : undefined;
        // A running recovery resends a proven refusal itself, so the refusal is not offered as a second step.
        const status = recovery?.running && item.state === "refused" ? "unknown" : item.state;
        const state = deliveryState[status];
        const label = waitingForCompaction ? "Waiting for Claude to finish compacting"
          : state === "unknown" ? "Unknown"
          : state === "sending" && row.current && !item.edit_hold ? "Sending…" : null;
        const attempt = retirements.find(value => value.own && value.intent_id === item.id);
        const cancelNote = client.cancelNote(row.target, item);
        const position = row.waiting.indexOf(item);
        const move = (direction: "up" | "down") => {
          if (position < 0 || item.edit_hold || item.cancel_requested || client.cancelRunning(row.target, item.id)) return null;
          const neighbour = row.waiting[position + (direction === "up" ? -1 : 1)];
          if (!neighbour) return null;
          return <button type="button" className="btn ghost" aria-disabled={client.moveRunning(row.target)}
            aria-label={`Move ${direction}, reply ${position + 1} of ${row.waiting.length}`}
            onClick={event => {
              if (client.moveRunning(row.target)) return;
              const article = event.currentTarget.closest("article")!;
              // Insert directly after the visible neighbour, before even a hidden queued reply.
              const all = row.snapshot.items;
              const before = direction === "up" ? neighbour.id
                : all.slice(all.indexOf(neighbour) + 1).find(value => value.state === "queued")?.id ?? null;
              setMoveFailure(undefined);
              void client.moveQueued(session, row, item, before).then(note => {
                if (note) setMoveFailure({ key: row.key, id: item.id, note });
                if (article.isConnected && document.activeElement === document.body)
                  article.querySelector<HTMLButtonElement>('button[aria-label^="Move "]')?.focus();
              });
            }}>Move {direction}</button>;
        };
        const discard = attempt && queueTarget ? <button type="button" className="btn ghost" onClick={() => void client.retireAttempt(session, queueTarget, attempt)}>Discard</button> : null;
        return <article key={item.id} className="history-message is-user history-outgoing-reply" data-status={status}>
          <div className="history-outgoing-body">
            {!client.isDismissed(row, item) && !Object.hasOwn(row.proven, item.id) ? <OutgoingBubble uploadSessionId={session.id} text={item.text} attachments={row.attachments?.[item.id]} onDismiss={client.canDismiss(row, item) ? () => { void client.dismiss(row.target, item.id).catch(() => {}); } : undefined} /> : null}
            {label ? <p role="status" className="history-outgoing-status">{label}</p> : null}
            {failure === row && moveFailure?.id === item.id ? moveAlert : null}
            {cancelNote ? <p role="status" className="history-outgoing-note">{cancelNote}</p> : null}
            {isLateCancel(item) && client.canDismiss(row, item) ? <div className="history-outgoing-actions">
              <button type="button" className="btn ghost" onClick={() => void client.dismiss(row.target, item.id).catch(() => {})}>Dismiss</button>
            </div> : null}
            {client.mayCancelQueued(session, row, item) ? <div className="history-outgoing-actions">
              <button type="button" className="btn ghost" disabled={client.cancelRunning(row.target, item.id)}
                onClick={() => void client.cancelQueued(session, row.target, item.id)}>Cancel</button>
              {replyDrafts ? <button type="button" className="btn ghost" disabled={client.cancelRunning(row.target, item.id)}
                onClick={() => void client.takeBack(session, row.target, item.id).then(openCopy)}>Edit</button> : null}
              {move("up")}{move("down")}
            </div> : null}
            {status === "unknown" && provenByReceiptOnly(session, item)
              ? <p role="alert" className="history-outgoing-note">The command may have run. Salon will not run it again.</p> : null}
            {status === "unknown" && queueTarget ? row.current && item.request_id
              ? <UnknownReplyActions key={item.request_id} session={session} client={client} target={row.target} requestId={item.request_id}
                resend={client.mayResendUnknown(session, row, item) && !Object.hasOwn(row.proven, item.id)} recovery={recovery} discard={discard} />
              : <div className="history-outgoing-actions">{discard}</div> : null}
            {status === "refused" ? <>
              <p role="alert" className="history-outgoing-note">Not delivered: {refusalReason(item, session)}</p>
              <div className="history-outgoing-actions">
                <button type="button" className="btn ghost" onClick={() => void client.actOnRefused(session, row.target, item, "discard_refused")}>Discard</button>
                {row.current && replyDrafts && ["structured-prompt-unsupported", "outbox-shell-unavailable", "invalid-shell-command"].includes(item.error_code ?? item.receipt?.code ?? "")
                  ? <button type="button" className="btn ghost" onClick={() => {
                    appendToReplyDraft(replyDrafts, session, item.text);
                    void client.actOnRefused(session, row.target, item, "discard_refused");
                  }}>Edit</button> : null}
                {row.current && (!item.request_id || resendPredecessor(item))
                  ? <button type="button" className="btn ghost" onClick={() => void client.actOnRefused(session, row.target, item, "retry_refused")}>{item.error_code === "outbox-transfer-overtaken" ? "Send" : "Resend"}</button> : null}
              </div>
            </> : null}
            {item.edit_hold ? <p role="alert" className="history-outgoing-note">This reply is paused for editing and has not been sent.</p> : null}
            {!row.current ? <p role="alert" className="history-outgoing-note">This message belongs to the previous session.</p> : null}
          </div>
        </article>;
      })}
      {/* An uploading reply is the newest one. Below the settled rows it keeps its place once it settles, so scroll anchoring does not move the view. */}
      {row.admissions.map(item => <article key={item.id} className="history-message is-user history-outgoing-reply" data-status="uploading">
        <div className="history-outgoing-body">
          <OutgoingBubble text={item.text} uploadSessionId={session.id} attachments={row.attachments?.[item.id]} />
          {row.current ? <p role="status" className="history-outgoing-status">Sending…</p> : null}
        </div>
      </article>)}
    </div>)}
    {takenBack.map(({ target, copy }) => <article key={`taken-back:${copy.id}`} className="history-message is-user history-outgoing-reply" data-status="taken-back">
      <div className="history-outgoing-body">
        <OutgoingBubble uploadSessionId={session.id} text={copy.text} attachments={copy.attachments} />
        <p role="status" className="history-outgoing-note">{copy.status === "ready" ? "Taken back for editing. It has not been sent."
          : "An earlier edit was not confirmed. This reply may have been sent."}</p>
        {blockedEdit === copy.id ? <p role="alert" className="history-outgoing-note">Send or clear the current draft first.</p> : null}
        <div className="history-outgoing-actions">
          <button type="button" className="btn ghost" onClick={() => void client.discardTakenBack(target, copy.id).catch(() => {})}>Discard</button>
          {copy.status === "ready" && replyDrafts && !isReadOnlySession(session)
            ? <button type="button" className="btn ghost" onClick={() => openCopy(copy)}>Edit</button> : null}
        </div>
      </div>
    </article>)}
  </section>;
}
