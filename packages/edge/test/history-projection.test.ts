import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { normalizeMailboxEvent } from "@agent-console/shared";
import {
  projectArchiveDaemonData,
  projectHistoryMessagesDaemonData,
  projectHistorySessionsDaemonData,
  projectHistoryStarDaemonData,
} from "../src/daemonEnvelope.ts";

const session = {
  id: "h-abc",
  provider: "codex",
  provider_session_id: "provider-1",
  title: "Release follow-up",
  prompt_preview: "legacy first prompt",
  first_user_prompt_preview: "first human prompt",
  last_user_prompt_preview: "latest human prompt",
  cwd: "/work/example",
  created_at: "2026-08-31T00:00:00Z",
  updated_at: "2026-08-31T00:00:01Z",
  resumable: true,
};

test("history projections strip private and oversized daemon fields", () => {
  assert.deepEqual(projectHistorySessionsDaemonData({
    sessions: [{ ...session, transcript_path: "/private/transcript", environment: { TOKEN: "secret" } }],
    next_cursor: "next",
    truncated: true,
    capabilities: { latest_message_paging: true, private_capability: true },
    private_index: "/private/index",
  }), {
    sessions: [session],
    next_cursor: "next",
    truncated: true,
    capabilities: { latest_message_paging: true },
  });

  assert.deepEqual(projectHistoryMessagesDaemonData({
    messages: [{ id: "host-a", role: "assistant", text: "safe", raw: { command: "private" } }],
    older_cursor: "older",
    next_cursor: "newer",
    transcript_path: "/private/transcript",
  }), {
    messages: [{ id: "host-a", role: "assistant", text: "safe" }],
    older_cursor: "older",
    next_cursor: "newer",
  });
  assert.deepEqual(projectHistoryMessagesDaemonData({
    messages: [{ id: "m2", role: "assistant", text: "x".repeat(64 * 1024 + 1) }],
  }), { messages: [] });
  assert.deepEqual(projectHistoryMessagesDaemonData({
    messages: [{ id: "g1", role: "goal", text: "Repair history", internal_context: "private" }],
  }), { messages: [{ id: "g1", role: "goal", text: "Repair history" }] });
});

test("agy history is visible without enabling history resume", () => {
  const agy = { ...session, provider: "agy" };
  assert.deepEqual(projectHistorySessionsDaemonData({ sessions: [agy] }), {
    sessions: [{ ...agy, resumable: false }],
    truncated: false,
  });
});

test("history projection admits the notice role only for a valid envelope without images", () => {
  const text = "<!-- agent-notice:v1 kind=mailbox source=fixture id=sample-1 -->\n\nSynthetic update";
  const image = { id: `${"a".repeat(16)}.0.0.${"b".repeat(32)}` };
  assert.deepEqual(projectHistoryMessagesDaemonData({
    messages: [
      { id: "n1", role: "notice", text, timestamp: "2026-01-01T00:00:00Z", internal: "private" },
      { id: "n2", role: "notice", text: "plain text, not an envelope" },
      { id: "n3", role: "notice", text, images: [image] },
      { id: "n4", role: "notice", text: "" },
    ],
  }), { messages: [{ id: "n1", role: "notice", text, timestamp: "2026-01-01T00:00:00Z" }] });
});

const mailboxText = "<!-- agent-notice:v1 kind=mailbox.read source=agent-session id=m-1 -->\n\nPlease review the synthetic change.\n";
const mailbox = {
  schema_version: "agent-session.mailbox-read-event.v1",
  message_id: "m-1",
  sender: { kind: "session", machine: "machine-a", session_id: "sender-1" },
  category: "handoff",
  state: "read",
  read_at: "2026-11-02T01:02:03.456Z",
  acknowledged_at: null,
  revision: 1,
  availability: "complete",
  body_prefix: "none",
};

test("history projection forwards a valid mailbox read event with display fields only", () => {
  const event = { id: "h-abc-m-1-mailbox", role: "notice", text: mailboxText, timestamp: "2026-11-02T01:02:03.456Z" };
  const projected = projectHistoryMessagesDaemonData({
    messages: [{ ...event, mailbox: { ...mailbox, path: "/private", sender: { ...mailbox.sender, incarnation: "i-1" } } }],
  }) as { messages: Array<{ mailbox?: unknown }> };
  assert.deepEqual(projected, { messages: [{ ...event, mailbox }] }, "the wire shape, minus every field outside the allow-list");
  // The browser parses the edge's output with the same normalizer; it must keep the metadata.
  assert.deepEqual(normalizeMailboxEvent(projected.messages[0]!.mailbox), mailbox);
});

