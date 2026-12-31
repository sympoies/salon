import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import test from "node:test";
import type { EdgeExtension } from "../src/extensions.ts";
import { createEdgeServer } from "../src/server.ts";
import { closeServers, listenOnLoopback, loginCookie, makeEdgeConfig } from "./support.ts";

async function fixture(checks: Array<EdgeExtension["checkSessionAccount"]>) {
  const creates: Array<Record<string, unknown>> = [];
  const switches: Array<Record<string, unknown>> = [];
  const resumes: string[] = [];
  const daemonState: { capabilities?: Record<string, unknown>; sessions: Array<Record<string, unknown>>; createError?: { status: number; code: string } } = {
    capabilities: { session_account_field: true },
    sessions: [{ id: "s1", agent: "codex", session_incarnation: "launch-s1" }],
  };
  const daemon: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk as Buffer));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/sessions") {
        const request = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        creates.push(request);
        if (daemonState.createError) {
          res.writeHead(daemonState.createError.status);
          res.end(JSON.stringify({ ok: false, error: { code: daemonState.createError.code, message: "broker text /private/path" } }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, data: { session: { id: "s1", agent: request.agent, session_incarnation: "launch-s1",
          ...(request.agent === "codex" && typeof request.account === "string" ? { codex_account: {
            schema_version: "agent-session.codex-account.v1", supported: true, state: "bound",
            selected_account: request.account, revision: 1, applied_runtime_id: "launch-s1" } } : {}) } } }));
        return;
      }
      if (req.method === "GET" && req.url === "/sessions") {
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, data: { capabilities: daemonState.capabilities, sessions: daemonState.sessions } }));
        return;
      }
      if (req.method === "POST" && /^\/sessions\/[^/]+\/(resume|maintenance\/actions)$/.test(req.url ?? "")) {
        resumes.push(req.url!);
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, data: {} }));
        return;
      }
      if (req.method === "PUT" && req.url === "/sessions/s1/account") {
        switches.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, data: { session: { id: "s1", agent: "codex", session_incarnation: "launch-s1" } } }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ ok: false }));
    });
  });
  const { port } = await listenOnLoopback(daemon);
  const edge = createEdgeServer(
    makeEdgeConfig({ clientToken: "client-secret", openAccess: false,
      machines: [{ name: "maple", url: `http://127.0.0.1:${port}`, token: "machine-secret" }] }),
    { extensions: checks.map((checkSessionAccount, index) => ({ id: `check-${index}`, checkSessionAccount })) },
  );
  const { base } = await listenOnLoopback(edge);
  const cookie = await loginCookie(base);
  const create = (body: Record<string, unknown>) => fetch(`${base}/api/sessions/maple`, {
    method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const switchAccount = (id: string, account: string) => fetch(`${base}/api/sessions/maple/${id}/account`, {
    method: "PUT", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ account, expected_session_incarnation: "launch-s1" }),
  });
  const post = (path: string, body: unknown) => fetch(`${base}/api/sessions/maple/${path}`, {
    method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { create, creates, daemonState, post, resumes, switches, switchAccount, close: () => closeServers(edge, daemon) };
}

test("a refused account never reaches the daemon and answers 409 with the reason", async () => {
  const seen: unknown[] = [];
  const f = await fixture([async request => { seen.push(request); return "account is not registered"; }]);
  try {
    const res = await f.create({ agent: "codex", cwd: "/tmp", account: "gone" });
    assert.equal(res.status, 409);
    const body = await res.json() as { error: { code: string; message: string } };
    assert.equal(body.error.code, "account-refused");
    assert.equal(body.error.message, "account is not registered");
    assert.deepEqual(seen, [{ machine: "maple", provider: "codex", account: "gone" }]);
    assert.equal(f.creates.length, 0);
  } finally { f.close(); }
});

test("a throwing check fails closed without leaking its text", async () => {
  const f = await fixture([() => { throw new Error("secret-detail"); }]);
  try {
    const res = await f.create({ agent: "claude", cwd: "/tmp", account: "alpha" });
    assert.equal(res.status, 409);
    assert.doesNotMatch(await res.text(), /secret-detail/);
    assert.equal(f.creates.length, 0);
  } finally { f.close(); }
});

test("an allowed account and an allowed host default both create", async () => {
  const seen: unknown[] = [];
  const f = await fixture([async request => { seen.push(request); return undefined; }]);
  try {
    assert.equal((await f.create({ agent: "codex", cwd: "/tmp", account: "ok" })).status, 200);
    assert.equal((await f.create({ agent: "codex", cwd: "/tmp" })).status, 200);
    assert.deepEqual(seen, [{ machine: "maple", provider: "codex", account: "ok" }, { machine: "maple", provider: "codex", account: null }]);
    assert.equal(f.creates.length, 2);
  } finally { f.close(); }
});

test("a create or history import on a refused host default never reaches the daemon", async () => {
  const f = await fixture([request => request.account === null ? "the default account is not registered" : undefined]);
  try {
    for (const body of [
      { agent: "claude", cwd: "/tmp" },
      { agent: "codex", cwd: "/tmp" },
      { agent: "claude", provider_resume_id: "a18a563c-3913-4f21-a82a-7ca859b94a04" },
    ]) {
      const refused = await f.create(body);
      assert.equal(refused.status, 409, JSON.stringify(body));
      assert.deepEqual((await refused.json() as { error: unknown }).error,
        { code: "account-refused", message: "the default account is not registered" });
    }
    assert.equal(f.creates.length, 0);
    // The Claude launch profile owns its login, so the refusal is about the profile, not the host default.
    const profiled = await f.create({ agent: "claude", cwd: "/tmp", agent_profile: "missing" });
    assert.equal((await profiled.json() as { error: { code: string } }).error.code, "agent-profile-unavailable");
  } finally { f.close(); }
});

test("a Claude account the broker rejects at create is a 422 that names the cause", async () => {
  const f = await fixture([]);
  try {
    f.daemonState.createError = { status: 500, code: "claude-account-broker-rejected" };
    const refused = await f.create({ agent: "claude", cwd: "/tmp", account: "gone" });
    assert.equal(refused.status, 422);
    assert.deepEqual((await refused.json() as { error: unknown }).error,
      { code: "claude-account-broker-rejected", message: "the Claude account broker rejected the account" });
    f.daemonState.createError = { status: 500, code: "claude-account-broker-timeout" };
    assert.equal((await f.create({ agent: "claude", cwd: "/tmp", account: "ok" })).status, 500, "other broker failures stay server errors");
  } finally { f.close(); }
});

const claude = (selected?: string, next?: string) => ({ schema_version: "agent-session.claude-account.v1", supported: true,
  state: selected ? "bound" : "unbound", ...(selected ? { selected_account: selected } : {}), revision: 1,
  ...(next ? { next: { account: next, revision: 2, state: "queued" } } : {}) });
const recover = { operation: "resume", action: "retry_resume", expected_session_incarnation: "launch-s1",
  expected_session_generation: 1, expected_preview_digest: `sha256:${"a".repeat(64)}` };

test("resuming a stored session asks the check with the account the resume applies", async () => {
  const seen: Array<string | null> = [];
  const f = await fixture([request => {
    seen.push(request.account);
    return request.account === "ok" ? undefined : "account is not registered";
  }]);
  try {
    const stored = (fields: Record<string, unknown>) => {
      f.daemonState.sessions = [{ id: "s1", session_incarnation: "launch-s1", status: "stopped", ...fields }];
    };
    for (const [path, body] of [["s1/resume", {}], ["s1/maintenance/actions", recover],
      ["s1/maintenance/actions", { ...recover, action: "terminate_runtime_then_resume", confirmed: true }]] as const) {
      stored({ agent: "claude", claude_account: claude("gone") });
      const refused = await f.post(path, body);
      assert.equal(refused.status, 409, path);
      assert.deepEqual((await refused.json() as { error: unknown }).error, { code: "account-refused", message: "account is not registered" });
      // A queued switch replaces the bound account at resume, in both directions.
      stored({ agent: "claude", claude_account: claude("ok", "gone") });
      assert.equal((await f.post(path, body)).status, 409, path);
      // An unbound session resumes on the host default.
      stored({ agent: "claude", claude_account: claude() });
      assert.equal((await f.post(path, body)).status, 409, path);
      assert.deepEqual(f.resumes, [], path);
      stored({ agent: "claude", claude_account: claude("gone", "ok") });
      await f.post(path, body);
      stored({ agent: "codex", codex_account: { schema_version: "agent-session.codex-account.v1", supported: true, state: "bound", selected_account: "ok", revision: 1, applied_runtime_id: "launch-s1" } });
      await f.post(path, body);
      assert.equal(f.resumes.length, 2, path);
      assert.deepEqual(seen.splice(0), ["gone", "gone", null, "ok", "ok"], path);
      f.resumes.length = 0;
    }
  } finally { f.close(); }
});

test("a resume of a session the listing does not contain never reaches the daemon when a check exists", async () => {
  const f = await fixture([async () => undefined]);
  try {
    // The daemon also accepts a unique id prefix, so an unlisted id can still name a stored session.
    f.daemonState.sessions = [{ id: "s1-full", agent: "claude", session_incarnation: "launch-s1", claude_account: claude("ok") }];
    for (const [path, body] of [["s1/resume", {}], ["s1/maintenance/actions", recover]] as const) {
      const refused = await f.post(path, body);
      assert.equal(refused.status, 409, path);
      assert.deepEqual((await refused.json() as { error: unknown }).error, { code: "account-refused", message: "account check unavailable" });
    }
    assert.deepEqual(f.resumes, []);
  } finally { f.close(); }
});

const codex = (state: "bound" | "failed" | "unbound", selected?: string, next?: Record<string, unknown>) => ({
  schema_version: "agent-session.codex-account.v1", supported: true, state, revision: selected ? 1 : 0,
  ...(selected ? { selected_account: selected } : {}),
  ...(state === "bound" ? { applied_runtime_id: "launch-s1" } : {}),
  ...(state === "failed" ? { failure_reason: selected ? "apply_failed" : "binding_invalid" } : {}),
  ...(next ? { next } : {}) });

test("a stored Codex session asks about every account its resume runs on", async () => {
  const queued = (account: string) => ({ account, revision: 2, state: "queued" });
  const applying = (account: string) => ({ account, revision: 2, state: "applying" });
  const dead = { account: "gone", revision: 2, state: "failed", failure_reason: "apply_failed" };
  let seen: Array<string | null> = [];
  const f = await fixture([request => {
    seen.push(request.account);
    return request.account === "gone" ? "account is not registered" : undefined;
  }]);
  try {
    for (const [name, account, asked, status] of [
      ["a failed binding is replaced by the queued account", codex("failed", "ok", queued("gone")), ["gone"], 409],
      ["a failed binding does not block the queued account", codex("failed", "gone", queued("ok")), ["ok"], 200],
      ["an interrupted switch does not retry the failed binding", codex("failed", "gone", applying("ok")), ["ok"], 200],
      ["an interrupted switch is asked about over a failed binding", codex("failed", "ok", applying("gone")), ["gone"], 409],
      ["a failed binding with nothing queued is retried", codex("failed", "gone"), ["gone"], 409],
      ["a bound session starts on its account and then switches", codex("bound", "ok", queued("gone")), ["ok", "gone"], 409],
      ["a bound session is refused before its queued account", codex("bound", "gone", queued("ok")), ["gone"], 409],
      ["an unbound session starts on the host default and then switches", codex("unbound", undefined, queued("ok")), [null, "ok"], 200],
      ["a failed switch is never applied", codex("bound", "ok", dead), ["ok"], 200],
    ] as const) {
      seen = [];
      f.resumes.length = 0;
      f.daemonState.sessions = [{ id: "s1", agent: "codex", session_incarnation: "launch-s1", codex_account: account }];
      assert.equal((await f.post("s1/resume", {})).status, status, name);
      assert.deepEqual(seen, asked, name);
      assert.equal(f.resumes.length, status === 200 ? 1 : 0, name);
    }
  } finally { f.close(); }
});

test("a stored account the daemon reports as unreadable is refused without asking about the host default", async () => {
  const seen: unknown[] = [];
  const f = await fixture([async request => { seen.push(request); return undefined; }]);
  try {
    const invalidNext = { revision: 0, state: "failed", failure_reason: "next_invalid" };
    for (const [name, fields] of [
      ["Claude binding", { agent: "claude", claude_account: { ...claude(), state: "failed", revision: 0, failure_reason: "binding_invalid" } }],
      ["Codex binding", { agent: "codex", codex_account: codex("failed") }],
      ["Claude queued switch", { agent: "claude", claude_account: { ...claude("ok"), state: "failed", failure_reason: "next_invalid", next: invalidNext } }],
      ["Codex queued switch", { agent: "codex", codex_account: codex("bound", "ok", invalidNext) }],
      ["unknown schema", { agent: "claude", claude_account: { ...claude("ok"), schema_version: "unknown" } }],
    ] as const) {
      f.daemonState.sessions = [{ id: "s1", session_incarnation: "launch-s1", ...fields }];
      const refused = await f.post("s1/resume", {});
      assert.equal(refused.status, 409, name);
      assert.equal((await refused.json() as { error: { message: string } }).error.message, "account check unavailable", name);
    }
    assert.deepEqual([seen, f.resumes], [[], []]);
  } finally { f.close(); }
});

test("an account switch asks the check with the session's own provider and a refusal never reaches the daemon", async () => {
  const seen: unknown[] = [];
  const f = await fixture([async request => { seen.push(request); return request.account === "gone" ? "account is not registered" : undefined; }]);
  try {
    const refused = await f.switchAccount("s1", "gone");
    assert.equal(refused.status, 409);
    assert.equal((await refused.json() as { error: { code: string } }).error.code, "account-refused");
    assert.equal(f.switches.length, 0);
    await f.switchAccount("s1", "ok");
    assert.equal(f.switches.length, 1);
    assert.deepEqual(seen, [{ machine: "maple", provider: "codex", account: "gone" }, { machine: "maple", provider: "codex", account: "ok" }]);
  } finally { f.close(); }
});

test("a switch of a session whose provider cannot be read is refused when a check exists, and unchecked without one", async () => {
  const checked = await fixture([async () => undefined]);
  try {
    const refused = await checked.switchAccount("missing", "ok");
    assert.equal(refused.status, 409);
    assert.equal(checked.switches.length, 0);
  } finally { checked.close(); }
  const plain = await fixture([]);
  try {
    await plain.switchAccount("s1", "ok");
    assert.equal(plain.switches.length, 1);
  } finally { plain.close(); }
});

test("browser create diagnostics name only the rejected field", async () => {
  const f = await fixture([]);
  try {
    for (const field of ["account", "cwd", "agent_profile", "session_mode", "agent_args", "provider_resume_id", "resume_id"]) {
      const response = await f.create({ agent: "agy", [field]: { private: true } });
      assert.equal(response.status, 422);
      const body = await response.json() as { error: { message: string } };
      assert.equal(body.error.message, "invalid create-session field: " + field);
    }
    assert.equal(f.creates.length, 0);
  } finally { f.close(); }
});

test("browser agy creates check only selected logins and never downgrade a selection", async () => {
  const seen: unknown[] = [];
  const f = await fixture([request => {
    seen.push(request);
    if (request.account === "blocked") return "denied";
    if (request.account === "broken") throw new Error("private");
    return undefined;
  }]);
  try {
    assert.equal((await f.create({ agent: "agy" })).status, 200);
    assert.deepEqual(seen, []);
    f.daemonState.capabilities = { session_account_field: true, agy_create: true };
    const selected = { agent: "agy", account: "example" };
    const unsupported = await f.create(selected);
    assert.equal(unsupported.status, 409);
    assert.equal((await unsupported.json() as any).error.code, "agy-account-unsupported");
    f.daemonState.capabilities = { agy_create_account: true };
    assert.equal((await f.create(selected)).status, 200);
    assert.deepEqual(seen.at(-1), { machine: "maple", provider: "agy", account: "example" });
    for (const account of ["blocked", "broken"]) {
      const response = await f.create({ ...selected, account });
      assert.equal(response.status, 409);
      assert.equal((await response.json() as any).error.code, "account-refused");
    }
    assert.equal(f.creates.length, 2);
    assert.equal(Object.hasOwn(f.creates[0]!, "account"), false);
    assert.equal(f.creates[1]!.account, "example");
    assert.equal(Object.hasOwn(f.creates[1]!, "agy_account"), false);
  } finally { f.close(); }
});
