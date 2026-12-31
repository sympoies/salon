import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { sendSessionInput } from "./api.ts";
import { type SpecialKey } from "./frames.ts";
import { defaultScheduler } from "./scheduler.ts";
import { type TerminalCompositionGuard } from "./terminalComposition.ts";
import {
  isKeyboardActivationArea,
  keyboardActivationRect,
  shouldGateTerminalFocus,
} from "./terminalFocus.ts";
import {
  BASE_TERMINAL_FONT_SIZE,
  createTerminalInstance,
  type TerminalConnectionStatus,
  type TerminalTouchMenu,
} from "./terminalInstance.ts";
import { confirmTerminalLinkOpen, openExternalTerminalUrl } from "./terminalLinks.ts";
import { useConfirmation } from "./useConfirmation.tsx";
import type { TerminalLinkEntry } from "./terminalLinkRegistry.ts";
import { hasCoarsePrimaryPointer } from "./terminalPointer.ts";
import {
  keyboardInsetFromViewport,
  keyboardWasDismissed,
  preventKeyBarMouseFocus,
  setKeyboardInsetStyle,
} from "./terminalViewport.ts";
import type { TerminalRenderMode } from "./terminalRenderMode.ts";
import {
  selectionRangeFromWordDrag,
  terminalCellFromPoint,
  type SelectionEndpoints,
  type TerminalSessionSwipeDirection,
} from "./terminalTouch.ts";
import {
  createTerminalStatusController,
  type TerminalStatusController,
  type TerminalUploadStatus,
} from "./terminalUploadStatus.ts";
import { TERMINAL_KEY_BAR } from "./terminalKeyBar.ts";
import { SHELL_RECONNECT_NOTICE_MS, SHELL_UNREACHABLE } from "./shellReconnect.ts";
import { ProviderCommandBar } from "./ProviderCommandBar.tsx";
import { providerCommands } from "./providerCommands.ts";
import { backgroundReconnectOffsetMs, type TerminalTransportController } from "./terminalTransport.ts";
import { useTerminalClipboard } from "./useTerminalClipboard.ts";
import { SpeechComposer } from "./SpeechComposer.tsx";
import { AUTH_QUARANTINED_CODE, AUTH_QUARANTINE_TERMINAL_TEXT } from "./authQuarantine.ts";
import { Tooltipped } from "./Tooltipped.tsx";

export type { TerminalConnectionStatus };
type UploadStatus = TerminalUploadStatus;

export interface TerminalPaneProps {
  readonly machine: string;
  readonly id: string;
  readonly sessionIncarnation?: string;
  readonly agent?: string;
  readonly terminalInput?: "read_only";
  /** The session is under auth quarantine: input is refused until it is released. */
  readonly authQuarantined?: boolean;
  /**
   * Every input path (typing, paste, key bar, touch menu) is refused while
   * true. Unlike read_only this does not rebuild the terminal instance: the
   * same connection keeps its scrollback and only the input gate closes.
   */
  readonly inputBlocked?: boolean;
  readonly className?: string;
  readonly autoFocus?: boolean;
  readonly fontSize?: number;
  readonly interactive?: boolean;
  readonly active?: boolean;
  readonly readableFit?: boolean;
  readonly realtimeOutput?: boolean;
  readonly renderMode?: TerminalRenderMode;
  readonly scrollback?: number;
  readonly showKeyBar?: boolean;
  readonly layoutSyncKey?: string;
  readonly reconnectToken?: number;
  readonly focusRequestToken?: number;
  // Whether the session list currently reaches this pane's machine.
  readonly machineReachable?: boolean;
  readonly onStatusChange?: (status: TerminalConnectionStatus) => void;
  readonly onPromptFocus?: () => void;
  readonly onSessionSwipe?: (direction: TerminalSessionSwipeDirection) => void;
  /** The provider command bar is open (toggled by the Provider commands button). */
  readonly commandBarOpen?: boolean;
  readonly commandsAvailable?: boolean;
  readonly onToggleCommandBar?: () => void;
}

