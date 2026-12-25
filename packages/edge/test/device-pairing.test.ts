import { strict as assert } from "node:assert";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { AccessStore } from "../src/accessStore.ts";
import { SessionStore } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { DeviceCredentialStore, credentialHash } from "../src/deviceCredentials.ts";
import { createEdgeServer, type EdgeServerOptions } from "../src/server.ts";
import { cookieFrom, listenOnLoopback, loginCookie, responseEnded } from "./support.ts";

const DAY = 86_400_000;
type Data = Record<string, any>;

async function fixture(multiUser = false, daemon?: string, options: EdgeServerOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pairing-fixture-"));
  const path = join(dir, "state.sqlite");
  let now = Date.now();
  const config = loadConfig({ AGENT_CONSOLE_STATE_DB: path, AGENT_CONSOLE_INSECURE_COOKIE: "1",
    ...(daemon ? { AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "fixture", url: daemon, token: "daemon-fixture" }]) } : {}),
    ...(multiUser ? { AGENT_CONSOLE_PRINCIPALS: JSON.stringify([
      { id: "primary", token: "primary-fixture", machines: daemon ? ["fixture"] : [], permissions: ["debug"] },
      { id: "other", token: "other-fixture", machines: [], permissions: [] },
    ]) } : { AGENT_CONSOLE_TOKEN: "primary-fixture" }),
  });
  if (daemon && multiUser) {
    const access = new AccessStore(path);
    access.claimSession({ principalId: "primary", machine: "fixture", sessionId: "fixture-session", incarnation: "fixture-inc" });
    access.claimHistory("primary", "fixture", "history", "codex", "provider-fixture");
    access.close();
  }
  let edge = createEdgeServer(config, { ...options, authNow: () => now });
  let { base } = await listenOnLoopback(edge);
  const cookie = await loginCookie(base, "primary-fixture");
  const call = async (route: string, body?: unknown, auth: Record<string, string> = {}, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`${base}/api/auth/${route}`, { method,
      headers: { "content-type": "application/json", ...auth },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { response, status: response.status, body: await response.json() as Data };
  };
  const create = async (auth = { cookie }) => {
    const result = await call("pairings", {}, auth);
    assert.equal(result.status, 201, "main-authenticated pairing creation is available");
    return result.body.data;
  };
  const claim = async (pair: Data, delivery = "native", name = "Test device") => {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("hex");
    const result = await call("pairings/claim", { code: pair.code, challenge, name, delivery });
    assert.equal(result.status, 200);
    return { code: pair.code, verifier, challenge, delivery, principal: result.body.data.principal,
      origin: base, confirmed: true };
  };
  const approve = (pair: Data, claim: Data, auth = { cookie }) => call(`pairings/${pair.id}/approve`,
    { code: pair.code, challenge: claim.challenge }, auth);
  const issue = async (delivery = "native", name = "Test device", auth = { cookie }) => {
    const pair = await create(auth);
    const bound = await claim(pair, delivery, name);
    assert.equal((await approve(pair, bound, auth)).status, 200);
    const result = await call("pairings/exchange", bound);
    assert.equal(result.status, 200);
    return { pair, bound, result, token: result.body.data.credential as string, id: result.body.data.id as string };
  };
  return { get base() { return base; }, get edge() { return edge; }, path, cookie, call, create, claim, approve, issue,
    // `null` starts the edge without the "primary" principal.
    async restart(main: string | null = "primary-fixture") {
      edge.closeAllConnections(); await new Promise<void>(resolve => edge.close(() => resolve()));
      edge = createEdgeServer({ ...config,
        clientToken: multiUser ? "" : main ?? "",
        principals: config.principals.flatMap(principal => principal.id !== "primary" ? [principal]
          : main === null ? [] : [{ ...principal, token: main }]),
      }, { ...options, authNow: () => now });
      ({ base } = await listenOnLoopback(edge));
    },
    advance(ms: number) { now += ms; },
    async close() { edge.closeAllConnections(); await new Promise<void>(resolve => edge.close(() => resolve())); rmSync(dir, { recursive: true }); },
  };
}

for (const fate of ["revoked", "expired", "revoked-during-observation"]) test(`the ${fate} device cannot dispatch its persisted queued outbox intentions`, async () => {
  let running = false;
  let pauseObservation = false;
  let observed = false;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const posts: string[] = [];
  const daemon = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      if (pauseObservation) { pauseObservation = false; observed = true; await pending; }
      return void res.end(JSON.stringify({ ok: true, data: { sessions: [{
      id: "fixture-session", status: running ? "running" : "stopped", agent: "codex", session_incarnation: "fixture-inc",
      provider_resume: { provider: "codex", session_id: "provider-fixture" },
      capabilities: ["agent-session.reply-delivery.idle-boundary.v1"], idle_ready_boundary: { token: crypto.randomUUID(), generation: "1" },
      }] } }));
    }
    if (req.method === "POST" && req.url === "/sessions/fixture-session/prompt/v2") {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw); posts.push(body.text);
      return void res.end(JSON.stringify({ ok: true, data: { submitted: true, session_incarnation: "fixture-inc", receipt: {
        request_id: body.request_id, session_id: "fixture-session", session_incarnation: "fixture-inc", outcome: "submitted", code: null, delivery_kind: "idle_boundary",
      } } }));
    }
    res.writeHead(404); res.end("{}");
  });
  const { base } = await listenOnLoopback(daemon);
  const f = await fixture(true, base, { outboxPollIntervalMs: 20 });
  const main = { authorization: "Bearer primary-fixture" };
  const path = "/api/sessions/fixture/fixture-session/outbox";
  const admit = async (id: string, text: string, token: string) => {
    const response = await fetch(`${f.base}${path}/${id}`, { method: "PUT", headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json", "x-console-expected-principal": "primary",
    }, body: JSON.stringify({ text, expected_session_incarnation: "fixture-inc" }) });
    assert.equal(response.status, 201);
  };
  try {
    const first = await f.issue(); const second = await f.issue();
    await admit("retired-device", "Must not dispatch", first.token);
    await admit("active-device", "Active device intention", second.token);
    await admit("main-intention", "Main intention", "primary-fixture");
    assert.deepEqual(posts, [], "stopped sessions keep all three intentions pending");
    if (fate === "revoked") {
      assert.equal((await f.call(`devices/${first.id}`, undefined, main, "DELETE")).status, 200);
      const response = await fetch(`${f.base}${path}?expected_session_incarnation=fixture-inc`, { headers: {
        ...main, "x-console-expected-principal": "primary",
      } });
      assert.equal((await response.json() as Data).data.items[0].state, "refused", "revocation immediately retires pending work");
    } else {
      if (fate === "revoked-during-observation") {
        running = true; pauseObservation = true;
        const deadline = Date.now() + 2000;
        while (!observed) {
          assert.ok(Date.now() < deadline, "dispatcher must start the controlled daemon observation");
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      }
      const db = new DatabaseSync(f.path);
      db.prepare(fate === "expired" ? "UPDATE device_credentials SET expires_at=0 WHERE id=?"
        : "UPDATE device_credentials SET revoked=0 WHERE id=?").run(first.id); db.close();
    }
    if (fate !== "revoked-during-observation") await f.restart();
    running = true; release();
    const deadline = Date.now() + 3000;
    while (!posts.includes("Main intention")) {
      assert.ok(Date.now() < deadline, "the dispatcher must progress to the healthy main intention");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(posts, ["Active device intention", "Main intention"], "pending work cannot inherit the main credential after device retirement");
    const response = await fetch(`${f.base}${path}?expected_session_incarnation=fixture-inc`, { headers: {
      ...main, "x-console-expected-principal": "primary",
    } });
    const snapshot = await response.json() as Data;
    assert.equal(snapshot.data.items[0].state, "refused");
    assert.equal(snapshot.data.items[0].error_code, "outbox-authorization-changed");
    const db = new DatabaseSync(f.path);
    try {
      const rows = JSON.stringify(db.prepare("SELECT * FROM outbox_items").all());
      assert.equal(rows.includes(first.token), false); assert.equal(rows.includes(second.token), false);
      assert.equal(rows.includes(first.id), true, "only public issuing-device identity is retained");
    } finally { db.close(); }
  } finally {
    release();
    await f.close(); daemon.closeAllConnections(); await new Promise<void>(resolve => daemon.close(() => resolve()));
  }
});

