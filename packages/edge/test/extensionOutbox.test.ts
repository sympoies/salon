import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SHARED_OUTBOX_MAX_ITEMS } from "@agent-console/shared/shared-outbox";
import test, { type TestContext } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import { credentialHash, DeviceCredentialStore } from "../src/deviceCredentials.ts";
import type { EdgeOutboxInput, EdgeOutboxResult, EdgeOutboxTarget, EdgeExtension, EdgeRoute } from "../src/extensions.ts";
import { OutboxStore } from "../src/outboxStore.ts";
import { outboxCredentialGeneration, SharedOutboxDispatcher } from "../src/sharedOutbox.ts";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const input: EdgeOutboxInput = {
  inputId: "fixture-input",
  target: { machine: "fixture", sessionId: "fixture-session", sessionIncarnation: "fixture-incarnation" },
  text: "(untrusted) Example reply",
  source: { channel: "companion", label: "Companion device", prefix: "(companion) " },
};
const key = { inputId: input.inputId, channel: input.source.channel };
const primaryToken = "primary-fixture";
const secondaryToken = "secondary-fixture";
const bridgeToken = "bridge-fixture";

interface Variant {
  readonly provider?: string;
  /** Whether the relay route declares the on-behalf capability. */
  readonly capability?: boolean;
  /** The bridge principal's configuration; `null` removes it. */
  readonly bridge?: { readonly machines?: string[]; readonly dispatchMachines?: string[]; readonly permissions?: string[] } | null;
  readonly ownerPermissions?: string[];
}