export function TerminalPane({
  machine,
  id,
  sessionIncarnation,
  agent,
  terminalInput,
  authQuarantined = false,
  inputBlocked = false,
  className,
  autoFocus = false,
  fontSize = BASE_TERMINAL_FONT_SIZE,
  interactive = true,
  active = true,
  readableFit = false,
  realtimeOutput,
  renderMode = "realtime",
  scrollback = 2500,
  showKeyBar: requestKeyBar = false,
  layoutSyncKey,
  reconnectToken = 0,
  focusRequestToken = 0,
  machineReachable = true,
  onStatusChange,
  onPromptFocus,
  onSessionSwipe,
  commandBarOpen = false,
  commandsAvailable = false,
  onToggleCommandBar,
}: TerminalPaneProps) {
  const readOnly = terminalInput === "read_only";
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  // Read live at the input gate so closing it never rebuilds the terminal.
  const inputBlockedRef = useRef(inputBlocked);
  inputBlockedRef.current = inputBlocked;
  const showKeyBar = requestKeyBar && !readOnly;
  const resolvedRealtimeOutput = realtimeOutput ?? autoFocus;
  const paneRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const transportRef = useRef<TerminalTransportController | null>(null);
  const mountedRef = useRef(true);
  const terminalPasteInputRef = useRef(false);
  const compositionGuardRef = useRef<TerminalCompositionGuard | null>(null);
  const statusControllerRef = useRef<TerminalStatusController | null>(null);
  const requestTerminalLayoutSyncRef = useRef<(() => void) | null>(null);
  const syncSelectionHandlesRef = useRef<(() => void) | null>(null);
  // Snapshot of the most recent non-empty terminal selection (text + capture
  // time). Copy falls back to this when the live selection was cleared by a TUI
  // redraw before the user reached the menu. See resolveTerminalCopyText.
  const capturedSelectionRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  // Latest tmux paste buffer for this session — what a mouse-selection-copying TUI
  // (e.g. Claude Code: "copied N chars to tmux buffer") put there. A live TUI never
  // exposes its on-screen selection to the DOM, so Copy falls back to this. Fetched
  // after a real drag ends; see the buffer warmer in createTerminalInstance.
  const terminalBufferRef = useRef<string>("");
  const consumeTerminalBufferRef = useRef<(() => void) | null>(null);
  // Set inside the terminal-creation effect; lets the component-scope selection
  // handle-drag handlers re-open the copy toolbar at the adjusted endpoint.
  const showTouchMenuAtRef = useRef<((clientX: number, clientY: number) => void) | null>(null);
  const flushTerminalOutputRef = useRef<(() => void) | null>(null);
  const handleDragLastPointRef = useRef<{ x: number; y: number } | null>(null);
  // fontSize / readableFit / autoFocus are read live through refs so the
  // terminal-creation effect below does not depend on them. Opening a session
  // toggles these props; keeping them out of the effect (and the instance key)
  // re-fits / re-focuses the SAME terminal instead of tearing it down and
  // reconnecting the WebSocket (which dropped scrollback and caused Reconnect churn).
  const fontSizeRef = useRef(fontSize);
  const readableFitRef = useRef(readableFit);
  const autoFocusRef = useRef(autoFocus);
  const focusRequestTokenRef = useRef(focusRequestToken);
  const handledFocusRequestTokenRef = useRef(0);
  const realtimeOutputRef = useRef(resolvedRealtimeOutput);
  const renderModeRef = useRef(renderMode);
  const onStatusChangeRef = useRef(onStatusChange);
  const onPromptFocusRef = useRef(onPromptFocus);
  const onSessionSwipeRef = useRef(onSessionSwipe);
  const [authRefusal, setAuthRefusal] = useState(false);
  // Replaced when the session changes, so a late rejection of old input is not shown for the new one.
  const inputEpochRef = useRef<object>({});
  useEffect(() => {
    inputEpochRef.current = {};
    setAuthRefusal(false);
  }, [agent, id, machine, sessionIncarnation]);
  fontSizeRef.current = fontSize;
  readableFitRef.current = readableFit;
  autoFocusRef.current = autoFocus;
  focusRequestTokenRef.current = focusRequestToken;
  realtimeOutputRef.current = resolvedRealtimeOutput;
  onStatusChangeRef.current = onStatusChange;
  onPromptFocusRef.current = onPromptFocus;
  onSessionSwipeRef.current = onSessionSwipe;
  // Draggable selection endpoints (pane-relative pixels); null when there is no
  // selection. The creation effect keeps this in sync via term.onSelectionChange.
  const [selectionHandles, setSelectionHandles] = useState<SelectionEndpoints | null>(null);
  // Which handle is being dragged, and the fixed (anchor) endpoint's cell offset.
  const draggingHandleRef = useRef<"start" | "end" | null>(null);
  const handleDragAnchorRef = useRef(0);
  const [status, setStatus] = useState<TerminalConnectionStatus>("connecting");
  const [localReconnect, setLocalReconnect] = useState(0);
  const [uploadStatus, setUploadStatus] = useState<UploadStatus>(null);
  // Single owner of the upload/clipboard status lifecycle: every busy/ok/error
  // transition (and its auto-dismiss) goes through this so errors clear like
  // success and a stale result can't overwrite a newer state.
  if (statusControllerRef.current === null) {
    statusControllerRef.current = createTerminalStatusController({
      setStatus: setUploadStatus,
      setTimeout: defaultScheduler.setTimeout,
      clearTimeout: defaultScheduler.clearTimeout,
    });
  }
  const statusController = statusControllerRef.current;
  const showInputRejection = (rejection: {
    readonly code?: string;
    readonly message?: string;
    readonly outcomeUnknown?: boolean;
  }) => {
    if (rejection.code === AUTH_QUARANTINED_CODE) {
      setAuthRefusal(true);
      return;
    }
    if (rejection.code === "session-terminal-input-read-only") {
      statusController.failStandalone("This terminal is read-only. Use the conversation composer to send a reply.");
      return;
    }
    const message = rejection.outcomeUnknown
      ? "Terminal input may have been sent. Check the session before retrying."
      : rejection.code === "codex-account-next-pending"
      ? "Applying the selected Codex account. Your prompt was not sent; retry shortly."
      : rejection.message ?? "Terminal input was rejected. Retry shortly.";
    statusController.failStandalone(message);
  };
  const [terminalTouchMenu, setTerminalTouchMenu] = useState<TerminalTouchMenu>(null);
  // Open link picker, holding the snapshot taken when the toolbar opened so the
  // list cannot shift under a finger while it is being read.
  const [terminalLinkPicker, setTerminalLinkPicker] = useState<readonly TerminalLinkEntry[] | null>(null);
  // Identity intentionally omits fontSize/readableFit/autoFocus/realtimeOutput/renderMode: those change on
  // open and must re-fit/re-focus the same terminal, not recreate it. Only a
  // session incarnation, input mode, reconnect, or scrollback rebuild swaps it.
  const terminalInstanceKey = `${machine}\u0000${id}\u0000${sessionIncarnation ?? ""}\u0000${localReconnect}\u0000${reconnectToken}\u0000${scrollback}\u0000${terminalInput ?? ""}`;
  const { confirmation, requestConfirmation, dismissConfirmation } = useConfirmation();
  const confirmLinkOpen = useCallback((url: string) => confirmTerminalLinkOpen(url, requestConfirmation), [requestConfirmation]);
  useLayoutEffect(dismissConfirmation, [dismissConfirmation, active, terminalInstanceKey]);

  // Every path that drops terminal focus goes through here. xterm never resets
  // CompositionHelper._isComposing on blur, and Chrome on Android reports
  // keyCode 229 for every soft-keyboard character, so a composition blurred
  // before its compositionend leaves the terminal swallowing all later typing
  // until the page reloads. Finalizing first costs at most an uncommitted IME
  // preedit — the same thing Chrome drops when a field loses focus
  // mid-composition. See terminalComposition.ts.
  const blurTerminal = () => {
    compositionGuardRef.current?.finalize();
    termRef.current?.blur();
  };

  useEffect(() => {
    onStatusChangeRef.current?.(status);
  }, [status]);

  // Runs from a pressed Shell Reconnect until the terminal opens or the time is up.
  const reconnectNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelReconnectNotice = () => {
    if (reconnectNoticeTimerRef.current !== null) clearTimeout(reconnectNoticeTimerRef.current);
    reconnectNoticeTimerRef.current = null;
  };
  useEffect(() => {
    if (status !== "open") return;
    cancelReconnectNotice();
    setUploadStatus((current) => current?.message === SHELL_UNREACHABLE ? null : current);
  }, [status]);
  useEffect(() => cancelReconnectNotice, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // The machine is reachable again after an outage: reconnect a disconnected
  // pane now instead of leaving it to wait out its backoff. Like the online
  // wake, unfocused panes keep their stable offset so they do not all attach
  // at once. A wake never replaces an open or in-progress attach.
  const machineWasReachableRef = useRef(machineReachable);
  useEffect(() => {
    const wasReachable = machineWasReachableRef.current;
    machineWasReachableRef.current = machineReachable;
    if (wasReachable || !machineReachable) return;
    const timer = defaultScheduler.setTimeout(
      () => transportRef.current?.wake(),
      autoFocusRef.current ? 0 : backgroundReconnectOffsetMs(machine, id),
    );
    return () => defaultScheduler.clearTimeout(timer);
  }, [id, machine, machineReachable]);

  // A confirmed release: the refused input never reached the provider.
  useEffect(() => {
    if (!authQuarantined) setAuthRefusal(false);
  }, [authQuarantined]);

  const sendTransportInput = (body: Parameters<TerminalTransportController["sendInput"]>[0]) => {
    // The single chokepoint for typing, paste, the key bar and the touch menu:
    // while the parent blocks input nothing reaches the transport or the API.
    if (readOnlyRef.current || inputBlockedRef.current) return;
    const transport = transportRef.current;
    if (transport) {
      void transport.sendInput(body);
      return;
    }
    if (agent === "shell") { showInputRejection({ message: "Shell is disconnected. Reconnect before typing." }); return; }
    const epoch = inputEpochRef.current;
    void sendSessionInput(machine, id, body)
      .then((result) => {
        if (!result.ok && mountedRef.current && epoch === inputEpochRef.current) {
          showInputRejection({
            ...(result.code ? { code: result.code } : {}),
            message: result.error,
            outcomeUnknown: result.outcomeUnknown,
          });
        }
      })
      .catch(() => {
        if (mountedRef.current && epoch === inputEpochRef.current) {
          showInputRejection({ message: "Terminal input failed. Retry shortly." });
        }
      });
  };

  const sendTextFrame = (text: string) => {
    sendTransportInput({ text });
  };

  const sendKeyFrame = (key: SpecialKey) => {
    sendTransportInput({ keys: [key] });
  };

  useEffect(() => {
    return () => {
      statusControllerRef.current?.dispose();
    };
  }, []);

  useEffect(() => {
    requestTerminalLayoutSyncRef.current?.();
  }, [layoutSyncKey]);

  useEffect(() => {
    requestTerminalLayoutSyncRef.current?.();
  }, [fontSize, readableFit]);

  useEffect(() => {
    // Re-pin the newly active focused session to the latest output. A session-to-
    // session switch keeps the parent's focus-mode-global readableFit prop true, so
    // the [fontSize, readableFit] effect above never re-runs for the incoming pane;
    // force a layout sync here (re-fit + bottom-pin) so it scrolls to the latest
    // output like a fresh open, then raise the keyboard unless touch-gated.
    if (autoFocus) {
      flushTerminalOutputRef.current?.();
      requestTerminalLayoutSyncRef.current?.();
      if (!readOnly && !shouldGateTerminalFocus(hasCoarsePrimaryPointer())) {
        termRef.current?.focus();
      }
    }
  }, [autoFocus, readOnly]);

  useEffect(() => {
    if (resolvedRealtimeOutput) {
      flushTerminalOutputRef.current?.();
    }
  }, [resolvedRealtimeOutput]);

  useEffect(() => {
    if (renderModeRef.current !== renderMode) {
      // Finish the old profile's batch before publishing the new mode. This
      // keeps telemetry attribution intact and makes the next frame use the
      // newly selected 100/250/500 ms window immediately.
      flushTerminalOutputRef.current?.();
      renderModeRef.current = renderMode;
    }
  }, [renderMode]);

  useEffect(() => {
    if (!interactive) {
      blurTerminal();
      setTerminalTouchMenu(null);
    }
  }, [interactive]);

  // Blocking an assistant run closes the touch menu and the send gate stops
  // everything typed, tapped or pasted — but a status update must never move
  // focus: #1618 requires a refresh to leave a focused terminal alone and to
  // keep an in-flight IME composition alive. Re-focusing after the user's
  // confirmation is a user-initiated path and stays in the parent.
  useEffect(() => {
    if (inputBlocked) {
      setTerminalTouchMenu(null);
    }
  }, [inputBlocked]);

  useEffect(() => {
    setTerminalTouchMenu(null);
    // The picker holds a snapshot from the registry that this instance owns; a
    // reconnect or scrollback rebuild disposes that registry, so the list would
    // otherwise stay open describing a terminal that no longer exists.
    setTerminalLinkPicker(null);
  }, [terminalInstanceKey]);

  // Desktop: dismiss the clipboard toolbar on an outside click or Escape. (Touch
  // dismisses it on the next touchstart via the touch bridge, so this only needs
  // to cover the mouse right-click flow.)
  useEffect(() => {
    const menuOpen = terminalTouchMenu !== null && terminalTouchMenu.key === terminalInstanceKey;
    const pickerOpen = terminalLinkPicker !== null;
    if (!menuOpen && !pickerOpen) {
      return;
    }
    const dismiss = () => {
      setTerminalTouchMenu(null);
      setTerminalLinkPicker(null);
    };
    const closeOnOutsideMouseDown = (event: Event) => {
      const target = event.target;
      if (
        target instanceof Element &&
        (target.closest(".terminal-touch-menu") || target.closest(".terminal-link-picker"))
      ) {
        return;
      }
      dismiss();
    };
    const closeOnEscape = (event: Event) => {
      if ((event as unknown as { key?: string }).key === "Escape") {
        dismiss();
      }
    };
    document.addEventListener("mousedown", closeOnOutsideMouseDown, true);
    document.addEventListener("keydown", closeOnEscape, true);
    return () => {
      document.removeEventListener("mousedown", closeOnOutsideMouseDown, true);
      document.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [terminalTouchMenu, terminalLinkPicker, terminalInstanceKey]);

  useEffect(() => {
    const pane = paneRef.current;
    if (!pane || !showKeyBar) {
      return;
    }

    const visualViewport = window.visualViewport;
    // Inset below which the on-screen keyboard is considered down (0 when hidden,
    // a few hundred px when raised); the threshold ignores small viewport nudges
    // like the browser URL bar.
    const KEYBOARD_DISMISS_INSET_PX = 80;
    // Track the last inset so a fall back toward 0 can be recognized as the
    // keyboard being dismissed.
    let previousInset = 0;
    const applyKeyboardInset = () => {
      if (!visualViewport) {
        setKeyboardInsetStyle(pane, null);
        return;
      }

      const layoutHeight = Math.max(
        window.innerHeight,
        document.documentElement.clientHeight,
      );
      const geometry = {
        layoutHeight,
        visualHeight: visualViewport.height,
        visualOffsetTop: visualViewport.offsetTop,
      };
      setKeyboardInsetStyle(pane, geometry);

      // When the keyboard is dismissed, xterm keeps its hidden textarea focused,
      // so Android re-raises the keyboard on the next touch of that element —
      // including a scroll/swipe, which never passes through the tap focus-gate
      // that would blur it. That makes a dismissed keyboard pop back on the first
      // swipe. Drop terminal focus on dismissal (coarse pointer only) so it stays
      // down until an explicit bottom-third tap re-summons it.
      const inset = keyboardInsetFromViewport(geometry);
      if (
        hasCoarsePrimaryPointer() &&
        keyboardWasDismissed(previousInset, inset, KEYBOARD_DISMISS_INSET_PX)
      ) {
        blurTerminal();
      }
      previousInset = inset;
    };

    applyKeyboardInset();
    window.addEventListener("resize", applyKeyboardInset);
    visualViewport?.addEventListener("resize", applyKeyboardInset);
    visualViewport?.addEventListener("scroll", applyKeyboardInset);

    return () => {
      window.removeEventListener("resize", applyKeyboardInset);
      visualViewport?.removeEventListener("resize", applyKeyboardInset);
      visualViewport?.removeEventListener("scroll", applyKeyboardInset);
      pane.style.removeProperty("--keyboard-inset");
    };
  }, [showKeyBar]);

  useEffect(() => {
    if (!active) return;
    const el = hostRef.current;
    if (!el) {
      return;
    }
    const epoch = inputEpochRef.current;
    return createTerminalInstance(el, {
      machine,
      id,
      agent,
      readOnly,
      scrollback,
      terminalInstanceKey,
      paneRef,
      hostRef,
      termRef,
      transportRef,
      mountedRef,
      terminalPasteInputRef,
      compositionGuardRef,
      capturedSelectionRef,
      terminalBufferRef,
      consumeTerminalBufferRef,
      showTouchMenuAtRef,
      flushTerminalOutputRef,
      requestTerminalLayoutSyncRef,
      syncSelectionHandlesRef,
      fontSizeRef,
      readableFitRef,
      autoFocusRef,
      focusRequestTokenRef,
      handledFocusRequestTokenRef,
      realtimeOutputRef,
      renderModeRef,
      onSessionSwipeRef,
      onPromptFocusRef,
      onInputRejected: (rejection) => {
        if (epoch === inputEpochRef.current) showInputRejection(rejection);
      },
      sendTextFrame,
      sendKeyFrame,
      setStatus,
      setTerminalTouchMenu,
      setSelectionHandles,
      confirmLinkOpen,
    });
  }, [active, agent, confirmLinkOpen, id, localReconnect, machine, readOnly, reconnectToken, scrollback, terminalInstanceKey]);

  useEffect(() => {
    if (
      readOnly || focusRequestToken === 0 ||
      handledFocusRequestTokenRef.current === focusRequestToken
    ) {
      return;
    }
    const terminal = termRef.current;
    if (!terminal) {
      return;
    }
    handledFocusRequestTokenRef.current = focusRequestToken;
    terminal.focus();
  }, [focusRequestToken, readOnly]);

  const sendKey = (key: SpecialKey) => {
    sendKeyFrame(key);
    // Do not refocus xterm here: mobile browsers treat that tap as permission
    // to focus xterm's hidden textarea and raise the software keyboard.
  };

  const sendTerminalText = (text: string) => {
    sendTextFrame(text);
  };

  const sendTerminalSequence = (sequence: string) => {
    // This is a terminal key sequence, not prompt text. The daemon's literal
    // input path passes these bytes to tmux without a bracketed-paste wrapper.
    sendTransportInput({ text: sequence });
  };

  const {
    visibleTouchMenu,
    canCopyTerminalSelection,
    canPasteTerminalClipboard,
    handleTouchMenuCopy,
    handleTouchMenuCopyOneLine,
    handleTouchMenuCopyLink,
    handleTouchMenuPaste,
    handleTerminalKeyDownCapture,
    handlePaste,
    handleDragOver,
    handleDrop,
    handleFiles,
  } = useTerminalClipboard({
    // The edge refuses agy attachments (attachment-provider-unsupported).
    fileRefusal: agent === "agy" ? "Files are not supported for Antigravity."
      : readOnly || agent === "shell" ? "File upload is unavailable in Shell." : undefined,
    machine,
    id,
    terminalInstanceKey,
    termRef,
    terminalPasteInputRef,
    capturedSelectionRef,
    terminalBufferRef,
    consumeTerminalBufferRef,
    terminalTouchMenu,
    setTerminalTouchMenu,
    statusController,
    sendTerminalText,
  });

  const beginSelectionHandleDrag = (which: "start" | "end") => (event: ReactTouchEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const term = termRef.current;
    const pos = term?.getSelectionPosition();
    if (!term || !pos) {
      return;
    }
    // Anchor the endpoint NOT being dragged, as a buffer-linear cell offset.
    const startOffset = pos.start.y * term.cols + pos.start.x;
    const endOffset = pos.end.y * term.cols + Math.max(pos.end.x - 1, 0);
    handleDragAnchorRef.current = which === "start" ? endOffset : startOffset;
    draggingHandleRef.current = which;
    handleDragLastPointRef.current = null;
    // Hide the toolbar while refining; it re-opens at the new endpoint on release.
    setTerminalTouchMenu(null);
  };

  const onSelectionHandleMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (!draggingHandleRef.current) {
      return;
    }
    event.stopPropagation();
    const touch = event.touches[0];
    const term = termRef.current;
    if (!touch || !term) {
      return;
    }
    handleDragLastPointRef.current = { x: touch.clientX, y: touch.clientY };
    const cell = terminalCellFromPoint(term, touch.clientX, touch.clientY);
    if (!cell) {
      return;
    }
    const current = cell.row * term.cols + cell.col;
    const anchor = handleDragAnchorRef.current;
    const range = selectionRangeFromWordDrag(anchor, anchor, current);
    term.select(range.start % term.cols, Math.floor(range.start / term.cols), range.length);
  };

  const endSelectionHandleDrag = () => {
    draggingHandleRef.current = null;
    // Re-open the copy toolbar near the adjusted endpoint so Copy acts on the
    // refined range without hunting for where the long-press first placed it.
    const point = handleDragLastPointRef.current;
    handleDragLastPointRef.current = null;
    if (point && termRef.current?.hasSelection()) {
      showTouchMenuAtRef.current?.(point.x, point.y);
    }
  };

  const shouldPreventTerminalFocus = (clientY: number) => {
    const host = hostRef.current;
    if (!host || !shouldGateTerminalFocus(hasCoarsePrimaryPointer())) {
      return false;
    }
    // A non-focused (grid) pane never grabs focus or the keyboard on touch; the
    // Open button promotes it to the focused session instead.
    if (!autoFocusRef.current) {
      return true;
    }
    // The keyboard inset padding shrinks the host while the keyboard is up; fold
    // it back so the summon band stays anchored to the keyboard-independent
    // height instead of creeping up into the middle of the screen.
    const pane = paneRef.current;
    const keyboardInset = pane ? Number.parseFloat(getComputedStyle(pane).paddingBottom) : 0;
    const rect = keyboardActivationRect(host.getBoundingClientRect(), keyboardInset);
    return !isKeyboardActivationArea(clientY, rect);
  };

  const preventTerminalFocus = (event: {
    preventDefault: () => void;
    stopPropagation: () => void;
  }) => {
    event.preventDefault();
    event.stopPropagation();
    blurTerminal();
  };

  const handleTerminalMouseDownCapture = (event: MouseEvent<HTMLDivElement>) => {
    if (shouldPreventTerminalFocus(event.clientY)) {
      preventTerminalFocus(event);
    }
  };

  return (
    <div
      ref={paneRef}
      className={`terminal-pane auto-hide-scrollbar ${showKeyBar ? "with-key-bar" : ""} ${!interactive ? "is-preview-inert" : ""} ${
        className ?? ""
      }`}
      onPasteCapture={readOnly ? (event) => event.preventDefault() : handlePaste}
      onDragOver={readOnly ? undefined : handleDragOver}
      onDrop={readOnly ? (event) => event.preventDefault() : handleDrop}
      onKeyDownCapture={handleTerminalKeyDownCapture}
    >
      <div
        ref={hostRef}
        className="term-host"
        onMouseDownCapture={handleTerminalMouseDownCapture}
      />
      {readOnly ? null : <input
        ref={fileInputRef}
        className="terminal-file-input"
        type="file"
        multiple
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          void handleFiles(files);
        }}
      />}
      {authRefusal ? (
        <div className="upload-status error auth-quarantine-refusal" role="alert">
          <span>{AUTH_QUARANTINE_TERMINAL_TEXT}</span>
        </div>
      ) : uploadStatus ? <div className={`upload-status ${uploadStatus.kind}`}>{uploadStatus.message}</div> : null}
      {status === "closed" ? (
        <button className="terminal-reconnect" onClick={() => {
          if (agent === "shell" && window.navigator.onLine === false) {
            statusController.failStandalone("Offline. Reconnect when the network returns.");
            return;
          }
          if (agent === "shell") {
            reconnectNoticeTimerRef.current ??= setTimeout(() => {
              reconnectNoticeTimerRef.current = null;
              statusController.failStandalone(SHELL_UNREACHABLE);
            }, SHELL_RECONNECT_NOTICE_MS);
          }
          setLocalReconnect((e) => e + 1);
        }}>
          Reconnect
        </button>
      ) : null}
      {selectionHandles?.start.visible ? (
        <div
          className="term-sel-handle start"
          aria-hidden="true"
          style={{ left: `${selectionHandles.start.x}px`, top: `${selectionHandles.start.y}px` }}
          onTouchStart={beginSelectionHandleDrag("start")}
          onTouchMove={onSelectionHandleMove}
          onTouchEnd={endSelectionHandleDrag}
          onTouchCancel={endSelectionHandleDrag}
        />
      ) : null}
      {selectionHandles?.end.visible ? (
        <div
          className="term-sel-handle end"
          aria-hidden="true"
          style={{ left: `${selectionHandles.end.x}px`, top: `${selectionHandles.end.y}px` }}
          onTouchStart={beginSelectionHandleDrag("end")}
          onTouchMove={onSelectionHandleMove}
          onTouchEnd={endSelectionHandleDrag}
          onTouchCancel={endSelectionHandleDrag}
        />
      ) : null}
      {visibleTouchMenu ? (
        <div
          className="terminal-touch-menu"
          role="toolbar"
          aria-label="Terminal clipboard actions"
          style={{
            left: `${visibleTouchMenu.x}px`,
            top: `${visibleTouchMenu.y}px`,
            width: `${visibleTouchMenu.width}px`,
          }}
          onMouseDown={preventKeyBarMouseFocus}
        >
          <button className="control-menu terminal-copy-selection"
            type="button"
            aria-label={canCopyTerminalSelection ? "Copy selection" : "Copy the last terminal selection"}
            onClick={handleTouchMenuCopy}
          >{canCopyTerminalSelection ? "Copy" : "Copy last"}</button>
          <button className="control-menu" type="button" style={{ flex: "2 1 0", whiteSpace: "normal", lineHeight: 1.1 }} onClick={handleTouchMenuCopyOneLine}>
            Copy as one line
          </button>
          {visibleTouchMenu.linkUrl ? (
            <Tooltipped as="button" className="control-menu" type="button" tooltip={`Copy ${visibleTouchMenu.linkUrl}`} onClick={handleTouchMenuCopyLink}>
              Copy link
            </Tooltipped>
          ) : null}
          {visibleTouchMenu.links.length > 0 ? (
            <button className="control-menu"
              type="button"
              onClick={() => {
                setTerminalLinkPicker(visibleTouchMenu.links);
                setTerminalTouchMenu(null);
              }}
            >
              Links
            </button>
          ) : null}
          {readOnly ? null : <button className="control-menu" type="button" disabled={!canPasteTerminalClipboard} onClick={handleTouchMenuPaste}>
            Paste
          </button>}
          <button className="control-menu"
            type="button"
            onClick={() => {
              termRef.current?.clearSelection();
              setTerminalTouchMenu(null);
            }}
          >
            Done
          </button>
        </div>
      ) : null}
      {confirmation}
      {terminalLinkPicker ? (
        <div
          className="terminal-link-picker"
          role="dialog"
          aria-label="Links printed since this terminal attached"
          onContextMenu={(event) => event.preventDefault()}
        >
          <div className="terminal-link-picker-head">
            <span>Links</span>
            <button className="control-menu" type="button" onClick={() => setTerminalLinkPicker(null)}>
              Close
            </button>
          </div>
          <ul>
            {terminalLinkPicker.map((entry) => (
              <li key={entry.url}>
                {/* The row shows the target, but showing is not enough: the
                    output chooses both the target and the label beside it, and
                    can register targets it never painted. Confirm through the
                    same helper every other coarse-pointer path uses. */}
                <Tooltipped as="button" className="control-menu"
                  type="button"
                  tooltip={entry.url} describe={false}
                  onClick={async () => {
                    setTerminalLinkPicker(null);
                    if (await confirmLinkOpen(entry.url)) {
                      void openExternalTerminalUrl(entry.url);
                    }
                  }}
                >
                  {entry.label ? <span className="terminal-link-picker-label">{entry.label}</span> : null}
                  <span className="terminal-link-picker-url">{entry.url}</span>
                </Tooltipped>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {showKeyBar ? (
        <>
          {/* Fine-pointer (desktop) devices auto-hide the key bar and reveal it
              on hover of this bottom-edge hotzone; see the `(hover: hover) and
              (pointer: fine)` block in styles.css. On coarse-pointer devices the
              hotzone is display:none and the bar stays pinned as before. */}
          <div className="key-bar-hotzone" aria-hidden="true" onMouseDown={preventKeyBarMouseFocus} />
          {/* The command row and the keys share one group so the desktop hover
              reveal moves them together. */}
          <div className="key-bar-group">
            {commandBarOpen ? (
              <ProviderCommandBar commands={providerCommands(agent)} onCommand={(command) => {
                // Text lands on the prompt line without Enter; a key sequence is sent as keys.
                if (command.kind === "text") sendTerminalText(command.text);
                else sendTerminalSequence(command.sequence);
              }} />
            ) : null}
            <nav className="key-bar" aria-label="Special keys">
              {sessionIncarnation ? <SpeechComposer machine={machine} id={id} agent={agent} sessionIncarnation={sessionIncarnation} onBeforeOpen={blurTerminal} /> : null}
              {/* The edge refuses agy attachments (attachment-provider-unsupported). */}
              {agent !== "shell" && agent !== "agy" ? <button
                type="button"
                className="control-key key upload-key"
                onMouseDown={preventKeyBarMouseFocus}
                onClick={() => {
                  // The Android file chooser is a separate Activity that tears
                  // down the IME input connection. Close any composition and drop
                  // focus deterministically here instead of leaving it to the
                  // visual-viewport dismissal heuristic, which can fire mid-
                  // composition (or not at all) while the WebView is backgrounded.
                  blurTerminal();
                  fileInputRef.current?.click();
                }}
              >
                Upload
              </button> : null}
              {onToggleCommandBar ? <button
                type="button"
                className="control-key key command-key"
                aria-label="Provider commands"
                aria-pressed={commandBarOpen}
                disabled={!commandsAvailable}
                onMouseDown={preventKeyBarMouseFocus}
                onClick={onToggleCommandBar}
              >/</button> : null}
              {TERMINAL_KEY_BAR.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  className="control-key key"
                  onMouseDown={preventKeyBarMouseFocus}
                  onClick={() => {
                    sendKey(entry.key);
                  }}
                >
                  {entry.label}
                </button>
              ))}
            </nav>
          </div>
        </>
      ) : null}
    </div>
  );
}
