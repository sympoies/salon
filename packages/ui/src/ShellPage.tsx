import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAndroidBackEntry } from "./useAndroidBackEntry.ts";
import { detectShellForegroundAssistant, type EmergencyShell } from "@agent-console/shared/shell";
import { readEmergencyShell } from "./api.ts";
import { TerminalPane, type TerminalConnectionStatus } from "./TerminalPane.tsx";
import { StatusNotice } from "./StatusNotice.tsx";
import { useStatusNotice } from "./useStatusNotice.ts";
import { AppSelect } from "./AppSelect.tsx";
import { useConfirmation } from "./useConfirmation.tsx";
import { SHELL_RECONNECT_NOTICE_MS, SHELL_UNREACHABLE } from "./shellReconnect.ts";
import { createAsyncPoller } from "./useAsyncPoll.ts";
import type { TimeoutScheduler, TimerHandle } from "./scheduler.ts";
import { agentProviderLabel } from "./AgentBadge.tsx";

const OFFLINE_RECONNECT = "Offline. Reconnect when the network returns.";

// The daemon does not push foreground changes, so the open page re-reads the
// shell status on this interval while it is visible. Five seconds keeps the
// window between an assistant starting and the warning appearing short, at
// the cost of one cheap status GET per open, visible shell every five seconds.
const FOREGROUND_REFRESH_MS = 5000;

// Reads the live globalThis timers at call time so the poller follows the real
// page lifecycle (and test clock control) instead of the module-load binding.
const liveTimers: TimeoutScheduler<TimerHandle> = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

