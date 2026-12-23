import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runTestCredential } from "../scripts/test-credential.ts";
import { AccessStore } from "../src/accessStore.ts";
import { loadConfig } from "../src/config.ts";
import { createEdgeServer } from "../src/server.ts";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { listenOnLoopback } from "./support.ts";

const SENDER = "sender-fixture";
const intent = (n: number) => `3b9a6a3e-6a0a-4a2a-9d0b-6f9a2f6a6a${String(n).padStart(2, "0")}`;

async function until(condition: () => boolean | Promise<boolean>, message: string): Promise<void> {
  for (let n = 0; n < 200; n++) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "console-send-only-"));
  const path = join(dir, "access.sqlite");
  const credentials = new TestCredentialStore(path);
  let token = "";
  credentials.issue(SENDER, value => { token = value; });
  // An active tester credential, so a tester-owned session is refused for being managed, not unknown.
  credentials.issue("tester-fixture", () => {});
  let reader = "";
  credentials.issue("tester-reader", value => { reader = value; });
  const phases = new Map<string, string>();
  /** Sessions the daemon lists as agy with its shell route. */
  const agyShell = new Set<string>();
  const calls: string[] = [];
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const daemon = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: ["granted", "other", "moved", "tester-owned"].map(id => {
        const phase = phases.get(id) ?? "waiting";
        return { id, agent: agyShell.has(id) ? "agy" : "codex", status: "running", session_incarnation: `${id}-inc`,
          capabilities: ["agent-session.reply-delivery.idle-boundary.v1", ...(agyShell.has(id) ? ["agy_shell_v1"] : [])],
          turn_state: { schema_version: "agent-session.turn-state.v1", phase, revision: 1, phase_changed_at: "2030-01-01T00:00:00Z",
            source: { kind: "provider_hook", provider: "codex", confidence: "observed" },
            ...(phase === "needs_input" ? { current_turn: { started_at: "2030-01-01T00:00:00Z",
              attention: { kind: "approval", requested_at: "2030-01-01T00:00:00Z", pending_count: 1 } } } : {}) } };
      }) } }));
      return;
    }
    calls.push(`${req.method} ${req.url}`);
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const sessionId = req.url!.split("?")[0]!.split("/")[2]!;
    if (req.url!.includes("/receipts/")) { res.writeHead(404); res.end("{}"); return; }
    if (req.url!.endsWith("/prompt/v2")) {
      const body = JSON.parse(raw) as { text: string; request_id: string; expected_session_incarnation: string };
      prompts.push({ sessionId, text: body.text });
      const receipt = { request_id: body.request_id, session_id: sessionId, session_incarnation: body.expected_session_incarnation,
        outcome: "submitted", code: null };
      res.end(JSON.stringify({ ok: true, data: { receipt, submitted: true, session_incarnation: body.expected_session_incarnation } }));
      return;
    }
    if (req.url!.endsWith("/shell/v1")) {
      const body = JSON.parse(raw) as { request_id: string; expected_session_incarnation: string };
      const receipt = { request_id: body.request_id, session_id: sessionId, session_incarnation: body.expected_session_incarnation,
        outcome: "command_dispatched", code: null };
      res.end(JSON.stringify({ ok: true, data: { receipt, submitted: false, command_dispatched: true,
        session_incarnation: body.expected_session_incarnation } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, data: { attachment: { path: "/attachments/note.txt", bytes: raw.length } } }));
  });
  daemon.on("upgrade", (req, socket) => {
    calls.push(`UPGRADE ${req.url}`);
    socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  });
  const speechCalls: string[] = [];
  const speech = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    speechCalls.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ text: "push to talk", language: "English" }));
  });
  const daemonBase = (await listenOnLoopback(daemon)).base;
  const speechBase = (await listenOnLoopback(speech)).base;
  const config = loadConfig({
    AGENT_CONSOLE_STATE_DB: path, AGENT_CONSOLE_INSECURE_COOKIE: "1",
    AGENT_CONSOLE_MACHINES: JSON.stringify([
      { name: "fixture", url: daemonBase, token: "daemon-fixture" },
      { name: "second", url: daemonBase, token: "second-fixture" },
    ]),
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([
      { id: "owner", token: "owner-fixture", machines: ["fixture", "second"], permissions: [] },
      { id: "other-owner", token: "other-owner-fixture", machines: ["fixture"], permissions: [] },
      { id: "tester-fixture", managedCredential: true, machines: ["fixture"], permissions: [] },
      { id: "tester-reader", managedCredential: true, machines: ["fixture", "second"], permissions: [] },
      { id: SENDER, managedCredential: true, sendOnly: true, machines: ["fixture"], permissions: [] },
    ]),
    AGENT_CONSOLE_SPEECH_PROVIDERS: JSON.stringify([{ id: "fixture", label: "Fixture", url: speechBase, token: "speech-fixture",
      synthesis: { voices: [{ id: "marin" }], default_voice: "marin" } }]),
  });
  const access = new AccessStore(path);
  for (const id of ["granted", "other", "moved"]) {
    access.claimSession({ principalId: "owner", machine: "fixture", sessionId: id, incarnation: `${id}-inc` });
  }
  access.claimSession({ principalId: "tester-fixture", machine: "fixture", sessionId: "tester-owned", incarnation: "tester-owned-inc" });
  const owner = (action: string, session: string) => runTestCredential([action, "--db", path, "--principal", SENDER,
    "--machine", "fixture", "--session", session]);
  for (const id of ["granted", "moved", "tester-owned"]) owner("grant", id);
  const edge = createEdgeServer(config, { outboxPollIntervalMs: 10 });
  const { base, port } = await listenOnLoopback(edge);
  t.after(async () => {
    for (const server of [edge, daemon, speech]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    access.close(); credentials.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = (endpoint: string, init: RequestInit = {}, bearer = token) => fetch(base + endpoint, { ...init,
    headers: { authorization: `Bearer ${bearer}`, "x-console-expected-principal": SENDER, ...init.headers as Record<string, string> } });
  const upload = (session: string) => call(`/api/sessions/fixture/${session}/attachments?filename=note.txt`, {
    method: "POST", headers: { "content-type": "text/plain" }, body: "synthetic" });
  const queue = (session: string, id: string, text = "hello from the bridge", incarnation = `${session}-inc`) =>
    call(`/api/sessions/fixture/${session}/outbox/${id}`, { method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, expected_session_incarnation: incarnation }) });
  const upgrade = (endpoint: string) => new Promise<number>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path: endpoint,
      headers: { authorization: `Bearer ${token}`, connection: "Upgrade", upgrade: "websocket" } });
    req.once("response", res => { res.resume(); resolve(res.statusCode!); });
    req.once("upgrade", (_res, socket) => { socket.destroy(); resolve(101); });
    req.once("error", reject);
    req.end();
  });
  return { base, path, token, reader, access, calls, prompts, phases, agyShell, speechCalls, call, upload, queue, upgrade, owner };
}

