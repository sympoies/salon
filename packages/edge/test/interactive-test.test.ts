import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BoardStore } from "../src/board/store.ts";
import type { BoardRecord } from "../src/board/record.ts";
import { OutboxStore } from "../src/outboxStore.ts";
import { AccessStore } from "../src/accessStore.ts";
import { loadConfig } from "../src/config.ts";
import { createEdgeServer } from "../src/server.ts";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { listenOnLoopback, loginCookie } from "./support.ts";

const tester = { id: "tester-interactive", managedCredential: true, interactiveTest: true, machines: ["fixture"], permissions: [] };
const relayToken = "synthetic-relay-credential-for-board";
function config(path: string, url: string, changes = {}, serviceBoard = false) {
  return loadConfig({
    AGENT_CONSOLE_STATE_DB: path, AGENT_CONSOLE_BOARD_DB: path + ".board", AGENT_CONSOLE_INSECURE_COOKIE: "1",
    AGENT_CONSOLE_MACHINES: JSON.stringify(["fixture", "other"].map(name => ({ name, url, token: name + "-fixture" }))),
    AGENT_CONSOLE_COORDINATION_RELAYS: serviceBoard ? JSON.stringify([
      { machine: "fixture", token: relayToken, ingress_token: "synthetic-ingress-credential-for-board" },
    ]) : undefined,
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([
      { id: "owner", token: "owner-fixture", machines: ["fixture"], permissions: [],
        boardServiceGrants: serviceBoard ? [{ service_id: "reader", service_generation: "1",
          source_machines: ["fixture"], owners: ["owner", tester.id], machines: ["fixture", "other"] }] : undefined },
      { ...tester, ...changes },
    ]),
  });
}

test("interactive test credentials require explicit restricted configuration", () => {
  const parse = (changes = {}) => config(join(tmpdir(), "state.sqlite"), "http://127.0.0.1:9000", changes);
  assert.doesNotThrow(() => parse());
  for (const invalid of [{ interactiveTest: false }, { interactiveTest: 1 }, { sendOnly: true, id: "sender-test" },
    { managedCredential: false, token: "fixture" }, { token: "fixture" }, { id: "ordinary" }, { machines: [] },
    { machines: ["unknown"] }, { permissions: ["debug"] }, { globalRead: true }, { dispatchMachines: ["other"] }]) {
    assert.throws(() => parse(invalid));
  }
});

const allowed = [
  "GET /api/machines",
  "GET /api/sessions",
  "GET /api/board",
  "GET /api/history/sessions",
  "GET /api/history/sessions/:machine/:id/messages",
  "GET /api/history/sessions/:machine/:id/remote-image/:image",
  "GET /api/history/sessions/:machine/:id/images/:image",
  "GET /api/history/sessions/:machine/:id/audio/:audio",
  "GET /api/resources/events",
  "GET /api/activity/events",
  "GET /api/sessions/:machine/:id/drafts",
  "GET /api/sessions/:machine/:id/drafts/:draft",
  "GET /api/sessions/:machine/:id/glance",
  "GET /api/sessions/:machine/:id/buffer",
  "GET /api/sessions/:machine/:id/outbox",
  "GET /api/sessions/:machine/:id/outbox/:intent",
  "PUT /api/sessions/:machine/:id/outbox/:intent",
  "PATCH /api/sessions/:machine/:id/outbox/:intent",
  "POST /api/sessions/:machine",
];

