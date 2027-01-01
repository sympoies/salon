import { SharedOutgoingReplies } from "./SharedOutgoingReplies.tsx";
import { useCallback, useEffect, useId, useRef, useState, type MutableRefObject } from "react";
import { sharedOutboxClient } from "./sharedOutboxClient.ts";
import { ConversationComposer, appendToReplyDraft, focusReplyDraftTextarea, useReplyDraftSending, type ConversationRecovery, type ConversationReplyDrafts } from "./ConversationComposer.tsx";
import { conversationTurnWorking, HistoryConversationView } from "./HistoryConversation.tsx";
import { OutgoingReplies } from "./OutgoingReplies.tsx";
import { sessionLabel } from "./format.ts";
import { buildQuoteReply, type ReplyQuote } from "./quoteReply.ts";
import { isReadOnlySession } from "./readOnlySession.ts";
import { useLiveConversation } from "./useLiveConversation.ts";
import type { Session } from "./types.ts";

const ignoreBusyChange = () => {};

/** Provider history and the same reply controls as the full conversation panel. */
export function SessionConversationPane({ session, machineReachable, historyUnavailable = false, replyDrafts, recovery, active = true, commandBarOpen = false, onToggleCommandBar, refreshRef }: {
  readonly session: Session;
  /** The Dashboard's resume of this session, for a stopped one (#921). */
  readonly recovery?: ConversationRecovery;
  readonly machineReachable: boolean;
  /** The machine offers no conversation history to read here. */
  readonly historyUnavailable?: boolean;
  readonly active?: boolean;
  /** The provider command bar is open. */
  readonly commandBarOpen?: boolean;
  readonly onToggleCommandBar?: () => void;
  readonly replyDrafts?: ConversationReplyDrafts;
  /** Receives the action that re-reads the newest messages now, for the card's Refresh button. Its promise settles when the re-read ends, and never rejects. */
  readonly refreshRef?: MutableRefObject<(() => Promise<void>) | null>;
}) {
  const composerId = useId();
  const [voiceOpen, setVoiceOpen] = useState(false);
  const rootRef = useRef<HTMLElement>(null);
  // The Quote action and the composer share one draft map, even without an owner-supplied one.
  const localDrafts = useRef<ConversationReplyDrafts>(new Map()).current;
  const drafts = replyDrafts ?? localDrafts;
  const openEditor = useCallback(() => {
    focusReplyDraftTextarea(rootRef.current);
  }, []);
  const handleQuote = useCallback((quote: ReplyQuote) => {
    appendToReplyDraft(drafts, session, buildQuoteReply(quote));
    focusReplyDraftTextarea(rootRef.current);
  }, [drafts, session]);
  // A successful send clears the draft, so Quote hides while a send is pending.
  const draftSending = useReplyDraftSending(drafts, session);
  const { conversation, providerSessionId, error, resolving } = useLiveConversation(session, {
    machineReachable, paused: !active || voiceOpen || historyUnavailable,
  });
  const { session: historySession, latestMessagePaging, open: openConversation } = conversation;
  useEffect(() => {
    if (!refreshRef) return;
    refreshRef.current = historySession ? () => {
      const read = openConversation(historySession, latestMessagePaging, true);
      void sharedOutboxClient().refreshConversation(session);
      return read;
    } : null;
    return () => { refreshRef.current = null; };
  }, [historySession, latestMessagePaging, openConversation, refreshRef, session]);
  const historyError = error ? <p className="history-error" role="alert">{error}</p> : null;
  const outgoing = <><OutgoingReplies session={session} messages={conversation.messages} /><SharedOutgoingReplies viewportRef={conversation.viewportRef} replyDrafts={drafts} onEdit={openEditor} session={session} messages={conversation.messages} older={conversation.session ? { machine: conversation.session.machine, historyId: conversation.session.id, cursor: conversation.olderCursor } : undefined} /></>;
  return (
    <section ref={rootRef} className="slot-conversation-pane history-viewer" aria-label={`Conversation for ${sessionLabel(session)}`}
      onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
      <div className="slot-conversation-history history-viewer">
        {historyUnavailable ? (<>
          <p className="history-empty">Conversation history is unavailable on this machine.</p>
          {outgoing}
        </>) : !providerSessionId ? (<>
          <p className="history-empty">This session has not reported a provider session ID yet. Its conversation appears here once the agent does.</p>
          {outgoing}
        </>) : error && conversation.messages.length === 0 ? (<>
          {historyError}
          {outgoing}
        </>) : conversation.session ? (
          <>
            {!conversation.loading && conversation.messages.length === 0 ? <p className="history-empty">No conversation messages yet.</p> : null}
            <HistoryConversationView conversation={conversation} uploadSessionId={session.id} working={conversationTurnWorking(session.turn_state)} outgoing={outgoing}
              onQuote={isReadOnlySession(session) || draftSending ? undefined : handleQuote} onJumpToLatest={() => {
                if (conversation.session) void conversation.open(conversation.session, conversation.latestMessagePaging);
              }} />
            {historyError}
          </>
        ) : (<>
          <p className="history-empty">{resolving ? "Finding this session in history…" : "Loading conversation…"}</p>
          {outgoing}
        </>)}
      </div>
      <ConversationComposer session={session} machineReachable={machineReachable} replyDrafts={drafts} messages={conversation.messages}
        messagesReady={conversation.messagesLoaded && !resolving && !conversation.loading && !conversation.browsingOlder && conversation.messagePage === 0} recovery={recovery} composerId={composerId}
        commandBarOpen={commandBarOpen} onToggleCommandBar={onToggleCommandBar} onBusyChange={ignoreBusyChange} onVoiceOpenChange={setVoiceOpen} />
    </section>
  );
}