test("a refused outbox retry is bound to the retrying device rather than the original issuer", async () => {
  let running = false;
  const posts: string[] = [];
  const daemon = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") return void res.end(JSON.stringify({ ok: true, data: { sessions: [{
      id: "fixture-session", status: running ? "running" : "stopped", agent: "codex", session_incarnation: "fixture-inc",
      provider_resume: { provider: "codex", session_id: "provider-fixture" },
      capabilities: ["agent-session.reply-delivery.idle-boundary.v1"], idle_ready_boundary: { token: crypto.randomUUID(), generation: "1" },
    }] } }));
    if (req.method === "POST" && req.url === "/sessions/fixture-session/prompt/v2") {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw); posts.push(body.text);
      return void res.end(JSON.stringify({ ok: true, data: { submitted: true, session_incarnation: "fixture-inc", receipt: {
        request_id: body.request_id, session_id: "fixture-session", session_incarnation: "fixture-inc", outcome: "submitted", code: null, delivery_kind: "idle_boundary",
      } } }));
    }
    res.writeHead(404); res.end("{}");
  });
  const { base } = await listenOnLoopback(daemon);
  const f = await fixture(true, base, { outboxPollIntervalMs: 20 });
  const path = "/api/sessions/fixture/fixture-session/outbox";
  const headers = (token: string) => ({ authorization: `Bearer ${token}`, "content-type": "application/json",
    "x-console-expected-principal": "primary" });
  const admit = async (id: string, text: string, token: string) => {
    const response = await fetch(`${f.base}${path}/${id}`, { method: "PUT", headers: headers(token),
      body: JSON.stringify({ text, expected_session_incarnation: "fixture-inc" }) });
    assert.equal(response.status, 201);
  };
  const item = async () => {
    const response = await fetch(`${f.base}${path}/retry-intention?expected_session_incarnation=fixture-inc`,
      { headers: headers("primary-fixture") });
    assert.equal(response.status, 200);
    return (await response.json() as Data).data.item;
  };
  try {
    const original = await f.issue(); const retrying = await f.issue();
    await admit("retry-intention", "Retried intention", original.token);
    assert.equal((await f.call(`devices/${original.id}`, undefined, headers("primary-fixture"), "DELETE")).status, 200);
    const refused = await item();
    assert.equal(refused.state, "refused");
    assert.equal(refused.error_code, "outbox-authorization-changed");
    const response = await fetch(`${f.base}${path}/retry-intention`, { method: "PATCH", headers: headers(retrying.token),
      body: JSON.stringify({ operation: "retry_refused", base_revision: refused.revision, expected_session_incarnation: "fixture-inc" }) });
    assert.equal(response.status, 200);
    assert.equal((await item()).state, "queued", "a healthy device can explicitly retry a retired device's refusal");
    assert.deepEqual(posts, [], "retry waits while the session is stopped");
    assert.equal((await f.call(`devices/${retrying.id}`, undefined, headers("primary-fixture"), "DELETE")).status, 200);
    await admit("main-control", "Main control", "primary-fixture");
    await f.restart(); running = true;
    const deadline = Date.now() + 3000;
    while (!posts.includes("Main control")) {
      assert.ok(Date.now() < deadline, "dispatcher must progress to the healthy control after restart");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(posts, ["Main control"], "revocation prevents delivery of the retried intention");
    const retired = await item();
    assert.equal(retired.state, "refused");
    assert.equal(retired.error_code, "outbox-authorization-changed");
  } finally {
    await f.close(); daemon.closeAllConnections(); await new Promise<void>(resolve => daemon.close(() => resolve()));
  }
});

test("device read saturation cannot block main metadata reads or selective revocation", async () => {
  const f = await fixture();
  try {
    const first = await f.issue(); const second = await f.issue();
    let limited = false;
    for (let i = 0; i < 130; i++) {
      const status = (await f.call("devices", undefined, { authorization: `Bearer ${first.token}` })).status;
      if (status === 429) { limited = true; break; } assert.equal(status, 200);
    }
    assert.equal(limited, true, "device reads have a bounded independent budget");
    assert.equal((await f.call(`devices/${first.id}`, undefined, { authorization: "Bearer primary-fixture" }, "DELETE")).status, 200);
    assert.equal((await f.call("devices", undefined, { cookie: f.cookie })).status, 200);
    assert.equal((await f.call("devices", undefined, { authorization: `Bearer ${second.token}` })).status, 200);
  } finally { await f.close(); }
});

test("a known-code holder cannot spend the main credential management budget", async () => {
  const f = await fixture();
  let store: DeviceCredentialStore | undefined;
  try {
    const device = await f.issue();
    const pair = await f.create(); const bound = await f.claim(pair); await f.approve(pair, bound);
    store = new DeviceCredentialStore(f.path, () => "primary-fixture", () => true);
    // Different source addresses share the code-owner budget; no forwarding header is trusted.
    for (let i = 0; i < 130; i++) assert.throws(() => store!.exchange({ ...bound, verifier: "x".repeat(43) } as any),
      (error: any) => error.status === 400 && error.message === "Pairing unavailable.");
    assert.equal((await f.call(`devices/${device.id}`, undefined, { cookie: f.cookie }, "DELETE")).status, 200);
    assert.equal((await f.call("devices", undefined, { cookie: f.cookie })).status, 200);
  } finally { store?.close(); await f.close(); }
});

