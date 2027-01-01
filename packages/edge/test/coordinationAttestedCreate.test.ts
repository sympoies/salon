import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import { createEdgeServer } from "../src/server.ts";
import { makeEdgeConfig } from "./support.ts";

const incarnation = "e6153b07-f8c8-462c-92c2-2711683923c2";
const stale = "a5158fa3-8a3d-4fc4-aaad-e01548905353";
const sessionId = "0194f350-aa43-7dbd-831e-ac16766f74c2";
const media = "application/vnd.agent-session.console-attested-create.v1";
// Fails by assertion, not by hanging, when an expected destination request never arrives.
function within(promise: Promise<void>, what: string): Promise<void> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 5000); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}
function operation(): string {
  const time = Date.now().toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${Math.random().toString(16).slice(2).padEnd(12, "0").slice(0, 12)}`;
}
const input = { source_session_id: "caller", source_incarnation: incarnation, machine: "target", attest_role: true, no_parent: true, session: { id: sessionId, agent: "codex", cwd: "/workspace" } };
const context = { initiator: "console-relay", role: "steward", attested_role: "steward" };

type Mode = "normal" | "drop" | "wrong-id" | "wrong-role" | "wrong-context" | "strip-binding" | "rewrite-type" | "strip-all" | "unsupported" | "oversized" | "transient-after-create" | "transient-before-create" | "context-role" | "context-attested" | "redirect" | "capacity" | "internal-after-create" | "unavailable-after-create" | "existing-conflict" | "existing-drop";
async function fixture(t: TestContext, enabled = true, extensions: readonly import("../src/extensions.ts").EdgeExtension[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "attested-relay-"));
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  const teardown = new AbortController();
  function track(server: Server): Server {
    servers.push(server);
    server.on("connection", socket => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    return server;
  }
  t.after(async () => {
    teardown.abort();
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(server => server.listening
      ? within(new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())), "fixture server close")
      : Promise.resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  async function listen(server: Server, host = "127.0.0.1") {
    const controller = new AbortController();
    try {
      await within(new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ port: 0, host, signal: controller.signal }, () => { server.off("error", reject); resolve(); });
      }), `fixture server listen on ${host}`);
    } catch (error) {
      controller.abort();
      throw error;
    }
    return `http://${host.includes(":") ? `[${host}]` : host}:${(server.address() as { port: number }).port}`;
  }
  const db = join(dir, "access.sqlite");
  const store = new AccessStore(db);
  store.claimSession({ principalId: "owner", machine: "source", sessionId: "caller", incarnation });
  store.claimSession({ principalId: "owner", machine: "source", sessionId: "ungranted", incarnation });
  store.close();
  const grants = [{ machine: "source", session_id: "caller", role: "steward" as const }];
  const credentials: Record<string, string> = { target: "target-attested", alternative: "alternative-attested" };
  let sourceIncarnation = incarnation;
  let sourceStatus = "running";
  const source = track(createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, data: { sessions: [
    { id: "caller", session_incarnation: sourceIncarnation, status: sourceStatus },
    { id: "ungranted", session_incarnation: incarnation, status: "running", role: "steward" },
  ] } }))));
  const sourceUrl = await listen(source);
  function destination(name: string) {
    const seen: { body: string; headers: Record<string, unknown>; raw: string[] }[] = [];
    const records: Record<string, unknown>[] = [];
    let mode: Mode = "normal";
    let configured = true;
    let holdRead: Promise<void> | undefined;
    let holdCreate: Promise<void> | undefined;
    let notifyCreate: (() => void) | undefined;
    let notifyRead: (() => void) | undefined;
    let listUnavailable = false;
    let snapshotOk = true;
    let accountField = true;
    let reads = 0;
    async function waitForRelease(held: Promise<void>): Promise<boolean> {
      try {
        await within(Promise.race([held, new Promise<void>(resolve => teardown.signal.addEventListener("abort", () => resolve(), { once: true }))]), "held destination response");
        return !teardown.signal.aborted;
      } catch {
        return false;
      }
    }
    const server = track(createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/sessions") {
        reads++;
        notifyRead?.(); if (holdRead && !await waitForRelease(holdRead)) return void res.destroy(new Error("timed out waiting for held destination read"));
        if (listUnavailable) return void res.writeHead(503).end(JSON.stringify({ ok: false, error: { code: "unavailable" } }));
        return void res.end(JSON.stringify({ ok: snapshotOk, data: { capabilities: { session_account_field: accountField, agy_create_account: name === "target" }, sessions: records } }));
      }
      if (req.method !== "POST" || req.url !== "/sessions") return void res.writeHead(404).end();
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ body, headers: { ...req.headers }, raw: req.rawHeaders });
      notifyCreate?.(); if (holdCreate && !await waitForRelease(holdCreate)) return void res.destroy(new Error("timed out waiting for held destination create"));
      const reject = (status: number, code: string) => res.writeHead(status).end(JSON.stringify({ ok: false, error: { code } }));
      const count = (name: string) => req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length;
      if (req.headers.authorization !== "Bearer target-machine" || count("authorization") !== 1) return void reject(401, "unauthorized");
      if (mode === "strip-all") {
        assert.equal(req.headers["x-agent-session-attested-create-token"], undefined);
        assert.equal(req.headers["x-agent-session-console-create-binding"], undefined);
        return void res.writeHead(201).end(JSON.stringify({ ok: true, data: { session: { id: JSON.parse(body).id } } }));
      }
      if (!configured) return void reject(503, "token-not-configured");
      if (req.headers["x-agent-session-attested-create-token"] !== `${name}-attested` || count("x-agent-session-attested-create-token") !== 1) return void reject(401, "unauthorized");
      if (req.headers["content-type"] !== media || mode === "unsupported") return void reject(415, "unsupported-media-type");
      let binding: Record<string, unknown>;
      try {
        const encoded = req.headers["x-agent-session-console-create-binding"];
        if (typeof encoded !== "string" || !/^[A-Za-z0-9_-]{1,2048}$/.test(encoded) || count("x-agent-session-console-create-binding") !== 1) throw new Error();
        binding = JSON.parse(Buffer.from(encoded, "base64url").toString());
        assert.deepEqual(Object.keys(binding).sort(), ["schema_version", "scope", "origin_machine", "caller_session_id", "caller_session_incarnation", "destination_machine", "attested_role", "body_sha256"].sort());
        assert.equal(binding.schema_version, "agent-session.console-create-binding.v1"); assert.equal(binding.scope, "create");
        assert.equal(binding.origin_machine, "source"); assert.equal(binding.caller_session_id, "caller");
        assert.equal(binding.caller_session_incarnation, incarnation); assert.equal(binding.destination_machine, name);
        assert.equal(binding.body_sha256, createHash("sha256").update(body).digest("hex"));
      } catch { return void reject(403, "console-create-binding-mismatch"); }
      if (binding.attested_role !== "steward") return void reject(403, "console-create-role-forbidden");
      let value: Record<string, unknown>;
      try {
        value = JSON.parse(body);
        if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.id !== "string" || !value.id
          || ["attest_role", "no_parent", "lineage", "role"].some(key => Object.hasOwn(value, key))) throw new Error();
      } catch { return void reject(400, "console-create-invalid-body"); }
      if (mode === "transient-before-create") return void reject(transientStatus, "rate-limited");
      if (mode === "capacity") return void reject(409, "session-capacity-exceeded");
      if (mode === "existing-conflict") return void reject(409, "session-exists");
      if (mode === "existing-drop") return void req.socket.destroy();
      const result = { id: mode === "wrong-id" ? "other" : value.id, agent: value.agent, status: "running", session_incarnation: stale,
        ...(value.session_mode ? { session_mode: value.session_mode } : {}),
        role: mode === "wrong-role" ? "other" : "steward", lineage: { forge_context: mode === "wrong-context" ? { ...context, initiator: "other" } : mode === "context-role" ? { ...context, role: "other" } : mode === "context-attested" ? { ...context, attested_role: "other" } : context } };
      records.push(result);
      if (mode === "internal-after-create") return void reject(500, "internal");
      if (mode === "transient-after-create") return void reject(transientStatus, "rate-limited");
      if (mode === "unavailable-after-create") return void reject(503, "console-create-attestation-unavailable");
      if (mode === "drop") return void req.socket.destroy();
      res.writeHead(201).end(JSON.stringify({ ok: true, data: { session: result } }));
    }));
    let upstream = "";
    let redirected = false;
    let transientStatus = 429;
    const proxy = track(createServer((req, res) => {
      const headers = { ...req.headers };
      if (req.method === "POST" && mode === "redirect" && !redirected) { redirected = true; return void res.writeHead(307, { location: "/sessions" }).end(); }
      if (req.method === "POST" && mode === "oversized") {
        // A valid confirmation padded past the response bound must still not confirm.
        res.writeHead(201); res.write(JSON.stringify({ ok: true, data: { session: { id: sessionId, role: "steward", session_incarnation: stale, lineage: { forge_context: context } } } }));
        for (let i = 0; i < 20; i++) res.write(" ".repeat(65536));
        return void res.end();
      }
      if (req.method === "POST") {
        if (mode === "strip-binding" || mode === "strip-all") delete headers["x-agent-session-console-create-binding"];
        if (mode === "rewrite-type" || mode === "strip-all") headers["content-type"] = "application/json";
        if (mode === "strip-all") delete headers["x-agent-session-attested-create-token"];
      }
      const outgoing = httpRequest(`${upstream}${req.url}`, { method: req.method, headers }, incoming => {
        res.writeHead(incoming.statusCode ?? 500, incoming.headers); incoming.pipe(res);
      });
      outgoing.on("error", () => res.destroy()); req.pipe(outgoing);
    }));
    return { server, proxy, seen, records, set accountField(value: boolean) { accountField = value; }, get reads() { return reads; }, set mode(value: Mode) { mode = value; redirected = false; }, set upstream(value: string) { upstream = value; }, get upstream() { return upstream; }, set configured(value: boolean) { configured = value; }, set transientStatus(value: number) { transientStatus = value; }, set listUnavailable(value: boolean) { listUnavailable = value; },
      set snapshotOk(value: boolean) { snapshotOk = value; },
      hold(promise: Promise<void>, notify: () => void) { holdRead = promise; notifyRead = notify; },
      holdPost(promise: Promise<void>, notify: () => void) { holdCreate = promise; notifyCreate = notify; } };
  }
  const plainHits: string[] = [];
  const plain = track(createServer((req, res) => { plainHits.push(`${req.method} ${req.url}`); res.writeHead(500).end(); }));
  const plainUrl = await listen(plain, "::ffff:127.0.0.1");
  credentials.plain = "plain-attested";
  const target = destination("target"), alternative = destination("alternative");
  const [targetUpstream, alternativeUpstream] = await Promise.all([listen(target.server), listen(alternative.server)]);
  target.upstream = targetUpstream; alternative.upstream = alternativeUpstream;
  const [targetUrl, alternativeUrl] = await Promise.all([listen(target.proxy), listen(alternative.proxy)]);
  const config = makeEdgeConfig({ openAccess: false, multiUser: true, accessDbPath: db,
    attestedCreateEnabled: enabled, attestedCreateGrants: grants, attestedCreateCredentials: credentials,
    principals: [{ id: "owner", token: "browser-token", machines: ["source", "target", "alternative", "plain"], permissions: [] }],
    machines: [{ name: "source", url: sourceUrl, token: "source-machine" }, { name: "target", url: targetUrl, token: "target-machine" }, { name: "alternative", url: alternativeUrl, token: "target-machine" }, { name: "forbidden", url: targetUrl, token: "target-machine" }, { name: "plain", url: plainUrl, token: "plain-machine" }],
    coordinationRelays: [{ machine: "source", token: "relay-token", ingress_token: "ingress-token" }],
  });
  let edge = track(createEdgeServer(config, { extensions }));
  let base = await listen(edge);
  async function restart() { edge.closeAllConnections(); await within(new Promise<void>(resolve => edge.close(() => resolve())), "edge restart"); edge = track(createEdgeServer(config, { extensions })); base = await listen(edge); }
  async function post(value: unknown = input, op = operation(), headers: Record<string, string> = {}) {
    const response = await fetch(`${base}/api/coordination/sessions/v1`, { method: "POST", signal: AbortSignal.timeout(10_000), headers: { authorization: "Bearer relay-token", "content-type": "application/json", "x-agent-session-operation-id": op, ...headers }, body: typeof value === "string" ? value : JSON.stringify(value) });
    return { status: response.status, body: await response.json() as any };
  }
  return { post, grants, credentials, target, alternative, restart, setIncarnation(value: string) { sourceIncarnation = value; }, setStatus(value: string) { sourceStatus = value; }, plainHits, get base() { return base; }, db };
}