async function fixture(t: TestContext, outboxPollIntervalMs = 60_000, initial: Variant = {}) {
  const directory = mkdtempSync(join(tmpdir(), "extension-outbox-"));
  const path = join(directory, "state.sqlite");
  const ownership = new AccessStore(path);
  const devices = new DeviceCredentialStore(path, principal => principal === "primary" ? primaryToken : principal === "bridge" ? bridgeToken : undefined, () => true);
  ownership.claimSession({ principalId: "primary", machine: input.target.machine, sessionId: input.target.sessionId,
    incarnation: input.target.sessionIncarnation });
  ownership.claimSession({ principalId: "primary", machine: "other", sessionId: input.target.sessionId,
    incarnation: input.target.sessionIncarnation });
  let running = false;
  let observation: { entered(): void; resume: Promise<void> } | undefined;
  const posts: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  let capabilities: unknown;
  let refuseNext = false;
  let sessionReads = 0;
  const initialDispatchObserved = Promise.withResolvers<void>();
  const daemon = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      if (++sessionReads === 2) initialDispatchObserved.resolve();
      const pending = observation;
      observation = undefined;
      pending?.entered();
      await pending?.resume;
      return res.end(JSON.stringify({ ok: true, data: { capabilities, sessions: [{
        id: input.target.sessionId, status: running ? "running" : "stopped", agent: initial.provider ?? "codex",
        session_incarnation: input.target.sessionIncarnation, capabilities: ["agent-session.reply-delivery.idle-boundary.v1"],
        idle_ready_boundary: { token: crypto.randomUUID(), generation: "1" },
      }] } }));
    }
    if (req.method === "POST" && req.url === "/sessions/fixture-session/prompt/v2") {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw);
      posts.push(body.text);
      bodies.push(body);
      if (refuseNext) {
        refuseNext = false;
        return res.writeHead(409).end(JSON.stringify({ ok: false, error: { code: "prompt-not-delivered", details: {
          receipt: { request_id: body.request_id, session_id: input.target.sessionId,
            session_incarnation: input.target.sessionIncarnation, outcome: "refused", code: "prompt-not-delivered" } } } }));
      }
      return res.end(JSON.stringify({ ok: true, data: { submitted: true, session_incarnation: input.target.sessionIncarnation,
        receipt: { request_id: body.request_id, session_id: input.target.sessionId,
          session_incarnation: input.target.sessionIncarnation, outcome: "submitted", code: null, delivery_kind: "idle_boundary" } } }));
    }
    res.writeHead(404).end("{}");
  });
  const upstream = await listenOnLoopback(daemon);
  const results: EdgeOutboxResult<200 | 201>[] = [];
  const handle: EdgeRoute["handle"] = async ctx => {
    const result = ctx.method === "PUT" ? await ctx.outbox.admit(await ctx.readJsonBody() as EdgeOutboxInput)
      : await ctx.outbox.get({ channel: input.source.channel, inputId: ctx.params.inputId! });
    results.push(result);
    ctx.sendJson(result.status, result);
  };
  const pending: EdgeRoute["handle"] = async ctx => {
    const result = await ctx.outbox.pendingFor(await ctx.readJsonBody() as EdgeOutboxTarget);
    ctx.sendJson(result.status, result);
  };
  const startEdge = async (variant: Variant) => {
    const extension: EdgeExtension = { id: "fixture", permissions: ["relay"], routes: [
      { id: "inputs", pattern: "/api/ext/fixture/inputs/:inputId", methods: ["PUT", "GET"], permission: "debug", handle },
      { id: "relay", pattern: "/api/ext/fixture/relay/:inputId", methods: ["PUT", "GET"], permission: "relay",
        ...(variant.capability !== false && { outboxOwnerDispatch: true }), handle },
      { id: "plain-relay", pattern: "/api/ext/fixture/plain-relay/:inputId", methods: ["PUT", "GET"], permission: "relay", handle },
      { id: "reply", pattern: "/api/ext/fixture/reply/:intent", methods: ["GET"], permission: "relay",
        outboxOwnerDispatch: true, async handle(ctx) {
          ctx.sendJson(200, await ctx.conversation.firstReplyAfter({ outboxIntentId: ctx.params.intent!,
            target: { ...input.target, sessionCreatedAt: "2026-01-01T00:00:00Z" } }));
        } },
      { id: "pending", pattern: "/api/ext/fixture/pending", methods: ["POST"], permission: "debug", handle: pending },
      { id: "session-pending", pattern: "/api/ext/fixture/pending/:machine/:id", methods: ["POST"], permission: "debug", handle: pending },
    ] };
    const bridge = variant.bridge === undefined ? {} : variant.bridge;
    const config = makeEdgeConfig({ openAccess: false, multiUser: true, accessDbPath: path,
      principals: [
        { id: "primary", token: primaryToken, machines: ["fixture", "other"], permissions: ["debug", ...variant.ownerPermissions ?? []] },
        { id: "secondary", token: secondaryToken, machines: ["fixture"], permissions: ["debug"] },
        ...(bridge ? [{ id: "bridge", token: bridgeToken, machines: bridge.machines ?? ["fixture"],
          permissions: bridge.permissions ?? ["relay"], ...(bridge.dispatchMachines && { dispatchMachines: bridge.dispatchMachines }) }] : []),
        { id: "root", token: "root-fixture", machines: ["fixture"], permissions: [] },
        { id: "viewer", token: "viewer-fixture", machines: ["fixture"], permissions: [] },
      ],
      machines: [{ name: "fixture", url: upstream.base, token: "upstream-fixture" },
        { name: "other", url: upstream.base, token: "other-upstream" }] });
    const server = createEdgeServer(config, { extensions: [extension], outboxPollIntervalMs });
    return { server, base: (await listenOnLoopback(server)).base };
  };
  const stop = async (server: Server) => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  let edge = await startEdge(initial);
  t.after(async () => {
    for (const server of [edge.server, daemon]) await stop(server);
    ownership.close();
    devices.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const call = (method: string, token: string, value?: EdgeOutboxInput, route = "inputs") => fetch(
    `${edge.base}/api/ext/fixture/${route}/${value?.inputId ?? key.inputId}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: value && JSON.stringify(value),
    });
  return {
    base: async () => edge.base, call, path, posts, bodies, results, initialDispatchObserved: initialDispatchObserved.promise, startSession: () => { running = true; },
    advertise: (value: unknown) => { capabilities = value; },
    refuseNextPrompt: () => { refuseNext = true; },
    /** Stop the edge and start another over the same state, as after a configuration change. */
    async restart(variant: Variant) {
      await stop(edge.server);
      edge = await startEdge(variant);
    },
    issueDevice(principal = "primary", token = primaryToken) {
      const { id, code } = devices.create(principal, token, undefined, 60_000);
      const verifier = "a".repeat(43);
      const claim = { code, challenge: credentialHash(verifier), origin: edge.base, name: "Fixture device", delivery: "native" } as const;
      devices.claim(claim);
      devices.approve(id, principal, code, claim.challenge);
      const device = devices.exchange({ ...claim, verifier, principal, confirmed: true });
      return { ...device, revoke: () => devices.revoke(device.id, principal) };
    },
    transferSession() {
      const other = new DatabaseSync(path);
      try { other.prepare("UPDATE session_ownership SET principal_id=? WHERE machine=? AND session_id=?")
        .run("secondary", input.target.machine, input.target.sessionId); }
      finally { other.close(); }
    },
    pauseObservation() {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      observation = { entered: entered.resolve, resume: resume.promise };
      return { entered: entered.promise, resume: resume.resolve };
    },
  };
}

async function expectError(response: Response, status: number, code: string) {
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  assert.deepEqual(result, { ok: false, status, error: { status, code } });
}

test("agy composer support does not grant extension submission", async t => {
  const f = await fixture(t, 60_000, { provider: "agy" });
  await expectError(await f.call("PUT", primaryToken, input), 409, "provider-unsupported");
  assert.deepEqual(f.posts, []);
});

test("extension admission uses one durable record, returns 200 on replay and rejects changed content", async t => {
  const f = await fixture(t, 50);
  const responses = await Promise.all([f.call("PUT", primaryToken, input), f.call("PUT", primaryToken, input)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 201]);
  const records = await Promise.all(responses.map(async response => (await response.json()).record));
  const [first, duplicate] = records;
  assert.deepEqual(duplicate, first);
  assert.deepEqual(first.source, input.source);
  assert.deepEqual(first.target, input.target);
  assert.equal(first.inputId, input.inputId);
  assert.equal(first.state, "queued");
  assert.equal(first.deliveryState, "sending");
  await expectError(await f.call("PUT", primaryToken, { ...input, text: "Changed" }), 409, "input-id-conflict");
  await expectError(await f.call("PUT", primaryToken, { ...input, source: { ...input.source, label: "Changed" } }), 409, "input-id-conflict");
  await expectError(await f.call("PUT", primaryToken, {
    ...input, target: { ...input.target, sessionIncarnation: "different-incarnation" },
  }), 409, "input-id-conflict");

  f.startSession();
  const deadline = Date.now() + 3000;
  for (;;) {
    const read = await f.call("GET", primaryToken);
    assert.equal(read.status, 200);
    const { record } = await read.json();
    assert.deepEqual(record.source, input.source, "source metadata survives delivery");
    if (record.state === "submitted") {
      assert.equal(record.outboxIntentId, first.outboxIntentId);
      assert.equal(record.receipt.outcome, "submitted");
      assert.equal(record.deliveryState, "delivered");
      break;
    }
    assert.ok(Date.now() < deadline, "the durable record must expose the delivery receipt");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.deepEqual(f.posts, [input.source.prefix + input.text], "the dispatcher submits the prefix once");
});

test("extension outbox binds the principal and exact session and rechecks ownership after a read awaits", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.call("PUT", "viewer-fixture", input)).status, 403);
  await expectError(await f.call("PUT", secondaryToken, input), 403, "forbidden");
  const admitted = await f.call("PUT", primaryToken, input);
  assert.equal(admitted.status, 201);
  await admitted.json();
  await expectError(await f.call("GET", secondaryToken), 404, "input-not-found");
  await f.initialDispatchObserved;
  const paused = f.pauseObservation();
  const pendingRead = f.call("GET", primaryToken);
  try {
    await paused.entered;
    f.transferSession();
  } finally { paused.resume(); }
  await expectError(await pendingRead, 403, "forbidden");
  await expectError(await f.call("GET", primaryToken), 403, "forbidden");
  await expectError(await f.call("GET", secondaryToken), 404, "input-not-found");
});

test("device revocation during outbox admission prevents any durable input", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const device = f.issueDevice();
  const paused = f.pauseObservation();
  const pending = f.call("PUT", device.credential, input);
  const disconnected = assert.rejects(pending, /fetch failed/);
  try {
    await paused.entered;
    device.revoke();
  } finally { paused.resume(); }
  // Core closes an authenticated device response once its credential is revoked.
  await disconnected;
  assert.deepEqual(f.results.at(-1), { ok: false, status: 401, error: { status: 401, code: "unauthenticated" } });
  assert.equal((await f.call("PUT", device.credential, input)).status, 401);
  await expectError(await f.call("GET", primaryToken), 404, "input-not-found");
});

test("extension records retain their receipt and idempotency after outbox compaction and restart", t => {
  const directory = mkdtempSync(join(tmpdir(), "extension-outbox-compaction-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const target = { principalId: "primary", machine: input.target.machine, sessionId: input.target.sessionId,
    incarnation: input.target.sessionIncarnation };
  const identity = { ...key, principalId: target.principalId, extensionId: "fixture" };
  const admission = { target, source: input.source, grant: { routeKey: "fixture:inputs", permission: "debug" } };
  store.admitExtensionInput(identity, admission, input.text, "fixture-generation", null);
  const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
  store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "submitted", code: null });
  const submitted = store.extensionInput(identity);
  assert.equal(submitted?.item.state, "submitted");
  for (let i = 0; i < SHARED_OUTBOX_MAX_ITEMS; i++) {
    store.admit(target, `other-${i}`, "Queued reply", "fixture-generation");
  }
  assert.equal(store.get(target, attempt.item.id), undefined);
  store.close();
  store = new OutboxStore(path);
  assert.deepEqual(store.extensionInput(identity), submitted);
  assert.deepEqual(store.admitExtensionInput(identity, admission, input.text, "fixture-generation", null),
    { created: false, entry: submitted });
  assert.throws(() => store.admitExtensionInput(identity, admission, "Changed text", "fixture-generation", null),
    /outbox-intent-conflict/);
});

test("a late acknowledgement still resolves an extension receipt after obsolete attempt retirement", t => {
  const directory = mkdtempSync(join(tmpdir(), "extension-outbox-retirement-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const target = { principalId: "primary", machine: input.target.machine, sessionId: input.target.sessionId,
    incarnation: input.target.sessionIncarnation };
  const identity = { ...key, principalId: target.principalId, extensionId: "fixture" };
  const admission = { target, source: input.source, grant: { routeKey: "fixture:inputs", permission: "debug" } };
  store.admitExtensionInput(identity, admission, input.text, "fixture-generation", null);
  const attempt = store.claim(store.candidate(target)!, crypto.randomUUID())!;
  store.cancelUnconfirmed(target, true);
  const successor = { ...target, incarnation: "inc-next" };
  const entry = store.queueRetirements(successor, false)[0]!;
  store.retireAttempt(successor, entry.id, entry.revision, false);
  const receiptRequestId = attempt.item.request_id!;
  store.settle(attempt, { request_id: receiptRequestId, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "submitted", code: null });
  store.close();
  store = new OutboxStore(path);
  store.settle(attempt, { request_id: receiptRequestId, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "refused", code: "session-blocked" });
  const retained = store.extensionInputForDelivery(identity.principalId, identity.extensionId, { receiptRequestId });
  assert.equal(retained?.item.state, "submitted", "a later terminal acknowledgement cannot replace the retained receipt");
  assert.equal(retained?.item.receipt?.request_id, receiptRequestId);
  assert.equal(Object.hasOwn(retained!.item, "text"), false);
  assert.equal(store.get(target, attempt.item.id), undefined);
  assert.equal(store.candidate(target), undefined);
});

const pendingFor = async (f: Awaited<ReturnType<typeof fixture>>, token: string, target: unknown = input.target, scope = "") =>
  fetch(`${await f.base()}/api/ext/fixture/pending${scope}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(target),
  });

test("an extension route counts a target's queued, sending and unknown replies", async t => {
  const f = await fixture(t);
  const store = new OutboxStore(f.path);
  t.after(() => store.close());
  const target = { principalId: "primary", machine: input.target.machine, sessionId: input.target.sessionId,
    incarnation: input.target.sessionIncarnation };
  const expectCount = async (count: number, message: string) => {
    const response = await pendingFor(f, primaryToken);
    assert.equal(response.status, 200, message);
    assert.deepEqual(await response.json(), { ok: true, status: 200, count }, message);
  };
  await expectCount(0, "empty target");
  store.admit({ ...target, incarnation: "other-incarnation" }, "other-incarnation", "Private reply", "generation");
  store.admit({ ...target, machine: "other" }, "other-machine", "Private reply", "generation");
  store.admit({ ...target, sessionId: "other-session" }, "other-session", "Private reply", "generation");
  await expectCount(0, "only other targets hold replies");

  store.admit(target, "reply", "Private reply", "generation");
  await expectCount(1, "queued");
  const attempt = store.claim(store.candidate(target)!, null, undefined, true)!;
  assert.equal(store.get(target, "reply")?.state, "sending");
  await expectCount(1, "sending");
  store.settle(attempt, null);
  assert.equal(store.get(target, "reply")?.state, "unknown");
  await expectCount(1, "unknown");
  // Principals share the session's queue, so a lifecycle action would also run over this reply.
  store.admit({ ...target, principalId: "root" }, "root-reply", "Private reply", "generation");
  await expectCount(2, "another principal's reply on the same session");

  store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "submitted", code: null });
  assert.equal(store.get(target, "reply")?.state, "submitted");
  await expectCount(1, "a settled reply is no longer pending");
});

