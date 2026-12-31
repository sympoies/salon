import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { claimSessionOwner, importOwner, revokeSessionOwner } from "../scripts/import-owner.ts";
import { runTestCredential } from "../scripts/test-credential.ts";
import { AccessStore } from "../src/accessStore.ts";
import { loadConfig } from "../src/config.ts";
import { projectHistoryTextDaemonData } from "../src/daemonEnvelope.ts";
import { createEdgeServer } from "../src/server.ts";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { clearedSession, listenOnLoopback } from "./support.ts";

const READER = "tester-reader";
type Row = Record<string, unknown>;
const text = (id: string, role: "user" | "assistant", value: string): Row => {
  const author = role === "user" ? "person" : undefined;
  return { id, role, author, text: value, timestamp: "2030-01-01T00:00:00Z", parts: [{ kind: "text", id, author, text: value }] };
};
const tool = (id: string): Row => ({ id, role: "assistant", text: "",
  parts: [{ kind: "tool_result", id, call_id: id, summary: `HIDDEN tool output ${id}` }] });

/** An edge over a fake daemon with one conversation per session; `granted` is the session under test. */
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "console-read-grant-history-"));
  const path = join(dir, "access.sqlite");
  const credentials = new TestCredentialStore(path);
  let token = "";
  credentials.issue(READER, value => { token = value; });
  const conversations = new Map<string, Row[]>([
    ["history-granted", [text("u1", "user", "Question"), text("a1", "assistant", "Answer")]],
    ["history-other", [text("o1", "user", "HIDDEN other session")]],
  ]);
  const entries = ["granted", "other"];
  const sessions: Row[] = [];
  const calls: string[] = [];
  const streams: ServerResponse[] = [];
  let hold: Promise<void> | undefined;
  const daemon = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://daemon");
    calls.push(`${req.method} ${url.pathname}${url.search}`);
    const [, , , id = "", kind] = url.pathname.split("/");
    if (kind === "events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      streams.push(res);
      res.write(change("sync", id));
      return;
    }
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions } }));
      return;
    }
    if (url.pathname === "/history/sessions") {
      // The daemon may match a search inside any conversation, so it always returns every row.
      res.end(JSON.stringify({ ok: true, data: { truncated: true, next_cursor: "page-2",
        capabilities: { latest_message_paging: true, star: true, resume: true },
        sessions: entries.map(name => ({ id: `history-${name}`, provider: "claude", provider_session_id: `thread-${name}`,
          agent_profile: "claude-work", cwd: "/workspace", created_at: "2030-01-01T00:00:00Z", updated_at: "2030-01-02T00:00:00Z",
          resumable: true, repo_name: "HIDDEN repo", title: "HIDDEN title", prompt_preview: "HIDDEN preview",
          first_user_prompt_preview: "HIDDEN first", last_user_prompt_preview: "HIDDEN last", starred_at: "2030-01-01T00:00:00Z" })) } }));
      return;
    }
    const rows = conversations.get(id) ?? [];
    const end = url.searchParams.get("direction") === "older" ? Number(url.searchParams.get("cursor")) : rows.length;
    const start = Math.max(0, end - Number(url.searchParams.get("limit") ?? 100));
    const body = JSON.stringify({ ok: true, data: { messages: rows.slice(start, end), next_cursor: "next",
      ...(start > 0 ? { older_cursor: String(start) } : {}) } });
    await hold;
    res.end(body);
  });
  const change = (kind: string, id: string) => `event: history-change\nid: c\ndata: ${JSON.stringify({
    schema_version: "agent-session.history-change.v1", history_id: id, kind })}\n\n`;
  const daemonBase = (await listenOnLoopback(daemon)).base;
  const config = loadConfig({
    AGENT_CONSOLE_STATE_DB: path, AGENT_CONSOLE_INSECURE_COOKIE: "1",
    AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "fixture", url: daemonBase, token: "daemon-fixture" }]),
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([
      { id: "root", token: "root-fixture", machines: [], permissions: [] },
      { id: "global", token: "global-fixture", machines: ["fixture"], permissions: [], globalRead: true },
      { id: "owner", token: "owner-fixture", machines: ["fixture"], permissions: [] },
      { id: "other-owner", token: "other-owner-fixture", machines: ["fixture"], permissions: [] },
      { id: READER, managedCredential: true, machines: ["fixture"], permissions: [] },
    ]),
  });
  const access = new AccessStore(path);
  const claim = (principalId: string, sessionId: string, thread: string) => access.claimSession({ principalId, machine: "fixture",
    sessionId, incarnation: `${sessionId}-inc`, provider: "claude", providerSessionId: thread });
  for (const name of ["granted", "other"]) {
    claim("owner", name, `thread-${name}`);
    access.claimProvider("owner", "fixture", "claude", `thread-${name}`);
  }
  const edge = createEdgeServer(config);
  const { base } = await listenOnLoopback(edge);
  t.after(async () => {
    for (const stream of streams) stream.destroy();
    for (const server of [edge, daemon]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    access.close(); credentials.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const command = (action: string, ...flags: string[]) => runTestCredential([action, "--db", path, "--principal", READER,
    ...(action === "revoke" ? [] : ["--machine", "fixture", "--session", "granted"]), ...flags]);
  const call = (endpoint: string, method = "GET", bearer = token) => fetch(base + endpoint, { method,
    headers: { authorization: `Bearer ${bearer}`, "x-console-expected-principal": bearer === token ? READER : bearer.replace(/-fixture$/, "") } });
  const list = async (query = "") => {
    const response = await call(`/api/history/sessions?machine=fixture${query}`);
    assert.equal(response.status, 200);
    return (await response.json() as { data: { sessions: Row[]; capabilities?: Row; next_cursor?: string } }).data;
  };
  const messages = async (query = "?limit=100&direction=latest") => {
    const response = await call(`/api/history/sessions/fixture/history-granted/messages${query}`);
    assert.equal(response.status, 200);
    return (await response.json() as { data: { messages: Row[] } }).data;
  };
  const follow = async (id = "history-granted") => {
    const params = new URLSearchParams({ resources: "", conversation_snapshots: "1",
      conversations: JSON.stringify([{ machine: "fixture", id }]) });
    const response = await call(`/api/resources/events?${params}`);
    let received = "";
    let closed = false;
    if (response.status === 200) void (async () => {
      const decoder = new TextDecoder();
      try { for await (const chunk of response.body!) received += decoder.decode(chunk as Uint8Array, { stream: true }); } catch { /* aborted by teardown */ }
      closed = true;
    })();
    else await response.arrayBuffer();
    return { status: response.status, received: () => received, closed: () => closed };
  };
  return { path, config, access, calls, entries, sessions, conversations, claim, command, call, list, messages, follow,
    allow: () => assert.doesNotThrow(() => command("grant", "--history"), "the owner tool accepts the history opt-in"),
    hold(value: Promise<void> | undefined) { hold = value; },
    notify() { for (const stream of streams) stream.write(change("changed", "history-granted")); } };
}

async function until(condition: () => boolean, message: string, ms = 5000): Promise<void> {
  for (const deadline = Date.now() + ms; Date.now() < deadline;) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

test("a read grant without the history opt-in gives no history", async t => {
  const f = await fixture(t);
  f.command("grant");
  assert.deepEqual((await f.list()).sessions, []);
  assert.equal((await f.call("/api/history/sessions/fixture/history-granted/messages")).status, 404);
  assert.equal((await f.follow()).status, 404);
});

test("an opted-in reader lists by provider session, reads the latest text and follows updates", async t => {
  const f = await fixture(t);
  f.allow();
  const listed = await f.list("&q=thread-granted");
  assert.deepEqual(listed.sessions, [{ id: "history-granted", provider: "claude", provider_session_id: "thread-granted",
    agent_profile: "claude-work", cwd: "/workspace", created_at: "2030-01-01T00:00:00Z", updated_at: "2030-01-02T00:00:00Z",
    title: null, resumable: false }]);
  assert.deepEqual(listed.capabilities, { latest_message_paging: true });
  assert.equal(listed.next_cursor, "page-2", "list paging keeps working");
  assert.deepEqual(await f.messages(), { messages: [
    { id: "u1", role: "user", text: "Question", timestamp: "2030-01-01T00:00:00Z" },
    { id: "a1", role: "assistant", text: "Answer", timestamp: "2030-01-01T00:00:00Z" },
  ] });
  const stream = await f.follow();
  assert.equal(stream.status, 200);
  await until(() => stream.received().includes("Answer"), "the first snapshot arrives");
  f.conversations.get("history-granted")!.push(text("a2", "assistant", "Follow-up"));
  f.notify();
  await until(() => /event: changed\ndata: [^\n]*Follow-up/.test(stream.received()), "the update arrives");
  assert.equal((await f.call("/api/history/sessions/fixture/history-other/messages")).status, 404);
  assert.equal((await f.follow("history-other")).status, 404);
});

test("a history search accepts only the exact provider session of an opted-in session", async t => {
  const f = await fixture(t);
  f.allow();
  const before = f.calls.length;
  const bodies = new Set<string>();
  for (const q of ["HIDDEN", "absent", "thread-other", "thread-grante", "thread-granted ", "THREAD-GRANTED", ""]) {
    const response = await f.call(`/api/history/sessions?machine=fixture&q=${encodeURIComponent(q)}`);
    assert.equal(response.status, 400, JSON.stringify(q));
    bodies.add(await response.text());
  }
  assert.equal(bodies.size, 1, "a refused search says nothing about a match");
  assert.deepEqual([...bodies].map(body => JSON.parse(body).error), [{ code: "history-search-not-granted",
    message: "history search is limited to a granted provider session" }]);
  assert.equal(f.calls.length, before, "a refused search never reaches the daemon");
});

test("each granted session is matched to its own owner, entry and search", async t => {
  const f = await fixture(t);
  f.allow();
  f.access.addManagedGrant(READER, "fixture", "other", true);
  assert.deepEqual((await f.list("&q=thread-granted")).sessions.map(row => row.id), ["history-granted"],
    "a search shows no second granted entry that matched");
  assert.equal((await f.list()).sessions.length, 2);

  // Another principal holds the provider session of one entry and the entry of the other.
  for (const name of ["third", "fourth"]) {
    f.entries.push(name);
    f.claim("owner", name, `thread-${name}`);
    f.access.addManagedGrant(READER, "fixture", name, true);
  }
  f.access.claimProvider("other-owner", "fixture", "claude", "thread-third");
  f.access.claimProvider("owner", "fixture", "claude", "thread-fourth");
  f.access.claimHistory("other-owner", "fixture", "history-fourth", "claude", "thread-elsewhere");
  assert.deepEqual((await f.list()).sessions.map(row => row.id), ["history-granted", "history-other"]);
  assert.equal(f.access.historyGrant("fixture", "history-fourth")?.principalId, "other-owner");

  // The new owner of a granted session holds every claim, but never gave this reader a grant.
  f.access.revokeSession("owner", "fixture", "granted", "granted-inc");
  f.claim("other-owner", "granted", "thread-next");
  f.access.claimHistory("other-owner", "fixture", "history-granted-next", "claude", "thread-next");
  f.conversations.set("history-granted-next", [text("n1", "user", "HIDDEN new owner")]);
  assert.equal((await f.call("/api/history/sessions/fixture/history-granted-next/messages")).status, 404);
});

test("a machine taken out of service gives no granted history", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  assert.equal((await f.messages()).messages.length, 2);
  Object.assign(f.config.machines[0]!, { active: false });
  assert.equal((await f.call("/api/history/sessions/fixture/history-granted/messages")).status, 404);
  assert.deepEqual((await f.list()).sessions, []);
});

test("only user and assistant text leaves the edge", async t => {
  const f = await fixture(t);
  f.allow();
  const upload = "/state/sessions/granted/attachments/HIDDEN-photo.png";
  f.conversations.set("history-granted", [
    { ...text("u1", "user", `Look '${upload}'`), images: [{ id: `${"a".repeat(16)}.0.0.${"b".repeat(32)}`, origin: "user_attachment",
      attachment_ref: "HIDDEN-ref", original_name: "HIDDEN-name.png", upload_path: upload }],
      audio: [{ id: `${"a".repeat(16)}.0.0.${"b".repeat(32)}`, original_name: "HIDDEN-voice.ogg", bytes: 5, mime: "audio/ogg" }],
      prompt_request: { request_id: "HIDDEN-request", session_id: "granted", session_incarnation: "granted-inc" } },
    { id: "a1", role: "assistant", text: "HIDDEN reasoning\nVisible answer",
      audio: [{ id: `${"a".repeat(16)}.1.0.${"b".repeat(32)}`, ref: `agent-session-audio:${"0".repeat(32)}`, original_name: "HIDDEN-tone.m4a" }], parts: [
      { kind: "text", id: "a1", text: "HIDDEN reasoning", presentation: "summary" },
      { kind: "text", id: "a1", text: "Visible answer" },
      { kind: "tool_call", id: "a1", call_id: "c1", name: "HIDDEN-tool", input_summary: "HIDDEN input", owner_input_summary: "HIDDEN owner" }] },
    { id: "a2", role: "assistant", text: "HIDDEN reasoning only", parts: [{ kind: "text", id: "a2", text: "HIDDEN reasoning only", presentation: "summary" }] },
    { id: "a3", role: "assistant", text: "HIDDEN unclassified text" },
    tool("t1"),
    { id: "u2", role: "user", author: "person", text: "", parts: [{ kind: "tool_result", id: "u2", call_id: "c1", summary: "HIDDEN result" }] },
    { id: "g1", role: "goal", text: "HIDDEN goal" },
    { id: "n1", role: "notice", text: "HIDDEN plain notice", row_class: "notice" },
    { id: "n2", role: "user", author: "person", text: "<!-- agent-notice:v1 kind=mailbox.wake source=fixture -->\n\nHIDDEN notice" },
    { id: "r1", role: "user", author: "person", text: "HIDDEN command", row_class: "runtime_command" },
    { id: "s1", role: "user", author: "person", text: "HIDDEN shell", row_class: "shell_command", shell_command: { phase: "input", command: "HIDDEN shell" } },
    { id: "c1", role: "user", author: "person", text: "HIDDEN compaction", row_class: "compaction", compaction: { summary_truncated: false } },
  ]);
  const listed = await f.list();
  const read = await f.messages();
  assert.deepEqual(read.messages, [
    { id: "u1", role: "user", text: "Look", timestamp: "2030-01-01T00:00:00Z" },
    { id: "a1", role: "assistant", text: "Visible answer" },
  ]);
  const stream = await f.follow();
  await until(() => stream.received().includes("Visible answer"), "the snapshot arrives");
  assert.doesNotMatch(JSON.stringify([listed, read]) + stream.received(), /HIDDEN/);
});

test("authorship limits a history grant in messages and stream updates", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  const stream = await f.follow();
  await until(() => stream.received().includes("Question"), "the first snapshot arrives");
  const parts = [
    { kind: "text", author: "person", text: "First line" },
    { kind: "text", author: "added", text: "HIDDEN untagged context" },
    { kind: "text", author: "unknown", text: "HIDDEN uncertain" },
    { kind: "text", author: "future", text: "HIDDEN unrecognized" },
    { kind: "text", text: "HIDDEN missing author" },
    { kind: "text", author: "person", text: "<system-reminder>HIDDEN tagged</system-reminder>" },
    { kind: "text", author: "person", text: "Second line" },
  ];
  f.conversations.set("history-granted", [
    { id: "person", role: "user", author: "person", text: "Typed prompt" },
    { id: "older", role: "user", text: "HIDDEN older daemon" },
    ...["added", "unknown", "future", "mixed"].map(author => ({
      id: author, role: "user", author, text: `HIDDEN ${author} without parts`,
    })),
    { id: "parts", role: "user", author: "mixed", text: parts.map(part => part.text).join("\n"), parts },
  ]);
  f.notify();
  assert.deepEqual((await f.messages()).messages, [
    { id: "person", role: "user", text: "Typed prompt" },
    { id: "parts", role: "user", text: "First line\nSecond line" },
  ]);
  await until(() => stream.received().includes("Second line"), "the mixed row update arrives");
  assert.match(stream.received(), /Typed prompt/);
  assert.match(stream.received(), /First line\\nSecond line/);
  assert.doesNotMatch(stream.received(), /HIDDEN/);
});

test("authorship leaves owner, root and global history unchanged", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  const rows = [
    { id: "old", role: "user", text: "Older prompt" },
    { id: "added", role: "user", text: "Added context" },
    { id: "mixed", role: "user", text: "Prompt and context" },
  ];
  f.conversations.set("history-granted", [rows[0]!, { ...rows[1], author: "added" }, { ...rows[2], author: "mixed" }]);
  for (const id of ["owner", "root", "global"]) {
    const response = await f.call("/api/history/sessions/fixture/history-granted/messages?direction=latest", "GET", `${id}-fixture`);
    assert.equal(response.status, 200, id);
    assert.deepEqual((await response.json()).data.messages, rows, id);
  }
});

