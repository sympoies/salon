import { CODEX_SHELL_CAPABILITY, isOutboxProvider } from "@agent-console/shared/api";
import { CONVERSATION_IMAGE_TYPES } from "@agent-console/shared/conversation-images";
import { extractUploadedFiles, type OutgoingAttachment } from "./attachmentPaths.ts";
import { sharedOutboxClient, useSharedOutbox, usesSharedOutbox, type TakenBackReply } from "./sharedOutboxClient.ts";
import { isShellReply } from "@agent-console/shared/shared-outbox";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ClipboardEvent, DragEvent } from "react";
import { conversationOutbox, useConversationOutbox } from "./conversationOutbox.ts";
import { uploadAttachment, fetchSavedDrafts, fetchSavedDraftText, discardSavedDraft } from "./api.ts";
import type { SavedDraft } from "@agent-console/shared";
import { ConversationAttachIcon, ConversationCommandsIcon, ConversationMicIcon, ConversationSendIcon } from "./icons.tsx";
import { shellQuotePathForTerminal } from "./shellQuote.ts";
import { plainVoiceOnlyMessage } from "./voicePrompt.ts";
import { isMacTauri } from "./runtime.ts";
import { filesFromTerminalClipboardData, terminalClipboardActionErrorMessage, terminalPasteEventAction } from "./terminalClipboard.ts";
import { isMacosFilePasteCandidate, readMacosClipboardFiles } from "./terminalNativeClipboard.ts";
import { ComposerAttachment } from "./ComposerAttachment.tsx";
import { SpeechComposer } from "./SpeechComposer.tsx";
import { parseTurnStateV1 } from "./sessionActivity.ts";
import { isSessionResumeAvailable, sessionLabel } from "./format.ts";
import { sessionKey } from "./layout.ts";
import { READ_ONLY_HINT, isReadOnlySession } from "./readOnlySession.ts";
import { hasTerminalView } from "./sessionTerminalView.ts";
import { SILENT_TURN_MS, silentTurnMinutes, stuckTurn } from "./stuckTurn.ts";
import { isPhoneTier } from "./phoneTier.ts";
import { useConfirmation } from "./useConfirmation.tsx";
import { ModelSwitchDialog } from "./ModelSwitchDialog.tsx";
import { canSwitchModel, isModelSwitch } from "./modelSwitch.ts";
import { ProviderCommandBar } from "./ProviderCommandBar.tsx";
import { conversationCommandBlock, providerCommands, type ProviderCommand } from "./providerCommands.ts";
import type { HistoryMessage, Session } from "./types.ts";
import { Tooltipped } from "./Tooltipped.tsx";

// A working session queues replies; the message list shows Working (#942).
const BUSY_REPLY_HINT = "busy";

export interface ConversationReplyDraft {
  readonly text: string;
  readonly attachments?: readonly OutgoingAttachment[];
  readonly incarnation: string | undefined;
  readonly error: string;
  readonly sending?: boolean;
  /** The taken-back replies whose text this draft holds. An emptied draft holds none. */
  readonly takenBack?: readonly string[];
}
export type ConversationReplyDrafts = Map<string, ConversationReplyDraft>;
export interface ConversationRecovery { onRecover(): void; readonly pending: boolean }

// Each dashboard owns its draft map. Subscribers share pending state
// synchronously, including when a tile and the full pane coexist or remount.
const draftListeners = new WeakMap<ConversationReplyDrafts, Map<string, Set<() => void>>>();

function subscribeDraft(drafts: ConversationReplyDrafts, key: string, listener: () => void) {
  let keys = draftListeners.get(drafts);
  if (!keys) { keys = new Map(); draftListeners.set(drafts, keys); }
  let listeners = keys.get(key);
  if (!listeners) { listeners = new Set(); keys.set(key, listeners); }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) keys.delete(key);
  };
}

/** What joins a draft to a quoted voice block: a blank line unless the draft is empty. */
function blockSeparator(text: string): string {
  return text ? "\n".repeat(Math.max(0, 2 - (/\n*$/.exec(text)?.[0].length ?? 0))) : "";
}