test("a malformed mailbox object leaves a plain notice, and only notices may carry one", () => {
  const event = { id: "n-1", role: "notice", text: mailboxText };
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: [{ ...event, mailbox: { ...mailbox, availability: "truncated" } }] }), { messages: [event] });
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: [{ id: "a-1", role: "assistant", text: "hi", mailbox }] }), { messages: [{ id: "a-1", role: "assistant", text: "hi" }] });
});

test("mailbox events do not count against the provider row limit, however many ride with a page", () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({ id: `row-${index}`, role: "assistant", text: `row ${index}` }));
  const events = Array.from({ length: 151 }, (_, index) => ({ id: `h-abc-m-${index}-mailbox`, role: "notice", text: mailboxText, mailbox: { ...mailbox, message_id: `m-${index}` } }));
  const page = [...rows.slice(0, 50), ...events, ...rows.slice(50)];
  const projected = projectHistoryMessagesDaemonData({ messages: page }) as { messages: Array<{ id: string }> };
  assert.equal(projected.messages.length, 251, "all 100 rows and all 151 events");
  assert.equal(projected.messages.at(-1)?.id, "row-99", "the last element of the page is kept");
  const over = projectHistoryMessagesDaemonData({ messages: [...page, { id: "row-100", role: "assistant", text: "one more" }] }) as { messages: Array<{ id: string }> };
  assert.equal(over.messages.filter((message) => message.id.startsWith("row-")).length, 101, "a page within the daemon's expanded-page contract is not cut");
});

test("a page above the daemon's row contract keeps its newest rows", () => {
  const rows = Array.from({ length: 250 }, (_, index) => ({ id: `row-${index}`, role: "assistant", text: `row ${index}` }));
  const projected = projectHistoryMessagesDaemonData({ messages: rows }) as { messages: Array<{ id: string }> };
  assert.equal(projected.messages.length, 199);
  assert.equal(projected.messages.at(-1)?.id, "row-249", "the newest row is the final reply");
});

test("archive projection requires matching delete acknowledgement and strips private fields", () => {
  const archived = {
    history_id: "h-abc",
    provider: "codex",
    provider_session_id: "provider-1",
    cwd: "/work/example",
    created_at: "2026-08-31T00:00:00Z",
    updated_at: "2026-08-31T00:00:01Z",
    archived_at: "2026-08-31T00:00:02Z",
    archive_path: "/private/archive.json",
  };
  assert.equal(projectArchiveDaemonData({ archived }, "s1"), null);
  assert.equal(projectArchiveDaemonData({
    archived,
    deleted: { id: "replacement", deleted: true, killed: true, cleanup_pending: false },
  }, "s1"), null);
  assert.deepEqual(projectArchiveDaemonData({
    archived,
    deleted: {
      id: "s1",
      deleted: true,
      killed: true,
      cleanup_pending: false,
      session_dir: "/private/session",
    },
  }, "s1"), {
    archived: {
      id: "h-abc",
      provider: "codex",
      provider_session_id: "provider-1",
      cwd: "/work/example",
      created_at: "2026-08-31T00:00:00Z",
      updated_at: "2026-08-31T00:00:01Z",
      archived_at: "2026-08-31T00:00:02Z",
      resumable: false,
    },
    deleted: { id: "s1", deleted: true, killed: true, cleanup_pending: false },
  });
});

test("history projections carry the star and supported mutation capabilities", () => {
  assert.deepEqual(projectHistorySessionsDaemonData({
    sessions: [
      { ...session, starred_at: "2026-08-31T00:00:03Z" },
      { ...session, id: "h-unbounded", starred_at: "x".repeat(65) },
    ],
    truncated: false,
    capabilities: { star: true, resume: true, private_capability: true },
  }), {
    sessions: [{ ...session, starred_at: "2026-08-31T00:00:03Z" }, { ...session, id: "h-unbounded" }],
    truncated: false,
    capabilities: { star: true, resume: true },
  });
});

test("history projection drops old-daemon retired-agent rows and preserves supported providers", () => {
  const claude = { ...session, id: "h-claude", provider: "claude" };
  assert.deepEqual(projectHistorySessionsDaemonData({
    sessions: [session, { ...session, id: "retired", provider: "retired-agent" }, claude],
    truncated: false,
  }), { sessions: [session, claude], truncated: false });
});

