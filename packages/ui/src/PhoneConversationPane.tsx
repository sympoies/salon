import { sharedOutboxClient } from "./sharedOutboxClient.ts";
import { SharedOutgoingReplies } from "./SharedOutgoingReplies.tsx";
import { useCallback, useEffect, useRef, useState, type MutableRefObject, type TouchEvent as ReactTouchEvent } from "react";
import { ConversationComposer, appendToReplyDraft, focusReplyDraftTextarea, useReplyDraftSending, type ConversationRecovery, type ConversationReplyDrafts } from "./ConversationComposer.tsx";
import { conversationTurnWorking, HistoryConversationView } from "./HistoryConversation.tsx";
import { OutgoingReplies } from "./OutgoingReplies.tsx";
import { sessionLabel } from "./format.ts";
import { buildQuoteReply, type ReplyQuote } from "./quoteReply.ts";
import { isReadOnlySession } from "./readOnlySession.ts";
import type { SessionSwipeDirection } from "./sessionSwipe.ts";
import { keyboardInsetFromViewport } from "./terminalViewport.ts";
import { useLiveConversation } from "./useLiveConversation.ts";
import { useSessionSwipe } from "./useSessionSwipe.ts";
import type { Session } from "./types.ts";

// A drag that starts inside wide code or a table scrolls that block, not the
// session list.
function startsInHorizontalScroller(target: EventTarget | null, boundary: Element): boolean {
  for (let node = target instanceof Element ? target : null; node && node !== boundary; node = node.parentElement) {
    if (node.scrollWidth <= node.clientWidth + 1) continue;
    const overflowX = window.getComputedStyle(node).overflowX;
    if (overflowX === "auto" || overflowX === "scroll") return true;
  }
  return false;
}

function hasTextSelection(): boolean {
  const selection = window.getSelection?.();
  return Boolean(selection && !selection.isCollapsed);
}

/**
 * The phone Conversation body of a focused session (#892).
 * The session header stays the focused slot's own, so only history, composer
 * and the horizontal session swipe live here.
 */