test("a pending reply count is refused for a target the principal or the route path does not cover", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("PUT", primaryToken, input)).status, 201);
  await expectError(await pendingFor(f, secondaryToken), 403, "forbidden");
  await expectError(await pendingFor(f, primaryToken, { ...input.target, sessionIncarnation: "stale-incarnation" }), 403, "forbidden");
  await expectError(await pendingFor(f, primaryToken, { ...input.target, machine: "unknown-machine" }), 403, "forbidden");
  await expectError(await pendingFor(f, primaryToken, { machine: input.target.machine, sessionId: input.target.sessionId }), 400, "invalid-request");

  const scope = `/${input.target.machine}/${input.target.sessionId}`;
  assert.equal((await pendingFor(f, primaryToken, input.target, scope)).status, 200);
  assert.equal((await pendingFor(f, primaryToken, { ...input.target, machine: "other" })).status, 200, "the principal owns this session");
  await expectError(await pendingFor(f, primaryToken, { ...input.target, machine: "other" }, scope), 403, "forbidden");
});

const owned = { ...input, ownerPrincipalId: "primary" };
type OwnerInput = EdgeOutboxInput & { ownerPrincipalId?: string };
const relay = (f: Awaited<ReturnType<typeof fixture>>, method: string, token: string, value?: OwnerInput, route = "relay") =>
  f.call(method, token, value as EdgeOutboxInput | undefined, route);