test("anonymous address bucket capacity reserves authenticated owner operations", async () => {
  const f = await fixture();
  try {
    const db = new DatabaseSync(f.path);
    try {
      db.exec("BEGIN");
      const insert = db.prepare("INSERT INTO device_pairing_limits(bucket,started,attempts) VALUES(?,?,1)");
      for (let i = 0; i < 10_000; i++) insert.run(credentialHash(`address:synthetic-${i}`), Date.now());
      db.exec("COMMIT");
    } finally { db.close(); }
    assert.equal((await f.call("devices", undefined, { cookie: f.cookie })).status, 200, "anonymous table saturation cannot deny the owner's first management request");
    assert.equal((await f.call("pairings/claim", {})).status, 429, "new anonymous address buckets remain bounded");
  } finally { await f.close(); }
});

for (const stage of ["claim", "exchange"]) test(`anonymous native pairing ${stage} accepts only the app shell without ambient authorization`, async () => {
  const f = await fixture();
  const refusedOrigins = ["null", "custom://tauri.localhost", "http://localhost",
    "https://sub.tauri.localhost", "https://untrustedtauri.localhost", "https://tauri.localhost.example.test",
    "https://tauri.localhost.", "https://foreign.example.test"];
  try {
    for (const origin of ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]) {
      const pair = await f.create();
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("hex");
      const body = { code: pair.code, challenge, name: "Native tablet", delivery: "native" };
      if (stage === "claim") {
        for (const headers of [...refusedOrigins.map(origin => ({ origin })), { origin, cookie: f.cookie },
          { origin, authorization: "Bearer primary-fixture" }, { origin, "sec-websocket-protocol": "ac-token.primary-fixture" },
          { origin, "sec-websocket-protocol": "" }]) {
          assert.equal((await f.call("pairings/claim", body, headers)).status, 403);
        }
        assert.equal((await f.call("pairings/claim", { ...body, delivery: "browser" }, { origin })).status, 403);
      }
      const claim = await f.call("pairings/claim", body, stage === "claim" ? { origin } : {});
      assert.equal(claim.status, 200, "the native transport may claim without a browser cookie");
      const exchange = { ...body, verifier, principal: claim.body.data.principal, origin: f.base, confirmed: true };
      assert.equal((await f.approve(pair, exchange)).status, 200);
      if (stage === "exchange") {
        for (const headers of [...refusedOrigins.map(origin => ({ origin })), { origin, cookie: f.cookie },
          { origin, authorization: "Bearer primary-fixture" }, { origin, "sec-websocket-protocol": "ac-token.primary-fixture" },
          { origin, "sec-websocket-protocol": "" }]) {
          assert.equal((await f.call("pairings/exchange", exchange, headers)).status, 403);
        }
        assert.equal((await f.call("pairings/exchange", { ...exchange, delivery: "browser" }, { origin })).status, 403);
      }
      const issued = await f.call("pairings/exchange", exchange, { origin });
      assert.equal(issued.status, 200, "refused requests leave the pairing available to its recipient");
      assert.equal(issued.response.headers.has("set-cookie"), false, "native exchange cannot install an ambient cookie");
      assert.equal(typeof issued.body.data.credential, "string");
      assert.equal((await f.call("status", undefined, { authorization: `Bearer ${issued.body.data.credential}`, origin })).body.authenticated, true);
    }
  } finally { await f.close(); }
});

test("native anonymous pairing does not exempt cookie login or main-only operations", async () => {
  const f = await fixture();
  try {
    const origin = "http://tauri.localhost";
    const auth = { cookie: f.cookie, origin };
    const pair = await f.create();
    const bound = await f.claim(pair);
    const { id } = await f.issue();
    for (const [route, body, method] of [
      ["login", { token: "primary-fixture" }, "POST"], ["logout", {}, "POST"],
      ["pairings", {}, "POST"], [`pairings/${pair.id}/approve`, { code: pair.code, challenge: bound.challenge }, "POST"],
      [`pairings/${pair.id}`, undefined, "DELETE"], [`devices/${id}/renew`, {}, "POST"],
      [`devices/${id}`, undefined, "DELETE"],
    ] as const) assert.equal((await f.call(route, body, auth, method)).status, 403, `${route} retains its cookie Origin gate`);
    assert.equal((await f.approve(pair, bound)).status, 200, "refused cross-origin operations do not cancel a pairing");
  } finally { await f.close(); }
});

test("response observation can cancel an unobserved request but waits for an active handler", async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const server = createServer((_req, res) => { release = () => res.end(); entered(); });
  const { base } = await listenOnLoopback(server);
  try {
    const absent = responseEnded(server, "/absent");
    const request = httpRequest(`${base}/absent`, { method: "PUT" });
    const rejected = new Promise<void>(resolve => request.on("error", () => resolve()));
    request.destroy(new Error("fixture failure"));
    await rejected;
    absent.cancelIfUnobserved();
    const outcome = await Promise.race([absent.settled.then(() => "settled"),
      new Promise(resolve => setTimeout(() => resolve("timed out"), 1000))]);
    assert.equal(outcome, "settled", "a request destroyed before writing must not hang cleanup");
    const active = responseEnded(server, "/active");
    const client = fetch(`${base}/active`);
    await started;
    active.cancelIfUnobserved();
    let settled = false;
    void active.settled.then(() => { settled = true; });
    await Promise.resolve();
    assert.equal(settled, false, "an observed handler must finish before cleanup");
    release();
    await active.settled;
    assert.equal((await client).status, 200);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

for (const target of ["layout", "extension"]) test(`revoking an authenticated slow-body request prevents ${target} side effects`, async () => {
  let effects = 0;
  const f = await fixture(true, undefined, { extensions: [{ id: "fixture", routes: [{ id: "write",
    pattern: "/api/ext/fixture/write", methods: ["PUT"], permission: "debug", async handle(ctx) {
      await ctx.readJsonBody(); effects++; ctx.sendJson(200, { ok: true });
    }, }] }] });
  const db = new DatabaseSync(f.path);
  let finish: (() => void) | undefined;
  let result: Promise<void> | undefined;
  let handled: ReturnType<typeof responseEnded> | undefined;
  const within = async (work: Promise<unknown>) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([work, new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("slow request cleanup timed out")), 5000);
      })]);
    } finally { if (timeout) clearTimeout(timeout); }
  };
  try {
    const { token, id } = await f.issue();
    const previous = (db.prepare("SELECT last_used FROM device_credentials WHERE id=?").get(id) as { last_used: number }).last_used;
    f.advance(1);
    const body = JSON.stringify({ order: ["fixture/session"], base_revision: 0 });
    const route = `/api/${target === "layout" ? "layout" : "ext/fixture/write"}`;
    handled = responseEnded(f.edge, route);
    result = new Promise<void>((resolve, reject) => {
      const req = httpRequest(`${f.base}${route}`, { method: "PUT", headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body),
      } }, res => { res.resume(); res.on("end", resolve); res.on("error", resolve); });
      req.on("error", error => { if ((error as NodeJS.ErrnoException).code === "ECONNRESET") resolve(); else reject(error); });
      req.write(body.slice(0, 1)); finish = () => req.end(body.slice(1));
    });
    // Attach a rejection handler immediately, including while revocation is pending.
    void result.catch(() => {});
    // last_used is a real authentication barrier, before the unfinished body can be parsed.
    const deadline = Date.now() + 2000;
    while ((db.prepare("SELECT last_used FROM device_credentials WHERE id=?").get(id) as { last_used: number }).last_used === previous) {
      assert.ok(Date.now() < deadline, "partial request must authenticate before revocation");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal((await f.call(`devices/${id}`, undefined, { cookie: f.cookie }, "DELETE")).status, 200);
    finish?.(); finish = undefined; await within(result); await within(handled.settled);
    assert.equal(effects, 0, "extension must not commit after its credential is revoked");
    const layout = new AccessStore(f.path);
    try { assert.equal(layout.readLayout("primary").revision, 0, "layout must not commit after revocation"); }
    finally { layout.close(); }
  } finally {
    finish?.();
    try {
      await within((async () => {
        await result?.catch(() => {});
        handled?.cancelIfUnobserved();
        await handled?.settled;
      })());
    } finally { db.close(); await f.close(); }
  }
});