test("grant admits a verified root and revocation is checked before receipt replay", async t => {
  const f = await fixture(t); const op = operation();
  const first = await f.post(input, op); assert.equal(first.status, 201); assert.equal(first.body.data.session.id, sessionId);
  assert.equal(f.target.seen.length, 1);
  const replay = await f.post(input, op);
  assert.equal(replay.status, 201); assert.equal(replay.body.data.session.role, "steward");
  assert.equal(f.target.seen.length, 1);
  f.grants.length = 0;
  assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-forbidden");
  assert.equal(f.target.seen.length, 1);
});

test("stale and unknown incarnations, ungranted stewards and forbidden destinations are refused", async t => {
  const f = await fixture(t);
  for (const request of [{ ...input, source_incarnation: stale }, { ...input, source_session_id: "ungranted" }, { ...input, source_session_id: "missing" }, { ...input, machine: "forbidden" }]) {
    assert.equal((await f.post(request)).body.error.code, "console-create-attestation-forbidden");
  }
  f.setIncarnation(stale);
  assert.equal((await f.post()).body.error.code, "console-create-attestation-forbidden");
  assert.equal(f.target.seen.length, 0);
});

test("invalid intent, identity and lineage are rejected without dispatch", async t => {
  const f = await fixture(t);
  const invalid: [unknown, string][] = [
    [{ ...input, Attest_role: true }, "console-create-invalid-body"],
    [{ ...input, attest_role: "true" }, "console-create-invalid-body"],
    [{ ...input, session: { ...input.session, attest_role: true } }, "console-create-invalid-body"],
    [{ ...input, session: { ...input.session, id: undefined } }, "console-create-invalid-body"],
    [{ ...input, session: { ...input.session, agent_args: ["--unknown-option"] } }, "console-create-invalid-body"],
    [JSON.stringify(input).replace('"attest_role":true', '"attest_role":true,"attest_role":true'), "console-create-invalid-body"],
    [{ ...input, session: { ...input.session, role: null } }, "identity_session_binding_untrusted"],
    [{ ...input, session: { ...input.session, forge_context: null } }, "identity_session_binding_untrusted"],
    [{ ...input, no_parent: false }, "role-requires-root"],
    [{ ...input, session: { ...input.session, lineage: { parent: {} } } }, "role-requires-root"],
    [{ ...input, session: { ...input.session, resume: "existing" } }, "resume-unsupported"],
  ];
  for (const [body, code] of invalid) assert.equal((await f.post(body)).body.error.code, code, JSON.stringify(body));
  for (const header of ["x-agent-session-attested-create-token", "x-agent-session-console-create-binding"]) assert.equal((await f.post(input, operation(), { [header]: "forged" })).body.error.code, "identity_session_binding_untrusted");
  assert.equal(f.target.seen.length, 0);
});

