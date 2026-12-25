import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import type { EdgeExtension, EdgeOutboxInput, EdgeOutboxResult, EdgeSubmissionScopeContext } from "../src/extensions.ts";
import { OutboxStore } from "../src/outboxStore.ts";
import { createEdgeServer } from "../src/server.ts";
import { outboxCredentialGeneration } from "../src/sharedOutbox.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const primaryToken = "primary-fixture";
const bridgeToken = "bridge-fixture";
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
  mode: "submitted" | "refused" | "lost" | "unknown";
  posts: string[];
  lookups: string[];
  receipts: Map<string, unknown>;
  /** Set by a test to hold receipt lookups, so an uncertain attempt stays `unknown`. */
  lookupHold?: Promise<void>;
}

interface ScopeControl {
  active: boolean;
  unavailable: boolean;
  seen: EdgeSubmissionScopeContext[];
  /** Set by a test to suspend the hook on a controllable gate, so authorization can
   *  change or the edge can stop while the scope await is in flight. */
  gate?: { promise: Promise<void>; resolve: () => void };
  /** Set by a test to decide from the whole context, like an extension that matches its own claim. */
  allows?: (ctx: EdgeSubmissionScopeContext) => boolean;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>(inner => { resolve = inner; });
  return { promise, resolve };
}

/** Read the durable item rows directly; the edge may be closed or revoked. */
function storedItems(path: string): Array<{ id: string; state: string; errorCode: string | null }> {
  const db = new DatabaseSync(path);
  try {
    const rows = db.prepare("SELECT intent_json FROM outbox_items").all() as Array<{ intent_json: string }>;
    return rows.map(row => {
      const item = JSON.parse(row.intent_json) as { id: string; state: string; error_code?: string | null };
      return { id: item.id, state: item.state, errorCode: item.error_code ?? null };
    });
  } finally { db.close(); }
}

