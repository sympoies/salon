import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { OutboxStore } from "../src/outboxStore.ts";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const CODE = "test-refused-after-delivery";
const FIRED = '{"code":"test-refused-after-delivery","count":1}';
const principalId = "open-access", incarnation = "inc-a";

interface Daemon { posts: { request_id: string; text: string }[]; lookups: number; failNext: string | null; unknownNext: boolean }

/** An edge in front of a loopback daemon that counts submits and receipt lookups and serves History. */
async function fixture(t: TestContext, selector: { machine: string; session_id: string } | null, sessions = ["session-a"]) {
  const logged: unknown[][] = [];
  for (const method of ["debug", "error", "info", "log", "warn"] as const) t.mock.method(console, method, (...args: unknown[]) => { logged.push(args); });
  const directory = mkdtempSync(join(tmpdir(), "outbox-test-refusal-"));
  const path = join(directory, "state.sqlite");
  const daemon: Daemon = { posts: [], lookups: 0, failNext: null, unknownNext: false };
  let upstreamClosing = false;
  const afterUpstreamClose: string[] = [];
  const upstream = createServer(async (req, res) => {
    if (upstreamClosing) afterUpstreamClose.push(`${req.method ?? "GET"} ${req.url ?? ""}`);
    res.setHeader("content-type", "application/json");
    const url = req.url ?? "";
    if (url === "/sessions") return void res.end(JSON.stringify({ ok: true, data: { sessions: sessions.map(id => ({ id, status: "running", agent: "claude", session_incarnation: incarnation })) } }));
    if (req.method === "GET" && url.includes("/prompt/v2/receipts/")) { daemon.lookups++; res.writeHead(404); return void res.end(JSON.stringify({ ok: false, error: { code: "not-found" } })); }
    if (req.method === "GET" && url.includes("/messages")) {
      return void res.end(JSON.stringify({ ok: true, data: { messages: daemon.posts.map((post, index) => ({ id: `m${index}`, role: "user", text: post.text,
        prompt_request: { request_id: post.request_id, session_id: "session-a", session_incarnation: incarnation } })) } }));
    }
    let raw = ""; for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw) as { request_id: string; text: string };
    const sessionId = /sessions\/([^/]+)\//.exec(url)?.[1] ?? "";
    const receipt = (outcome: string, code: string | null) => ({ request_id: body.request_id, session_id: sessionId, session_incarnation: incarnation, outcome, code });
    if (daemon.failNext) {
      const code = daemon.failNext; daemon.failNext = null;
      res.writeHead(409); return void res.end(JSON.stringify({ ok: false, error: { code, details: { receipt: receipt("refused", code) } } }));
    }
    if (daemon.unknownNext) {
      daemon.unknownNext = false;
      res.writeHead(503); return void res.end(JSON.stringify({ ok: false, error: { code: "prompt-unknown", details: { receipt: receipt("unknown", "prompt-unknown") } } }));
    }
    daemon.posts.push({ request_id: body.request_id, text: body.text });
    res.end(JSON.stringify({ ok: true, data: { receipt: receipt("submitted", null), submitted: true, session_incarnation: incarnation } }));
  });
  const up = await listenOnLoopback(upstream);
  const edge = createEdgeServer(makeEdgeConfig({ accessDbPath: path, testRefuseDeliveredSend: selector,
    machines: [{ name: "fixture", url: up.base, token: "synthetic-token" }] }), { outboxPollIntervalMs: 20 });
  const { base } = await listenOnLoopback(edge);
  t.after(async () => {
    edge.closeAllConnections();
    await new Promise<void>(r => edge.close(() => r()));
    upstreamClosing = true;
    upstream.closeAllConnections();
    await new Promise<void>(r => upstream.close(() => r()));
    rmSync(directory, { recursive: true, force: true });
    assert.deepEqual(afterUpstreamClose, [], "no request may reach upstream after its close has started");
  });
  const put = async (sessionId: string, id: string, text: string) => {
    const response = await fetch(`${base}/api/sessions/fixture/${sessionId}/outbox/${id}`, { method: "PUT",
      headers: { origin: base, "x-console-expected-principal": principalId, "content-type": "application/json" }, body: JSON.stringify({ text, expected_session_incarnation: incarnation }) });
    assert.equal(response.status, 201);
  };
  const item = (sessionId: string, id: string) => {
    const store = new OutboxStore(path);
    try { return store.get({ principalId, machine: "fixture", sessionId, incarnation }, id); } finally { store.close(); }
  };
  const settled = async (sessionId: string, id: string) => {
    for (let i = 0; i < 200; i++) {
      const state = item(sessionId, id)?.state;
      if (state === "refused" || state === "submitted" || state === "unknown") return state;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error("item did not settle");
  };
  const history = async (sessionId = "session-a") => {
    const response = await fetch(`${base}/api/history/sessions/fixture/${sessionId}/messages`);
    return (await response.json() as { data: { messages: { prompt_request?: { request_id: string; outbox_intent_id?: string } }[] } }).data.messages;
  };
  return { daemon, logged, put, item, settled, history, quiet: () => new Promise(r => setTimeout(r, 300)) };
}