function stored(path: string) {
  const db = new DatabaseSync(path);
  try {
    const admission = db.prepare("SELECT admission FROM outbox_extension_inputs").all() as Array<{ admission: string }>;
    const items = db.prepare("SELECT scope, intent_json, device_id FROM outbox_items").all() as Array<{ scope: string; intent_json: string; device_id: string | null }>;
    return { admissions: admission.map(row => JSON.parse(row.admission)), items: items.map(row => ({ scope: row.scope, deviceId: row.device_id, ...JSON.parse(row.intent_json) })) };
  } finally { db.close(); }
}
async function until(condition: () => boolean, message: string) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test("an on-behalf route admits for the true owner, dispatches in the owner's scope and stores owner and caller", async t => {
  const f = await fixture(t, 50);
  const admitted = await relay(f, "PUT", bridgeToken, owned);
  assert.equal(admitted.status, 201, JSON.stringify(await admitted.clone().json()));
  const { record } = await admitted.json();
  assert.deepEqual(record.target, input.target);
  const [admission] = stored(f.path).admissions;
  assert.equal(admission.target.principalId, "primary", "the dispatch principal is the owner");
  assert.deepEqual(admission.grant, { routeKey: "fixture:relay", permission: "relay", callerPrincipalId: "bridge" });
  assert.equal(stored(f.path).items[0]!.scope, JSON.stringify(["primary", input.target.machine, input.target.sessionId, input.target.sessionIncarnation]));
  assert.equal((await relay(f, "PUT", bridgeToken, owned)).status, 200, "replay by the same caller");
  await expectError(await relay(f, "PUT", bridgeToken, { ...owned, text: "Changed" }), 409, "input-id-conflict");

  f.startSession();
  await until(() => f.posts.length > 0, "the owner-bound item must dispatch");
  assert.deepEqual(f.posts, [input.source.prefix + input.text]);
  const read = await relay(f, "GET", bridgeToken);
  assert.equal((await read.json()).record.state, "submitted");
});