function publishDraft(drafts: ConversationReplyDrafts, key: string, draft: ConversationReplyDraft) {
  const previous = drafts.get(key);
  const becameEmpty = Boolean(previous?.text || previous?.attachments?.length) && !draft.text && !draft.attachments?.length;
  if (draft.takenBack && !draft.text && !draft.attachments?.length) draft = { ...draft, takenBack: undefined };
  if (!draft.text && !draft.attachments?.length && !draft.error && !draft.sending) drafts.delete(key);
  else drafts.set(key, draft);
  for (const listener of draftListeners.get(drafts)?.get(key) ?? []) listener();
  if (becameEmpty) conversationOutbox().wake();
}

/** Put an unsent reply back into the composer, after anything already typed there. */
export function appendToReplyDraft(drafts: ConversationReplyDrafts, session: Session, text: string) {
  const key = sessionKey(session);
  const before = drafts.get(key);
  const occupied = Boolean(before?.text || before?.attachments?.length);
  publishDraft(drafts, key, { ...before, text: (before?.text ?? "") + blockSeparator(before?.text ?? "") + text,
    incarnation: occupied ? before!.incarnation : session.session_incarnation, error: "" });
}

/**
 * Put a taken-back reply after anything already in the composer. False leaves both alone: the draft is being
 * sent, belongs to an earlier session launch, or would mix a shell command with other text.
 */
export function restoreTakenBack(drafts: ConversationReplyDrafts, session: Session, copy: TakenBackReply): boolean {
  const key = sessionKey(session), before = drafts.get(key);
  if (before?.takenBack?.includes(copy.id)) return true;
  const occupied = Boolean(before?.text || before?.attachments?.length);
  if (before?.sending || (occupied && (before!.incarnation !== session.session_incarnation
    || isShellReply(before!.text) || isShellReply(copy.text)))) return false;
  const linked = extractUploadedFiles(copy.text, session.id), text = before?.text ?? "";
  publishDraft(drafts, key, { ...before, text: linked.text ? text + blockSeparator(text) + linked.text : text,
    attachments: [...(before?.attachments ?? []), ...linked.files.map(({ path }) => copy.attachments.find(file => file.path === path) ?? { path })],
    incarnation: session.session_incarnation, error: "", takenBack: [...(before?.takenBack ?? []), copy.id] });
  return true;
}

