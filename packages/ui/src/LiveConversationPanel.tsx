import { sharedOutboxClient } from "./sharedOutboxClient.ts";
import { SharedOutgoingReplies } from "./SharedOutgoingReplies.tsx";
import { IconButton } from "./IconButton.tsx";
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentBadge } from "./AgentBadge.tsx";
import { useShortcutClose } from "./useShortcutClose.ts";
import { sessionLabel } from "./format.ts";
import { conversationTurnWorking, HistoryConversationView } from "./HistoryConversation.tsx";
import { OutgoingReplies } from "./OutgoingReplies.tsx";
import { useLiveConversation } from "./useLiveConversation.ts";
import { CloseIcon, PinIcon, RefreshIcon, ReplyIcon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { ConversationComposer, appendToReplyDraft, focusReplyDraftTextarea, useReplyDraftSending, type ConversationRecovery, type ConversationReplyDrafts } from "./ConversationComposer.tsx";
import { sessionKey } from "./layout.ts";
import { buildQuoteReply, type ReplyQuote } from "./quoteReply.ts";
import { isReadOnlySession } from "./readOnlySession.ts";
import { hasTerminalView } from "./sessionTerminalView.ts";
import type { Session } from "./types.ts";

/**
 * The user/assistant record of a live session, read from its provider history.
 * Tool calls and bounded results share the same disclosures as archived history.
 */
export function LiveConversationPanel({ session, onClose, machineReachable = true, active = true, onBusyChange, replyDrafts, recovery, docked = false, showComposer = false, onTerminal, pinned = false, onTogglePin }: {
  readonly session: Session;
  /** The Dashboard's resume of this session, for a stopped one (#921). */
  readonly recovery?: ConversationRecovery;
  readonly onClose: () => void;
  readonly machineReachable?: boolean;
  readonly active?: boolean;
  readonly onBusyChange?: (busy: boolean) => void;
  readonly replyDrafts?: ConversationReplyDrafts;
  readonly docked?: boolean;
  readonly showComposer?: boolean;
  readonly onTerminal?: () => void;
  /** Docked desktop only: whether the panel stays on its session, and the toggle. */
  readonly pinned?: boolean;
  readonly onTogglePin?: () => void;
}) {
  const [sending, setSending] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  // A narrow panel keeps the reply editor collapsed until asked for, unless a
  // saved draft is waiting; the docked panel always shows it.
  const [composerOpen, setComposerOpen] = useState(() => replyDrafts?.has(sessionKey(session)) ?? false);
  const panelRef = useRef<HTMLDivElement>(null);
  // Narrowing out of the dock keeps an active draft or send in view.
  const wasDocked = useRef(docked);
  useEffect(() => {
    if (wasDocked.current && !docked && (sending || replyDrafts?.has(sessionKey(session)))) setComposerOpen(true);
    wasDocked.current = docked;
  }, [docked, replyDrafts, sending, session]);
  const wasComposerOpen = useRef(composerOpen);
  useEffect(() => {
    if (!wasComposerOpen.current && composerOpen) focusReplyDraftTextarea(panelRef.current);
    wasComposerOpen.current = composerOpen;
  }, [composerOpen]);
  // The Quote action and the composer share one draft map, even without an owner-supplied one.
  const localDrafts = useRef<ConversationReplyDrafts>(new Map()).current;
  const drafts = replyDrafts ?? localDrafts;
  const openEditor = useCallback(() => {
    setComposerOpen(true);
    focusReplyDraftTextarea(panelRef.current);
  }, []);
  const handleQuote = useCallback((quote: ReplyQuote) => {
    appendToReplyDraft(drafts, session, buildQuoteReply(quote));
    // A collapsed composer cannot take focus yet; opening it focuses the textarea with the caret at the end.
    setComposerOpen(true);
    focusReplyDraftTextarea(panelRef.current);
  }, [drafts, session]);
  // A successful send clears the draft, so Quote hides while a send is pending.
  const draftSending = useReplyDraftSending(drafts, session);
  const wasVoiceOpen = useRef(false);
  useEffect(() => {
    onBusyChange?.(sending || voiceOpen);
    return () => onBusyChange?.(false);
  }, [onBusyChange, sending, voiceOpen]);
  useEffect(() => {
    if (wasVoiceOpen.current && !voiceOpen) panelRef.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
    wasVoiceOpen.current = voiceOpen;
  }, [voiceOpen]);
  const close = useCallback(() => {
    if (!sending && !voiceOpen) onClose();
  }, [onClose, sending, voiceOpen]);
  const { conversation, providerSessionId, label, error, resolving } = useLiveConversation(session, {
    machineReachable, paused: !active || voiceOpen,
  });
  const openConversation = conversation.open;
  const refreshRef = useRef(conversation);
  refreshRef.current = conversation;
  const [proofGeneration, setProofGeneration] = useState(0);

  // Refresh reads the newest messages now instead of waiting for the poll.
  // While one runs the button is aria-disabled rather than disabled, so a
  // keyboard user keeps focus inside the dialog.
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const refreshNow = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      const current = refreshRef.current;
      if (current.session) {
        setProofGeneration(value => value + 1);
        await Promise.all([current.open(current.session, current.latestMessagePaging, true), sharedOutboxClient().refreshConversation(session)]);
      }
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }, [session]);

  const { session: historySession, latestMessagePaging } = conversation;
  const jumpToLatest = useCallback(() => {
    if (historySession) void openConversation(historySession, latestMessagePaging);
  }, [historySession, latestMessagePaging, openConversation]);

  useShortcutClose("conversation", close);

  const outgoing = <><OutgoingReplies session={session} messages={conversation.messages} /><SharedOutgoingReplies viewportRef={conversation.viewportRef} replyDrafts={drafts} onEdit={openEditor} key={proofGeneration} historyPending={proofGeneration !== 0 && !conversation.messagesLoaded} session={session} messages={conversation.messages} older={conversation.session ? { machine: conversation.session.machine, historyId: conversation.session.id, cursor: conversation.olderCursor } : undefined} /></>;
  return (
    <div ref={panelRef} hidden={voiceOpen}>
    <Modal
      androidBackEntry="session-conversation"
      modal={!docked}
      className={docked ? "conversation-modal conversation-dock" : "conversation-modal"}
      backdropClassName={docked ? "conversation-backdrop conversation-dock-backdrop" : "conversation-backdrop"}
      ariaLabelledby="conversation-title"
      onClose={close}
      busy={sending}
    >
      <header className="history-head conversation-head">
        <div>
          <h2 id="conversation-title">
            <AgentBadge agent={session.agent} decorative />
            <span>{sessionLabel(session)}</span>
          </h2>
          <p>{label} conversation on {session.machine}
            {onTogglePin ? (pinned ? " · Pinned to this session" : " · Following selected session") : null}
          </p>
        </div>
        <div className="conversation-head-actions">
          {onTogglePin ? (
            <IconButton type="button" className={pinned ? "btn icon-btn conversation-pin is-pinned" : "btn icon-btn conversation-pin"}
              aria-label={pinned ? "Unpin conversation" : "Pin conversation"}
              aria-pressed={pinned}
              onClick={onTogglePin}>
              <PinIcon filled={pinned} />
            </IconButton>
          ) : null}
          <IconButton type="button" className={refreshing ? "btn icon-btn conversation-refresh is-busy" : "btn icon-btn conversation-refresh"}
            aria-label="Refresh conversation" tooltip="Refresh" aria-busy={refreshing} aria-disabled={refreshing}
            disabled={!historySession} onClick={() => void refreshNow()}>
            <RefreshIcon />
          </IconButton>
          {onTerminal && hasTerminalView(session) ? <button type="button" className="btn" aria-label="Switch to terminal"
            disabled={sending || voiceOpen} onClick={onTerminal}>Terminal</button> : null}
          {docked || showComposer ? null : (
            <IconButton type="button" className="btn icon-btn conversation-reply-toggle" aria-label="Reply" tooltip="Reply"
              aria-expanded={composerOpen} aria-controls="conversation-composer"
              onClick={() => setComposerOpen((open) => !open)}>
              <ReplyIcon />
            </IconButton>
          )}
          <IconButton type="button" className="btn icon-btn" aria-label="Close conversation" tooltip="Close" disabled={sending}
            onClick={close}>
            <CloseIcon />
          </IconButton>
        </div>
      </header>
      {error ? <div className="history-error" role="alert">{error}</div> : null}
      <section className="history-viewer conversation-viewer" aria-label="Conversation">
        {!providerSessionId ? (<>
          <p className="history-empty">
            This session has not reported a provider session ID yet. Its conversation appears here once the agent does.
          </p>
          {outgoing}
        </>) : conversation.session ? (
          <HistoryConversationView conversation={conversation} uploadSessionId={session.id} working={conversationTurnWorking(session.turn_state)} onJumpToLatest={jumpToLatest}
            onQuote={isReadOnlySession(session) || draftSending ? undefined : handleQuote} outgoing={outgoing} />
        ) : (<>
          {resolving ? <p className="history-empty">Finding this session in history…</p> : null}
          {outgoing}
        </>)}
      </section>
      <ConversationComposer session={session} machineReachable={machineReachable} replyDrafts={drafts} messages={conversation.messages}
        messagesReady={conversation.messagesLoaded && !resolving && !conversation.loading && !conversation.browsingOlder && conversation.messagePage === 0} recovery={recovery} onTerminal={onTerminal}
        hidden={!docked && !showComposer && !composerOpen} onBusyChange={setSending} onVoiceOpenChange={setVoiceOpen} />
    </Modal>
    </div>
  );
}
