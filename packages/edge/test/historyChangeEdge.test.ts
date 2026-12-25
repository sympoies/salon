import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, loginCookie, makeEdgeConfig } from "./support.ts";

// Fake daemon: serves the messages GET and, when `stream` is a status/handler,
// the frozen history change stream. Counts reads so tests can bound the rate.
async function fakeDaemon(streamStatus: number) {
  let text = "first";
  const reads: number[] = [];
  const streams: ServerResponse[] = [];
  const auth: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/history/sessions/history/events/v1") {
      auth.push(req.headers.authorization);
      if (streamStatus !== 200) { res.writeHead(streamStatus, { "content-type": "application/json" }); res.end('{"ok":false}'); return; }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "private, no-store" });
      streams.push(res);
      res.write(emit("sync"));
      return;
    }
    assert.equal(url.pathname, "/history/sessions/history/messages");
    reads.push(Date.now());
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, data: { messages: [{ id: "a1", role: "assistant", text }] } }));
  });
  const { base } = await listenOnLoopback(server);
  return {
    base, reads, streams, auth,
    setText(value: string) { text = value; },
    emitChanged() { for (const stream of streams) stream.write(emit("changed")); },
    async close() { for (const stream of streams) stream.destroy(); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); },
  };
}
const emit = (kind: string) => `event: history-change\nid: c\ndata: ${JSON.stringify({ schema_version: "agent-session.history-change.v1", history_id: "history", kind })}\n\n`;

async function openEdge(daemonBase: string) {
  const edge = createEdgeServer(makeEdgeConfig({ machines: [{ name: "host", url: daemonBase, token: "daemon-token" }] }));
  const { base } = await listenOnLoopback(edge);
  const follower = await openFollower(base);
  return { next: follower.next, async close() { await follower.close(); edge.closeAllConnections(); await new Promise<void>((r) => edge.close(() => r())); } };
}

async function openFollower(base: string, cookie = "") {
  const params = new URLSearchParams({ resources: "", conversations: JSON.stringify([{ machine: "host", id: "history" }]), conversation_snapshots: "1" });
  const controller = new AbortController();
  const response = await fetch(`${base}/api/resources/events?${params}`, { headers: { cookie }, signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async (match: RegExp, timeoutMs: number): Promise<string | null> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = buffer.match(match);
      if (found) { buffer = buffer.slice(found.index! + found[0].length); return found[0]; }
      const left = deadline - Date.now();
      if (left <= 0) return null;
      const result = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), left))]);
      if (result === null) return null;
      if (result.done) return null;
      buffer += decoder.decode(result.value);
    }
  };
  // Everything not yet matched, until the edge ends the stream or the time is up.
  const rest = async (timeoutMs: number): Promise<{ text: string; closed: boolean }> => {
    const timeout = new Promise<null>((r) => setTimeout(() => r(null), timeoutMs));
    for (;;) {
      const result = await Promise.race([reader.read(), timeout]);
      if (!result || result.done) return { text: buffer, closed: result !== null };
      buffer += decoder.decode(result.value);
    }
  };
  return { next, rest, async close() { controller.abort(); await reader.cancel().catch(() => {}); } };
}

test("a history change event, not a poll, pushes the new message", { timeout: 40_000 }, async () => {
  const daemon = await fakeDaemon(200);
  const edge = await openEdge(daemon.base);
  try {
    assert.ok(await edge.next(/event: changed\ndata: [^\n]*first[^\n]*\n\n/, 10_000), "initial page arrives");
    // The stream's sync event causes one more read. After it, a healthy stream
    // leaves only the 30 s reconcile, so no read may follow within the 3 s poll.
    for (const deadline = Date.now() + 10_000; daemon.reads.length < 2 && Date.now() < deadline;) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 3500));
    assert.equal(daemon.reads.length, 2, "only the initial and sync reads happen without a change event");
    daemon.setText("second");
    daemon.emitChanged();
    // Ends well before the 30 s reconcile, so only the event can deliver the page.
    assert.ok(await edge.next(/event: changed\ndata: [^\n]*second[^\n]*\n\n/, 10_000), "pushed page arrives");
    assert.deepEqual(daemon.auth, ["Bearer daemon-token"]);
  } finally { await edge.close(); await daemon.close(); }
});

