import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import type { EdgeExtension, EdgeOutboxInput, EdgeOutboxResult, EdgeSubmissionScopeContext } from "../src/extensions.ts";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const primaryToken = "primary-fixture";
const target = { machine: "fixture", sessionId: "fixture-session", sessionIncarnation: "fixture-incarnation" };
const input: EdgeOutboxInput = {
  inputId: "fixture-input",
  target,
  text: "Example reply",
  source: { channel: "companion", label: "Companion device", prefix: "" },
};
const key = { inputId: input.inputId, channel: input.source.channel };

interface DaemonState {
  running: boolean;
  mode: "submitted" | "refused" | "lost";
  posts: string[];
  lookups: string[];
  receipts: Map<string, unknown>;
}

interface ScopeControl {
  active: boolean;
  unavailable: boolean;
  seen: EdgeSubmissionScopeContext[];
}

async function stop(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function fixture(t: TestContext, options: { scoped?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "extension-scope-"));
  const path = join(directory, "state.sqlite");
  const ownership = new AccessStore(path);
  ownership.claimSession({ principalId: "primary", machine: target.machine, sessionId: target.sessionId,
    incarnation: target.sessionIncarnation });
  const state: DaemonState = { running: false, mode: "submitted", posts: [], lookups: [], receipts: new Map() };
  const daemon = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      return res.end(JSON.stringify({ ok: true, data: { sessions: [{
        id: target.sessionId, status: state.running ? "running" : "stopped", agent: "codex",
        session_incarnation: target.sessionIncarnation, provider_resume: { provider: "codex", session_id: "provider-a" },
        capabilities: ["agent-session.reply-delivery.idle-boundary.v1"],
        idle_ready_boundary: { token: crypto.randomUUID(), generation: "1" },
      }] } }));
    }
    if (req.method === "POST" && req.url === `/sessions/${target.sessionId}/prompt/v2`) {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw) as { request_id: string; text: string };
      state.posts.push(body.text);
      const refused = state.mode === "refused";
      const receipt = { request_id: body.request_id, session_id: target.sessionId, session_incarnation: target.sessionIncarnation,
        outcome: refused ? "refused" : "submitted", code: refused ? "structured-prompt-unsupported" : null,
        ...(refused ? {} : { delivery_kind: "idle_boundary" }) };
      state.receipts.set(body.request_id, receipt);
      if (state.mode === "lost") return req.socket.destroy();
      if (refused) {
        res.writeHead(409);
        return res.end(JSON.stringify({ ok: false, error: { code: "structured-prompt-unsupported", details: { receipt } } }));
      }
      return res.end(JSON.stringify({ ok: true, data: { receipt, submitted: true, session_incarnation: target.sessionIncarnation } }));
    }
    if (req.url?.startsWith(`/sessions/${target.sessionId}/prompt/v2/receipts/`)) {
      const id = req.url.split("/receipts/")[1]!.split("?")[0]!;
      state.lookups.push(id);
      const receipt = state.receipts.get(id);
      if (receipt) return res.end(JSON.stringify({ ok: true, data: { receipt } }));
      res.writeHead(404);
      return res.end(JSON.stringify({ ok: false, error: { code: "prompt-receipt-not-found" } }));
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false, error: { code: "not-found" } }));
  });
  const upstream = await listenOnLoopback(daemon);
  const scope: ScopeControl = { active: true, unavailable: false, seen: [] };
  const extension: EdgeExtension = {
    id: "fixture",
    permissions: ["relay"],
    // The opt-in dynamic scope gate: only a strict true authorizes; a throw fails closed.
    // Omitted entirely for a non-opt-in consumer, which keeps the static checks only.
    ...(options.scoped === false ? {} : {
      submissionScope(ctx: EdgeSubmissionScopeContext) {
        scope.seen.push(ctx);
        if (scope.unavailable) throw new Error("scope backend unavailable");
        return scope.active && ctx.target.sessionIncarnation === target.sessionIncarnation;
      },
    }),
    routes: [
      { id: "inputs", pattern: "/api/ext/fixture/inputs/:inputId", methods: ["PUT", "GET"], permission: "debug",
        async handle(ctx) {
          const result: EdgeOutboxResult<200 | 201> = ctx.method === "PUT"
            ? await ctx.outbox.admit(await ctx.readJsonBody() as EdgeOutboxInput)
            : await ctx.outbox.get({ channel: input.source.channel, inputId: ctx.params.inputId! });
          ctx.sendJson(result.status, result);
        } },
    ],
  };
  const config = makeEdgeConfig({ openAccess: false, multiUser: true, accessDbPath: path,
    principals: [
      { id: "primary", token: primaryToken, machines: [target.machine], permissions: ["debug"] },
      { id: "root", token: "root-fixture", machines: [target.machine], permissions: [] },
    ],
    machines: [{ name: target.machine, url: upstream.base, token: "upstream-fixture" }] });
  let edge = createEdgeServer(config, { extensions: [extension], outboxPollIntervalMs: 20 });
  let base = (await listenOnLoopback(edge)).base;
  t.after(async () => {
    for (const server of [edge, daemon]) await stop(server);
    ownership.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const call = (method: string, value?: EdgeOutboxInput, token = primaryToken) => fetch(
    `${base}/api/ext/fixture/inputs/${value?.inputId ?? key.inputId}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(value ? { body: JSON.stringify(value) } : {}),
    });
  // The core outbox item route, used for the refused-retry checkpoint.
  const coreRequest = (suffix: string, method: string, body?: unknown) => fetch(
    `${base}/api/sessions/${target.machine}/${target.sessionId}/outbox${suffix}`, {
      method, headers: { authorization: `Bearer ${primaryToken}`, "x-console-expected-principal": "primary",
        origin: base, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const record = async (): Promise<Extract<EdgeOutboxResult<200 | 201>, { ok: true }>["record"] | undefined> => {
    const response = await call("GET");
    if (response.status !== 200) return undefined;
    return ((await response.json()) as EdgeOutboxResult<200 | 201>).record;
  };
  const until = async (check: () => Promise<boolean> | boolean) => {
    for (let n = 0; n < 200; n++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail("expected scoped submission transition did not occur");
  };
  return {
    state, scope, record, call, coreRequest, until,
    startSession: () => { state.running = true; },
    /** Stop the edge and start another over the same state, as after a restart. */
    async restart() {
      await stop(edge);
      edge = createEdgeServer(config, { extensions: [extension], outboxPollIntervalMs: 20 });
      base = (await listenOnLoopback(edge)).base;
    },
  };
}

test("an allowed scoped submission dispatches once and keeps its durable receipt", async t => {
  const f = await fixture(t);
  f.startSession();
  const admitted = await f.call("PUT", input);
  assert.equal(admitted.status, 201);
  await f.until(async () => (await f.record())?.state === "submitted");
  const submitted = await f.record();
  assert.equal(submitted?.receipt?.outcome, "submitted");
  assert.deepEqual(f.state.posts, [input.text], "the dispatcher submits the scoped text exactly once");
  assert.ok(f.scope.seen.some(ctx => ctx.target.sessionIncarnation === target.sessionIncarnation),
    "the dynamic scope gate resolved for the exact target before dispatch");
});

test("a scope that refuses the target rejects admission without a durable record", async t => {
  const f = await fixture(t);
  f.startSession();
  f.scope.active = false;
  const admitted = await f.call("PUT", input);
  assert.equal(admitted.status, 403);
  assert.deepEqual(await admitted.json(), { ok: false, status: 403, error: { status: 403, code: "forbidden" } });
  assert.equal(await f.record(), undefined, "a refused scope leaves no durable record");
  assert.deepEqual(f.state.posts, [], "a refused scope never dispatches");
});

test("an unavailable scope fails closed instead of admitting", async t => {
  const f = await fixture(t);
  f.startSession();
  f.scope.unavailable = true;
  const admitted = await f.call("PUT", input);
  assert.equal(admitted.status, 403);
  assert.equal(await f.record(), undefined);
  assert.deepEqual(f.state.posts, []);
});

test("the scope gate binds the exact target and never chooses a replacement", async t => {
  const f = await fixture(t);
  // Queued while stopped, so the work is unattempted and delayed until the session runs.
  const admitted = await f.call("PUT", input);
  assert.equal(admitted.status, 201);
  assert.ok(f.scope.seen.length > 0, "the opt-in scope gate resolved for the admitted target");
  const ctx = f.scope.seen.at(-1)!;
  assert.deepEqual(ctx.target, target, "the gate sees the exact original target");
  assert.equal(ctx.principalId, "primary");
  assert.deepEqual(ctx.grant, { routeKey: "fixture:inputs", permission: "debug" });
  // Lose the scope while the reply is still queued, then start the session.
  f.scope.active = false;
  f.startSession();
  await f.until(async () => (await f.record())?.state === "refused");
  const refused = await f.record();
  assert.equal(refused?.errorCode, "outbox-authorization-changed");
  assert.deepEqual(f.state.posts, [], "unattempted work is refused in place, never dispatched or retargeted");
});

test("delayed unattempted work survives a restart and is still refused by a lost scope", async t => {
  const f = await fixture(t);
  // Queued while stopped, so the reply is durable but unattempted across the restart.
  assert.equal((await f.call("PUT", input)).status, 201);
  await f.restart();
  assert.equal((await f.record())?.state, "queued", "the unattempted reply survives the restart");
  f.scope.active = false;
  f.startSession();
  await f.until(async () => (await f.record())?.state === "refused");
  assert.equal((await f.record())?.errorCode, "outbox-authorization-changed");
  assert.deepEqual(f.state.posts, [], "a restart never turns a lost-scope reply into a dispatch");
});

test("a refused scoped reply cannot be retried into a new submission while the scope is lost", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("PUT", input)).status, 201);
  f.scope.active = false;
  f.startSession();
  await f.until(async () => (await f.record())?.state === "refused");
  const refused = (await f.record())!;
  const retried = await f.coreRequest(`/${refused.outboxIntentId}`, "PATCH", {
    operation: "retry_refused", base_revision: refused.revision, expected_session_incarnation: target.sessionIncarnation,
  });
  assert.equal(retried.status, 403);
  assert.deepEqual(await retried.json(),
    { ok: false, error: { code: "outbox-authorization-changed", message: "outbox-authorization-changed" } });
  await f.until(async () => (await f.record())?.state === "refused");
  assert.equal((await f.record())?.state, "refused", "the refused reply is not requeued");
  assert.deepEqual(f.state.posts, [], "a lost scope never accepts a retry that would submit");
});

test("an uncertain scoped attempt reconciles against its original receipt without submitting again", async t => {
  const f = await fixture(t);
  f.state.mode = "lost";
  f.startSession();
  assert.equal((await f.call("PUT", input)).status, 201);
  await f.until(async () => (await f.record())?.state === "unknown");
  assert.equal(f.state.posts.length, 1, "the attempt was dispatched once before the outcome was lost");
  // Lose the scope after the attempt is already uncertain; reconciliation must be unaffected.
  f.scope.active = false;
  await f.until(async () => (await f.record())?.state === "submitted");
  const settled = (await f.record())!;
  assert.equal(settled.receipt?.outcome, "submitted");
  assert.equal(f.state.posts.length, 1, "reconciliation reads the original receipt and never submits again");
  assert.ok(f.state.lookups.length >= 1, "reconciliation used a receipt lookup");
});

test("a non-opt-in consumer keeps the existing outbox behavior with no scope gate", async t => {
  const f = await fixture(t, { scoped: false });
  f.startSession();
  assert.equal((await f.call("PUT", input)).status, 201);
  await f.until(async () => (await f.record())?.state === "submitted");
  assert.equal((await f.record())?.receipt?.outcome, "submitted");
  assert.deepEqual(f.state.posts, [input.text]);
  assert.deepEqual(f.scope.seen, [], "an extension without a scope hook is never gated");
});