test("text a provider added to a user message is left out", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  const user = (id: string, ...blocks: string[]): Row => ({ id, role: "user", author: "person", text: blocks.join("\n"),
    parts: blocks.map(value => ({ kind: "text", id, author: "person", text: value })) });
  const paste = '<pasted_content id="p">\nLong prompt\n</pasted_content id="p">';
  f.conversations.set("history-granted", [
    user("typed", "First <b>line</b>\n<https://example.test>"),
    // The accepted cost: a prompt with its own markup line cannot be told from added text.
    user("own-markup", "HIDDEN own prompt\n<div>typed by a person</div>"),
    user("mixed", "Typed", "<system-reminder>\nHIDDEN reminder\n</system-reminder>"),
    user("unknown", "Typed too", "<some_new_context>\nHIDDEN context\n</some_new_context>"),
    user("image", '<image name="HIDDEN">', "Typed with image"),
    user("only", "<user_instructions>\nHIDDEN instructions\n</user_instructions>"),
    user("agents", "# AGENTS.md instructions for HIDDEN\n\n<INSTRUCTIONS>\nHIDDEN\n</INSTRUCTIONS>"),
    user("inside", "Typed and\n<system-reminder>HIDDEN joined</system-reminder>"),
    user("both", '<image name="HIDDEN">', "Typed and\n<system-reminder>HIDDEN joined</system-reminder>"),
    user("pasted-notice", '<pasted_content id="n">\n<!-- agent-notice:v1 kind=mailbox.wake source=fixture -->\n\nHIDDEN notice\n</pasted_content id="n">'),
    user("same-block", "Typed and\n<some_new_context>\nHIDDEN in the typed block\n</some_new_context>"),
    user("same-block-kept", "Typed separately", "More\n  <some_new_context>HIDDEN in one of two blocks</some_new_context>"),
    { id: "no-parts", role: "user", author: "person", text: "Typed\n<system-reminder>\nHIDDEN without parts\n</system-reminder>" },
    { id: "cut", role: "user", author: "person", text: "Typed\n<task-notification>HIDDEN beyond the part budget", parts: [{ kind: "text", id: "cut", author: "person", text: "Typed" }] },
    { id: "unknown-no-parts", role: "user", author: "person", text: "Typed\n<some_new_context>\nHIDDEN unknown\n</some_new_context>" },
    { id: "unknown-cut", role: "user", author: "person", text: "Typed\n<some_new_context>HIDDEN unknown", parts: [{ kind: "text", id: "unknown-cut", author: "person", text: "Typed" }] },
    { id: "after-paste", role: "user", author: "person", text: `${paste}\n<some_new_context>HIDDEN after a paste</some_new_context>` },
    { id: "open-paste", role: "user", author: "person", text: '<pasted_content id="q">\nHIDDEN unclear paste\n</pasted_content id="other">' },
    { id: "known-in-paste", role: "user", author: "person", text: '<pasted_content id="k">\n<system-reminder>HIDDEN in a paste</system-reminder>\n</pasted_content id="k">' },
    { id: "plain-no-parts", role: "user", author: "person", text: "Is 1 <2 true?\nSee <b>this</b> line" },
    { id: "paste-no-parts", role: "user", author: "person", text: `Before\n<pasted_content id="p">\n<div>pasted markup</div>\n</pasted_content id="p">` },
    { id: "slash", role: "user", author: "person", text: "/goal ship it", parts: [{ kind: "text", id: "slash", author: "person",
      text: "<command-name>/goal</command-name>\n<command-args>ship it</command-args>" }] },
    user("paste", paste),
  ]);
  assert.deepEqual((await f.messages()).messages.map(row => [row.id, row.text]), [
    ["typed", "First <b>line</b>\n<https://example.test>"],
    ["mixed", "Typed"], ["unknown", "Typed too"], ["image", "Typed with image"],
    ["same-block-kept", "Typed separately"],
    ["plain-no-parts", "Is 1 <2 true?\nSee <b>this</b> line"],
    ["paste-no-parts", `Before\n<pasted_content id="p">\n<div>pasted markup</div>\n</pasted_content id="p">`],
    ["slash", "/goal ship it"], ["paste", paste],
  ]);
});

