import type { SpecialKey } from "./frames.ts";
import { AUTH_QUARANTINE_TERMINAL_TEXT } from "./authQuarantine.ts";

// These commands replace/select a provider conversation without informing the
// managed session lifecycle. This is a local-input guard, not a PTY parser or
// an authorization boundary. Never infer a draft from rendered terminal output.
const CONTEXT_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  codex: ["/new", "/clear", "/resume", "/fork"],
  claude: ["/clear", "/new", "/reset", "/resume", "/branch", "/teleport", "/tp"],
};
// Provider fact, not provider behavior: Claude Code's slash menu also matches
// command descriptions (`/st` lists /clear), so any of its menu choices may be
// a context command. Codex lists only commands whose names match (#1033).
const MENU_MATCHES_DESCRIPTIONS = new Set(["claude"]);
// Complete commands that never replace the provider conversation. A slash menu
// choice whose typed token is already one of them needs no refusal (#922).
const NON_CONTEXT_COMMANDS: readonly string[] = ["/model", "/status", "/effort"];
const MAX_DRAFT_CHARS = 2048;

/**
 * Why Enter was refused. `context`: the draft is a known context command, so the
 * managed lifecycle action is the way out. `uncertain`: the draft may be one (a
 * menu choice, an edited or unverifiable draft) and the owner may release one
 * Enter. `blocked`: rejected or unconfirmed input, or an auth quarantine.
 */
export type RefusalKind = "context" | "uncertain" | "blocked";
interface Refusal { readonly message: string; readonly kind: RefusalKind }

interface Draft {
  chars: string[];
  cursor: number;
  uncertain: boolean;
  slash: boolean;
  leadingClassified: boolean;
  overflowed: boolean;
  unverifiable: boolean;
  /** A line break was inserted, or Up/Down may have recalled one (#991). */
  multiline: boolean;
  /** Tab completed the slash command; `chars` holds only the typed prefix (#1034). */
  completed: boolean;
  /** Tab or Up/Down chose an item in the slash menu; the typed text is unchanged. */
  selection: boolean;
  /** Clear draft could not prove this draft empty; Enter stays blocked, never releasable. */
  clearFailed: boolean;
}
interface DraftSnapshot { draft: Draft; inputUncertain: boolean }
const emptyDraft = (): Draft => ({chars: [], cursor: 0, uncertain: false, slash: false,
  leadingClassified: false, overflowed: false, unverifiable: false, multiline: false, completed: false, selection: false, clearFailed: false});

export function isBracketedTerminalPaste(text: string): boolean {
  return text.startsWith("\x1b[200~") && text.endsWith("\x1b[201~");
}

/**
 * One text frame that clears the provider draft with edit-only keys (#983).
 * `cleared` is false when the draft cannot be proven empty; Enter stays
 * refused and `message` explains why.
 */
export interface DraftClear { readonly text: string; readonly cleared: boolean; readonly message: string | null }

export interface TerminalContextCommandGuard {
  acceptText(text: string): string | null;
  acceptKey(key: SpecialKey): string | null;
  clearDraft(): DraftClear | null;
  noteNavigation(): void;
  markInputUncertain(): string | null;
  /** Remembers the draft state once, when a quarantine begins; later input is refused and not part of it. */
  enterQuarantine(): void;
  /**
   * A quarantine refusal arrived before the session was known to be quarantined.
   * The refused frame never reached the provider, so a draft it seemed to
   * clear is still there: the most guarded state since the last provider-confirmed
   * submission is kept, however long the refusal took.
   */
  refusedByQuarantine(): void;
  /** Restores the state from before the quarantine, so a draft accepted earlier stays guarded. */
  releaseQuarantine(): void;
  uncertaintyMessage(): string | null;
  /** The kind of the latest refusal this guard returned, or null once Enter was accepted. */
  refusalKind(): RefusalKind | null;
  /** True while the latest refusal can release one Enter for the draft it refused. */
  canSendAnyway(): boolean;
  /**
   * Releases one Enter for exactly the refused draft; the caller then sends it.
   * Any edit since the refusal re-arms the guard and returns false.
   */
  sendAnyway(): boolean;
  confirmSubmission(submittedAt: string): boolean;
}