test("extension authorization can fence a side effect after its own asynchronous work", async () => {
  let effects = 0;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(true, undefined, { extensions: [{ id: "fixture", routes: [{ id: "write",
    pattern: "/api/ext/fixture/write", methods: ["POST"], permission: "debug", async handle(ctx) {
      const body = await ctx.readJsonBody() as { defer: boolean };
      if (body.defer) { entered(); await pending; }
      ctx.assertAuthorized(); effects++; ctx.sendJson(200, { ok: true });
    }, }] }] });
  try {
    const { token, id } = await f.issue();
    const write = (defer: boolean) => fetch(`${f.base}/api/ext/fixture/write`, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ defer }) });
    assert.equal((await write(false)).status, 200, "valid credential may commit an extension effect");
    effects = 0;
    const response = write(true).catch(() => undefined);
    await started;
    assert.equal((await f.call(`devices/${id}`, undefined, { cookie: f.cookie }, "DELETE")).status, 200);
    release(); await response;
    assert.equal(effects, 0, "custom awaits must retain the original device identity");
  } finally { release(); await f.close(); }
});

for (const multiUser of [false, true]) test(`pairing binds explicit consent and one credential in ${multiUser ? "principal" : "single-token"} mode`, async () => {
  const f = await fixture(multiUser);
  try {
    // Cheapest real HTTP transport probe: both current authentication paths arrive as the same principal.
    const bearer = { authorization: "Bearer primary-fixture" };
    const cookieStatus = await f.call("status", undefined, { cookie: f.cookie });
    const bearerStatus = await f.call("status", undefined, bearer);
    assert.equal(cookieStatus.body.authenticated, true);
    assert.deepEqual(cookieStatus.body.principal, bearerStatus.body.principal);
    const pair = await f.create();
    const bound = await f.claim(pair);
    const pending = await f.call("pairings/exchange", bound);
    assert.equal(pending.status, 400);
    assert.equal((await f.approve(pair, bound)).status, 200);
    assert.equal((await f.call("pairings/exchange", { ...bound, confirmed: false })).status, 400);
    const results = await Promise.all([f.call("pairings/exchange", bound), f.call("pairings/exchange", bound)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
    const issued = results.find(r => r.status === 200)!.body.data;
    const deviceAuth = { authorization: `Bearer ${issued.credential}` };
    assert.equal((await f.call("status", undefined, deviceAuth)).body.authenticated, true);
    const devices = await f.call("devices", undefined, deviceAuth);
    assert.equal(devices.body.data.can_manage, false);
    assert.equal(devices.body.data.devices.length, 1);
    assert.equal(devices.body.data.devices[0].expires_at - devices.body.data.devices[0].created, 30 * DAY);
    assert.equal(JSON.stringify(devices.body).includes(issued.credential), false);
    assert.equal(JSON.stringify(devices.body).includes("hash"), false);
    assert.equal((await f.call("pairings/exchange", bound)).body.error.message, pending.body.error.message);
    assert.equal((await f.call(`devices/${issued.id}`, undefined, { cookie: f.cookie }, "DELETE")).status, 200);
    assert.equal((await f.call("status", undefined, deviceAuth)).body.authenticated, false);
  } finally { await f.close(); }
});

test("remembered browser survives restart beyond 12 hours and expires exactly at 30 days", async () => {
  const f = await fixture(true);
  try {
    const token = "primary-fixture";
    const login = await f.call("login", { token, rememberBrowser: true },
      { origin: f.base, "user-agent": "Mozilla/5.0 (Android) Chrome/123.0 Mobile Safari/537.36" });
    assert.equal(login.status, 200);
    assert.deepEqual(login.body, { ok: true });
    const cookie = cookieFrom(login.response);
    assert.equal(cookie.includes(token), false);
    const attributes = login.response.headers.get("set-cookie")!.split("; ").slice(1);
    for (const attribute of ["HttpOnly", "SameSite=Strict", "Path=/", `Max-Age=${90 * 86_400}`]) {
      assert.ok(attributes.includes(attribute), attribute);
    }
    const authenticated = async (cookie: string) => (await f.call("status", undefined, { cookie })).body.authenticated;
    f.advance(12 * 60 * 60 * 1000 - 1);
    assert.equal(await authenticated(f.cookie), true);
    f.advance(1);
    assert.equal(await authenticated(f.cookie), false);
    await f.restart();
    assert.equal(await authenticated(cookie), true, "remembered login must survive the ordinary session deadline");
    const { devices, can_manage } = (await f.call("devices", undefined, { cookie })).body.data;
    assert.equal(can_manage, false);
    assert.equal(devices.length, 1);
    assert.equal(devices[0].name, "Chrome on Android");
    assert.equal(devices[0].principal, "primary");
    assert.equal(devices[0].current, true);
    assert.equal(devices[0].expires_at - devices[0].created, 30 * DAY);
    f.advance(30 * DAY - DAY / 2 - 1);
    assert.equal(await authenticated(cookie), true);
    f.advance(1);
    assert.equal(await authenticated(cookie), false);
  } finally { await f.close(); }
});

test("remembered browsers can be revoked separately and end on logout or main token rotation", async () => {
  const f = await fixture();
  try {
    const remember = async () => cookieFrom((await f.call("login", { token: "primary-fixture", rememberBrowser: true })).response);
    const authenticated = async (cookie: string) => (await f.call("status", undefined, { cookie })).body.authenticated;
    const first = await remember();
    const second = await remember();
    const third = await remember();
    const list = await f.call("devices", undefined, { cookie: first });
    const current = list.body.data.devices.find((device: Data) => device.current);
    assert.equal((await f.call(`devices/${current.id}`, undefined, { cookie: f.cookie }, "DELETE")).status, 200);
    assert.equal(await authenticated(first), false);
    assert.equal(await authenticated(second), true);
    const logout = await f.call("logout", {}, { cookie: second });
    assert.equal(logout.status, 200);
    assert.match(logout.response.headers.get("set-cookie") ?? "", /Max-Age=0/);
    assert.equal(await authenticated(second), false, "replaying the cookie after logout fails");
    assert.equal(await authenticated(third), true);
    await f.restart("rotated-fixture");
    assert.equal(await authenticated(third), false);
  } finally { await f.close(); }
});

test("remembering a browser requires a same-origin main token login", async () => {
  const f = await fixture(true);
  try {
    const request = { token: "primary-fixture", rememberBrowser: true };
    const foreign = await f.call("login", request, { origin: "https://other.example" });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.response.headers.has("set-cookie"), false);
    const { token } = await f.issue();
    const device = await f.call("login", { token, rememberBrowser: true }, { cookie: f.cookie });
    assert.equal(device.status, 401);
    assert.equal(device.response.headers.has("set-cookie"), false);
    assert.equal((await f.call("devices", undefined, { cookie: f.cookie })).body.data.devices.length, 1);
  } finally { await f.close(); }
});

test("device identity cannot escape through login, mixed credentials, pairing management or renewal", async () => {
  const f = await fixture(true);
  try {
    const { token, id } = await f.issue();
    const bearer = { authorization: `Bearer ${token}` };
    const login = await f.call("login", { token });
    const cookie = cookieFrom(login.response);
    const pair = await f.create();
    const bound = await f.claim(pair);
    for (const auth of [bearer, { cookie }, { ...bearer, cookie: f.cookie }]) {
      assert.equal((await f.call("pairings", {}, auth)).status, 403);
      assert.equal((await f.approve(pair, bound, auth)).status, 403);
      assert.equal((await f.call(`pairings/${pair.id}`, undefined, auth, "DELETE")).status, 403);
      assert.equal((await f.call(`devices/${id}/renew`, {}, auth)).status, 403);
    }
    const other = { cookie: await loginCookie(f.base, "other-fixture") };
    assert.equal((await f.approve(pair, bound, other)).status, 404);
    assert.equal((await f.call(`devices/${id}/renew`, {}, other)).status, 404);
    assert.equal((await f.call(`devices/${id}`, undefined, { cookie: f.cookie }, "DELETE")).status, 200);
    assert.equal((await f.call("status", undefined, { cookie })).body.authenticated, false);
    assert.equal((await f.call(`devices/${id}/renew`, {}, { cookie: f.cookie })).status, 404);
  } finally { await f.close(); }
});

test("an owner can rename a device without changing credentials or other metadata", async () => {
  const f = await fixture();
  try {
    const { id, token } = await f.issue();
    await f.issue();
    const owner = { cookie: f.cookie, origin: f.base };
    const devices = async (auth = owner) => (await f.call("devices", undefined, auth)).body.data.devices as Data[];
    const before = await devices();

    const renamed = await f.call(`devices/${id}/rename`, { name: "  Example tablet  " }, owner);
    assert.equal(renamed.status, 200, "owner can rename a device");
    assert.equal(renamed.body.data.name, "Example tablet");
    assert.equal(renamed.response.headers.has("set-cookie"), false);
    assert.deepEqual(await devices(), before.map(device =>
      device.id === id ? { ...device, name: "Example tablet" } : device));

    await f.restart();
    const paired = { authorization: `Bearer ${token}` };
    const deviceList = (await f.call("devices", undefined, paired)).body.data;
    assert.equal(deviceList.can_manage, false);
    assert.equal(deviceList.devices.find((device: Data) => device.id === id)?.name, "Example tablet");
    assert.equal(deviceList.devices.find((device: Data) => device.id === id)?.current, true);
  } finally { await f.close(); }
});

test("rename preserves pairing names, returns stored text, and scopes writes to the authenticated owner", async () => {
  const f = await fixture(true);
  try {
    const longName = "a".repeat(80);
    const { id } = await f.issue("native", longName);
    const owner = { cookie: f.cookie, origin: f.base };
    const other = { cookie: await loginCookie(f.base, "other-fixture"), origin: f.base };
    const route = `devices/${id}/rename`;
    const unchanged = await f.call(route, { name: longName }, owner);
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.body.data.name, longName);
    for (const name of ["a".repeat(63), "a".repeat(64), "😀".repeat(64)]) {
      const result = await f.call(route, { name }, owner);
      assert.equal(result.status, 200);
      assert.equal(result.body.data.name, name);
    }
    assert.equal((await f.call(route, { name: "😀".repeat(65) }, owner)).status, 400);
    const replaced = await f.call(route, { name: " x\ud800 " }, owner);
    assert.equal(replaced.body.data.name, "x�");
    assert.equal((await f.call(route, { name: "stolen", principal: "primary" }, other)).status, 404);
    assert.equal((await f.call(route, { name: "owned", principal: "other" }, owner)).status, 200);
    assert.equal((await f.call(`devices/${id}`, undefined, owner, "DELETE")).status, 200);
    assert.equal((await f.call(route, { name: "revived" }, owner)).status, 404);
    const devices = (await f.call("devices", undefined, owner)).body.data.devices as Data[];
    assert.equal(devices.find(device => device.id === id)?.name, "owned");
  } finally { await f.close(); }
});

