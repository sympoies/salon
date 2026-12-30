import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { outboxCredentialGeneration, SharedOutboxDispatcher } from "../src/sharedOutbox.ts";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, loginCookie, makeEdgeConfig } from "./support.ts";

const target = "/api/sessions/fixture/session-a/outbox";
const incarnation = "incarnation-a";
const admission = { text: "Synthetic shared pending reply", expected_session_incarnation: incarnation };
async function stop(server: Server) {
  server.closeIdleConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

// Independent authenticated HTTP clients are the server boundary. The UI slice
// additionally uses isolated browser contexts; no browser store is shared here.
test("two independently authenticated clients read the same durable admitted intent after edge restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "console-shared-outbox-"));
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      // Not running, so the admitted reply stays queued for both clients to read.
      res.end(JSON.stringify({ ok: true, data: { sessions: [{ id: "session-a", status: "resumable", agent: "codex",
        session_incarnation: incarnation, provider_resume: { provider: "codex", session_id: "provider-a" },
        capabilities: ["agent-session.reply-delivery.idle-boundary.v1"],
        turn_state: { schema_version: "agent-session.turn-state.v1", phase: "needs_input", revision: 1,
          phase_changed_at: "2030-01-01T00:00:00Z", source: { kind: "provider_hook", provider: "codex", confidence: "authoritative" },
          current_turn: { started_at: "2030-01-01T00:00:00Z",
            attention: { kind: "approval", requested_at: "2030-01-01T00:00:00Z", pending_count: 1, certainty: "exact" } } },
      }] } }));
    } else {
      res.writeHead(404); res.end(JSON.stringify({ ok: false, error: { code: "not-found" } }));
    }
  });
  const upstream = await listenOnLoopback(daemon);
  const config = makeEdgeConfig({ openAccess: false, clientToken: "client-secret", accessDbPath: join(directory, "state.sqlite"),
    machines: [{ name: "fixture", url: upstream.base, token: "synthetic-upstream" }] });
  let edge = createEdgeServer(config);
  try {
    let { base } = await listenOnLoopback(edge);
    const cookieA = await loginCookie(base), cookieB = await loginCookie(base);
    assert.notEqual(cookieA, cookieB, "clients authenticate independently");
    const response = await fetch(`${base}${target}/intent-a`, { method: "PUT",
      headers: { "x-console-expected-principal": "legacy", cookie: cookieA, origin: base, "content-type": "application/json" }, body: JSON.stringify(admission) });
    assert.equal(response.status, 201, "edge durably admits the pending reply before acknowledging it");
    const created = await response.json() as { data: { item: { id: string; text: string; state: string } } };
    assert.equal(created.data.item.id, "intent-a");
    assert.equal(created.data.item.text, admission.text);
    const list = async (cookie: string) => {
      const result = await fetch(`${base}${target}?expected_session_incarnation=${incarnation}`, { headers: { cookie, "x-console-expected-principal": "legacy" } });
      assert.equal(result.status, 200);
      return (await result.json() as { data: { items: typeof created.data.item[] } }).data.items;
    };
    assert.equal((await list(cookieA))[0]?.state, "queued");
    assert.deepEqual(await list(cookieB), await list(cookieA), "another client sees the same authoritative item");
    await stop(edge);
    edge = createEdgeServer(config);
    ({ base } = await listenOnLoopback(edge));
    const reconnected = await list(await loginCookie(base));
    assert.equal(reconnected.length, 1, "restart retains exactly one intent");
    assert.equal(reconnected[0]!.id, "intent-a");
    assert.equal(reconnected[0]!.text, admission.text);
  } finally {
    await stop(edge); await stop(daemon);
    rmSync(directory, { recursive: true, force: true });
  }
});

import { OutboxStore } from "../src/outboxStore.ts";
import { AccessStore } from "../src/accessStore.ts";
import { MachinePreferencesStore } from "../src/machinePreferences.ts";
import type { SharedOutboxItem, SharedOutboxSnapshot } from "@agent-console/shared/shared-outbox";