const NO_DRAFTS: ConversationReplyDrafts = new Map();
const NONE_TAKEN_BACK: readonly string[] = [];
/** The taken-back replies the session's draft holds now, so the conversation does not show them twice. */
export function useDraftTakenBack(drafts: ConversationReplyDrafts = NO_DRAFTS, session: Session): readonly string[] {
  const key = sessionKey(session);
  const subscribe = useCallback((listener: () => void) => subscribeDraft(drafts, key, listener), [drafts, key]);
  const read = useCallback(() => drafts.get(key)?.takenBack ?? NONE_TAKEN_BACK, [drafts, key]);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * Focus the reply textarea in a mounted view and put the caret at the end of
 * the draft, as after appending a quote (#1248). A collapsed composer cannot
 * take focus; its owner opens it and focuses when it becomes visible.
 */
export function focusReplyDraftTextarea(root: ParentNode | null | undefined): void {
  const textarea = root?.querySelector<HTMLTextAreaElement>(".conversation-composer textarea");
  if (!textarea) return;
  textarea.focus();
  if (document.activeElement !== textarea) return;
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
}

/**
 * Whether the session's reply draft is mid-send (#1248). Views offering Quote
 * hide it while a send is pending: a successful send clears the draft, so a
 * quote appended during the send would be lost.
 */
export function useReplyDraftSending(drafts: ConversationReplyDrafts, session: Session): boolean {
  const key = sessionKey(session);
  const subscribe = useCallback((listener: () => void) => subscribeDraft(drafts, key, listener), [drafts, key]);
  const readSending = useCallback(() => drafts.get(key)?.sending ?? false, [drafts, key]);
  return useSyncExternalStore(subscribe, readSending, readSending);
}

interface ConversationComposerProps {
  readonly session: Session;
  readonly machineReachable: boolean;
  readonly replyDrafts?: ConversationReplyDrafts;
  /** The conversation transcript, whose last message a stuck turn resends (#921). */
  readonly messages?: readonly HistoryMessage[];
  /** The latest history page has settled; its first snapshot is hydration, not activity. */
  readonly messagesReady?: boolean;
  /** The Dashboard's resume of this session, with its pending state (#921). */
  readonly recovery?: ConversationRecovery;
  /** The view's switch to this session's terminal, where it has one (#921). */
  readonly onTerminal?: () => void;
  readonly composerId?: string;
  readonly hidden?: boolean;
  /** The provider command bar is open (toggled by the Provider commands button). */
  readonly commandBarOpen?: boolean;
  readonly onToggleCommandBar?: () => void;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onVoiceOpenChange: (open: boolean) => void;
}

/**
 * The reply composer. A session the viewer may only read gets the hint in place
 * of the textarea, attach and voice controls, which the edge would refuse.
 */
export function ConversationComposer(props: ConversationComposerProps) {
  if (isReadOnlySession(props.session)) {
    return <p className="conversation-read-only hint" role="status" hidden={props.hidden}>{READ_ONLY_HINT}</p>;
  }
  return <EditableConversationComposer {...props} />;
}

function EditableConversationComposer({ session, machineReachable, replyDrafts, messages = [], messagesReady = false, recovery, onTerminal, composerId = "conversation-composer", hidden = false, commandBarOpen = false, onToggleCommandBar, onBusyChange, onVoiceOpenChange }: ConversationComposerProps) {
  const key = sessionKey(session);
  const localDrafts = useRef<ConversationReplyDrafts>(new Map()).current;
  const drafts = replyDrafts ?? localDrafts;
  const emptyDraft = useMemo<ConversationReplyDraft>(() => ({
    text: "", incarnation: session.session_incarnation, error: "",
  }), [session.session_incarnation]);
  const subscribe = useCallback((listener: () => void) => subscribeDraft(drafts, key, listener), [drafts, key]);
  const readDraft = useCallback(() => drafts.get(key) ?? emptyDraft, [drafts, key, emptyDraft]);
  const reply = useSyncExternalStore(subscribe, readDraft, readDraft);
  const { text: draft, incarnation: draftIncarnation, error } = reply;
  const sending = reply.sending ?? false;
  const provider = session.provider_resume?.provider ?? session.agent;
  const agy = provider === "agy";
  const outbox = useConversationOutbox();
  const shared = useSharedOutbox(session);
  const sharedReply = usesSharedOutbox(session);
  const queued = outbox.items(session);
  const outboxVersion = outbox.snapshot();
  const updateReply = useCallback((patch: Partial<ConversationReplyDraft>) => {
    const before = readDraft();
    publishDraft(drafts, key, { ...before, ...patch });
  }, [drafts, key, readDraft]);
  const [savedDrafts, setSavedDrafts] = useState<readonly SavedDraft[] | null>(null);
  const [savedOpen, setSavedOpen] = useState(false);
  const [savedUnsupported, setSavedUnsupported] = useState(false);
  const [savedSelected, setSavedSelected] = useState<SavedDraft | null>(null);
  const [savedEmpty, setSavedEmpty] = useState<string | null>(null);
  const [discardUnsupported, setDiscardUnsupported] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [savedText, setSavedText] = useState<string | null>(null);
  const [savedError, setSavedError] = useState("");
  // The session launch the model picker was opened for, while it is open (#959).
  const [modelSwitchTarget, setModelSwitchTarget] = useState<string | null>(null);
  const { confirmation, requestConfirmation, dismissConfirmation } = useConfirmation();
  const savedTarget = `${key}:${session.session_incarnation ?? ""}`;
  const savedTargetRef = useRef(savedTarget);
  const savedRequest = useRef(0);
  savedTargetRef.current = savedTarget;
  // Reset before the mounted controls can be clicked: a passive effect can
  // otherwise clear an immediately resolved list request after it opens.
  useLayoutEffect(() => {
    dismissConfirmation(); setModelSwitchTarget(null);
    setSavedDrafts(null); setSavedOpen(false); setSavedUnsupported(false); setSavedText(null); setSavedSelected(null); setSavedEmpty(null); setDiscardUnsupported(false); setDiscarding(false); setSavedError("");
    return () => { savedRequest.current++; };
  }, [dismissConfirmation, savedTarget]);
  useLayoutEffect(() => {
    if (hidden) { dismissConfirmation(); setModelSwitchTarget(null); savedRequest.current++; setSavedOpen(false); setSavedText(null); }
  }, [dismissConfirmation, hidden]);
  const openSavedDrafts = async () => {
    const request = ++savedRequest.current;
    setSavedText(null);
    try {
      const result = await fetchSavedDrafts(session.machine, session.id);
      if (savedTargetRef.current !== savedTarget || savedRequest.current !== request) return;
      if (!result || result.length === 0) { setSavedUnsupported(true); return; }
      setSavedDrafts(result); setSavedOpen(true); setSavedError("");
    } catch { if (savedTargetRef.current === savedTarget && savedRequest.current === request) setSavedError("Could not load saved drafts."); }
  };
  const readSavedDraft = async (item: SavedDraft) => {
    const request = ++savedRequest.current;
    setSavedText(null); setSavedSelected(null); setSavedError("");
    try {
      const text = await fetchSavedDraftText(session.machine, session.id, item.draft_id);
      if (savedTargetRef.current !== savedTarget || savedRequest.current !== request) return;
      if (text === null) { setSavedUnsupported(true); setSavedOpen(false); return; }
      setSavedSelected(item); setSavedText(text); setSavedError("");
    } catch { if (savedTargetRef.current === savedTarget && savedRequest.current === request) setSavedError("Could not load saved draft."); }
  };
  const discardOpenDraft = async () => {
    if (!savedSelected || discarding) return;
    const request = ++savedRequest.current;
    setDiscarding(true); setSavedError("");
    try {
      const result = await discardSavedDraft(session.machine, session.id, savedSelected.draft_id);
      if (savedTargetRef.current !== savedTarget || savedRequest.current !== request) return;
      if (!result) { setDiscardUnsupported(true); setSavedError("Discard is unsupported by this runtime."); return; }
      setSavedDrafts(items => items?.filter(item => item.draft_id !== savedSelected.draft_id) ?? null);
      setSavedText(null); setSavedSelected(null);
      if (result.remaining === 0 || result.stale_draft === null) { setSavedEmpty(session.stale_draft?.draft_id ?? null); setSavedOpen(false); }
    } catch { if (savedTargetRef.current === savedTarget && savedRequest.current === request) setSavedError("Could not discard saved draft."); }
    finally { if (savedTargetRef.current === savedTarget) setDiscarding(false); }
  };
  const restoreSavedDraft = async () => {
    if (savedText === null || sending) return;
    const currentDraft = readDraft();
    if (currentDraft.text || currentDraft.attachments?.length) {
      const request = savedRequest.current;
      const confirmed = await requestConfirmation({
        title: "Replace composer draft",
        message: "Replace the current composer text with this saved draft?",
        confirmLabel: "Replace",
      });
      if (!confirmed || savedRequest.current !== request || readDraft().sending) return;
    }
    const linked = extractUploadedFiles(savedText, session.id);
    const text = linked.text;
    updateReply({ text, attachments: linked.files.map(({ path }) => ({ path })), incarnation: session.session_incarnation, error: "", takenBack: undefined });
    savedRequest.current++; setSavedOpen(false); setSavedText(null);
  };
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const resize = () => {
      textarea.style.height = "34px";
      const height = draft ? Math.max(34, textarea.scrollHeight) : 34;
      textarea.style.height = `${Math.min(120, height)}px`;
      textarea.style.overflowY = height > 120 ? "auto" : "hidden";
    };
    resize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(resize);
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [draft, hidden]);
  // A reply is its own bubble in the conversation, so no "Sent" notice (#969).
  const [voiceToken, setVoiceToken] = useState(0);
  const [uploading, setUploading] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const currentIncarnation = useRef(session.session_incarnation);
  currentIncarnation.current = session.session_incarnation;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => { onBusyChange(sending || queued.some(item => outbox.isSending(item.id))); }, [onBusyChange, sending, queued, outbox, outboxVersion]);

  const state = parseTurnStateV1(session.turn_state);
  const restarted = Boolean(draft || reply.attachments?.length) && draftIncarnation !== session.session_incarnation;
  const terminalView = hasTerminalView(session);
  const hint = restarted ? "This session restarted. Discard this draft before replying to the new session."
    : !machineReachable || session.status !== "running" ? terminalView ? "This session is unavailable. Return to the terminal to check it." : "This session is unavailable."
    : !session.session_incarnation ? (terminalView ? "This session cannot confirm a safe reply target. Use the terminal." : "This session cannot confirm a safe reply target.")
    : !isOutboxProvider(provider) ? terminalView ? "Replies are unavailable for this provider. Use the terminal." : "Replies are unavailable for this provider."
    : !agy && (state?.phase === "working" || state?.phase === "starting") ? BUSY_REPLY_HINT
    : "";
  // A stopped session the Dashboard can resume offers Recover here instead of
  // the terminal hint (#921); a failed startup keeps its own Retry there.
  const recoverable = Boolean(recovery) && machineReachable && !restarted && isSessionResumeAvailable(session)
    && session.startup?.state !== "failed";
  const status = error || uploading || (hint === BUSY_REPLY_HINT || recoverable ? "" : hint);
  // A failed turn names its cause and offers one tap to try again (#921).
  const stuck = hint || state?.phase === "unresponsive" || state?.phase === "needs_input" || state?.current_turn?.attention
    ? null : stuckTurn(state, session.auto_resume, messages);
  const [resending, setResending] = useState(false);
  // A model switch runs no turn, so its outcome can stay unknown; that must not
  // keep Continue away from a session that needs it (#959).
  const sharedPending = sharedReply && shared.targets(session).some(row =>
    row.admissions.length > 0 || shared.outgoingItems(row).some(item =>
      item.state !== "submitted" && item.state !== "command_dispatched" && item.state !== "cancelled" && item.state !== "refused"
      && !(stuck?.unavailableModel && item.state === "unknown" && isModelSwitch(item.text))));
  // A working turn with no activity for a while may be stuck (#921). Activity
  // is the phase change, the newest transcript message, or a turn state
  // revision this page saw change; opening the page is not activity.
  const [revisionSeen, setRevisionSeen] = useState(() => ({ key: `${key}:${state?.revision}`, at: 0 }));
  const revisionKey = `${key}:${state?.revision}`;
  if (revisionSeen.key !== revisionKey) setRevisionSeen({ key: revisionKey, at: Date.now() });
  // A notice is machine text, not agent output: it is never activity.
  const activityMessages = messages.filter(message => !message.row_class && message.role !== "notice");
  const latestMessage = activityMessages.at(-1);
  const [messageSeen, setMessageSeen] = useState(() => ({ key, ready: messagesReady, latest: latestMessage, at: 0 }));
  if (messageSeen.key !== key) {
    setMessageSeen({ key, ready: messagesReady, latest: latestMessage, at: 0 });
  } else if (messagesReady && (!messageSeen.ready || messageSeen.latest?.id !== latestMessage?.id
    || messageSeen.latest?.text !== latestMessage?.text)) {
    // The first settled page (even an empty one) only seeds the comparison.
    // Later messages/streaming text are activity even without a usable clock.
    setMessageSeen({ key, ready: true, latest: latestMessage,
      at: messageSeen.ready && latestMessage ? Date.now() : messageSeen.at });
  }
  const newestMessageAt = activityMessages.reduce((latest, message) => Math.max(latest, Date.parse(message.timestamp ?? "") || 0), 0);
  const lastActivityAt = Math.max(Date.parse(state?.phase_changed_at ?? "") || 0, newestMessageAt, revisionSeen.at, messageSeen.at);
  const [now, setNow] = useState(() => Date.now());
  const silentMinutes = hint === BUSY_REPLY_HINT ? silentTurnMinutes(state?.phase, lastActivityAt, Date.now()) : null;
  useEffect(() => {
    if (hint !== BUSY_REPLY_HINT || state?.phase !== "working") return;
    // Wake when the turn would turn silent, then each minute to keep counting.
    const quiet = Date.now() - lastActivityAt;
    const timer = setTimeout(() => setNow(Date.now()), quiet < SILENT_TURN_MS ? SILENT_TURN_MS - quiet : 60_000 - (quiet % 60_000));
    return () => clearTimeout(timer);
  }, [hint, state?.phase, lastActivityAt, now]);
  // The resend waits for any tracked reply and for the draft, as a typed reply would.
  const canResend = queued.length === 0 && !sharedPending && !sending && !resending;
  const resendAction = !agy && stuck?.action && canResend && !draft && !reply.attachments?.length ? stuck.action : undefined;
  // The switch leaves the draft alone, so a draft does not hide it.
  const switchableModel = canResend && canSwitchModel(session) ? stuck?.unavailableModel : undefined;
  useEffect(() => { if (!switchableModel) setModelSwitchTarget(null); }, [switchableModel]);
  const canSend = (!hint || hint === BUSY_REPLY_HINT) && !sending && !uploading && Boolean(draft.trim() || reply.attachments?.length);
  useEffect(() => {
    void outbox.reconcile(session, machineReachable).catch(() => {});
    void outbox.expire(session).catch(() => {});
    if (!agy && sharedReply) void outbox.transfer(session, items => sharedOutboxClient().transferAdmissions(session, items)).catch(() => {});
  }, [outbox, outboxVersion, session, machineReachable, agy, sharedReply]);

  const updateDraft = (text: string) => {
    updateReply({ text, incarnation: draft || readDraft().attachments?.length ? draftIncarnation : session.session_incarnation, error: "" });
  };
  // Files go to the session host; their paths are added when the reply is sent.
  const failed = (message: string) => updateReply({ error: message });
  const attach = async (files: readonly File[]) => {
    if (agy || files.length === 0) return;
    setUploading(files.length === 1 ? "Uploading file…" : `Uploading ${files.length} files…`);
    updateReply({ error: "" });
    const attachments: OutgoingAttachment[] = [];
    try {
      for (const file of files) {
        const result = await uploadAttachment(session.machine, session.id, file);
        if (!result.ok || !result.path) {
          failed(result.error ?? `Upload failed: ${file.name}`);
          return;
        }
        attachments.push({ path: result.path, original_name: result.original_name, bytes: result.bytes,
          ...(CONVERSATION_IMAGE_TYPES.some(type => type === file.type) ? { preview: file } : {}) });
      }
      const current = readDraft();
      updateReply({ attachments: [...(current.attachments ?? []), ...attachments],
        incarnation: current.text || current.attachments?.length ? current.incarnation : session.session_incarnation });
      textareaRef.current?.focus();
    } catch {
      failed(files.length === 1 ? "Upload failed" : "Some uploads failed");
    } finally {
      if (mounted.current) setUploading("");
    }
  };
  const attachBlocked = agy || sending || Boolean(uploading) || restarted || (Boolean(hint) && hint !== BUSY_REPLY_HINT);
  // Paste and drop take the terminal's file extraction and the same upload as the
  // paperclip. Files win over any path text beside them, so a client-local path
  // is never sent; plain text stays an ordinary textarea paste (#1049).
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const data = event.clipboardData;
    const text = data.getData("text");
    const macTauri = isMacTauri();
    const action = terminalPasteEventAction({
      files: filesFromTerminalClipboardData(data), text, canPasteTerminal: true, canReadNativeFiles: macTauri,
      hasNativeFileCandidate: macTauri && isMacosFilePasteCandidate(Array.from(data.types), text),
    });
    if (action.kind !== "upload-files" && action.kind !== "read-native-files") return;
    event.preventDefault();
    if (attachBlocked) return;
    void (action.kind === "upload-files" ? Promise.resolve(action.files) : readMacosClipboardFiles())
      .then(attach, () => failed(terminalClipboardActionErrorMessage(action)));
  };
  const onDragOver = (event: DragEvent<HTMLElement>) => {
    if (Array.from(event.dataTransfer?.types ?? []).includes("Files")) event.preventDefault();
  };
  const onDrop = (event: DragEvent<HTMLElement>) => {
    const files = filesFromTerminalClipboardData(event.dataTransfer);
    if (files.length === 0) return;
    event.preventDefault();
    if (!attachBlocked) void attach(files);
  };
  const send = async (replyText?: string, expectedIncarnation?: string): Promise<boolean> => {
    const currentDraft = readDraft();
    const text = replyText ?? currentDraft.text;
    const paths = (currentDraft.attachments ?? []).map(file => shellQuotePathForTerminal(file.path)).join("\n");
    const content = paths ? `${paths}${text.trim() ? `\n${text}` : ""}` : text;
    const allowed = (!hint || hint === BUSY_REPLY_HINT)
      && (expectedIncarnation === undefined || expectedIncarnation === session.session_incarnation)
      && !sending && !uploading
      && !currentDraft.sending && Boolean(content.trim());
    if (!allowed) return false;
    const prompt = plainVoiceOnlyMessage(content.trim());
    updateReply({ sending: true, error: "" });
    try {
      await shared.enqueue(session, prompt, currentDraft.attachments, currentDraft.takenBack);
      if (currentIncarnation.current === currentDraft.incarnation) updateReply({ text: "", attachments: [], error: "" });
      return true;
    } catch (cause) {
      updateReply({ error: cause instanceof Error ? cause.message : "Could not save the reply. Your draft has been kept." });
      return false;
    } finally {
      updateReply({ sending: false });
    }
  };

  // A tapped command goes through the same path as a typed reply, so the provider
  // receives it as typed input. It leaves the draft and its attachments alone.
  const commandBlock = (command: ProviderCommand) => conversationCommandBlock(command)
    ?? (hint && hint !== BUSY_REPLY_HINT ? hint : null)
    ?? (sending || uploading ? "A reply is being sent." : null);
  const sendCommand = async (command: ProviderCommand) => {
    if (command.kind !== "text" || commandBlock(command)) return;
    try {
      await shared.enqueue(session, command.text);
    } catch (cause) {
      updateReply({ error: cause instanceof Error ? cause.message : "Could not send the command. Use the terminal." });
    }
  };

  const resend = async (text: string) => {
    setResending(true);
    try {
      await shared.enqueue(session, text);
    } catch (cause) {
      updateReply({ error: cause instanceof Error ? cause.message : "Could not resend. Use the terminal." });
    } finally {
      if (mounted.current) setResending(false);
    }
  };

  return (
    <footer id={composerId} className="conversation-composer" hidden={hidden} onDragOver={onDragOver} onDrop={onDrop}>
      {session.stale_draft && !savedUnsupported && savedEmpty !== session.stale_draft.draft_id ? <div className="conversation-saved-drafts-row"><button type="button" className="btn ghost" onClick={() => void openSavedDrafts()}>Saved drafts</button></div> : null}
      {confirmation}
      {savedOpen ? <section className="conversation-saved-drafts" aria-label="Saved drafts">
        <h3>Saved drafts</h3>
        {savedDrafts?.map(item => <button type="button" className="btn ghost" key={item.draft_id} onClick={() => void readSavedDraft(item)}>{new Date(item.saved_at).toLocaleString()} · {item.bytes} bytes</button>)}
        {savedText !== null ? <><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{savedText}</pre><button type="button" className="btn" onClick={() => void restoreSavedDraft()}>Restore</button><button type="button" className="btn ghost" disabled={discarding || discardUnsupported} onClick={() => void discardOpenDraft()}>Discard</button></> : null}
        <button type="button" className="btn ghost" onClick={() => { savedRequest.current++; setSavedOpen(false); setSavedText(null); }}>Close</button>
      </section> : null}
      {savedError ? <p className="conversation-saved-drafts" role="alert">{savedError}</p> : null}
      {recoverable && recovery ? <div className="conversation-stuck" role="status">
        <span className="conversation-stuck-text">This session stopped.</span>
        <button type="button" className="btn ghost" aria-busy={recovery.pending} disabled={recovery.pending}
          onClick={() => recovery.onRecover()}>Recover</button>
      </div> : null}
      {silentMinutes !== null ? <div className="conversation-stuck" role="status">
        <span className="conversation-stuck-text">{`Possibly stuck: no activity for ${silentMinutes} min.${onTerminal || !terminalView ? "" : " Check the terminal."}`}</span>
        {onTerminal && terminalView ? <button type="button" className="btn ghost" onClick={onTerminal}>Open terminal</button> : null}
      </div> : null}
      {stuck ? <div className="conversation-stuck" role="status">
        <span className="conversation-stuck-text">{stuck.text}</span>
        {switchableModel ? <button type="button" className="btn ghost" onClick={() => setModelSwitchTarget(savedTarget)}>Switch model</button> : null}
        {resendAction ? <button type="button" className="btn ghost" onClick={() => void resend(resendAction.text)}>{resendAction.label}</button> : null}
      </div> : null}
      {switchableModel && modelSwitchTarget === savedTarget ? <ModelSwitchDialog session={session} failedModel={switchableModel}
        onClose={() => setModelSwitchTarget(null)} onSwitch={command => { setModelSwitchTarget(null); void resend(command); }} /> : null}
      {reply.attachments?.length ? <div className="composer-attachments" aria-label="Attachments">
        {reply.attachments.map((attachment, index) => <ComposerAttachment key={`${attachment.path}:${index}`} attachment={attachment} disabled={sending} onRemove={() => {
          updateReply({ attachments: readDraft().attachments?.filter((_, position) => position !== index) });
          textareaRef.current?.focus();
        }} />)}
      </div> : null}
      {commandBarOpen ? <ProviderCommandBar commands={providerCommands(session.agent)} blockedReason={commandBlock}
        onCommand={(command) => void sendCommand(command)} /> : null}
      <div className="conversation-composer-row">
        {agy ? null : <>
          <Tooltipped as="button" type="button" className="conversation-attach" aria-label="Attach files" tooltip="Attach files"
            disabled={attachBlocked}
            onClick={() => fileInputRef.current?.click()}><ConversationAttachIcon /></Tooltipped>
          {onToggleCommandBar ? <Tooltipped as="button" type="button" className="conversation-commands" aria-label="Provider commands" tooltip="Provider commands"
            aria-pressed={commandBarOpen} disabled={providerCommands(session.agent).length === 0}
            onClick={onToggleCommandBar}><ConversationCommandsIcon /></Tooltipped> : null}
          <input ref={fileInputRef} type="file" multiple className="conversation-file-input" tabIndex={-1} aria-hidden="true"
            onChange={(event) => {
              const files = [...(event.currentTarget.files ?? [])];
              event.currentTarget.value = "";
              void attach(files);
            }} />
        </>}
        <textarea ref={textareaRef} aria-label="Reply to session" placeholder="Reply to this session…" rows={1}
          value={draft} disabled={sending} onChange={(event) => updateDraft(event.target.value)} onPaste={onPaste}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            // Keep the phone keyboard newline behavior aligned with Dashboard's layout.
            if (isPhoneTier()) return;
            event.preventDefault();
            void send();
          }} />
        <Tooltipped as="button" type="button" className="conversation-voice" aria-label="Voice" tooltip="Voice"
          disabled={restarted || !session.session_incarnation}
          onClick={() => {
            if (!draft && !readDraft().attachments?.length) updateReply({ incarnation: session.session_incarnation });
            setVoiceToken((token) => token + 1);
          }}><ConversationMicIcon /></Tooltipped>
        {draft.trim() || reply.attachments?.length || sending ? <Tooltipped as="button" type="button" className="conversation-send" aria-label="Send reply" tooltip={sending ? "Sending…" : "Send reply"}
          aria-busy={sending} disabled={!canSend} onClick={() => void send()}>
          <ConversationSendIcon />
        </Tooltipped> : null}
      </div>
      {status ? <p className={error ? "history-error" : "conversation-hint"} role={error ? "alert" : "status"}>{status}</p> : null}
      {provider === "codex" && session.capabilities?.includes(CODEX_SHELL_CAPABILITY) && isShellReply(draft)
        ? <p className="conversation-hint" role="status">This command runs outside the Codex sandbox with full access, even if the session is read-only.</p> : null}
      <div className="conversation-composer-actions">
        {restarted ? <button type="button" className="btn ghost" disabled={sending} onClick={() => {
          updateReply({ text: "", attachments: [], incarnation: session.session_incarnation, error: "" });
        }}>Discard draft</button> : null}
      </div>
      <SpeechComposer machine={session.machine} id={session.id} agent={session.agent} sessionIncarnation={draftIncarnation ?? session.session_incarnation ?? ""}
        targetLabel={sessionLabel(session)} showTrigger={false} openRequestToken={voiceToken}
        onBeforeOpen={() => {}} onOpenChange={onVoiceOpenChange}
        onTranscript={(text) => {
          const current = readDraft();
          const separator = blockSeparator(current.text);
          updateReply({ text: `${current.text}${separator}${text}`, error: "" });
        }}
        onSendTranscript={(text, expectedIncarnation) => {
          const current = readDraft();
          const separator = blockSeparator(current.text);
          const content = `${current.text}${separator}${text}`;
          updateReply({ text: content, incarnation: expectedIncarnation, error: "" });
          return send(content, expectedIncarnation);
        }} />
    </footer>
  );
}