test("attested starts reject replaces before dispatch", async t => {
  const f = await fixture(t);
  const result = await f.post({ ...input, session: { ...input.session, replaces: "old" } });
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, "replaces-unsupported");
  assert.equal(f.target.seen.length, 0);
});

test("unverified replies and stripped or rewritten markers never confirm ownership", async t => {
  for (const mode of ["wrong-id", "wrong-role", "wrong-context", "context-role", "context-attested", "strip-binding", "rewrite-type", "strip-all", "unsupported"] as const) {
    const f = await fixture(t); f.target.mode = mode;
    const result = await f.post();
    assert.notEqual(result.status, 201, mode);
    if (mode !== "strip-binding") assert.equal(result.body.error.code, "console-create-attestation-unavailable", mode);
    const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined, mode); store.close();
  }
});

test("dropped reply and restart reconcile exact retries without a second create", async t => {
  const f = await fixture(t); f.target.mode = "drop"; const op = operation();
  assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-unavailable");
  await f.restart();
  const replay = await f.post(input, op);
  assert.equal(replay.status, 201);
  assert.equal(replay.body.data.session.id, sessionId);
  assert.equal(replay.body.data.session.role, "steward");
  assert.deepEqual(replay.body.data.session.lineage.forge_context, context);
  const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId)?.principalId, "owner"); store.close();
  assert.equal(f.target.seen.length, 1);
  const changed = await f.post({ ...input, session: { ...input.session, title: "changed" } }, op);
  assert.equal(changed.status, 409);
  assert.equal((await f.post(input, operation())).body.error.code, "console-start-operation-conflict");
  assert.equal(f.target.seen.length, 1);
});