test("an on-behalf route refuses a wrong owner, a stale incarnation, a missing owner and a caller without the route permission", async t => {
  const f = await fixture(t);
  await expectError(await relay(f, "PUT", bridgeToken, { ...owned, ownerPrincipalId: "secondary" }), 403, "forbidden");
  await expectError(await relay(f, "PUT", bridgeToken, { ...owned, ownerPrincipalId: "bridge" }), 403, "forbidden");
  await expectError(await relay(f, "PUT", bridgeToken, { ...owned, target: { ...input.target, sessionIncarnation: "stale-incarnation" } }), 403, "forbidden");
  await expectError(await relay(f, "PUT", bridgeToken, input), 400, "invalid-request");
  await expectError(await relay(f, "PUT", bridgeToken, { ...owned, ownerPrincipalId: "*" }), 403, "forbidden");
  // Core refuses a principal without the route permission before the extension runs.
  assert.equal((await relay(f, "PUT", secondaryToken, owned)).status, 403);
  assert.equal((await relay(f, "PUT", primaryToken, owned)).status, 403);
  // Root passes the ordinary owner check for dispatch, so the capability must refuse it itself.
  await expectError(await relay(f, "PUT", bridgeToken, { ...owned, ownerPrincipalId: "root" }), 403, "forbidden");
  assert.deepEqual(stored(f.path).admissions, [], "no refused request leaves a record");
});

test("a route without the capability refuses an asserted owner and keeps plain admission unchanged", async t => {
  const f = await fixture(t);
  await expectError(await relay(f, "PUT", bridgeToken, owned, "plain-relay"), 403, "forbidden");
  await expectError(await relay(f, "PUT", bridgeToken, input, "plain-relay"), 403, "forbidden");
  await expectError(await relay(f, "PUT", primaryToken, owned, "inputs"), 403, "forbidden");
  assert.equal((await f.call("PUT", primaryToken, input)).status, 201);
  assert.deepEqual(stored(f.path).admissions, [{
    target: { machine: input.target.machine, sessionId: input.target.sessionId, incarnation: input.target.sessionIncarnation, principalId: "primary" },
    source: input.source, grant: { routeKey: "fixture:inputs", permission: "debug" },
  }]);
});

test("dispatch stops after the owner changes", async t => {
  const f = await fixture(t, 50);
  assert.equal((await relay(f, "PUT", bridgeToken, owned)).status, 201);
  f.transferSession();
  f.startSession();
  await until(() => stored(f.path).items[0]?.state === "refused", "ownership change must refuse the queued item");
  assert.equal(stored(f.path).items[0]!.error_code, "outbox-authorization-changed");
  assert.deepEqual(f.posts, []);
  await expectError(await relay(f, "GET", bridgeToken), 403, "forbidden");
});

test("dispatch-only grants admit owner input without machine or terminal access", async t => {
  const f = await fixture(t, 50, { bridge: { machines: [], dispatchMachines: ["fixture"] } });
  const admitted = await relay(f, "PUT", bridgeToken, owned);
  assert.equal(admitted.status, 201);
  f.startSession();
  await until(() => f.posts.length > 0, "dispatch-only input must reach the owner session");
  const base = await f.base();
  const headers = { authorization: `Bearer ${bridgeToken}`, "content-type": "application/json" };
  for (const [method, path] of [
    ["POST", "/api/sessions/fixture"],
    ["POST", "/api/sessions/fixture/fixture-session/send"],
    ["POST", "/api/sessions/fixture/fixture-session/attach-ticket"],
    ["GET", "/api/sessions/fixture/fixture-session/buffer"],
    ["GET", "/api/machines/fixture/runtime/health"],
    ["POST", "/api/shells/fixture"],
  ]) {
    const response = await fetch(`${base}${path}`, { method, headers, ...(method === "GET" ? {} : { body: "{}" }) });
    assert.equal(response.status, 403, `${method} ${path}`);
    await response.arrayBuffer();
  }
  for (const [path, field] of [["/api/sessions", "sessions"], ["/api/machines", "machines"], ["/api/machine-preferences", "machines"]]) {
    const listing = await fetch(`${base}${path}`, { headers });
    assert.equal(listing.status, 200);
    assert.deepEqual((await listing.json()).data[field!], []);
  }
  await expectError(await relay(f, "PUT", bridgeToken, { ...owned, inputId: "other-input",
    target: { ...owned.target, machine: "other" } }), 403, "forbidden");
  const url = new URL(base);
  const status = await new Promise<number>((resolve, reject) => {
    const req = request({ hostname: url.hostname, port: url.port, path: "/api/sessions/fixture/fixture-session/attach",
      headers: { ...headers, connection: "Upgrade", upgrade: "websocket" } });
    req.once("response", res => { res.resume(); resolve(res.statusCode!); });
    req.once("upgrade", (_res, socket) => { socket.destroy(); resolve(101); });
    req.once("error", reject); req.end();
  });
  assert.equal(status, 403);
});