test("a send-only credential uploads and queues into a granted session while the owner keeps it", async t => {
  const f = await fixture(t);
  const uploaded = await f.upload("granted");
  assert.equal(uploaded.status, 200);
  assert.ok(f.calls.includes("POST /sessions/granted/attachments?filename=note.txt"));

  const queued = await f.queue("granted", intent(1));
  assert.equal(queued.status, 201);
  await until(() => f.prompts.length === 1, "the queued message reaches the granted session");
  assert.deepEqual(f.prompts, [{ sessionId: "granted", text: "hello from the bridge" }]);
  await until(async () => {
    const status = await f.call(`/api/sessions/fixture/granted/outbox/${intent(1)}?expected_session_incarnation=granted-inc`);
    assert.equal(status.status, 200);
    return (await status.json() as { data: { item: { state: string } } }).data.item.state === "submitted";
  }, "the sender can read its own item status");

  assert.equal((await f.queue("granted", intent(2), "stale", "replaced-inc")).status, 409);
  assert.equal(f.access.ownsSession("owner", "fixture", "granted", "granted-inc"), true, "sending never moves ownership");
  const listed = await f.call("/api/sessions", {}, "owner-fixture");
  assert.ok((await listed.json() as { data: { sessions: Array<{ id: string }> } }).data.sessions.some(s => s.id === "granted"));
});