async function fixture(t: import("node:test").TestContext, multiUser = false) {
  t.mock.timers.enable({ apis: ["Date"], now: 1_900_000_000_000 });
  const directory = mkdtempSync(join(tmpdir(), "console-shared-delivery-"));
  const statePath = join(directory, "state.sqlite");
  const state = { incarnation, settles: [] as string[], settleWaits: [] as Promise<void>[], settleCode: "composer-not-empty", proof: "", sessionPresent: true, sessionsAvailable: true, duplicateSessions: false, provider: "codex", phase: "working", startup: undefined as "starting" | "ready" | undefined, revision: 1, mode: "refused", boundary: crypto.randomUUID(), posts: [] as Record<string, unknown>[], shellPosts: [] as Record<string, unknown>[], deleteCalls: 0,
    lookups: [] as string[], receipts: new Map<string, unknown>(), submitted: 0, lookup: "normal", observation: undefined as string | undefined, lookupWait: undefined as Promise<void> | undefined, postWait: undefined as Promise<void> | undefined };
  /** Overrides `state.mode` for the reply with this text, so its answer does not depend on when the edge posts it. */
  const replyModes = new Map<string, string>();
  const compactionKeys = new Set<string>();
  const held: (() => void)[] = [];
  const daemon = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions" && !state.sessionsAvailable) {
      res.writeHead(503); return void res.end(JSON.stringify({ ok: false, error: { code: "unavailable" } }));
    }
    if (req.url === "/sessions" && state.duplicateSessions) return void res.end(JSON.stringify({ ok: true, data: { sessions: [
      { id: "session-a", session_incarnation: "replacement" }, { id: "session-a", session_incarnation: incarnation },
    ] } }));
    if (req.url === "/sessions") return void res.end(JSON.stringify({ ok: true, data: { sessions: state.sessionPresent ? [
      { id: "session-a", status: "running", agent: state.provider, session_incarnation: state.incarnation,
        provider_resume: { provider: state.provider, session_id: "provider-a" },
        ...(state.startup ? { startup: { schema_version: "agent-session.startup.v1", state: state.startup,
          stage: "provider_client", started_at: new Date(Date.now() - 10_000).toISOString() } } : {}),
        capabilities: ["agent-session.reply-delivery.idle-boundary.v1", ...(state.provider === "agy" ? ["agy_shell_v1"] : [])],
        idle_ready_boundary: { token: state.boundary, generation: "1" },
        turn_state: { schema_version: "agent-session.turn-state.v1", phase: state.phase, revision: state.revision,
          phase_changed_at: new Date(Date.now() - 10_000).toISOString(),
          ...(state.phase === "working" ? { current_turn: { started_at: new Date(Date.now() - 10_000).toISOString() } } : {}),
          source: { kind: "provider_hook", provider: state.provider, confidence: "authoritative" } } },
    ] : [] } }));
    const settle = req.url?.match(/^\/sessions\/session-a\/prompt\/v2\/([^/]+)\/settle\?expected_session_incarnation=incarnation-a$/);
    if (req.method === "POST" && settle) {
      const id = settle[1]!;
      state.settles.push(id);
      const code = state.settleCode;
      await state.settleWaits.shift();
      if (code === "dropped") return void req.socket.destroy();
      if (code === "malformed") return void res.end(JSON.stringify({ ok: true, data: {} }));
      // agent-session v1.47.16 has no settle route: its router answers with an empty body.
      if (code === "no-route") { res.writeHead(404); return void res.end(); }
      if (code === "not-found" || code === "prompt-receipt-not-found" || code === "session-incarnation-conflict") {
        res.writeHead(code === "session-incarnation-conflict" ? 409 : 404);
        return void res.end(JSON.stringify({ ok: false, error: { code } }));
      }
      if (code === "submitted") {
        const receipt = { request_id: id, session_id: "session-a", session_incarnation: incarnation,
          outcome: "submitted", code: null, delivery_proof: "transcript_match" };
        state.receipts.set(id, receipt);
        return void res.end(JSON.stringify({ ok: true, data: { receipt, submitted: true, session_incarnation: incarnation } }));
      }
      if (code === "command_dispatched") {
        const receipt = { request_id: id, session_id: "session-a", session_incarnation: incarnation, outcome: code, code: null };
        state.receipts.set(id, receipt);
        return void res.end(JSON.stringify({ ok: true, data: { receipt, submitted: false, command_dispatched: true, session_incarnation: incarnation } }));
      }
      const receipt = code === "prompt-not-delivered"
        ? { request_id: id, session_id: "session-a", session_incarnation: incarnation, outcome: "refused", code }
        : { ...state.receipts.get(id) as object, code };
      state.receipts.set(id, receipt);
      res.writeHead(409);
      return void res.end(JSON.stringify({ ok: false, error: { code, details: { receipt } } }));
    }
    if (req.method === "POST" && req.url === "/sessions/session-a/shell/v1") {
      let text = ""; for await (const chunk of req) text += String(chunk);
      const body = JSON.parse(text) as Record<string, unknown>; state.shellPosts.push(body);
      const receipt = { request_id: body.request_id, session_id: "session-a", session_incarnation: body.expected_session_incarnation,
        outcome: "unknown", code: "structured-prompt-outcome-unknown" };
      state.receipts.set(String(body.request_id), receipt);
      res.writeHead(500);
      return void res.end(JSON.stringify({ ok: false, error: { code: receipt.code, details: { receipt } } }));
    }
    if (req.method === "POST" && req.url === "/sessions/session-a/prompt/v2") {
      let text = ""; for await (const chunk of req) text += String(chunk);
      const body = JSON.parse(text) as Record<string, unknown>; state.posts.push(body); state.boundary = crypto.randomUUID();
      await state.postWait;
      if (res.destroyed) return;
      const mode = replyModes.get(String(body.text)) ?? state.mode;
      if (state.provider === "agy" && !body.request_id) {
        res.writeHead(409); return void res.end(JSON.stringify({ ok: false, error: { code: "structured-prompt-unsupported" } }));
      }
      const requestId = String(body.request_id);
      const compacting = mode === "compaction" || compactionKeys.has(requestId);
      const code = compacting ? "claude-compaction-in-progress" : mode.startsWith("prompt-attempt") ? mode : mode === "refused"
        ? (state.observation ? "composer-unobservable" : "structured-prompt-unsupported") : null;
      const receipt = { request_id: body.request_id, session_id: "session-a", session_incarnation: body.expected_session_incarnation,
        outcome: code ? "refused" : mode.startsWith("command") ? "command_dispatched" : "submitted",
        code, ...(state.proof ? { delivery_proof: state.proof } : {}),
        ...(!code && !mode.startsWith("command") ? { delivery_kind: "idle_boundary" } : {}),
        ...(state.observation ? { observation: state.observation } : {}) };
      if (mode === "unknown-receipt" || mode === "send-native-unconfirmed") {
        if (mode === "send-native-unconfirmed") state.submitted++;
        const unknown = { ...receipt, outcome: "unknown", code: "structured-prompt-outcome-unknown", confirmation_diagnostic: "acceptance_unobservable" };
        state.receipts.set(requestId, unknown);
        res.writeHead(409); return void res.end(JSON.stringify({ ok: false, error: { code: "structured-prompt-outcome-unknown", details: { receipt: unknown } } }));
      }
      if (code) {
        if (compacting) compactionKeys.add(requestId);
        state.receipts.set(requestId, receipt);
        res.writeHead(code === "prompt-attempts-saturated" ? 429 : 409); return void res.end(JSON.stringify({ ok: false, error: { code, details: { receipt } } }));
      }
      if (mode === "unsupported-key") {
        res.writeHead(400); return void res.end(JSON.stringify({ ok: false, error: { code: "invalid-json-body" } }));
      }
      if (mode === "conflict") {
        res.writeHead(409); return void res.end(JSON.stringify({ ok: false, error: { code: "request-id-conflict" } }));
      }
      if (!state.receipts.has(String(body.request_id))) state.submitted++;
      state.receipts.set(String(body.request_id), receipt);
      if (mode === "pending-lost") { state.receipts.set(requestId, { ...receipt, outcome: "pending", code: null }); return void req.socket.destroy(); }
      if (mode === "pending-post") { state.receipts.set(requestId, { ...receipt, outcome: "pending", code: null }); res.writeHead(202); return void res.end(JSON.stringify({ ok: true, data: { pending: true, receipt: { ...receipt, outcome: "pending", code: null } } })); }
      if (mode === "lost" || mode === "command-lost") return void req.socket.destroy();
      if (mode === "command") return void res.end(JSON.stringify({ ok: true, data: { receipt, submitted: false, command_dispatched: true, session_incarnation: state.incarnation } }));
      if (mode === "malformed") return void res.end(JSON.stringify({ ok: true, data: { receipt } }));
      return void res.end(JSON.stringify({ ok: true, data: { receipt, submitted: true, queued: state.proof === "queue_sighting", session_incarnation: state.incarnation } }));
    }
    if (req.url?.startsWith("/sessions/session-a/prompt/v2/receipts/")) {
      const id = req.url.split("/receipts/")[1]!.split("?")[0]!; state.lookups.push(id);
      await state.lookupWait;
      if (state.lookup === "unavailable") { res.writeHead(503); return void res.end(JSON.stringify({ ok: false, error: { code: "unavailable" } })); }
      const receipt = state.lookup === "missing" ? undefined : state.receipts.get(id);
      if (receipt) return void res.end(JSON.stringify({ ok: true, data: { receipt } }));
      res.writeHead(404); return void res.end(JSON.stringify({ ok: false, error: { code: "prompt-receipt-not-found" } }));
    }
    if (req.method === "DELETE" && req.url === "/sessions/session-a") {
      state.deleteCalls++;
      return void res.end(JSON.stringify({ ok: true, data: { deleted: { id: "session-a", deleted: true } } }));
    }
    res.writeHead(404); res.end(JSON.stringify({ ok: false, error: { code: "not-found" } }));
  });
  const upstream = await listenOnLoopback(daemon);
  const config = makeEdgeConfig({ openAccess: false, clientToken: multiUser ? "" : "client-secret", accessDbPath: statePath,
    multiUser, principals: multiUser ? [
      { id: "alice", token: "alice-secret", machines: ["fixture"], permissions: [] },
      { id: "bob", token: "bob-secret", machines: ["fixture"], permissions: [] },
    ] : [], machines: [{ name: "fixture", url: upstream.base, token: "synthetic-upstream" }] });
  if (multiUser) {
    const ownership = new AccessStore(statePath);
    ownership.claimSession({ principalId: "alice", machine: "fixture", sessionId: "session-a", incarnation }); ownership.close();
  }
  let edge = createEdgeServer(config, { outboxPollIntervalMs: 20 });
  let { base } = await listenOnLoopback(edge);
  let cookie = await loginCookie(base, multiUser ? "alice-secret" : "client-secret");
  const request = (suffix = "", method = "GET", body?: unknown, auth = cookie, origin = base, principal = multiUser ? "alice" : "legacy") =>
    fetch(`${base}${target}${suffix}`, { method, headers: { "x-console-expected-principal": principal, cookie: auth, origin, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const list = async () => {
    const res = await request(`?expected_session_incarnation=${incarnation}`); assert.equal(res.status, 200);
    return (await res.json() as { data: SharedOutboxSnapshot }).data;
  };
  const admit = async (id = "intent-a", text = admission.text) => {
    const res = await request(`/${id}`, "PUT", { ...admission, text }); assert.equal(res.status, 201);
    return (await res.json() as { data: { item: SharedOutboxItem } }).data.item;
  };
  const until = async (check: () => Promise<boolean> | boolean) => {
    for (let n = 0; n < 150; n++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.fail("expected outbox transition did not occur");
  };
  t.after(async () => { for (const release of held) release(); await stop(edge); await stop(daemon); rmSync(directory, { recursive: true, force: true }); });
  return { state, replyModes, request, admit, list, until, config, statePath,
    /** Make the next settle wait for the returned release; teardown releases any that a failure left held. */
    holdSettle: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      state.settleWaits.push(promise); held.push(resolve);
      return resolve;
    },
    /** Hold the answer to each prompt until the returned release; teardown releases it too. */
    holdPosts: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      state.postWait = promise; held.push(resolve);
      return resolve;
    },
    check: (id: string, launch = incarnation, auth = cookie, origin = base, principal = multiUser ? "alice" : "legacy") =>
      fetch(`${base}/api/sessions/fixture/session-a/prompt/v2/${id}/settle?expected_session_incarnation=${launch}`, {
        method: "POST", headers: { cookie: auth, origin, "x-console-expected-principal": principal },
      }),
    async otherReader() {
      const auth = await loginCookie(base, multiUser ? "alice-secret" : "client-secret");
      return async () => {
        const response = await request(`?expected_session_incarnation=${incarnation}`, "GET", undefined, auth);
        assert.equal(response.status, 200);
        return (await response.json() as { data: SharedOutboxSnapshot }).data;
      };
    },
    lifecycle: (suffix: string, method: string, body?: unknown) => fetch(`${base}/api/sessions/fixture/session-a${suffix}`,
      { method, headers: { cookie, origin: base, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    advance: (ms = 6_000) => t.mock.timers.tick(ms),
    otherCookie: () => loginCookie(base, "bob-secret"),
    restart: async (duringStop?: () => void) => {
      await stop(edge); duringStop?.(); edge = createEdgeServer(config, { outboxPollIntervalMs: 20 });
      ({ base } = await listenOnLoopback(edge)); cookie = await loginCookie(base, multiUser ? "alice-secret" : "client-secret");
    },
  };
}

// This boundary proves Console dispatch behavior against a controlled daemon;
// it is not proof of a real provider's native acceptance or steering.
test("a working session receives the reply at once without the idle gate, for both providers", async t => {
  for (const provider of ["claude", "codex"]) await t.test(provider, async t => {
    const f = await fixture(t);
    f.state.provider = provider;
    f.state.mode = "submitted";
    await f.admit();
    // The fixture clock stays frozen: no cancellation grace or idle transition.
    await f.until(async () => (await f.list()).items[0]?.state === "submitted");
    assert.equal(f.state.phase, "working");
    assert.equal(f.state.posts.length, 1);
    assert.equal(f.state.posts[0]!.require_idle, false);
    assert.equal("expected_idle_ready_boundary" in f.state.posts[0]!, false);
    assert.equal(f.state.posts[0]!.expected_session_incarnation, incarnation);
    assert.equal(typeof f.state.posts[0]!.request_id, "string");
    await f.restart();
    await f.list();
    assert.equal(f.state.posts.length, 1, "restart must not repeat native handoff");
  });
});

// Both ways to begin a new agy session use this route. The create form queues its prompt while the
// session is still launching; a composer reply can also come after the launch.
for (const [source, launch] of [["create form", "starting"], ["composer", "ready"]] as const) {
  test(`the first agy prompt from the ${source} is sent once to a session that has had no turn`, async t => {
    const f = await fixture(t);
    f.state.provider = "agy";
    f.state.phase = "starting";
    f.state.startup = launch;
    f.state.mode = "submitted";
    await f.admit();
    if (launch === "starting") {
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(f.state.posts.length, 0, "nothing is sent before the launch is ready");
      f.state.startup = "ready";
    }
    await f.until(async () => (await f.list()).items[0]?.state === "submitted");
    assert.equal(f.state.phase, "starting");
    assert.equal(f.state.posts[0]!.require_idle, true);
    await f.restart();
    await f.list();
    assert.equal(f.state.posts.length, 1, "restart must not send the prompt again");
  });
}

test("agy unconfirmed native delivery survives restart, missing and late busy lookups without replay", async t => {
  const f = await fixture(t);
  f.state.provider = "agy";
  f.state.phase = "idle";
  f.state.mode = "send-native-unconfirmed";
  f.state.lookup = "missing";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown" && f.state.lookups.length > 0);
  const id = (await f.list()).items[0]!.request_id!;
  assert.equal(typeof id, "string");
  assert.equal(f.state.posts[0]!.request_id, id);
  assert.equal(f.state.submitted, 1);
  f.state.receipts.set(id, { request_id: id, session_id: "session-a", session_incarnation: incarnation,
    outcome: "refused", code: "busy" });
  f.state.lookup = "normal";
  await f.restart();
  const previous = f.state.lookups.length;
  await f.until(() => f.state.lookups.length >= previous + 2);
  f.advance(3 * 60_000);
  await f.until(async () => {
    const response = await f.request(`-blockers?expected_session_incarnation=${incarnation}`);
    return (await response.json()).data.blockers.length === 0;
  });
  assert.equal((await f.list()).items[0]!.state, "unknown");
  f.state.receipts.set(id, { request_id: id, session_id: "session-a", session_incarnation: incarnation,
    outcome: "submitted", code: null, delivery_proof: "transcript_match" });
  await f.until(async () => (await f.list()).items[0]?.state === "submitted");
  assert.ok(f.state.lookups.every(key => key === id));
  assert.equal(f.state.posts.length, 1);
});

test("agy unknown slash text does not become a confirmed command", async t => {
  const f = await fixture(t);
  f.state.provider = "agy";
  f.state.phase = "waiting";
  f.state.mode = "unknown-receipt";
  await f.admit("command", "/example");
  await f.until(async () => (await f.list()).items[0]?.receipt != null);
  assert.equal((await f.list()).items[0]?.state, "unknown");
});

test("unguarded delete of a replacement ignores obsolete unknown attempts but preserves lookup evidence", async t => {
  const f = await fixture(t, true);
  f.state.mode = "lost"; f.state.lookup = "missing";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const original = (await f.list()).items[0]!.request_id;
  assert.equal((await f.lifecycle("", "DELETE")).status, 409, "a live-incarnation unknown still blocks deletion");
  assert.equal(f.state.deleteCalls, 0);
  const ownership = new AccessStore(f.statePath);
  ownership.claimSession({ principalId: "alice", machine: "fixture", sessionId: "session-a", incarnation: "replacement" });
  ownership.close();
  f.state.incarnation = "replacement"; f.state.sessionsAvailable = false;
  assert.ok((await f.lifecycle("", "DELETE")).status >= 400, "an unavailable observation must not retire an uncertain attempt");
  assert.equal(f.state.deleteCalls, 0);
  f.state.sessionsAvailable = true;
  const deleted = await f.lifecycle("", "DELETE");
  assert.equal(deleted.status, 200, "confirmed replacement permits the unguarded delete");
  assert.equal(f.state.deleteCalls, 1);
  const store = new OutboxStore(f.statePath);
  try {
    const scope = { principalId: "alice", machine: "fixture", sessionId: "session-a", incarnation };
    assert.equal(store.uncertain(scope)[0]?.item.request_id, original, "the original attempt remains available for lookup");
  } finally { store.close(); }
});

test("unguarded delete keeps an uncertain attempt after failed or ambiguous observation", async t => {
  const f = await fixture(t);
  f.state.mode = "lost"; f.state.lookup = "missing";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  f.state.sessionsAvailable = false;
  assert.equal((await f.lifecycle("", "DELETE")).status, 409);
  f.state.sessionsAvailable = true; f.state.incarnation = "";
  assert.equal((await f.lifecycle("", "DELETE")).status, 409);
  f.state.duplicateSessions = true;
  assert.equal((await f.lifecycle("", "DELETE")).status, 409);
  assert.equal(f.state.deleteCalls, 0);
  const db = new DatabaseSync(f.statePath);
  try { assert.equal((db.prepare("SELECT obsolete FROM outbox_attempts").get() as { obsolete: number }).obsolete, 0); }
  finally { db.close(); }
});

test("compaction reply delivers when the daemon answers after 30 seconds", async t => {
  const f = await fixture(t);
  f.state.provider = "claude";
  f.state.mode = "submitted";
  const release = f.holdPosts();
  const realSetTimeout = setTimeout;
  const until = async (check: () => Promise<boolean> | boolean) => {
    for (let n = 0; n < 150; n++) { if (await check()) return; await new Promise(resolve => realSetTimeout(resolve, 20)); }
    assert.fail("expected outbox transition did not occur");
  };
  // Mock the edge's request deadline too, so the 30 seconds count against it.
  const now = Date.now();
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  await f.admit();
  await until(() => f.state.posts.length === 1);
  f.advance(30_000);
  // Let the edge run some delivery rounds (20 ms apart) while the answer is still outstanding.
  await new Promise(resolve => realSetTimeout(resolve, 100));
  release();
  await until(async () => (await f.list()).items[0]?.state !== "sending");
  assert.equal((await f.list()).items[0]?.state, "submitted");
  assert.equal(f.state.posts.length, 1);
  assert.equal(f.state.submitted, 1);
  assert.deepEqual(f.state.lookups, [], "the delayed POST supplies the delivery receipt");
});

test("compaction reply survives two definite refusals and restart under one outbox key", async t => {
  const f = await fixture(t);
  f.state.provider = "claude";
  f.state.mode = "compaction";
  await f.admit();
  const refusedAttempts: string[] = [];
  for (let n = 0; n < 2; n++) {
    await f.until(async () => (await f.list()).items[0]?.receipt?.code === "claude-compaction-in-progress"
      && f.state.posts.length === n + 1);
    const waiting = (await f.list()).items[0]!;
    assert.equal(waiting.state, "queued");
    assert.equal(waiting.error_code, "claude-compaction-in-progress");
    assert.equal(waiting.id, "intent-a");
    refusedAttempts.push(waiting.receipt!.request_id);
    if (n === 0) {
      await f.restart();
      assert.equal((await f.request("/intent-a", "PUT", admission)).status, 200);
      await f.list();
      assert.equal(f.state.posts.length, 1, "restart and PUT replay must respect the retry delay");
    } else {
      f.state.mode = "submitted";
    }
    f.advance();
  }
  await f.until(async () => (await f.list()).items[0]?.state === "submitted");
  assert.deepEqual((await f.list()).items.map(item => item.id), ["intent-a"]);
  assert.equal(f.state.posts.length, 3);
  assert.equal(new Set([...refusedAttempts, f.state.posts[2]?.request_id]).size, 3, "each daemon attempt has a fresh key");
  assert.ok(f.state.posts.every(post => post.text === admission.text && post.expected_session_incarnation === incarnation));
  assert.equal(f.state.submitted, 1);
});

/** Let the daemon answer each minute of a compaction, and return the first reply's state after every answer. */
async function compactFor(f: Awaited<ReturnType<typeof fixture>>, minutes: number, restartAt: number) {
  const states: string[] = [];
  for (let minute = 1; minute <= minutes; minute++) {
    const posts = f.state.posts.length;
    f.advance(60_000);
    if (minute === restartAt) await f.restart();
    await f.until(async () => {
      const items = (await f.list()).items;
      return items.every(item => item.state !== "sending") && (f.state.posts.length > posts || items.every(item => item.state === "refused"));
    });
    states.push((await f.list()).items[0]!.state);
  }
  return states;
}

test("a compaction longer than every other wait limit delivers each waiting reply once and in order", async t => {
  const f = await fixture(t);
  f.state.provider = "claude";
  f.state.mode = "compaction";
  await f.admit("intent-a", "First reply");
  await f.until(async () => (await f.list()).items[0]?.error_code === "claude-compaction-in-progress");
  await f.admit("intent-b", "Second reply");
  // The longest compaction in the issue took 1,351 seconds.
  const states = await compactFor(f, 23, 12);
  assert.deepEqual(states, Array(23).fill("queued"));
  const refused = f.state.posts.length;
  assert.ok(f.state.posts.every(post => post.text === "First reply"), "the later reply keeps its place");
  f.state.mode = "submitted";
  f.advance();
  await f.until(async () => (await f.list()).items.every(item => item.state === "submitted" || item.state === "refused"));
  assert.deepEqual((await f.list()).items.map(item => [item.id, item.state]), [["intent-a", "submitted"], ["intent-b", "submitted"]]);
  assert.deepEqual(f.state.posts.slice(refused).map(post => post.text), ["First reply", "Second reply"]);
  assert.equal(f.state.submitted, 2);
});

test("a compaction that never ends refuses every waiting reply, and a restart does not extend the bound", async t => {
  const f = await fixture(t);
  f.state.provider = "claude";
  f.state.mode = "compaction";
  for (const id of ["intent-a", "intent-b", "intent-c"]) await f.admit(id, `Reply ${id}`);
  await f.until(async () => (await f.list()).items[0]?.error_code === "claude-compaction-in-progress");
  const states = await compactFor(f, 65, 15);
  assert.equal(states.indexOf("refused") + 1, 29, "the last attempt must fit in the 30 minutes");
  const items = (await f.list()).items;
  assert.equal(items[0]!.error_code, "outbox-compaction-retry-exhausted");
  assert.deepEqual(items.map(item => item.state), ["refused", "refused", "refused"]);
  assert.equal(f.state.submitted, 0);
});

test("compaction reply expires as definitely refused when retried and still waiting past the bound", async t => {
  const f = await fixture(t);
  f.state.provider = "claude";
  f.state.mode = "compaction";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.receipt?.code === "claude-compaction-in-progress");
  assert.equal((await f.list()).items[0]?.state, "queued");
  f.advance();
  await f.until(async () => f.state.posts.length === 2 && (await f.list()).items[0]?.state === "queued");
  f.state.sessionsAvailable = false;
  f.advance(30 * 60_000);
  await f.until(async () => (await f.list()).items[0]?.state === "refused");
  const exhausted = (await f.list()).items[0]!;
  assert.equal(exhausted.error_code, "outbox-compaction-retry-exhausted");
  assert.equal(exhausted.receipt?.code, "claude-compaction-in-progress");
  f.state.sessionsAvailable = true;
  await f.restart();
  assert.equal((await f.list()).items[0]?.state, "refused");
  assert.equal(f.state.posts.length, 2);
  assert.equal(f.state.submitted, 0);

  f.state.mode = "submitted";
  const action = { operation: "retry_refused", resend_of: exhausted.receipt!.request_id, base_revision: exhausted.revision, expected_session_incarnation: incarnation };
  assert.equal((await f.request("/intent-a", "PATCH", action)).status, 200);
  await f.until(async () => (await f.list()).items[1]?.state === "submitted");
  assert.equal(f.state.posts.length, 3);
  assert.equal(f.state.submitted, 1);
});

/** Two waiting replies. Claude refused the first once, and the daemon holds its second attempt until `release`. */
async function heldCompactionAttempt(t: import("node:test").TestContext) {
  const f = await fixture(t);
  f.state.provider = "claude";
  f.state.mode = "compaction";
  await f.admit("intent-a", "First reply");
  await f.until(async () => (await f.list()).items[0]?.error_code === "claude-compaction-in-progress");
  // The edge may post the second reply as soon as the first one ends, so its answer is fixed from the start.
  f.replyModes.set("Second reply", "submitted");
  await f.admit("intent-b", "Second reply");
  const release = f.holdPosts();
  f.advance();
  await f.until(async () => f.state.posts.length === 2 && (await f.list()).items[0]?.state === "sending");
  const cancel = async () => {
    const { revision } = (await f.list()).items[0]!;
    const response = await f.request("/intent-a", "PATCH",
      { operation: "cancel", base_revision: revision, expected_session_incarnation: incarnation, hold: null });
    assert.equal(response.status, 200, "a reply that waits for a compaction accepts a cancel while an attempt is held");
    const { item } = (await response.json() as { data: { item: SharedOutboxItem } }).data;
    assert.deepEqual([item.state, item.cancel_requested], ["sending", true], "the attempt still decides");
  };
  return { ...f, release, cancel };
}

for (const [refusal, mode] of [["compaction refusal", "compaction"], ["different refusal", "refused"], ["rejected request body", "unsupported-key"]] as const) {
  test(`a cancel during a held compaction attempt takes effect on a ${refusal}`, async t => {
    const f = await heldCompactionAttempt(t);
    await f.cancel();
    f.state.mode = mode;
    f.release();
    await f.until(async () => (await f.list()).items[0]?.state !== "sending");
    const cancelled = (await f.list()).items[0]!;
    assert.deepEqual([cancelled.state, cancelled.request_id], ["cancelled", null]);
    await f.until(async () => { f.advance(); return (await f.list()).items[1]?.state === "submitted"; });
    assert.equal((await f.list()).items[0]?.state, "cancelled");
    assert.deepEqual(f.state.posts.map(post => post.text), ["First reply", "First reply", "Second reply"]);
    assert.equal(f.state.submitted, 1);
  });
}

test("a cancel during a held compaction attempt that is then accepted leaves one delivery", async t => {
  const f = await heldCompactionAttempt(t);
  await f.cancel();
  f.state.mode = "submitted";
  f.release();
  await f.until(async () => (await f.list()).items[1]?.state === "submitted");
  const sent = (await f.list()).items[0]!;
  assert.deepEqual([sent.state, sent.cancel_requested], ["submitted", true], "the reply is sent and the late request stays visible");
  assert.deepEqual(f.state.posts.map(post => post.text), ["First reply", "First reply", "Second reply"]);
  assert.equal(f.state.submitted, 2);
});

test("a request ID conflict proves nothing, so a requested cancel does not hide the reply", async t => {
  const f = await heldCompactionAttempt(t);
  await f.cancel();
  f.state.mode = "conflict";
  f.release();
  await f.until(async () => (await f.list()).items[0]?.state !== "sending");
  const conflicted = (await f.list()).items[0]!;
  assert.deepEqual([conflicted.state, conflicted.error_code], ["refused", "request-id-conflict"]);
});

for (const [result, mode, lookup, state] of [["refused", "compaction", "normal", "cancelled"], ["accepted", "submitted", "normal", "submitted"],
  ["found refused only after a missing receipt", "compaction", "missing", "cancelled"]] as const) {
  test(`a cancel requested before an edge restart is kept when the attempt is ${result}`, async t => {
    const f = await heldCompactionAttempt(t);
    await f.cancel();
    f.state.mode = mode;
    f.state.lookup = lookup;
    await f.restart(f.release);
    const kept = (await f.list()).items[0]!;
    assert.deepEqual([kept.state, kept.cancel_requested], ["sending", true]);
    // The receipt lookup starts after the attempt's own deadline.
    f.advance(80_000);
    if (lookup === "missing") {
      await f.until(async () => (await f.list()).items[0]?.state === "unknown");
      f.state.lookup = "normal";
    }
    await f.until(async () => (await f.list()).items[0]?.state === state);
    await f.until(async () => { f.advance(); return (await f.list()).items[1]?.state === "submitted"; });
    assert.equal((await f.list()).items[0]?.state, state);
    assert.deepEqual(f.state.posts.map(post => post.text), ["First reply", "First reply", "Second reply"]);
    assert.equal(f.state.submitted, state === "submitted" ? 2 : 1);
  });
}

/** Restart the edge while the daemon holds an attempt, and let the receipt lookup find that attempt still pending. */
async function restartWhilePending(f: Awaited<ReturnType<typeof fixture>>) {
  const requestId = String(f.state.posts.at(-1)!.request_id);
  f.state.receipts.set(requestId, { request_id: requestId, session_id: "session-a", session_incarnation: incarnation,
    outcome: "pending", code: null });
  await f.restart();
  f.advance(80_000);
  await f.until(async () => (await f.list()).items[0]?.receipt?.outcome === "pending");
}

for (const [result, mode, state] of [["refused", "compaction", "cancelled"], ["accepted", "submitted", "submitted"]] as const) {
  test(`a restart that finds the held compaction attempt still pending keeps the reply cancellable until it is ${result}`, async t => {
    const f = await heldCompactionAttempt(t);
    await restartWhilePending(f);
    assert.equal((await f.list()).items[0]?.error_code, "claude-compaction-in-progress", "the reply still waits for the compaction");
    await f.cancel();
    f.state.mode = mode;
    f.release();
    await f.until(async () => { f.advance(); return (await f.list()).items[0]?.state === state; });
    await f.until(async () => { f.advance(); return (await f.list()).items[1]?.state === "submitted"; });
    const ended = (await f.list()).items[0]!;
    assert.deepEqual([ended.state, ended.cancel_requested], [state, true]);
    // The first post was refused, so the held one is the only possible delivery.
    assert.deepEqual(f.state.posts.map(post => post.text), ["First reply", "First reply", "Second reply"]);
  });
}

test("a pending attempt that never met a compaction refusal still refuses a cancel", async t => {
  const f = await fixture(t);
  f.state.provider = "claude";
  f.state.mode = "submitted";
  f.holdPosts();
  await f.admit();
  await f.until(() => f.state.posts.length === 1);
  await restartWhilePending(f);
  const pending = (await f.list()).items[0]!;
  assert.deepEqual([pending.state, pending.error_code], ["sending", null]);
  const response = await f.request("/intent-a", "PATCH",
    { operation: "cancel", base_revision: pending.revision, expected_session_incarnation: incarnation, hold: null });
  assert.equal(response.status, 409);
  assert.equal((await f.list()).items[0]?.cancel_requested, undefined);
});

// Clients on v0.1.173 or earlier send no resend_of and list only the intents they created.
for (const second of ["the same client", "a client that sends resend_of"] as const) {
  test(`a resend without resend_of delivers an exhausted compaction reply once when ${second} also presses`, async t => {
    const f = await fixture(t);
    f.state.provider = "claude";
    f.state.mode = "compaction";
    await f.admit();
    await f.until(async () => (await f.list()).items[0]?.receipt?.code === "claude-compaction-in-progress");
    f.advance(31 * 60_000);
    await f.until(async () => (await f.list()).items[0]?.error_code === "outbox-compaction-retry-exhausted");
    const exhausted = (await f.list()).items[0]!;
    const refusedPosts = f.state.posts.map(post => post.request_id);
    f.state.mode = "submitted";
    const action = { operation: "retry_refused", base_revision: exhausted.revision, expected_session_incarnation: incarnation };
    const response = await f.request("/intent-a", "PATCH", action);
    assert.equal(response.status, 200);
    const { item } = (await response.json() as { data: { item: SharedOutboxItem } }).data;
    assert.deepEqual([item.id, item.state, item.text], ["intent-a", "queued", exhausted.text]);
    const again = await f.request("/intent-a", "PATCH",
      second === "the same client" ? action : { ...action, resend_of: exhausted.receipt!.request_id });
    assert.equal(again.status, 409);
    await f.until(async () => (await f.list()).items[0]?.state === "submitted");
    assert.deepEqual((await f.list()).items.map(row => row.id), ["intent-a"]);
    assert.equal(f.state.posts.length, refusedPosts.length + 1);
    assert.ok(!refusedPosts.includes(f.state.posts.at(-1)!.request_id), "the new attempt has a new request id");
    assert.equal(f.state.submitted, 1);
  });
}

test("an unknown attempt blocks a follow-up until an authorized acknowledgement", async t => {
  const f = await fixture(t);
  f.state.mode = "lost"; f.state.lookup = "missing";
  await f.admit("original"); f.advance();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const original = (await f.list()).items[0]!;
  f.state.mode = "submitted";
  await f.admit("follow-up", "A separate correction");
  assert.equal(f.state.posts.length, 1);
  const blockers = await (await f.request(`-blockers?expected_session_incarnation=${incarnation}`)).json() as { data: { blockers: { id: string; revision: number }[] } };
  const response = await f.request(`-blockers/${blockers.data.blockers[0]!.id}`, "POST", { expected_session_incarnation: incarnation, base_revision: original.revision });
  assert.equal(response.status, 200);
  await f.until(async () => (await f.list()).items.find(item => item.id === "follow-up")?.state === "submitted");
  assert.equal((await f.list()).items[0]?.request_id, original.request_id);
  assert.equal(f.state.posts.length, 2);
  assert.notEqual(f.state.posts[1]!.request_id, original.request_id);
});

test("an unresolved lookup remains read-only after queue acknowledgement", async t => {
  const f = await fixture(t);
  f.state.mode = "lost"; f.state.lookup = "missing";
  await f.admit("original");
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  let release = () => {};
  f.state.lookupWait = new Promise<void>(resolve => { release = resolve; });
  try {
    const previousLookups = f.state.lookups.length;
    await f.until(() => f.state.lookups.length > previousLookups);
    f.state.mode = "submitted";
    await f.admit("new-input", "A later correction");
    assert.equal(f.state.posts.length, 1);
    const original = (await f.list()).items[0]!;
    const blockers = await (await f.request(`-blockers?expected_session_incarnation=${incarnation}`)).json() as { data: { blockers: { id: string }[] } };
    assert.equal((await f.request(`-blockers/${blockers.data.blockers[0]!.id}`, "POST", { expected_session_incarnation: incarnation, base_revision: original.revision })).status, 200);
    await f.until(() => f.state.posts.length === 2);
    assert.notEqual(f.state.posts[0]!.request_id, f.state.posts[1]!.request_id);
    assert.equal((await f.list()).items[0]!.state, "unknown");
  } finally { release(); }
});

test("retired post-send editing and pause APIs cannot mutate an admitted reply", async t => {
  const f = await fixture(t);
  const original = await f.admit();
  for (const operation of ["begin_edit", "save_edit", "release_edit", "cancel", "begin_compose", "release_compose"]) {
    const collection = operation.endsWith("compose");
    const response = await f.request(collection ? "" : "/intent-a", "PATCH", {
      expected_session_incarnation: incarnation, base_revision: original.revision,
      operation, ...(operation === "cancel" ? {} : { hold_id: "retired-edit" }),
      ...(operation === "save_edit" ? { text: "must not replace submitted content" } : {}),
    });
    assert.equal(response.status, 400, `${operation} is not a valid queue action`);
  }
  const snapshot = await f.list();
  assert.equal(snapshot.items[0]!.text, original.text);
  assert.equal(snapshot.items[0]!.edit_hold, null);
  assert.deepEqual(snapshot.compose_holds, []);
});

test("a definite refusal remains terminal while a distinct working-turn follow-up dispatches once", async t => {
  const f = await fixture(t); await f.admit();
  assert.equal((await f.request("/intent-a", "PUT", admission)).status, 200);
  assert.equal((await f.request("/intent-a", "PUT", { ...admission, text: "different" })).status, 409);
  f.advance(); await f.until(() => f.state.posts.length === 1);
  await f.until(async () => (await f.list()).items[0]?.state === "refused");
  assert.equal(f.state.submitted, 0);
  f.state.mode = "submitted";
  await f.admit("intent-b", "A separate follow-up");
  await f.until(async () => (await f.list()).items[1]?.state === "submitted");
  assert.equal((await f.list()).items[0]?.state, "refused", "no automatic retry of the refused original");
  assert.equal(f.state.posts.length, 2); assert.equal(f.state.submitted, 1);
  assert.notEqual(f.state.posts[0]!.request_id, f.state.posts[1]!.request_id);
  assert.ok(f.state.posts.every(p => p.require_idle === false && p.expected_session_incarnation === incarnation));
  await f.restart(); f.advance(); await f.list();
  assert.equal(f.state.posts.length, 2, "a submitted item must never be replayed after restart");
});

test("lost or malformed acknowledgement reconciles the original key without a second POST", async t => {
  for (const mode of ["lost", "malformed"]) await t.test(mode, async t => {
    const f = await fixture(t); f.state.mode = mode; f.state.lookup = "missing";
    await f.admit(); f.advance();
    await f.until(async () => (await f.list()).items[0]?.state === "unknown");
    const first = f.state.posts[0]!.request_id;
    await f.restart(); f.advance();
    await f.until(() => f.state.lookups.length > 0);
    assert.equal(f.state.posts.length, 1); assert.equal(f.state.submitted, 1);
    const uncertain = (await f.list()).items[0]!;
    assert.equal((await f.request("/intent-a", "PATCH", { expected_session_incarnation: incarnation,
      base_revision: uncertain.revision, operation: "retry" })).status, 400);
    f.state.lookup = "normal";
    await f.until(async () => (await f.list()).items[0]?.state === "submitted");
    assert.ok(f.state.lookups.every(key => key === first)); assert.equal(f.state.posts.length, 1);
  });
});

test("an unknown receipt stays unknown even for a slash command", async t => {
  for (const text of ["/status", "/compact keep focus", "!ls", "status"]) await t.test(text, async t => {
    const f = await fixture(t); f.state.mode = "unknown-receipt";
    if (text === "!ls") f.state.provider = "claude"; // Codex shell replies are never sent.
    await f.admit("intent-a", text); f.advance();
    await f.until(async () => (await f.list()).items[0]?.state === "unknown");
    assert.equal((await f.list()).items[0]!.text, text);
    assert.equal(f.state.posts.length, 1);
  });
});

test("a slash command whose reply was lost without a receipt stays unknown (#952)", async t => {
  const f = await fixture(t); f.state.mode = "lost"; f.state.lookup = "missing";
  await f.admit("intent-a", "/status"); f.advance();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  assert.equal((await f.list()).items[0]?.receipt?.outcome, "unknown");
});

test("a command_dispatched receipt completes the reply without transcript proof, retry or a second POST", async t => {
  for (const mode of ["command", "command-lost"]) await t.test(mode, async t => {
    const f = await fixture(t); f.state.mode = mode;
    // While the receipt is not yet readable the lost acknowledgement stays unknown.
    if (mode === "command-lost") f.state.lookup = "missing";
    await f.admit(); f.advance();
    await f.until(async () => (await f.list()).items[0]?.state === (mode === "command" ? "command_dispatched" : "unknown"));
    if (mode === "command-lost") {
      await f.restart(); f.advance();
      await f.until(() => f.state.lookups.length > 0);
      f.state.lookup = "normal";
      await f.until(async () => (await f.list()).items[0]?.state === "command_dispatched");
    } else assert.equal(f.state.lookups.length, 0);
    const done = (await f.list()).items[0]!;
    assert.equal(done.receipt?.outcome, "command_dispatched"); assert.equal(done.error_code, null);
    assert.equal((await f.request("/intent-a", "PATCH", { expected_session_incarnation: incarnation,
      base_revision: done.revision, operation: "retry_refused" })).status, 409);
    await f.restart(); f.advance(); await f.list();
    assert.equal(f.state.posts.length, 1); assert.equal(f.state.submitted, 1);
    assert.equal((await f.list()).items[0]?.state, "command_dispatched");
    assert.equal((await f.request("/intent-a", "PUT", { ...admission })).status, 200);
    assert.equal(f.state.posts.length, 1);
  });
});

test("request-ID conflict is retained without looking up another payload's receipt", async t => {
  const f = await fixture(t); f.state.mode = "conflict"; await f.admit(); f.advance();
  await f.until(async () => (await f.list()).items[0]?.state === "refused");
  await f.restart(); f.advance(); await f.list();
  const item = (await f.list()).items[0]!;
  assert.equal((await f.request("/intent-a", "PATCH", { expected_session_incarnation: incarnation,
    operation: "retry_refused", base_revision: item.revision, resend_of: item.request_id })).status, 409);
  assert.equal((await f.request("/intent-a", "PATCH", { expected_session_incarnation: incarnation,
    operation: "retry_refused", base_revision: item.revision })).status, 409, "a conflict does not prove a refusal");
  assert.equal(f.state.posts.length, 1); assert.equal(f.state.lookups.length, 0);
});

test("a durable claim before POST survives restart as unknown and is never sent", async t => {
  const f = await fixture(t); await f.admit();
  await f.restart(() => {
    const db = new OutboxStore(f.statePath);
    const scope = { principalId: "legacy", machine: "fixture", sessionId: "session-a", incarnation };
    const candidate = db.candidate(scope, Date.now() + 6_000)!;
    assert.ok(db.claim(candidate, crypto.randomUUID(), Date.now() + 6_000)); db.close();
  });
  f.advance();
  assert.equal((await f.list()).items[0]?.state, "sending");
  f.advance(79_999);
  assert.equal((await f.list()).items[0]?.state, "sending");
  f.advance(1);
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  assert.equal(f.state.posts.length, 0); assert.ok(f.state.lookups.length > 0);
});

test("ownership, CSRF and actual incarnation fence admission and subsequent delivery", async t => {
  const f = await fixture(t, true); const bob = await f.otherCookie();
  assert.equal((await f.request("/intent-a", "PUT", admission, bob)).status, 404);
  assert.equal((await f.request(`?expected_session_incarnation=${incarnation}`, "GET", undefined, bob)).status, 404);
  assert.equal((await f.request("/intent-a", "PUT", admission, undefined, "https://invalid.example")).status, 403);
  assert.equal((await f.request("/intent-a", "PUT", { ...admission, expected_session_incarnation: "old" })).status, 409);
  await f.admit(); f.state.incarnation = "replacement"; f.advance();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.state.posts.length, 0);
});

test("retained admitted replies still protect lifecycle operations after action retirement", async t => {
  const f = await fixture(t);
  let release!: () => void;
  f.state.postWait = new Promise<void>(resolve => { release = resolve; });
  try {
    await f.admit();
    await f.until(() => f.state.posts.length === 1);
    assert.equal((await f.list()).items[0]!.state, "sending");
    assert.equal((await f.lifecycle("", "DELETE")).status, 409);
    assert.equal((await f.lifecycle("/archive", "POST", { expected_session_incarnation: incarnation })).status, 409);
    assert.equal((await f.list()).items[0]!.text, admission.text);
  } finally { release(); }
});

test("a second edge process sharing the DB cannot POST an already claimed intent", async t => {
  const f = await fixture(t); f.state.mode = "submitted";
  const other = createEdgeServer(f.config, { outboxPollIntervalMs: 20 });
  await listenOnLoopback(other); t.after(() => stop(other));
  await f.admit(); f.advance();
  await f.until(async () => (await f.list()).items[0]?.state === "submitted");
  assert.equal(f.state.posts.length, 1); assert.equal(f.state.submitted, 1);
});

test("a second edge leaves a live compaction retry in flight", async t => {
  const f = await fixture(t);
  f.state.provider = "claude";
  f.state.mode = "compaction";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "queued"
    && (await f.list()).items[0]?.error_code === "claude-compaction-in-progress");

  f.state.mode = "submitted";
  let release!: () => void;
  f.state.postWait = new Promise<void>(resolve => { release = resolve; });
  try {
    f.advance();
    await f.until(() => f.state.posts.length === 2);
    const activeRequestId = f.state.posts[1]!.request_id;
    const scope = { principalId: "legacy", machine: "fixture", sessionId: "session-a", incarnation };
    const generation = outboxCredentialGeneration(
      { id: "legacy", token: f.config.clientToken, machines: ["fixture"], permissions: [] }, f.config.machines[0]!);
    const store = new OutboxStore(f.statePath);
    let probeRequestId: string;
    try {
      // Reconciliation visits the active retry before this known-unknown row.
      // Its lookup proves the peer ran reconciliation without a timing sleep.
      probeRequestId = "recovery-probe-request";
      store.transfer(scope, [{ id: "recovery-probe", text: "Earlier uncertain reply", request_id: probeRequestId }], generation);
    } finally { store.close(); }

    const other = createEdgeServer(f.config, { outboxPollIntervalMs: 20 });
    await listenOnLoopback(other);
    try {
      f.advance(30_000);
      await f.until(() => f.state.lookups.includes(probeRequestId));
      const retry = (await f.list()).items.find(item => item.id === "intent-a")!;
      assert.equal(retry.state, "sending", "a peer cannot expose an unknown outcome while the POST is live");
      assert.equal(retry.request_id, activeRequestId);
      assert.ok(!f.state.lookups.includes(String(activeRequestId)), "the peer cannot reconcile the live attempt");
    } finally { await stop(other); }
  } finally { release(); }

  await f.until(async () => (await f.list()).items.find(item => item.id === "intent-a")?.state === "submitted");
  assert.equal(f.state.posts.length, 2);
  assert.equal(f.state.submitted, 1);
});

test("changed machine credentials do not inherit queued submission", async t => {
  const f = await fixture(t); await f.admit();
  // Same principal ID after an operator changes its token is a new admission
  // authority. Preserve text, but do not submit the old authorized intention.
  Object.assign(f.config.machines[0]!, { token: "rotated-synthetic-upstream" });
  f.advance(); await f.until(async () => (await f.list()).items[0]?.state === "refused");
  assert.equal(f.state.posts.length, 0);
  assert.equal((await f.list()).items[0]?.error_code, "outbox-authorization-changed");
});

test("an unavailable durable DB does not acknowledge an in-memory shared queue", async t => {
  const edge = createEdgeServer(makeEdgeConfig({ accessDbPath: null }));
  const { base } = await listenOnLoopback(edge); t.after(() => stop(edge));
  const response = await fetch(`${base}${target}/intent-a`, { method: "PUT", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(admission) });
  assert.equal(response.status, 503);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "outbox-durability-unavailable");
});