test("an upload path never reaches the reader, whatever stands around it", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  const path = "/state/HIDDEN dir/sessions/granted/attachments/HIDDEN name.pdf";
  const cases: [id: string, sent: string, shown: string | null][] = [
    ["apostrophe", `Summarise the '90s report '${path}'`, "Summarise the '90s report"],
    ["measure", `a 5 ' gap '${path}' here`, "a 5 ' gap  here"],
    ["non-ascii", `Résumé' of '${path}'`, "Résumé' of"],
    ["after-letter", `see'${path}'`, "see"],
    ["two", `It's '${path}' and '${path}', isn't it?`, "It's  and , isn't it?"],
    ["quote-in-name", `Read '/state/sessions/granted/attachments/HIDDEN'\\''s name.pdf' now`, "Read  now"],
    ["double", `the '90s "${path}" report`, "the '90s  report"],
    ["at-root", `Read '/sessions/granted/attachments/HIDDEN.pdf'`, "Read"],
    // Without a closing quote nothing shows where the name ends, so the rest of the line goes.
    ["unclosed", `Read '${path}\nand answer`, "Read '\nand answer"],
    ["open-apostrophe", "Read '/state/sessions/granted/attachments/it's HIDDEN.pdf' now", "Read '"],
    ["bare", `Read ${path} now\nand answer`, "Read \nand answer"],
    ["image-source", `[Image #1] Describe it\n[Image: source: ${path}]`, "[Image #1] Describe it"],
    ["quoted-text", `He said 'yes', "no" and 'don't know'`, `He said 'yes', "no" and 'don't know'`],
    ["only-path", `'${path}'`, null],
    ["other-path", "Compare '/workspace/a.txt' and/or '/workspace/sessions/b.txt'", "Compare '/workspace/a.txt' and/or '/workspace/sessions/b.txt'"],
  ];
  f.conversations.set("history-granted", cases.map(([id, sent]) => text(id, "user", sent)));
  const read = await f.messages();
  assert.deepEqual(read.messages.map(row => [row.id, row.text]),
    cases.flatMap(([id, , shown]) => shown === null ? [] : [[id, shown]]));
  const stream = await f.follow();
  await until(() => stream.received().includes("and answer"), "the snapshot arrives");
  assert.doesNotMatch(JSON.stringify(read) + stream.received(), /HIDDEN/);
});

