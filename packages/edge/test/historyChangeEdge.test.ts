import { strict as assert } from "node:assert";
import { createServer, type ServerResponse } from "node:http";
import { test } from "node:test";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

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
  const params = new URLSearchParams({ resources: "", conversations: JSON.stringify([{ machine: "host", id: "history" }]), conversation_snapshots: "1" });
  const controller = new AbortController();
  const response = await fetch(`${base}/api/resources/events?${params}`, { signal: controller.signal });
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
  return { next, async close() { controller.abort(); await reader.cancel().catch(() => {}); edge.closeAllConnections(); await new Promise<void>((r) => edge.close(() => r())); } };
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