test("client-supplied authority and stale compose targets are rejected before storage", async t => {
  const f = await fixture(t);
  assert.equal((await f.request("/intent-a", "PUT", { ...admission, principal_id: "another-owner" })).status, 400);
  assert.equal((await f.request("", "PATCH", { expected_session_incarnation: "stale", base_revision: 0,
    operation: "begin_compose", hold_id: "draft-a" })).status, 400);
  assert.equal((await f.list()).items.length, 0);
});

test("discard of a current refused reply is durable and shared, and sends nothing", async t => {
  for (const multiUser of [false, true]) await t.test(multiUser ? "session owner" : "legacy principal", async t => {
    const f = await fixture(t, multiUser);
    await f.admit();
    await f.until(async () => (await f.list()).items[0]?.state === "refused");
    const refused = (await f.list()).items[0]!;
    const posts = f.state.posts.length;
    const response = await f.request("/intent-a", "PATCH", { operation: "discard_refused", base_revision: refused.revision,
      expected_session_incarnation: incarnation });
    assert.equal(response.status, 200);
    assert.equal((await f.list()).items[0]?.state, "cancelled");
    await f.restart();
    assert.equal((await f.list()).items[0]?.state, "cancelled", "another authenticated viewer after restart sees the recorded discard");
    assert.equal(f.state.posts.length, posts);
  });
});