async function stop(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

/** The same extension route without the scope hook, modeling a restart whose extension no
 *  longer declares a resolver for previously scoped work. The route is never invoked here. */
function hooklessExtension(): EdgeExtension {
  return {
    id: "fixture",
    permissions: ["relay"],
    routes: [{ id: "inputs", pattern: "/api/ext/fixture/inputs/:inputId", methods: ["PUT", "GET"], permission: "debug",
      async handle() { throw new Error("the hook-less extension route is never invoked"); } }],
  };
}

/** An extension whose route permission no longer matches the persisted grant, while its scope
 *  hook still resolves true. The dynamic scope passes, so only the saved route-grant recheck at
 *  requeue can refuse the work. The route is never invoked here. */
function wrongPermissionExtension(): EdgeExtension {
  return {
    id: "fixture",
    permissions: ["relay"],
    submissionScope() { return true; },
    routes: [{ id: "inputs", pattern: "/api/ext/fixture/inputs/:inputId", methods: ["PUT", "GET"], permission: "relay",
      async handle() { throw new Error("the mismatched-permission extension route is never invoked"); } }],
  };
}

async function fixture(t: TestContext, options: { scoped?: boolean; ownerDispatch?: boolean; accessMode?: "single-user" | "open-access" } = {}) {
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
      if (state.mode === "unknown") {
        const receipt = { request_id: body.request_id, session_id: target.sessionId, session_incarnation: target.sessionIncarnation,
          outcome: "unknown", code: "structured-prompt-outcome-unknown" };
        state.receipts.set(body.request_id, receipt);
        res.writeHead(409);
        return res.end(JSON.stringify({ ok: false, error: { code: receipt.code, details: { receipt } } }));
      }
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
      if (state.lookupHold) await state.lookupHold;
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
        const answer = scope.active && ctx.target.sessionIncarnation === target.sessionIncarnation && (scope.allows?.(ctx) ?? true);
        return scope.gate ? scope.gate.promise.then(() => answer) : answer;
      },
    }),
    routes: [
      { id: "inputs", pattern: "/api/ext/fixture/inputs/:inputId", methods: ["PUT", "GET"], permission: "debug",
        ...(options.ownerDispatch ? { outboxOwnerDispatch: true } : {}),
        async handle(ctx) {
          const result: EdgeOutboxResult<200 | 201> = ctx.method === "PUT"
            ? await ctx.outbox.admit(await ctx.readJsonBody() as EdgeOutboxInput)
            : await ctx.outbox.get({ channel: input.source.channel, inputId: ctx.params.inputId! });
          ctx.sendJson(result.status, result);
        } },
    ],
  };
  const config = makeEdgeConfig({ openAccess: options.accessMode === "open-access", multiUser: options.accessMode === undefined,
    clientToken: options.accessMode === "single-user" ? primaryToken : "", accessDbPath: path,
    principals: options.accessMode ? [] : [
      { id: "primary", token: primaryToken, machines: [target.machine], permissions: ["debug"] },
      // The on-behalf caller: holds the route permission but not the session.
      ...(options.ownerDispatch
        ? [{ id: "bridge", token: bridgeToken, machines: [target.machine], permissions: ["debug"] }] : []),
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
  const record = async (token = primaryToken): Promise<Extract<EdgeOutboxResult<200 | 201>, { ok: true }>["record"] | undefined> => {
    const response = await call("GET", undefined, token);
    if (response.status !== 200) return undefined;
    return ((await response.json()) as EdgeOutboxResult<200 | 201>).record;
  };
  const until = async (check: () => Promise<boolean> | boolean, iterations = 200) => {
    for (let n = 0; n < iterations; n++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail("expected scoped submission transition did not occur");
  };
  return {
    state, scope, record, call, coreRequest, until, path, ownership, machine: config.machines[0]!,
    base: () => base,
    shutdown: () => edge.shutdown(),
    startSession: () => { state.running = true; },
    /** Stop the edge and start another over the same state, as after a restart. An optional
     *  replacement extension models a restart whose extension no longer declares the scope hook. */
    async restart(replacement?: EdgeExtension) {
      await stop(edge);
      edge = createEdgeServer(config, { extensions: [replacement ?? extension], outboxPollIntervalMs: 20 });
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

test("queued scoped work is refused when the resolver is absent after a restart", async t => {
  const f = await fixture(t);
  // Admitted while stopped under the scope hook, so the item is scope-bound and queued.
  assert.equal((await f.call("PUT", input)).status, 201);
  // Restart over the same state with the same route but an extension that no longer declares
  // the scope hook. The resolver is absent, so the scope-bound work is refused, not accepted.
  await f.restart(hooklessExtension());
  f.startSession();
  await f.until(() => storedItems(f.path).some(item => item.state === "refused"), 400);
  const refused = storedItems(f.path).find(item => item.state === "refused")!;
  assert.equal(refused.errorCode, "outbox-authorization-changed");
  assert.deepEqual(f.state.posts, [], "previously scoped work is never dispatched when the resolver is absent");
});

test("a scoped retry is refused when the resolver is absent after a restart", async t => {
  const f = await fixture(t);
  // Refuse the scoped item by losing the scope while the hook is still installed.
  assert.equal((await f.call("PUT", input)).status, 201);
  f.scope.active = false;
  f.startSession();
  await f.until(async () => (await f.record())?.state === "refused");
  const refused = (await f.record())!;
  // Restart with the same route but no scope hook, then retry: the resolver is absent, so the
  // scope-bound retry is refused instead of requeued or submitted.
  await f.restart(hooklessExtension());
  const retried = await f.coreRequest(`/${refused.outboxIntentId}`, "PATCH", {
    operation: "retry_refused", base_revision: refused.revision, expected_session_incarnation: target.sessionIncarnation,
  });
  assert.equal(retried.status, 403);
  assert.deepEqual(await retried.json(),
    { ok: false, error: { code: "outbox-authorization-changed", message: "outbox-authorization-changed" } });
  assert.equal(storedItems(f.path).find(item => item.id === refused.outboxIntentId)?.state, "refused",
    "a scope-bound retry is not requeued when the resolver is absent");
  assert.deepEqual(f.state.posts, []);
});

test("a scoped retry is refused when the saved route grant no longer matches after a restart", async t => {
  const f = await fixture(t);
  // Refuse the scoped item by losing the scope while the hook is still installed.
  assert.equal((await f.call("PUT", input)).status, 201);
  f.scope.active = false;
  f.startSession();
  await f.until(async () => (await f.record())?.state === "refused");
  const refused = (await f.record())!;
  // Restart with the same extension id and a resolving scope hook, but a route whose permission
  // no longer matches the persisted grant. The dynamic scope passes; only the saved route-grant
  // recheck at requeue can refuse the work.
  await f.restart(wrongPermissionExtension());
  const retried = await f.coreRequest(`/${refused.outboxIntentId}`, "PATCH", {
    operation: "retry_refused", base_revision: refused.revision, expected_session_incarnation: target.sessionIncarnation,
  });
  assert.equal(retried.status, 403);
  assert.deepEqual(await retried.json(),
    { ok: false, error: { code: "outbox-authorization-changed", message: "outbox-authorization-changed" } });
  assert.equal(storedItems(f.path).find(item => item.id === refused.outboxIntentId)?.state, "refused",
    "a stale route grant never requeues the work");
  assert.deepEqual(f.state.posts, []);
});

test("a scoped admission rejects a mismatched expected principal before any durable work", async t => {
  const f = await fixture(t);
  f.startSession();
  // The pane's journal belongs to a different principal than the credential the request carries,
  // as after an account change in another tab. The edge refuses before any durable work.
  const admitted = await fetch(`${f.base()}/api/ext/fixture/inputs/${input.inputId}`, {
    method: "PUT", headers: { authorization: `Bearer ${primaryToken}`, "content-type": "application/json",
      "x-console-expected-principal": "another-principal" }, body: JSON.stringify(input),
  });
  assert.equal(admitted.status, 409);
  assert.deepEqual(await admitted.json(),
    { ok: false, status: 409, error: { status: 409, code: "outbox-principal-changed" } });
  assert.equal(await f.record(), undefined, "a mismatched expected principal leaves no durable record");
  assert.deepEqual(f.state.posts, [], "a mismatched expected principal never dispatches");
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
  // Reconciliation ends `unknown` within one round trip, so hold it until the test has seen it.
  const lookup = deferred();
  f.state.lookupHold = lookup.promise;
  f.startSession();
  assert.equal((await f.call("PUT", input)).status, 201);
  await f.until(async () => (await f.record())?.state === "unknown");
  assert.equal(f.state.posts.length, 1, "the attempt was dispatched once before the outcome was lost");
  // Lose the scope after the attempt is already uncertain; reconciliation must be unaffected.
  f.scope.active = false;
  lookup.resolve();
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

test("an on-behalf scoped admission resolves the scope for the owner and keeps the caller", async t => {
  const f = await fixture(t, { ownerDispatch: true });
  f.startSession();
  const admitted = await f.call("PUT", { ...input, ownerPrincipalId: "primary" }, bridgeToken);
  assert.equal(admitted.status, 201);
  await f.until(async () => (await f.record(bridgeToken))?.state === "submitted");
  const submitted = (await f.record(bridgeToken))!;
  assert.equal(submitted.receipt?.outcome, "submitted");
  assert.deepEqual(f.state.posts, [input.text], "the on-behalf scoped reply dispatches exactly once");
  const admission = f.scope.seen[0];
  const dispatch = f.scope.seen.at(-1);
  assert.equal(admission?.principalId, "primary", "the scope resolves for the owner the intent dispatches as");
  assert.deepEqual(admission?.grant, { routeKey: "fixture:inputs", permission: "debug", callerPrincipalId: "bridge" });
  assert.equal(dispatch?.principalId, "primary");
  assert.deepEqual(dispatch?.grant, { routeKey: "fixture:inputs", permission: "debug", callerPrincipalId: "bridge" });
});

test("a refused scoped reply is retried and dispatched once the scope is active again", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("PUT", input)).status, 201);
  f.scope.active = false;
  f.startSession();
  await f.until(async () => (await f.record())?.state === "refused");
  const refused = (await f.record())!;
  // Restore the scope and retry: the item requeues and dispatches exactly once.
  f.scope.active = true;
  const retried = await f.coreRequest(`/${refused.outboxIntentId}`, "PATCH", {
    operation: "retry_refused", base_revision: refused.revision, expected_session_incarnation: target.sessionIncarnation,
  });
  assert.equal(retried.status, 200);
  await f.until(async () => (await f.record())?.state === "submitted");
  assert.equal((await f.record())?.receipt?.outcome, "submitted");
  assert.deepEqual(f.state.posts, [input.text], "the retried scoped reply dispatches exactly once");
});

test("a confirmed resend of an unknown scoped reply needs the scope and keeps the extension input", async t => {
  const f = await fixture(t);
  f.state.mode = "unknown";
  f.startSession();
  assert.equal((await f.call("PUT", input)).status, 201);
  await f.until(async () => (await f.record())?.state === "unknown");
  const unknown = (await f.record())!;
  const requestId = unknown.receipt!.request_id;
  // This daemon has no settle route, so the check ends without a result.
  const settled = await fetch(`${f.base()}/api/sessions/${target.machine}/${target.sessionId}/prompt/v2/${requestId}/settle?expected_session_incarnation=${target.sessionIncarnation}`,
    { method: "POST", headers: { authorization: `Bearer ${primaryToken}`, "x-console-expected-principal": "primary", origin: f.base() } });
  assert.equal(settled.status, 404);
  const sendAnyway = () => f.coreRequest(`/${unknown.outboxIntentId}`, "PATCH", { operation: "resend_unconfirmed", resend_of: requestId,
    confirm_duplicate: true, base_revision: unknown.revision, expected_session_incarnation: target.sessionIncarnation });
  f.state.mode = "submitted";
  f.scope.active = false;
  assert.equal((await sendAnyway()).status, 403);
  assert.deepEqual(await f.record(), unknown, "a lost scope changes nothing");
  // Revocation while the scope is being read must refuse as well.
  f.scope.active = true;
  const seenBefore = f.scope.seen.length;
  f.scope.gate = deferred();
  const revoked = sendAnyway();
  await f.until(() => f.scope.seen.length > seenBefore);
  f.ownership.revokeSession("primary", target.machine, target.sessionId, target.sessionIncarnation);
  f.scope.gate.resolve();
  assert.equal((await revoked).status, 403);
  f.scope.gate = undefined;
  assert.deepEqual(storedItems(f.path).map(item => item.state), ["unknown"]);
  f.ownership.claimSession({ principalId: "primary", machine: target.machine, sessionId: target.sessionId, incarnation: target.sessionIncarnation });
  assert.equal((await sendAnyway()).status, 200);
  await f.until(async () => (await f.record())?.state === "submitted");
  const sent = (await f.record())!;
  assert.notEqual(sent.outboxIntentId, unknown.outboxIntentId, "the input follows its successor");
  assert.notEqual(sent.receipt!.request_id, requestId);
  assert.deepEqual(f.state.posts, [input.text, input.text]);
});

test("a never-settling scope hook fails closed and does not stall the dispatcher", async t => {
  const f = await fixture(t);
  // Queue both items while stopped, then suspend the dispatch-time scope hook forever.
  assert.equal((await f.call("PUT", input)).status, 201);
  assert.equal((await f.coreRequest("/core-reply", "PUT",
    { text: "Core reply", expected_session_incarnation: target.sessionIncarnation })).status, 201);
  f.scope.gate = deferred();
  f.startSession();
  // The scoped item is refused once the bounded scope lookup expires; the ungated core
  // item still dispatches, so one hung hook cannot stall the dispatcher.
  await f.until(() => {
    const items = storedItems(f.path);
    return items.some(item => item.state === "refused") && items.some(item => item.state === "submitted");
  }, 600);
  const items = storedItems(f.path);
  assert.equal(items.find(item => item.state === "refused")?.errorCode, "outbox-authorization-changed",
    "a never-settling scope fails closed instead of suspending the work");
  assert.deepEqual(f.state.posts, ["Core reply"], "only the ungated core item is dispatched");
});

test("an authorization change during the scope await refuses dispatch before the claim", async t => {
  const f = await fixture(t);
  // Queued while stopped, so the dispatch resolves the scope for unattempted work.
  assert.equal((await f.call("PUT", input)).status, 201);
  const seenBefore = f.scope.seen.length;
  f.scope.gate = deferred();
  f.startSession();
  await f.until(() => f.scope.seen.length > seenBefore);
  // Revoke the owner's session while the scope await is in flight.
  f.ownership.revokeSession("primary", target.machine, target.sessionId, target.sessionIncarnation);
  f.scope.gate.resolve();
  await f.until(() => storedItems(f.path).some(item => item.state === "refused"), 400);
  const refused = storedItems(f.path).find(item => item.state === "refused")!;
  assert.equal(refused.errorCode, "outbox-authorization-changed");
  assert.deepEqual(f.state.posts, [], "a revoked authorization during the scope await never dispatches");
});

test("an authorization change during the retry scope await refuses the requeue", async t => {
  const f = await fixture(t);
  // Refuse the scoped item first by losing the scope.
  assert.equal((await f.call("PUT", input)).status, 201);
  f.scope.active = false;
  f.startSession();
  await f.until(async () => (await f.record())?.state === "refused");
  const refused = (await f.record())!;
  // Retry with the scope active, but revoke the owner while the retry's scope await is in flight.
  f.scope.active = true;
  const seenBefore = f.scope.seen.length;
  f.scope.gate = deferred();
  const retrying = f.coreRequest(`/${refused.outboxIntentId}`, "PATCH", {
    operation: "retry_refused", base_revision: refused.revision, expected_session_incarnation: target.sessionIncarnation,
  });
  await f.until(() => f.scope.seen.length > seenBefore);
  f.ownership.revokeSession("primary", target.machine, target.sessionId, target.sessionIncarnation);
  f.scope.gate.resolve();
  const retried = await retrying;
  assert.equal(retried.status, 403);
  assert.deepEqual(await retried.json(),
    { ok: false, error: { code: "outbox-authorization-changed", message: "outbox-authorization-changed" } });
  assert.equal(storedItems(f.path).find(item => item.id === refused.outboxIntentId)?.state, "refused",
    "the refused item is not requeued");
  assert.deepEqual(f.state.posts, [], "a revoked authorization during the retry await never requeues or dispatches");
});

test("stopping the edge during scope resolution neither claims nor submits unattempted work", async t => {
  const f = await fixture(t);
  // Queued while stopped, so the work is unattempted when the session starts.
  const admitted = await f.call("PUT", input);
  assert.equal(admitted.status, 201);
  const { record } = (await admitted.json()) as { record: { outboxIntentId: string } };
  // Suspend the dispatch-time scope hook, then stop the edge while it is in flight.
  const seenBefore = f.scope.seen.length;
  f.scope.gate = deferred();
  f.startSession();
  await f.until(() => f.scope.seen.length > seenBefore);
  // The store is still open inside the shutdown window, so a missing stop fence
  // would claim and POST here.
  const shuttingDown = f.shutdown();
  f.scope.gate.resolve();
  await shuttingDown;
  assert.deepEqual(f.state.posts, [], "a stop during scope resolution never POSTs");
  const [item] = storedItems(f.path);
  assert.equal(item?.id, record.outboxIntentId);
  assert.equal(item?.state, "queued", "the unattempted item stays queued after a stop during scope resolution");
});

test("in single-user mode a scope can match a claim keyed by the mapped identity", async t => {
  const f = await fixture(t, { accessMode: "single-user" });
  f.scope.allows = ctx => ctx.accessMode === "single-user" && ctx.mappedPrincipalId === "operator";
  f.startSession();
  assert.equal((await f.call("PUT", input)).status, 201);
  await f.until(async () => (await f.record())?.state === "submitted");
  assert.deepEqual(f.state.posts, [input.text], "the claimed scope admits and dispatches the reply once");
  assert.ok(f.scope.seen.length > 1, "both admission and dispatch resolved the scope");
  assert.ok(f.scope.seen.every(ctx => ctx.principalId === "legacy"), "the dispatching principal id is unchanged");
});

test("in multi-user mode the mapped identity is the dispatching principal", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("PUT", input)).status, 201);
  const ctx = f.scope.seen.at(-1)!;
  assert.equal(ctx.principalId, "primary");
  assert.equal(ctx.mappedPrincipalId, "primary");
  assert.equal(ctx.accessMode, "multi-user");
});

test("in open access the scope sees its own mode, so a single-user claim cannot match by identity alone", async t => {
  const f = await fixture(t, { accessMode: "open-access" });
  // Open access refuses extension admissions, so the dispatcher only meets scoped work already in the store.
  const store = new OutboxStore(f.path);
  try {
    store.admitExtensionInput({ principalId: "open-access", extensionId: "fixture", ...key },
      { target: { machine: target.machine, sessionId: target.sessionId, incarnation: target.sessionIncarnation, principalId: "open-access" },
        source: input.source, grant: { routeKey: "fixture:inputs", permission: "debug", scopeRequired: true } },
      input.text, outboxCredentialGeneration({ id: "open-access", token: "", machines: [target.machine], permissions: [] }, f.machine), null);
  } finally { store.close(); }
  f.scope.allows = ctx => ctx.accessMode === "single-user" && ctx.mappedPrincipalId === "operator";
  f.startSession();
  await f.until(() => storedItems(f.path).some(item => item.state === "refused"));
  const ctx = f.scope.seen.at(-1)!;
  assert.equal(ctx.principalId, "open-access");
  assert.equal(ctx.mappedPrincipalId, "operator");
  assert.equal(ctx.accessMode, "open-access");
  assert.deepEqual(f.state.posts, [], "the refused work is never dispatched");
});
