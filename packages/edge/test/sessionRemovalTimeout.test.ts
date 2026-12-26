import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { createEdgeServer } from "../src/server.ts";
import { closeServers, listenOnLoopback, makeEdgeConfig } from "./support.ts";

// #1501: a session delete or archive can wait for a conversation-archive job
// before it stops the runtime, so the daemon may need about 14 seconds.

const deleted = { id: "s1", deleted: true, killed: true, cleanup_pending: false };
const REMOVALS = [
  { name: "delete", method: "DELETE", path: "/sessions/s1", body: undefined, data: { deleted } },
  {
    name: "archive", method: "POST", path: "/sessions/s1/archive",
    body: { expected_session_incarnation: "launch-1" },
    data: {
      archived: {
        history_id: "h-1", provider: "codex", provider_session_id: "provider-1", cwd: "/repo/example",
        created_at: "2026-08-30T00:00:00Z", updated_at: "2026-08-31T00:00:00Z",
      },
      deleted,
    },
  },
  {
    name: "maintenance delete", method: "POST", path: "/sessions/s1/maintenance/actions",
    body: {
      operation: "delete", action: "retry_delete", confirmed: true, expected_session_incarnation: "launch-1",
      expected_session_generation: 1, expected_preview_digest: `sha256:${"8".repeat(64)}`,
    },
    data: { maintenance_result: {
      schema_version: "agent-session.session-maintenance.v1", session_id: "s1", operation: "delete",
      action: "retry_delete", outcome: "deleted", session_incarnation: null, session_generation: null,
      status: "deleted", cleanup_pending: false,
    } },
  },
] as const;

/** Runs one removal against a daemon that takes `daemonMs` of fake time to answer it. */
async function remove(t: TestContext, removal: typeof REMOVALS[number], daemonMs: number) {
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method !== removal.method || req.url !== removal.path) {
      res.writeHead(404);
      res.end(JSON.stringify({ ok: false, error: { code: "session-not-found" } }));
      return;
    }
    calls += 1;
    t.mock.timers.tick(daemonMs);
    res.end(JSON.stringify({ ok: true, data: removal.data }));
  });
  const { base: daemonBase } = await listenOnLoopback(daemon);
  const edge = createEdgeServer(makeEdgeConfig({
    machines: [{ name: "maple", url: daemonBase, token: "machine-secret" }],
  }));
  const { base } = await listenOnLoopback(edge);
  try {
    const response = await fetch(`${base}/api${removal.path.replace("/sessions/", "/sessions/maple/")}`, {
      method: removal.method,
      headers: { origin: base, "content-type": "application/json" },
      ...(removal.body ? { body: JSON.stringify(removal.body) } : {}),
    });
    return { status: response.status, body: await response.json() as { ok: boolean }, calls };
  } finally {
    closeServers(edge, daemon);
  }
}

for (const removal of REMOVALS) {
  test(`session ${removal.name} succeeds when the daemon answers after 14 seconds`, async (t) => {
    const { status, body, calls } = await remove(t, removal, 14_000);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(calls, 1);
  });

  test(`session ${removal.name} ends at its budget and is not sent again`, async (t) => {
    const { status, body, calls } = await remove(t, removal, 25_000);
    assert.equal(status, 504, JSON.stringify(body));
    assert.equal(calls, 1);
  });
}