test("retry of a refused reply is incarnation fenced, revision fenced, and uses a new provider request once", async t => {
  const f = await fixture(t);
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "refused");
  const refused = (await f.list()).items[0]!;
  const action = { operation: "retry_refused", resend_of: refused.receipt!.request_id, base_revision: refused.revision, expected_session_incarnation: incarnation };
  assert.equal((await f.request("/intent-a", "PATCH", { ...action, expected_session_incarnation: "stale-incarnation" })).status, 409);
  assert.equal(f.state.posts.length, 1);
  f.state.mode = "submitted";
  assert.equal((await f.request("/intent-a", "PATCH", action)).status, 200);
  assert.equal((await f.request("/intent-a", "PATCH", action)).status, 409, "double click or lost-ack replay cannot schedule another attempt");
  await f.until(async () => (await f.list()).items[1]?.state === "submitted");
  assert.equal(f.state.posts.length, 2);
  assert.notEqual(f.state.posts[0]?.request_id, f.state.posts[1]?.request_id);
  assert.equal(f.state.posts[1]?.text, refused.text);
  const submitted = (await f.list()).items[1]!;
  assert.equal((await f.request(`/${submitted.id}`, "PATCH", { expected_session_incarnation: incarnation, operation: "discard_refused", base_revision: submitted.revision })).status, 409,
    "discard must never hide an input that may have been sent");
});