// The daemon keeps 65,535 characters of a longer text and adds "…" (agent-session 1.47).
const cutAfter = (end: string, start = "") => `${start}${"x".repeat(64 * 1024 - 2 - [...start].length - end.length)}\n${end}…`;
const CUT_DIRECTORY = "/HIDDEN state/sessions/HIDDEN-id/attachments/";
const CUT_PATHS = ["/", "/HIDDEN", "/HIDDEN state", "/HIDDEN state/sess", "/HIDDEN state/sessions/", "/HIDDEN state/sessions/HIDDEN-id",
  "/HIDDEN state/sessions/HIDDEN-id/attach", CUT_DIRECTORY.slice(0, -1), CUT_DIRECTORY, `${CUT_DIRECTORY}HIDDEN na`];

// A text part can end anywhere in the upload, with no ellipsis or truncation flag.
const mixedRow = (id: string, ...parts: string[]): Row => ({
  id, role: "user", author: "mixed", text: "HIDDEN joined prompt",
  parts: parts.map(text => ({ kind: "text", author: "person", text })),
});
const mixedCut = mixedRow("cut", "Read '/HIDDEN state/sess", "Then compare input/output and explain.");

const barePrefixes = ["Read `", "Read (", "file=", "path:", "\u770b", "\u8bf7\u8bfb\u3002", "\uff08", "file:", "_", "-", ">", "["];
const slashProse = "input/output and/or 1/2 a / b ./src/a.ts ../src/a https://host.example/a/b (https://host.example/x) \u8f38\u5165/\u8f38\u51fa";
const bareCuts = [
  ...barePrefixes.map((prefix, n) => mixedRow(`bare-${n}`, prefix + (prefix === "file:" ? "///" : "/") + "HIDDEN state/sess", "Next")),
  mixedRow("paren", "(/", "Next"),
  mixedRow("letter", "\u770b/", "Next"),
  mixedRow("slash-prose", slashProse),
];

