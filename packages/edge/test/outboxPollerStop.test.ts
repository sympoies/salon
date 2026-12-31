import { strict as assert } from "node:assert";
import { createServer, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OutboxStore } from "../src/outboxStore.ts";
import { createEdgeServer } from "../src/server.ts";
import { outboxCredentialGeneration, SharedOutboxDispatcher } from "../src/sharedOutbox.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const principal = { id: "open-access", token: "", machines: ["fixture"], permissions: [] as const };
const incarnation = "inc-a";

async function waitOrTimeout(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([promise, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

test("closing the edge aborts an in-flight outbox read and prevents further dispatcher reads", async t => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-stop-read-"));
  const path = join(directory, "state.sqlite");
  let sessionReads = 0;
  let pollAborted = false;
  let edgeClosed = false;
  const afterClose: string[] = [];
  let resolvePollStarted!: () => void;
  const pollStarted = new Promise<void>(resolve => { resolvePollStarted = resolve; });
  let resolvePollClosed!: () => void;
  const pollClosed = new Promise<void>(resolve => { resolvePollClosed = resolve; });
  const heldResponses: ServerResponse[] = [];

  const upstream = createServer((req, res) => {
    const url = req.url ?? "";
    if (edgeClosed) afterClose.push(`${req.method ?? "GET"} ${url}`);
    res.setHeader("content-type", "application/json");
    if (url === "/sessions") {
      sessionReads++;
      // First read validates the PUT admission; second read is the dispatcher's poll.
      if (sessionReads === 1) {
        res.end(JSON.stringify({ ok: true, data: { sessions: [{ id: "session-a", status: "running", agent: "claude", session_incarnation: incarnation }] } }));
        return;
      }
      heldResponses.push(res);
      res.on("close", () => {
        if (!res.writableEnded) {
          pollAborted = true;
          resolvePollClosed();
        }
      });
      resolvePollStarted();
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });

  const up = await listenOnLoopback(upstream);
  const edge = createEdgeServer(makeEdgeConfig({
    accessDbPath: path,
    machines: [{ name: "fixture", url: up.base, token: "synthetic-token" }],
  }), { outboxPollIntervalMs: 20 });
  const { base } = await listenOnLoopback(edge);

  t.after(async () => {
    for (const res of heldResponses) if (!res.writableEnded) res.end();
    if (!edgeClosed) {
      edge.closeAllConnections();
      await new Promise<void>(resolve => edge.close(() => resolve()));
    }
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });

  const response = await fetch(`${base}/api/sessions/fixture/session-a/outbox/intent-a`, {
    method: "PUT",
    headers: { origin: base, "x-console-expected-principal": principal.id, "content-type": "application/json" },
    body: JSON.stringify({ text: "Synthetic reply", expected_session_incarnation: incarnation }),
  });
  assert.equal(response.status, 201);

  await pollStarted;
  edge.closeAllConnections();
  await new Promise<void>(resolve => edge.close(() => resolve()));
  edgeClosed = true;

  // Strictly below observeQueue's 3_000 ms timeout so only an abort from edge close can satisfy this wait.
  await waitOrTimeout(pollClosed, 1_500);
  assert.equal(pollAborted, true, "closing the edge must abort an in-flight outbox read");
  assert.deepEqual(afterClose, [], "no dispatcher read may reach upstream after the edge closes");

  const store = new OutboxStore(path);
  try {
    const row = store.get({ principalId: principal.id, machine: "fixture", sessionId: "session-a", incarnation }, "intent-a");
    assert.equal(row?.state, "queued", "an aborted read must leave the stored outbox row unchanged");
  } finally {
    store.close();
  }
});

test("stopping the dispatcher aborts an in-flight receipt lookup without changing the row or starting new reads", async t => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-stop-lookup-"));
  const path = join(directory, "state.sqlite");
  const store = new OutboxStore(path);
  let lookupAborted = false;
  let stopped = false;
  const afterStop: string[] = [];
  let resolveLookupStarted!: () => void;
  const lookupStarted = new Promise<void>(resolve => { resolveLookupStarted = resolve; });
  let resolveLookupClosed!: () => void;
  const lookupClosed = new Promise<void>(resolve => { resolveLookupClosed = resolve; });
  const heldResponses: ServerResponse[] = [];

  const upstream = createServer((req, res) => {
    const url = req.url ?? "";
    if (stopped) afterStop.push(`${req.method ?? "GET"} ${url}`);
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && url.includes("/prompt/v2/receipts/")) {
      heldResponses.push(res);
      res.on("close", () => {
        if (!res.writableEnded) {
          lookupAborted = true;
          resolveLookupClosed();
        }
      });
      resolveLookupStarted();
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });

  const up = await listenOnLoopback(upstream);
  const machine = { name: "fixture", url: up.base, token: "synthetic-token" };
  const target = { principalId: principal.id, machine: "fixture", sessionId: "session-a", incarnation };
  const generation = outboxCredentialGeneration(principal, machine);
  store.admit(target, "intent-unknown", "Synthetic unknown", generation);
  const claimed = store.claim(store.candidate(target)!, "req-unknown")!;
  store.settle(claimed, null);
  assert.equal(store.get(target, "intent-unknown")?.state, "unknown");

  const dispatcher = new SharedOutboxDispatcher({
    store,
    access: () => ({ machine, principal }),
  });

  t.after(async () => {
    dispatcher.stop();
    for (const res of heldResponses) if (!res.writableEnded) res.end();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const tickPromise = dispatcher.tick();
  await lookupStarted;
  dispatcher.stop();
  stopped = true;
  await tickPromise;

  await waitOrTimeout(lookupClosed, 5_000);
  assert.equal(lookupAborted, true, "stop() must abort an in-flight receipt lookup");
  assert.equal(store.get(target, "intent-unknown")?.state, "unknown", "an aborted receipt lookup must leave the row unchanged");

  await dispatcher.tick();
  assert.deepEqual(afterStop, [], "no dispatcher read may start after stop()");
});

test("stopping the dispatcher does not abort an in-flight submission POST", async t => {
  const directory = mkdtempSync(join(tmpdir(), "outbox-stop-submit-"));
  const path = join(directory, "state.sqlite");
  const store = new OutboxStore(path);
  let postAborted = false;
  let postCompleted = false;
  let resolvePostStarted!: () => void;
  const postStarted = new Promise<void>(resolve => { resolvePostStarted = resolve; });
  let releasePost!: () => void;
  const postGate = new Promise<void>(resolve => { releasePost = resolve; });

  const upstream = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    const url = req.url ?? "";
    if (url === "/ping") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [{ id: "session-a", status: "running", agent: "claude", session_incarnation: incarnation }] } }));
      return;
    }
    if (req.method === "POST" && url.includes("/prompt/v2")) {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw) as { request_id: string };
      res.on("close", () => {
        if (!res.writableEnded) postAborted = true;
      });
      resolvePostStarted();
      await postGate;
      if (res.destroyed) return;
      res.end(JSON.stringify({
        ok: true,
        data: {
          receipt: { request_id: body.request_id, session_id: "session-a", session_incarnation: incarnation, outcome: "submitted", code: null },
          submitted: true,
          session_incarnation: incarnation,
        },
      }));
      postCompleted = true;
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });

  const up = await listenOnLoopback(upstream);
  const machine = { name: "fixture", url: up.base, token: "synthetic-token" };
  const target = { principalId: principal.id, machine: "fixture", sessionId: "session-a", incarnation };
  const generation = outboxCredentialGeneration(principal, machine);
  store.admit(target, "intent-submit", "Synthetic submit", generation);

  const dispatcher = new SharedOutboxDispatcher({
    store,
    access: () => ({ machine, principal }),
  });

  t.after(async () => {
    releasePost();
    dispatcher.stop();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });

  let tickSettled = false;
  const tickPromise = dispatcher.tick().finally(() => { tickSettled = true; });
  await postStarted;
  dispatcher.stop();
  // Round-trip a separate request to the same upstream while the POST is still held,
  // so any client-side abort from stop() would have closed the POST socket and settled tick().
  const ping = await fetch(`${up.base}/ping`);
  assert.equal(ping.status, 200);
  await ping.text();
  assert.equal(postAborted, false, "stop() must not close the in-flight submission POST socket");
  assert.equal(tickSettled, false, "the client side of the submission POST must still be awaiting the daemon response");
  releasePost();
  await tickPromise;

  assert.equal(postAborted, false, "stop() must never abort an in-flight submission POST");
  assert.equal(postCompleted, true, "the in-flight submission POST must finish after stop()");
});
