import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runTestCredential } from "../scripts/test-credential.ts";
import { AccessStore } from "../src/accessStore.ts";
import { BOARD_RECORD_SCHEMA, BOARD_SNAPSHOT_SCHEMA, type BoardRecord } from "../src/board/record.ts";
import { BoardStore } from "../src/board/store.ts";
import { loadConfig } from "../src/config.ts";
import { createEdgeExtensionRegistry, type EdgeExtension, type EdgeManagedSessionAccessContext } from "../src/extensions.ts";
import { createEdgeServer } from "../src/server.ts";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { listenOnLoopback } from "./support.ts";
import { SESSION_LIST_REVISION_HEADER } from "@agent-console/shared/api";

const READER = "tester-reader";
const NOW = Date.parse("2030-01-02T00:00:00Z");
const CREATED = "2030-01-01T00:00:00Z";
type Row = Record<string, unknown> & { id: string };

/** A running session. With a later `runtime_started_at`, core lets the owner's record follow a new incarnation. */
const session = (id: string, overrides: Record<string, unknown> = {}): Row => ({ id, agent: "claude", status: "running",
  session_incarnation: `${id}-inc`, created_at: CREATED, runtime_started_at: CREATED, provider_resume: { provider: "claude", session_id: `thread-${id}` }, ...overrides });

/** Marks every free-text value of `detailed()`, so one search shows whether any of it left the edge. */
const PRIVATE = "synthetic-private-text";
/** A row with conversation text, a title, locations and error detail in every place a session can hold them. */
const detailed = (id: string) => session(id, {
  mode: "tmux", title: `${PRIVATE} title`, title_mode: "auto", title_revision: 3, cwd: `/workspace/${PRIVATE}`, repo_name: PRIVATE,
  workspace: "example", tmux_session: PRIVATE, attach_command: `attach ${PRIVATE}`, updated_at: "2030-01-01T05:00:00Z",
  last_terminal_activity_at: "2030-01-01T05:00:00Z", role: "coordinator", model: "example-model", resumable: true,
  last_prompt: { text: `${PRIVATE} prompt`, truncated: false, submitted_at: "2030-01-01T04:00:00Z" }, last_prompt_state: "current",
  last_prompt_continuity: "synthetic-continuity", last_message: { role: "assistant", text: `${PRIVATE} message` },
  lineage: { schema_version: "agent-session.session-lineage.v2", opener: null, parent: null, parent_revision: 0, starter: { kind: "user", via: "cli" } },
  turn_state: { schema_version: "agent-session.turn-state.v1", phase: "waiting", phase_changed_at: "2030-01-01T05:00:00Z", revision: 4,
    source: { kind: "provider_hook", provider: "claude", confidence: "authoritative" }, diagnostic: { reason: "provider_projection_unavailable" },
    last_turn: { provider_turn_id: PRIVATE, completed_at: "2030-01-01T05:00:00Z", outcome: "failed", provider_failure_kind: "authentication" } },
  startup: { schema_version: "agent-session.startup.v1", state: "failed", stage: "tmux", started_at: CREATED, occurred_at: CREATED,
    failure_code: "terminal-runtime-create-failed", message: "The terminal runtime could not be created.", retry_safe: true },
});
/** Everything a list-only reader may see of `detailed()`. A new row field stays out until it is added here and in the edge. */
const listOnly = (id: string) => ({
  machine: "fixture", id, created_at: CREATED, session_incarnation: `${id}-inc`, agent: "claude", status: "running",
  last_terminal_activity_at: "2030-01-01T05:00:00Z", activity_observed_at: "2030-01-02T00:00:00Z",
  turn_state: { phase: "waiting", last_turn: { outcome: "failed" } }, startup: { state: "failed" },
});