test("422 unsupported keeps the 3 s poll and never retries the stream", { timeout: 15_000 }, async () => {
  const daemon = await fakeDaemon(422);
  const edge = await openEdge(daemon.base);
  try {
    assert.ok(await edge.next(/first/, 3000));
    daemon.setText("polled");
    const started = Date.now();
    assert.ok(await edge.next(/polled/, 5000), "poll still delivers the change");
    assert.ok(Date.now() - started > 1500, "no early push without the stream");
    assert.equal(daemon.auth.length, 1, "unsupported is probed once");
  } finally { await edge.close(); await daemon.close(); }
});

test("429 capacity falls back to polling at no more than today's read rate", { timeout: 20_000 }, async () => {
  const daemon = await fakeDaemon(429);
  const edge = await openEdge(daemon.base);
  try {
    assert.ok(await edge.next(/first/, 3000));
    await new Promise((r) => setTimeout(r, 7000));
    // Initial read + one per 3 s; the stream is retried with backoff, never as a read loop.
    assert.ok(daemon.reads.length <= 4, `${daemon.reads.length} reads in ~7 s`);
    assert.ok(daemon.auth.length <= 2, `${daemon.auth.length} stream attempts back off`);
  } finally { await edge.close(); await daemon.close(); }
});

for (const activity of [true, false]) {
  test(`a follower closes without another frame after its share is revoked, ${activity ? "with" : "without"} later changes`, { timeout: 60_000 }, async () => {
    const daemon = await fakeDaemon(200);
    const directory = mkdtempSync(join(tmpdir(), "history-revocation-"));
    const accessDbPath = join(directory, "access.sqlite");
    const access = new AccessStore(accessDbPath);
    access.claimSession({ principalId: "owner", machine: "host", sessionId: "live", incarnation: "inc", provider: "codex", providerSessionId: "provider" });
    access.claimHistory("owner", "host", "history", "codex", "provider");
    access.beginServiceStart({ relayMachine: "host", serviceId: "service", operationId: "op", sessionId: "live", machine: "host", agent: "codex", fingerprint: "fixture" });
    assert.equal(access.confirmServiceStart("host", "service", "op", "host", "live", "owner", "inc"), true);
    const edge = createEdgeServer(makeEdgeConfig({ openAccess: false, multiUser: true, accessDbPath,
      machines: [{ name: "host", url: daemon.base, token: "daemon-token" }],
      principals: ["owner", "viewer"].map((id) => ({ id, token: `test-${id}`, machines: ["host"], permissions: [] })),
      crossOwnerSessionAccess: [{ owner: "owner", viewer: "viewer", services: [{ relay_machine: "host", service_id: "service", machine: "host" }] }],
    }));
    const { base } = await listenOnLoopback(edge);
    const followers: Array<Awaited<ReturnType<typeof openFollower>>> = [];
    try {
      const viewerCookie = await loginCookie(base, "test-viewer");
      const viewer = await openFollower(base, viewerCookie);
      followers.push(viewer);
      const owner = await openFollower(base, await loginCookie(base, "test-owner"));
      followers.push(owner);
      for (const follower of followers) assert.ok(await follower.next(/event: changed\ndata: [^\n]*first[^\n]*\n\n/, 10_000), "initial page arrives");
      daemon.setText("shared");
      daemon.emitChanged();
      for (const follower of followers) assert.ok(await follower.next(/event: changed\ndata: [^\n]*shared[^\n]*\n\n/, 10_000), "an update arrives while access holds");

      assert.equal(access.revokeSession("owner", "host", "live", "inc"), true);
      if (activity) { daemon.setText("private"); daemon.emitChanged(); }
      // Well before the 30 s reconcile of an idle conversation.
      assert.deepEqual(await viewer.rest(10_000), { text: "", closed: true });
      const status = await fetch(`${base}/api/auth/status`, { headers: { cookie: viewerCookie } });
      assert.equal((await status.json() as { authenticated: boolean }).authenticated, true, "the credential is still valid");

      daemon.setText("owner only");
      daemon.emitChanged();
      assert.ok(await owner.next(/event: changed\ndata: [^\n]*owner only[^\n]*\n\n/, 10_000), "a follower with unchanged access keeps its updates");
    } finally {
      for (const follower of followers) await follower.close();
      edge.closeAllConnections();
      await new Promise<void>((r) => edge.close(() => r()));
      await daemon.close(); access.close(); rmSync(directory, { recursive: true, force: true });
    }
  });
}
