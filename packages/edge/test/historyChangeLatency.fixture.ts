// Reproducible latency fixture: transcript append -> edge resource event, for the
// fixed 3 s poll (daemon without the history change stream) versus the push path
// (fake producer implementing the history change stream v1 contract).
// Synthetic data only. Run: NODE_OPTIONS=--conditions=source node test/historyChangeLatency.fixture.ts
import { createServer, type ServerResponse } from "node:http";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const ROUNDS = 12;
const SPACING_MS = 1100; // not a multiple of the 3 s poll, so writes sample many poll phases
const event = (id: string, kind: string) => `event: history-change\nid: c\ndata: ${JSON.stringify({
  schema_version: "agent-session.history-change.v1", history_id: id, kind })}\n\n`;
const pct = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(p * values.length) - 1)]!;

async function runCase(push: boolean, conversations: number, active = conversations, rounds = ROUNDS, spacingMs = SPACING_MS) {
  const ids = Array.from({ length: conversations }, (_, index) => `history-${index}`);
  const rows = new Map(ids.map((id) => [id, [] as string[]]));
  const streams = new Map<string, ServerResponse>();
  let messageReads = 0;
  const daemon = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const match = /^\/history\/sessions\/([^/]+)\/(events\/v1|messages)$/.exec(url.pathname);
    const id = match ? decodeURIComponent(match[1]!) : "";
    if (!match || !rows.has(id)) { res.writeHead(404).end(); return; }
    if (match[2] === "events/v1") {
      if (!push) { res.writeHead(422, { "content-type": "application/json" }).end("{}"); return; }
      res.writeHead(200, { "content-type": "text/event-stream" });
      streams.set(id, res); res.write(event(id, "sync")); return;
    }
    messageReads += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, data: { messages: rows.get(id)!.map((text, index) => ({ id: `m${index}`, role: "assistant", text })) } }));
  });
  const upstream = await listenOnLoopback(daemon);
  const edge = createEdgeServer(makeEdgeConfig({ machines: [{ name: "host", url: upstream.base, token: "fixture" }] }));
  const { base } = await listenOnLoopback(edge);
  const controller = new AbortController();
  const params = new URLSearchParams({ resources: "", conversation_snapshots: "1",
    conversations: JSON.stringify(ids.map((id) => ({ machine: "host", id }))) });
  const response = await fetch(`${base}/api/resources/events?${params}`, { signal: controller.signal });
  const reader = response.body!.getReader();
  const written = new Map<string, number>();
  const latencies: number[] = [];
  const decoder = new TextDecoder();
  void (async () => {
    let buffer = "";
    for (;;) {
      const chunk = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value);
      const frames = buffer.split("\n\n"); buffer = frames.pop()!;
      const now = performance.now();
      for (const frame of frames) for (const [key, start] of written) {
        if (frame.includes(`"${key}"`)) { latencies.push(now - start); written.delete(key); }
      }
    }
  })();
  await new Promise((resolve) => setTimeout(resolve, 1500)); // initial reads and stream connections settle
  const readsBefore = messageReads;
  const windowStart = performance.now();
  for (let round = 0; round < rounds; round += 1) {
    for (const id of ids.slice(0, active)) {
      const text = `${id}-round-${round}`;
      rows.get(id)!.push(text);
      written.set(text, performance.now());
      streams.get(id)?.write(event(id, "changed"));
    }
    await new Promise((resolve) => setTimeout(resolve, spacingMs));
  }
  await new Promise((resolve) => setTimeout(resolve, push ? 500 : 3500));
  const seconds = (performance.now() - windowStart) / 1000;
  const reads = messageReads - readsBefore;
  controller.abort(); await reader.cancel().catch(() => {});
  for (const stream of streams.values()) stream.destroy();
  edge.closeAllConnections(); daemon.closeAllConnections();
  await Promise.all([edge, daemon].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  return { mode: push ? "push" : "poll", conversations, active, total_reads: reads, samples: latencies.length, missed: written.size,
    p50_ms: Math.round(pct(latencies, 0.5)), p95_ms: Math.round(pct(latencies, 0.95)),
    daemon_reads_per_conversation_per_s: +(reads / conversations / seconds).toFixed(2) };
}

const results = [];
for (const conversations of [1, 8]) for (const push of [false, true]) results.push(await runCase(push, conversations));
console.table(results);
// Realistic mix: 8 conversations open, 2 with an active turn for 60 s (a write every 700 ms,
// faster than the 1 s push cap), 6 idle. Push total reads must not exceed poll total reads.
const mix = [];
for (const push of [false, true]) mix.push(await runCase(push, 8, 2, 86, 700));
console.table(mix);
if (mix[1]!.total_reads > mix[0]!.total_reads) { console.error("push read total exceeds poll"); process.exitCode = 1; }