const denied = [
  "GET /api/debug/events",
  "GET /api/debug/bundle",
  "GET /api/shells/:machine",
  "POST /api/shells/:machine",
  "DELETE /api/shells/:machine",
  "POST /api/shells/:machine/:incarnation/attach-ticket",
  "GET /api/server-version",
  "GET /api/machine-preferences",
  "PUT /api/machine-preferences/:machine",
  "GET /api/machines/:machine/runtime/health",
  "GET /api/speech/providers",
  "GET /api/speech/:provider/engines",
  "POST /api/speech/:provider/transcriptions",
  "POST /api/speech/v1/:provider/syntheses",
  "GET /api/machines/:machine/workdirs",
  "GET /api/machines/:machine/repo-url",
  "GET /api/machines/:machine/:provider/accounts",
  "POST /api/history/sessions/:machine/:id/star",
  "POST /api/history/sessions/:machine/:id/resume",
  "GET /api/usage",
  "POST /api/codex/rate-limit-reset",
  "POST /api/claude/limit-reset",
  "GET /api/layout",
  "PUT /api/layout",
  "POST /api/sessions/:machine/:id/drafts/:draft/discard",
  "POST /api/sessions/:machine/:id/attach-ticket",
  "POST /api/sessions/:machine/:id/send",
  "PATCH /api/sessions/:machine/:id/outbox",
  "GET /api/sessions/:machine/:id/outbox-blockers",
  "POST /api/sessions/:machine/:id/outbox-blockers/:blocker",
  "DELETE /api/sessions/:machine/:id/outbox-blockers/:blocker",
  "POST /api/sessions/:machine/:id/outbox-transfer",
  "POST /api/sessions/:machine/:id/prompt/v2/:requestId/settle",
  "GET /api/sessions/:machine/:id/prompt/v2/receipts/:requestId",
  "POST /api/sessions/:machine/:id/prompt/v2",
  "POST /api/sessions/:machine/:id/prompt",
  "POST /api/sessions/:machine/:id/resume",
  "POST /api/sessions/:machine/:id/archive",
  "POST /api/sessions/:machine/:id/claim",
  "GET /api/sessions/:machine/:id/maintenance",
  "POST /api/sessions/:machine/:id/maintenance/actions",
  "GET /api/sessions/:machine/:id/auto-resume",
  "PUT /api/sessions/:machine/:id/auto-resume",
  "DELETE /api/sessions/:machine/:id/auto-resume",
  "PUT /api/sessions/:machine/:id/account",
  "POST /api/sessions/:machine/:id/attachments",
  "POST /api/sessions/:machine/:id/refresh",
  "POST /api/sessions/:machine/:id/display-metadata",
  "GET /api/sessions/:machine/:id/info",
  "PATCH /api/sessions/:machine/:id",
  "DELETE /api/sessions/:machine/:id",
];

test("every API method and pattern has exactly one interactive tester classification", async () => {
  const { API_ROUTES } = await import("../src/apiRoutes.ts");
  const expected = [...allowed, ...denied];
  assert.equal(new Set(expected).size, expected.length);
  assert.deepEqual(API_ROUTES.flatMap(route => route.methods.map(method => method + " " + route.pattern)).sort(), expected.sort());
});