test("credentials are scoped to destinations and disabled configuration never dispatches", async t => {
  const f = await fixture(t); f.credentials.alternative = f.credentials.target;
  const result = await f.post({ ...input, machine: "alternative" });
  assert.equal(result.body.error.code, "console-create-attestation-unavailable");
  assert.equal(f.alternative.seen.length, 0);
  const disabled = await fixture(t, false);
  assert.notEqual((await disabled.post()).status, 201);
  assert.equal(disabled.target.seen.length, 0);
});


test("expired receipts and destination fences survive receipt expiry", async t => {
  const f = await fixture(t); const op = operation(); assert.equal((await f.post(input, op)).status, 201);
  const db = new DatabaseSync(f.db); db.prepare("UPDATE attested_create_fence SET created_epoch = 1").run(); db.close();
  assert.equal((await f.post(input, op)).body.error.code, "console-start-operation-expired");
  assert.equal((await f.post(input, operation())).body.error.code, "console-start-operation-conflict");
  assert.equal(f.target.seen.length, 1);
});

test("oversized responses and redirects cannot confirm a create", async t => {
  for (const mode of ["oversized", "redirect"] as const) {
    const f = await fixture(t); f.target.mode = mode;
    assert.equal((await f.post()).body.error.code, "console-create-attestation-unavailable");
    assert.equal(f.target.seen.length, 0);
    const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined); store.close();
  }
});

test("an oversize attested create body is refused as request-too-large", async t => {
  const f = await fixture(t);
  const result = await f.post({ ...input, session: { ...input.session, cwd: `/workspace/${"x".repeat(70_000)}` } });
  assert.equal(result.status, 413);
  assert.equal(result.body.error.code, "request-too-large");
  assert.match(result.body.error.message, /65536/);
  assert.equal(f.target.seen.length, 0);
});


test("attested creation rejects obsolete account fields and unsupported targets before dispatch", async t => {
  const f = await fixture(t);
  const old = await f.post({ ...input, session: { ...input.session, codex_account: "example" } });
  assert.equal(old.status, 400);
  assert.match(old.body.error.message, /update.*app/i);
  assert.equal(f.target.reads, 0);
  f.target.accountField = false;
  const unavailable = await f.post({ ...input, session: { ...input.session, account: "example" } });
  assert.equal(unavailable.status, 422);
  assert.match(unavailable.body.error.message, /upgrade.*agent-session/i);
  assert.equal(f.target.seen.length, 0);
});

