import { MessageActions } from "./MessageActions.tsx";
import { onDemandBubbleProps } from "./messageActionsOpen.ts";
import { availableMessageButtons, useMessageButtons } from "./messageButtonsPreference.ts";
import type { ReplyQuote } from "./quoteReply.ts";
import { SynthesisProviders } from "./ReadAloud.tsx";
import { useSharedOutbox } from "./sharedOutboxClient.ts";
import { useAutoHideScrollbar } from "./autoHideScrollbar.ts";
import { useShowToolCalls } from "./toolCallPreference.ts";
import { THINKING_COLLAPSE_THRESHOLD, useThinkingBlockMode } from "./thinkingBlockPreference.ts";
import { ConversationTools, ConversationToolGroup, conversationToolRows } from "./ConversationTools.tsx";
import { imageCaption } from "./providerImageLabels.ts";
import { SelectChevronIcon } from "./icons.tsx";
import { ConversationAudioPlayer } from "./ConversationAudioPlayer.tsx";
import { ConversationImages } from "./ConversationImages.tsx";
import { createContext, useContext, useCallback, useEffect, useLayoutEffect, useRef, useState, Fragment, type ReactNode, type RefObject } from "react";
import type { ConversationSnapshot } from "@agent-console/shared/resources";
import { normalizeActivityTurnState } from "@agent-console/shared/activity";
import { listHistoryMessages } from "./api.ts";
import { withRequestDeadline } from "./requestDeadline.ts";
import { AgentBadge } from "./AgentBadge.tsx";
import { useUiExtensions, type ConversationRow, type ConversationRowPresentation } from "./extensions.tsx";
import { PlainNotice, SessionNotice } from "./SessionNotice.tsx";
import { MailboxEventRow, type SenderIdentity } from "./MailboxEventRow.tsx";
import { boundHistoryMessages, mergeOlderHistoryMessages } from "./historyMessageWindow.ts";
import { parseRuntimeCommand, parseSessionNotice } from "@agent-console/shared";
import { hideUploadedImages, uploadedFilePaths } from "./attachmentPaths.ts";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import { stripPasteWrappers } from "./pastedContent.ts";
import type { HistoryMessage, HistoryMessagesResponse, HistorySession, Session } from "./types.ts";
import type { SessionRoleResolver } from "./sessionFilters.ts";
import { formatSessionIdentity, normalizeSessionIdentity, type VisibleSessionIdentity } from "./sessionIdentity.ts";

export function createSenderLabelResolver(sessions: readonly Session[], roleOf?: SessionRoleResolver) {
  const visibleIdentities: readonly VisibleSessionIdentity[] = sessions.flatMap(session => {
    const identity = session.identity ? normalizeSessionIdentity(session.identity) : undefined;
    return identity ? [{ sessionId: session.id, identity }] : [];
  });
  return (machine: string, id: string): SenderIdentity | undefined => {
    const session = sessions.find(candidate => candidate.machine === machine && candidate.id === id);
    if (!session) return undefined;
    const role = roleOf?.({ ...session, session_id: session.id, created_at: session.created_at ?? "", provider: session.agent });
    const title = session.title?.trim();
    const label = role?.trim() || title;
    // A consumer-supplied identity replaces the noisy title in the row. The
    // accessible text keeps the visible name plus the full role · title label,
    // and the expanded metadata carries the role and full title with the id
    // and machine, so no detail is lost. A name that is blank after trimming
    // means no identity and keeps the previous rendering.
    const identity = session.identity ? normalizeSessionIdentity(session.identity) : undefined;
    if (identity) {
      const display = formatSessionIdentity({ sessionId: session.id, identity }, visibleIdentities);
      const details = [role?.trim(), title].filter((part): part is string => Boolean(part)).join(" · ");
      const accessible = details ? `${display} (${details})` : display;
      return details ? { display, accessible, details } : { display, accessible };
    }
    if (!label) return undefined;
    return { display: role?.trim() ? `${label} · ${title || id.slice(0, 8)}` : label, accessible: label };
  };
}

export const SenderTitleContext = createContext<(machine: string, id: string) => SenderIdentity | undefined>(() => undefined);

const HISTORY_PAGE_SIZE = 300;
const HISTORY_MESSAGE_WINDOW = 300;
// A native transport can stay pending after abort; without a deadline one stalled read
// would hold `loading` and make every later refresh trigger a no-op.
const HISTORY_READ_TIMEOUT_MS = 15_000;
// A reader this close to the bottom keeps following the newest message.
const FOLLOW_LATEST_SLACK_PX = 48;