test("mixed messages hide upload prefixes at each person part boundary", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  const prose = "Compare '/workspace/a.txt' and/or '/workspace/b.txt' using a / b.";
  f.conversations.set("history-granted", [
    ...CUT_PATHS.map((path, n) => mixedRow(`quoted-${n}`, `Read '${path}`)),
    mixedCut,
    ...bareCuts,
    mixedRow("quote-in-directory", `Read '/HIDDEN"/sessions/granted/attachments/file.pdf' now`),
    mixedRow("notice", `<pasted_content id="n">\n<!-- agent-notice:v1 kind=mailbox.wake source=fixture -->\n\nHIDDEN notice '/HIDDEN\n</pasted_content id="n">`),
    mixedRow("adjacent", "Read '/workspace/a.txt''/HIDDEN"),
    mixedRow("escape", "Read '/HIDDEN'"),
    mixedRow("space", "Read '/HIDDEN /dir/sessions/granted/attachments/file.pdf' now"),
    mixedRow("double", 'Look "/HIDDEN dir'),
    mixedRow("bare", "Read /HIDDEN state/sess"),
    mixedRow("image", "Look [Image: source: /HIDDEN state"),
    mixedRow("complete", `Read '${CUT_DIRECTORY}HIDDEN.pdf' now`, prose),
  ]);
  assert.deepEqual((await f.messages()).messages.map(row => [row.id, row.text]), [
    ...CUT_PATHS.map((_, n) => [`quoted-${n}`, "Read"]),
    ["cut", "Read\nThen compare input/output and explain."],
    ...barePrefixes.map((prefix, n) => [`bare-${n}`, `${prefix}\nNext`]),
    ["paren", "(\nNext"], ["letter", "\u770b\nNext"], ["slash-prose", slashProse],
    ["quote-in-directory", "Read  now"],
    ["adjacent", "Read '/workspace/a.txt'"],
    ["escape", "Read"], ["space", "Read  now"],
    ["double", "Look"], ["bare", "Read"], ["image", "Look"],
    ["complete", `Read  now\n${prose}`],
  ]);
});