test("dispatch-only input is refused if its owner changes", async t => {
  const f = await fixture(t, 50, { bridge: { machines: [], dispatchMachines: ["fixture"] } });
  assert.equal((await relay(f, "PUT", bridgeToken, owned)).status, 201);
  f.transferSession();
  f.startSession();
  await until(() => stored(f.path).items[0]?.state === "refused", "owner change must refuse queued input");
  assert.deepEqual(f.posts, []);
});

test("removing a dispatch-only grant refuses queued input", async t => {
  const f = await fixture(t, 50, { bridge: { machines: [], dispatchMachines: ["fixture"] } });
  assert.equal((await relay(f, "PUT", bridgeToken, owned)).status, 201);
  await f.restart({ bridge: { machines: [], dispatchMachines: [] } });
  f.startSession();
  await until(() => stored(f.path).items[0]?.state === "refused", "removed grant must refuse queued input");
  assert.deepEqual(f.posts, []);
});

test("an on-behalf route refuses a caller whose machine allowlist excludes the target", async t => {
  const f = await fixture(t, 60_000, { bridge: { machines: [] } });
  await expectError(await relay(f, "PUT", bridgeToken, owned), 403, "forbidden");
  assert.deepEqual(stored(f.path).admissions, []);
});

test("on-behalf items store no caller device identity", async t => {
  const f = await fixture(t);
  const device = f.issueDevice("bridge", bridgeToken);
  assert.equal((await relay(f, "PUT", device.credential, owned)).status, 201);
  assert.equal(stored(f.path).items[0]!.deviceId, null);
});

for (const [name, variant] of [
  ["the route loses the capability", { capability: false }],
  ["the caller loses the route permission", { bridge: { permissions: [] } }],
  ["the caller is no longer configured", { bridge: null }],
  ["the caller loses access to the machine", { bridge: { machines: [] } }],
] as const satisfies ReadonlyArray<readonly [string, Variant]>) {
  test(`a queued on-behalf item is refused without a daemon post when ${name}`, async t => {
    const f = await fixture(t, 50);
    assert.equal((await relay(f, "PUT", bridgeToken, owned)).status, 201);
    await f.restart(variant);
    f.startSession();
    await until(() => stored(f.path).items[0]?.state === "refused", "the dispatcher must refuse the queued item");
    assert.equal(stored(f.path).items[0]!.error_code, "outbox-authorization-changed");
    assert.deepEqual(f.posts, []);
  });
}

const telegramInput: EdgeOutboxInput = { ...input, telegramMessageId: "9007199254740993" };

test("an invalid Telegram message id is refused before anything is stored", async t => {
  const f = await fixture(t);
  for (const id of ["", "0", "012", "-1", "+1", "1.5", "1e3", " 1", "1\n", "\uff11", "12345678901234567890", 12345, null, true, ["1"], {}]) {
    await expectError(await f.call("PUT", primaryToken, { ...input, telegramMessageId: id } as EdgeOutboxInput), 400, "invalid-request");
  }
  assert.deepEqual(stored(f.path), { admissions: [], items: [] });
  assert.equal((await f.call("PUT", primaryToken, { ...input, telegramMessageId: "9999999999999999999" })).status, 201, "19 digits are valid");
});

test("a Telegram message id survives an edge restart and a resend without reaching the browser queue, the record or logs", async t => {
  const logged: unknown[][] = [];
  for (const method of ["debug", "error", "info", "log", "warn"] as const) t.mock.method(console, method, (...args: unknown[]) => { logged.push(args); });
  const f = await fixture(t, 50);
  f.advertise({ telegram_message_id: true });
  const admitted = await f.call("PUT", primaryToken, telegramInput);
  assert.equal(admitted.status, 201);
  const visible = [await admitted.text()];
  const queue = async (path = `?expected_session_incarnation=${input.target.sessionIncarnation}`, init: RequestInit = {}) => {
    const response = await fetch(`${await f.base()}/api/sessions/fixture/fixture-session/outbox${path}`, {
      ...init, headers: { authorization: `Bearer ${primaryToken}`, "content-type": "application/json",
        "x-console-expected-principal": "primary" } });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    visible.push(body);
    return body;
  };
  assert.match(await queue(), /Example reply/, "the browser queue lists the reply");

  await f.restart({});
  f.refuseNextPrompt();
  f.startSession();
  await until(() => stored(f.path).items[0]?.state === "refused", "the daemon refuses the first attempt");
  const [refused] = stored(f.path).items;
  await queue();
  await queue(`/${refused!.id}`, { method: "PATCH", body: JSON.stringify({ operation: "retry_refused", resend_of: refused!.request_id,
    base_revision: refused!.revision, expected_session_incarnation: input.target.sessionIncarnation }) });
  await until(() => stored(f.path).items.some(item => item.state === "submitted"), "the resend is delivered");
  await queue();
  visible.push(await (await f.call("GET", primaryToken)).text());

  assert.deepEqual(f.bodies.map(body => body.telegram_message_id), [telegramInput.telegramMessageId, telegramInput.telegramMessageId]);
  assert.notEqual(f.bodies[0]!.request_id, f.bodies[1]!.request_id);
  assert.doesNotMatch(visible.join("\n"), /telegram|9007199254740993/i);
  assert.doesNotMatch(JSON.stringify(logged), /telegram|9007199254740993/i);
});

