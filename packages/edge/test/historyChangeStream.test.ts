import { strict as assert } from "node:assert";
import { test } from "node:test";
import { followHistoryChanges, type HistoryChangeControl } from "../src/historyChangeStream.ts";

const machine = { url: "http://daemon.example", token: "fixture-token" };
const enc = new TextEncoder();
const frame = (kind: string, id = "history/1") => `event: history-change\nid: c1\ndata: ${JSON.stringify({
  schema_version: "agent-session.history-change.v1", history_id: id, kind })}\n\n`;

// Fake producer for the frozen history change stream contract: each connection
// is scripted as a status plus a body controller the test drives.
function producer(script: Array<{ status: number; stream?: boolean }>) {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const writers: Array<ReadableStreamDefaultController<Uint8Array>> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: new Headers(init.headers) });
    const step = script[calls.length - 1] ?? { status: 429 };
    if (step.status !== 200) return new Response(JSON.stringify({ ok: false }), { status: step.status });
    const body = new ReadableStream<Uint8Array>({
      start(controller) { writers.push(controller); },
    });
    init.signal?.addEventListener("abort", () => { try { writers.at(-1)?.error(new DOMException("aborted", "AbortError")); } catch {} });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return { calls, writers, fetchImpl };
}
function control() {
  const abort = new AbortController();
  const log: string[] = [];
  const value: HistoryChangeControl = {
    signal: abort.signal,
    changed: () => log.push("changed"),
    setHealthy: (healthy) => log.push(healthy ? "healthy" : "unhealthy"),
  };
  return { abort, log, value };
}
const tick = async () => { for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };
const instantSleep = (delays: number[]) => async (ms: number) => { delays.push(ms); await new Promise<void>((resolve) => setImmediate(resolve)); };
async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 5));
  assert.ok(condition(), "condition not reached");
}

test("sync and changed events wake the watcher and mark the stream healthy", async () => {
  const fake = producer([{ status: 200 }]);
  const c = control();
  const done = followHistoryChanges(machine, "history/1", c.value, { fetchImpl: fake.fetchImpl, sleep: instantSleep([]) });
  await tick();
  assert.equal(fake.calls[0]!.url, "http://daemon.example/history/sessions/history%2F1/events/v1");
  assert.equal(fake.calls[0]!.headers.get("authorization"), "Bearer fixture-token");
  fake.writers[0]!.enqueue(enc.encode(": heartbeat\n\n" + frame("sync") + frame("changed")));
  await tick();
  assert.deepEqual(c.log, ["healthy", "changed", "changed"]);
  c.abort.abort(); await done;
});

test("events for another identity or schema are ignored", async () => {
  const fake = producer([{ status: 200 }]);
  const c = control();
  const done = followHistoryChanges(machine, "history/1", c.value, { fetchImpl: fake.fetchImpl, sleep: instantSleep([]) });
  await tick();
  fake.writers[0]!.enqueue(enc.encode(frame("changed", "other")
    + `event: history-change\ndata: {"schema_version":"v0","history_id":"history/1","kind":"changed"}\n\n`));
  await tick();
  assert.deepEqual(c.log, []);
  c.abort.abort(); await done;
});

test("422 unsupported ends the follower after one attempt so polling stays unchanged", async () => {
  const fake = producer([{ status: 422 }]);
  const c = control();
  const delays: number[] = [];
  await followHistoryChanges(machine, "history/1", c.value, { fetchImpl: fake.fetchImpl, sleep: instantSleep(delays) });
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(c.log, []);
  assert.deepEqual(delays, []);
});

test("429 capacity backs off no faster than the poll interval, growing, then recovers", async () => {
  const fake = producer([{ status: 429 }, { status: 429 }, { status: 200 }]);
  const c = control();
  const delays: number[] = [];
  const done = followHistoryChanges(machine, "history/1", c.value, { fetchImpl: fake.fetchImpl, sleep: instantSleep(delays) });
  try { await until(() => fake.writers.length === 1); } catch (error) { c.abort.abort(); throw error; }
  assert.equal(fake.calls.length, 3);
  assert.ok(delays[0]! >= 3000, "first retry is no sooner than one poll interval");
  assert.ok(delays[1]! > delays[0]!, "backoff grows");
  fake.writers[0]!.enqueue(enc.encode(frame("sync")));
  await tick();
  assert.deepEqual(c.log, ["healthy", "changed"]);
  c.abort.abort(); await done;
});

test("EOF and heartbeat silence reconnect; the new sync wakes the watcher again", async () => {
  const fake = producer([{ status: 200 }, { status: 200 }, { status: 200 }]);
  const c = control();
  const delays: number[] = [];
  const done = followHistoryChanges(machine, "history/1", c.value,
    { fetchImpl: fake.fetchImpl, sleep: instantSleep(delays), readIdleTimeoutMs: 40 });
  await tick();
  fake.writers[0]!.enqueue(enc.encode(frame("sync")));
  fake.writers[0]!.close();
  try { await until(() => fake.calls.length === 2); } catch (error) { c.abort.abort(); throw error; }
  assert.equal(fake.calls.length, 2, "EOF reconnects");
  assert.deepEqual(c.log.slice(0, 3), ["healthy", "changed", "unhealthy"]);
  fake.writers[1]!.enqueue(enc.encode(frame("sync")));
  try { await until(() => fake.calls.length === 3); } catch (error) { c.abort.abort(); throw error; }
  assert.equal(fake.calls.length, 3, "idle silence past the heartbeat window reconnects");
  assert.equal(c.log.filter((entry) => entry === "changed").length, 2);
  assert.equal(c.log.at(-1), "unhealthy");
  c.abort.abort(); await done;
});