test("mixed history handles repeated path starts without rescanning a 64 KiB part", () => {
  const bare = "/a ".repeat(21844) + "\nend";
  const quoted = "'\\''/".repeat(13106) + " end'x";
  const messages = [mixedRow("bare", bare), mixedRow("quoted", quoted)];
  // Count CPU time on the edge thread so other test workers cannot exhaust the budget.
  const start = process.threadCpuUsage();
  const page = projectHistoryTextDaemonData({ messages });
  const { user, system } = process.threadCpuUsage(start);
  assert.deepEqual(page?.messages, [{ id: "bare", role: "user", text: bare }, { id: "quoted", role: "user", text: quoted }]);
  assert.ok(user + system < 500_000, `two parts used ${(user + system) / 1000} ms of CPU time`);
});

test("a mixed stream snapshot hides a cut upload before the next person part", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  f.conversations.set("history-granted", [mixedCut, ...bareCuts]);
  const stream = await f.follow();
  await until(() => stream.received().includes("Then compare"), "the mixed snapshot arrives");
  assert.doesNotMatch(stream.received(), /HIDDEN/);
  assert.ok(stream.received().includes(JSON.stringify("Read\nThen compare input/output and explain.")));
  for (const prefix of [...barePrefixes, "(", "\u770b"]) {
    assert.ok(stream.received().includes(JSON.stringify(`${prefix}\nNext`)), prefix);
  }
  assert.ok(stream.received().includes(JSON.stringify(slashProse)));
});

test("an upload path cut by the daemon's text limit does not show its directory", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  const cases: [id: string, sent: string, shown: string][] = [
    ...CUT_PATHS.map((path, n): [string, string, string] => [`quoted-${n}`, cutAfter(`Read '${path}`), "Read '"]),
    // The daemon counts an emoji as one character.
    ["emoji", cutAfter("Read '/HIDDEN state/sess", "😀"), "Read '"],
    ["bare", cutAfter("Read /HIDDEN state/sess"), "Read"],
    ["image-source", cutAfter("Look [Image: source: /HIDDEN state/sess"), "Look"],
    // A cut text keeps what cannot belong to the cut path.
    ["no-path", cutAfter("No path here"), "No path here…"],
    ["far-from-cut", cutAfter(`src/a.ts ${"y".repeat(4096)}`), `src/a.ts ${"y".repeat(4096)}…`],
    // These were not cut.
    ["short", "Compare '/workspace/a…", "Compare '/workspace/a…"],
    ["at-limit", cutAfter("Compare '/workspace/a").replace("…", "b"), "Compare '/workspace/ab"],
  ];
  f.conversations.set("history-granted", cases.map(([id, sent]) => ({ id, role: "user", author: "person", text: sent })));
  assert.deepEqual((await f.messages()).messages.map(row => [row.id, (row.text as string).split("\n").at(-1)]),
    cases.map(([id, , shown]) => [id, shown]));
});

test("a cut assistant reply with an emoji reaches the reader", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  const cut = cutAfter("Last line", "😀");
  f.conversations.set("history-granted", [text("reply", "assistant", cut), { ...text("over", "assistant", `${cut}x`), text: "Short" }]);
  assert.deepEqual((await f.messages()).messages.map(row => [row.id, row.text]), [["reply", cut]]);
});