test("rename lookup hides foreign and revoked devices for every submitted name", async () => {
  const f = await fixture(true);
  try {
    const owner = { cookie: f.cookie, origin: f.base };
    const other = { cookie: await loginCookie(f.base, "other-fixture"), origin: f.base };
    const foreign = await f.issue("native", "Foreign device");
    const own = await f.issue("native", "Own device", other);
    const retired = await f.issue("native", "Retired device", other);
    assert.equal((await f.call(`devices/${retired.id}`, undefined, other, "DELETE")).status, 200);

    const missing = await f.call(`devices/${foreign.id}/rename`, { name: " " }, other);
    assert.equal(missing.status, 404);
    for (const [id, name] of [
      [foreign.id, "Foreign device"], [foreign.id, "Own device"],
      [retired.id, "Retired device"], [retired.id, "Changed device"],
    ]) {
      const result = await f.call(`devices/${id}/rename`, { name }, other);
      assert.equal(result.status, 404);
      assert.deepEqual(result.body, missing.body);
    }
    const unchanged = await f.call(`devices/${own.id}/rename`, { name: "Own device" }, other);
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.body.data.name, "Own device");
    assert.equal((await f.call(`devices/${foreign.id}/rename`, { name: "Foreign device" }, owner)).status, 200);
  } finally { await f.close(); }
});