type ScrollAdjustment =
  | { readonly kind: "bottom" }
  | { readonly kind: "anchor"; readonly messageId: string; readonly top: number };

type MessageQuery = { readonly cursor?: string; readonly direction?: "latest" | "older" };

function messageDate(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function messageTimeLabel(date: Date | undefined): string | undefined {
  return date && [date.getHours(), date.getMinutes()].map(part => String(part).padStart(2, "0")).join(":");
}

export function messageDayLabel(date: Date, now: Date = new Date()): string {
  return date.toDateString() === now.toDateString() ? "Today"
    : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

type ShellOutput = Extract<HistoryMessage["shell_command"], { readonly phase: "output" }>;
/**
 * The output shown in each command's block, by row index. An output joins the command
 * directly before it. One that comes later, after the running turn, joins its command
 * only when no other command is waiting; otherwise it stands alone. Rows carry no link
 * between the two, so after a join with several commands waiting, all of them still count
 * as waiting: any of them may be the one whose output is still to come.
 */
function pairShellRows(messages: readonly HistoryMessage[]) {
  const outputs = new Map<number, ShellOutput>(), joined = new Set<number>();
  let waiting: number[] = [];
  messages.forEach(({ shell_command: shell }, index) => {
    if (shell?.phase === "input") waiting.push(index);
    if (shell?.phase !== "output") return;
    const command = waiting.at(-1) === index - 1 || waiting.length === 1 ? waiting.at(-1) : undefined;
    if (command === undefined) return;
    if (waiting.length === 1) waiting = [];
    outputs.set(command, shell);
    joined.add(index);
  });
  return { outputs, joined };
}

/**
 * Per message: tool-result images leave the bubble; those re-reading a user
 * attachment already shown earlier in this history collapse to one line.
 */
function splitImages(messages: readonly HistoryMessage[]) {
  const shown = new Set<string>();
  return messages.map((message) => {
    const images = message.images ?? [];
    const bubble = images.filter((image) => image.origin !== "tool_result");
    for (const image of bubble) if (image.origin === "user_attachment" && image.attachment_ref) shown.add(image.attachment_ref);
    const tool = images.filter((image) => image.origin === "tool_result");
    const reread = tool.filter((image) => image.attachment_ref && shown.has(image.attachment_ref));
    return { bubble, reread: reread.length, tool: tool.filter((image) => !reread.includes(image)) };
  });
}

export interface HistoryConversation {
  readonly session: HistorySession | undefined;
  readonly latestMessagePaging: boolean;
  readonly messages: readonly HistoryMessage[];
  /** At least one successful message result has hydrated the current history. */
  readonly messagesLoaded: boolean;
  readonly messageCursor: string | undefined;
  readonly olderCursor: string | undefined;
  readonly browsingOlder: boolean;
  readonly messagePage: number;
  readonly messagePageCursors: readonly (string | undefined)[];
  readonly loading: boolean;
  readonly viewportRef: RefObject<HTMLDivElement | null>;
  readonly open: (session: HistorySession, latestMessagePaging: boolean, preserveUntilLoaded?: boolean) => Promise<void>;
  readonly reset: () => void;
  readonly loadOlder: () => Promise<void>;
  readonly loadPage: (
    cursor: string | undefined,
    page: number,
    cursors: readonly (string | undefined)[],
  ) => Promise<boolean>;
  /** Re-read the newest messages unless the reader is browsing older ones. */
  readonly refreshLatest: () => Promise<void>;
  /** Consume a latest-page snapshot; false asks the caller to use HTTP. */
  readonly applyLatest: (snapshot: ConversationSnapshot) => boolean;
}

/**
 * One history conversation's paged messages. History and the live-session
 * panel share it; each owner reports errors through its own banner.
 */
export function useHistoryConversation(onError: (message: string | undefined) => void): HistoryConversation {
  const showToolCalls = useShowToolCalls();
  const [session, setSession] = useState<HistorySession>();
  const [latestMessagePaging, setLatestMessagePaging] = useState(false);
  const [messages, setMessages] = useState<HistoryMessage[]>([]);
  const [messagesLoaded, setMessagesLoaded] = useState(false);
  const [messageCursor, setMessageCursor] = useState<string>();
  const [olderCursor, setOlderCursor] = useState<string>();
  const [browsingOlder, setBrowsingOlder] = useState(false);
  const [messagePage, setMessagePage] = useState(0);
  const [messagePageCursors, setMessagePageCursors] = useState<readonly (string | undefined)[]>([undefined]);
  const [loading, setLoading] = useState(false);
  // A turn that completes mid-load waits for that load instead of aborting it,
  // which could be the reader's own Load older or page click.
  const [refreshQueued, setRefreshQueued] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const requestKindRef = useRef<MessageQuery["direction"] | "page">("page");
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const scrollAdjustmentRef = useRef<ScrollAdjustment | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const adjustment = scrollAdjustmentRef.current;
    if (!viewport || !adjustment) return;
    scrollAdjustmentRef.current = null;
    if (adjustment.kind === "bottom") {
      viewport.scrollTop = viewport.scrollHeight;
      return;
    }
    const anchor = [...viewport.querySelectorAll<HTMLElement>("[data-history-message-id]")]
      .find((element) => element.dataset.historyMessageId === adjustment.messageId);
    if (anchor) viewport.scrollTop += anchor.getBoundingClientRect().top - adjustment.top;
  }, [messages]);

  // Only the newest request settles; a superseded one resolves to null. The
  // caller clears `loading` together with its results, so no render shows a
  // settled load before the state it produced.
  const fetchMessages = useCallback(async (
    target: HistorySession,
    query: MessageQuery,
  ): Promise<HistoryMessagesResponse | null> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    requestKindRef.current = query.direction ?? "page";
    setLoading(true);
    const result: HistoryMessagesResponse = await withRequestDeadline(
      (signal) => listHistoryMessages(target.machine, target.id, query, signal),
      HISTORY_READ_TIMEOUT_MS,
      controller.signal,
    ).catch((cause: Error): HistoryMessagesResponse => ({
      ok: false,
      messages: [],
      ...(controller.signal.aborted ? {} : { error: cause.message }),
    }));
    if (abortRef.current !== controller || controller.signal.aborted) return null;
    abortRef.current = null;
    return result;
  }, []);

  const clear = useCallback(() => {
    setMessages([]);
    setMessagesLoaded(false);
    setMessageCursor(undefined);
    setOlderCursor(undefined);
    setBrowsingOlder(false);
    setMessagePage(0);
    setMessagePageCursors([undefined]);
  }, []);

  const open = useCallback(async (target: HistorySession, latestPaging: boolean, preserveUntilLoaded = false) => {
    setSession(target);
    setLatestMessagePaging(latestPaging);
    if (preserveUntilLoaded) setMessagesLoaded(false);
    else clear();
    onError(undefined);
    const result = await fetchMessages(target, latestPaging ? { direction: "latest" } : {});
    if (!result) return;
    setLoading(false);
    if (!result.ok) {
      onError(result.error ?? "Conversation could not be loaded");
      return;
    }
    if (preserveUntilLoaded) clear();
    if (latestPaging) scrollAdjustmentRef.current = { kind: "bottom" };
    setMessagesLoaded(true);
    setMessages(boundHistoryMessages(result.messages, HISTORY_PAGE_SIZE));
    setMessageCursor(result.nextCursor);
    setOlderCursor(result.olderCursor);
  }, [clear, fetchMessages, onError]);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setSession(undefined);
    clear();
    setLoading(false);
    setRefreshQueued(false);
  }, [clear]);

  const loadOlder = useCallback(async () => {
    if (!session || !olderCursor || loading) return;
    const viewport = viewportRef.current;
    const anchorMessage = messages[0];
    const anchorElement = viewport && anchorMessage
      ? [...viewport.querySelectorAll<HTMLElement>("[data-history-message-id]")]
        .find((element) => element.dataset.historyMessageId === anchorMessage.id)
      : undefined;
    onError(undefined);
    let cursor: string | undefined = olderCursor;
    let merged = [...messages];
    const originalIds = new Set(messages.map(message => message.id));
    for (let window = 0; cursor && window < (showToolCalls ? 1 : 5); window++) {
      const result = await fetchMessages(session, { direction: "older", cursor });
      if (!result) return;
      if (!result.ok) {
        setLoading(false);
        onError(result.error ?? "Older conversation messages could not be loaded");
        return;
      }
      merged = mergeOlderHistoryMessages(merged, result.messages, HISTORY_MESSAGE_WINDOW);
      cursor = result.olderCursor;
      const visible = merged.filter(message => !originalIds.has(message.id)
        && (!message.tool_parts?.length || message.text || message.images?.length)).length;
      if (showToolCalls || visible >= 20) break;
    }
    setLoading(false);
    if (anchorMessage && anchorElement) {
      scrollAdjustmentRef.current = {
        kind: "anchor", messageId: anchorMessage.id, top: anchorElement.getBoundingClientRect().top,
      };
    }
    setMessagesLoaded(true);
    setMessages(merged);
    setOlderCursor(cursor);
    setBrowsingOlder(true);
  }, [fetchMessages, loading, messages, olderCursor, onError, session, showToolCalls]);

  const loadPage = useCallback(async (
    cursor: string | undefined,
    page: number,
    cursors: readonly (string | undefined)[],
  ): Promise<boolean> => {
    if (!session) return false;
    const result = await fetchMessages(session, { cursor });
    if (!result) return false;
    setLoading(false);
    if (!result.ok) {
      onError(result.error ?? "Conversation could not be loaded");
      return false;
    }
    setMessagesLoaded(true);
    setMessages(boundHistoryMessages(result.messages, HISTORY_PAGE_SIZE));
    setMessageCursor(result.nextCursor);
    setMessagePage(page);
    setMessagePageCursors(cursors);
    return true;
  }, [fetchMessages, onError, session]);

  const refreshLatest = useCallback(async () => {
    if (!session) return;
    if (loading) {
      setRefreshQueued(true);
      return;
    }
    if (!latestMessagePaging) {
      if (await loadPage(messagePageCursors[messagePage], messagePage, messagePageCursors)) onError(undefined);
      return;
    }
    if (browsingOlder) return;
    const result = await fetchMessages(session, { direction: "latest" });
    if (!result) return;
    setLoading(false);
    if (!result.ok) {
      onError(result.error ?? "Conversation could not be loaded");
      return;
    }
    onError(undefined);
    // Honor the reader's current position: they may have scrolled while the
    // latest page was in flight. The old page is still mounted at this point.
    const viewport = viewportRef.current;
    const following = !viewport
      || viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= FOLLOW_LATEST_SLACK_PX;
    if (following) scrollAdjustmentRef.current = { kind: "bottom" };
    setMessagesLoaded(true);
    setMessages(boundHistoryMessages(result.messages, HISTORY_PAGE_SIZE));
    setOlderCursor(result.olderCursor);
  }, [
    browsingOlder,
    fetchMessages,
    latestMessagePaging,
    loadPage,
    loading,
    messagePage,
    messagePageCursors,
    onError,
    session,
  ]);

  const applyLatest = useCallback((snapshot: ConversationSnapshot): boolean => {
    if (!session || !latestMessagePaging) return false;
    // Refs change synchronously when navigation starts, before loading renders.
    // Consume ignored latest snapshots so a fallback refresh cannot cancel it.
    if (browsingOlder) return true;
    if ((abortRef.current || loading) && requestKindRef.current !== "latest") {
      // A successful older load pauses this refresh; a failed one must not lose
      // the only changed event and wait until the periodic reconcile.
      setRefreshQueued(true);
      return true;
    }
    const viewport = viewportRef.current;
    const following = !viewport
      || viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= FOLLOW_LATEST_SLACK_PX;
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    setRefreshQueued(false);
    onError(undefined);
    if (following) scrollAdjustmentRef.current = { kind: "bottom" };
    setMessagesLoaded(true);
    setMessages(snapshot.messages);
    setOlderCursor(snapshot.older_cursor);
    setMessageCursor(snapshot.next_cursor);
    return true;
  }, [session, latestMessagePaging, browsingOlder, loading, onError]);

  // Drain a queued refresh against the state the finished load produced; the
  // browsing-older guard still applies then.
  useEffect(() => {
    if (!refreshQueued || loading) return;
    setRefreshQueued(false);
    void refreshLatest();
  }, [loading, refreshLatest, refreshQueued]);

  return {
    session,
    latestMessagePaging,
    messages,
    messagesLoaded,
    messageCursor,
    olderCursor,
    browsingOlder,
    messagePage,
    messagePageCursors,
    loading,
    viewportRef,
    open,
    reset,
    loadOlder,
    loadPage,
    refreshLatest,
    applyLatest,
  };
}