test("archive projection carries a star set as the session lands in history", () => {
  const projected = projectArchiveDaemonData({
    archived: {
      history_id: "h-abc",
      provider: "codex",
      provider_session_id: "provider-1",
      cwd: "/work/example",
      created_at: "2026-08-31T00:00:00Z",
      updated_at: "2026-08-31T00:00:01Z",
      archived_at: "2026-08-31T00:00:02Z",
      starred_at: "2026-08-31T00:00:02Z",
    },
    deleted: { id: "s1", deleted: true, killed: true, cleanup_pending: false },
  }, "s1");

  assert.equal(projected?.archived.starred_at, "2026-08-31T00:00:02Z");
});

test("history star projection keeps only the acknowledged id and star", () => {
  assert.deepEqual(
    projectHistoryStarDaemonData({ history_id: "h-abc", starred_at: "2026-09-01T00:00:00Z", path: "/private" }),
    { history_id: "h-abc", starred_at: "2026-09-01T00:00:00Z" },
  );
  assert.deepEqual(
    projectHistoryStarDaemonData({ history_id: "h-abc", starred_at: null }),
    { history_id: "h-abc", starred_at: null },
  );
  assert.equal(projectHistoryStarDaemonData({ starred_at: "2026-09-01T00:00:00Z" }), null);
});

test("image-only history messages retain bounded opaque descriptors", () => {
  const id = `${"a".repeat(16)}.0.0.${"b".repeat(32)}`;
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: [
    { id: "image-only", role: "user", text: "", images: [{ id, path: "/private/image.png", data: "private" }] },
  ] }), { messages: [{ id: "image-only", role: "user", text: "", images: [{ id }] }] });
});

// Source: sympoies/nils-cli@v1.47.0 (10a56fecd1f3ece3e25ce34cb0976fd834c39262),
// crates/agent-session/docs/specs/fixtures/history-row-classes-v1.json
// SHA-256: 217d0432664caf879f3248d1d3a3acfcd67b2f96c20cca2e8e68ea5c51395ba9
test("history projection preserves frozen classified rows and ignores unknown classes", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../shared/test/fixtures/history-row-classes-v1.json", import.meta.url), "utf8"));
  const rows = fixture.compactions.flatMap((entry: { expected: unknown }) => Array.isArray(entry.expected) ? entry.expected : [entry.expected]);
  rows.push({ ...fixture.valid_rows.find((row: { row_class?: string }) => row.row_class === "compaction"), id: "truncated", compaction: { summary_truncated: fixture.compaction_summary_bound.over_limit.summary_truncated } });
  const notices = fixture.notice_recognition.slice(0, 2).map((entry: { expected: unknown }) => entry.expected);
  const unknown = { id: "unknown", role: "user", text: "ordinary", row_class: "future" };
  const unrelated = { id: "ordinary", role: "user", text: "hello", compaction: { summary_truncated: true } };
  const malformed = { id: "invalid", role: "notice", text: "summary", row_class: "compaction", compaction: { summary_truncated: "yes" } };
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: [...rows, ...notices, unknown, unrelated, malformed] }),
    { messages: [...rows, ...notices, { id: "unknown", role: "user", text: "ordinary" }, { id: "ordinary", role: "user", text: "hello" }, { id: "invalid", role: "notice", text: "summary", row_class: "compaction" }] });
});

test("history projection keeps frozen shell command rows and drops malformed ones", () => {
  const fixture = JSON.parse(readFileSync(new URL("../../shared/test/fixtures/history-row-classes-v1.json", import.meta.url), "utf8"));
  const valid = [
    ...fixture.valid_rows.filter((row: { row_class?: string }) => row.row_class === "shell_command"),
    ...fixture.shell_commands.filter((entry: { expected: unknown }) => entry.expected).map((entry: { name: string; expected: object }) => ({ ...entry.expected, id: entry.name })),
  ];
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: valid.map(row => ({ ...row, parts: [] })) }), { messages: valid });
  const invalid = fixture.invalid_rows.filter((row: { id: string }) => row.id.startsWith("shell-"));
  const { shell_command: _command, ...onCommand } = invalid.find((row: { id: string }) => row.id === "shell-object-on-command");
  const { shell_command: _plain, ...unclassified } = invalid.find((row: { id: string }) => row.id === "shell-object-unclassified");
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: invalid }), { messages: [onCommand, unclassified] });
});

test("history projection bounds shell command fields by Unicode scalars", () => {
  const { limit } = JSON.parse(readFileSync(new URL("../../shared/test/fixtures/history-row-classes-v1.json", import.meta.url), "utf8")).shell_command_bound;
  const command = "😀".repeat(limit), output = "😀".repeat(limit);
  const rows = [
    { id: "input", role: "user", text: command, row_class: "shell_command", shell_command: { phase: "input", command } },
    { id: "output", role: "user", text: "", row_class: "shell_command", shell_command: { phase: "output", stdout: output, stderr: output, truncated: true } },
  ];
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: rows }), { messages: rows }, "the limit counts scalars, not UTF-16 units");
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: [
    { ...rows[0], text: `${command}a`, shell_command: { phase: "input", command: `${command}a` } },
    { ...rows[1], shell_command: { ...rows[1]!.shell_command, stdout: `${output}a` } },
    { ...rows[0], id: "mismatch", text: "other" },
  ] }), { messages: [] });
});