test("retire of a submitted reply is durable and shared, keeps its record, and sends nothing", async t => {
  for (const multiUser of [false, true]) await t.test(multiUser ? "session owner" : "legacy principal", async t => {
    const f = await fixture(t, multiUser);
    f.state.mode = "submitted";
    await f.admit();
    await f.until(async () => (await f.list()).items[0]?.state === "submitted");
    const submitted = (await f.list()).items[0]!;
    const posts = f.state.posts.length;
    const action = { operation: "retire_submitted", base_revision: submitted.revision, expected_session_incarnation: incarnation };
    assert.equal((await f.request("/intent-a", "PATCH", { ...action, expected_session_incarnation: "stale-incarnation" })).status,
      multiUser ? 403 : 404, "a stale incarnation is not owned and addresses no row");
    assert.equal((await f.request("/intent-a", "PATCH", { ...action, base_revision: submitted.revision + 1 })).status, 409);
    assert.equal((await f.list()).items[0]?.state, "submitted", "a fenced retire leaves the row unchanged");
    const response = await f.request("/intent-a", "PATCH", action);
    assert.equal(response.status, 200);
    const retired = (await response.json() as { data: { item: SharedOutboxItem } }).data.item;
    assert.equal(retired.state, "cancelled");
    assert.equal(retired.text, submitted.text);
    assert.equal(retired.request_id, submitted.request_id);
    assert.deepEqual(retired.receipt, submitted.receipt);
    assert.equal((await f.request("/intent-a", "PATCH", action)).status, 409, "a replayed retire cannot change the row again");
    assert.equal((await f.request("/intent-a", "PATCH", { ...action, base_revision: retired.revision })).status, 409);
    await f.restart();
    assert.equal((await f.list()).items[0]?.state, "cancelled", "another authenticated viewer after restart sees the retire");
    assert.equal(f.state.posts.length, posts);
  });
});

test("retire never changes a reply that is not submitted", async t => {
  const retire = (f: Awaited<ReturnType<typeof fixture>>, item: SharedOutboxItem) => f.request(`/${item.id}`, "PATCH",
    { operation: "retire_submitted", base_revision: item.revision, expected_session_incarnation: incarnation });
  const unchanged = async (f: Awaited<ReturnType<typeof fixture>>, id: string, state: string) => {
    const item = (await f.list()).items.find(value => value.id === id)!;
    assert.equal(item.state, state);
    assert.equal((await retire(f, item)).status, 409, `${state} is not retired`);
    assert.deepEqual((await f.list()).items.find(value => value.id === id), item);
  };
  await t.test("refused", async t => {
    const f = await fixture(t); await f.admit();
    await f.until(async () => (await f.list()).items[0]?.state === "refused");
    await unchanged(f, "intent-a", "refused");
  });
  await t.test("unknown", async t => {
    const f = await fixture(t); f.state.mode = "lost"; f.state.lookup = "missing";
    await f.admit(); f.advance();
    await f.until(async () => (await f.list()).items[0]?.state === "unknown");
    await unchanged(f, "intent-a", "unknown");
  });
  await t.test("command dispatched", async t => {
    const f = await fixture(t); f.state.mode = "command"; await f.admit();
    await f.until(async () => (await f.list()).items[0]?.state === "command_dispatched");
    await unchanged(f, "intent-a", "command_dispatched");
  });
  await t.test("sending, queued and held", async t => {
    const f = await fixture(t); f.state.mode = "submitted";
    let release!: () => void;
    f.state.postWait = new Promise(resolve => { release = resolve; });
    try {
      await f.admit();
      await f.until(async () => (await f.list()).items[0]?.state === "sending");
      const queued = await f.admit("intent-b", "A queued follow-up");
      await unchanged(f, "intent-a", "sending");
      await unchanged(f, "intent-b", "queued");
      assert.equal((await f.request("/intent-b", "PATCH", { operation: "hold", hold: "hold-a", base_revision: queued.revision,
        expected_session_incarnation: incarnation })).status, 200);
      await unchanged(f, "intent-b", "queued");
      assert.equal((await f.list()).items.find(item => item.id === "intent-b")?.edit_hold, "hold-a");
    } finally { release(); }
  });
});

test("retire is limited to the owner of the exact session and the request origin", async t => {
  const f = await fixture(t, true); f.state.mode = "submitted";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "submitted");
  const submitted = (await f.list()).items[0]!;
  const action = { operation: "retire_submitted", base_revision: submitted.revision, expected_session_incarnation: incarnation };
  const bob = await f.otherCookie();
  assert.equal((await f.request("/intent-a", "PATCH", action, bob, undefined, "bob")).status, 404, "another owner cannot address this session");
  assert.equal((await f.request("/intent-a", "PATCH", action, undefined, "https://invalid.example")).status, 403);
  const ownership = new AccessStore(f.statePath);
  assert.equal(ownership.revokeSession("alice", "fixture", "session-a", incarnation), true);
  assert.equal((await f.request("/intent-a", "PATCH", action)).status, 404, "a former owner without dispatch access cannot retire");
  ownership.claimSession({ principalId: "alice", machine: "fixture", sessionId: "session-a", incarnation }); ownership.close();
  const preferences = new MachinePreferencesStore(f.statePath);
  preferences.write("alice", "fixture", false, "fixture", "alice");
  assert.equal((await f.request("/intent-a", "PATCH", action)).status, 403, "a disabled machine grants no dispatch access");
  preferences.write("alice", "fixture", true, "fixture", "alice"); preferences.close();
  assert.deepEqual((await f.list()).items[0], submitted);
});

for (const change of ["replaced", "removed"] as const) test(`#333 ${change} target cancels queued replies for every reader`, async t => {
  const f = await fixture(t);
  const scope = { principalId: "legacy", machine: "fixture", sessionId: "session-a", incarnation };
  await f.restart(() => {
    const store = new OutboxStore(f.statePath);
    store.admit(scope, "obsolete", "Earlier queued reply", outboxCredentialGeneration(
      { id: "legacy", token: f.config.clientToken, machines: ["fixture"], permissions: [] }, f.config.machines[0]!));
    store.transfer(scope, [{ id: "unknown", text: "Earlier uncertain reply", request_id: "old-request" }], outboxCredentialGeneration(
      { id: "legacy", token: f.config.clientToken, machines: ["fixture"], permissions: [] }, f.config.machines[0]!));
    store.close();
    if (change === "replaced") f.state.incarnation = "replacement";
    else f.state.sessionPresent = false;
  });
  const readOther = await f.otherReader();
  await f.until(async () => (await f.list()).items.find(item => item.id === "obsolete")?.state === "cancelled");
  const cancelled = (await f.list()).items.find(item => item.id === "obsolete")!;
  assert.equal(cancelled.state, "cancelled", "obsolete queued rows must disappear on every client");
  assert.equal(cancelled.error_code, "outbox-session-changed");
  assert.deepEqual((await readOther()).items.find(item => item.id === "obsolete"), cancelled);
  assert.equal(f.state.posts.length, 0, "obsolete text is never dispatched");
  await f.restart();
  assert.deepEqual((await f.list()).items.find(item => item.id === "obsolete"), cancelled, "cancellation survives restart without revision churn");
  const store = new OutboxStore(f.statePath);
  try {
    const replay = store.admit(scope, cancelled.id, cancelled.text, "credentials");
    assert.equal(replay.created, false);
    assert.deepEqual({ ...replay.item, delivery_state: null }, cancelled, "the same ID cannot recreate a cancelled intention");
  } finally { store.close(); }
  const db = new DatabaseSync(f.statePath);
  try { assert.equal((db.prepare("SELECT obsolete FROM outbox_attempts WHERE request_id='old-request'").get() as { obsolete: number }).obsolete, change === "replaced" ? 1 : 0); }
  finally { db.close(); }
});

for (const multiUser of [false, true]) test(`#333 sweeps stored obsolete rows without a candidate for ${multiUser ? "an updated owner grant" : "the legacy principal"}`, async t => {
  const f = await fixture(t, multiUser);
  const scope = { principalId: multiUser ? "alice" : "legacy", machine: "fixture", sessionId: "session-a", incarnation };
  const generation = outboxCredentialGeneration(multiUser ? f.config.principals[0]! :
    { id: "legacy", token: f.config.clientToken, machines: ["fixture"], permissions: [] }, f.config.machines[0]!);
  let preserved: SharedOutboxItem[] = [];
  await f.restart(() => {
    const store = new OutboxStore(f.statePath);
    for (const state of ["refused", "submitted", "command_dispatched", "sending"] as const) {
      store.admit(scope, state, `Earlier ${state} reply`, generation);
      const attempt = store.claim(store.candidate(scope)!, crypto.randomUUID())!;
      if (state !== "sending") store.settle(attempt, { request_id: attempt.item.request_id, session_id: scope.sessionId,
        session_incarnation: incarnation, outcome: state, code: state === "refused" ? "structured-prompt-unsupported" : null });
    }
    store.transfer(scope, [{ id: "unknown", text: "Earlier unknown reply", request_id: "historical-request" }], generation);
    store.admit(scope, "held", "Earlier held reply", generation);
    preserved = store.queueSnapshot(scope).items.filter(item => item.state === "submitted" || item.state === "command_dispatched");
    store.close();
    // Represent a stored intention held by the retired editor: no candidate.
    const db = new DatabaseSync(f.statePath);
    db.prepare("UPDATE outbox_items SET queue_eligible=0,intent_json=json_set(intent_json,'$.edit_hold','earlier-hold') WHERE id='held'").run(); db.close();
    if (multiUser) {
      const ownership = new AccessStore(f.statePath);
      ownership.claimSession({ principalId: scope.principalId, machine: scope.machine, sessionId: scope.sessionId, incarnation: "replacement" });
      ownership.close();
    }
    f.state.incarnation = "replacement";
  });
  await f.until(async () => (await f.list()).items.find(item => item.id === "held")?.state === "cancelled");
  const snapshot = await f.list();
  for (const id of ["refused", "held"]) {
    const row = snapshot.items.find(item => item.id === id)!;
    assert.equal(row.state, "cancelled", id);
    assert.equal(row.error_code, "outbox-session-changed", id);
    assert.equal(row.edit_hold, null, id);
  }
  for (const id of ["sending", "unknown"]) {
    const row = snapshot.items.find(item => item.id === id)!;
    assert.ok(row.state === "sending" || row.state === "unknown", id);
    assert.ok(row.request_id, "the original attempt remains available for lookup");
  }
  assert.deepEqual(snapshot.items.filter(item => item.state === "submitted" || item.state === "command_dispatched"), preserved);
  assert.deepEqual((await (await f.otherReader())()).items, snapshot.items);
  assert.equal(f.state.posts.length, 0);
});

test("#333 a failed session observation preserves queued replies until the target is confirmed obsolete", async t => {
  const f = await fixture(t);
  const scope = { principalId: "legacy", machine: "fixture", sessionId: "session-a", incarnation };
  await f.restart(() => {
    const store = new OutboxStore(f.statePath);
    store.admit(scope, "unobserved", "Keep until confirmed", outboxCredentialGeneration(
      { id: "legacy", token: f.config.clientToken, machines: ["fixture"], permissions: [] }, f.config.machines[0]!)); store.close();
    f.state.incarnation = "replacement"; f.state.sessionsAvailable = false;
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await f.list()).items[0]?.state, "queued", "an unavailable machine is not a missing session");
  f.state.sessionsAvailable = true;
  await f.until(async () => (await f.list()).items[0]?.state === "cancelled");
  assert.equal(f.state.posts.length, 0);
});