test("a named-account receipt replays when capability discovery fails or support is withdrawn", async t => {
  const f = await fixture(t); const op = operation();
  const request = { ...input, session: { ...input.session, account: "example" } };
  const first = await f.post(request, op);
  assert.equal(first.status, 201);
  const reads = f.target.reads;
  f.target.listUnavailable = true;
  const unavailable = await f.post(request, op);
  f.target.listUnavailable = false;
  f.target.accountField = false;
  const unsupported = await f.post(request, op);
  assert.deepEqual([unavailable, unsupported], [first, first]);
  assert.equal(f.target.seen.length, 1);
  assert.equal(f.target.reads, reads);
});

test("an unconfirmed named-account create reconciles after support is withdrawn", async t => {
  const f = await fixture(t); const op = operation();
  const request = { ...input, session: { ...input.session, account: "example" } };
  f.target.mode = "drop";
  assert.equal((await f.post(request, op)).body.error.code, "console-create-attestation-unavailable");
  f.target.accountField = false;
  assert.equal((await f.post(request, op)).status, 201);
  assert.equal(f.target.seen.length, 1);
});

test("account capability refusals leave both operation and session IDs available", async t => {
  const f = await fixture(t); const op = operation();
  const request = { ...input, session: { ...input.session, account: "example" } };
  f.target.listUnavailable = true;
  assert.equal((await f.post(request, op)).body.error.code, "account-check-unavailable");
  f.target.listUnavailable = false;
  f.target.accountField = false;
  assert.equal((await f.post(request, op)).body.error.code, "account-unsupported");
  assert.equal(f.target.seen.length, 0);
  f.target.accountField = true;
  assert.equal((await f.post(request, op)).status, 201);
  assert.equal(f.target.seen.length, 1);
});

test("a receipt recorded during capability discovery takes precedence over a refusal", async t => {
  const f = await fixture(t); const op = operation();
  const request = { ...input, session: { ...input.session, account: "example" } };
  let release!: () => void; let observed!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const read = new Promise<void>(resolve => { observed = resolve; });
  f.target.hold(held, observed);
  const pending = f.post(request, op);
  await within(read, "the destination read");
  f.target.hold(Promise.resolve(), () => {});
  const first = await f.post(request, op);
  f.target.accountField = false;
  release();
  assert.equal(first.status, 201);
  assert.deepEqual(await pending, first);
  assert.equal(f.target.seen.length, 1);
});

test("an incarnation changed during account discovery cannot dispatch", async t => {
  const f = await fixture(t);
  let release!: () => void; let observed!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const read = new Promise<void>(resolve => { observed = resolve; });
  f.target.hold(held, observed);
  const pending = f.post({ ...input, session: { ...input.session, account: "example" } });
  await within(read, "the destination read"); f.setIncarnation(stale); release();
  assert.equal((await pending).body.error.code, "console-create-attestation-forbidden");
  assert.equal(f.target.seen.length, 0);
});


test("destination fixture enforces attested admission in order", async t => {
  const f = await fixture(t);
  const body = JSON.stringify({ id: sessionId, agent: "codex" });
  const binding = (overrides: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ schema_version: "agent-session.console-create-binding.v1", scope: "create", origin_machine: "source", caller_session_id: "caller", caller_session_incarnation: incarnation, destination_machine: "target", attested_role: "steward", body_sha256: createHash("sha256").update(body).digest("hex"), ...overrides })).toString("base64url");
  const headers: Record<string, string> = { authorization: "Bearer target-machine", "content-type": media, "x-agent-session-attested-create-token": "target-attested", "x-agent-session-console-create-binding": binding() };
  async function send(changes: Record<string, string>, payload = body) { const response = await fetch(`${f.target.upstream}/sessions`, { method: "POST", signal: AbortSignal.timeout(10_000), headers: { ...headers, ...changes }, body: payload }); return { status: response.status, body: await response.json() as any }; }
  f.target.configured = false;
  assert.equal((await send({ authorization: "Bearer invalid" })).status, 401);
  assert.equal((await send({})).body.error.code, "token-not-configured");
  f.target.configured = true;
  assert.equal((await send({ "x-agent-session-attested-create-token": "invalid", "content-type": "application/json" })).status, 401);
  assert.equal((await send({ "content-type": `${media}; charset=utf-8`, "x-agent-session-console-create-binding": "invalid" })).status, 415);
  assert.equal((await send({ "x-agent-session-console-create-binding": "invalid" })).body.error.code, "console-create-binding-mismatch");
  assert.equal((await send({ "x-agent-session-console-create-binding": binding({ attested_role: "other" }) })).body.error.code, "console-create-role-forbidden");
  const invalid = "{}";
  assert.equal((await send({ "x-agent-session-console-create-binding": binding({ body_sha256: createHash("sha256").update(invalid).digest("hex") }) }, invalid)).body.error.code, "console-create-invalid-body");
  assert.equal(f.target.records.length, 0);
});