test("device rename rejects invalid names and unauthorized writes", async () => {
  const f = await fixture(true);
  try {
    const { id, token } = await f.issue();
    const route = `devices/${id}/rename`;
    const owner = { cookie: f.cookie, origin: f.base };
    const before = (await f.call("devices", undefined, owner)).body.data;
    const name = { name: "Example tablet" };
    const deviceLogin = await f.call("login", { token });
    const pairedBearer = { authorization: `Bearer ${token}` };
    assert.equal((await f.call(route, name)).status, 401);
    assert.equal((await f.call(route, name, { ...owner, origin: "https://example.invalid" })).status, 403);
    for (const auth of [pairedBearer, { cookie: cookieFrom(deviceLogin.response) }, { ...owner, ...pairedBearer }]) {
      assert.equal((await f.call(route, name, auth)).status, 403, "a paired credential lacks rename authority");
    }
    const other = { cookie: await loginCookie(f.base, "other-fixture"), origin: f.base };
    assert.equal((await f.call(route, name, other)).status, 404);

    for (const invalid of ["    ", "a".repeat(65), "Example\u0085tablet", "\tExample tablet", 42]) {
      const result = await f.call(route, { name: invalid }, owner);
      assert.equal(result.status, 400);
      assert.match(result.body.error.message, /1.*64.*control characters/i);
    }
    assert.deepEqual((await f.call("devices", undefined, owner)).body.data, before);
  } finally { await f.close(); }
});

test("browser expiry is server-authoritative, explicit Renew is audited and cannot resurrect expiry", async () => {
  const f = await fixture();
  try {
    const { id, result } = await f.issue("browser");
    assert.equal(result.body.data.credential, undefined);
    const cookie = cookieFrom(result.response);
    assert.match(result.response.headers.get("set-cookie")!, /HttpOnly;|; HttpOnly/);
    f.advance(29 * DAY);
    assert.equal((await f.call("status", undefined, { cookie })).body.authenticated, true);
    // Main bearer remains independent of the original 12-hour cookie expiry.
    const main = { authorization: "Bearer primary-fixture" };
    assert.equal((await f.call(`devices/${id}/renew`, {}, main)).status, 200);
    f.advance(2 * DAY);
    assert.equal((await f.call("status", undefined, { cookie })).body.authenticated, true);
    const db = new DatabaseSync(f.path);
    const audit = db.prepare("SELECT * FROM device_credential_audit").all();
    assert.equal(audit.length, 1);
    assert.equal(JSON.stringify(audit).includes(cookie.split("=")[1]!), false);
    db.close();
    f.advance(28 * DAY);
    assert.equal((await f.call("status", undefined, { cookie })).body.authenticated, false);
    assert.equal((await f.call(`devices/${id}/renew`, {}, main)).status, 404);
  } finally { await f.close(); }
});

test("expired, cancelled and unknown codes fail uniformly; malformed secret-bearing errors never reach logs", async () => {
  const f = await fixture(true);
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(" ")); };
  try {
    const { token } = await f.issue();
    const pair = await f.create();
    const bound = await f.claim(pair);
    assert.equal((await f.approve(pair, bound)).status, 200);
    assert.equal((await f.call(`pairings/${pair.id}`, undefined, { cookie: f.cookie }, "DELETE")).status, 200);
    const revoked = await f.call("pairings/exchange", bound);
    const unknown = await f.call("pairings/exchange", { ...bound, code: "A".repeat(20) });
    assert.deepEqual(revoked.body, unknown.body);
    const expiredPair = await f.create();
    const expired = await f.claim(expiredPair);
    assert.equal((await f.approve(expiredPair, expired)).status, 200);
    f.advance(300_000);
    assert.deepEqual((await f.call("pairings/exchange", expired)).body, unknown.body);
    const response = await fetch(`${f.base}/api/auth/pairings/exchange`, { method: "POST",
      headers: { "content-type": "application/json" }, body: `{"code":"${pair.code}","verifier":"${bound.verifier}","credential":"${token}"` });
    const text = await response.text();
    const debug = await fetch(`${f.base}/api/debug/events`, { headers: { cookie: f.cookie } });
    assert.equal(debug.status, 200);
    const debugText = await debug.text();
    for (const secret of [pair.code, bound.verifier, token]) {
      assert.equal(text.includes(secret), false);
      assert.equal(logs.join(" ").includes(secret), false);
      assert.equal(debugText.includes(secret), false);
    }
    const db = new DatabaseSync(f.path);
    const rows = db.prepare("SELECT * FROM device_pairings").all();
    assert.equal(JSON.stringify(rows).includes(pair.code), false);
    assert.equal(JSON.stringify(rows).includes(bound.verifier), false);
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM device_credentials").all()).includes(token), false);
    db.close();
  } finally { console.error = original; await f.close(); }
});

test("claims are immutable, sources are live, and foreign origins cannot claim or approve", async () => {
  const f = await fixture(true);
  try {
    const pair = await f.create();
    const bound = await f.claim(pair);
    const changed = await f.call("pairings/claim", { code: pair.code, name: "Other device", delivery: "native",
      challenge: createHash("sha256").update("different").digest("hex") });
    assert.equal(changed.status, 400);
    assert.equal((await f.call("pairings/claim", { code: pair.code }, { origin: "https://foreign.example.test" })).status, 403);
    assert.equal((await f.approve(pair, bound, { cookie: f.cookie, origin: "https://foreign.example.test" })).status, 403);
    assert.equal((await f.approve(pair, bound)).status, 200);
    const wrong = await f.call("pairings/exchange", { ...bound, verifier: randomBytes(32).toString("base64url") });
    assert.equal(wrong.status, 400);
    const otherCookie = await loginCookie(f.base, "other-fixture");
    assert.equal((await f.call("pairings/exchange", bound, { cookie: otherCookie })).status, 400);
    assert.equal((await f.call("logout", {}, { cookie: f.cookie })).status, 200);
    assert.equal((await f.call("pairings/exchange", bound)).status, 400, "logout invalidates the source of an approved request");
  } finally { await f.close(); }
});

test("address budgets count failed attempts without distinguishing existing and unknown codes", async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 60; i++) assert.equal((await f.call("pairings/exchange", {
      code: "A".repeat(20), verifier: "x".repeat(43), principal: "legacy", challenge: "a".repeat(64),
      delivery: "native", origin: f.base, confirmed: true,
    })).status, 400);
    const limited = await f.call("pairings/claim", {});
    assert.equal(limited.status, 429);
    assert.equal(JSON.stringify(limited.body).includes("AAAAAAAA"), false);
    f.advance(60_000);
    assert.equal((await f.call("pairings/claim", {})).status, 400);
  } finally { await f.close(); }
});

test("concurrent revoke and Renew cannot resurrect a credential or write a failed renewal audit", async () => {
  const f = await fixture();
  try {
    const { token, id } = await f.issue();
    const main = { authorization: "Bearer primary-fixture" };
    const [renew, revoke] = await Promise.all([f.call(`devices/${id}/renew`, {}, main),
      f.call(`devices/${id}`, undefined, main, "DELETE")]);
    assert.equal(revoke.status, 200);
    assert.equal([200, 404].includes(renew.status), true);
    assert.equal((await f.call("status", undefined, { authorization: `Bearer ${token}` })).body.authenticated, false);
    assert.equal((await f.call(`devices/${id}/renew`, {}, main)).status, 404);
    const db = new DatabaseSync(f.path);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM device_credential_audit").get() as { n: number }).n,
      renew.status === 200 ? 1 : 0);
    db.close();
  } finally { await f.close(); }
});