export function createTerminalContextCommandGuard(agent: string | undefined): TerminalContextCommandGuard {
  const commands = agent && Object.hasOwn(CONTEXT_COMMANDS, agent) ? CONTEXT_COMMANDS[agent]! : [];
  let draft = emptyDraft();
  let inputUncertain = false;
  let uncertainSince = 0;
  let beforeQuarantine: DraftSnapshot | null = null;
  // The most guarded draft seen since a provider-confirmed submission. A refused frame
  // is not told apart from the accepted ones, and a local edit that seems to clear a
  // draft proves nothing about the provider, so this is what stays guarded.
  // Enter-safe drafts never outrank refused drafts. Within refused drafts,
  // preserve the most restrictive Clear draft mode and enough tracked text.
  const guarded = (state: DraftSnapshot) => {
    if (state.inputUncertain) return 4;
    if (refusal(state.draft, false) === null) return 0;
    if (!state.draft.multiline) return 1;
    return state.draft.uncertain || state.draft.overflowed ? 3 : 2;
  };
  const moreGuarded = (candidate: DraftSnapshot, current: DraftSnapshot) => {
    const candidateRisk = guarded(candidate), currentRisk = guarded(current);
    return candidateRisk > currentRisk
      || (candidateRisk === currentRisk && candidate.draft.chars.length > current.draft.chars.length);
  };
  let peak: DraftSnapshot | null = null;
  let lastInputAt = 0;
  const remember = () => {
    lastInputAt = Date.now();
    const state = {draft: structuredClone(draft), inputUncertain};
    if (!peak || moreGuarded(state, peak)) peak = state;
  };
  const uncertaintyMessage = (uncertain = inputUncertain) => uncertain && commands.length > 0
    ? "The provider draft is uncertain after rejected or unconfirmed input. Enter is blocked. "
      + "Send a reply from Conversation after the provider recovers; a confirmed submission unlocks Enter. "
      + "Clear draft alone does not confirm recovery."
    : null;
  const noteNavigation = (next: Draft) => {
    next.slash ||= next.chars.join("").trimStart().startsWith("/");
    next.unverifiable ||= next.overflowed;
    next.uncertain = true;
  };
  // A menu that matches names only lists commands containing the typed prefix
  // in order, so a prefix no context command contains cannot reach one (#1034).
  const reachable = (token: string) => MENU_MATCHES_DESCRIPTIONS.has(agent!) || commands.some(command => {
    let matched = 0;
    for (const char of command) if (char === token[matched]) matched++;
    return matched === token.length;
  });
  const classify = (next: Draft, uncertain = inputUncertain): Refusal | null => {
    if (commands.length === 0) return null;
    const uncertainty = uncertaintyMessage(uncertain);
    if (uncertainty) return {message: uncertainty, kind: "blocked"};
    const value = next.chars.join("").trimStart();
    const token = value.split(/\s/, 1)[0] ?? "";
    // A provider's slash menu may complete a prefix on Enter. Unknown edits in
    // such a menu cannot make a previously risky draft safe.
    const command = commands.find(c => c === token || (value === token && token.startsWith("/") && c.startsWith(token)));
    const selected = next.selection && value === token && token.startsWith("/") && reachable(token.toLowerCase())
      && !NON_CONTEXT_COMMANDS.includes(token);
    if (!command && !selected && !(next.uncertain && (next.slash || next.unverifiable))) return null;
    // A menu choice is not a known command; an exact typed context command, or
    // a prefix Enter would complete, is.
    if (selected && !next.uncertain && !commands.includes(token)) {
      return {kind: "uncertain", message: "The selected slash menu item may replace the managed session's provider thread. Enter was not sent. "
        + "Type the command in full (for example /status) instead of choosing it from the menu, use Send anyway, or use Clear draft."};
    }
    const subject = next.uncertain ? "This edited slash command" : command;
    // A tracked exact context command stays known when it was later edited in
    // ways this guard cannot follow: the provider's draft may still be it.
    const kind: RefusalKind = next.clearFailed ? "blocked"
      : next.uncertain && !commands.includes(token) ? "uncertain" : "context";
    return {kind, message: `${subject} may replace the managed session's provider thread. Enter was not sent. `
      + "Use Console's New session action or the managed role restart flow. "
      + "Clear this draft before continuing; type safe commands in full."};
  };
  const refusal = (next: Draft, uncertain = inputUncertain): string | null => classify(next, uncertain)?.message ?? null;
  // A known refusal fences new submissions too, even before the prop refresh.
  // Keep the cause (and hidden Clear draft) until release or consumption proof.
  const submissionRefusal = (next: Draft): Refusal | null => {
    const retained = beforeQuarantine && classify(beforeQuarantine.draft, beforeQuarantine.inputUncertain);
    const found = retained || classify(next);
    return beforeQuarantine && found ? {message: AUTH_QUARANTINE_TERMINAL_TEXT, kind: "blocked"} : found;
  };
  // The latest refusal. `draft` is the exact draft Send anyway may release; it is
  // null unless the refused Enter was for the tracked draft of an uncertain
  // (not known, not blocked) refusal.
  let lastRefusal: {kind: RefusalKind; draft: string | null} | null = null;
  const signature = (state: Draft) => JSON.stringify(state);
  const refuse = (found: Refusal, releasable: boolean) => {
    lastRefusal = {kind: found.kind, draft: found.kind === "uncertain" && releasable ? signature(draft) : null};
    return found.message;
  };
  const captureQuarantine = () => {
    if (beforeQuarantine) return;
    const current: DraftSnapshot = {draft: structuredClone(draft), inputUncertain};
    const best = peak && moreGuarded(peak, current) ? peak : current;
    beforeQuarantine = {draft: structuredClone(best.draft), inputUncertain: best.inputUncertain};
    // A refused cursor move may leave the provider elsewhere than this local
    // snapshot. Exact multiline deletion cannot prove clearing after capture.
    if (beforeQuarantine.draft.multiline && guarded(beforeQuarantine) > 0) {
      beforeQuarantine.draft.uncertain = true;
    }
  };
  // While a typed slash token opens the provider's slash menu, Up/Down move
  // only its highlight and Tab completes the highlighted item; the typed text
  // stays as tracked (#1045, #1034). Enter then refuses only while the chosen
  // item may be a context command. Edits after a completion act on text this
  // guard did not see. Same rule for every provider (#1033).
  const chooseInMenu = (next: Draft, completes: boolean) => {
    const value = next.chars.join("");
    if (next.uncertain || next.overflowed || next.multiline || next.completed
      || next.cursor !== next.chars.length || !value.startsWith("/") || /\s/.test(value)) return false;
    next.selection = true;
    next.completed = completes;
    return true;
  };
  const inexact = (next: Draft) => next.overflowed || next.completed;
  // A tracked edit that changes the typed token moves the menu highlight back
  // to the first match, so an earlier menu choice no longer applies; an edit
  // that deletes nothing keeps it (Claude Code 2.1.296 probes). A Tab
  // completion stays inexact.
  const edited = (next: Draft) => { if (!next.completed) next.selection = false; };
  const backspace = (next: Draft) => {
    if (inexact(next)) noteNavigation(next);
    if (next.cursor > 0) {
      edited(next);
      next.chars.splice(--next.cursor, 1);
    }
    if (!next.overflowed) next.leadingClassified = next.chars.some(char => /\S/.test(char));
  };
  const insert = (next: Draft, char: string) => {
    next.multiline ||= char === "\n" || char === "\r";
    if (next.chars.length >= MAX_DRAFT_CHARS) {
      if (!next.overflowed) noteNavigation(next);
      next.overflowed = true;
      // Storage stays bounded, but whitespace cannot hide the first token.
      if (!next.leadingClassified && /\S/.test(char)) {
        next.leadingClassified = true;
        next.slash ||= char === "/";
      }
      return;
    }
    next.chars.splice(next.cursor++, 0, char);
    edited(next);
    next.leadingClassified ||= /\S/.test(char);
    next.slash ||= next.chars.join("").trimStart().startsWith("/");
  };

  return {
    acceptText(text) {
      remember();
      if (commands.length === 0) return null;
      const next = {...draft, chars: [...draft.chars]};
      const bracketed = isBracketedTerminalPaste(text);
      const content = bracketed ? text.slice(6, -6) : text;
      if (bracketed) {
        // Check the whole paste: storage stops at its bound, a line break may
        // come later (#991).
        next.multiline ||= /[\r\n]/.test(content);
        for (const char of content) {
          insert(next, char);
          if (next.overflowed && next.leadingClassified) break;
        }
      } else {
        for (let index = 0; index < content.length; index++) {
          const char = content[index]!;
          if (char === "\r" || char === "\n") {
            const found = submissionRefusal(next);
            // The entire unsent frame stays unsent; chars before the Enter never
            // reached the provider, so only a leading Enter refuses the tracked draft.
            if (found) return refuse(found, index === 0);
            lastRefusal = null;
            Object.assign(next, emptyDraft());
          } else if (char === "\x7f" || char === "\b") backspace(next);
          else if (char === "\x03") Object.assign(next, emptyDraft());
          else if (char === "\x15") {
            if (inexact(next)) noteNavigation(next);
            if (next.cursor > 0) edited(next);
            next.chars.splice(0, next.cursor);
            next.cursor = 0;
            if (!next.overflowed) next.leadingClassified = next.chars.some(char => /\S/.test(char));
          }
          else if (char === "\x01" || char === "\x05") {
            if (inexact(next)) noteNavigation(next);
            next.cursor = char === "\x01" ? 0 : next.chars.length;
          }
          else if (char === "\x1b") {
            const sequence = content.slice(index).match(/^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)/);
            if (sequence) {
              // xterm emits plain horizontal arrows as CSI or SS3 bytes.
              // Track them like the touch key bar's left/right SpecialKeys;
              // history/menu navigation and modified arrows remain uncertain.
              if (/^\x1b(?:\[|O)[CD]$/.test(sequence[0])) {
                if (inexact(next)) noteNavigation(next);
                next.cursor = sequence[0].endsWith("D")
                  ? Math.max(0, next.cursor - 1) : Math.min(next.chars.length, next.cursor + 1);
              } else if (/^\x1b(?:\[|O)[AB]$/.test(sequence[0]) && chooseInMenu(next, false)) {
                // Plain Up/Down over a typed slash token: menu highlight only.
              } else if (!/^\x1b\[\d{1,6};\d{1,6}R$/.test(sequence[0])) {
                noteNavigation(next);
                // Up/Down may recall a multi-line history entry.
                next.multiline ||= /^\x1b(?:\[[\d;]*|O)[AB]$/.test(sequence[0]);
              }
              index += sequence[0].length - 1;
            }
            // Bare Escape dismisses menus; it does not prove the draft cleared.
          } else if (char >= " ") insert(next, char);
          else if (char !== "\t" || !chooseInMenu(next, true)) noteNavigation(next);
        }
      }
      draft = next;
      return null;
    },
    acceptKey(key) {
      remember();
      if (commands.length === 0) return null;
      if (key === "enter") {
        const found = submissionRefusal(draft);
        if (found) return refuse(found, true);
        lastRefusal = null;
        draft = emptyDraft();
      } else if (key === "c-c") draft = emptyDraft();
      else if (key === "backspace") backspace(draft);
      else if (key === "left" || key === "right") {
        if (inexact(draft)) noteNavigation(draft);
        draft.cursor = key === "left" ? Math.max(0, draft.cursor - 1) : Math.min(draft.chars.length, draft.cursor + 1);
      }
      else if (key !== "escape" && (key !== "tab" || !chooseInMenu(draft, true))
        && ((key !== "up" && key !== "down") || !chooseInMenu(draft, false))) {
        noteNavigation(draft);
        draft.multiline ||= key === "up" || key === "down";
      }
      return null;
    },
    // Ctrl+C quits Codex, and a second one quits Claude, so never use it here
    // (#983). One text frame keeps the keys in order over HTTP (#991). A
    // single-line draft of any length is cleared by Ctrl+E then Ctrl+U (end of
    // line, delete to its start). A tracked multi-line draft is deleted
    // exactly: Right to its end, then one Backspace per character. Any other
    // draft cannot be proven empty, so it stays refused.
    clearDraft() {
      if (commands.length === 0) return null;
      if (!draft.multiline) {
        draft = emptyDraft();
        return {text: "\x05\x15", cleared: true, message: null};
      }
      if (!draft.uncertain && !draft.overflowed) {
        const text = "\x1b[C".repeat(draft.chars.length - draft.cursor) + "\x7f".repeat(draft.chars.length);
        draft = emptyDraft();
        return {text, cleared: true, message: null};
      }
      draft = {...emptyDraft(), uncertain: true, slash: true, unverifiable: true, leadingClassified: true, multiline: true, clearFailed: true};
      return {text: "\x05\x15", cleared: false, message: "Clear draft could not confirm that this multi-line draft is empty, "
        + "so Enter stays blocked. Use Console's New session action or the managed role restart flow."};
    },
    noteNavigation() { noteNavigation(draft); },
    markInputUncertain() {
      inputUncertain = commands.length > 0;
      uncertainSince = Date.now();
      lastRefusal = inputUncertain ? {kind: "blocked", draft: null} : null;
      return uncertaintyMessage();
    },
    // A quarantined session accepts no input, so what is typed under it never
    // reached the provider; a draft accepted before it still sits there.
    enterQuarantine: captureQuarantine,
    refusedByQuarantine: captureQuarantine,
    releaseQuarantine() {
      if (!beforeQuarantine) return;
      ({draft, inputUncertain} = beforeQuarantine);
      beforeQuarantine = null;
      peak = null;
    },
    confirmSubmission(submittedAt) {
      // Only a submission newer than the local input can have consumed the
      // guarded draft. Replayed events must preserve it for a late refusal.
      const newer = Date.parse(submittedAt) > lastInputAt;
      const quarantineConsumed = newer && beforeQuarantine !== null && guarded(beforeQuarantine) > 0;
      if (newer) peak = null;
      if (quarantineConsumed) beforeQuarantine = null;
      // Attach prompt events come from provider history, not terminal pixels or
      // a transport write acknowledgement. Replayed/older events cannot prove
      // that a rejected input has since been consumed. Keep local draft tracking:
      // a slash command typed meanwhile still needs its ordinary refusal/clear.
      if (!inputUncertain || !(Date.parse(submittedAt) > uncertainSince)) return quarantineConsumed && !inputUncertain;
      inputUncertain = false;
      return true;
    },
    uncertaintyMessage,
    refusalKind: () => lastRefusal?.kind ?? null,
    canSendAnyway: () => lastRefusal?.draft != null,
    sendAnyway() {
      const released = lastRefusal?.draft === signature(draft) && !inputUncertain && !beforeQuarantine;
      lastRefusal = null;
      if (!released) return false;
      remember();
      draft = emptyDraft();
      return true;
    },
  };
}
