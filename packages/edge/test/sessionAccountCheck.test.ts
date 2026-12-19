import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import test from "node:test";
import type { EdgeExtension } from "../src/extensions.ts";
import { createEdgeServer } from "../src/server.ts";
import { closeServers, listenOnLoopback, loginCookie, makeEdgeConfig } from "./support.ts";

async function fixture(checks: Array<EdgeExtension["checkSessionAccount"]>) {
  const creates: Array<Record<string, unknown>> = [];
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
  return { create, creates, close: () => closeServers(edge, daemon) };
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