test("a send-only credential cannot run an agy shell reply, while the exact owner can", async t => {
  const f = await fixture(t);
  f.agyShell.add("granted");
  const put = (id: string, principal: string, bearer: string) => f.call(`/api/sessions/fixture/granted/outbox/${id}`, { method: "PUT",
    headers: { "content-type": "application/json", "x-console-expected-principal": principal },
    body: JSON.stringify({ text: "! echo hello", expected_session_incarnation: "granted-inc" }) }, bearer);
  const settled = async (id: string, principal: string, bearer: string) => {
    let item: { state: string; error_code: string | null } | undefined;
    await until(async () => {
      const read = await f.call(`/api/sessions/fixture/granted/outbox/${id}?expected_session_incarnation=granted-inc`,
        { headers: { "x-console-expected-principal": principal } }, bearer);
      item = (await read.json() as { data: { item: typeof item } }).data.item;
      return !["queued", "sending"].includes(item!.state);
    }, "the reply settles");
    return [item!.state, item!.error_code];
  };
  assert.equal((await put(intent(7), SENDER, f.token)).status, 201);
  assert.deepEqual(await settled(intent(7), SENDER, f.token), ["refused", "outbox-shell-unavailable"]);
  assert.deepEqual(f.calls, [], "nothing reaches the daemon for the sender");
  assert.equal((await put(intent(8), "owner", "owner-fixture")).status, 201);
  assert.deepEqual(await settled(intent(8), "owner", "owner-fixture"), ["command_dispatched", null]);
  assert.deepEqual(f.calls, ["POST /sessions/granted/shell/v1"]);
});

