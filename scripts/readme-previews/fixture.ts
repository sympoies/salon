/**
 * Synthetic scenario for the README previews. Everything here is fictional:
 * the "fernlight" project, its sessions and their conversations. Nothing is
 * read from a real host, account or session.
 */
import type { MailboxEvent } from "../../packages/shared/src/mailboxEvent.ts";

export const MACHINE = "workspace";
/** The instant the page believes it is, so elapsed-time labels never change. */
export const NOW = "2026-10-29T09:30:00.000Z";
const at = (minutesAgo: number) => new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString();
/**
 * Use the previous day for a calendar date in the conversation while session state times stay recent.
 */
const DAY = 24 * 60;
const msgAt = (minutesAgo: number) => at(minutesAgo + DAY);

export interface FixtureMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "notice";
  readonly parts?: readonly {
    kind: "tool_call"; id: string; call_id: string; name: string; input_summary: string; status: "completed";
  }[];
  readonly mailbox?: MailboxEvent;
  readonly text: string;
  readonly timestamp: string;
  readonly images?: readonly { readonly id: string }[];
}
export interface FixtureSession {
  readonly key: string;
  readonly id: string;
  readonly history: string;
  readonly provider: "claude" | "codex";
  readonly title: string;
  readonly phase: "working" | "waiting" | "needs_input" | "idle";
  /** Sessions list in this order: the one created first comes first. */
  readonly createdMinutesAgo: number;
  /** Minutes before NOW that the session last changed state. */
  readonly changedMinutesAgo: number;
  readonly completed?: boolean;
  readonly approval?: boolean;
  readonly messages: readonly FixtureMessage[];
}

/** An opaque image id in the shape the daemon issues. */
export const CHART_IMAGE_ID = "5f1c9a7e3b2d4c60.1.0.8d3a6b1f0c2e4a79b5d8e1f3a6c9b2d4";

const retryTitle = "fernlight#412 retry backoff for ingest workers";
const compactionTitle = "fernlight#398 flaky rollup compaction test";

const retryMessages: FixtureMessage[] = [
  { id: "m412-1", role: "user", timestamp: msgAt(9),
    text: "Stagger retries after a broker restart. Cap the delay at 30 s." },
  { id: "m412-2", role: "assistant", timestamp: msgAt(6), images: [{ id: CHART_IMAGE_ID }],
    text: [
      "Plan:",
      "",
      "1. Double the delay on each retry.",
      "2. Cap it at 30 s and add full jitter.",
      "3. Keep both retry metrics.",
      "",
      "```diff",
      "--- a/ingest/src/worker.rs",
      "+++ b/ingest/src/worker.rs",
      "- BASE",
      "+ let n = retry.min(16);",
      "+ let d = BASE * (1 << n);",
      "+ jitter(d.min(CAP))",
      "```",
      "",
      "`cargo test -p ingest` — 48 passed",
      "",
      "Connections after restart:",
    ].join("\n") },
  { id: "m412-3", role: "notice", timestamp: msgAt(3),
    text: "<!-- agent-notice:v1 kind=ci.result source=checks -->\n\nCI for #412 passed\nAll 48 tests passed on the release candidate." },
  { id: "m412-4", role: "notice", timestamp: msgAt(2),
    text: "<!-- agent-notice:v1 kind=mailbox.read source=agent-session id=load-test -->\n\nPeak dropped by 70%.",
    mailbox: {
      schema_version: "agent-session.mailbox-read-event.v1", message_id: "load-test",
      sender: { kind: "session", machine: MACHINE, session_id: "fl-metrics" },
      category: "report", state: "read", read_at: msgAt(2), acknowledged_at: null,
      revision: 1, availability: "complete", body_prefix: "none",
    } },
];

function bashCall(id: string, minutesAgo: number, command: string): FixtureMessage {
  return { id, role: "assistant", text: "", timestamp: msgAt(minutesAgo),
    parts: [{ kind: "tool_call", id: id + "-part", call_id: id, name: "Bash", input_summary: command, status: "completed" }] };
}

const compactionMessages: FixtureMessage[] = [
  { id: "m398-clear", role: "user", timestamp: msgAt(17), text: "/clear" },
  { id: "m398-request", role: "user", timestamp: msgAt(16), text: "Can you reproduce the compaction race?" },
  bashCall("replay", 15, "cargo test rollup::shutdown"),
  { id: "m398-1", role: "assistant", timestamp: msgAt(14),
    text: "It failed 3 times in 50 runs. I’ll cancel the timer before draining." },
  bashCall("format", 13, "cargo fmt --check"),
  bashCall("test", 12, "cargo test -p rollup"),
  bashCall("diff", 12, "git diff --check"),
  { id: "m398-3", role: "assistant", timestamp: msgAt(11), text: "All 50 reruns passed. Opened PR #415." },
];

const generic = (id: string, user: string, agent: string): FixtureMessage[] => [
  { id: `${id}-1`, role: "user", timestamp: msgAt(40), text: user },
  { id: `${id}-2`, role: "assistant", timestamp: msgAt(38), text: agent },
];

