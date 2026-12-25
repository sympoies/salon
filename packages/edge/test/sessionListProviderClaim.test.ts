import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { importProviderOwner } from "../scripts/import-owner.ts";
import { AccessStore } from "../src/accessStore.ts";
import { loadConfig } from "../src/config.ts";
import { createEdgeServer } from "../src/server.ts";
import { clearedSession, listenOnLoopback } from "./support.ts";

type Row = Record<string, unknown>;
type Principal = "alex" | "sam";

/** An edge with two ordinary principals over a fake daemon that has one history entry, for `conversation`. */
async function fixture(t: TestContext, conversation = "thread-shared") {
  const dir = mkdtempSync(join(tmpdir(), "console-list-provider-claim-"));
  const path = join(dir, "access.sqlite");
  const sessions: Row[] = [];
  const daemon = createServer((req, res) => {
    const url = new URL(req.url!, "http://daemon");
    res.setHeader("content-type", "application/json");
    const data = url.pathname === "/sessions" ? { sessions }
      : url.pathname === "/history/sessions" ? { sessions: [{ id: "history-shared", provider: "claude",
        provider_session_id: conversation, cwd: "/workspace", created_at: "2030-01-01T00:00:00Z",
        updated_at: "2030-01-02T00:00:00Z", resumable: true }] }
      : { messages: [] };
    res.end(JSON.stringify({ ok: true, data }));
  });
  const daemonBase = (await listenOnLoopback(daemon)).base;
  const config = loadConfig({
    AGENT_CONSOLE_STATE_DB: path, AGENT_CONSOLE_INSECURE_COOKIE: "1",
    AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "fixture", url: daemonBase, token: "daemon-fixture" }]),
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify(["alex", "sam"].map(id => (
      { id, token: `${id}-fixture`, machines: ["fixture"], permissions: [] }))),
  });
  const edge = createEdgeServer(config);
  const { base } = await listenOnLoopback(edge);
  const access = new AccessStore(path);
  t.after(async () => {
    for (const server of [edge, daemon]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    access.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = (principal: Principal, endpoint: string) => fetch(base + endpoint,
    { headers: { authorization: `Bearer ${principal}-fixture` } });
  const listedSessions = async (principal: Principal) => {
    const response = await call(principal, "/api/sessions");
    assert.equal(response.status, 200);
    return (await response.json() as { data: { sessions: Row[] } }).data.sessions.map(session => session.id);
  };
  // What a principal sees of the conversation after its session list: the history entry, then its messages.
  const history = async (principal: Principal) => {
    await listedSessions(principal);
    const list = await call(principal, "/api/history/sessions?machine=fixture");
    assert.equal(list.status, 200);
    const listed = (await list.json() as { data: { sessions: Row[] } }).data.sessions.length;
    const messages = await call(principal, "/api/history/sessions/fixture/history-shared/messages?direction=latest");
    await messages.arrayBuffer();
    return { listed, messages: messages.status };
  };
  /** A session grant alone: no provider ownership is recorded. */
  const grant = (principalId: Principal, sessionId: string, providerSessionId = conversation) =>
    access.claimSession({ principalId, machine: "fixture", sessionId, incarnation: `${sessionId}-inc`,
      provider: "claude", providerSessionId });
  const running = (sessionId: string, extra: Row = {}) => ({ id: sessionId, status: "running",
    session_incarnation: `${sessionId}-inc`, provider_resume: { provider: "claude", session_id: conversation },
    ...extra });
  const importFor = (principalId: Principal) => importProviderOwner(config, principalId,
    { machine: "fixture", provider: "claude", providerSessionId: conversation });
  return { access, sessions, conversation, grant, running, listedSessions, history, importFor };
}

const OWNS = { listed: 1, messages: 200 };
const NONE = { listed: 0, messages: 404 };

for (const chain of [false, true]) {
  test(`the session list does not register a conversation another principal's session grant names${
    chain ? ", with a continuity chain" : ""}`, async t => {
    const f = await fixture(t, chain ? "thread-sam-cleared-1" : "thread-shared");
    f.grant("alex", "alex-session");
    f.grant("sam", "sam-session", "thread-sam");
    f.access.claimProvider("sam", "fixture", "claude", "thread-sam");
    f.sessions.push(f.running("alex-session"), f.running("sam-session",
      chain ? clearedSession({ provider: "claude", incarnation: "sam-session-inc", first: "thread-sam", clears: 1 }) : {}));

    const sam = await f.history("sam");
    const alex = await f.history("alex");
    assert.deepEqual({ sam, alex }, { sam: NONE, alex: OWNS });
    assert.deepEqual(await f.listedSessions("sam"), ["sam-session"], "the session itself stays listed");
  });
}

test("a registered owner still binds its session when another principal's grant names the conversation", async t => {
  const f = await fixture(t);
  // An attested create records a session grant with no provider identity.
  f.access.claimSession({ principalId: "alex", machine: "fixture", sessionId: "alex-session", incarnation: "alex-session-inc" });
  f.access.claimProvider("alex", "fixture", "claude", f.conversation);
  f.grant("sam", "sam-session");
  f.sessions.push(f.running("alex-session", { runtime_started_at: "2030-01-01T00:00:00Z" }));
  assert.deepEqual(await f.history("alex"), OWNS);

  // Only a bound grant can follow its session to a new incarnation.
  f.sessions[0] = f.running("alex-session", { session_incarnation: "alex-session-inc-2",
    runtime_started_at: "2030-01-02T00:00:00Z" });
  assert.deepEqual(await f.listedSessions("alex"), ["alex-session"]);
});

test("neither of two session grants registers a conversation until a provider import names one", async t => {
  const f = await fixture(t);
  f.grant("alex", "alex-session");
  f.grant("sam", "sam-session");
  f.sessions.push(f.running("alex-session"), f.running("sam-session"));
  assert.deepEqual({ alex: await f.history("alex"), sam: await f.history("sam") }, { alex: NONE, sam: NONE });

  await f.importFor("alex");
  assert.deepEqual({ alex: await f.history("alex"), sam: await f.history("sam") }, { alex: OWNS, sam: NONE });
});

test("a grant kept from a session the daemon no longer lists still needs a provider import", async t => {
  const f = await fixture(t);
  f.grant("alex", "alex-session");
  f.grant("sam", "sam-session");
  f.sessions.push(f.running("sam-session"));
  assert.deepEqual(await f.history("sam"), NONE);

  await f.importFor("sam");
  assert.deepEqual(await f.history("sam"), OWNS);
});
