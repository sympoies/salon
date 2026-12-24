import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runTestCredential } from "../scripts/test-credential.ts";
import { AccessStore } from "../src/accessStore.ts";
import type { BoardRecord } from "../src/board/record.ts";
import { BoardStore } from "../src/board/store.ts";
import { loadConfig } from "../src/config.ts";
import { createEdgeExtensionRegistry, type EdgeExtension, type EdgeManagedSessionAccessContext } from "../src/extensions.ts";
import { createEdgeServer } from "../src/server.ts";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { listenOnLoopback } from "./support.ts";

const READER = "tester-reader";
const NOW = Date.parse("2030-01-02T00:00:00Z");
const CREATED = "2030-01-01T00:00:00Z";
type Row = Record<string, unknown> & { id: string };

/** A running session. With a later `runtime_started_at`, core lets the owner's record follow a new incarnation. */
const session = (id: string, overrides: Record<string, unknown> = {}): Row => ({ id, agent: "claude", status: "running",
  session_incarnation: `${id}-inc`, created_at: CREATED, runtime_started_at: CREATED, provider_resume: { provider: "claude", session_id: `thread-${id}` }, ...overrides });

async function fixture(t: TestContext, options: { withoutHook?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "console-managed-access-"));
  const path = join(dir, "access.sqlite");
  const boardPath = join(dir, "board.sqlite");
  const credentials = new TestCredentialStore(path);
  let token = "";
  credentials.issue(READER, value => { token = value; });
  credentials.issue("tester-other", () => {});
  /** The live rows of each machine. `idle` is configured as inactive. */
  const rows: Record<string, Row[]> = { fixture: [session("shared"), session("private")], second: [], idle: [] };
  const daemonCalls: string[] = [];
  const daemon = createServer((req, res) => {
    const machine = req.headers.authorization!.replace("Bearer daemon-", "");
    const url = new URL(req.url!, "http://daemon");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: rows[machine] } }));
      return;
    }
    daemonCalls.push(`${machine} ${req.method} ${url.pathname}`);
    if (url.pathname === "/history/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: rows[machine]!.map(row => ({ id: `history-${row.id}`, provider: "claude",
        provider_session_id: `thread-${row.id}`, cwd: "/workspace", created_at: CREATED, updated_at: CREATED, resumable: true })) } }));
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
    ]),
  });
  const access = new AccessStore(path);
  const claim = (principalId: string, sessionId: string, machine = "fixture") => access.claimSession({ principalId, machine, sessionId,
    incarnation: `${sessionId}-inc`, provider: "claude", providerSessionId: `thread-${sessionId}`, runtimeStartedAt: CREATED });
  claim("owner", "shared");
  claim("owner", "private");

  const asked: EdgeManagedSessionAccessContext[] = [];
  let answer: (ctx: EdgeManagedSessionAccessContext) => unknown = () => false;
  const extension: EdgeExtension = { id: "directory", ...(options.withoutHook ? {} : {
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

  const call = (endpoint: string, method = "GET", principal = READER) => fetch(base + endpoint, { method,
    headers: { authorization: `Bearer ${principal === READER ? token : `${principal}-fixture`}`, "x-console-expected-principal": principal,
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
  const buffer = (id: string, machine = "fixture", principal = READER) => status(`/api/sessions/${machine}/${id}/buffer`, "GET", principal);
  return { path, access, rows, daemonCalls, asked, claim, call, status, list, buffer,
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