test("an attested create forwards session_mode unchanged and confirms it, also on replay", async t => {
  const f = await fixture(t); const op = operation();
  const structured = { ...input, session: { ...input.session, agent: "claude", session_mode: "structured" } };
  for (const attempt of ["create", "replay"]) {
    const result = await f.post(structured, op);
    assert.equal(result.status, 201, attempt); assert.equal(result.body.data.session.session_mode, "structured", attempt);
  }
  assert.equal(f.target.seen.length, 1);
  assert.equal(JSON.parse(f.target.seen[0]!.body).session_mode, "structured");
  const omitted = { ...input, session: { ...input.session, id: "0194f350-aa43-7dbd-831e-ac16766f74c3" } };
  assert.equal((await f.post(omitted)).status, 201);
  assert.equal(Object.hasOwn(JSON.parse(f.target.seen[1]!.body), "session_mode"), false);
  assert.equal((await f.post({ ...input, session: { ...input.session, id: "0194f350-aa43-7dbd-831e-ac16766f74c4", session_mode: {} } })).status, 400);
  assert.equal(f.target.seen.length, 2);
});

test("typed destination refusals survive restart and exact replay without another create", async t => {
  const f = await fixture(t); f.target.mode = "capacity"; const op = operation();
  const first = await f.post(input, op);
  assert.equal(first.status, 409); assert.equal(first.body.error.code, "session-capacity-exceeded");
  await f.restart(); f.target.mode = "normal";
  const replay = await f.post(input, op);
  assert.equal(replay.status, 409); assert.equal(replay.body.error.code, "session-capacity-exceeded");
  assert.equal(f.target.seen.length, 1);
  const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined); store.close();
});


test("an unconfirmed retry never claims a mismatched destination record", async t => {
  const f = await fixture(t); f.target.mode = "wrong-context"; const op = operation();
  assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-unavailable");
  assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-unavailable");
  assert.equal(f.target.seen.length, 1);
  const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined); store.close();
});

test("grant revocation during reconciliation prevents an ownership claim", async t => {
  const f = await fixture(t); f.target.mode = "drop"; const op = operation();
  assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-unavailable");
  let release!: () => void; let observed!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const read = new Promise<void>(resolve => { observed = resolve; });
  f.target.hold(held, observed);
  const pending = f.post(input, op);
  await within(read, "the reconcile lookup"); f.grants.length = 0; release();
  assert.equal((await pending).body.error.code, "console-create-attestation-forbidden");
  assert.equal(f.target.seen.length, 1);
  const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined); store.close();
});


test("ambiguous destination errors remain reconcilable after a record was created", async t => {
  for (const mode of ["internal-after-create", "unavailable-after-create"] as const) {
    const f = await fixture(t); f.target.mode = mode; const op = operation();
    assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-unavailable");
    await f.restart();
    const replay = await f.post(input, op);
    assert.equal(replay.status, 201, mode);
    assert.equal(replay.body.data.session.id, sessionId);
    assert.equal(f.target.seen.length, 1);
  }
});

test("unsupported media type is recorded and replayed without another create", async t => {
  const f = await fixture(t); f.target.mode = "unsupported"; const op = operation();
  const first = await f.post(input, op);
  assert.equal(first.status, 503); assert.equal(first.body.error.code, "console-create-attestation-unavailable");
  await f.restart(); f.target.mode = "normal";
  f.target.records.push({ id: sessionId, agent: "codex", status: "running", session_incarnation: stale, role: "steward", lineage: { forge_context: context } });
  const replay = await f.post(input, op);
  assert.equal(replay.status, 503); assert.equal(replay.body.error.code, "console-create-attestation-unavailable");
  assert.equal(f.target.seen.length, 1);
  const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined); store.close();
});


test("a concurrent retry during a held create does no claim and a first-attempt session-exists is a refusal", async t => {
  const f = await fixture(t); f.target.mode = "existing-conflict"; const op = operation();
  f.target.records.push({ id: sessionId, agent: "codex", status: "running", session_incarnation: stale, role: "steward", lineage: { forge_context: context } });
  let release!: () => void; let observed!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const observedPost = new Promise<void>(resolve => { observed = resolve; });
  f.target.holdPost(held, observed);
  const first = f.post(input, op);
  await within(observedPost, "the create request");
  const concurrent = await f.post(input, op);
  release();
  const refusal = await first;
  assert.notEqual(concurrent.status, 201);
  assert.equal(refusal.status, 409); assert.equal(refusal.body.error.code, "session-exists");
  assert.equal((await f.post(input, op)).body.error.code, "session-exists");
  const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined); store.close();
  assert.equal(f.target.seen.length, 1);
});