for (const order of ["queued-before", "admitted-during"] as const) test(`#333 F1 ${order}: deferred stale cleanup cannot block healthy dispatch`, { timeout: 10_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "console-outbox-sweep-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  let release = () => {}, entered = () => {}, posts = 0;
  const deferred = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const stale = createServer(async (_req, res) => {
    entered(); await deferred;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data: { sessions: [] } }));
  });
  const healthy = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") return void res.end(JSON.stringify({ ok: true, data: { sessions: [
      { id: "current", status: "running", agent: "codex", session_incarnation: "current-incarnation",
        capabilities: ["agent-session.reply-delivery.idle-boundary.v1"], idle_ready_boundary: { token: crypto.randomUUID(), generation: "1" } },
    ] } }));
    let text = ""; for await (const chunk of req) text += String(chunk);
    const body = JSON.parse(text); posts++;
    res.end(JSON.stringify({ ok: true, data: { submitted: true, session_incarnation: "current-incarnation",
      receipt: { request_id: body.request_id, session_id: "current", session_incarnation: "current-incarnation", outcome: "submitted", code: null, delivery_kind: "idle_boundary" } } }));
  });
  const machines = [
    { name: "a-stale", url: (await listenOnLoopback(stale)).base, token: "synthetic-stale" },
    { name: "z-healthy", url: (await listenOnLoopback(healthy)).base, token: "synthetic-healthy" },
  ];
  const principal = { id: "owner", token: "synthetic-principal", machines: machines.map(machine => machine.name), permissions: [] };
  const oldTarget = { principalId: principal.id, machine: machines[0]!.name, sessionId: "earlier", incarnation: "earlier-incarnation" };
  const current = { principalId: principal.id, machine: machines[1]!.name, sessionId: "current", incarnation: "current-incarnation" };
  store.admit(oldTarget, "old", "Earlier refused reply", outboxCredentialGeneration(principal, machines[0]!));
  store.refuse(store.candidate(oldTarget)!, "busy");
  const admitHealthy = () => store.admit(current, "new", "New deliberate reply", outboxCredentialGeneration(principal, machines[1]!));
  if (order === "queued-before") admitHealthy();
  const dispatcher = new SharedOutboxDispatcher({ store, access: target => ({ principal, machine: machines.find(machine => machine.name === target.machine)! }) });
  let running: Promise<void> | undefined;
  t.after(async () => {
    dispatcher.stop(); release(); await running;
    await stop(stale); await stop(healthy); store.close(); rmSync(directory, { recursive: true, force: true });
  });
  running = dispatcher.tick();
  await started;
  if (order === "admitted-during") { admitHealthy(); await dispatcher.tick(); }
  assert.equal(posts, 1, "healthy POST completes before the unrelated stale observation resolves");
  assert.equal(store.get(oldTarget, "old")?.state, "refused", "cleanup is still deferred");
  release(); await running;
  for (let n = 0; n < 150 && store.get(oldTarget, "old")?.state !== "cancelled"; n++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(store.get(oldTarget, "old")?.state, "cancelled", "successful obsolete observation still retires the stale row");
  assert.equal(store.get(current, "new")?.state, "submitted");
  assert.equal(posts, 1);
});

test("an unreachable machine holds back only its own queued replies and is looked up once per round", async t => {
  const directory = mkdtempSync(join(tmpdir(), "console-outbox-unreachable-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  const unreachableRequests: string[] = [], posts: string[] = [];
  const unreachable = createServer((req, _res) => { unreachableRequests.push(`${req.method} ${req.url}`); req.socket.destroy(); });
  const healthy = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") return void res.end(JSON.stringify({ ok: true, data: { sessions: [
      { id: "session-a", status: "running", agent: "codex", session_incarnation: incarnation },
    ] } }));
    let text = ""; for await (const chunk of req) text += String(chunk);
    const body = JSON.parse(text); posts.push(body.text);
    res.end(JSON.stringify({ ok: true, data: { submitted: true, session_incarnation: incarnation,
      receipt: { request_id: body.request_id, session_id: "session-a", session_incarnation: incarnation, outcome: "submitted", code: null } } }));
  });
  const machines = [
    { name: "a-unreachable", url: (await listenOnLoopback(unreachable)).base, token: "synthetic-unreachable" },
    { name: "z-healthy", url: (await listenOnLoopback(healthy)).base, token: "synthetic-healthy" },
  ];
  const access = (target: { principalId: string; machine: string }) => ({
    principal: { id: target.principalId, token: `synthetic-${target.principalId}`, machines: machines.map(machine => machine.name), permissions: [] },
    machine: machines.find(machine => machine.name === target.machine)!,
  });
  const dispatcher = new SharedOutboxDispatcher({ store, access });
  t.after(async () => {
    dispatcher.stop(); await stop(unreachable); await stop(healthy);
    store.close(); rmSync(directory, { recursive: true, force: true });
  });
  const admit = (principalId: string, machine: string, sessionId: string) => {
    const scope = { principalId, machine, sessionId, incarnation };
    const { principal, machine: config } = access(scope);
    store.admit(scope, "reply", `Reply from ${principalId}`, outboxCredentialGeneration(principal, config));
    return () => store.get(scope, "reply")!;
  };
  // Targets are served in this order, so the healthy send falls between two replies for the unreachable machine.
  const before = admit("first", "a-unreachable", "session-a"), sent = admit("first", "z-healthy", "session-a"),
    after = admit("second", "a-unreachable", "session-b");
  for (const round of [1, 2]) {
    await dispatcher.tick();
    assert.equal(sent().state, "submitted", "the healthy machine's reply goes out in the first round");
    for (const held of [before(), after()]) {
      assert.deepEqual([held.state, held.request_id, held.error_code], ["queued", null, null], "a failed lookup decides nothing");
    }
    assert.deepEqual(unreachableRequests, Array(round).fill("GET /sessions"), "one lookup per round, and no send");
  }
  assert.deepEqual(posts, ["Reply from first"]);
});

test("cleanup skips only the unreachable machine's replies and still cancels obsolete ones on other machines", async t => {
  const directory = mkdtempSync(join(tmpdir(), "console-outbox-sweep-unreachable-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  let failedLookups = 0;
  const unreachable = createServer(req => { failedLookups++; req.socket.destroy(); });
  const healthy = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data: { sessions: [] } }));
  });
  const machines = [
    { name: "a-unreachable", url: (await listenOnLoopback(unreachable)).base, token: "synthetic-unreachable" },
    { name: "z-healthy", url: (await listenOnLoopback(healthy)).base, token: "synthetic-healthy" },
  ];
  const principal = { id: "owner", token: "synthetic-principal", machines: machines.map(machine => machine.name), permissions: [] };
  const dispatcher = new SharedOutboxDispatcher({ store, access: target => ({ principal, machine: machines.find(machine => machine.name === target.machine)! }) });
  t.after(async () => {
    dispatcher.stop(); await stop(unreachable); await stop(healthy);
    store.close(); rmSync(directory, { recursive: true, force: true });
  });
  // Refused replies are not dispatched, so only cleanup looks up these machines. It visits them in this order.
  const [kept, obsolete] = machines.map(machine => {
    const scope = { principalId: principal.id, machine: machine.name, sessionId: "earlier", incarnation };
    store.admit(scope, "reply", "Earlier refused reply", outboxCredentialGeneration(principal, machine));
    store.refuse(store.candidate(scope)!, "busy");
    return () => store.get(scope, "reply")!;
  });
  const before = kept!();
  await dispatcher.tick();
  const deadline = Date.now() + 2_000;
  while (obsolete!().state !== "cancelled" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(failedLookups, 1, "the unreachable machine was looked up first");
  assert.equal(obsolete!().state, "cancelled", "the healthy machine's obsolete reply is cleaned up in the same pass");
  assert.deepEqual(kept!(), before, "a failed lookup changes nothing on the unreachable machine");
});

// Exercise the lifecycle endpoint: replacing a daemon snapshot alone does not
// acquire the durable archive fence that caused this regression.
import { archiveResumeOutbox } from "./support/archiveResumeOutbox.ts";
test("#339 archive and resume admit a new refused reply with revision-valid actions after restart", async () => {
  const f = await archiveResumeOutbox();
  const put = (id: string, expected: string) => f.request(`/api/sessions/fixture/shared-reply/outbox/${id}`, {
    method: "PUT", body: JSON.stringify({ text: "Synthetic refused reply", expected_session_incarnation: expected }),
  });
  try {
    assert.equal((await put("earlier", "inc-1")).status, 201);
    await f.until(async () => (await f.list("inc-1")).items[0]?.state === "refused");
    await f.archiveAndResume();
    await f.restart();
    const response = await put("current", "inc-2");
    assert.equal(response.status, 201, `new incarnation must admit input: ${await response.text()}`);
    await f.until(async () => (await f.list()).items[0]?.state === "refused");
    await f.until(async () => (await f.list("inc-1")).items[0]?.state === "cancelled");
    await f.restart();
    const item = (await f.list()).items[0]!;
    assert.equal(item.state, "refused"); assert.equal(item.error_code, "structured-prompt-unsupported");
    const patch = (operation: string, row: typeof item) => f.request(`/api/sessions/fixture/shared-reply/outbox/${row.id}`, {
      method: "PATCH", body: JSON.stringify({ operation, base_revision: row.revision, expected_session_incarnation: "inc-2",
        ...(operation === "retry_refused" ? { resend_of: row.request_id } : {}) }),
    });
    assert.equal((await patch("retry_refused", item)).status, 200);
    await f.until(async () => (await f.list()).items[1]?.state === "refused");
    assert.equal((await patch("discard_refused", (await f.list()).items[1]!)).status, 200);
    assert.equal((await f.list()).items[1]?.state, "cancelled");
    assert.equal(f.posts(), 3, "reload never resends a refusal; only explicit Retry sends again");
  } finally { await f.close(); }
});


test("#339 F1 a duplicate archive refused as session-not-found cannot re-fence the resumed incarnation", async () => {
  const f = await archiveResumeOutbox();
  try {
    const put = (id: string, expected: string) => f.request(`/api/sessions/fixture/shared-reply/outbox/${id}`, {
      method: "PUT", body: JSON.stringify({ text: "Synthetic refused reply", expected_session_incarnation: expected }),
    });
    assert.equal((await put("earlier", "inc-1")).status, 201);
    await f.until(async () => (await f.list("inc-1")).items[0]?.state === "refused");
    await f.archiveAndResume({ duplicateArchive: true });
    const response = await put("current", "inc-2");
    assert.equal(response.status, 201, `duplicate archive must not block the new incarnation: ${await response.text()}`);
    await f.until(async () => (await f.list()).items[0]?.state === "refused");
    assert.equal(f.posts(), 2);
  } finally { await f.close(); }
});

test("#340 upgrade repairs a verified completed legacy archive after resume and edge restart", async () => {
  const f = await archiveResumeOutbox();
  try {
    await f.archiveAndResume({ legacyFence: true });
    await f.restart();
    const blocked = await f.request("/api/sessions/fixture/shared-reply/outbox/unverified", {
      method: "PUT", body: JSON.stringify({ text: "Unverified legacy input", expected_session_incarnation: "inc-2" }),
    });
    assert.equal(blocked.status, 409, "a new incarnation alone cannot identify the operation protected by a legacy row");
    assert.equal((await blocked.json() as { error: { code: string } }).error.code, "outbox-lifecycle-pending");
    f.repairLegacyFence();
    await f.restart();
    const response = await f.request("/api/sessions/fixture/shared-reply/outbox/upgrade", {
      method: "PUT", body: JSON.stringify({ text: "A deliberate reply after upgrade", expected_session_incarnation: "inc-2" }),
    });
    assert.equal(response.status, 201, `completed legacy archive must not block replacement input: ${await response.text()}`);
  } finally { await f.close(); }
});

// Exercise the tester's lifecycle orders without a browser or native runtime.
test("#340 a fresh archived and resumed session can be archived again", async () => {
  const f = await archiveResumeOutbox();
  try {
    await f.archiveAndResume();
    assert.equal(f.fence(), undefined, "the first archive released its fence");
    const response = await f.request("/api/sessions/fixture/shared-reply/archive", { method: "POST",
      body: JSON.stringify({ expected_session_incarnation: "inc-2" }) });
    assert.equal(response.status, 200);
    assert.equal(f.fence(), undefined);
  } finally { await f.close(); }
});

test("#340 a fresh archived and resumed session can be deleted", async () => {
  const f = await archiveResumeOutbox();
  try {
    await f.archiveAndResume();
    assert.equal(f.fence(), undefined);
    assert.equal((await f.request("/api/sessions/fixture/shared-reply", { method: "DELETE" })).status, 200);
    assert.equal(f.deleteCalls(), 1);
  } finally { await f.close(); }
});

for (const next of ["delete", "archive"] as const) test(`#340 a completed delete failure after resume permits ${next} recovery`, async () => {
  const f = await archiveResumeOutbox({ deleteFailure: { status: 500, code: "session-termination-failed" } });
  try {
    await f.archiveAndResume();
    assert.equal(f.fence(), undefined, "no archive fence survives resume");
    assert.equal((await f.request("/api/sessions/fixture/shared-reply", { method: "DELETE" })).status, 500);
    const response = await f.request(`/api/sessions/fixture/shared-reply${next === "archive" ? "/archive" : ""}`, {
      method: next === "archive" ? "POST" : "DELETE",
      ...(next === "archive" ? { body: JSON.stringify({ expected_session_incarnation: "inc-2" }) } : {}),
    });
    assert.equal(response.status, 200, `completed delete must allow recovery; retained fence: ${JSON.stringify(f.fence())}`);
    if (next === "delete") assert.equal(f.deleteCalls(), 2);
    else assert.equal(f.fence(), undefined);
  } finally { await f.close(); }
});