test("a replay with another Telegram message id conflicts and keeps the stored id", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("PUT", primaryToken, telegramInput)).status, 201);
  assert.equal((await f.call("PUT", primaryToken, telegramInput)).status, 200);
  await expectError(await f.call("PUT", primaryToken, { ...input, telegramMessageId: "7" }), 409, "input-id-conflict");
  await expectError(await f.call("PUT", primaryToken, input), 409, "input-id-conflict");
  assert.deepEqual(stored(f.path).admissions.map(admission => admission.telegramMessageId), [telegramInput.telegramMessageId]);
  const plain = { ...input, inputId: "plain-input" };
  assert.equal((await f.call("PUT", primaryToken, plain)).status, 201);
  await expectError(await f.call("PUT", primaryToken, { ...plain, telegramMessageId: "7" }), 409, "input-id-conflict");
});

test("an input stored before Telegram message ids existed still replays and is sent unchanged", async t => {
  const f = await fixture(t, 50);
  f.advertise({ telegram_message_id: true });
  assert.equal((await f.call("PUT", primaryToken, input)).status, 201);
  // The admission hash that earlier releases stored.
  const scope = JSON.stringify(["primary", input.target.machine, input.target.sessionId, input.target.sessionIncarnation]);
  const earlier = createHash("sha256").update(JSON.stringify([scope, input.text, input.source.label, input.source.prefix])).digest("hex");
  const db = new DatabaseSync(f.path);
  try { db.prepare("UPDATE outbox_extension_inputs SET admission_hash=?").run(earlier); }
  finally { db.close(); }
  assert.equal((await f.call("PUT", primaryToken, input)).status, 200);
  f.startSession();
  await until(() => stored(f.path).items[0]?.state === "submitted", "the reply is delivered");
  assert.deepEqual(f.bodies.map(body => Object.keys(body).sort()), [["expected_session_incarnation", "request_id", "require_idle", "text"]]);
});

for (const [name, atAdmission, atSending, expected] of [
  ["the daemon never advertises it", undefined, undefined, undefined],
  ["the daemon stops advertising it before sending", { telegram_message_id: true }, {}, undefined],
  ["the daemon advertises a value other than true", { telegram_message_id: "true" }, { telegram_message_id: "true" }, undefined],
  ["the daemon starts advertising it before sending", {}, { telegram_message_id: true }, telegramInput.telegramMessageId],
] as const) {
  test(`the Telegram message id follows the capability at sending when ${name}`, async t => {
    const f = await fixture(t, 50);
    f.advertise(atAdmission);
    assert.equal((await f.call("PUT", primaryToken, telegramInput)).status, 201);
    f.advertise(atSending);
    f.startSession();
    await until(() => stored(f.path).items[0]?.state === "submitted", "the reply is delivered");
    assert.deepEqual(f.posts, [input.source.prefix + input.text]);
    assert.equal(f.bodies[0]!.telegram_message_id, expected);
    assert.equal(Object.hasOwn(f.bodies[0]!, "telegram_message_id"), expected !== undefined);
  });
}

test("reading an on-behalf record uses its stored grant, not the current route", async t => {
  const f = await fixture(t);
  assert.equal((await relay(f, "PUT", bridgeToken, owned)).status, 201);
  // The owner now holds the permission, so only the stored on-behalf grant can refuse a read without the capability.
  await f.restart({ capability: false, ownerPermissions: ["relay"] });
  await expectError(await relay(f, "GET", bridgeToken), 403, "forbidden");
});

test("on-behalf records are not readable through the conversation facade", async t => {
  const f = await fixture(t);
  const admitted = await relay(f, "PUT", bridgeToken, owned);
  const { record } = await admitted.json();
  const read = await fetch(`${await f.base()}/api/ext/fixture/reply/${record.outboxIntentId}`, {
    headers: { authorization: `Bearer ${bridgeToken}` },
  });
  assert.deepEqual(await read.json(), { status: "forbidden" });
});