test("the event stream does not show the directory of a cut upload path", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  // A snapshot holds at most 60 KiB, so a text at the limit fits only after its complete uploads are removed.
  const uploads = `'${CUT_DIRECTORY}${"n".repeat(200)}.pdf' `.repeat(250);
  f.conversations.set("history-granted", [...CUT_PATHS.map((path, n) => ({ id: `cut-${n}`, role: "user", author: "person", text: cutAfter(`Read '${path}`, uploads) })),
    text("last", "assistant", "Last reply")]);
  const stream = await f.follow();
  await until(() => stream.received().includes("Last reply"), "the snapshot arrives");
  assert.deepEqual([...stream.received().matchAll(/x\\n(Read [^"]*)"/g)].map(match => match[1]), CUT_PATHS.map(() => "Read '"));
  assert.doesNotMatch(stream.received(), /HIDDEN/);
});

test("the text limit is fixed, applies after filtering and cannot be paged past", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  const tools = (count: number, name: string) => Array.from({ length: count }, (_, n) => tool(`${name}-${n}`));
  const reply = text("reply", "assistant", "Last reply");
  f.conversations.set("history-granted", [text("ask", "user", "Ask"), ...tools(60, "before"), reply, ...tools(130, "after")]);
  assert.deepEqual((await f.messages()).messages.map(row => row.id), ["ask", "reply"], "tool rows do not hide the last reply");
  f.conversations.set("history-granted", [reply, ...tools(300, "beyond")]);
  assert.deepEqual((await f.messages()).messages, [], "the server looks back at most three pages");

  f.conversations.set("history-granted", Array.from({ length: 180 }, (_, n) => text(`m${n}`, "user", `Message ${n}`)));
  const latest = await f.messages();
  assert.deepEqual(latest.messages.map(row => row.id), Array.from({ length: 50 }, (_, n) => `m${n + 130}`));
  assert.deepEqual(Object.keys(latest), ["messages"], "no message cursor is offered");
  assert.equal((await f.messages("?limit=5&direction=latest")).messages.length, 5);
  for (const query of ["?cursor=130&direction=older", "?direction=older", "?direction=latest&cursor=1", "?cursor=1"]) {
    assert.equal((await f.call(`/api/history/sessions/fixture/history-granted/messages${query}`)).status, 400, query);
  }
});

const removals: Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => void, number]> = [
  ["ungrant", f => f.command("ungrant"), 404],
  ["a grant without the opt-in", f => f.command("grant"), 404],
  ["revoke", f => f.command("revoke"), 401],
  ["a change of owner", f => {
    f.access.revokeSession("owner", "fixture", "granted", "granted-inc");
    f.claim("other-owner", "granted", "thread-granted");
  }, 404],
  ["a replacement session", f => f.claim("owner", "replacement", "thread-granted"), 404],
];
for (const [name, remove, status] of removals) {
  test(`${name} ends history access at once and closes an idle open stream`, async t => {
    const f = await fixture(t);
    f.allow();
    await f.list();
    const stream = await f.follow();
    // The daemon's sync event causes one more read. After it, only the 30 s reconcile poll is due.
    await until(() => f.calls.filter(call => call.includes("/history-granted/messages")).length === 2, "the stream is idle");
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.match(stream.received(), /Answer/);
    remove(f);
    assert.equal((await f.call("/api/history/sessions/fixture/history-granted/messages")).status, status);
    f.conversations.get("history-granted")!.push(text("late", "assistant", "HIDDEN after removal"));
    const removed = Date.now();
    await until(stream.closed, "the open stream ends", 3000);
    assert.ok(Date.now() - removed < 3000);
    assert.doesNotMatch(stream.received(), /HIDDEN/);
  });
}

for (const restartedAs of [undefined, "replacement-restarted"]) {
  test(`a replacement session that clears${restartedAs ? " and restarts" : ""} does not give the earlier reader its history back`, async t => {
    const f = await fixture(t);
    f.allow();
    await f.list();
    const status = async () => (await f.call("/api/history/sessions/fixture/history-granted/messages")).status;
    assert.equal(await status(), 200);
    f.claim("owner", "replacement", "thread-granted");
    assert.equal(await status(), 404);
    f.conversations.get("history-granted")!.push(text("late", "assistant", "HIDDEN replacement text"));
    f.sessions.push({ id: "replacement", agent: "claude", status: "running", ...clearedSession({
      provider: "claude", incarnation: "replacement-inc", first: "thread-granted", clears: 1, ...(restartedAs ? { restartedAs } : {}) }) });
    assert.equal((await f.call("/api/sessions?machines=fixture", "GET", "owner-fixture")).status, 200);
    assert.equal(f.access.sessionGrant("fixture", "replacement")?.providerSessionId, "thread-granted-cleared-1");
    assert.equal(await status(), 404);
    // The owner can still opt in again.
    f.allow();
    assert.equal(await status(), 200);
  });
}

const maintenance: Array<[string, (f: Awaited<ReturnType<typeof fixture>>, checkOnly: boolean) => Promise<unknown>]> = [
  ["repaired to its next conversation", (f, checkOnly) => importOwner(f.config, "owner", { machine: "fixture", sessionId: "replacement",
    expectedOldIncarnation: "replacement-inc", expectedCurrentIncarnation: "replacement-restarted",
    expectedCurrentProviderSessionId: "thread-granted-cleared-1", checkOnly })],
  ["claimed again on its next conversation", (f, checkOnly) => claimSessionOwner(f.config, "owner", { machine: "fixture",
    sessionId: "replacement", expectedIncarnation: "replacement-restarted", checkOnly })],
  ["revoked", (f, checkOnly) => revokeSessionOwner(f.config, "owner", { machine: "fixture", sessionId: "replacement",
    expectedIncarnation: "replacement-inc", checkOnly })],
];
for (const [name, run] of maintenance) {
  test(`a replacement session ${name} does not give the earlier reader its history back`, async t => {
    const f = await fixture(t);
    f.allow();
    await f.list();
    const status = async () => (await f.call("/api/history/sessions/fixture/history-granted/messages")).status;
    const history = () => f.access.managedGrants(READER).map(grant => grant.history);
    assert.equal(await status(), 200);
    f.claim("owner", "replacement", "thread-granted");
    assert.equal(await status(), 404);
    f.sessions.push({ id: "replacement", agent: "claude", status: "running", ...clearedSession({
      provider: "claude", incarnation: "replacement-inc", first: "thread-granted", clears: 1, restartedAs: "replacement-restarted" }) });
    const before = f.access.sessionGrant("fixture", "replacement");
    await run(f, true);
    assert.deepEqual(f.access.sessionGrant("fixture", "replacement"), before);
    assert.deepEqual(history(), [true], "a check changes nothing");
    await run(f, false);
    assert.notDeepEqual(f.access.sessionGrant("fixture", "replacement"), before);
    assert.equal(await status(), 404);
  });
}