test("history projection bounds message text by characters, so an emoji does not drop a cut message", () => {
  // The daemon keeps 65,535 characters of a longer text and adds "…" (agent-session 1.47).
  const cut = `😀${"x".repeat(64 * 1024 - 2)}…`;
  const rows = (text: string) => ["user", "assistant"].map(role => ({ id: role, role, text }));
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: rows(cut) }), { messages: rows(cut) });
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: rows(`${cut}x`) }), { messages: [] });
});

test("history projection keeps the allow-listed summary presentation on assistant text parts", () => {
  // Reasoning arrives as text parts with presentation "summary"; other presentation
  // values and non-text parts stay dropped. Text parts ride assistant rows only.
  assert.deepEqual(projectHistoryMessagesDaemonData({
    messages: [{
      id: "a-parts", role: "assistant", text: "Reasoning\nAnswer",
      parts: [
        { kind: "text", id: "p1", text: "Reasoning", presentation: "summary" },
        { kind: "text", id: "p2", text: "Answer", presentation: "detailed" },
        { kind: "text", id: "p3", text: "Plain" },
        { kind: "text", id: "p4", text: "", presentation: "summary" },
        { kind: "text", id: "p5", text: "x".repeat(64 * 1024 + 1), presentation: "summary" },
        { kind: "tool_call", id: "t1", name: "bash", input_summary: "ls" },
        { kind: "future", id: "p6" },
      ],
    }],
  }), { messages: [{
    id: "a-parts", role: "assistant", text: "Reasoning\nAnswer",
    text_parts: [
      { text: "Reasoning", presentation: "summary" },
      { text: "Answer" },
      { text: "Plain" },
    ],
    tool_parts: [{ kind: "tool_call", id: "t1", name: "bash", input_summary: "ls" }],
  }] });
  assert.deepEqual(projectHistoryMessagesDaemonData({
    messages: [{ id: "u-parts", role: "user", text: "hello",
      parts: [{ kind: "text", id: "p1", text: "Reasoning", presentation: "summary" }] }],
  }), { messages: [{ id: "u-parts", role: "user", text: "hello" }] });
});

test("history projection retains frozen file descriptors without extra producer fields", () => {
  const file = JSON.parse(readFileSync(new URL("../../shared/test/fixtures/history-file-part-v1.json", import.meta.url), "utf8"));
  const row = { id: "message", role: "user", text: "'/fixture/sessions/sample/attachments/stored.txt'" };
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: [{ ...row, parts: [
    { kind: "text", id: "message", text: row.text }, { ...file, future_field: true }, { kind: "future", extra: true },
  ] }] }), { messages: [{ ...row, files: [file] }] });
});

test("history projection passes the frozen audio descriptors through without paths or unknown fields", () => {
  const audio = JSON.parse(readFileSync(new URL("../../shared/test/fixtures/history-audio-v1.json", import.meta.url), "utf8"));
  const withPrivateFields = audio.messages.map((row: { audio: object[] }) => ({ ...row, audio: row.audio.map(entry => ({ ...entry, path: "/private/voice.ogg" })) }));
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: withPrivateFields }, undefined, true), audio);
  assert.deepEqual(projectHistoryMessagesDaemonData({ messages: [{ ...audio.messages[1], role: "goal" }] }, undefined, true),
    { messages: [{ id: "assistant-row", role: "goal", text: audio.messages[1].text }] });
});

test("history projection preserves the frozen owned image path and ignores extra part fields", () => {
  const image = {id:`${"a".repeat(16)}.0.0.${"b".repeat(32)}`, origin:"user_attachment",
    attachment_ref:"upload-opaque", original_name:"photo 1.png",
    upload_path:"/state/sessions/session-1/attachments/20261106-000000-photo_1.png"};
  const row = {id:"message-1", role:"user", text:"caption", images:[image]};
  const {id, ...metadata} = image;
  assert.deepEqual(projectHistoryMessagesDaemonData({messages:[{...row,
    images:[{...image, future:true}], parts:[{kind:"image", id:row.id, ref:id, ...metadata}, {kind:"future"}]}]}),
    {messages:[row]});
});
