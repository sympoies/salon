import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SESSION_LIST_REVISION_HEADER } from "@agent-console/shared/api";
import { AccessStore } from "../src/accessStore.ts";
import { loadConfig } from "../src/config.ts";
import type { EdgeManagedSessionAccessContext } from "../src/extensions.ts";
import { createEdgeServer } from "../src/server.ts";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { listenOnLoopback } from "./support.ts";

const CREATED = "2030-01-01T00:00:00Z";
const HELD = "synthetic-held-conversation";
type Row = Record<string, unknown> & { id: string };

const row = (id: string, overrides: Record<string, unknown> = {}): Row => ({ id, agent: "claude", status: "running",
  session_incarnation: `${id}-inc`, created_at: CREATED, runtime_started_at: CREATED,
  provider_resume: { provider: "claude", session_id: `thread-${id}` }, ...overrides });
/** What the daemon reports while `owner` is bound to the conversation that the provider shows. */
const heldBy = (owner: string) => ({ reason: "conversation-live-elsewhere", observed_provider_session_id: HELD, owner_session_id: owner });
const both = (owner: string) => ({ conversation_switch: heldBy(owner),
  conversation_not_opened: { ...heldBy(owner), open_command: `agent-session attach ${owner}` } });
const WITHHELD = { conversation_switch: { reason: "conversation-live-elsewhere" }, conversation_not_opened: { reason: "conversation-live-elsewhere" } };
const fields = (session: Record<string, unknown> | undefined) => ({ conversation_switch: session?.conversation_switch,
  conversation_not_opened: session?.conversation_not_opened });