async function fixture(t: TestContext, cookie: boolean, serviceBoard = false) {
  const dir = mkdtempSync(join(tmpdir(), "interactive-"));
  const path = join(dir, "state.sqlite");
  const credentials = new TestCredentialStore(path);
  let token = "";
  credentials.issue(tester.id, value => { token = value; });
  const access = new AccessStore(path);
  for (const id of ["own", "foreign"]) access.claimSession({ machine: "fixture", sessionId: id,
    principalId: id === "own" ? tester.id : "owner", incarnation: id + "-inc", provider: "codex", providerSessionId: id });
  access.claimHistory("owner", "fixture", "private", "codex", "foreign");
  access.addManagedGrant(tester.id, "fixture", "foreign", true);
  const board = new BoardStore(path + ".board");
  const now = Date.parse("2030-01-01T00:00:00Z");
  access.claimSession({ principalId: tester.id, machine: "fixture", sessionId: "replaced", incarnation: "previous" });
  board.applySnapshot("fixture", ["own", "foreign", "replaced"].map(id => ({
    machine: "fixture", session_id: id, session_incarnation: id + "-inc", provider: "codex", title: id,
    state: "live", runtime_status: "running", created_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString(),
    closed_at: null, close_reason: null, summary: null, repo_name: "example", cwd: "/workspace",
    messaging_supported: false, agent_profile: null, title_state: null, turn_state: null,
  }) as BoardRecord), true, now);
  board.close();
  const calls: string[] = [];
  const prompts: string[] = [];
  const state = { incarnation: "own-inc", waiting: false, created: "", malformed: false };
  const daemon = createServer(async (req, res) => {
    calls.push(req.method + " " + req.url);
    res.setHeader("content-type", "application/json");
    const row = (id: string) => ({
      id, agent: "codex", status: "running", created_at: "2030-01-01T00:00:00Z",
      session_incarnation: id === "own" ? state.incarnation : id + "-inc",
      provider_resume: { provider: "codex", session_id: id },
      capabilities: ["agent-session.reply-delivery.idle-boundary.v1"],
      turn_state: { schema_version: "agent-session.turn-state.v1", phase: state.waiting ? "waiting" : "needs_input",
        revision: 1, phase_changed_at: "2030-01-01T00:00:00Z",
        source: { kind: "provider_hook", provider: "codex", confidence: "observed" },
        ...(!state.waiting ? { current_turn: { started_at: "2030-01-01T00:00:00Z",
          attention: { kind: "approval", requested_at: "2030-01-01T00:00:00Z", pending_count: 1 } } } : {}) },
    });
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const body = raw ? JSON.parse(raw) : {};
    if (req.url === "/sessions" && req.method === "POST") {
      state.created = body.id;
      res.writeHead(201).end(JSON.stringify({ ok: true, data: { session: row(state.malformed ? "wrong" : body.id) } }));
    } else if (req.url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: ["own", "foreign", "unowned"].map(row) } }));
    } else if (req.url === "/sessions/own/buffer") {
      res.end(JSON.stringify({ ok: true, data: { buffer: "example" } }));
    } else if (req.url?.endsWith("/prompt/v2")) {
      prompts.push(body.text);
      const receipt = { request_id: body.request_id, session_id: "own", session_incarnation: body.expected_session_incarnation,
        outcome: "submitted", code: null };
      res.end(JSON.stringify({ ok: true, data: { receipt, submitted: true, session_incarnation: body.expected_session_incarnation } }));
    } else res.writeHead(404).end("{}");
  });
  const edge = createEdgeServer(config(path, (await listenOnLoopback(daemon)).base, {}, serviceBoard), {
    board: { autoStart: false, now: () => now }, outboxPollIntervalMs: 10, extensions: [{ id: "directory", managedSessionAccess: () => true }],
  });
  const { base } = await listenOnLoopback(edge);
  t.after(async () => {
    for (const server of [edge, daemon]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    credentials.close();
    access.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const headers: Record<string, string> = cookie ? { cookie: await loginCookie(base, token), origin: base }
    : { authorization: "Bearer " + token };
  const call = (endpoint: string, method = "GET", body?: unknown) => fetch(base + endpoint, { method,
    headers: { ...headers, "content-type": "application/json", "x-console-expected-principal": tester.id },
    body: JSON.stringify(body) });
  const upgrade = (endpoint: string) => new Promise<number>((resolve, reject) => {
    const req = request(base + endpoint, { headers: { ...headers, connection: "Upgrade", upgrade: "websocket" } });
    req.once("response", res => { res.resume(); resolve(res.statusCode!); });
    req.once("upgrade", (_res, socket) => { socket.destroy(); resolve(101); });
    req.once("error", reject);
    req.end();
  });
  return { base, call, upgrade, access, credentials, calls, prompts, state, path };
}

const sessions = "/api/sessions/fixture";
const queue = sessions + "/own/outbox";
const query = "?expected_session_incarnation=own-inc";
const reply = { text: "hello", expected_session_incarnation: "own-inc" };
const cancel = { operation: "cancel", expected_session_incarnation: "own-inc", base_revision: 1, hold: null };

for (const transport of ["cookie", "bearer"]) {
  test(transport + " denies forbidden routes and forged inputs before upstream access", async t => {
    const f = await fixture(t, transport === "cookie");
    for (const entry of denied) {
      const [method, pattern] = entry.split(" ");
      const endpoint = pattern!.replace(":machine", "fixture").replace(":id", "own").replace(":provider", "codex").replace(/:\w+/g, "value");
      assert.equal((await f.call(endpoint, method)).status, 403, entry);
    }
    for (const endpoint of [sessions + "/own/attach", "/api/shells/fixture/inc/attach"]) assert.equal(await f.upgrade(endpoint), 403);
    assert.equal((await f.call("/api/auth/pairings", "POST", {})).status, 404);
    for (const field of ["owner", "role", "lineage", "id", "machine", "resume", "agent_args", "launch_env", "account", "unknown"]) {
      assert.equal((await f.call(sessions, "POST", { agent: "codex", [field]: "value" })).status, 422, field);
    }
    assert.equal((await f.call(sessions, "POST", { agent: "codex", prompt: " ! command" })).status, 422);
    assert.equal((await f.call("/api/sessions/other", "POST", { agent: "codex" })).status, 403);
    const item = queue + "/" + randomUUID();
    assert.equal((await f.call(item, "PUT", { ...reply, text: "  ! command" })).status, 403);
    assert.equal((await f.call(item, "PATCH", { ...cancel, operation: "hold", hold: randomUUID() })).status, 403);
    assert.equal((await f.call(item, "PUT", { ...reply, expected_session_incarnation: "replacement" })).status, 403);
    assert.deepEqual(f.calls, []);
  });

  test(transport + " creates an owned session and refuses an unconfirmed identity", async t => {
    const f = await fixture(t, transport === "cookie");
    const create = () => f.call(sessions, "POST", { agent: "codex", title: "Example", cwd: "/workspace", prompt: "Hello" });
    assert.equal((await create()).status, 201);
    assert.ok(f.state.created && f.access.ownsSession(tester.id, "fixture", f.state.created, f.state.created + "-inc"));
    f.state.malformed = true;
    assert.equal((await create()).status, 502);
    assert.equal(f.access.sessionGrant("fixture", "wrong"), undefined);
  });

  test(transport + " excludes foreign grants and never adopts a replacement incarnation", async t => {
    const f = await fixture(t, transport === "cookie");
    const list = async () => (await (await f.call("/api/sessions")).json()).data.sessions.map((row: { id: string }) => row.id);

    const board = (await (await f.call("/api/board")).json()).data.board;
    assert.deepEqual(board.records.map((row: BoardRecord) => row.session_id), ["own"]);
    assert.equal((await f.call("/api/history/sessions/fixture/private/messages")).status, 404);
    const conversations = encodeURIComponent(JSON.stringify([{ machine: "fixture", id: "private" }]));
    assert.equal((await f.call("/api/resources/events?conversations=" + conversations)).status, 404);
    assert.equal((await f.call(sessions + "/foreign/buffer")).status, 404);
    assert.equal((await f.call(sessions + "/foreign/outbox/" + randomUUID(), "PUT",
      { ...reply, expected_session_incarnation: "foreign-inc" })).status, 403);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(await list(), ["own"]);
    assert.equal((await f.call(sessions + "/own/buffer")).status, 200);
    f.state.incarnation = "replacement";
    assert.deepEqual(await list(), []);
    assert.equal(f.access.sessionGrant("fixture", "own")?.incarnation, "own-inc");
    assert.equal((await f.call(queue + "/" + randomUUID(), "PUT", reply)).status, 409);
    assert.deepEqual(f.prompts, []);
  });

  test(transport + " inspects and cancels its own replies", async t => {
    const f = await fixture(t, transport === "cookie");
    const item = queue + "/" + randomUUID();
    assert.equal((await f.call(item, "PUT", reply)).status, 201);
    assert.equal((await f.call(item, "PUT", reply)).status, 200);
    assert.equal((await f.call(item, "PUT", { ...reply, text: "changed" })).status, 409);
    assert.equal((await (await f.call(item + query)).json()).data.item.text, reply.text);
    assert.equal((await (await f.call(queue + query)).json()).data.items.length, 1);
    assert.equal((await f.call(item, "PATCH", { ...cancel, base_revision: 2 })).status, 409);
    assert.equal((await f.call(item, "PATCH", cancel)).status, 200);
    assert.equal((await (await f.call(item + query)).json()).data.item.state, "cancelled");
    assert.equal((await f.call(item, "PUT", reply)).status, 200);
    assert.equal((await (await f.call(queue + query)).json()).data.items[0].state, "cancelled");
    assert.deepEqual(f.prompts, []);
  });

  test(transport + " replays a delivered intent without sending twice", async t => {
    const f = await fixture(t, transport === "cookie");
    const store = new OutboxStore(f.path);
    t.after(() => store.close());
    const id = randomUUID();
    const item = queue + "/" + id;
    const target = { principalId: tester.id, machine: "fixture", sessionId: "own", incarnation: "own-inc" };
    f.state.waiting = true;
    assert.equal((await f.call(item, "PUT", reply)).status, 201);
    for (let i = 0; i < 200 && store.get(target, id)?.state !== "submitted"; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(store.get(target, id)?.state, "submitted");
    const replay = await f.call(item, "PUT", reply);
    assert.equal(replay.status, 200);
    assert.deepEqual((await replay.json()).data.item, store.get(target, id));
    assert.equal((await f.call(item, "PUT", { ...reply, text: "different" })).status, 409);
    assert.deepEqual(f.prompts, ["hello"]);
  });

  test(transport + " shows delivery failures and isolates the snapshot revision", async t => {
    const f = await fixture(t, transport === "cookie");
    const store = new OutboxStore(f.path);
    t.after(() => store.close());
    const target = { principalId: tester.id, machine: "fixture", sessionId: "own", incarnation: "own-inc" };
    const refused = randomUUID(), unknown = randomUUID(), foreign = randomUUID();
    store.admit(target, refused, "first", "fixture");
    store.refuse(store.candidate(target)!, "outbox-reply-stale");
    store.admit(target, unknown, "second", "fixture");
    store.settle(store.claim(store.candidate(target)!, null)!, null);
    const snapshot = async () => (await (await f.call(queue + query)).json()).data;
    const before = await snapshot();
    assert.deepEqual(before.items.map((row: { state: string }) => row.state), ["refused", "unknown"]);
    for (const id of [refused, unknown]) {
      assert.deepEqual((await (await f.call(queue + "/" + id + query)).json()).data.item, store.get(target, id));
    }
    store.admit({ ...target, principalId: "owner" }, foreign, "private", "fixture");
    assert.deepEqual(await snapshot(), before);
    assert.equal((await f.call(queue + "/" + foreign + query)).status, 404);
    assert.equal((await f.call(queue + "/" + foreign, "PATCH", cancel)).status, 404);
  });

  test(transport + " revocation stops a queued reply even after reissue", async t => {
    const f = await fixture(t, transport === "cookie");
    const item = queue + "/" + randomUUID();
    assert.equal((await f.call(item, "PUT", reply)).status, 201);
    assert.equal((await (await f.call(item + query)).json()).data.item.state, "queued");
    f.credentials.revoke(tester.id);
    assert.equal((await f.call("/api/sessions")).status, 401);
    f.credentials.issue(tester.id, () => {});
    f.state.waiting = true;
    const store = new OutboxStore(f.path);
    t.after(() => store.close());
    const target = { principalId: tester.id, machine: "fixture", sessionId: "own", incarnation: "own-inc" };
    const outcome = () => store.get(target, item.split("/").at(-1)!)?.state;
    for (let i = 0; i < 200 && outcome() === "queued"; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(outcome(), "refused");
    assert.deepEqual(f.prompts, []);
  });
}

test("revocation immediately before the durable claim prevents the attempt", async t => {
  const f = await fixture(t, false);
  const claim = OutboxStore.prototype.claim;
  let result: ReturnType<typeof claim> | "pending" = "pending";
  t.mock.method(OutboxStore.prototype, "claim", function (this: OutboxStore, ...args: Parameters<typeof claim>) {
    f.credentials.revoke(tester.id);
    result = claim.apply(this, args);
    return result;
  });
  f.state.waiting = true;
  assert.equal((await f.call(queue + "/" + randomUUID(), "PUT", reply)).status, 201);
  for (let i = 0; i < 200 && result === "pending"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(result, undefined);
  assert.equal((await f.call("/api/sessions")).status, 401);
  assert.deepEqual(f.prompts, []);
});

test("a service board grant can cover an interactive tester without granting it service access", async t => {
  assert.doesNotThrow(() => config(join(tmpdir(), "state.sqlite"), "http://127.0.0.1:9000", {}, true));
  const f = await fixture(t, false, true);
  const path = "/api/coordination/board/service/v1?source_service_id=reader&source_service_generation=1";
  const response = await fetch(f.base + path, { headers: { authorization: "Bearer " + relayToken } });
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.equal(view.grant_complete, true);
  assert.equal(view.excluded_owner_count, 0);
  assert.ok(view.records.some((row: BoardRecord) => row.session_id === "own"));
  assert.equal((await f.call(path)).status, 401);
});