test("shared refused receipt retains a safe observation across restart", async t => {
  const f = await fixture(t);
  f.state.observation = "region-not-single-row";
  await f.request("/intent-a", "PUT", admission);
  f.advance();
  await f.until(async () => (await f.list()).items[0]?.state === "refused");
  assert.equal((await f.list()).items[0]?.receipt?.observation, "region-not-single-row");
  await f.restart(() => {});
  assert.equal((await f.list()).items[0]?.receipt?.observation, "region-not-single-row");
});

for (const mode of ["pending-lost", "pending-post"]) test(`${mode} stays waiting and reconciles the original attempt`, async t => {
  const f = await fixture(t); f.state.mode = mode; await f.admit();
  await f.until(async () => f.state.lookups.length > 0);
  const key = String(f.state.posts[0]!.request_id);
  f.state.receipts.set(key, { request_id: key, session_id: "session-a", session_incarnation: incarnation, outcome: "pending", code: null });
  f.advance();
  await f.until(async () => f.state.lookups.length >= 2);
  assert.equal((await f.list()).items[0]?.state, "sending");
  assert.equal(f.state.posts.length, 1);
  f.state.receipts.set(key, { request_id: key, session_id: "session-a", session_incarnation: incarnation, outcome: "submitted", code: null, delivery_kind: "idle_boundary" });
  f.advance(); await f.until(async () => (await f.list()).items[0]?.state === "submitted");
  assert.ok(f.state.lookups.every(id => id === key));
});

for (const code of ["prompt-attempt-abandoned", "prompt-attempts-saturated"]) test(`${code} is refused and can be resent`, async t => {
  const f = await fixture(t); f.state.mode = code; await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "refused");
  const item = (await f.list()).items[0]!; assert.equal(item.error_code, code);
  f.state.mode = "submitted";
  assert.equal((await f.request("/intent-a", "PATCH", { operation: "retry_refused", resend_of: item.receipt!.request_id, base_revision: item.revision, expected_session_incarnation: incarnation })).status, 200);
  await f.until(async () => (await f.list()).items[1]?.state === "submitted");
  assert.notEqual(f.state.posts[0]?.request_id, f.state.posts[1]?.request_id);
});

for (const failure of ["missing", "unavailable"]) test(`a confirmed pending receipt survives ${failure} lookup and restart until submission`, async t => {
  const f = await fixture(t); f.state.mode = "pending-post"; await f.admit();
  await f.until(async () => (await f.list()).items[0]?.receipt?.outcome === "pending" && f.state.lookups.length > 0);
  const key = String(f.state.posts[0]!.request_id);
  await f.restart();
  f.state.lookup = failure;
  const previous = f.state.lookups.length;
  f.advance(); await f.until(() => f.state.lookups.length > previous);
  await new Promise(resolve => setTimeout(resolve, 50));
  const waiting = (await f.list()).items[0]!;
  assert.equal(waiting.state, "sending");
  assert.equal(waiting.receipt?.outcome, "pending");
  assert.equal(f.state.posts.length, 1);
  f.state.lookup = "normal";
  f.state.receipts.set(key, { request_id: key, session_id: "session-a", session_incarnation: incarnation, outcome: "submitted", code: null, delivery_kind: "idle_boundary" });
  f.advance(); await f.until(async () => (await f.list()).items[0]?.state === "submitted");
  assert.ok(f.state.lookups.every(id => id === key));
});

test("conversation delivery maps each receipt and keeps submitted proof and text", async t => {
  for (const [mode, outcome, visible, proof] of [
    ["pending-post", "pending", "sending"], ["unknown-receipt", "unknown", "unknown"],
    ["refused", "refused", "not delivered"], ["command", "command_dispatched", "delivered"],
    ...["native_ack", "bridge_ack", "queue_sighting", "hook_turn", "transcript_match", ""].map(proof =>
      ["submitted", "submitted", "delivered", proof]),
  ] as const) await t.test(proof || mode!, async t => {
    const f = await fixture(t);
    f.state.mode = mode!;
    f.state.proof = proof ?? "";
    await f.admit();
    await f.until(async () => (await f.list()).items[0]?.receipt?.outcome === outcome);
    const item = (await f.list()).items[0]!;
    assert.equal(item.text, admission.text);
    assert.equal(item.delivery_state, visible);
    assert.equal(item.receipt?.delivery_proof, proof || undefined);
  });
});

test("conversation delivery fences settle and never replays to another launch", async t => {
  const f = await fixture(t, true);
  f.state.mode = "unknown-receipt";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const id = (await f.list()).items[0]!.request_id!;
  assert.equal((await f.check(id, incarnation, "")).status, 401);
  assert.equal((await f.check(id, incarnation, undefined, "https://foreign.invalid")).status, 403);
  assert.equal((await f.check(id, incarnation, undefined, undefined, "bob")).status, 409);
  assert.equal((await f.check(id, incarnation, await f.otherCookie(), undefined, "bob")).status, 404, "the session is hidden from a non-owner");
  assert.equal((await f.check(id, "other-launch")).status, 403, "the grant is scoped to the original launch");
  assert.equal((await f.check("other-request")).status, 409);
  assert.deepEqual(f.state.settles, []);
  f.state.settleCode = "session-incarnation-conflict";
  const conflict = await f.check(id);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "session-incarnation-conflict");
  assert.deepEqual(f.state.settles, [id]);
  assert.equal(f.state.posts.length, 1);
  assert.equal((await f.list()).items[0]?.state, "unknown");
});

test("conversation delivery accepts transcript proof from Check without another send", async t => {
  const f = await fixture(t);
  f.state.mode = "unknown-receipt";
  f.state.settleCode = "submitted";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const item = (await f.list()).items[0]!;
  const response = await f.check(item.request_id!);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.receipt.delivery_proof, "transcript_match");
  await f.restart();
  const delivered = (await f.list()).items[0]!;
  assert.equal(delivered.delivery_state, "delivered");
  assert.equal(delivered.text, item.text);
  assert.equal(delivered.receipt?.delivery_proof, "transcript_match");
  assert.equal(f.state.posts.length, 1);
});

for (const missing of ["no-route", "not-found"]) test(`conversation delivery 404 (${missing}) keeps unknown text with no resend or repeated check`, async t => {
  const f = await fixture(t);
  f.state.mode = "unknown-receipt";
  f.state.settleCode = missing;
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const item = (await f.list()).items[0]!;
  const response = await f.check(item.request_id!);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, "outbox-settle-unsupported");
  assert.deepEqual((await f.list()).items[0], item);
  assert.equal((await f.request("/intent-a", "PATCH", { operation: "retry_refused", base_revision: item.revision,
    resend_of: item.request_id, expected_session_incarnation: incarnation })).status, 409);
  // The edge keeps reading the original receipt, but only a user press reaches the settle route.
  await f.restart();
  const lookups = f.state.lookups.length;
  await f.until(() => f.state.lookups.length > lookups);
  assert.deepEqual(f.state.settles, [item.request_id]);
  assert.equal((await f.list()).items[0]!.state, "unknown");
  assert.equal(f.state.posts.length, 1);
});

test("conversation delivery only permits one linked resend after a repeated check proves refusal", async t => {
  const f = await fixture(t);
  f.state.mode = "unknown-receipt";
  f.state.provider = "agy"; f.state.phase = "idle";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const original = (await f.list()).items[0]!;
  const id = original.request_id!;
  const resend = (item: SharedOutboxItem, predecessor = id) => f.request(`/${item.id}`, "PATCH", {
    operation: "retry_refused", resend_of: predecessor, base_revision: item.revision, expected_session_incarnation: incarnation,
  });
  assert.equal((await resend(original)).status, 409);
  const first = await f.check(id);
  assert.equal(first.status, 409);
  assert.equal((await first.json()).error.code, "composer-not-empty");
  assert.equal((await f.list()).items[0]?.state, "unknown");
  f.advance(30_000);
  f.state.settleCode = "prompt-not-delivered";
  assert.equal((await f.check(id)).status, 409);
  assert.deepEqual(f.state.settles, [id, id]);
  const refused = (await f.list()).items[0]!;
  assert.equal(refused.state, "refused");
  assert.equal(refused.text, original.text);
  assert.equal((await resend(refused, "other-request")).status, 409);
  f.state.mode = "submitted";
  assert.equal((await resend(refused)).status, 200);
  assert.equal((await resend(refused)).status, 409);
  await f.until(async () => (await f.list()).items.some(item => item.state === "submitted"));
  const sent = (await f.list()).items.find(item => item.state === "submitted")!;
  assert.notEqual(sent.id, original.id);
  assert.equal(sent.resend_of, id);
  assert.equal(sent.text, original.text);
  assert.ok(sent.request_id && sent.request_id !== id);
  assert.equal((await resend(sent, sent.request_id)).status, 409);
  assert.deepEqual(f.state.posts.map(post => post.request_id), [id, sent.request_id]);
  assert.deepEqual(resendRecord(f, id), { outcome: "refused", code: "prompt-not-delivered", confirmations: [] },
    "a proven resend is recorded by its refused receipt alone");
});

test("a resend without resend_of needs a check that proves the refusal", async t => {
  const f = await fixture(t);
  f.state.mode = "unknown-receipt";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const unknown = (await f.list()).items[0]!;
  const resend = (item: SharedOutboxItem) => f.request("/intent-a", "PATCH", {
    operation: "retry_refused", base_revision: item.revision, expected_session_incarnation: incarnation });
  assert.equal((await resend(unknown)).status, 409);
  f.state.settleCode = "prompt-not-delivered";
  assert.equal((await f.check(unknown.request_id!)).status, 409);
  f.state.mode = "submitted";
  assert.equal((await resend((await f.list()).items[0]!)).status, 200);
  await f.until(async () => (await f.list()).items[0]?.state === "submitted");
  assert.equal(f.state.posts.length, 2);
  assert.equal(f.state.submitted, 1);
});

test("a missing receipt on Check leaves the claim unknown without disabling settlement", async t => {
  const f = await fixture(t); f.state.mode = "unknown-receipt";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const item = (await f.list()).items[0]!;
  f.state.settleCode = "prompt-receipt-not-found";
  const result = await f.check(item.request_id!);
  assert.equal(result.status, 404);
  assert.equal((await result.json()).error.code, "prompt-receipt-not-found");
  assert.deepEqual((await f.list()).items[0], item);
  assert.equal(f.state.posts.length, 1);
});

test("an explicit Check reaches the daemon for a pre-queue claim without resuming automatic lookup", async t => {
  const f = await fixture(t); f.state.mode = "unknown-receipt";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const original = (await f.list()).items[0]!;
  await f.restart(() => {
    const db = new DatabaseSync(f.statePath);
    try { db.exec("DROP TABLE outbox_queue_acknowledgements"); } finally { db.close(); }
  });
  const lookups = f.state.lookups.length;
  f.advance();
  f.state.settleCode = "submitted";
  const result = await f.check(original.request_id!);
  assert.equal(f.state.lookups.length, lookups);
  assert.deepEqual(f.state.settles, [original.request_id]);
  assert.equal(result.status, 200);
  assert.equal((await f.list()).items[0]?.state, "submitted");
  assert.equal(f.state.posts.length, 1);
});

test("an unknown slash command stays unknown after Check and cannot be resent", async t => {
  const f = await fixture(t); f.state.mode = "unknown-receipt"; f.state.provider = "claude";
  f.state.settleCode = "structured-prompt-outcome-unknown";
  await f.admit("intent-a", "/compact");
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const id = (await f.list()).items[0]!.request_id!;
  const result = await f.check(id);
  assert.equal((await result.json()).error.details.receipt.outcome, "unknown");
  assert.deepEqual(f.state.settles, [id]);
  const item = (await f.list()).items[0]!;
  assert.equal(item.state, "unknown");
  assert.equal(item.text, "/compact");
  assert.equal((await f.request("/intent-a", "PATCH", { operation: "retry_refused", base_revision: item.revision,
    resend_of: id, expected_session_incarnation: incarnation })).status, 409);
  assert.deepEqual(f.state.posts.map(post => post.request_id), [id]);
});

test("Check resolves an unknown agy shell reply only by its shell outcome and never runs it again", async t => {
  const f = await fixture(t); f.state.provider = "agy"; f.state.phase = "idle";
  await f.admit("intent-a", "! echo hello");
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const unknown = (await f.list()).items[0]!;
  const id = unknown.request_id!;
  assert.equal(unknown.delivery_state, "unknown");
  for (const [code, status] of [["structured-prompt-outcome-unknown", 500], ["submitted", 502]] as const) {
    f.state.settleCode = code;
    assert.equal((await f.check(id)).status, status, code);
    assert.deepEqual((await f.list()).items[0], unknown, `${code} settles nothing`);
  }
  assert.equal((await f.request("/intent-a", "PATCH", { operation: "retry_refused", base_revision: unknown.revision,
    resend_of: id, expected_session_incarnation: incarnation })).status, 409);
  f.state.settleCode = "command_dispatched";
  assert.equal((await f.check(id)).status, 200);
  const settled = (await f.list()).items[0]!;
  assert.deepEqual([settled.state, settled.delivery_state, settled.text], ["command_dispatched", "delivered", "! echo hello"]);
  assert.deepEqual(f.state.settles, [id, id, id]);
  assert.deepEqual(f.state.shellPosts, [{ text: "! echo hello", expected_session_incarnation: incarnation, request_id: id }]);
  assert.deepEqual(f.state.posts, []);
});