export function PhoneConversationPane({ session, machineReachable, historyUnavailable = false, active = true, replyDrafts, recovery, onTerminal, swipeEnabled, onSwipe, onBusyChange, refreshRef, commandBarOpen = false, onToggleCommandBar }: {
  readonly session: Session;
  /** The Dashboard's resume of this session, for a stopped one (#921). */
  readonly recovery?: ConversationRecovery;
  /** The switch to this session's terminal, for a turn that may be stuck (#921). */
  readonly onTerminal?: () => void;
  readonly machineReachable: boolean;
  /** The machine offers no conversation history to read here. */
  readonly historyUnavailable?: boolean;
  readonly active?: boolean;
  /** The provider command bar is open. */
  readonly commandBarOpen?: boolean;
  readonly onToggleCommandBar?: () => void;
  readonly replyDrafts?: ConversationReplyDrafts;
  readonly swipeEnabled: boolean;
  readonly onSwipe: (direction: SessionSwipeDirection) => void;
  readonly onBusyChange?: (busy: boolean) => void;
  /** Receives the header Refresh action for this conversation. Its promise settles when the re-read ends, and never rejects. */
  readonly refreshRef: MutableRefObject<(() => Promise<void>) | null>;
}) {
  const [sending, setSending] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const pane = rootRef.current;
    const viewport = window.visualViewport;
    if (!pane || !viewport) return;
    // Quote focuses before the keyboard opens. Reserve only the part of the
    // pane still covered after the browser pans to the focused reply.
    const fitComposer = () => {
      const inset = pane.querySelector(".conversation-composer textarea:focus") ? keyboardInsetFromViewport({
        layoutHeight: pane.getBoundingClientRect().bottom,
        visualHeight: viewport.height,
        visualOffsetTop: viewport.offsetTop,
      }) : 0;
      pane.style.paddingBottom = inset ? `${inset}px` : "";
    };
    pane.addEventListener("focusin", fitComposer);
    pane.addEventListener("focusout", fitComposer);
    window.addEventListener("resize", fitComposer);
    viewport.addEventListener("resize", fitComposer);
    viewport.addEventListener("scroll", fitComposer);
    return () => {
      pane.removeEventListener("focusin", fitComposer);
      pane.removeEventListener("focusout", fitComposer);
      window.removeEventListener("resize", fitComposer);
      viewport.removeEventListener("resize", fitComposer);
      viewport.removeEventListener("scroll", fitComposer);
    };
  }, []);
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
  const busy = sending || voiceOpen;
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);
  const { conversation, providerSessionId, error, resolving } = useLiveConversation(session, {
    machineReachable, paused: !active || voiceOpen || historyUnavailable,
  });
  const { session: historySession, latestMessagePaging, open: openConversation } = conversation;
  const [proofGeneration, setProofGeneration] = useState(0);
  useEffect(() => {
    refreshRef.current = historySession ? () => {
      setProofGeneration(value => value + 1);
      const read = openConversation(historySession, latestMessagePaging, true);
      void sharedOutboxClient().refreshConversation(session);
      return read;
    } : null;
    return () => { refreshRef.current = null; };
  }, [historySession, latestMessagePaging, openConversation, refreshRef, session]);
  const jumpToLatest = useCallback(() => {
    if (historySession) void openConversation(historySession, latestMessagePaging);
  }, [historySession, latestMessagePaging, openConversation]);
  const swipe = useSessionSwipe(swipeEnabled && !busy, onSwipe);
  const swipeHandlers = swipe ? {
    ...swipe,
    onTouchStart: (event: ReactTouchEvent) => {
      if (startsInHorizontalScroller(event.target, event.currentTarget)) swipe.onTouchCancel(event);
      else swipe.onTouchStart(event);
    },
    onTouchEnd: (event: ReactTouchEvent) => {
      if (hasTextSelection()) swipe.onTouchCancel(event);
      else swipe.onTouchEnd(event);
    },
  } : {};

  const outgoing = <><OutgoingReplies session={session} messages={conversation.messages} /><SharedOutgoingReplies viewportRef={conversation.viewportRef} replyDrafts={drafts} onEdit={openEditor} key={proofGeneration} historyPending={proofGeneration !== 0 && !conversation.messagesLoaded} session={session} messages={conversation.messages} older={conversation.session ? { machine: conversation.session.machine, historyId: conversation.session.id, cursor: conversation.olderCursor } : undefined} /></>;
  return (
    // A double-click selects history text; it never toggles the focused session.
    <div ref={rootRef} className="phone-conversation-pane" onDoubleClick={(event) => event.stopPropagation()}>
      {error ? <div className="history-error" role="alert">{error}</div> : null}
      <section className="history-viewer phone-conversation-viewer" aria-label={`Conversation for ${sessionLabel(session)}`}
        {...swipeHandlers}>
        {historyUnavailable ? (<>
          <p className="history-empty">Conversation history is unavailable on this machine.</p>
          {outgoing}
        </>) : !providerSessionId ? (<>
          <p className="history-empty">
            This session has not reported a provider session ID yet. Its conversation appears here once the agent does.
          </p>
          {outgoing}
        </>) : historySession ? (
          <HistoryConversationView conversation={conversation} uploadSessionId={session.id} working={conversationTurnWorking(session.turn_state)} onJumpToLatest={jumpToLatest}
            onQuote={isReadOnlySession(session) || draftSending ? undefined : handleQuote} outgoing={outgoing} />
        ) : (<>
          {resolving ? <p className="history-empty">Finding this session in history…</p> : null}
          {outgoing}
        </>)}
      </section>
      <ConversationComposer session={session} machineReachable={machineReachable} replyDrafts={drafts} messages={conversation.messages}
        messagesReady={conversation.messagesLoaded && !resolving && !conversation.loading && !conversation.browsingOlder && conversation.messagePage === 0} recovery={recovery} onTerminal={onTerminal}
        commandBarOpen={commandBarOpen} onToggleCommandBar={onToggleCommandBar} onBusyChange={setSending} onVoiceOpenChange={setVoiceOpen} />
    </div>
  );
}