test("editing an extension reply retains its source prefix", () => {
  const directory = mkdtempSync(join(tmpdir(), "extension-outbox-edit-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  try {
    const target = { principalId: "primary", machine: input.target.machine, sessionId: input.target.sessionId, incarnation: input.target.sessionIncarnation };
    const identity = { ...key, principalId: target.principalId, extensionId: "fixture" };
    const admission = { target, source: input.source, grant: { routeKey: "fixture:inputs", permission: "debug" } };
    const admitted = store.admitExtensionInput(identity, admission, input.text, "fixture-generation", null).entry.item;
    const held = store.holdQueueItem(target, admitted.id, admitted.revision, "hold-a");
    assert.throws(() => store.editQueueItem(target, admitted.id, held.revision, "hold-a", "Replacement without source"), /outbox-source-prefix-required/);
    const edited = store.editQueueItem(target, admitted.id, held.revision, "hold-a", `${input.source.prefix}Revised reply`);
    assert.equal(edited.text, `${input.source.prefix}Revised reply`);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a linked resend preserves the original extension input and the successor's dispatch grant", t => {
  const directory = mkdtempSync(join(tmpdir(), "extension-outbox-resend-"));
  const store = new OutboxStore(join(directory, "state.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const target = { principalId: "primary", machine: input.target.machine, sessionId: input.target.sessionId,
    incarnation: input.target.sessionIncarnation };
  const identity = { ...key, principalId: target.principalId, extensionId: "fixture" };
  const grant = { routeKey: "fixture:inputs", permission: "debug", scopeRequired: true };
  store.admitExtensionInput(identity, { target, source: input.source, grant }, input.text, "generation", null);
  const attempt = store.claim(store.candidate(target)!, null, undefined, true)!;
  store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "refused", code: "prompt-not-delivered" });
  const refused = store.get(target, attempt.item.id)!;
  const next = store.actOnRefused(target, refused.id, { operation: "retry_refused", base_revision: refused.revision,
    expected_session_incarnation: target.incarnation, resend_of: refused.request_id! }, "generation");
  assert.equal(store.candidate(target)?.item.id, next.id);
  assert.deepEqual(store.candidate(target)?.extensionGrant, grant);
  assert.equal(next.text, input.source.prefix + input.text);
  const successor = store.claim(store.candidate(target)!, null, undefined, true)!;
  store.settle(successor, { request_id: successor.item.request_id, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "submitted", code: null });
  const read = store.extensionInput(identity)!;
  assert.equal(read.item.state, "submitted");
  assert.equal(read.item.id, next.id);
  assert.equal(read.item.request_id, successor.item.request_id);
  const replay = store.admitExtensionInput(identity, { target, source: input.source, grant }, input.text, "generation", null);
  assert.equal(replay.created, false);
  assert.deepEqual(replay.entry, read);
  const delivery = (outboxIntentId: string) => store.extensionInputForDelivery(identity.principalId, identity.extensionId, { outboxIntentId });
  assert.deepEqual(delivery(refused.id), read);
  assert.deepEqual(delivery(next.id), read);
  assert.equal(store.extensionInputForDelivery("other", identity.extensionId, { outboxIntentId: refused.id }), undefined);
  assert.equal(store.extensionInputForDelivery(identity.principalId, identity.extensionId, { receiptRequestId: refused.request_id! }), undefined);
});

test("a delayed retired lookup cannot revise an extension acknowledgement that won the race", { timeout: 5000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "extension-retired-race-"));
  const path = join(directory, "state.sqlite");
  let store = new OutboxStore(path);
  const target = { principalId: "primary", machine: input.target.machine, sessionId: input.target.sessionId,
    incarnation: input.target.sessionIncarnation };
  const identity = { ...key, principalId: target.principalId, extensionId: "fixture" };
  const principal = { id: target.principalId, token: "synthetic", machines: [target.machine], permissions: [] };
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const daemon = createServer(async (req, res) => {
    started.resolve();
    await release.promise;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data: { receipt: { request_id: req.url!.split("/receipts/")[1]!.split("?")[0],
      session_id: target.sessionId, session_incarnation: target.incarnation, outcome: "refused", code: "session-blocked" } } }));
  });
  const machine = { name: target.machine, url: (await listenOnLoopback(daemon)).base, token: "synthetic" };
  const dispatcher = new SharedOutboxDispatcher({ store, access: () => ({ machine, principal }) });
  t.after(() => {
    release.resolve();
    dispatcher.stop();
    daemon.closeAllConnections();
    daemon.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const admission = { target, source: input.source, grant: { routeKey: "fixture:inputs", permission: "debug" } };
  store.admitExtensionInput(identity, admission, input.text, outboxCredentialGeneration(principal, machine), null);
  const attempt = store.claim(store.candidate(target)!, null)!;
  store.settle(attempt, null);
  const entry = store.queueRetirements(target, false)[0]!;
  store.retireAttempt(target, entry.id, entry.revision, false);
  await dispatcher.tick();
  await started.promise;
  const receiptRequestId = attempt.item.request_id!;
  const read = () => store.extensionInputForDelivery(identity.principalId, identity.extensionId, { receiptRequestId })!.item;
  store.settle(attempt, { request_id: receiptRequestId, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "submitted", code: null });
  const winner = read();
  assert.equal(winner.state, "submitted");
  assert.equal(Object.hasOwn(winner, "text"), false);
  const delayed = t.mock.method(store, "settle");
  release.resolve();
  for (let n = 0; n < 100 && !delayed.mock.callCount(); n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(delayed.mock.callCount(), 1);
  dispatcher.stop();
  store.close();
  store = new OutboxStore(path);
  assert.deepEqual(read(), winner);
  assert.deepEqual(store.reserveRetiredLookups(Date.now() + 60_000, 4), []);
});

test("a paused edge refuses a new extension input, replays an existing one and admits the refused one once", async t => {
  const f = await fixture(t);
  const store = new OutboxStore(f.path);
  t.after(() => store.close());
  assert.equal((await f.call("PUT", primaryToken, input)).status, 201);
  store.pause("deploy-a", 600_000);
  const next = { ...input, inputId: "paused-input" };
  await expectError(await f.call("PUT", primaryToken, next), 503, "maintenance");
  assert.equal((await f.call("PUT", primaryToken, input)).status, 200);
  store.resume("deploy-a");
  assert.equal((await f.call("PUT", primaryToken, next)).status, 201);
  assert.equal((await f.call("PUT", primaryToken, next)).status, 200);
});