/** `alpha` owns `mine` and `second`, `beta` owns `theirs`, and `tester-reader` sees what the extension allows. */
async function fixture(t: TestContext, options: { singleUser?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "salon-conversation-switch-"));
  const path = join(dir, "access.sqlite");
  const credentials = new TestCredentialStore(path);
  let readerToken = "";
  credentials.issue("tester-reader", value => { readerToken = value; });
  const rows = new Map(["mine", "second", "theirs"].map(id => [id, row(id)]));
  let refusal: unknown = { reason: "conversation-rebind-required" };
  const daemon = createServer((req, res) => {
    const url = new URL(req.url!, "http://daemon");
    const [, , id = "", action] = url.pathname.split("/");
    const answer = (data: unknown) => res.end(JSON.stringify({ ok: true, data }));
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/sessions") return answer({ sessions: [...rows.values()], observed_at: "2030-01-02T00:00:00Z" });
    const session = rows.get(id);
    if (req.method === "PATCH" || action === "resume") return answer({ session: { ...session, boot_recovery: { state: "resumed", ...both("theirs") } } });
    if (action === "display-metadata") return answer({ session });
    if (action === "refresh") return answer({ machine: "fixture", refresh: { session_id: id, changed: ["model"], unavailable: ["account"], session } });
    if (action === "account") {
      // The daemon has no HTTP status of its own for this refusal.
      res.statusCode = 500;
      return res.end(JSON.stringify({ ok: false, error: { code: "conversation-switch-unfollowed", message: `private daemon text ${HELD}`,
        details: { id, conversation_switch: refusal } } }));
    }
    if (action === "maintenance" && req.method === "GET") return answer({ maintenance: {
      schema_version: "agent-session.session-maintenance.v1", session_id: id, operation: "resume", state: "healthy",
      session_incarnation: session!.session_incarnation, session_generation: 1, issue: null,
      boundary: { kind: "tmux_session", safe_process_count: 0 },
      preservation: { session_metadata_retained_until_success: true, provider_conversation_retained: true, destructive_scope: "verified_recorded_runtime_only" },
      actions: [{ id: "retry_resume", label: "Retry resume", destructive: false, requires_confirmation: false, preserves_session_metadata: true }],
      preview_digest: `sha256:${"a".repeat(64)}` } });
    if (action === "maintenance") {
      rows.set(id, { ...session!, session_incarnation: `${id}-resumed` });
      return answer({ maintenance_result: { schema_version: "agent-session.session-maintenance.v1", session_id: id, operation: "resume",
        action: "retry_resume", outcome: "resumed", session_incarnation: `${id}-resumed`, session_generation: 2, status: "running",
        cleanup_pending: false, conversation_not_opened: both("theirs").conversation_not_opened } });
    }
    return answer({});
  });
  const { base: url } = await listenOnLoopback(daemon);
  const access = new AccessStore(path);
  for (const [principalId, sessionId] of [["alpha", "mine"], ["alpha", "second"], ["beta", "theirs"]] as const) {
    access.claimSession({ principalId, machine: "fixture", sessionId, incarnation: `${sessionId}-inc`, provider: "claude",
      providerSessionId: `thread-${sessionId}`, runtimeStartedAt: CREATED });
  }
  const config = loadConfig({
    AGENT_CONSOLE_STATE_DB: path, AGENT_CONSOLE_BOARD_DB: join(dir, "board.sqlite"), AGENT_CONSOLE_INSECURE_COOKIE: "1",
    AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "fixture", url, token: "daemon-token" }]),
    ...(options.singleUser ? { AGENT_CONSOLE_TOKEN: "alpha-token" } : { AGENT_CONSOLE_PRINCIPALS: JSON.stringify([
      { id: "root", token: "root-token", machines: [], permissions: [] },
      { id: "alpha", token: "alpha-token", machines: ["fixture"], permissions: [] },
      { id: "beta", token: "beta-token", machines: ["fixture"], permissions: [] },
      { id: "tester-reader", managedCredential: true, machines: ["fixture"], permissions: [] },
    ]) }),
  });
  let allows: (ctx: EdgeManagedSessionAccessContext) => boolean = () => false;
  const edge = createEdgeServer(config, { board: { autoStart: false },
    ...(options.singleUser ? {} : { extensions: [{ id: "directory", managedSessionAccess: ctx => allows(ctx) }] }) });
  const { base } = await listenOnLoopback(edge);
  t.after(async () => {
    for (const server of [edge, daemon]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    access.close(); credentials.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (path: string, init: { method?: string; body?: unknown; principal?: string; headers?: Record<string, string> } = {}) => {
    const { method = "GET", body = {}, principal = "alpha", headers = {} } = init;
    const response = await fetch(base + path, { method, signal: AbortSignal.timeout(10_000), headers: {
      authorization: `Bearer ${principal === "tester-reader" ? readerToken : `${principal}-token`}`, "x-console-expected-principal": principal,
      ...(method === "GET" ? {} : { "content-type": "application/json" }), ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, text, headers: response.headers, body: JSON.parse(text) };
  };
  return { call,
    set: (id: string, overrides: Record<string, unknown>) => { rows.set(id, row(id, overrides)); },
    refuse: (conversationSwitch: unknown) => { refusal = conversationSwitch; },
    allow: (next: typeof allows) => { allows = next; },
    async listed(principal = "alpha") {
      const { text, body } = await call("/api/sessions", { principal });
      return { text, mine: (body.data.sessions as Row[]).find(session => session.id === "mine") };
    } };
}

test("the session list names the owner of a conversation only to a reader of that session", async t => {
  const f = await fixture(t);
  f.set("mine", both("second"));
  assert.deepEqual(fields((await f.listed()).mine), both("second"), "the reader owns both sessions");
  f.set("mine", both("theirs"));
  const hidden = await f.listed();
  assert.deepEqual(fields(hidden.mine), WITHHELD);
  assert.doesNotMatch(hidden.text, /theirs|synthetic-held-conversation/);
  assert.deepEqual(fields((await f.listed("root")).mine), both("theirs"), "root reads every session");
  f.set("mine", both("gone"));
  assert.deepEqual(fields((await f.listed("root")).mine), WITHHELD, "an owner that is not listed cannot be checked");
});

test("a reader that may only list the owner, or lost access to it, does not learn which session it is", async t => {
  const f = await fixture(t);
  f.set("mine", both("theirs"));
  const access = (theirs: "read" | "list" | "none") => f.allow(({ access: kind, target }) =>
    kind === (target.sessionId === "mine" ? "read" : target.sessionId === "theirs" ? theirs : "none"));
  access("read");
  assert.deepEqual(fields((await f.listed("tester-reader")).mine), both("theirs"));
  const revision = (await f.call("/api/sessions", { principal: "tester-reader", headers: { [SESSION_LIST_REVISION_HEADER]: "" } }))
    .headers.get(SESSION_LIST_REVISION_HEADER)!;
  for (const kind of ["list", "none"] as const) {
    access(kind);
    const listed = await f.listed("tester-reader");
    assert.deepEqual(fields(listed.mine), WITHHELD, kind);
    assert.doesNotMatch(listed.text, /synthetic-held-conversation|attach theirs/, kind);
  }
  const again = await f.call("/api/sessions", { principal: "tester-reader", headers: { [SESSION_LIST_REVISION_HEADER]: revision } });
  assert.deepEqual(fields((again.body.data.sessions as Row[]).find(session => session.id === "mine")), WITHHELD, "a kept revision does not outlive the access");
});

test("an answer about one session never names the owner of its conversation", async t => {
  const f = await fixture(t);
  f.set("mine", both("theirs"));
  for (const [method, path, body, session] of [
    ["PATCH", "/api/sessions/fixture/mine", { title: "Renamed" }, "session"],
    ["POST", "/api/sessions/fixture/mine/display-metadata", { title_mode: "auto", expected_revision: 0, expected_session_created_at: CREATED }, "session"],
    ["POST", "/api/sessions/fixture/mine/refresh", {}, "refresh"],
    ["POST", "/api/sessions/fixture/mine/resume", {}, "session"],
  ] as const) {
    const answer = await f.call(path, { method, body });
    assert.equal(answer.status, 200, `${method} ${path}`);
    assert.doesNotMatch(answer.text, /theirs|synthetic-held-conversation/, `${method} ${path}`);
    assert.deepEqual(fields(session === "refresh" ? answer.body.data.refresh.session : answer.body.data.session), WITHHELD, `${method} ${path}`);
  }
});

test("a single-user console passes on validated fields and drops malformed ones", async t => {
  const f = await fixture(t, { singleUser: true });
  f.set("mine", both("theirs"));
  assert.deepEqual(fields((await f.listed()).mine), both("theirs"));
  const resumed = await f.call("/api/sessions/fixture/mine/resume", { method: "POST" });
  assert.equal(resumed.status, 200);
  assert.deepEqual(fields(resumed.body.data.session), both("theirs"));
  assert.equal(resumed.body.data.session.boot_recovery, undefined);
  f.set("mine", { title: "Kept", conversation_switch: "synthetic", conversation_not_opened: { reason: 7 } });
  const { mine } = await f.listed();
  assert.deepEqual([mine?.title, "conversation_switch" in mine!, "conversation_not_opened" in mine!], ["Kept", false, false]);
});

test("a refused account switch names the reason and the ways out, and is a definite answer", async t => {
  const f = await fixture(t);
  const refused = () => f.call("/api/sessions/fixture/mine/account", { method: "PUT",
    body: { account: "beta", expected_session_incarnation: "mine-inc" } });
  for (const [conversationSwitch, reason] of [
    [heldBy("theirs"), /another active session holds that conversation/i],
    [{ reason: "conversation-owner-unknown", observed_provider_session_id: HELD }, /could not be read/i],
    [{ reason: "conversation-identity-hidden" }, /did not report the id/i],
    [{ reason: "conversation-rebind-required", observed_provider_session_id: HELD }, /has not followed the switch/i],
    [{ reason: "conversation-synthetic-future" }, /could not follow the switch/i],
    [undefined, /could not follow the switch/i],
  ] as const) {
    f.refuse(conversationSwitch);
    const answer = await refused();
    // A client reads a 5xx as an unknown outcome, but the daemon refuses before it stops or writes anything.
    assert.equal(answer.status, 409);
    assert.equal(answer.body.error.code, "conversation-switch-unfollowed");
    assert.match(answer.body.error.message, reason);
    assert.match(answer.body.error.message, /resume the previous conversation in the provider/i);
    assert.match(answer.body.error.message, /agent-session rebind/);
    assert.doesNotMatch(answer.text, /private daemon text|theirs|synthetic-/);
  }
});

test("a refused account switch on a stopped session names Recover as the way out", async t => {
  const f = await fixture(t);
  f.set("mine", { status: "stopped", ...both("theirs") });
  f.refuse(heldBy("theirs"));
  const answer = await f.call("/api/sessions/fixture/mine/account", { method: "PUT", body: { account: "beta", expected_session_incarnation: "mine-inc" } });
  assert.equal(answer.status, 409);
  assert.match(answer.body.error.message, /another active session holds that conversation\. Recover opens the bound conversation\.$/i);
  assert.doesNotMatch(answer.text, /rebind|theirs|synthetic-/);
});