async function fixture(t: TestContext, options: { withoutHook?: boolean; decorateSessions?: EdgeExtension["decorateSessions"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "console-managed-access-"));
  const path = join(dir, "access.sqlite");
  const boardPath = join(dir, "board.sqlite");
  const credentials = new TestCredentialStore(path);
  let token = "";
  credentials.issue(READER, value => { token = value; });
  let globalToken = "";
  credentials.issue("tester-other", () => {});
  credentials.issue("tester-global", value => { globalToken = value; });
  /** The live rows of each machine. `idle` is configured as inactive. */
  const rows: Record<string, Row[]> = { fixture: [session("shared"), session("private")], second: [], idle: [] };
  /** Sessions with a stashed saved draft. */
  const drafts: string[] = [];
  const daemonCalls: string[] = [];
  const daemon = createServer((req, res) => {
    const machine = req.headers.authorization!.replace("Bearer daemon-", "");
    const url = new URL(req.url!, "http://daemon");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: rows[machine],
        observed_at: "2030-01-02T00:00:00Z", capabilities: { last_message: true } } }));
      return;
    }
    daemonCalls.push(`${machine} ${req.method} ${url.pathname}`);
    if (url.pathname === "/history/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: rows[machine]!.map(row => ({ id: `history-${row.id}`, provider: "claude",
        provider_session_id: `thread-${row.id}`, cwd: "/workspace", created_at: CREATED, updated_at: CREATED, resumable: true })) } }));
      return;
    }
    if (url.pathname === "/board/v1") {
      res.end(JSON.stringify({ ok: true, data: { machine, board: { machine, schema_version: BOARD_SNAPSHOT_SCHEMA, record_schema: BOARD_RECORD_SCHEMA,
        skipped_count: 0, records: machine !== "fixture" ? [] : drafts.map(id => ({ machine, session_id: id, created_at: CREATED, stale_draft: {
          event: "stale_draft_stashed", draft_id: "draft-1", saved_at: CREATED, session_id: id, bytes: 5, cleared: true } })) } } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, data: url.pathname.endsWith("/messages") ? { messages: [] } : { text: "synthetic screen" } }));
  });
  const url = (await listenOnLoopback(daemon)).base;

  const board = new BoardStore(boardPath);
  board.applySnapshot("fixture", ["shared", "private"].map(id => ({ machine: "fixture", session_id: id, session_incarnation: `${id}-inc`,
    messaging_supported: true, repo_name: "example", cwd: "/workspace", provider: "claude", agent_profile: null, title: id, title_state: null,
    turn_state: null, state: "live", runtime_status: "running", created_at: CREATED, updated_at: CREATED, closed_at: null,
    close_reason: null, summary: null }) as unknown as BoardRecord), true, NOW - 10_000);
  board.close();

  const config = loadConfig({
    AGENT_CONSOLE_STATE_DB: path, AGENT_CONSOLE_BOARD_DB: boardPath, AGENT_CONSOLE_INSECURE_COOKIE: "1",
    AGENT_CONSOLE_MACHINES: JSON.stringify([
      { name: "fixture", url, token: "daemon-fixture" },
      { name: "second", url, token: "daemon-second" },
      { name: "idle", url, token: "daemon-idle", active: false },
    ]),
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([
      { id: "root", token: "root-fixture", machines: [], permissions: [] },
      { id: "owner", token: "owner-fixture", machines: ["fixture", "second", "idle"], permissions: [] },
      { id: "narrow-owner", token: "narrow-owner-fixture", machines: ["second"], permissions: [] },
      { id: READER, managedCredential: true, machines: ["fixture", "idle"], permissions: [] },
      { id: "tester-other", managedCredential: true, machines: ["fixture"], permissions: [] },
      { id: "tester-global", managedCredential: true, globalRead: true, machines: ["fixture"], permissions: [] },
    ]),
  });
  const access = new AccessStore(path);
  const claim = (principalId: string, sessionId: string, machine = "fixture") => access.claimSession({ principalId, machine, sessionId,
    incarnation: `${sessionId}-inc`, provider: "claude", providerSessionId: `thread-${sessionId}`, runtimeStartedAt: CREATED });
  claim("owner", "shared");
  claim("owner", "private");

  const asked: EdgeManagedSessionAccessContext[] = [];
  let answer: (ctx: EdgeManagedSessionAccessContext) => unknown = () => false;
  const extension: EdgeExtension = { id: "directory", ...(options.decorateSessions ? { decorateSessions: options.decorateSessions } : {}), ...(options.withoutHook ? {} : {
    managedSessionAccess(ctx: EdgeManagedSessionAccessContext) { asked.push(ctx); return answer(ctx) as boolean; },
  }) };
  const edge = createEdgeServer(config, { extensions: [extension], board: { autoStart: false, now: () => NOW } });
  const { base } = await listenOnLoopback(edge);
  t.after(async () => {
    for (const server of [edge, daemon]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    access.close(); credentials.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (endpoint: string, method = "GET", principal = READER) => fetch(base + endpoint, { method, signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${{ [READER]: token, "tester-global": globalToken }[principal] ?? `${principal}-fixture`}`, "x-console-expected-principal": principal,
      ...(method === "GET" ? {} : { "content-type": "application/json" }) }, ...(method === "GET" ? {} : { body: "{}" }) });
  const status = async (endpoint: string, method = "GET", principal = READER) => {
    const response = await call(endpoint, method, principal);
    await response.arrayBuffer();
    return response.status;
  };
  const list = async (principal = READER) => {
    const response = await call("/api/sessions", "GET", principal);
    assert.equal(response.status, 200);
    return (await response.json() as { data: { sessions: Row[] } }).data.sessions.map(row => row.id).sort();
  };
  /** The whole list answer: its parsed rows and its exact text. */
  const listed = async (principal = READER) => {
    const text = await (await call("/api/sessions", "GET", principal)).text();
    return { text, rows: (JSON.parse(text) as { data: { sessions: Row[] } }).data.sessions };
  };
  const buffer = (id: string, machine = "fixture", principal = READER) => status(`/api/sessions/${machine}/${id}/buffer`, "GET", principal);
  return { base, token: () => token, path, access, rows, drafts, daemonCalls, asked, claim, call, status, list, listed, buffer,
    answer(next: typeof answer) { answer = next; },
    /** Allows exactly the listed identities, as a distribution that follows live sessions would. */
    allow(...targets: Array<[id: string, incarnation: string, createdAt: string]>) {
      answer = ({ target }) => targets.some(([id, incarnation, createdAt]) => target.machine === "fixture" && target.sessionId === id
        && target.sessionIncarnation === incarnation && target.sessionCreatedAt === createdAt);
    } };
}

test("a reader reaches a session only while the extension allows it, without a stored grant", async t => {
  const f = await fixture(t);
  f.allow(["shared", "shared-inc", CREATED]);
  assert.deepEqual(await f.list(), ["shared"]);
  for (const route of ["buffer", "glance", "drafts"]) {
    assert.equal(await f.status(`/api/sessions/fixture/shared/${route}`), 200, route);
    assert.equal(await f.status(`/api/sessions/fixture/private/${route}`), 404, route);
  }
  assert.deepEqual(f.asked[0], { principalId: READER, access: "read", target: { machine: "fixture", sessionId: "shared",
    sessionIncarnation: "shared-inc", sessionCreatedAt: CREATED } });
  assert.ok(f.asked.every(ctx => Object.isFrozen(ctx) && Object.isFrozen(ctx.target)));
  assert.deepEqual(f.access.managedGrants(), [], "an answer is never stored");
  assert.equal(f.access.ownsSession("owner", "fixture", "shared", "shared-inc"), true, "reading never moves ownership");

  f.answer(() => false);
  assert.deepEqual(await f.list(), []);
  assert.equal(await f.buffer("shared"), 404);
});

test("extension access follows one exact session identity and reaches a replacement without a grant", async t => {
  const f = await fixture(t);
  f.allow(["shared", "shared-inc", CREATED]);
  assert.deepEqual(await f.list(), ["shared"]);

  const restarted = session("shared", { session_incarnation: "next-inc", runtime_started_at: "2030-01-01T06:00:00Z" });
  for (const [incarnation, createdAt] of [["next-inc", CREATED], ["shared-inc", "2030-01-01T06:00:00Z"]] as const) {
    f.rows.fixture = [{ ...restarted, session_incarnation: incarnation, created_at: createdAt }];
    assert.deepEqual(await f.list(), [], `${incarnation} ${createdAt}`);
    assert.equal(await f.buffer("shared"), 404, `${incarnation} ${createdAt}`);
  }
  // Core alone would have accepted the new incarnation, so the refusals above came from the hook.
  f.rows.fixture = [restarted];
  f.allow(["shared", "next-inc", CREATED]);
  assert.deepEqual(await f.list(), ["shared"]);

  f.rows.fixture = [session("replacement")];
  f.claim("owner", "replacement");
  assert.deepEqual(await f.list(), [], "a replacement does not inherit access");
  f.allow(["replacement", "replacement-inc", CREATED]);
  assert.deepEqual(await f.list(), ["replacement"]);
  assert.equal(await f.buffer("replacement"), 200);
  assert.equal(await f.buffer("shared"), 404);
  assert.deepEqual(f.access.managedGrants(), []);
});

test("any answer other than true refuses without failing the list", async t => {
  const f = await fixture(t);
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", record);
  t.after(() => { process.off("unhandledRejection", record); });
  const answers: Array<[string, () => unknown]> = [
    ["false", () => false], ["undefined", () => undefined], ["1", () => 1], ["\"true\"", () => "true"],
    ["a resolved promise", () => Promise.resolve(true)],
    ["a rejected promise", () => Promise.reject(new Error("synthetic rejection"))],
    ["a throw", () => { throw new Error("synthetic failure"); }],
  ];
  for (const [name, answer] of answers) {
    f.asked.length = 0;
    f.answer(answer);
    assert.deepEqual(await f.list(), [], name);
    assert.equal(await f.buffer("shared"), 404, name);
    assert.ok(f.asked.length > 0, `${name}: the extension was asked`);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
  f.answer(() => true);
  assert.deepEqual(await f.list(), ["private", "shared"], "a strict true still allows");
});

test("core refuses an ineligible session before asking the extension", async t => {
  const f = await fixture(t);
  f.answer(() => true);
  const refused: Array<[machine: string, id: string]> = [
    ["fixture", "root-owned"], ["fixture", "tester-owned"], ["fixture", "unowned"], ["fixture", "unknown-owner"],
    ["fixture", "owner-without-machine"], ["fixture", "no-created-at"], ["fixture", "empty-created-at"], ["fixture", "empty-incarnation"],
    ["second", "outside-machines"], ["idle", "inactive-machine"],
  ];
  f.rows.fixture = [session("shared")];
  for (const [machine, id] of refused) f.rows[machine]!.push(session(id));
  const row = (id: string) => f.rows.fixture!.find(candidate => candidate.id === id)!;
  delete row("no-created-at").created_at;
  row("empty-created-at").created_at = "";
  row("empty-incarnation").session_incarnation = "";
  f.claim("root", "root-owned");
  f.claim("tester-other", "tester-owned");
  f.claim("retired-owner", "unknown-owner");
  f.claim("narrow-owner", "owner-without-machine");
  for (const id of ["no-created-at", "empty-created-at", "empty-incarnation"]) f.claim("owner", id);
  f.claim("owner", "outside-machines", "second");
  f.claim("owner", "inactive-machine", "idle");

  assert.deepEqual(await f.list(), ["shared"]);
  for (const [machine, id] of refused) assert.equal(await f.buffer(id, machine), 404, id);
  assert.deepEqual([...new Set(f.asked.map(ctx => ctx.target.sessionId))], ["shared"], "only the eligible session reaches the extension");
});

test("an ordinary principal and root never reach the extension", async t => {
  const f = await fixture(t);
  assert.equal(f.access.revokeSession("owner", "fixture", "private", "private-inc"), true);
  f.claim("narrow-owner", "private");
  f.answer(() => true);
  assert.deepEqual(await f.list("owner"), ["shared"]);
  assert.equal(await f.buffer("shared", "fixture", "owner"), 200);
  assert.equal(await f.buffer("private", "fixture", "owner"), 404);
  assert.deepEqual(await f.list("root"), ["private", "shared"]);
  assert.equal(await f.buffer("shared", "fixture", "root"), 200);
  assert.deepEqual(f.asked, []);
  assert.deepEqual(await f.list(), ["shared"], "the same extension answers for the reader");
});

test("extension access opens no history, board, input, control or terminal route", async t => {
  const f = await fixture(t);
  f.answer(() => true);
  assert.deepEqual(await f.list(), ["private", "shared"]);
  const entries = async (principal: string) => {
    const response = await f.call("/api/history/sessions?machine=fixture", "GET", principal);
    assert.equal(response.status, 200);
    return (await response.json() as { data: { sessions: Row[] } }).data.sessions.map(row => row.id).sort();
  };
  const board = async (principal: string) => {
    const response = await f.call("/api/board", "GET", principal);
    assert.equal(response.status, 200);
    return (await response.json() as { data: { board: { records: Array<{ session_id: string }> } } }).data.board.records
      .map(record => record.session_id).sort();
  };
  // The owner's own reads show that the data exists.
  assert.deepEqual(await entries("owner"), ["history-private", "history-shared"]);
  assert.deepEqual(await board("owner"), ["private", "shared"]);
  assert.deepEqual(await entries(READER), []);
  assert.deepEqual(await board(READER), []);
  const messages = "/api/history/sessions/fixture/history-shared/messages";
  assert.equal(await f.status(messages, "GET", "owner"), 200);
  f.daemonCalls.length = 0;
  assert.equal(await f.status(messages), 404);
  for (const route of ["send", "archive", "attach-ticket"]) {
    assert.equal(await f.status(`/api/sessions/fixture/shared/${route}`, "POST"), 403, route);
  }
  assert.deepEqual(f.daemonCalls, [], "refused requests never reach the daemon");
});

test("only one extension can answer, and only with a function", () => {
  const hook = (id: string, managedSessionAccess: unknown = () => true) => ({ id, managedSessionAccess }) as EdgeExtension;
  assert.throws(() => createEdgeExtensionRegistry([hook("first"), { id: "plain" }, hook("second")]),
    /second: managedSessionAccess is already implemented by first/);
  assert.throws(() => createEdgeExtensionRegistry([hook("first", true)]), /first: managedSessionAccess must be a function/);
  assert.equal(createEdgeExtensionRegistry([{ id: "plain" }]).checksManagedSessionAccess, false);
  assert.equal(createEdgeExtensionRegistry([{ id: "plain" }, hook("first")]).checksManagedSessionAccess, true);
});

for (const withoutHook of [true, false]) {
  test(`a stored grant keeps working ${withoutHook ? "without the hook" : "whatever the hook answers"}`, async t => {
    const f = await fixture(t, { withoutHook });
    const change = (action: string) => runTestCredential([action, "--db", f.path, "--principal", READER, "--machine", "fixture", "--session", "shared"]);
    change("grant");
    for (const answer of withoutHook ? [() => false] : [() => false, () => { throw new Error("synthetic failure"); }]) {
      f.answer(answer);
      assert.deepEqual(await f.list(), ["shared"]);
      assert.equal(await f.buffer("shared"), 200);
      assert.equal(await f.buffer("private"), 404);
    }
    assert.ok(f.asked.every(ctx => ctx.target.sessionId === "private"), "a valid stored grant is decided without the extension");
    change("ungrant");
    assert.deepEqual(await f.list(), []);
    assert.equal(await f.buffer("shared"), 404);
  });
}

test("a list-only session shows an allowlisted row without its text, and nothing else of it", async t => {
  const f = await fixture(t);
  f.rows.fixture = [detailed("shared"), detailed("private")];
  f.drafts.push("shared", "private");
  f.answer(({ access, target }) => access === "list" && target.sessionId === "shared");

  // The owner's row proves that the source holds the text, the title and the draft.
  let owned: Row | undefined;
  for (let attempt = 0; attempt < 50 && !owned?.stale_draft; attempt += 1) {
    owned = (await f.listed("owner")).rows.find(row => row.id === "shared");
    if (!owned?.stale_draft) await new Promise(resolve => setTimeout(resolve, 20));
  }
  for (const field of ["title", "cwd", "repo_name", "last_prompt", "last_prompt_state", "last_prompt_continuity", "last_message", "stale_draft",
    "provider_resume", "coordinator_tree"]) assert.ok(owned?.[field], field);

  const { rows, text } = await f.listed();
  assert.deepEqual(rows, [listOnly("shared")]);
  assert.doesNotMatch(text, new RegExp(PRIVATE));
  const revised = await fetch(`${f.base}/api/sessions`, { headers: { authorization: `Bearer ${f.token()}`, [SESSION_LIST_REVISION_HEADER]: "" } });
  assert.deepEqual((await revised.json() as { data: { sessions: Row[] } }).data.sessions, [listOnly("shared")], "the revision read has the same row");
  assert.deepEqual(f.access.managedGrants(), [], "an answer is never stored");

  f.answer(() => false);
  assert.deepEqual(await f.list(), [], "the next list omits the row");
});

test("a list-only session is refused on every other route as if it were not listed", async t => {
  const f = await fixture(t);
  f.answer(({ access }) => access === "list");
  assert.deepEqual(await f.list(), ["private", "shared"]);
  f.daemonCalls.length = 0;
  for (const route of ["buffer", "glance", "drafts", "drafts/draft-1"]) {
    assert.equal(await f.status(`/api/sessions/fixture/shared/${route}`), 404, route);
  }
  assert.equal(await f.status("/api/history/sessions/fixture/history-shared/messages"), 404);
  for (const route of ["send", "archive", "attach-ticket"]) {
    assert.equal(await f.status(`/api/sessions/fixture/shared/${route}`, "POST"), 403, route);
  }
  // The list refreshes the saved draft board in the background, for every reader.
  assert.deepEqual(f.daemonCalls.filter(call => !call.endsWith("/board/v1")), [], "refused requests never reach the daemon");

  const board = await (await f.call("/api/board")).json() as { data: { board: { records: unknown[] } } };
  assert.deepEqual(board.data.board.records, []);
  const history = await (await f.call("/api/history/sessions?machine=fixture")).json() as { data: { sessions: unknown[] } };
  assert.deepEqual(history.data.sessions, []);
  const stream = (await f.call("/api/activity/events")).body!.getReader();
  let events = "";
  while (!events.includes('"sessions":[')) {
    const { value, done } = await stream.read();
    assert.equal(done, false, events);
    events += Buffer.from(value!).toString();
  }
  await stream.cancel();
  assert.match(events, /"sessions":\[\]/, "the activity stream omits the session");
});

test("read access keeps the full row and wins over list-only access", async t => {
  const f = await fixture(t);
  f.rows.fixture = [detailed("shared"), detailed("private")];
  f.answer(({ access, target }) => access === "list" || target.sessionId === "shared");
  const reader = (await f.listed()).rows;
  const owner = (await f.listed("owner")).rows;
  assert.deepEqual(reader.find(row => row.id === "shared"), owner.find(row => row.id === "shared"));
  assert.deepEqual(reader.find(row => row.id === "private"), listOnly("private"));
  assert.equal(await f.buffer("shared"), 200);
  assert.equal(await f.buffer("private"), 404);

  // A stored grant and the global view already show the full row, so list-only access never reduces it.
  runTestCredential(["grant", "--db", f.path, "--principal", READER, "--machine", "fixture", "--session", "private"]);
  f.answer(({ access }) => access === "list");
  assert.deepEqual((await f.listed()).rows.find(row => row.id === "private"), owner.find(row => row.id === "private"));
  assert.ok((await f.listed("tester-global")).rows.every(row => row.last_prompt), "a global reader keeps full rows");
});

test("only a strict true lists a session, and an extension decorates the reduced row", async t => {
  const seen: unknown[] = [];
  const f = await fixture(t, { decorateSessions: (_ctx, sessions) => {
    for (const row of sessions) {
      seen.push(structuredClone(row));
      row.role = "example-role";
    }
    return { example_metadata: true };
  } });
  f.rows.fixture = [detailed("shared")];
  for (const [name, answer] of [["1", () => 1], ["a promise", () => Promise.resolve(true)],
    ["a throw", () => { throw new Error("synthetic failure"); }]] as Array<[string, () => unknown]>) {
    f.answer(({ access }) => access === "list" && answer());
    assert.deepEqual(await f.list(), [], name);
  }
  f.answer(({ access }) => access === "list");
  f.asked.length = 0;
  const data = (JSON.parse((await f.listed()).text) as { data: Record<string, unknown> }).data;
  assert.deepEqual(seen, [listOnly("shared")]);
  assert.deepEqual(data.sessions, [{ ...listOnly("shared"), role: "example-role" }], "what the extension adds stays, not the daemon's own role");
  assert.equal(data.example_metadata, true);
  assert.deepEqual(f.asked.map(ctx => ctx.access), ["read", "list"], "list is asked only after read is refused");
  f.answer(() => true);
  f.asked.length = 0;
  await f.list();
  assert.deepEqual(f.asked.map(ctx => ctx.access), ["read"], "an allowed read asks nothing more");
});