for (const multiUser of [false, true]) test(`replacement retains device identity; main rotation invalidates it (${multiUser})`, async () => {
  const f = await fixture(multiUser);
  try {
    const { token, id, pair, bound } = await f.issue();
    const cookie = cookieFrom((await f.call("login", { token })).response);
    const db = new DatabaseSync(f.path);
    const stored = JSON.stringify(db.prepare("SELECT * FROM device_credentials").all());
    for (const secret of [token, pair.code, bound.verifier, "primary-fixture"]) assert.equal(stored.includes(secret), false);
    db.close();
    f.advance(1_000);
    await f.restart();
    assert.equal((await f.call("status", undefined, { cookie })).body.authenticated, true);
    const metadata = (await f.call("devices", undefined, { cookie })).body.data.devices[0];
    assert.equal(metadata.id, id);
    assert.equal(metadata.last_used > metadata.created, true);
    assert.equal(metadata.expires_at - metadata.created, 30 * DAY, "reads and restart never renew authorization");
    await f.restart("replacement-fixture");
    assert.equal((await f.call("status", undefined, { cookie })).body.authenticated, false);
    assert.equal((await f.call("status", undefined, { authorization: `Bearer ${token}` })).body.authenticated, false);
    assert.equal((await f.call("status", undefined, { authorization: "Bearer replacement-fixture" })).body.authenticated, true);
  } finally { await f.close(); }
});

for (const multiUser of [false, true]) test(`devices ended by a main token change are not listed as active (${multiUser})`, async () => {
  const f = await fixture(multiUser);
  try {
    await f.issue();
    await f.call("login", { token: "primary-fixture", rememberBrowser: true });
    const active = async (token: string) => (await f.call("devices", undefined, { authorization: `Bearer ${token}` }))
      .body.data.devices.filter((device: Data) => device.revoked === null).length;
    await f.restart();
    assert.equal(await active("primary-fixture"), 2, "a restart without a token change ends nothing");
    await f.restart("replacement-fixture");
    assert.equal(await active("replacement-fixture"), 0, "the list needs no request from the ended devices");
  } finally { await f.close(); }
});

for (const multiUser of [false, true]) test(`sign-ins ended by a main token change stay ended after a rollback (${multiUser})`, async () => {
  const f = await fixture(multiUser);
  try {
    const remember = async (token: string) =>
      ({ cookie: cookieFrom((await f.call("login", { token, rememberBrowser: true })).response) });
    const paired = { authorization: `Bearer ${(await f.issue()).token}` };
    const remembered = await remember("primary-fixture");
    const others: Record<string, string>[] = multiUser
      ? [await remember("other-fixture"), { cookie: await loginCookie(f.base, "other-fixture") }] : [];
    const statuses = (...auths: Record<string, string>[]) =>
      Promise.all(auths.map(async auth => (await f.call("devices", undefined, auth)).status));

    // None of the earlier sign-ins sends a request while the replacement token is configured.
    await f.restart("replacement-fixture");
    const replacement = await remember("replacement-fixture");
    await f.restart("replacement-fixture");
    assert.deepEqual(await statuses(replacement, ...others), [200, ...others.map(() => 200)]);

    await f.restart();
    const [pairedStatus, rememberedStatus, sessionStatus, replacementStatus] =
      await statuses(paired, remembered, { cookie: f.cookie }, replacement);
    assert.deepEqual({ pairedStatus, rememberedStatus, sessionStatus, replacementStatus },
      { pairedStatus: 401, rememberedStatus: 401, sessionStatus: 401, replacementStatus: 401 });
    assert.deepEqual(await statuses(...others), others.map(() => 200), "other principals keep their sign-ins");
  } finally { await f.close(); }
});

test("an approved pairing from before a main token change cannot issue a device after a rollback", async () => {
  const f = await fixture();
  let store: DeviceCredentialStore | undefined;
  try {
    // Created with a bearer, so no browser sign-in backs the pairing.
    const main = { authorization: "Bearer primary-fixture" } as any;
    const pair = await f.create(main);
    const claim = await f.claim(pair);
    assert.equal((await f.approve(pair, claim, main)).status, 200);
    await f.restart("replacement-fixture");
    await f.restart();
    // The claim is bound to the first port, so exchange it at the store instead of the new listener.
    store = new DeviceCredentialStore(f.path, () => "primary-fixture", () => true);
    assert.throws(() => store!.exchange(claim as any), { message: "Pairing unavailable." });
  } finally { store?.close(); await f.close(); }
});

test("sign-ins of a principal missing from the configuration work again only when the same token returns", async () => {
  const f = await fixture(true);
  try {
    const device = { authorization: `Bearer ${(await f.issue()).token}` };
    await f.restart(null);
    assert.equal((await f.call("devices", undefined, device)).status, 401);
    await f.restart();
    for (const auth of [device, { cookie: f.cookie }]) assert.equal((await f.call("devices", undefined, auth)).status, 200);
    await f.restart(null);
    await f.restart("replacement-fixture");
    await f.restart();
    for (const auth of [device, { cookie: f.cookie }])
      assert.equal((await f.call("devices", undefined, auth)).status, 401, "a different token on return ends them for good");
  } finally { await f.close(); }
});

test("the database alone cannot verify a main token, and losing the separate key ends sign-ins", async () => {
  const f = await fixture();
  try {
    const keyPath = `${f.path}.key`;
    const key = readFileSync(keyPath);
    assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    const db = new DatabaseSync(f.path);
    const stored = JSON.stringify(db.prepare("SELECT * FROM main_token_generations").all());
    db.close();
    for (const secret of ["primary-fixture", credentialHash("primary-fixture"), key.toString("hex"), key.toString("base64")])
      assert.equal(stored.includes(secret), false);
    rmSync(keyPath);
    await f.restart();
    assert.equal((await f.call("devices", undefined, { cookie: f.cookie })).status, 401);
  } finally { await f.close(); }
});

test("a damaged or unreadable main token key stops startup and ends nothing", async () => {
  const f = await fixture();
  try {
    const keyPath = `${f.path}.key`;
    const key = readFileSync(keyPath);
    writeFileSync(keyPath, key.subarray(1));
    await assert.rejects(f.restart(), /main token key file .* is damaged/);
    rmSync(keyPath);
    mkdirSync(keyPath); // Unreadable as a file for every user, including root.
    await assert.rejects(f.restart(), /main token key file .* cannot be read/);
    rmdirSync(keyPath);
    writeFileSync(keyPath, key);
    await f.restart();
    assert.equal((await f.call("devices", undefined, { cookie: f.cookie })).status, 200);
  } finally { await f.close(); }
});