test("a claim requires this operation's own fence row", async t => {
  const f = await fixture(t); f.target.mode = "existing-conflict"; const op = operation();
  f.target.records.push({ id: sessionId, agent: "codex", status: "running", session_incarnation: stale, role: "steward", lineage: { forge_context: context } });
  const db = new DatabaseSync(f.db); db.prepare("DELETE FROM attested_create_fence").run(); db.close();
  const refused = await f.post(input, op);
  assert.equal(refused.status, 409); assert.equal(refused.body.error.code, "session-exists");
  const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined); store.close();
});

test("a freshly created fence store refuses to reconcile", async t => {
  const f = await fixture(t); f.target.mode = "drop"; const op = operation();
  assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-unavailable");
  await f.restart();
  const db = new DatabaseSync(f.db); db.prepare("UPDATE attested_store_marker SET initialized_epoch = ?").run(Math.floor(Date.now() / 1000) + 3600); db.close();
  assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-unavailable");
  const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined); store.close();
  assert.equal(f.target.seen.length, 1);
});

test("a failed reconcile lookup stays unavailable and records no grant", async t => {
  const f = await fixture(t); f.target.mode = "drop"; const op = operation();
  assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-unavailable");
  await f.restart(); f.target.listUnavailable = true;
  const retry = await f.post(input, op);
  assert.equal(retry.status, 503); assert.equal(retry.body.error.code, "console-create-attestation-unavailable");
  const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined); store.close();
  assert.equal(f.target.seen.length, 1);
});

test("a caller that is not running is refused before dispatch", async t => {
  const f = await fixture(t); f.setStatus("stopped");
  assert.equal((await f.post()).body.error.code, "console-create-attestation-forbidden");
  assert.equal(f.target.seen.length, 0);
});

test("a caller revoked while the create is in flight gets no confirmation and no recorded refusal", async t => {
  const revocations: Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => void]> = [
    ["grant", f => { f.grants.length = 0; }], ["status", f => f.setStatus("stopped")], ["incarnation", f => f.setIncarnation(stale)]];
  for (const [mode, label] of [["normal", "confirmation"], ["capacity", "refusal"]] as const) for (const [name, revoke] of revocations) {
    const f = await fixture(t); f.target.mode = mode;
    let release!: () => void; let observed!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const posted = new Promise<void>(resolve => { observed = resolve; });
    f.target.holdPost(held, observed);
    const pending = f.post();
    await within(posted, "the create request"); revoke(f); release();
    assert.equal((await pending).body.error.code, "console-create-attestation-forbidden", `${label} ${name}`);
    const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined, `${label} ${name}`); store.close();
    const db = new DatabaseSync(f.db); assert.equal((db.prepare("SELECT outcome FROM attested_create_fence").get() as { outcome: unknown }).outcome, null, `${label} ${name}`); db.close();
    assert.equal(f.target.seen.length, 1);
  }
});

test("a plain HTTP destination outside the allowed origins is never dispatched", async t => {
  const f = await fixture(t);
  const result = await f.post({ ...input, machine: "plain" });
  assert.equal(result.body.error.code, "console-create-attestation-unavailable");
  assert.deepEqual(f.plainHits, []);
});

test("operation IDs outside the freshness window cannot dispatch", async t => {
  const f = await fixture(t);
  for (const offset of [-8 * 86400_000, 10 * 60_000]) {
    const time = (Date.now() + offset).toString(16).padStart(12, "0");
    const op = `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${"1".repeat(12)}`;
    assert.equal((await f.post(input, op)).body.error.code, "console-start-operation-expired", String(offset));
  }
  assert.equal(f.target.seen.length, 0);
});