const selector = { machine: "fixture", session_id: "session-a" };

test("a refused-after-delivery send is submitted once, stays refused, and History binds it without a receipt lookup", async t => {
  const f = await fixture(t, selector);
  await f.put("session-a", "intent-a", "Synthetic reply");
  assert.equal(await f.settled("session-a", "intent-a"), "refused");
  await f.quiet();
  const row = f.item("session-a", "intent-a")!;
  assert.equal(row.error_code, CODE);
  assert.equal(f.daemon.posts.length, 1, "the provider received the text exactly once");
  assert.equal(row.request_id, f.daemon.posts[0]!.request_id);
  assert.equal(f.daemon.lookups, 0, "a definite refusal never triggers a receipt lookup");
  const rows = await f.history();
  assert.equal(rows[0]?.prompt_request?.outbox_intent_id, "intent-a", "History binds the refused item through the existing projection");
  assert.deepEqual(f.logged, [[FIRED]], "one fixed line, with no ids, names or message text");
});

test("without the switch the same send is submitted", async t => {
  const f = await fixture(t, null);
  await f.put("session-a", "intent-a", "Synthetic reply");
  assert.equal(await f.settled("session-a", "intent-a"), "submitted");
  assert.equal(f.daemon.posts.length, 1);
  assert.deepEqual(f.logged, []);
});

test("the switch is spent after one conversion", async t => {
  const f = await fixture(t, selector);
  await f.put("session-a", "first", "First");
  assert.equal(await f.settled("session-a", "first"), "refused");
  await f.put("session-a", "second", "Second");
  assert.equal(await f.settled("session-a", "second"), "submitted");
  assert.equal(f.daemon.posts.length, 2);
  assert.deepEqual(f.logged, [[FIRED]], "the later send writes no second line");
});

test("a real refusal passes through and does not spend the switch", async t => {
  const f = await fixture(t, selector);
  f.daemon.failNext = "structured-prompt-unsupported";
  await f.put("session-a", "real", "Real");
  assert.equal(await f.settled("session-a", "real"), "refused");
  assert.equal(f.item("session-a", "real")!.error_code, "structured-prompt-unsupported");
  assert.deepEqual(f.logged, []);
  await f.put("session-a", "later", "Later");
  assert.equal(await f.settled("session-a", "later"), "refused");
  assert.equal(f.item("session-a", "later")!.error_code, CODE);
});

test("an unknown result passes through and writes nothing", async t => {
  const f = await fixture(t, selector);
  f.daemon.unknownNext = true;
  await f.put("session-a", "unclear", "Unclear");
  assert.equal(await f.settled("session-a", "unclear"), "unknown");
  await f.quiet();
  assert.notEqual(f.item("session-a", "unclear")!.error_code, CODE);
  assert.deepEqual(f.logged, []);
});

test("a send to another session is not converted", async t => {
  const f = await fixture(t, selector, ["session-a", "session-b"]);
  await f.put("session-b", "other", "Other");
  assert.equal(await f.settled("session-b", "other"), "submitted");
  assert.deepEqual(f.logged, []);
});

import { loadConfig } from "../src/config.ts";
const machines = JSON.stringify([{ name: "fixture", url: "https://daemon.example.test", token: "machine-secret-token" }]);
const configured = (value?: string) => loadConfig({ AGENT_CONSOLE_MACHINES: machines, AGENT_CONSOLE_STATE_DB: "/private/access.sqlite", AGENT_CONSOLE_NO_AUTH: "1",
  ...(value === undefined ? {} : { AGENT_CONSOLE_TEST_REFUSE_DELIVERED_SEND: value }) });

test("the switch config is off by default and rejects malformed or unknown selectors without echoing tokens", () => {
  assert.equal(configured().testRefuseDeliveredSend ?? null, null);
  assert.deepEqual(configured(JSON.stringify(selector)).testRefuseDeliveredSend, selector);
  for (const bad of ["not json", "[]", JSON.stringify({ machine: "unknown", session_id: "session-a" }),
    JSON.stringify({ ...selector, extra: 1 }), JSON.stringify({ machine: "fixture" }), JSON.stringify({ machine: "fixture", session_id: "bad id" })]) {
    assert.throws(() => configured(bad), (error: Error) => /TEST_REFUSE_DELIVERED_SEND/.test(error.message) && !error.message.includes("machine-secret-token"));
  }
});