/** A live session's turn is running, so its message list ends with Working (#942). */
export function conversationTurnWorking(turnState: unknown): boolean {
  const phase = normalizeActivityTurnState(turnState)?.phase;
  return phase === "working" || phase === "starting";
}

export function HistoryConversationView({
  conversation,
  onJumpToLatest,
  working = false,
  outgoing = null,
  uploadSessionId,
  resolveSenderTitle,
  onQuote,
}: {
  readonly resolveSenderTitle?: (machine: string, id: string) => SenderIdentity | undefined;
  readonly conversation: HistoryConversation;
  readonly onJumpToLatest: () => void;
  /** Show the agent's Working line at the end of the latest messages. */
  readonly working?: boolean;
  /** The owner's own replies from this browser, after the messages (#969). */
  readonly outgoing?: ReactNode;
  /** The live session whose own quoted upload paths show as chips in user messages (#222). */
  readonly uploadSessionId?: string;
  /** Appends a quote of an assistant answer to the reply draft (#1248); only a view with an editable composer passes it. */
  readonly onQuote?: (quote: ReplyQuote) => void;
}) {
  const contextResolver = useContext(SenderTitleContext);
  const messageButtons = useMessageButtons();
  const speechAvailable = useContext(SynthesisProviders).length > 0;
  // Only a bubble that can show at least one button takes part in Show on demand (focus, right-click, tap).
  const onDemandButtons = messageButtons.enabled && messageButtons.mode === "on-demand"
    && availableMessageButtons(messageButtons, { speechAvailable, quoteAvailable: Boolean(onQuote) }).length > 0;
  useAutoHideScrollbar(conversation.viewportRef);
  const {
    session,
    latestMessagePaging,
    messages,
    messageCursor,
    olderCursor,
    browsingOlder,
    messagePage,
    messagePageCursors,
    loading,
  } = conversation;
  const showToolCalls = useShowToolCalls();
  const thinkingMode = useThinkingBlockMode();
  const outbox = useSharedOutbox();
  const composerTurns = session && uploadSessionId && messages.some(row => row.role === "user" && row.row_class === "notice")
    ? outbox.composerNoticeIds(session.machine, uploadSessionId, messages) : undefined;
  const toolRows = conversationToolRows(messages);
  const rows = messages.map((message, index) => ({ message, tools: showToolCalls ? toolRows[index]! : [] }))
    .filter(({ message, tools }) => !message.tool_parts?.length || tools.length || message.text || message.images?.length);
  const { extensions } = useUiExtensions();
  const present = (row: ConversationRow): ConversationRowPresentation | null | undefined => {
    try {
      for (const extension of extensions) {
        const result: unknown = extension.conversationRow?.(row);
        if (result == null) continue;
        if (typeof result !== "object") return undefined;
        if (row.kind === "user" && "label" in result && "text" in result &&
            typeof result.label === "string" && typeof result.text === "string") {
          return { label: result.label, text: result.text };
        }
        if (row.kind === "notice" && "summary" in result && typeof result.summary === "string") {
          return { summary: result.summary };
        }
        return undefined;
      }
    } catch { return undefined; }
    return undefined;
  };
  const split = splitImages(rows.map(row => row.message));
  const shellPairs = pairShellRows(rows.map(row => row.message));
  const showWorking = working && !browsingOlder && (latestMessagePaging || messageCursor === null);
  // Keep a reader who follows the latest messages at the bottom as the line appears.
  useLayoutEffect(() => {
    const viewport = conversation.viewportRef.current;
    if (!showWorking || !viewport) return;
    const line = viewport.querySelector<HTMLElement>(".history-working");
    if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= FOLLOW_LATEST_SLACK_PX + (line?.offsetHeight ?? 0)) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  }, [showWorking, conversation.viewportRef]);
  const renderRow = ({ message, tools }: typeof rows[number], index: number, suppressDay = false, suppressAvatar = false) => {
          const shell = message.row_class === "shell_command" ? message.shell_command : undefined;
          if (shell) {
            const prior = rows[index - 1]?.message;
            if (shellPairs.joined.has(index)) return null;
            const output = shell.phase === "output" ? shell : shellPairs.outputs.get(index);
            const date = messageDate(message.timestamp), sentAt = messageTimeLabel(date);
            const newDay = Boolean(date && date.toDateString() !== messageDate(prior?.timestamp)?.toDateString());
            return <Fragment key={message.id}>
              {newDay && date && !suppressDay ? <div className="history-day-separator"><span>{messageDayLabel(date)}</span></div> : null}
              <article data-history-message-id={message.id} aria-label="Shell command" className="history-message is-notice">
                <div className="session-notice shell-command">
                  <h3 className="session-notice-title"><span className="session-notice-label">Shell command</span>
                    {sentAt ? <time dateTime={message.timestamp}>{sentAt}</time> : null}</h3>
                  {shell.phase === "input" ? <pre className="shell-command-input"><code>{shell.command}</code></pre> : null}
                  {output?.stdout ? <pre className="shell-command-stdout">{output.stdout}</pre> : null}
                  {output?.stderr ? <pre className="shell-command-stderr">{output.stderr}</pre> : null}
                  {output?.truncated ? <p className="shell-command-truncated">Output truncated</p> : null}
                </div>
              </article>
            </Fragment>;
          }
          const classifiedNotice = message.row_class === "notice" && !(message.role === "user" && composerTurns?.has(message.id));
          const notice = classifiedNotice || (!message.row_class && message.role === "notice") ? parseSessionNotice(message.text) : null;
          const user = message.role === "user";
          const runtime = message.row_class === "runtime_command"
            ? { title: parseRuntimeCommand(message.text)?.title ?? "Runtime command", text: message.text }
            : !message.row_class && !notice && !message.images?.length && !(user && message.audio?.length)
              ? parseRuntimeCommand(message.text) : null;
          const compaction = message.row_class === "compaction";
          const plainNotice = classifiedNotice && !notice;
          const date = messageDate(message.timestamp);
          const previous = rows[index - 1]?.message;
          const previousDate = messageDate(previous?.timestamp);
          const newDay = Boolean(date && date.toDateString() !== previousDate?.toDateString());
          const sentAt = messageTimeLabel(date);
          const presentation = !runtime && !compaction && (notice || plainNotice
            ? present({ kind: "notice", role: message.role, text: message.text, noticeKind: notice?.kind })
            : user ? present({ kind: "user", role: message.role, text: message.text }) : undefined);
          const userPresentation = !notice && !plainNotice && user && presentation && "label" in presentation ? presentation : undefined;
          const noticePresentation = (notice || plainNotice) && presentation && "summary" in presentation ? presentation : undefined;
          const showAvatar = !user && !suppressAvatar && (newDay || previous?.role !== message.role);
          // Reasoning parts collapse into their own rows; the remaining text parts are the answer.
          const textParts = message.role === "assistant" ? (message.text_parts ?? []) : [];
          const summaryParts = textParts.filter(part => part.presentation === "summary");
          const joinedAnswer = summaryParts.length ? textParts.filter(part => part.presentation !== "summary").map(part => part.text).join("\n") : undefined;
          // The parts budget drops trailing parts while the row text keeps them; recover exactly
          // that dropped tail so the answer is not lost and the reasoning is not repeated. A
          // reasoning-only row has no dropped tail and keeps its bubble hidden.
          const joinedParts = textParts.map(part => part.text).join("\n");
          const rowText = message.text ?? "";
          const plainText = joinedAnswer === "" && summaryParts.length && rowText.startsWith(joinedParts + "\n")
            ? rowText.slice(joinedParts.length + 1)
            : joinedAnswer;
          const originalCaption = imageCaption(userPresentation?.text ?? plainText ?? message.text, message.images?.length ?? 0);
          const caption = user ? hideUploadedImages(originalCaption, uploadSessionId, (message.images ?? []).filter(image => image.origin !== "tool_result").length) : originalCaption;
          const { bubble: bubbleImages, reread, tool: toolImages } = split[index]!;
          const imageOnly = Boolean(session && bubbleImages.length && !message.audio?.length && !caption.trim() && message.role !== "goal");
          const toolOnly = Boolean((tools.length || session && (reread || toolImages.length)) && !bubbleImages.length && !caption.trim());
          // With reasoning parts present, an empty answer leaves only the collapsed rows.
          const hideBubble = toolOnly || (plainText !== undefined && !caption.trim() && !bubbleImages.length);
          const time = sentAt ? <time dateTime={message.timestamp}>{sentAt}</time> : null;
          return (
            <Fragment key={message.id}>
              {newDay && date && !suppressDay ? <div className="history-day-separator"><span>{messageDayLabel(date)}</span></div> : null}
              <article data-history-message-id={message.id}
                aria-label={compaction ? "Context compaction" : runtime ? "Runtime command" : notice || plainNotice ? message.mailbox ? "Mailbox read" : "System notice" : user ? "You" : message.role === "goal" ? "Goal" : session?.provider ?? "Agent"}
                className={notice || plainNotice || runtime || compaction ? "history-message is-notice" : `history-message is-${message.role}${!user && !showAvatar ? " is-continuation" : ""}`}>
                {compaction ? message.text.trim() ? <details className="session-notice mailbox-event-disclosure"><summary className="session-notice-title">Context compacted{time}</summary><div className="session-notice-body"><MessageMarkdown text={message.text} /></div></details> : <div className="session-notice"><h3 className="session-notice-title"><span className="session-notice-label">Context compacted</span>{time}</h3></div> : plainNotice && noticePresentation ? <details className="session-notice mailbox-event-disclosure"><summary className="session-notice-title">{noticePresentation.summary}{time}</summary><div className="session-notice-body"><MessageMarkdown text={message.text} /></div></details> : plainNotice ? <PlainNotice text={message.text} time={time} /> : runtime ? <div className="session-notice runtime-command">
                  <h3 className="session-notice-title"><span className="session-notice-label">{runtime.title}</span>{time}</h3>
                  <code className="runtime-command-text">{runtime.text}</code>
                </div> : notice && message.mailbox && !noticePresentation ? <MailboxEventRow event={message.mailbox} body={notice.body} time={time} resolveSenderTitle={resolveSenderTitle ?? contextResolver} /> : notice ? <SessionNotice notice={notice} raw={message.text} time={time} summary={noticePresentation?.summary} suppressImages={Boolean(message.images?.length)}>
                  {message.images?.length && session ? <ConversationImages key={`${session.machine}/${session.id}`} machine={session.machine} history={session.id} images={message.images} markdownSource={message} /> : null}
                </SessionNotice> : <>
                {showAvatar ? <AgentBadge agent={session?.provider ?? "unknown"} decorative /> : null}
                {user ? time : null}
                {userPresentation ? <span className="history-source-label">{userPresentation.label}</span> : null}
                {summaryParts.map((part, index) => {
                  // The device setting decides the initial state; a manual toggle then
                  // survives re-renders because React only rewrites open when it changes.
                  const length = [...part.text].length;
                  const open = thinkingMode === "expanded" || (thinkingMode === "collapse-long" && length <= THINKING_COLLAPSE_THRESHOLD);
                  return <details key={index} className="conversation-tool history-summary" open={open}>
                    <summary className="conversation-tool-toggle">
                      <SelectChevronIcon className="conversation-tool-chevron" />
                      <strong>Thinking</strong>
                      <span className="conversation-tool-input">{length} chars</span>
                      <span className="history-summary-preview">{part.text}</span>
                    </summary>
                    <div className="conversation-tool-body"><MessageMarkdown text={part.text} /></div>
                  </details>;
                })}
                {hideBubble ? null : <div className={`history-bubble${imageOnly ? " is-image-only" : ""}`}
                  {...(message.role === "assistant" && onDemandButtons && caption.trim() ? onDemandBubbleProps(`${session?.machine}/${session?.id}/${message.id}`) : {})}
                  onCopy={userPresentation ? event => { event.clipboardData.setData("text/plain", message.text); event.preventDefault(); } : undefined}>
                  {message.role === "goal" ? <span className="history-goal-label">Goal</span> : null}
                  <MessageMarkdown text={user ? stripPasteWrappers(caption) : caption} suppressImages={Boolean(message.images?.length)}
                    uploadSessionId={user ? uploadSessionId : undefined} neutralUploads={user} files={user ? message.files : undefined} />
                  {user && session ? message.audio?.map(file => <ConversationAudioPlayer key={`${session.machine}/${session.id}/${file.id}`}
                    machine={session.machine} history={session.id} file={file} />) : null}
                  {bubbleImages.length && session ? <ConversationImages key={`${session.machine}/${session.id}`}
                    machine={session.machine} history={session.id} images={bubbleImages} markdownSource={message}
                    filenameLabels={user ? (imageOnly ? "image-only" : "descriptors") : undefined}
                    sentReply={user && uploadSessionId ? {sessionId: uploadSessionId, turnId: message.id} : undefined}
                    attachmentPaths={user && uploadSessionId ? uploadedFilePaths(stripPasteWrappers(originalCaption), uploadSessionId) : undefined} /> : null}
                  {message.role === "assistant" && caption.trim()
                    ? <MessageActions key={`actions/${session?.machine}/${session?.id}`} text={caption} messageKey={`${session?.machine}/${session?.id}/${message.id}`}
                        onQuote={onQuote ? () => onQuote({ text: caption, time: sentAt }) : undefined} />
                    : null}
                  {imageOnly && !user ? time : null}
                </div>}
                {!user && !imageOnly ? time : null}
                {tools.length ? <ConversationTools rows={tools} /> : null}
                {session && (reread || toolImages.length) ? <div className="history-tool-output">
                  {reread ? <p className="history-tool-reread">Read attachment</p> : null}
                  {toolImages.length ? <>
                    <span className="history-tool-label">Tool output</span>
                    <ConversationImages key={`${session.machine}/${session.id}`} machine={session.machine} history={session.id} images={toolImages} markdownSource={message} />
                  </> : null}
                </div> : null}
                </>}
              </article>
            </Fragment>
          );
  };
  const rendered: ReactNode[] = [];
  for (let index = 0; index < rows.length;) {
    const first = rows[index]!;
    const isToolOnly = (row: typeof first) => row.tools.length > 0 && !row.message.text && !row.message.images?.length;
    let end = index;
    if (isToolOnly(first)) while (end + 1 < rows.length && isToolOnly(rows[end + 1]!)) end++;
    const run = rows.slice(index, end + 1);
    const tools = run.flatMap(row => row.tools);
    if (isToolOnly(first)) {
      const date = messageDate(first.message.timestamp);
      const previousDate = messageDate(rows[index - 1]?.message.timestamp);
      const newDay = Boolean(date && date.toDateString() !== previousDate?.toDateString());
      const key = `${session?.machine}/${session?.id}/${first.message.id}`;
      const showAvatar = newDay || rows[index - 1]?.message.role !== first.message.role;
      const last = run[run.length - 1]!.message;
      const endTime = messageTimeLabel(messageDate(last.timestamp));
      rendered.push(<Fragment key={key}>
        {newDay && date ? <div className="history-day-separator"><span>{messageDayLabel(date)}</span></div> : null}
        <ConversationToolGroup rows={tools} timestamps={run.flatMap(row => row.tools.map(() => row.message.timestamp))} growing={working && end === rows.length - 1}
          renderSummary={toggle => <article aria-label={session?.provider ?? "Agent"}
            className={`history-message is-${first.message.role}${showAvatar ? "" : " is-continuation"}`}>
            {showAvatar ? <AgentBadge agent={session?.provider ?? "unknown"} decorative /> : null}
            {toggle}
            {endTime ? <time dateTime={last.timestamp}>{endTime}</time> : null}
          </article>}>
          {run.map((row, offset) => renderRow(row, index + offset, offset === 0, offset === 0 && tools.length > 1))}
        </ConversationToolGroup>
      </Fragment>);
    } else rendered.push(renderRow(first, index));
    index = end + 1;
  }
  return (<>
    <div className="history-messages auto-hide-scrollbar" ref={conversation.viewportRef}>
      {latestMessagePaging && olderCursor ? <button className="btn ghost history-load-older" type="button" disabled={loading} onClick={() => void conversation.loadOlder()}>{loading ? "Loading…" : "Load older"}</button> : null}
      {rendered}
        {loading && messages.length === 0 ? <p>Loading conversation…</p> : null}
        {browsingOlder ? null : outgoing}
        {showWorking ? <p className="history-working" role="status">
          Working<span className="history-working-dots" aria-hidden="true"><span /><span /><span /></span>
        </p> : null}
      </div>
      {latestMessagePaging ? (
        browsingOlder ? (
          <div className="history-pagination">
            <button className="btn ghost" type="button" disabled={loading} onClick={onJumpToLatest}>Jump to latest</button>
          </div>
        ) : null
      ) : <div className="history-pagination">
        {messagePage > 0 ? (
          <button className="btn ghost" type="button" disabled={loading} onClick={() => {
            const page = messagePage - 1;
            void conversation.loadPage(messagePageCursors[page], page, messagePageCursors);
          }}>Previous</button>
        ) : null}
        {messageCursor ? (
          <button className="btn ghost" type="button" disabled={loading} onClick={() => {
            const cursors = [...messagePageCursors.slice(0, messagePage + 1), messageCursor];
            void conversation.loadPage(messageCursor, messagePage + 1, cursors);
          }}>{loading ? "Loading…" : "Next"}</button>
        ) : null}
      </div>}
    </>
  );
}