test("a send-only credential is refused on ungranted sessions and on every other route", async t => {
  const f = await fixture(t);
  const session = "/api/sessions/fixture/granted";
  const history = "/api/history/sessions/fixture/granted";
  const denied: Array<[string, string]> = [
    ["POST", "/api/sessions/fixture/other/attachments?filename=note.txt"],
    ["PUT", `/api/sessions/fixture/other/outbox/${intent(3)}`],
    ["GET", `/api/sessions/fixture/other/outbox/${intent(3)}?expected_session_incarnation=other-inc`],
    ["GET", "/api/debug/events"], ["GET", "/api/debug/bundle"],
    ["GET", "/api/shells/fixture"], ["POST", "/api/shells/fixture"], ["DELETE", "/api/shells/fixture"],
    ["POST", "/api/shells/fixture/shell-inc/attach-ticket"],
    ["GET", "/api/server-version"], ["GET", "/api/machines"], ["GET", "/api/machine-preferences"],
    ["PUT", "/api/machine-preferences/fixture"], ["GET", "/api/machines/fixture/runtime/health"],
    ["GET", "/api/speech/providers"], ["GET", "/api/speech/fixture/engines"], ["POST", "/api/speech/v1/fixture/syntheses"],
    ["GET", "/api/machines/fixture/workdirs"], ["GET", "/api/machines/fixture/repo-url"],
    ["GET", "/api/machines/fixture/codex/accounts"],
    ["GET", "/api/sessions"], ["GET", "/api/board"], ["GET", "/api/history/sessions"],
    ["GET", `${history}/messages`], ["POST", `${history}/star`], ["POST", `${history}/resume`],
    ["GET", `${history}/remote-image/fixture`], ["GET", `${history}/images/fixture`],
    ["GET", "/api/resources/events"], ["GET", "/api/activity/events"], ["GET", "/api/usage"],
    ["POST", "/api/codex/rate-limit-reset"], ["POST", "/api/claude/limit-reset"], ["GET", "/api/layout"], ["PUT", "/api/layout"],
    ["GET", `${session}/drafts`], ["GET", `${session}/drafts/fixture`], ["POST", `${session}/drafts/fixture/discard`],
    ["GET", `${session}/glance`], ["GET", `${session}/buffer`], ["POST", `${session}/attach-ticket`], ["POST", `${session}/send`],
    ["GET", `${session}/outbox?expected_session_incarnation=granted-inc`], ["PATCH", `${session}/outbox`],
    ["GET", `${session}/outbox-blockers?expected_session_incarnation=granted-inc`],
    ["POST", `${session}/outbox-blockers/fixture`], ["POST", `${session}/prompt/v2/${intent(3)}/settle?expected_session_incarnation=granted-inc`],
    ["DELETE", `${session}/outbox-blockers/fixture`], ["POST", `${session}/outbox-transfer`],
    ["PATCH", `${session}/outbox/${intent(3)}`], ["GET", `${session}/prompt/v2/receipts/${intent(3)}`],
    ["POST", `${session}/prompt/v2`], ["POST", `${session}/prompt`], ["POST", `${session}/resume`],
    ["POST", `${session}/archive`], ["POST", `${session}/claim`], ["GET", `${session}/maintenance?operation=resume`],
    ["POST", `${session}/maintenance/actions`], ["GET", `${session}/auto-resume`], ["PUT", `${session}/auto-resume`],
    ["DELETE", `${session}/auto-resume`], ["PUT", `${session}/account`], ["POST", `${session}/refresh`],
    ["POST", `${session}/display-metadata`], ["PATCH", session], ["DELETE", session], ["POST", "/api/sessions/fixture"],
  ];
  for (const [method, endpoint] of denied) {
    const response = await f.call(endpoint, { method, ...(method === "GET" ? {}
      : { headers: { "content-type": "application/json" }, body: "{}" }) });
    await response.arrayBuffer();
    assert.equal(response.status, 403, `${method} ${endpoint}`);
  }
  assert.deepEqual(f.calls, [], "refused requests never reach the daemon");
  assert.deepEqual(f.speechCalls, [], "refused requests never reach the speech provider");
  assert.notEqual(await f.upgrade("/api/sessions/fixture/granted/attach"), 101);
  assert.deepEqual(f.calls, []);
  for (const rememberBrowser of [undefined, true]) {
    const login = await fetch(`${f.base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: f.token, rememberBrowser }) });
    assert.equal(login.status, 401, "a send-only credential is bearer-only");
    assert.equal(login.headers.get("set-cookie"), null);
  }
});

test("a send-only credential may transcribe speech but not synthesize it", async t => {
  const f = await fixture(t);
  const transcribed = await f.call("/api/speech/fixture/transcriptions", { method: "POST",
    headers: { "content-type": "audio/webm" }, body: Buffer.from("synthetic-audio") });
  assert.equal(transcribed.status, 200);
  assert.equal((await transcribed.json() as { data: { text: string } }).data.text, "push to talk");
  const synthesized = await f.call("/api/speech/v1/fixture/syntheses", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hello", voice: "marin" }) });
  assert.equal(synthesized.status, 403);
  assert.equal(f.speechCalls.length, 1, "only the transcription reached the provider");
});

test("a send grant never reaches a session whose owner changed or is not an eligible owner", async t => {
  const f = await fixture(t);
  f.access.revokeSession("owner", "fixture", "moved", "moved-inc");
  f.access.claimSession({ principalId: "other-owner", machine: "fixture", sessionId: "moved", incarnation: "moved-inc" });
  for (const id of ["moved", "tester-owned"]) {
    const uploaded = await f.upload(id);
    await uploaded.arrayBuffer();
    assert.equal(uploaded.status, 403, id);
    const queued = await f.queue(id, intent(4));
    await queued.arrayBuffer();
    assert.equal(queued.status, 403, id);
  }
  assert.deepEqual(f.calls, []);
  assert.equal(f.access.ownsSession("other-owner", "fixture", "moved", "moved-inc"), true);
});

test("an owner change after admission stops delivery of a queued reply", async t => {
  const f = await fixture(t);
  f.phases.set("granted", "needs_input");
  assert.equal((await f.queue("granted", intent(6), "held reply")).status, 201);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(f.prompts, [], "a pending prompt holds the reply");
  f.access.revokeSession("owner", "fixture", "granted", "granted-inc");
  f.access.claimSession({ principalId: "other-owner", machine: "fixture", sessionId: "granted", incarnation: "granted-inc" });
  f.phases.set("granted", "waiting");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(f.prompts, [], "the grant no longer reaches the session once its owner changed");
});

test("an ungrant after admission stops delivery and a revoke refuses the next request", async t => {
  const f = await fixture(t);
  f.phases.set("granted", "needs_input");
  assert.equal((await f.queue("granted", intent(5), "held reply")).status, 201);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(f.prompts, [], "a pending prompt holds the reply");
  f.owner("ungrant", "granted");
  f.phases.set("granted", "waiting");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(f.prompts, [], "a removed grant stops the queued reply");
  f.owner("grant", "granted");
  const status = await f.call(`/api/sessions/fixture/granted/outbox/${intent(5)}?expected_session_incarnation=granted-inc`);
  assert.equal(status.status, 200);
  const item = (await status.json() as { data: { item: { state: string; error_code: string } } }).data.item;
  assert.deepEqual([item.state, item.error_code], ["refused", "outbox-authorization-changed"]);

  runTestCredential(["revoke", "--db", f.path, "--principal", SENDER]);
  const revoked = await f.upload("granted");
  await revoked.arrayBuffer();
  assert.equal(revoked.status, 401);
  assert.deepEqual(f.prompts, []);
});

test("a managed reader sees only its live grant alongside an independent sender", async t => {
  const f = await fixture(t);
  const args = ["--db", f.path, "--principal", "tester-reader"];
  const change = (action: string) => runTestCredential([action, ...args, "--machine", "fixture", "--session", "granted"]);
  const read = (path: string, method = "GET") =>
    f.call(path, { method, headers: { "x-console-expected-principal": "tester-reader" } }, f.reader);
  const list = async () => {
    const response = await read("/api/sessions?machines=fixture,second");
    assert.equal(response.status, 200);
    return (await response.json()).data.sessions.map((s: { id: string; session_incarnation: string }) => [s.id, s.session_incarnation]);
  };
  const session = "/api/sessions/fixture/granted";
  f.access.claimSession({ principalId: "owner", machine: "second", sessionId: "granted", incarnation: "granted-inc" });
  assert.deepEqual(await list(), []);
  change("grant");
  assert.deepEqual(await list(), [["granted", "granted-inc"]]);
  assert.equal((await read(session + "/buffer")).status, 200);
  assert.equal((await read(session + "/glance")).status, 200);
  assert.equal((await read("/api/sessions/fixture/other/buffer")).status, 404);
  assert.equal((await read("/api/sessions/second/granted/buffer")).status, 404);
  for (const route of ["send", "archive", "attach-ticket"]) {
    assert.equal((await read(session + "/" + route, "POST")).status, 403);
  }
  assert.equal((await f.upload("granted")).status, 200);
  change("ungrant");
  assert.deepEqual(await list(), []);
  assert.equal((await read(session + "/buffer")).status, 404);
  change("grant");
  f.access.revokeSession("owner", "fixture", "granted", "granted-inc");
  f.access.claimSession({ principalId: "other-owner", machine: "fixture", sessionId: "granted", incarnation: "granted-inc" });
  assert.deepEqual(await list(), []);
  assert.equal((await read(session + "/buffer")).status, 404);
  change("grant");
  assert.equal((await read(session + "/buffer")).status, 200);
  runTestCredential(["revoke", ...args]);
  assert.equal((await read(session + "/buffer")).status, 401);
});