export const SESSIONS: readonly FixtureSession[] = [
  { key: "retry", createdMinutesAgo: 100, id: "fl-412", history: "h-fl-412", provider: "claude", title: retryTitle, phase: "working", changedMinutesAgo: 6, messages: retryMessages },
  { key: "compaction", createdMinutesAgo: 99, id: "fl-398", history: "h-fl-398", provider: "codex", title: compactionTitle, phase: "waiting", changedMinutesAgo: 11, completed: true, messages: compactionMessages },
  { key: "release", createdMinutesAgo: 98, id: "fl-rel", history: "h-fl-rel", provider: "claude", title: "release 0.9.0-rc.2 checklist", phase: "needs_input", changedMinutesAgo: 4, approval: true,
    messages: generic("rel", "Walk through the 0.9.0-rc.2 release checklist.", "The changelog and version bump are ready. I need approval to tag rc.2.") },
  { key: "colors", createdMinutesAgo: 97, id: "fl-dash", history: "h-fl-dash", provider: "codex", title: "dashboard: chart colors in dark mode", phase: "working", changedMinutesAgo: 2,
    messages: generic("dash", "The chart colors are hard to tell apart in dark mode.", "Checking the palette against the dark background.") },
  { key: "docs", createdMinutesAgo: 96, id: "fl-docs", history: "h-fl-docs", provider: "claude", title: "docs: v0.9 config migration guide", phase: "idle", changedMinutesAgo: 27, completed: true,
    messages: generic("docs", "Write the v0.9 config migration guide.", "The guide is in `docs/migration-0.9.md`.") },
  { key: "deps", createdMinutesAgo: 95, id: "fl-deps", history: "h-fl-deps", provider: "codex", title: "deps: bump tokio and axum", phase: "idle", changedMinutesAgo: 55,
    messages: generic("deps", "Bump tokio and axum.", "Both are updated and the build is green.") },
  { key: "metrics", createdMinutesAgo: 94, id: "fl-metrics", history: "h-fl-metrics", provider: "claude", title: "Tester · load test", phase: "working", changedMinutesAgo: 3,
    messages: generic("metrics", "Expose queue depth per worker.", "Checking the new gauge against the load test.") },
  { key: "retention", createdMinutesAgo: 93, id: "fl-retention", history: "h-fl-retention", provider: "codex", title: "review retention defaults", phase: "waiting", changedMinutesAgo: 8,
    messages: generic("retention", "Review the retention policy.", "Should archived runs keep the same expiry?") },
];

export const RELEASE_OUTPUT = [
  "\x1b[36m$\x1b[0m fernlight release check 0.9.0-rc.2",
  "",
  "  \x1b[32m✓\x1b[0m Version and lockfile match",
  "  \x1b[32m✓\x1b[0m Changelog updated",
  "  \x1b[32m✓\x1b[0m All 48 ingest tests passed",
  "  \x1b[32m✓\x1b[0m Package checksums verified",
  "",
  "\x1b[33mApproval required\x1b[0m",
  "Create tag v0.9.0-rc.2? [y/N] ",
].join("\r\n");

/** What the stand-in daemon says it can do; the UI turns these into the conversation views. */
export const CAPABILITIES = { history: true, archive: true, history_star: true, last_prompt: true, last_message: true };

/** The daemon's view of one session. */
export function daemonSession(session: FixtureSession) {
  const changed = at(session.changedMinutesAgo);
  // Previews of the latest real prompt and message; notices are not either.
  const spoken = session.messages.filter(message => message.role !== "notice" && !message.parts);
  const lastUser = [...spoken].reverse().find(message => message.role === "user");
  const lastMessage = spoken.at(-1);
  const turn = {
    schema_version: "agent-session.turn-state.v1",
    phase: session.phase,
    revision: 4,
    phase_changed_at: changed,
    source: { kind: "provider_hook", provider: session.provider, confidence: "authoritative" },
    ...(session.phase === "working" || session.phase === "needs_input"
      ? { current_turn: { started_at: changed, last_progress_at: changed,
        ...(session.approval ? { attention: { kind: "approval", requested_at: changed, pending_count: 1, certainty: "exact" } } : {}) } }
      : {}),
    ...(session.completed ? { last_turn: { started_at: at(session.changedMinutesAgo + 3), completed_at: changed, outcome: "completed" } } : {}),
  };
  return {
    id: session.id,
    agent: session.provider,
    status: "running",
    title: session.title,
    title_revision: 1,
    session_incarnation: `launch-${session.id}`,
    created_at: at(session.createdMinutesAgo),
    updated_at: changed,
    cwd: "/workspace/fernlight",
    repo_name: "fernlight",
    model: session.provider === "claude" ? "sonnet-5.5" : "gpt-5.5",
    reasoning_effort: session.provider === "claude" ? "high" : "medium",
    ...(lastUser ? { last_prompt: { text: lastUser.text, submitted_at: lastUser.timestamp } } : {}),
    ...(lastMessage ? { last_message: { role: lastMessage.role, text: lastMessage.text.split("\n")[0], submitted_at: lastMessage.timestamp } } : {}),
    provider_resume: { provider: session.provider, session_id: `thread-${session.id}` },
    turn_state: turn,
  };
}

export function historySession(session: FixtureSession) {
  return {
    id: session.history,
    provider: session.provider,
    provider_session_id: `thread-${session.id}`,
    title: session.title,
    cwd: "/workspace/fernlight",
    repo_name: "fernlight",
    created_at: at(session.createdMinutesAgo),
    updated_at: at(session.changedMinutesAgo),
    resumable: true,
  };
}