test("ownership is recorded only for this operation's own fence row and grant", async t => {
  const dir = mkdtempSync(join(tmpdir(), "attested-store-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new AccessStore(join(dir, "access.sqlite")); t.after(() => store.close());
  store.claimSession({ principalId: "owner", machine: "source", sessionId: "caller", incarnation });
  const key = { machine: "target", sessionId, operationId: operation(), originMachine: "source", callerId: "caller", incarnation, owner: "owner", digest: "digest", fresh: true, operationEpoch: Math.floor(Date.now() / 1000) };
  const session = { id: sessionId, session_incarnation: stale, role: "steward" };
  assert.equal(store.completeAttestedCreate(key, session), false);
  assert.equal(store.claimAttestedCreate(key).kind, "new");
  assert.equal(store.completeAttestedCreate({ ...key, digest: "other" }, session), false);
  assert.equal(store.completeAttestedCreate({ ...key, owner: "other" }, session), false);
  assert.equal(store.completeAttestedCreate({ ...key, operationId: operation() }, session), false);
  assert.equal(store.sessionGrant("target", sessionId), undefined);
  store.claimSession({ principalId: "other", machine: "target", sessionId, incarnation: stale });
  assert.equal(store.completeAttestedCreate(key, session), false);
});

test("an operation completes once and an exact grant is not rebound", async t => {
  const dir = mkdtempSync(join(tmpdir(), "attested-store-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new AccessStore(join(dir, "access.sqlite")); t.after(() => store.close());
  store.claimSession({ principalId: "owner", machine: "source", sessionId: "caller", incarnation });
  const key = { machine: "target", sessionId, operationId: operation(), originMachine: "source", callerId: "caller", incarnation, owner: "owner", digest: "digest", fresh: true, operationEpoch: Math.floor(Date.now() / 1000) };
  store.claimAttestedCreate(key);
  assert.equal(store.completeAttestedCreate(key, { id: sessionId, session_incarnation: stale }), true);
  assert.equal(store.sessionGrant("target", sessionId)?.principalId, "owner");
  assert.equal(store.completeAttestedCreate(key, { id: sessionId, session_incarnation: stale }), false);
  assert.equal(store.sessionGrant("target", sessionId)?.incarnation, stale);
});

test("a fence store replaced after the operation refuses to dispatch again", async t => {
  const f = await fixture(t); f.target.mode = "drop"; const op = operation();
  assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-unavailable");
  const db = new DatabaseSync(f.db); db.prepare("DELETE FROM attested_create_fence").run();
  db.prepare("UPDATE attested_store_marker SET initialized_epoch = ?").run(Math.floor(Date.now() / 1000) + 3600); db.close();
  await f.restart();
  assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-unavailable");
  assert.equal(f.target.seen.length, 1);
  const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined); store.close();
});

test("transient 4xx replies stay unconfirmed and reconcile instead of burning the operation", async t => {
  for (const status of [408, 425, 429]) {
    const f = await fixture(t); f.target.mode = "transient-after-create"; f.target.transientStatus = status; const op = operation();
    assert.equal((await f.post(input, op)).body.error.code, "console-create-attestation-unavailable", String(status));
    await f.restart();
    const replay = await f.post(input, op);
    assert.equal(replay.status, 201, String(status)); assert.equal(replay.body.data.session.id, sessionId);
    assert.equal(f.target.seen.length, 1, String(status));
  }
});


test("transient 4xx before creation retain the fence and retry only reads", async t => {
  for (const status of [408, 425, 429]) {
    const f = await fixture(t); f.target.mode = "transient-before-create"; f.target.transientStatus = status; const op = operation();
    const first = await f.post(input, op);
    assert.equal(first.body.error.code, "console-create-attestation-unavailable", String(status));
    assert.equal(f.target.records.length, 0, String(status));
    const db = new DatabaseSync(f.db);
    assert.equal((db.prepare("SELECT outcome FROM attested_create_fence").get() as { outcome: unknown }).outcome, null, String(status));
    db.close();
    const reads = f.target.reads;
    f.target.mode = "normal";
    const retry = await f.post(input, op);
    assert.equal(retry.body.error.code, "console-create-attestation-unavailable", String(status));
    assert.equal(f.target.reads, reads + 1, String(status));
    assert.equal(f.target.seen.length, 1, String(status));
    assert.equal(f.target.records.length, 0, String(status));
    const conflict = await f.post(input, operation());
    assert.equal(conflict.status, 409, String(status));
    assert.equal(conflict.body.error.code, "console-start-operation-conflict", String(status));
    assert.equal(f.target.seen.length, 1, String(status));
    const store = new AccessStore(f.db); assert.equal(store.sessionGrant("target", sessionId), undefined, String(status)); store.close();
  }
});

test("an attested create the account check refuses never reaches the destination", async t => {
  const seen: unknown[] = [];
  const f = await fixture(t, true, [{ id: "account-policy", checkSessionAccount: request => { seen.push(request); return "account is not registered"; } }]);
  const refused = await f.post({ ...input, session: { ...input.session, account: "example" } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "account-refused");
  assert.equal(f.target.seen.length, 0);
  assert.deepEqual(seen, [{ machine: "target", provider: "codex", account: "example" }]);
});

test("attested agy creates sign the account only on a supporting destination", async t => {
  const f = await fixture(t);
  const request = { ...input, session: { ...input.session, agent: "agy", account: "example" } };
  const invalid = await f.post({ ...request, session: { ...request.session, account: "bad/name" } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.message, "invalid create-session field: account");
  assert.equal(f.target.seen.length, 0);
  const refused = await f.post({ ...request, machine: "alternative" });
  assert.equal(refused.body.error.code, "agy-account-unsupported");
  assert.equal(f.alternative.seen.length, 0);
  assert.equal((await f.post(request)).status, 201);
  assert.equal(JSON.parse(f.target.seen[0]!.body).account, "example");
});

test("attested agy account selection rejects a failed snapshot", async t => {
  const f = await fixture(t);
  f.target.snapshotOk = false;
  const result = await f.post({ ...input, session: { ...input.session, agent: "agy", account: "example" } });
  assert.equal(result.status, 409);
  assert.equal(result.body.error.code, "agy-account-unsupported");
  assert.equal(f.target.seen.length, 0);
});