export function ShellPage({ machines, onExit }: {
  readonly machines: readonly string[];
  readonly onExit: () => void;
}) {
  // Terminal Escape and Tab stay with zsh; native Back leaves this page.
  useAndroidBackEntry("secondary-panel", true, onExit);
  const [machine, setMachine] = useState(machines[0] ?? "");
  const [shell, setShell] = useState<EmergencyShell | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { notice, dismiss } = useStatusNotice(error);
  const [busy, setBusy] = useState(false);
  const { confirmation, requestConfirmation, dismissConfirmation } = useConfirmation();
  const [connection, setConnection] = useState<TerminalConnectionStatus>("connecting");
  const [reconnect, setReconnect] = useState(0);
  const epoch = useRef(0);
  const operation = useRef(false);
  // Bumped when an operation starts and when it finishes. A status read that
  // was in flight while any operation started or finished carries a stale
  // shell state and must not replace what the operation applied; the epoch
  // alone does not cover this because an action never changes it.
  const operationSeq = useRef(0);
  const closedCheck = useRef<string | null>(null);
  const openCount = useRef(0);
  // The current error came from Reconnect or the automatic read, so a return to "open" clears it.
  const reconnectError = useRef(false);
  const selectedMachine = machines.includes(machine) ? machine : machines[0] ?? "";
  // An assistant CLI in the tmux foreground is named and blocks every terminal
  // input path until the user confirms that run. The confirmation covers one
  // shell incarnation and one foreground run: it ends when the page sees the
  // foreground leave the assistant or the shell is replaced.
  const [foregroundConfirmation, setForegroundConfirmation] = useState<{ incarnation: string; command: string } | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const foregroundAssistant = detectShellForegroundAssistant(shell?.foreground_command);
  const confirmedForeground = foregroundConfirmation !== null
    && shell?.incarnation === foregroundConfirmation.incarnation
    && shell?.foreground_command === foregroundConfirmation.command;
  const inputBlocked = shell?.status === "running" && foregroundAssistant !== null && !confirmedForeground;

  useEffect(() => {
    const current = ++epoch.current;
    setShell(null); setError(null); setConnection("connecting"); closedCheck.current = null;
    if (!selectedMachine) return;
    void readEmergencyShell(selectedMachine).then((result) => {
      if (epoch.current === current) setShell(result);
    }).catch((failure: unknown) => {
      if (epoch.current === current) setError(failure instanceof Error ? failure.message : "Shell is unavailable.");
    });
    return () => { epoch.current += 1; };
  }, [selectedMachine]);
  useLayoutEffect(dismissConfirmation, [dismissConfirmation, selectedMachine, shell?.incarnation]);

  // The confirmation ends when the page sees the foreground leave the
  // assistant or the shell get replaced (a new incarnation, a stopped shell,
  // another machine). An unreadable (null) foreground does not prove the run
  // ended, so it keeps the confirmation until a readable command arrives.
  useLayoutEffect(() => {
    setForegroundConfirmation((current) => {
      if (current === null) return current;
      if (!shell || shell.status !== "running" || shell.incarnation !== current.incarnation) return null;
      const observed = shell.foreground_command;
      return typeof observed === "string" && observed !== current.command ? null : current;
    });
  }, [shell]);

  // Only on the change to "open": an error raised while the status still says open must stay.
  useEffect(() => {
    if (connection !== "open") return;
    openCount.current += 1;
    if (reconnectError.current) setError(null);
  }, [connection]);

  useEffect(() => {
    if (connection === "open") {
      closedCheck.current = null;
      return;
    }
    if (connection !== "closed" || shell?.status !== "running" || !shell.incarnation
      || operation.current || busy || closedCheck.current === shell.incarnation) return;
    if (window.navigator.onLine === false) return;
    closedCheck.current = shell.incarnation;
    operation.current = true; operationSeq.current += 1; setBusy(true);
    const current = epoch.current;
    const opened = openCount.current;
    // The buttons stay disabled during this read, so it reports like a pressed Reconnect.
    const report = (message: string) => {
      if (current !== epoch.current || openCount.current !== opened) return;
      reconnectError.current = true; setError(message);
    };
    const unanswered = setTimeout(() => report(SHELL_UNREACHABLE), SHELL_RECONNECT_NOTICE_MS);
    // A terminal exit reconciles status once; it never creates a replacement.
    void readEmergencyShell(selectedMachine).then((state) => {
      if (current !== epoch.current) return;
      setShell(state);
      if (reconnectError.current) setError(null);
    }).catch((failure: unknown) => report(failure instanceof Error ? failure.message : "Shell request failed."))
      .finally(() => { clearTimeout(unanswered); operation.current = false; operationSeq.current += 1; setBusy(false); });
  }, [connection, shell?.status, shell?.incarnation, selectedMachine, busy]);

  // The daemon does not push: while a running shell is open and the page is
  // visible, re-read the status on the interval so a late-starting assistant
  // is caught. Reads stop while the page is hidden and resume with a read on
  // return. A refresh replaces the shell state in place — never the terminal —
  // and a failed read keeps the last known state.
  useEffect(() => {
    if (shell?.status !== "running" || !selectedMachine) return;
    const current = epoch.current;
    // The read on entry already carries fresh status; the first tick only
    // arms the interval.
    let armed = false;
    const poller = createAsyncPoller({
      delayMs: FOREGROUND_REFRESH_MS,
      setTimeout: liveTimers.setTimeout,
      clearTimeout: liveTimers.clearTimeout,
      onError: () => { /* keep the last known state */ },
      task: async (tick) => {
        if (!armed) { armed = true; return; }
        if (operation.current || epoch.current !== current) return;
        const sequence = operationSeq.current;
        const state = await readEmergencyShell(selectedMachine);
        // Drop the result when an operation started or finished while it was
        // in flight: what it carries is older than what the operation applied.
        // Drop it too when the poller stopped mid-flight — the page hid and
        // resumed, and the resumed read replaced it: the tick is no longer
        // current, so its snapshot is older than the state on screen now.
        if (!tick.isCurrent() || epoch.current !== current || operationSeq.current !== sequence) return;
        setShell(state);
        // A stopped shell never returns to "open", so its answer clears the message.
        if (state.status !== "running" && reconnectError.current) setError(null);
      },
    });
    const syncVisibility = () => {
      if (document.visibilityState === "hidden") poller.stop();
      else poller.start();
    };
    document.addEventListener("visibilitychange", syncVisibility);
    if (document.visibilityState !== "hidden") poller.start();
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      poller.stop();
    };
  }, [shell?.status, selectedMachine]);

  const confirmForegroundRun = () => {
    if (!shell?.incarnation || typeof shell.foreground_command !== "string") return;
    setForegroundConfirmation({ incarnation: shell.incarnation, command: shell.foreground_command });
    // Hand focus back to the terminal the confirmation just unblocked.
    setFocusRequest((token) => token + 1);
  };

  const act = async (method: "GET" | "POST" | "DELETE") => {
    if (method === "GET" && window.navigator.onLine === false) {
      reconnectError.current = true; setError(OFFLINE_RECONNECT);
      return;
    }
    if (operation.current || !selectedMachine) return;
    const current = epoch.current;
    if (method === "DELETE") {
      if (!shell?.incarnation) return;
      const confirmed = await requestConfirmation({
        title: "End shell",
        message: `End your shell on ${selectedMachine}? This stops the terminal and its foreground command.`,
        confirmLabel: "End Shell",
        destructive: true,
      });
      if (!confirmed || current !== epoch.current || operation.current) return;
    }
    operation.current = true; operationSeq.current += 1; setBusy(true); setError(null);
    reconnectError.current = method === "GET";
    const opened = openCount.current;
    // The terminal can recover by itself while a Reconnect request still hangs.
    const recovered = () => method === "GET" && openCount.current !== opened;
    const unanswered = method === "GET" ? setTimeout(() => {
      if (current === epoch.current && !recovered()) setError(SHELL_UNREACHABLE);
    }, SHELL_RECONNECT_NOTICE_MS) : undefined;
    try {
      const result = await readEmergencyShell(selectedMachine, method, shell?.incarnation ?? undefined)
        .finally(() => clearTimeout(unanswered));
      if (current === epoch.current) { setShell(result); if (method === "GET") { setError(null); setReconnect((v) => v + 1); } }
    } catch (failure) {
      if (current === epoch.current) {
        if (!recovered()) setError(failure instanceof Error ? failure.message : "Shell request failed.");
        // Ensure is idempotent, but never retry a lifecycle mutation automatically.
        try { const state = await readEmergencyShell(selectedMachine); if (current === epoch.current) setShell(state); } catch { /* retain the error */ }
      }
    } finally { operation.current = false; operationSeq.current += 1; setBusy(false); }
  };

  const stateLabel = shell ? shell.status === "running" ? connection : "Stopped" : null;
  return <section className="shell-page" aria-label="Shell">
    {confirmation}
    <header className="shell-page-header">
      <div className="shell-page-title-row">
        <button type="button" className="btn ghost" onClick={onExit}>Back</button>
        <h1>Shell</h1>
      </div>
      <div className="shell-page-controls">
        <label className="shell-page-machine"><span>Machine</span><AppSelect aria-label="Shell machine" value={selectedMachine} disabled={busy} onChange={(event) => setMachine(event.target.value)}>
          {machines.map((name) => <option key={name} value={name}>{name}</option>)}
        </AppSelect></label>
        <div className="shell-page-actions">
          {shell?.status === "running" ? <>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => void act("GET")}>Reconnect</button>
            <button type="button" className="btn danger" disabled={busy} onClick={() => void act("DELETE")}>End Shell</button>
          </> : <button type="button" className="btn" disabled={busy || !selectedMachine || !shell} onClick={() => void act("POST")}>{busy ? "Opening…" : "Open Shell"}</button>}
        </div>
      </div>
    </header>
    <div className="shell-page-status" aria-live="polite">
      <span className="shell-page-chip" data-state={stateLabel ?? "pending"}>
        {shell ? `${[shell.owner, selectedMachine, ...(shell.status === "running" ? [shell.tmux_name] : []), stateLabel].join(" · ")}` : selectedMachine ? "Checking shell…" : "No machines available"}
      </span>
      <span className="shell-page-hint">{stateLabel === "closed"
        ? "Shell is disconnected. Reconnect before typing."
        : "Closing this page keeps your shell running. ⌘⇧S / Ctrl⇧S opens Shell."}</span>
      {notice ? <StatusNotice notice={notice} onDismiss={() => {
        if (error === OFFLINE_RECONNECT) setError(null);
        dismiss();
      }} surface="shell" /> : null}
    </div>
    {foregroundAssistant !== null && inputBlocked ? (
      <div className="shell-page-foreground-warning" role="alert">
        <span>{agentProviderLabel(foregroundAssistant)} is running in this shell. Terminal input stays blocked until you confirm.</span>
        <button type="button" className="btn" onClick={confirmForegroundRun}>Allow input</button>
      </div>
    ) : null}
    {shell?.status === "running" && shell.incarnation
      ? <TerminalPane key={`${selectedMachine}/${shell.incarnation}`} machine={selectedMachine} id={shell.incarnation}
          agent="shell" autoFocus showKeyBar inputBlocked={inputBlocked} focusRequestToken={focusRequest}
          reconnectToken={reconnect} onStatusChange={setConnection} />
      : <div className="shell-page-empty">{shell ? "Open your fixed zsh shell when you need it." : ""}</div>}
  </section>;
}
