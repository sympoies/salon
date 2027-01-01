import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import type { EdgeExtension } from "../src/extensions.ts";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const schema = "cli.agent-session.resume-preflight.v1";
const providerId = "a18a563c-3913-4f21-a82a-7ca859b94a04";
const caller = { source_session_id: "caller", source_incarnation: "caller-inc" };
const session = { agent: "claude", resume: providerId, cwd: "/work/project", account: "work", agent_args: ["--model", "opus"] };
const terminal = { session_created: false, safe_to_retry: false };
const refusal = { schema_version: schema, ok: false, error: { code: "resume-source-live", message: "a managed source conversation still has a live or busy writer", details: terminal } };

async function fixture(providerOwner: string | null = "owner", permissions: string[] = [], accountField: unknown = true, extensions: EdgeExtension[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "resume-relay-"));
  const db = join(dir, "access.sqlite");
  const calls: { machine: string; path: string; body: any }[] = [];
  const state = { targetReads: 0, failList: false, status: 200, body: { schema_version: schema, ok: true, data: { agent: "claude", provider_session_id: providerId, machine: "target", account: "work", history_scope: "shared" } } as any, raw: false, omitAccount: false };
  const daemons = await Promise.all(["source", "target", "forbidden"].map(async machine => {
    const server = createServer(async (req, res) => {
      assert.equal(req.headers.authorization, `Bearer ${machine}-operator`);
      if (req.method === "GET") {
        if (machine === "target") {
          state.targetReads++;
          if (state.failList) return void res.writeHead(503).end();
        }
        res.end(JSON.stringify({ ok: true, data: { capabilities: machine === "target" && accountField !== null ? { session_account_field: accountField } : {}, sessions: machine === "source" ? [{ id: "caller", session_incarnation: "caller-inc", status: "running" }] : [] } }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      calls.push({ machine, path: req.url!, body });
      if (req.url === "/resume-preflight/v1" || state.status !== 200) {
        res.writeHead(state.status);
        res.end(state.raw ? "" : JSON.stringify(state.body));
        return;
      }
      const created = { id: body.id, agent: body.agent, session_incarnation: "created-inc", status: "running",
        provider_resume: { provider: body.agent, session_id: providerId },
        claude_account: { schema_version: "agent-session.claude-account.v1", supported: true, state: "bound", selected_account: "work", revision: 1, applied_runtime_id: "created-inc" },
        codex_account: { schema_version: "agent-session.codex-account.v1", supported: true, state: "bound", selected_account: "work", revision: 1, applied_runtime_id: "created-inc" },
      };
      if (state.omitAccount) { delete (created as any).claude_account; delete (created as any).codex_account; }
      res.writeHead(201);
      res.end(JSON.stringify({ ok: true, data: { session: created } }));
    });
    return { name: machine, token: `${machine}-operator`, url: (await listenOnLoopback(server)).base, server };
  }));
  const access = new AccessStore(db);
  access.claimSession({ principalId: "owner", machine: "source", sessionId: "caller", incarnation: "caller-inc" });
  if (providerOwner) access.claimProvider(providerOwner, "target", "claude", providerId);
  access.close();
  const edge = createEdgeServer(makeEdgeConfig({ openAccess: false, multiUser: true, accessDbPath: db,
    principals: [{ id: "owner", token: "browser-owner", machines: ["source", "target"], permissions }],
    machines: daemons.map(({ server: _server, ...machine }) => machine),
    coordinationRelays: [{ machine: "source", token: "source-relay", ingress_token: "source-ingress" }],
  }), { extensions });
  const { base } = await listenOnLoopback(edge);
  const post = async (path: string, body: unknown, token = "source-relay") => {
    const result = await fetch(`${base}/api/coordination/${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: result.status, body: await result.json() as any };
  };
  const ownerPost = async (body: unknown) => {
    const result = await fetch(`${base}/api/sessions/target`, { method: "POST", headers: { authorization: "Bearer browser-owner", "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: result.status, body: await result.json() as any };
  };
  return { calls, state, db, base, post, ownerPost, cleanup: async () => {
    await Promise.all([edge, ...daemons.map(d => d.server)].map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
    rmSync(dir, { recursive: true, force: true });
  } };
}

test("resume preflight relays only the check to the selected daemon without changing ownership", async () => {
  const f = await fixture();
  try {
    const before = readFileSync(f.db);
    for (const scope of [undefined, "account", "shared"]) {
      f.state.body.data.history_scope = scope;
      const result = await f.post("resume-preflight/v1", { ...caller, machine: "target", session });
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, JSON.parse(JSON.stringify(f.state.body)));
      assert.deepEqual(f.calls.at(-1), { machine: "target", path: "/resume-preflight/v1", body: session });
    }
    assert.equal(f.calls.length, 3);
    assert.deepEqual(readFileSync(f.db), before);
  } finally { await f.cleanup(); }
});

test("resume preflight returns typed terminal refusal and rejects older or malformed targets without fallback", async () => {
  const f = await fixture();
  try {
    f.state.status = 409; f.state.body = refusal;
    const denied = await f.post("resume-preflight/v1", { ...caller, machine: "target", session });
    assert.equal(denied.status, 409);
    assert.deepEqual(denied.body, refusal);
    f.state.status = 422;
    f.state.body = { ...refusal, error: { ...refusal.error, code: "resume-account-transition-pending", message: "untrusted target diagnostic" } };
    const pending = await f.post("resume-preflight/v1", { ...caller, machine: "target", session });
    assert.equal(pending.body.error.code, "resume-account-transition-pending");
    assert.deepEqual(pending.body.error.details, terminal);
    assert.doesNotMatch(JSON.stringify(pending.body), /untrusted target diagnostic/);
    for (const [status, body, raw] of [[404, null, true], [405, { ok: false }, false], [200, { ok: true }, false]] as const) {
      f.state.status = status; f.state.body = body; f.state.raw = raw;
      const result = await f.post("resume-preflight/v1", { ...caller, machine: "target", session });
      assert.equal(result.body.schema_version, schema);
      assert.equal(result.body.ok, false);
      assert.equal(result.body.error.code, "resume-unsupported");
      assert.deepEqual(result.body.error.details, terminal);
    }
    f.state.status = 200; f.state.raw = false;
    const data = { agent: "claude", provider_session_id: providerId, machine: "target", account: "work" };
    for (const patch of [{ agent: "codex" }, { provider_session_id: "other" }, { machine: "source" }, { account: "other" }, { account: "" }, { history_scope: "unknown" }]) {
      f.state.body = { schema_version: schema, ok: true, data: { ...data, ...patch } };
      const result = await f.post("resume-preflight/v1", { ...caller, machine: "target", session });
      assert.equal(result.body.error.code, "resume-unsupported");
    }
    assert.equal(f.calls.length, 11);
    assert.ok(f.calls.every(call => call.path === "/resume-preflight/v1"));
  } finally { await f.cleanup(); }
});

test("resume preflight refuses unauthenticated, unowned, stale, forbidden and create-bearing checks before target I/O", async () => {
  const f = await fixture();
  try {
    for (const [body, token, status] of [
      [{ ...caller, machine: "target", session }, "browser-owner", 401],
      [{ ...caller, source_session_id: "unknown", machine: "target", session }, "source-relay", 403],
      [{ ...caller, source_incarnation: "stale", machine: "target", session }, "source-relay", 409],
      [{ ...caller, machine: "forbidden", session }, "source-relay", 403],
      [{ ...caller, machine: "target", session: { ...session, prompt: "never read a prompt" } }, "source-relay", 400],
      [{ ...caller, machine: "target", session: { ...session, resume: "" } }, "source-relay", 400],
      [{ ...caller, machine: "target", session: { agent: "agy", account: "work", resume: providerId } }, "source-relay", 400],
      [{ ...caller, machine: "target", session: { ...session, resume_account_explicit: false } }, "source-relay", 400],
    ] as const) {
      const result = await f.post("resume-preflight/v1", body, token);
      assert.equal(result.status, status);
      assert.equal(result.body.schema_version, schema);
      assert.deepEqual(result.body.error.details, terminal);
    }
    assert.deepEqual(f.calls, []);
  } finally { await f.cleanup(); }
});

test("resume preflight refuses an oversize body as request-too-large and malformed JSON as invalid-request", async () => {
  const f = await fixture();
  try {
    const oversize = await f.post("resume-preflight/v1", { ...caller, machine: "target", session: { ...session, cwd: `/work/${"x".repeat(70_000)}` } });
    assert.equal(oversize.status, 413);
    assert.equal(oversize.body.schema_version, schema);
    assert.equal(oversize.body.error.code, "request-too-large");
    assert.match(oversize.body.error.message, /65536/);
    assert.deepEqual(oversize.body.error.details, terminal);
    const malformed = await fetch(`${f.base}/api/coordination/resume-preflight/v1`, {
      method: "POST",
      headers: { authorization: "Bearer source-relay", "content-type": "application/json" },
      body: "{not json",
    });
    const body = await malformed.json() as { schema_version?: string; error?: { code?: string } };
    assert.equal(malformed.status, 400);
    assert.equal(body.schema_version, schema);
    assert.equal(body.error?.code, "invalid-request");
    assert.deepEqual(f.calls, []);
  } finally { await f.cleanup(); }
});

test("owned resume creates use the dedicated target route and preserve ordinary launch context", async () => {
  const f = await fixture();
  try {
    const lineage = { schema_version: "agent-session.session-lineage.v2", parent: null, opener: null, starter: { kind: "operator", via: "console" } };
    const context = { ...session, workspace: "project.alpha", origin: { parent: { machine: "source", session_id: "caller" } }, lineage, role: "reviewer", title_mode: "pinned", title: "Resumed task", prompt: "Recall the synthetic fact", work: { program: null, issues: [], inherited: true } };
    const result = await f.post("sessions/v1", { ...caller, machine: "target", session: context });
    assert.equal(f.calls[0]?.path, "/sessions/resume/v1");
    assert.equal(result.status, 201, JSON.stringify(result.body));
    assert.equal(f.calls.length, 1);
    const call = f.calls[0]!;
    assert.equal(call.path, "/sessions/resume/v1");
    const { id, ...forwarded } = call.body;
    assert.deepEqual(forwarded, context);
    const access = new AccessStore(f.db);
    try { assert.equal(access.sessionGrant("target", id)?.principalId, "owner"); }
    finally { access.close(); }
  } finally { await f.cleanup(); }
});

test("resume create preserves terminal admission refusals and never falls back to legacy create", async () => {
  const f = await fixture();
  try {
    for (const [status, body, raw] of [[409, refusal, false], [422, { ...refusal, error: { ...refusal.error, code: "resume-account-transition-pending" } }, false], [404, null, true], [405, null, true]] as const) {
      f.state.status = status; f.state.body = body; f.state.raw = raw;
      const result = await f.post("sessions/v1", { ...caller, machine: "target", session });
      assert.equal(result.body.ok, false);
      assert.equal(result.body.error.code, status === 409 ? "resume-source-live" : status === 422 ? "resume-account-transition-pending" : "resume-unsupported");
      assert.deepEqual(result.body.error.details, terminal);
    }
    assert.equal(f.calls.length, 4);
    assert.ok(f.calls.every(call => call.path === "/sessions/resume/v1"));
  } finally { await f.cleanup(); }
});

test("resume checks and creates preserve provider ownership before target I/O", async () => {
  for (const providerOwner of ["other-owner", null]) {
    const f = await fixture(providerOwner);
    try {
      for (const route of ["resume-preflight/v1", "sessions/v1"]) {
        const result = await f.post(route, { ...caller, machine: "target", session });
        assert.equal(result.status, 422);
        assert.deepEqual(result.body, {
          ...(route === "resume-preflight/v1" ? { schema_version: schema } : {}),
          ok: false,
          error: { code: "resume-source-unknown", message: "source account, ownership or stopped-runtime evidence is incomplete", details: terminal },
        });
      }
      assert.deepEqual(f.calls, []);
    } finally { await f.cleanup(); }
  }
});

test("an importing principal can resume an unowned provider conversation", async () => {
  const f = await fixture(null, ["provider_import"]);
  try {
    for (const route of ["resume-preflight/v1", "sessions/v1"]) {
      const result = await f.post(route, { ...caller, machine: "target", session });
      assert.equal(result.status, route === "resume-preflight/v1" ? 200 : 201);
    }
    assert.deepEqual(f.calls.map(call => call.path), ["/resume-preflight/v1", "/sessions/resume/v1"]);
  } finally { await f.cleanup(); }
});

test("resume refuses a conversation another principal's session grant holds", async () => {
  const f = await fixture(null, ["provider_import"]);
  try {
    const access = new AccessStore(f.db);
    access.claimSession({ principalId: "holder", machine: "target", sessionId: "holder-session", incarnation: "holder-inc", provider: "claude", providerSessionId: providerId });
    access.close();
    for (const route of ["resume-preflight/v1", "sessions/v1"]) {
      const result = await f.post(route, { ...caller, machine: "target", session });
      assert.equal(result.status, 422);
      assert.deepEqual(result.body, {
        ...(route === "resume-preflight/v1" ? { schema_version: schema } : {}),
        ok: false,
        error: { code: "resume-source-unknown", message: "source account, ownership or stopped-runtime evidence is incomplete", details: terminal },
      });
    }
    assert.deepEqual(f.calls, []);
  } finally { await f.cleanup(); }
});

test("a registered owner resumes when another principal's session grant names the conversation", async () => {
  const f = await fixture("owner");
  try {
    const access = new AccessStore(f.db);
    access.claimSession({ principalId: "holder", machine: "target", sessionId: "holder-session", incarnation: "holder-inc", provider: "claude", providerSessionId: providerId });
    access.close();
    for (const route of ["resume-preflight/v1", "sessions/v1"]) {
      const result = await f.post(route, { ...caller, machine: "target", session });
      assert.equal(result.status, route === "resume-preflight/v1" ? 200 : 201, JSON.stringify(result.body));
    }
    assert.deepEqual(f.calls.map(call => call.path), ["/resume-preflight/v1", "/sessions/resume/v1"]);
  } finally { await f.cleanup(); }
});

test("owned resume preserves explicit consent independently of the resolved account pin", async () => {
  const f = await fixture();
  try {
    for (const explicit of [false, true]) {
      const result = await f.post("sessions/v1", { ...caller, machine: "target",
        session: { ...session, resume_account_explicit: explicit } });
      assert.equal(result.status, 201);
      const call = f.calls.at(-1)!;
      assert.equal(call.path, "/sessions/resume/v1");
      assert.equal(call.body.account, "work");
      assert.equal(call.body.resume_account_explicit, explicit);
    }
    assert.equal(f.calls.length, 2);
  } finally { await f.cleanup(); }
});

test("resume consent rejects invalid types and consent without resume before target I/O", async () => {
  const f = await fixture();
  try {
    const invalid = [null, "false", "true", 0, 1, {}, []].map(value => ({ ...session, resume_account_explicit: value }));
    for (const body of [...invalid,
      { agent: "claude", account: "work", resume_account_explicit: false },
      { agent: "claude", account: "work", resume_account_explicit: true },
    ]) {
      const result = await f.post("sessions/v1", { ...caller, machine: "target", session: body });
      assert.equal(result.status, 400, JSON.stringify(body));
      assert.equal(result.body.error.code, "invalid-request");
    }
    assert.deepEqual(f.calls, []);
  } finally { await f.cleanup(); }
});


test("only account reaches owner and relay creates, owned resume and preflight", async () => {
  for (const agent of ["claude", "codex"]) {
    const f = await fixture(null, ["provider_import"]);
    try {
      f.state.body.data.agent = agent;
      const create = { agent, account: "work" };
      const selection = { ...create, resume: providerId };
      const check = await f.post("resume-preflight/v1", { ...caller, machine: "target", session: selection });
      assert.equal(check.status, 200);
      assert.deepEqual(check.body, f.state.body);
      assert.deepEqual(f.calls.at(-1), { machine: "target", path: "/resume-preflight/v1", body: selection });
      for (const result of [
        await f.ownerPost(create),
        await f.post("sessions/v1", { ...caller, machine: "target", session: create }),
        await f.post("sessions/v1", { ...caller, machine: "target", session: selection }),
      ]) assert.equal(result.status, 201, JSON.stringify(result.body));
      assert.deepEqual(f.calls.slice(1).map(call => call.path), ["/sessions", "/sessions", "/sessions/resume/v1"]);
      for (const { body } of f.calls) {
        assert.equal(body.account, "work");
        assert.ok(!("claude_account" in body || "codex_account" in body));
      }
    } finally { await f.cleanup(); }
  }
});

test("obsolete account keys require an app update before any target access", async () => {
  const f = await fixture();
  try {
    for (const key of ["claude_account", "codex_account"]) {
      for (const fields of [{ [key]: "work" }, { [key]: null }, { [key]: "work", account: "work" }, { [key]: "work", account: "other" }]) {
        const create = { agent: "claude", ...fields };
        const request = { ...caller, machine: "target", session: { ...create, resume: providerId } };
        const check = await f.post("resume-preflight/v1", request);
        assert.equal(check.body.schema_version, schema);
        assert.deepEqual(check.body.error?.details, terminal);
        assert.equal(check.body.error.code, "resume-unsupported");
        for (const result of [check, await f.ownerPost(create), await f.post("sessions/v1", request),
          await f.post("sessions/v1", { ...request, session: create })]) {
          assert.equal(result.status, 400);
          assert.equal(typeof result.body.error.code, "string");
          assert.match(result.body.error.message, /update.*app/i);
        }
        assert.equal(f.state.targetReads, 0);
        assert.deepEqual(f.calls, []);
      }
    }
  } finally { await f.cleanup(); }
});

test("named operations require positive target support and never retry without an account", async () => {
  for (const flag of [false, "true", null, true]) {
    const f = await fixture("owner", [], flag);
    try {
      f.state.failList = flag === true;
      const create = { agent: "claude", account: "work" };
      const request = { ...caller, machine: "target", session };
      const check = await f.post("resume-preflight/v1", request);
      assert.equal(check.body.schema_version, schema);
      assert.deepEqual(check.body.error?.details, terminal);
      assert.equal(check.body.error.code, f.state.failList ? "resume-preflight-unavailable" : "resume-unsupported");
      for (const result of [check, await f.ownerPost(create), await f.post("sessions/v1", request),
        await f.post("sessions/v1", { ...request, session: create })]) {
        assert.equal(result.status, f.state.failList ? 503 : 422);
        assert.equal(typeof result.body.error.code, "string");
        if (!f.state.failList) assert.match(result.body.error.message, /upgrade.*agent-session/i);
      }
      assert.deepEqual(f.calls, []);
      if (flag === null) {
        assert.equal((await f.ownerPost({ agent: "claude" })).status, 201);
        assert.equal(f.calls.at(-1)?.body.account, undefined);
      }
    } finally { await f.cleanup(); }
  }
});

test("capable daemon must still confirm the selected account on create", async () => {
  const f = await fixture("owner", [], true);
  try {
    f.state.omitAccount = true;
    const result = await f.ownerPost({ agent: "claude", account: "work" });
    assert.equal(result.status, 502);
    assert.equal(result.body.error.code, "claude-account-unsupported-daemon");
  } finally { await f.cleanup(); }
});

test("a resume whose stored account the check refuses is refused in the check and in the create", async () => {
  const seen: unknown[] = [];
  let refuse = true;
  const f = await fixture("owner", [], false, [{ id: "account-policy", checkSessionAccount: request => {
    seen.push(request);
    return refuse ? "account is not registered" : undefined;
  } }]);
  try {
    // No account in the request: the daemon resolves the one the conversation is stored with.
    const stored = { agent: "claude", resume: providerId };
    const check = await f.post("resume-preflight/v1", { ...caller, machine: "target", session: stored });
    assert.equal(check.status, 409);
    assert.deepEqual(check.body, { schema_version: schema, ok: false,
      error: { code: "resume-account-mismatch", message: "account is not registered", details: terminal } });
    const create = await f.post("sessions/v1", { ...caller, machine: "target", session: stored });
    assert.equal(create.status, 409);
    assert.deepEqual(create.body.error, { code: "account-refused", message: "account is not registered" });
    assert.deepEqual(seen, Array(2).fill({ machine: "target", provider: "claude", account: "work" }));
    assert.ok(f.calls.every(call => call.path === "/resume-preflight/v1"), "nothing was resumed");

    refuse = false;
    assert.equal((await f.post("resume-preflight/v1", { ...caller, machine: "target", session: stored })).status, 200);
    assert.equal((await f.post("sessions/v1", { ...caller, machine: "target", session: stored })).status, 201);
    assert.equal(f.calls.at(-1)?.path, "/sessions/resume/v1");
    assert.equal(f.calls.at(-1)?.body.account, undefined, "the resolved account is not sent as a caller's choice");

    // A stored account the daemon cannot resolve answers with the daemon's own refusal.
    Object.assign(f.state, { status: 409, body: refusal });
    const count = f.calls.length;
    const unresolved = await f.post("sessions/v1", { ...caller, machine: "target", session: stored });
    assert.equal(unresolved.status, 409);
    assert.deepEqual(unresolved.body.error, refusal.error);
    assert.deepEqual(f.calls.slice(count).map(call => call.path), ["/resume-preflight/v1"]);
  } finally { await f.cleanup(); }
});
