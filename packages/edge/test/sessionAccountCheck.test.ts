import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import test from "node:test";
import type { EdgeExtension } from "../src/extensions.ts";
import { createEdgeServer } from "../src/server.ts";
import { closeServers, listenOnLoopback, loginCookie, makeEdgeConfig } from "./support.ts";

async function fixture(checks: Array<EdgeExtension["checkSessionAccount"]>) {
  const creates: Array<Record<string, unknown>> = [];
  const switches: Array<Record<string, unknown>> = [];
  const daemon: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk as Buffer));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/sessions") {
        const request = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        creates.push(request);
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, data: { session: { id: "s1", agent: "codex", session_incarnation: "launch-s1",
          ...(typeof request.codex_account === "string" ? { codex_account: {
            schema_version: "agent-session.codex-account.v1", supported: true, state: "bound",
            selected_account: request.codex_account, revision: 1, applied_runtime_id: "launch-s1" } } : {}) } } }));
        return;
      }
      if (req.method === "GET" && req.url === "/sessions") {
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, data: { sessions: [{ id: "s1", agent: "codex", session_incarnation: "launch-s1" }] } }));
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
  return { create, creates, switches, switchAccount, close: () => closeServers(edge, daemon) };
}

test("a refused account never reaches the daemon and answers 409 with the reason", async () => {
  const seen: unknown[] = [];
  const f = await fixture([async request => { seen.push(request); return "account is not registered"; }]);
  try {
    const res = await f.create({ agent: "codex", cwd: "/tmp", codex_account: "gone" });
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
    const res = await f.create({ agent: "claude", cwd: "/tmp", claude_account: "alpha" });
    assert.equal(res.status, 409);
    assert.doesNotMatch(await res.text(), /secret-detail/);
    assert.equal(f.creates.length, 0);
  } finally { f.close(); }
});

test("an allowed account, no account, or no hook creates as before", async () => {
  const calls: unknown[] = [];
  const f = await fixture([async request => { calls.push(request); return undefined; }]);
  try {
    assert.equal((await f.create({ agent: "codex", cwd: "/tmp", codex_account: "ok" })).status, 200);
    assert.equal((await f.create({ agent: "codex", cwd: "/tmp" })).status, 200);
    assert.equal(calls.length, 1);
    assert.equal(f.creates.length, 2);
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