test("an update right after the grant is removed is not sent", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  const stream = await f.follow();
  await until(() => f.calls.filter(call => call.includes("/history-granted/messages")).length === 2, "the stream is idle");
  f.conversations.get("history-granted")!.push(text("late", "assistant", "HIDDEN update"));
  f.command("ungrant");
  f.notify();
  await until(stream.closed, "the open stream ends", 3000);
  assert.match(stream.received(), /Answer/);
  assert.doesNotMatch(stream.received(), /HIDDEN/);
});

test("content already being read when the grant is removed is never delivered", async t => {
  const f = await fixture(t);
  f.allow();
  await f.list();
  const stream = await f.follow();
  await until(() => stream.received().includes("Answer"), "the first snapshot arrives");
  let release = () => {};
  f.hold(new Promise(resolve => { release = resolve; }));
  const reads = () => f.calls.filter(call => call.includes("/history-granted/messages")).length;
  const before = reads();
  f.conversations.get("history-granted")!.push(text("late", "assistant", "HIDDEN in flight"));
  const request = f.call("/api/history/sessions/fixture/history-granted/messages");
  f.notify();
  await until(() => reads() === before + 2, "both reads are in flight");
  f.command("ungrant");
  release();
  const response = await request;
  assert.equal(response.status, 404);
  assert.doesNotMatch(await response.text(), /HIDDEN/);
  await until(stream.closed, "the open stream ends", 3000);
  assert.doesNotMatch(stream.received(), /HIDDEN/);
});

test("history reading adds no other access, ownership or log content", async t => {
  const f = await fixture(t);
  f.allow();
  const written: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    t.mock.method(stream, "write", ((chunk: string | Uint8Array, ...rest: never[]) => { written.push(String(chunk)); return write(chunk, ...rest); }) as typeof stream.write);
  }
  f.conversations.set("history-granted", [text("u1", "user", "UNLOGGED question")]);
  await f.list();
  assert.equal((await f.messages()).messages.length, 1);
  assert.doesNotMatch(written.join(""), /UNLOGGED/);
  const history = "/api/history/sessions/fixture/history-granted";
  for (const route of ["star", "resume"]) assert.equal((await f.call(`${history}/${route}`, "POST")).status, 403, route);
  const image = `${"a".repeat(16)}.0.0.${"b".repeat(32)}`;
  for (const route of [`images/${image}`, `remote-image/${image}`]) assert.equal((await f.call(`${history}/${route}`)).status, 404, route);
  for (const route of ["send", "archive", "attach-ticket"]) assert.equal((await f.call(`/api/sessions/fixture/granted/${route}`, "POST")).status, 403, route);
  assert.equal(f.access.historyGrant("fixture", "history-granted")?.principalId, "owner");
  assert.equal(f.access.ownsProvider("owner", "fixture", "claude", "thread-granted"), true);
  assert.equal(f.access.ownsHistory(READER, "fixture", "history-granted"), false);
  const owner = await f.call("/api/history/sessions?machine=fixture&q=anything", "GET", "owner-fixture");
  assert.match(await owner.text(), /HIDDEN title/, "the owner keeps the full history");
});

test("only a read grant can opt in, and each grant sets the whole scope", async t => {
  const f = await fixture(t);
  assert.throws(() => runTestCredential(["grant", "--db", f.path, "--principal", "sender-fixture", "--machine", "fixture",
    "--session", "granted", "--history"]), /invalid arguments/);
  assert.throws(() => f.command("ungrant", "--history"), /invalid arguments/);
  f.allow();
  assert.equal(f.access.managedGrants(READER)[0]?.history, true);
  f.command("grant");
  assert.equal(f.access.managedGrants(READER)[0]?.history, false);
  const store = new TestCredentialStore(f.path);
  t.after(() => store.close());
  assert.deepEqual(store.audit(READER).map(row => row.action), ["create", "grant-history", "grant"]);
});

test("grants stored before the opt-in existed stay without history", t => {
  const dir = mkdtempSync(join(tmpdir(), "console-read-grant-migration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "access.sqlite");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE read_grant (principal_id TEXT NOT NULL, machine TEXT NOT NULL, session_id TEXT NOT NULL,
    owner_principal_id TEXT NOT NULL, granted_at TEXT NOT NULL, PRIMARY KEY (principal_id, machine, session_id)) STRICT;
    INSERT INTO read_grant VALUES ('${READER}', 'fixture', 'granted', 'owner', '2030-01-01T00:00:00Z');`);
  old.close();
  for (let open = 0; open < 2; open++) {
    const access = new AccessStore(path);
    assert.deepEqual(access.managedGrants(), [{ principal_id: READER, machine: "fixture", session_id: "granted",
      owner_principal_id: "owner", granted_at: "2030-01-01T00:00:00Z", history: false }]);
    access.close();
  }
});