for (const changed of [false, true]) test(`the first start on state from an earlier version records the ${changed ? "changed" : "same"} main token`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pairing-upgrade-"));
  const path = join(dir, "state.sqlite");
  const sessions = new SessionStore(path);
  const devices = new DeviceCredentialStore(path, () => "primary-fixture", () => true);
  const cookies = [sessions.create("legacy", "primary-fixture"), devices.issue("legacy", "Test device").credential];
  sessions.close(); devices.close();
  const read = async (token: string, unused = false) => {
    const edge = createEdgeServer(loadConfig({ AGENT_CONSOLE_STATE_DB: path, AGENT_CONSOLE_TOKEN: token }));
    try {
      const { base } = await listenOnLoopback(edge);
      const call = (headers: Record<string, string>) => fetch(`${base}/api/auth/devices`, { headers });
      const list = await (await call({ authorization: `Bearer ${token}` })).json() as Data;
      const statuses = [];
      if (!unused) for (const cookie of cookies) statuses.push((await call({ cookie: `ac_session=${cookie}` })).status);
      return { active: list.data.devices.filter((device: Data) => device.revoked === null).length, statuses };
    } finally { edge.closeAllConnections(); await new Promise<void>(resolve => edge.close(() => resolve())); }
  };
  try {
    if (changed) {
      assert.deepEqual(await read("replacement-fixture", true), { active: 1, statuses: [] },
        "the first start cannot know that the listed device is from an earlier token");
      assert.deepEqual(await read("primary-fixture"), { active: 0, statuses: [401, 401] });
    } else assert.deepEqual(await read("primary-fixture"), { active: 1, statuses: [200, 200] });
  } finally { rmSync(dir, { recursive: true }); }
});

test("pairing is unavailable in no-auth mode and TTL configuration is bounded", async () => {
  for (const value of ["0", "59", "601", "1.5", "not-a-number"])
    assert.throws(() => loadConfig({ AGENT_CONSOLE_NO_AUTH: "1", AGENT_CONSOLE_PAIRING_TTL_SECONDS: value }));
  const config = loadConfig({ AGENT_CONSOLE_NO_AUTH: "1", AGENT_CONSOLE_PAIRING_TTL_SECONDS: "60" });
  assert.equal(config.pairingTtlMs, 60_000);
  const edge = createEdgeServer(config);
  const { base } = await listenOnLoopback(edge);
  try {
    assert.equal((await (await fetch(`${base}/api/auth/status`)).json()).authenticated, true);
    for (const route of ["pairings", "devices"])
      assert.equal((await fetch(`${base}/api/auth/${route}`)).status, 404);
  } finally { edge.closeAllConnections(); await new Promise<void>(resolve => edge.close(() => resolve())); }
});

for (const multiUser of [false, true]) test(`selective revocation closes live SSE/WS and denies tickets, writes and image downloads (${multiUser})`, { timeout: 10_000 }, async () => {
  let writes = 0;
  let imageStarted: () => void = () => {};
  let releaseImage: () => void = () => {};
  const imageReady = new Promise<void>(resolve => { imageStarted = resolve; });
  const imageRelease = new Promise<void>(resolve => { releaseImage = resolve; });
  const daemon = createServer(async (req, res) => {
    if (req.url?.includes("/images/")) {
      imageStarted(); await imageRelease;
      res.writeHead(200, { "content-type": "image/png" }); res.end(Buffer.from([137, 80, 78, 71])); return;
    }
    if (req.method === "POST") writes++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data: req.url === "/sessions"
      ? { sessions: [{ id: "fixture-session", session_incarnation: "fixture-inc", agent: "codex", status: "running" }] }
      : {} }));
  });
  const upstreamSockets = new Set<import("node:net").Socket>();
  daemon.on("connection", socket => { upstreamSockets.add(socket); socket.once("close", () => upstreamSockets.delete(socket)); });
  daemon.on("upgrade", (req, socket) => {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  const address = await listenOnLoopback(daemon);
  const f = await fixture(multiUser, address.base);
  const clientSockets = new Set<import("node:net").Socket>();
  const upgrade = async (path: string, cookie?: string) => {
    let timedOut = false;
    const socket = connect(Number(new URL(f.base).port), "127.0.0.1");
    clientSockets.add(socket);
    const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
    socket.setTimeout(2500, () => { timedOut = true; socket.destroy(); });
    let bytes = "";
    const status = await new Promise<number>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("connect", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: ${new URL(f.base).host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n${cookie ? `Cookie: ${cookie}\r\n` : ""}\r\n`));
      socket.on("data", chunk => { bytes += chunk.toString(); if (bytes.includes("\r\n\r\n")) resolve(Number(bytes.split(" ")[1])); });
      socket.once("close", () => { if (!bytes) reject(new Error("upgrade closed without a response")); });
    });
    return { status, closed, timedOut: () => timedOut };
  };
  try {
    const first = await f.issue();
    const second = await f.issue();
    const auth = { authorization: `Bearer ${first.token}` };
    const login = await f.call("login", { token: first.token });
    const cookie = cookieFrom(login.response);
    const target = "/api/sessions/fixture/fixture-session";
    const ticketResponse = await fetch(`${f.base}${target}/attach-ticket`, { method: "POST", headers: auth });
    assert.equal(ticketResponse.status, 200);
    const ticket = (await ticketResponse.json() as Data).data.ticket;
    const active = await upgrade(`${target}/attach`, cookie);
    assert.equal(active.status, 101);
    const signal = AbortSignal.timeout(4000);
    const stream = await fetch(`${f.base}/api/resources/events?resources=sessions`, { headers: auth, signal });
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    assert.equal((await reader.read()).done, false);
    const image = fetch(`${f.base}/api/history/sessions/fixture/history/images/${"a".repeat(16)}.0.0.${"b".repeat(32)}`, { headers: auth })
      .then(async response => ({ status: response.status, body: await response.text() })).catch(() => null);
    await imageReady;
    const sent = await fetch(`${f.base}${target}/send`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    assert.equal(sent.status, 200);
    const before = writes;
    assert.equal((await f.call(`devices/${first.id}`, undefined, { cookie: f.cookie }, "DELETE")).status, 200);
    releaseImage();
    assert.notEqual((await image)?.status, 200, "revoked in-flight download cannot deliver bytes");
    await active.closed;
    assert.equal(active.timedOut(), false, "live WS closes due to revocation before its fixture timeout");
    try { while (!(await reader.read()).done) { /* drain already buffered pre-revocation frames */ } }
    catch { assert.equal(signal.aborted, false); }
    assert.equal((await upgrade(`${target}/attach?ticket=${ticket}`)).status, 401);
    assert.equal((await fetch(`${f.base}${target}/send`, { method: "POST", headers: auth })).status, 401);
    assert.equal(writes, before);
    assert.equal((await f.call("status", undefined, { authorization: `Bearer ${second.token}` })).body.authenticated, true);
    assert.equal((await f.call("status", undefined, { cookie: f.cookie })).body.authenticated, true);
  } finally {
    releaseImage();
    for (const socket of clientSockets) socket.destroy();
    await f.close();
    for (const socket of upstreamSockets) socket.destroy();
    await new Promise<void>(resolve => daemon.close(() => resolve()));
  }
});