test("a keyed prompt rejection before dispatch allows only a linked keyed resend", async t => {
  const f = await fixture(t); f.state.mode = "unsupported-key";
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "refused");
  await f.restart();
  const item = (await f.list()).items[0]!;
  assert.equal(item.error_code, "keyed-prompt-unsupported");
  assert.ok(item.request_id);
  const action = { operation: "retry_refused", base_revision: item.revision, expected_session_incarnation: incarnation };
  assert.equal((await f.request("/intent-a", "PATCH", action)).status, 409);
  f.state.mode = "submitted";
  assert.equal((await f.request("/intent-a", "PATCH", { ...action, resend_of: item.request_id })).status, 200);
  await f.until(async () => (await f.list()).items[1]?.state === "submitted");
  const next = (await f.list()).items[1]!;
  assert.equal(next.resend_of, item.request_id);
  assert.ok(next.request_id && next.request_id !== item.request_id);
  assert.deepEqual(f.state.posts.map(post => post.request_id), [item.request_id, next.request_id]);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
/** What the edge stored about a resent request: its last receipt and any user confirmation. */
function resendRecord(f: Fixture, requestId: string) {
  const db = new DatabaseSync(f.statePath, { readOnly: true });
  try {
    const { receipt } = db.prepare("SELECT receipt FROM outbox_attempts WHERE request_id=?").get(requestId) as { receipt: string };
    const { outcome, code } = JSON.parse(receipt) as { outcome: string; code: string };
    return { outcome, code, confirmations: db.prepare("SELECT * FROM outbox_confirmed_resends").all().map(row => ({ ...row })) };
  } finally { db.close(); }
}
async function unknownReply(f: Fixture, id = "intent-a", text = admission.text): Promise<SharedOutboxItem> {
  f.state.mode = "unknown-receipt";
  await f.admit(id, text);
  return currentReply(f, id, "unknown");
}
async function currentReply(f: Fixture, id: string, state: SharedOutboxItem["state"]): Promise<SharedOutboxItem> {
  const find = async () => (await f.list()).items.find(item => item.id === id)!;
  await f.until(async () => (await find())?.state === state);
  return find();
}
const sendAnyway = (f: Fixture, item: SharedOutboxItem, overrides: Record<string, unknown> = {}) => f.request(`/${item.id}`, "PATCH", {
  operation: "resend_unconfirmed", resend_of: item.request_id, confirm_duplicate: true, base_revision: item.revision,
  expected_session_incarnation: incarnation, ...overrides });
const refusal = async (response: Response) => [response.status, (await response.json() as { error: { code: string } }).error.code];
const SETTLE_REQUIRED = [409, "outbox-settle-required"];

for (const provider of ["claude", "codex", "agy"]) test(`a confirmed resend of an unknown ${provider} reply needs an inconclusive settle and sends one successor`, async t => {
  const f = await fixture(t);
  f.state.provider = provider; if (provider === "agy") f.state.phase = "idle";
  const unknown = await unknownReply(f);
  assert.deepEqual(await refusal(await sendAnyway(f, unknown)), SETTLE_REQUIRED, "nothing was checked yet");
  assert.equal((await f.check(unknown.request_id!)).status, 409);
  const checked = await currentReply(f, "intent-a", "unknown");
  for (const invalid of [{ confirm_duplicate: false }, { confirm_duplicate: undefined }, { resend_of: undefined }])
    assert.deepEqual(await refusal(await sendAnyway(f, checked, invalid)), [400, "outbox-invalid-request"]);
  assert.deepEqual(await refusal(await sendAnyway(f, checked, { resend_of: "other-request" })), [409, "outbox-not-unknown"]);
  assert.deepEqual(await refusal(await sendAnyway(f, checked, { base_revision: checked.revision + 1 })), [409, "outbox-revision-conflict"]);
  assert.equal((await sendAnyway(f, checked, { expected_session_incarnation: "other-launch" })).status, 409);
  assert.deepEqual((await f.list()).items, [checked], "a rejected resend changes nothing");
  assert.equal(f.state.posts.length, 1);

  f.state.mode = "submitted";
  const sent = await Promise.all([sendAnyway(f, checked), sendAnyway(f, checked)]);
  assert.deepEqual(sent.map(response => response.status).sort(), [200, 409], "two presses admit one successor");
  const next = (await sent.find(response => response.status === 200)!.json() as { data: { item: SharedOutboxItem } }).data.item;
  const submitted = await currentReply(f, next.id, "submitted");
  assert.deepEqual([submitted.text, submitted.resend_of], [checked.text, checked.request_id]);
  assert.deepEqual(f.state.posts.map(post => post.request_id), [checked.request_id, submitted.request_id]);
  assert.notEqual(submitted.request_id, checked.request_id);
  const original = await currentReply(f, "intent-a", "cancelled");
  assert.equal(original.text, checked.text);
  assert.equal((await f.list()).items.length, 2);
  const { outcome, confirmations } = resendRecord(f, checked.request_id!);
  assert.equal(outcome, "unknown", "a confirmation does not claim proof");
  assert.deepEqual(confirmations, [{ request_id: checked.request_id, intent_id: "intent-a", successor_id: next.id,
    principal_id: "legacy", confirmed_at: Date.now() }]);
});

test("only the latest settle can allow a confirmed resend, and only by finishing inconclusive", async t => {
  const f = await fixture(t);
  const id = (await unknownReply(f)).request_id!;
  const reply = () => currentReply(f, "intent-a", "unknown");
  const started = async (count: number) => f.until(() => f.state.settles.length === count);
  assert.equal((await f.check(id)).status, 409);
  const releaseFirst = f.holdSettle(), first = f.check(id);
  await started(2);
  assert.deepEqual(await refusal(await sendAnyway(f, await reply())), SETTLE_REQUIRED, "a running settle withdraws the earlier result");
  const releaseSecond = f.holdSettle(), second = f.check(id);
  await started(3);
  releaseFirst(); assert.equal((await first).status, 409);
  assert.deepEqual(await refusal(await sendAnyway(f, await reply())), SETTLE_REQUIRED, "an older settle cannot answer for a newer one");
  releaseSecond(); assert.equal((await second).status, 409);
  for (const code of ["dropped", "malformed", "session-incarnation-conflict"]) {
    f.state.settleCode = code;
    assert.ok((await f.check(id)).status >= 409);
    assert.deepEqual(await refusal(await sendAnyway(f, await reply())), SETTLE_REQUIRED, `${code} is not a result`);
  }
  assert.equal(f.state.posts.length, 1);
  f.state.settleCode = "composer-not-empty";
  await f.check(id);
  f.state.mode = "submitted";
  assert.equal((await sendAnyway(f, await reply())).status, 200);
  await f.until(() => f.state.posts.length === 2);
});

for (const missing of ["no-route", "prompt-receipt-not-found"]) test(`a 404 settle (${missing}) allows a confirmed resend after an edge restart`, async t => {
  const f = await fixture(t);
  const unknown = await unknownReply(f);
  f.state.settleCode = missing;
  assert.equal((await f.check(unknown.request_id!)).status, 404);
  await f.restart();
  f.state.mode = "submitted";
  assert.equal((await sendAnyway(f, await currentReply(f, "intent-a", "unknown"))).status, 200);
  await f.until(() => f.state.posts.length === 2);
});

test("an older state database keeps its unknown reply and gains the confirmed resend after a new settle", async t => {
  const f = await fixture(t);
  const unknown = await unknownReply(f);
  await f.restart(() => {
    const db = new DatabaseSync(f.statePath);
    try {
      db.exec(`DROP TABLE outbox_confirmed_resends; ALTER TABLE outbox_attempts DROP COLUMN settle_check;
        ALTER TABLE outbox_attempts DROP COLUMN settle_inconclusive_at`);
    } finally { db.close(); }
  });
  assert.deepEqual((await f.list()).items, [unknown]);
  assert.deepEqual(await refusal(await sendAnyway(f, unknown)), SETTLE_REQUIRED);
  await f.check(unknown.request_id!);
  f.state.mode = "submitted";
  assert.equal((await sendAnyway(f, await currentReply(f, "intent-a", "unknown"))).status, 200);
});

for (const release of ["Continue queue", "the automatic release"]) test(`a confirmed resend still works after ${release} and waits behind another unconfirmed reply`, async t => {
  const f = await fixture(t);
  await unknownReply(f);
  const continueQueue = async (id: string) => {
    const blockers = await (await f.request(`-blockers?expected_session_incarnation=${incarnation}`)).json() as { data: { blockers: { id: string; revision: number }[] } };
    assert.equal(blockers.data.blockers.length, 1);
    assert.equal((await f.request(`-blockers/${blockers.data.blockers[0]!.id}`, "POST", { expected_session_incarnation: incarnation,
      base_revision: (await currentReply(f, id, "unknown")).revision })).status, 200);
  };
  if (release === "Continue queue") await continueQueue("intent-a"); else f.advance(121_000);
  await unknownReply(f, "intent-b", "Another reply");
  assert.equal(f.state.posts.length, 2);
  const original = await currentReply(f, "intent-a", "unknown");
  await f.check(original.request_id!);
  f.state.mode = "submitted";
  const response = await sendAnyway(f, await currentReply(f, "intent-a", "unknown"));
  assert.equal(response.status, 200);
  const next = (await response.json() as { data: { item: SharedOutboxItem } }).data.item;
  const lookups = f.state.lookups.length;
  await f.until(() => f.state.lookups.length > lookups + 2);
  assert.equal((await currentReply(f, next.id, "queued")).request_id, null);
  assert.equal(f.state.posts.length, 2, "the other unconfirmed reply still holds the queue");
  await continueQueue("intent-b");
  await currentReply(f, next.id, "submitted");
  assert.equal(f.state.posts.length, 3);
});

test("a confirmed resend never runs an unconfirmed agy shell reply again", async t => {
  const f = await fixture(t); f.state.provider = "agy"; f.state.phase = "idle";
  const unknown = await unknownReply(f, "intent-a", "! echo hello");
  await f.check(unknown.request_id!);
  const checked = await currentReply(f, "intent-a", "unknown");
  assert.deepEqual(await refusal(await sendAnyway(f, checked)), [409, "outbox-shell-resend-unavailable"]);
  assert.deepEqual((await f.list()).items, [checked]);
  assert.equal(f.state.shellPosts.length, 1);
});

test("a pause refuses every reply route with one code, and each works once after the resume", async t => {
  const f = await fixture(t);
  f.state.mode = "submitted";
  const operator = new OutboxStore(f.statePath);
  t.after(() => operator.close());
  await f.admit("before", "Before the pause");
  await f.until(async () => (await f.list()).items[0]?.state === "submitted");
  operator.pause("deploy-a", 600_000);
  const posts = f.state.posts.length;
  const during = () => f.request("/during", "PUT", { ...admission, text: "During the pause" });
  const direct: [string, () => Promise<Response>][] = [
    ["send", () => f.lifecycle("/send", "POST", { text: "Direct" })],
    ["prompt", () => f.lifecycle("/prompt", "POST", { text: "Direct" })],
    ["prompt/v2", () => f.lifecycle("/prompt/v2", "POST", { text: "Direct", expected_session_incarnation: incarnation })],
  ];
  for (const [name, call] of [["outbox item", during] as const, ...direct]) {
    const response = await call();
    assert.equal(response.status, 503, name);
    assert.equal((await response.json() as { error: { code: string } }).error.code, "outbox-maintenance", name);
  }
  assert.equal(f.state.posts.length, posts);
  assert.equal((await f.request("/before", "PUT", { ...admission, text: "Before the pause" })).status, 200, "an admitted reply still answers");

  await f.restart();
  assert.equal((await during()).status, 503, "a new edge starts paused");
  operator.resume("deploy-a");
  assert.equal((await during()).status, 201);
  assert.equal((await during()).status, 200);
  await f.until(async () => (await f.list()).items.every(item => item.state === "submitted"));
  assert.deepEqual(f.state.posts.map(post => post.text), ["Before the pause", "During the pause"]);
  // This host has no `send` and `prompt` routes: its 404 shows that the edge forwarded them again.
  for (const [name, call] of direct) assert.equal((await call()).status, name === "prompt/v2" ? 200 : 404, name);
  assert.equal(f.state.posts.length, 3);
  assert.equal(operator.pauseStatus().in_flight, 0, "a direct send leaves no record behind");
});

test("a paused check keeps the earlier inconclusive result, so the confirmed resend still works", async t => {
  const f = await fixture(t);
  f.state.mode = "unknown-receipt";
  const operator = new OutboxStore(f.statePath);
  t.after(() => operator.close());
  await f.admit();
  await f.until(async () => (await f.list()).items[0]?.state === "unknown");
  const unknown = (await f.list()).items[0]!;
  assert.equal((await f.check(unknown.request_id!)).status, 409);
  operator.pause("deploy-a", 600_000);
  assert.equal((await f.check(unknown.request_id!)).status, 503);
  assert.equal(f.state.settles.length, 1);
  const current = (await f.list()).items[0]!;
  const resend = () => f.request("/intent-a", "PATCH", { operation: "resend_unconfirmed", base_revision: current.revision,
    resend_of: current.request_id, confirm_duplicate: true, expected_session_incarnation: incarnation });
  assert.equal((await resend()).status, 503);
  operator.resume("deploy-a");
  assert.equal((await resend()).status, 200);
});
