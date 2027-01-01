import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import { claimSessionOwner, importOwner } from "../scripts/import-owner.ts";
import { createEdgeServer } from "../src/server.ts";
import { clearedSession, listenOnLoopback, makeEdgeConfig } from "./support.ts";

const SERVICE_ORIGIN = { machine: "summit", service_id: "monitor.service", service_generation: "generation-1" };
const SERVICE_QUERY = { source_service_id: SERVICE_ORIGIN.service_id, source_service_generation: SERVICE_ORIGIN.service_generation };
const START_ONLY_ORIGIN = { ...SERVICE_ORIGIN, service_id: "starter.service" };

async function fixture(allowedMachines?: string[], machineNames = { source: "summit", destination: "cedar" }, bindDestination = true) {
  const sourceName = machineNames.source;
  const destinationName = machineNames.destination;
  const dir = mkdtempSync(join(tmpdir(), "relay-test-"));
  const db = join(dir, "access.sqlite");
  const state = { writes: 0, loseResponse: false, badReceipt: false, destinationMode: "advisory", destinationAvailable: true as boolean | undefined, destinationSupported: true, destinationStatus: "running" as unknown, destinationStartup: undefined as unknown, destinationContinuity: undefined as unknown, sourceExtra: [] as unknown[], sourceFields: {} as Record<string, unknown>, sourceSupported: true, sourceDown: false, beforeDestinationSnapshot: () => {}, destinationError: "", destinationErrorStatus: 409, destinationErrorDetails: undefined as unknown, destinationIncarnation: "dest-inc", sourceIncarnation: "src-inc", sourceResume: { provider: "codex", session_id: "source-provider" }, destinationResume: { provider: "codex", session_id: "destination-provider" }, seen: {} as Record<string, unknown>,
    beforeSourceSnapshot: () => {}, destinationRequests: 0,
    exclusionReply: null as null | { status: number; body: unknown } | "drop" | "timeout",
    destinationDown: false, wakeQueries: [] as Record<string, unknown>[], wakeReply: null as ((query: Record<string, unknown>) => { status: number; body: unknown } | "drop") | null };
  const source = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer source-operator");
    state.beforeSourceSnapshot();
    if (state.sourceDown) { req.socket.destroy(); return; }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data: { coordination: { remote_messaging_supported: state.sourceSupported }, sessions: [
      { id: "source", provider_resume: state.sourceResume, session_incarnation: state.sourceIncarnation, status: "running", coordination_mode: "advisory", coordination_available: true, ...state.sourceFields },
      { id: "unowned", session_incarnation: "unknown-inc", coordination_mode: "advisory", coordination_available: true },
      ...state.sourceExtra,
    ] } }));
  });
  const dest = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer dest-operator");
    res.setHeader("content-type", "application/json");
    state.destinationRequests++;
    if (state.destinationDown) { req.socket.destroy(); return; }
    if (req.url === "/sessions") {
      state.beforeDestinationSnapshot();
      res.end(JSON.stringify({ ok: true, data: { coordination: { remote_messaging_supported: state.destinationSupported }, sessions: [
        { id: "destination", provider_resume: state.destinationResume, provider_continuity: state.destinationContinuity, session_incarnation: state.destinationIncarnation, status: state.destinationStatus, startup: state.destinationStartup, coordination_mode: state.destinationMode, coordination_available: state.destinationAvailable },
        { id: "other-user", repo_name: "steward", session_incarnation: "other-inc", coordination_mode: "advisory", coordination_available: true },
      ] } }));
      return;
    }
    assert.equal(req.headers["x-agent-session-relay-token"], "dest-ingress");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.url === "/coordination/messages/exclude/v1") {
      state.seen = JSON.parse(Buffer.concat(chunks).toString());
      const reply = state.exclusionReply;
      if (reply === "timeout") return;
      if (reply === "drop") { req.socket.destroy(); return; }
      res.writeHead(reply?.status ?? 404);
      res.end(JSON.stringify(reply?.body));
      return;
    }
    if (state.wakeReply) {
      assert.equal(req.url, "/coordination/messages/wake-status/v1");
      const query = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      state.wakeQueries.push(query);
      const reply = state.wakeReply(query);
      if (reply === "drop") { req.socket.destroy(); return; }
      res.writeHead(reply.status);
      res.end(reply.body === null ? "" : JSON.stringify(reply.body));
      return;
    }
    assert.equal(req.url, "/coordination/messages/receive/v1");
    state.seen = JSON.parse(Buffer.concat(chunks).toString());
    if (state.destinationError) {
      res.writeHead(state.destinationErrorStatus);
      res.end(JSON.stringify({ ok: false, error: { code: state.destinationError, message: "private-upstream-error-sentinel", body: "private-response-sentinel", details: state.destinationErrorDetails } }));
      return;
    }
    state.writes++;
    if (state.loseResponse) { req.socket.destroy(); return; }
    res.end(JSON.stringify({ schema_version: "agent-session.remote-delivery.v1", message_id: state.badReceipt ? "wrong-id" : state.seen.message_id, state: "delivered", recipient: state.seen.to, persisted_at_epoch: Math.floor(Date.now() / 1000), private_body: "private-response-sentinel" }));
  });
  const srcAddr = await listenOnLoopback(source);
  const dstAddr = await listenOnLoopback(dest);
  const access = new AccessStore(db);
  access.claimSession({ principalId: "tess", machine: sourceName, sessionId: "source", incarnation: "src-inc", provider: "codex", providerSessionId: "source-provider", consoleRole: "coordinator" });
  access.claimSession({ principalId: "tess", machine: destinationName, sessionId: "destination", incarnation: "dest-inc",
    ...(bindDestination ? { provider: "codex", providerSessionId: "destination-provider" } : {}),
    dispatcher: { machine: sourceName, sessionId: "source" } });
  access.claimSession({ principalId: "dana", machine: destinationName, sessionId: "other-user", incarnation: "other-inc" });
  access.close();
  const config = makeEdgeConfig({
    openAccess: false, multiUser: true, accessDbPath: db,
    principals: [
      { id: "tess", token: "browser-tess", machines: allowedMachines ?? [sourceName, destinationName], permissions: ["debug"] },
      { id: "dana", token: "browser-dana", machines: [destinationName], permissions: [] },
    ],
    consoleStartServices: [
      { relay_machine: SERVICE_ORIGIN.machine, service_id: SERVICE_ORIGIN.service_id,
        service_generation: SERVICE_ORIGIN.service_generation, capabilities: ["message"], owners: ["tess"], machines: ["cedar"] },
      { relay_machine: START_ONLY_ORIGIN.machine, service_id: START_ONLY_ORIGIN.service_id,
        service_generation: START_ONLY_ORIGIN.service_generation, capabilities: ["console-start"], owners: ["tess"], machines: ["cedar"] },
    ],
    machines: [ { name: sourceName, url: srcAddr.base, token: "source-operator" }, { name: destinationName, url: dstAddr.base, token: "dest-operator" } ],
    ...{ coordinationRelays: [ { machine: sourceName, token: "source-relay", ingress_token: "source-ingress" }, { machine: destinationName, token: "dest-relay", ingress_token: "dest-ingress" } ] },
  });
  const edge = createEdgeServer(config);
  const { base } = await listenOnLoopback(edge);
  const now = Math.floor(Date.now() / 1000);
  const envelope = {
    schema_version: "agent-session.remote-message.v1", message_id: "7f502746-1a36-45b6-83aa-484f370e280a",
    from: { machine: sourceName, session_id: "source", session_incarnation: "src-inc" },
    to: { machine: destinationName, session_id: "destination", session_incarnation: "dest-inc" },
    body: "private-message-sentinel", body_sha256: createHash("sha256").update("private-message-sentinel").digest("hex"),
    created_at_epoch: now, expires_at_epoch: now + 3600, reply_depth: 0,
  };
  return { state, base, envelope, db, config, cleanup: async () => {
    await Promise.all([edge, source, dest].map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
    rmSync(dir, { recursive: true, force: true });
  } };
}
async function send(base: string, envelope: unknown, token = "source-relay") {
  const response = await fetch(`${base}/api/coordination/relay/v1`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(envelope) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test("daemon relay accepts native flat coordination availability with separate ingress auth and receipt", async () => {
  const f = await fixture();
  try {
    const result = await send(f.base, f.envelope);
    assert.equal(result.status, 200);
    assert.equal(result.body.state, "delivered");
    assert.equal(JSON.stringify(result.body).includes("private-response-sentinel"), false);
    assert.deepEqual(f.state.seen, f.envelope);
    assert.equal(f.state.writes, 1);
  } finally { await f.cleanup(); }
});

function readGrant(db: string, machine: string, sessionId: string) {
  const access = new AccessStore(db);
  try { return access.sessionGrant(machine, sessionId); }
  finally { access.close(); }
}
async function discover(f: Awaited<ReturnType<typeof fixture>>) {
  return fetch(`${f.base}/api/coordination/peers/v1?source_session_id=source&source_incarnation=${f.envelope.from.session_incarnation}`,
    { headers: { authorization: "Bearer source-relay" } });
}

async function discoverService(base: string, query: Record<string, string> = SERVICE_QUERY, token = "source-relay") {
  return fetch(`${base}/api/coordination/peers/v1?${new URLSearchParams(query)}`,
    { headers: { authorization: `Bearer ${token}` } });
}

test("peer discovery logs only the count of running sessions without ownership", async t => {
  const f = await fixture();
  const logged = t.mock.method(console, "warn", () => {});
  try {
    f.state.sourceExtra.push(
      { id: "unowned-running", session_incarnation: "orphan-inc", status: "running" },
      { id: "unowned-stopped", session_incarnation: "stopped-inc", status: "stopped" },
    );
    const response = await discover(f);
    assert.equal(response.status, 200);
    assert.deepEqual(logged.mock.calls.map(call => call.arguments), [
      [JSON.stringify({ code: "ownership-unknown", count: 1 })],
    ]);
  } finally { await f.cleanup(); }
});

test("admitted service peer discovery uses the admission's owner and machine scope", async () => {
  const f = await fixture();
  try {
    const response = await discoverService(f.base);
    assert.equal(response.status, 200);
    const body = await response.json() as { schema_version: string; peers: unknown[] };
    assert.equal(body.schema_version, "agent-session.remote-peers.v1");
    assert.deepEqual(body.peers, [
      { ...f.envelope.to, runtime_status: "running", messaging_supported: true, messaging_unavailable_reason: null },
    ]);
  } finally { await f.cleanup(); }
});

test("stale, unknown, and wrong-relay services are refused in discovery and delivery", async () => {
  const f = await fixture();
  try {
    for (const [from, token] of [
      [{ ...SERVICE_ORIGIN, service_generation: "generation-0" }, "source-relay"],
      [{ ...SERVICE_ORIGIN, service_id: "unknown.service" }, "source-relay"],
      [{ ...SERVICE_ORIGIN, machine: "cedar" }, "dest-relay"],
    ] as const) {
      const response = await discoverService(f.base, {
        source_service_id: from.service_id, source_service_generation: from.service_generation,
      }, token);
      assert.equal(response.status, 403);
      assert.equal((await response.json() as { error: { code: string } }).error.code, "coordination-unauthorized");
      const sent = await send(f.base, { ...f.envelope, schema_version: "agent-session.remote-service-message.v1", from }, token);
      assert.equal(sent.status, 403);
      assert.equal((sent.body.error as { code: string }).code, "coordination-unauthorized");
    }
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("a console-start-only service cannot discover peers or relay messages", async () => {
  const f = await fixture();
  try {
    const response = await discoverService(f.base, { ...SERVICE_QUERY, source_service_id: START_ONLY_ORIGIN.service_id });
    assert.equal(response.status, 403);
    assert.equal((await response.json() as { error: { code: string } }).error.code, "coordination-unauthorized");
    for (const fields of [
      { schema_version: "agent-session.remote-service-message.v1" },
      { schema_version: "agent-session.remote-service-message.v2", category: "progress" },
    ]) {
      const sent = await send(f.base, { ...f.envelope, ...fields, from: START_ONLY_ORIGIN, reply_to: null });
      assert.equal(sent.status, 403);
      assert.equal((sent.body.error as { code: string }).code, "coordination-unauthorized");
    }
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("service schemas preserve the origin through authenticated ingress and its delivery receipt", async () => {
  const f = await fixture();
  try {
    for (const fields of [
      { schema_version: "agent-session.remote-service-message.v1" },
      { schema_version: "agent-session.remote-service-message.v2", category: "progress" },
    ]) {
      const packet = { ...f.envelope, ...fields, from: SERVICE_ORIGIN, reply_to: null };
      const result = await send(f.base, packet);
      assert.equal(result.status, 200);
      assert.equal(result.body.state, "delivered");
      assert.deepEqual(result.body.recipient, packet.to);
      assert.deepEqual(f.state.seen, packet);
    }
    assert.equal(f.state.writes, 2);
  } finally { await f.cleanup(); }
});

test("service relay admission fences owner, machine, and identity type", async () => {
  const f = await fixture();
  try {
    const packet = { ...f.envelope, schema_version: "agent-session.remote-service-message.v1", from: SERVICE_ORIGIN };
    for (const to of [
      { ...packet.to, session_id: "other-user", session_incarnation: "other-inc" },
      f.envelope.from,
    ]) {
      const denied = await send(f.base, { ...packet, to });
      assert.equal(denied.status, 403);
      assert.equal((denied.body.error as { code: string }).code, "principal-forbidden");
    }
    const wrongRelay = await send(f.base, packet, "dest-relay");
    assert.equal(wrongRelay.status, 403);
    assert.equal((wrongRelay.body.error as { code: string }).code, "origin-forbidden");
    for (const invalid of [
      { ...packet, from: f.envelope.from },
      { ...packet, from: { ...SERVICE_ORIGIN, session_id: "source", session_incarnation: "src-inc" } },
      { ...packet, schema_version: f.envelope.schema_version },
    ]) assert.equal((await send(f.base, invalid)).status, 400);
    const mixed = await discoverService(f.base, { ...SERVICE_QUERY, source_session_id: "source", source_incarnation: "src-inc" });
    assert.equal(mixed.status, 400);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

for (const via of ["relay", "discovery"] as const) {
  for (const side of ["source", "destination"] as const) {
    test(`native resume reconciles ${side} ownership during ${via}`, async () => {
      const f = await fixture();
      try {
        const target = side === "source" ? f.envelope.from : f.envelope.to;
        const before = readGrant(f.db, target.machine, target.session_id)!;
        // A native resume changes only the daemon's incarnation; the edge has
        // received no maintenance action or browser session-list request.
        if (side === "source") f.state.sourceIncarnation = "native-next";
        else f.state.destinationIncarnation = "native-next";
        target.session_incarnation = "native-next";
        if (via === "relay") {
          assert.equal((await send(f.base, f.envelope)).status, 200);
          assert.equal(f.state.writes, 1);
        } else {
          const response = await discover(f);
          assert.equal(response.status, 200);
          const body = await response.json() as { peers: unknown[] };
          assert.ok(body.peers.some(peer => (peer as Record<string, unknown>).session_id === target.session_id
            && (peer as Record<string, unknown>).session_incarnation === "native-next"));
        }
        assert.deepEqual(readGrant(f.db, target.machine, target.session_id), { ...before, incarnation: "native-next" });
      } finally { await f.cleanup(); }
    });
  }
}

test("discovery repairs a stuck grant whose conversation predates its incarnation", async () => {
  const f = await fixture();
  try {
    const before = readGrant(f.db, "cedar", "destination")!;
    f.state.destinationIncarnation = "live-inc";
    f.state.destinationResume.session_id = "new-conversation";
    f.state.destinationContinuity = { schema_version: "agent-session.provider-continuity.v1", provider: "codex", links: [
      { kind: "clear", from_incarnation: "old-inc", to_incarnation: "old-inc", from_conversation: "destination-provider", to_conversation: "new-conversation", at_epoch: 1 },
      { kind: "resume", from_incarnation: "old-inc", to_incarnation: "dest-inc", from_conversation: "new-conversation", to_conversation: "new-conversation", at_epoch: 2 },
      { kind: "resume", from_incarnation: "dest-inc", to_incarnation: "live-inc", from_conversation: "new-conversation", to_conversation: "new-conversation", at_epoch: 3 },
    ] };
    const body = await (await discover(f)).json() as { peers: Array<{ session_id: string }> };
    assert.ok(body.peers.some(peer => peer.session_id === "destination"));
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), {
      ...before, incarnation: "live-inc", providerSessionId: "new-conversation",
    });
  } finally { await f.cleanup(); }
});

test("clear then restart with continuity restores discovery and delivery", async () => {
  const f = await fixture();
  try {
    const before = readGrant(f.db, "cedar", "destination")!;
    f.state.destinationIncarnation = "restarted-inc";
    f.state.destinationResume.session_id = "new-conversation";
    f.state.destinationContinuity = { schema_version: "agent-session.provider-continuity.v1", provider: "codex", links: [
      { kind: "clear", from_incarnation: "dest-inc", to_incarnation: "cleared-inc", from_conversation: "destination-provider", to_conversation: "new-conversation", at_epoch: 1 },
      { kind: "restart", from_incarnation: "cleared-inc", to_incarnation: "restarted-inc", from_conversation: "new-conversation", to_conversation: "new-conversation", at_epoch: 2 },
    ] };
    f.envelope.to.session_incarnation = "restarted-inc";
    const response = await discover(f);
    assert.equal(response.status, 200);
    const body = await response.json() as { peers: Array<{ session_id: string }> };
    assert.ok(body.peers.some(peer => peer.session_id === "destination"));
    assert.equal((await send(f.base, f.envelope)).status, 200);
    assert.equal(f.state.writes, 1);
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), { ...before, incarnation: "restarted-inc", providerSessionId: "new-conversation" });
  } finally { await f.cleanup(); }
});

for (const reason of ["missing", "provider", "live-provider", "start", "broken", "time", "unsafe-time", "blank-id", "long-id", "control-id", "length", "end", "stopped", "malformed", "kind", "array-kind", "object-kind"] as const) {
  test(`continuity refuses ${reason} evidence without failing discovery`, async () => {
    const f = await fixture();
    try {
      const before = readGrant(f.db, "cedar", "destination")!;
      f.state.destinationIncarnation = "restarted-inc";
      f.state.destinationResume.session_id = "new-conversation";
      f.envelope.to.session_incarnation = "restarted-inc";
      const links = [
        { kind: "clear", from_incarnation: "dest-inc", to_incarnation: "cleared-inc", from_conversation: "destination-provider", to_conversation: "new-conversation", at_epoch: 1 },
        { kind: "restart", from_incarnation: "cleared-inc", to_incarnation: "restarted-inc", from_conversation: "new-conversation", to_conversation: "new-conversation", at_epoch: 2 },
      ];
      if (reason === "live-provider") f.state.destinationResume.provider = "claude";
      if (reason === "start") links[0]!.from_conversation = "other";
      if (reason === "broken") links[1]!.from_incarnation = "other";
      if (reason === "time") links[1]!.at_epoch = 0;
      if (reason === "unsafe-time") links[1]!.at_epoch = Number.MAX_SAFE_INTEGER + 1;
      if (reason === "blank-id" || reason === "long-id" || reason === "control-id") {
        const invalid = reason === "blank-id" ? " " : reason === "long-id" ? "é".repeat(128) + "x" : "bad\nvalue";
        links[0]!.to_incarnation = invalid;
        links[1]!.from_incarnation = invalid;
      }
      if (reason === "length") links.push(...Array.from({ length: 15 }, () => ({ ...links[1]! })));
      if (reason === "end") links[1]!.to_incarnation = "other";
      if (reason === "kind") links[0]!.kind = "restart";
      if (reason === "array-kind") (links[1] as { kind: unknown }).kind = ["restart"];
      if (reason === "object-kind") (links[1] as { kind: unknown }).kind = { toString: null };
      if (reason === "stopped") f.state.destinationStatus = "stopped";
      f.state.destinationContinuity = reason === "missing" ? undefined : reason === "malformed" ? { links: "invalid" } :
        { schema_version: "agent-session.provider-continuity.v1", provider: reason === "provider" ? "claude" : "codex", links };
      const response = await discover(f);
      assert.equal(response.status, 200);
      const body = await response.json() as { peers: Array<{ session_id: string }>; excluded: unknown[] };
      assert.equal(body.peers.some(peer => peer.session_id === "destination"), false);
      assert.deepEqual(body.excluded, reason === "stopped" ? [] : [{ machine: "cedar", session_id: "destination", reason: "ownership-binding-stale" }]);
      assert.equal((await send(f.base, f.envelope)).status, 409);
      assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
    } finally { await f.cleanup(); }
  });
}

function clearDestination(f: Awaited<ReturnType<typeof fixture>>, clears: number, restartedAs?: string) {
  const session = clearedSession({ provider: "codex", incarnation: "dest-inc", first: "destination-provider", clears, ...(restartedAs ? { restartedAs } : {}) });
  f.state.destinationIncarnation = session.session_incarnation;
  f.state.destinationResume = session.provider_resume;
  f.state.destinationContinuity = session.provider_continuity;
  f.envelope.to.session_incarnation = session.session_incarnation;
  return session.provider_resume.session_id;
}

test("a grant observed between more than 16 clears survives the restart", async t => {
  const f = await fixture();
  const advance = t.mock.method(AccessStore.prototype, "advanceSessionContinuity");
  try {
    const before = readGrant(f.db, "cedar", "destination")!;
    const middle = clearDestination(f, 10);
    assert.equal((await discover(f)).status, 200);
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), { ...before, providerSessionId: middle });
    // The grant names the live conversation now, so later reads leave the store alone.
    assert.equal((await discover(f)).status, 200);
    assert.equal((await send(f.base, f.envelope)).status, 200);
    assert.equal(advance.mock.callCount(), 1);

    const live = clearDestination(f, 20, "restarted-inc");
    const body = await (await discover(f)).json() as { peers: Array<{ session_id: string }>; excluded: unknown[] };
    assert.ok(body.peers.some(peer => peer.session_id === "destination"));
    assert.deepEqual(body.excluded, []);
    f.envelope.message_id = "0d9c1c52-6a0e-4a55-9f0b-3c1f5d1f7c11";
    assert.equal((await send(f.base, f.envelope)).status, 200);
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), { ...before, incarnation: "restarted-inc", providerSessionId: live });
  } finally { await f.cleanup(); }
});

test("more than 16 unobserved clears before a restart stay refused with the repair command", async () => {
  const f = await fixture();
  try {
    const before = readGrant(f.db, "cedar", "destination");
    clearDestination(f, 17, "restarted-inc");
    const result = await send(f.base, f.envelope);
    assert.equal(result.status, 409);
    const error = result.body.error as { code: string; message: string };
    assert.equal(error.code, "session-incarnation-conflict");
    assert.match(error.message, /import-owner --repair-session/);
    assert.equal(f.state.writes, 0);
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
  } finally { await f.cleanup(); }
});

// The relay alone follows a clear, then a restart leaves the 16-link window.
async function relayAdvanceThenUnprovenRestart(f: Awaited<ReturnType<typeof fixture>>) {
  const advanced = clearDestination(f, 1);
  assert.equal((await discover(f)).status, 200);
  assert.equal(readGrant(f.db, "cedar", "destination")?.providerSessionId, advanced);
  const live = clearDestination(f, 20, "restarted-inc");
  const refused = await send(f.base, f.envelope);
  assert.equal(refused.status, 409);
  assert.match((refused.body.error as { message: string }).message, /import-owner --repair-session/);
  return { machine: "cedar", sessionId: "destination", expectedOldIncarnation: "dest-inc",
    expectedCurrentIncarnation: "restarted-inc", expectedCurrentProviderSessionId: live };
}

test("the repair named in the refusal recovers a grant only the relay advanced", async () => {
  const f = await fixture();
  try {
    const repair = await relayAdvanceThenUnprovenRestart(f);
    for (const checkOnly of [true, false]) {
      const outcome = await importOwner(f.config, "tess", { ...repair, checkOnly }).then(result => result.repairMode, (error: Error) => error.message);
      assert.equal(outcome, checkOnly ? "check" : "apply");
    }
    assert.equal((await send(f.base, f.envelope)).status, 200);
  } finally { await f.cleanup(); }
});

function holdByOtherOwner(f: Awaited<ReturnType<typeof fixture>>, held: "provider ownership" | "session grant", conversation: string) {
  const store = new AccessStore(f.db);
  if (held === "provider ownership") store.claimProvider("dana", "cedar", "codex", conversation);
  else store.claimSession({ principalId: "dana", machine: "cedar", sessionId: "other-user", incarnation: "other-inc", provider: "codex", providerSessionId: conversation });
  // The grant's own conversation is on record, as the owner's session list leaves it.
  store.claimProvider("tess", "cedar", "codex", "destination-provider");
  store.close();
}

for (const held of ["provider ownership", "session grant"] as const) {
  test(`a clear onto a conversation under another principal's ${held} keeps the grant`, async () => {
    const f = await fixture();
    try {
      holdByOtherOwner(f, held, "destination-provider-cleared-1");
      const before = readGrant(f.db, "cedar", "destination");
      clearDestination(f, 1);
      assert.equal(await ownerListsDestination(f), true);
      assert.equal((await send(f.base, f.envelope)).status, 200);
      assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);

      const live = clearDestination(f, 1, "restarted-inc");
      assert.equal((await send(f.base, f.envelope)).status, 409);
      assert.equal(await ownerListsDestination(f), false);
      await assert.rejects(importOwner(f.config, "tess", { machine: "cedar", sessionId: "destination", expectedOldIncarnation: "dest-inc",
        expectedCurrentIncarnation: "restarted-inc", expectedCurrentProviderSessionId: live }), /owned by another principal/);
      assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
    } finally { await f.cleanup(); }
  });
}

test("a later clear to a conversation nobody else holds lets a restart advance", async () => {
  const f = await fixture();
  try {
    holdByOtherOwner(f, "provider ownership", "destination-provider-cleared-1");
    const before = readGrant(f.db, "cedar", "destination")!;
    clearDestination(f, 1);
    assert.equal((await discover(f)).status, 200);
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
    const free = clearDestination(f, 2, "restarted-inc");
    assert.equal((await send(f.base, f.envelope)).status, 200);
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), { ...before, incarnation: "restarted-inc", providerSessionId: free });
  } finally { await f.cleanup(); }
});

// The snapshot's resume metadata with one part of what a continuity chain must match left out.
const INCOMPLETE_RESUME = {
  "no resume metadata": () => undefined,
  "no resume provider": ({ session_id }: { session_id: string }) => ({ session_id }),
  "no resume conversation": ({ provider }: { provider: string }) => ({ provider }),
};
function omitResume(f: Awaited<ReturnType<typeof fixture>>, shape: keyof typeof INCOMPLETE_RESUME) {
  (f.state as { destinationResume: unknown }).destinationResume = INCOMPLETE_RESUME[shape](f.state.destinationResume);
}
async function ownerListsDestination(f: Awaited<ReturnType<typeof fixture>>) {
  const response = await fetch(`${f.base}/api/sessions?machines=cedar`,
    { headers: { authorization: "Bearer browser-tess", "x-console-expected-principal": "tess" } });
  assert.equal(response.status, 200);
  const body = await response.json() as { data: { sessions: Array<{ id: string }> } };
  return body.data.sessions.some(session => session.id === "destination");
}

for (const shape of Object.keys(INCOMPLETE_RESUME) as Array<keyof typeof INCOMPLETE_RESUME>) {
  test(`a clear with ${shape} keeps the grant and the session usable`, async () => {
    const f = await fixture();
    try {
      const before = readGrant(f.db, "cedar", "destination");
      clearDestination(f, 1);
      omitResume(f, shape);
      assert.equal(await ownerListsDestination(f), true);
      assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
      const body = await (await discover(f)).json() as { peers: Array<{ session_id: string }> };
      assert.ok(body.peers.some(peer => peer.session_id === "destination"));
      assert.equal((await send(f.base, f.envelope)).status, 200);
      assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
    } finally { await f.cleanup(); }
  });

  test(`a restart with ${shape} stays refused`, async () => {
    const f = await fixture();
    try {
      const before = readGrant(f.db, "cedar", "destination");
      clearDestination(f, 1, "restarted-inc");
      omitResume(f, shape);
      const refused = await send(f.base, f.envelope);
      assert.equal(refused.status, 409);
      assert.equal((refused.body.error as { code: string }).code, "session-incarnation-conflict");
      const body = await (await discover(f)).json() as { peers: Array<{ session_id: string }> };
      assert.equal(body.peers.some(peer => peer.session_id === "destination"), false);
      assert.equal(await ownerListsDestination(f), false);
      assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
      assert.equal(f.state.writes, 0);
    } finally { await f.cleanup(); }
  });
}

for (const reason of ["missing", "start", "end", "provider"] as const) {
  test(`a clear with ${reason} evidence keeps the grant and the session usable`, async () => {
    const f = await fixture();
    try {
      const before = readGrant(f.db, "cedar", "destination");
      clearDestination(f, 1);
      const continuity = f.state.destinationContinuity as ReturnType<typeof clearedSession>["provider_continuity"];
      if (reason === "missing") f.state.destinationContinuity = undefined;
      if (reason === "start") continuity.links[0]!.from_conversation = "other-conversation";
      if (reason === "end") continuity.links[0]!.to_conversation = "other-conversation";
      if (reason === "provider") continuity.provider = "claude";
      const body = await (await discover(f)).json() as { peers: Array<{ session_id: string }> };
      assert.ok(body.peers.some(peer => peer.session_id === "destination"));
      assert.equal((await send(f.base, f.envelope)).status, 200);
      assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
    } finally { await f.cleanup(); }
  });
}

test("clear can retain the incarnation before a restart", async () => {
  const f = await fixture();
  try {
    f.state.destinationIncarnation = "restarted-inc";
    f.state.destinationResume.session_id = "new-conversation";
    f.envelope.to.session_incarnation = "restarted-inc";
    f.state.destinationContinuity = { schema_version: "agent-session.provider-continuity.v1", provider: "codex", links: [
      { kind: "restart", from_incarnation: "prior-inc", to_incarnation: "dest-inc", from_conversation: "destination-provider", to_conversation: "destination-provider", at_epoch: 0 },
      { kind: "clear", from_incarnation: "dest-inc", to_incarnation: "dest-inc", from_conversation: "destination-provider", to_conversation: "new-conversation", at_epoch: 1 },
      { kind: "restart", from_incarnation: "dest-inc", to_incarnation: "restarted-inc", from_conversation: "new-conversation", to_conversation: "new-conversation", at_epoch: 2 },
    ] };
    assert.equal((await send(f.base, f.envelope)).status, 200);
  } finally { await f.cleanup(); }
});

for (const reason of ["incarnation-return", "conversation-return", "stale-chain", "no-op"] as const) {
  test(`continuity refuses ${reason}`, async () => {
    const f = await fixture();
    try {
      const store = new AccessStore(f.db);
      assert.equal(store.advanceSessionContinuity("tess", "cedar", "destination", "dest-inc", "destination-provider", "middle-inc", "middle-conversation"), true);
      store.close();
      f.state.destinationIncarnation = reason === "incarnation-return" || reason === "stale-chain" ? "dest-inc" : "next-inc";
      f.state.destinationResume.session_id = reason === "conversation-return" || reason === "stale-chain" ? "destination-provider" : "next-conversation";
      f.envelope.to.session_incarnation = f.state.destinationIncarnation;
      const links = [
        { kind: "clear", from_incarnation: "dest-inc", to_incarnation: "dest-inc", from_conversation: "destination-provider", to_conversation: "middle-conversation", at_epoch: 1 },
        { kind: "restart", from_incarnation: "dest-inc", to_incarnation: "middle-inc", from_conversation: "middle-conversation", to_conversation: "middle-conversation", at_epoch: 2 },
      ];
      if (reason === "incarnation-return") {
        links.push({ kind: "clear", from_incarnation: "middle-inc", to_incarnation: "middle-inc", from_conversation: "middle-conversation", to_conversation: "next-conversation", at_epoch: 3 });
        links.push({ kind: "restart", from_incarnation: "middle-inc", to_incarnation: "dest-inc", from_conversation: "next-conversation", to_conversation: "next-conversation", at_epoch: 4 });
      } else if (reason === "conversation-return") {
        links.push({ kind: "clear", from_incarnation: "middle-inc", to_incarnation: "middle-inc", from_conversation: "middle-conversation", to_conversation: "destination-provider", at_epoch: 3 });
        links.push({ kind: "restart", from_incarnation: "middle-inc", to_incarnation: "next-inc", from_conversation: "destination-provider", to_conversation: "destination-provider", at_epoch: 4 });
      } else if (reason === "no-op") {
        links.push({ kind: "restart", from_incarnation: "middle-inc", to_incarnation: "middle-inc", from_conversation: "middle-conversation", to_conversation: "middle-conversation", at_epoch: 3 });
        links.push({ kind: "clear", from_incarnation: "middle-inc", to_incarnation: "middle-inc", from_conversation: "middle-conversation", to_conversation: "next-conversation", at_epoch: 4 });
        links.push({ kind: "restart", from_incarnation: "middle-inc", to_incarnation: "next-inc", from_conversation: "next-conversation", to_conversation: "next-conversation", at_epoch: 5 });
      }
      f.state.destinationContinuity = { schema_version: "agent-session.provider-continuity.v1", provider: "codex", links };
      const before = readGrant(f.db, "cedar", "destination");
      assert.equal((await send(f.base, f.envelope)).status, 409);
      assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
    } finally { await f.cleanup(); }
  });
}

test("a concurrent continuity advance refuses the losing delivery", async () => {
  const f = await fixture();
  const original = AccessStore.prototype.advanceSessionContinuity;
  try {
    f.state.destinationIncarnation = "next-inc";
    f.state.destinationResume.session_id = "next-conversation";
    f.state.destinationContinuity = { schema_version: "agent-session.provider-continuity.v1", provider: "codex", links: [
      { kind: "clear", from_incarnation: "dest-inc", to_incarnation: "next-inc", from_conversation: "destination-provider", to_conversation: "next-conversation", at_epoch: 1 },
    ] };
    f.envelope.to.session_incarnation = "next-inc";
    AccessStore.prototype.advanceSessionContinuity = function (...args) {
      const competitor = new AccessStore(f.db);
      try { assert.equal(original.call(competitor, args[0], args[1], args[2], args[3], args[4], "raced-inc", "raced-conversation"), true); }
      finally { competitor.close(); }
      return original.apply(this, args);
    };
    const result = await send(f.base, f.envelope);
    assert.equal(result.status, 409);
    assert.equal(f.state.writes, 0);
    assert.equal(readGrant(f.db, "cedar", "destination")?.incarnation, "raced-inc");
  } finally { AccessStore.prototype.advanceSessionContinuity = original; await f.cleanup(); }
});

test("continuity from another machine cannot advance a grant", async () => {
  const f = await fixture();
  try {
    const before = readGrant(f.db, "cedar", "destination");
    f.state.destinationStatus = "stopped";
    f.state.sourceExtra = [{ id: "destination", session_incarnation: "next-inc", status: "running", coordination_mode: "advisory", coordination_available: true,
      provider_resume: { provider: "codex", session_id: "next-conversation" },
      provider_continuity: { schema_version: "agent-session.provider-continuity.v1", provider: "codex", links: [
        { kind: "clear", from_incarnation: "dest-inc", to_incarnation: "next-inc", from_conversation: "destination-provider", to_conversation: "next-conversation", at_epoch: 1 },
      ] } }];
    const response = await discover(f);
    assert.equal(response.status, 200);
    const body = await response.json() as { peers: Array<{ machine: string; session_id: string }> };
    assert.equal(body.peers.some(peer => peer.machine === "summit" && peer.session_id === "destination"), false);
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
  } finally { await f.cleanup(); }
});

test("clear then restart reports a stale binding and explicit owner re-bind restores relay access", async () => {
  const f = await fixture();
  try {
    const before = readGrant(f.db, "cedar", "destination")!;
    f.state.destinationIncarnation = "restarted-inc";
    f.state.destinationResume.session_id = "new-private-provider-sentinel";
    f.envelope.to.session_incarnation = "restarted-inc";
    const response = await discover(f);
    assert.equal(response.status, 200);
    const body = await response.json() as { peers: Array<{ session_id: string }>; excluded: unknown[] };
    assert.equal(body.peers.some(peer => peer.session_id === "destination"), false);
    assert.deepEqual(body.excluded, [{ machine: "cedar", session_id: "destination", reason: "ownership-binding-stale" }]);
    assert.equal(JSON.stringify(body).includes("new-private-provider-sentinel"), false);
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
    assert.equal((await send(f.base, f.envelope)).status, 409);
    assert.equal(f.state.writes, 0);

    const scope = { machine: "cedar", sessionId: "destination", expectedIncarnation: "restarted-inc" };
    await assert.rejects(claimSessionOwner(f.config, "dana", scope), /session is already owned by another principal/);
    await assert.rejects(claimSessionOwner(f.config, "tess", { ...scope, expectedIncarnation: "wrong-inc" }), /daemon session runtime changed/);
    await claimSessionOwner(f.config, "tess", { ...scope, checkOnly: true });
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
    await claimSessionOwner(f.config, "tess", scope);
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), {
      ...before, incarnation: "restarted-inc", providerSessionId: "new-private-provider-sentinel",
    });
    const repaired = await (await discover(f)).json() as { peers: Array<{ session_id: string }>; excluded: unknown[] };
    assert.ok(repaired.peers.some(peer => peer.session_id === "destination"));
    assert.deepEqual(repaired.excluded, []);
    assert.equal((await send(f.base, f.envelope)).status, 200);
    assert.equal(f.state.writes, 1);
  } finally { await f.cleanup(); }
});

for (const reason of ["stopped", "unbound-grant"] as const) {
  test(`changed conversation stays silently excluded for a ${reason} recipient`, async () => {
    const f = await fixture(undefined, undefined, reason !== "unbound-grant");
    try {
      const before = readGrant(f.db, "cedar", "destination");
      f.state.destinationIncarnation = "restarted-inc";
      f.state.destinationResume.session_id = "different-conversation";
      if (reason === "stopped") f.state.destinationStatus = "stopped";
      const response = await discover(f);
      assert.equal(response.status, 200);
      const body = await response.json() as { peers: Array<{ session_id: string }>; excluded: unknown[] };
      assert.equal(body.peers.some(peer => peer.session_id === "destination"), false);
      assert.deepEqual(body.excluded, []);
      assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
      assert.equal(f.state.writes, 0);
    } finally { await f.cleanup(); }
  });
}

for (const reason of ["provider-session", "provider", "not-live", "unbound"] as const) {
  test(`native resume refuses unproven continuity: ${reason}`, async () => {
    const f = await fixture();
    try {
      const before = readGrant(f.db, "cedar", "destination")!;
      f.envelope.to.session_incarnation = "native-next";
      f.state.destinationIncarnation = "native-next";
      if (reason === "provider-session") f.state.destinationResume.session_id = "other-provider-session";
      if (reason === "provider") f.state.destinationResume.provider = "claude";
      if (reason === "not-live") f.state.destinationStatus = "stopped";
      if (reason === "unbound") f.state.destinationResume.session_id = "";
      const result = await send(f.base, f.envelope);
      assert.equal(result.status, 409);
      assert.equal((result.body.error as Record<string, unknown>).code, "session-incarnation-conflict");
      assert.match(String((result.body.error as Record<string, unknown>).message), /recover.*ownership.*import-owner --repair-session/i);
      assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
      assert.equal(f.state.writes, 0);
      const discovery = await discover(f);
      assert.equal(discovery.status, 200);
      const body = await discovery.json() as { peers: Array<{ session_id: string }>; excluded: unknown[] };
      assert.equal(body.peers.some(peer => peer.session_id === "destination"), false);
      assert.deepEqual(body.excluded, reason === "provider-session" || reason === "provider"
        ? [{ machine: "cedar", session_id: "destination", reason: "ownership-binding-stale" }] : []);
    } finally { await f.cleanup(); }
  });
}

test("native resume cannot carry a grant from a different machine", async () => {
  const f = await fixture();
  try {
    const before = readGrant(f.db, "cedar", "destination");
    f.envelope.to = { machine: "summit", session_id: "destination", session_incarnation: "native-next" };
    const result = await send(f.base, f.envelope);
    assert.equal(result.status, 403);
    assert.equal((result.body.error as Record<string, unknown>).code, "ownership-unknown");
    assert.match(String((result.body.error as Record<string, unknown>).message), /recover.*ownership.*import-owner --repair-session/i);
    assert.equal(readGrant(f.db, "summit", "destination"), undefined);
    assert.deepEqual(readGrant(f.db, "cedar", "destination"), before);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

function forwardedEnvelope(base: Awaited<ReturnType<typeof fixture>>["envelope"], count = 1) {
  const originalSender = { machine: "historical-host", session_id: "original", session_incarnation: "stopped-inc" };
  const participants = Array.from({ length: count + 1 }, (_, index) =>
    index === count ? base.to : index === count - 1 ? base.from
      : { machine: "historical-host", session_id: `hop-${index}`, session_incarnation: `old-${index}` });
  const originalId = "11111111-1111-4111-8111-111111111111";
  return { ...base, schema_version: "agent-session.remote-message.v2", category: "progress",
    forwarding: {
      attestation: "forwarder", original_message_id: originalId, original_sender: originalSender,
      original_recipient: participants[0], original_created_at_epoch: base.created_at_epoch - 10,
      original_expires_at_epoch: base.expires_at_epoch, body_sha256: base.body_sha256,
      hops: Array.from({ length: count }, (_, index) => ({
        source_message_id: index === 0 ? originalId : "22222222-2222-4222-8222-222222222222",
        source_revision: 1, forwarder: participants[index], recipient: participants[index + 1],
        forwarded_at_epoch: base.created_at_epoch - count + index + 1,
      })),
    },
  };
}

test("relay validates and preserves optional reply deadlines in both envelope versions", async () => {
  const f = await fixture();
  try {
    for (const base of [f.envelope, forwardedEnvelope(f.envelope)]) {
      assert.equal((await send(f.base, base)).status, 200);
      for (const offset of [1, 604800]) {
        const packet = { ...base, reply_by_epoch: base.created_at_epoch + offset };
        assert.equal((await send(f.base, packet)).status, 200);
        assert.deepEqual(f.state.seen, packet);
      }
      for (const deadline of [base.created_at_epoch, base.created_at_epoch + 604801, base.created_at_epoch + 1.5, -1, null, Number.MAX_SAFE_INTEGER + 1]) {
        assert.equal((await send(f.base, { ...base, reply_by_epoch: deadline })).status, 400);
      }
      assert.equal((await send(f.base, { ...base, reply_by_epoch: base.created_at_epoch + 1, unknown: true })).status, 400);
    }
  } finally { await f.cleanup(); }
});

test("v3 delivers a labeled message unchanged", async () => {
  const f = await fixture();
  try {
    const packet = { ...f.envelope, schema_version: "agent-session.remote-message.v3", expect_label: { key: "role", value: "reviewer" } };
    const result = await send(f.base, packet);
    assert.equal(result.status, 200);
    assert.equal(result.body.state, "delivered");
    assert.deepEqual(f.state.seen, packet);
  } finally { await f.cleanup(); }
});

test("v3 passes a destination label refusal unchanged", async () => {
  const f = await fixture();
  try {
    const packet = { ...f.envelope, schema_version: "agent-session.remote-message.v3", category: "progress", expect_label: { key: "role", value: "reviewer" } };
    f.state.destinationError = "send-label-mismatch";
    const result = await send(f.base, packet);
    assert.equal(result.status, 409);
    assert.equal((result.body.error as Record<string, unknown>).code, "send-label-mismatch");
    assert.deepEqual(f.state.seen, packet);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("v3 rejects malformed labels and derived messages before forwarding", async () => {
  const f = await fixture();
  try {
    const packet = { ...f.envelope, schema_version: "agent-session.remote-message.v3", expect_label: { key: "role", value: "reviewer" } };
    for (const label of [undefined, null, {}, { key: "Role", value: "x" }, { key: "a".repeat(65), value: "x" },
      { key: "role", value: "" }, { key: "role", value: "é".repeat(129) }, { key: "role", value: "bad\nvalue" },
      { key: "role", value: "x", extra: true }]) {
      const result = await send(f.base, { ...packet, expect_label: label });
      assert.equal(result.status, 400);
      assert.equal((result.body.error as Record<string, unknown>).code, "remote-message-invalid");
    }
    for (const invalid of [ { ...packet, reply_to: "parent" }, { ...forwardedEnvelope(f.envelope), ...packet, forwarding: forwardedEnvelope(f.envelope).forwarding },
      { ...packet, category: "invalid" }, { ...packet, unknown: true },
      { ...packet, schema_version: "agent-session.remote-message.v2" }, { ...packet, schema_version: "agent-session.remote-message.v1" } ]) {
      assert.equal((await send(f.base, invalid)).status, 400);
    }
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("v2 relays every category and bounded forwarding provenance unchanged with historical origins", async () => {
  const f = await fixture();
  try {
    for (const category of ["uncategorized", "progress", "handoff", "blocker", "decision", "report"]) {
      const packet = { ...f.envelope, schema_version: "agent-session.remote-message.v2", category };
      assert.equal((await send(f.base, packet)).status, 200);
      assert.deepEqual(f.state.seen, packet);
    }
    for (const count of [1, 8]) {
      const packet = forwardedEnvelope(f.envelope, count);
      assert.equal((await send(f.base, packet)).status, 200);
      assert.deepEqual(f.state.seen, packet);
      const { category: _category, ...uncategorized } = packet;
      assert.equal((await send(f.base, uncategorized)).status, 200);
      assert.deepEqual(f.state.seen, uncategorized);
    }
    assert.equal(f.state.writes, 10);
  } finally { await f.cleanup(); }
});

test("v2 preserves historical service origin without admitting direct service or hybrid origins", async () => {
  const f = await fixture();
  try {
    const packet = forwardedEnvelope(f.envelope);
    const original_sender = { machine: "historical-host", service_id: "monitor.service", service_generation: "generation-1" };
    const service = { ...packet, forwarding: { ...packet.forwarding, original_sender } };
    assert.equal((await send(f.base, service)).status, 200);
    assert.deepEqual(f.state.seen, service);
    for (const origin of [
      { ...original_sender, service_id: "x".repeat(129) }, { ...original_sender, service_generation: "" },
      { ...original_sender, service_generation: "x".repeat(129) }, { ...original_sender, service_id: "bad:service" },
      { ...original_sender, service_generation: "é" }, { ...original_sender, machine: "" },
      { ...original_sender, session_id: "hybrid", session_incarnation: "hybrid-inc" },
      { ...original_sender, service_generation: 1 }, { ...original_sender, unknown: true },
    ]) assert.equal((await send(f.base, { ...service, forwarding: { ...service.forwarding, original_sender: origin } })).status, 400);
    assert.equal((await send(f.base, { ...service, from: original_sender })).status, 400);
    assert.equal(f.state.writes, 1);
  } finally { await f.cleanup(); }
});

test("v2 rejects invalid extensions and v1 keeps its exact field contract before writes", async () => {
  const f = await fixture();
  try {
    const v2 = { ...f.envelope, schema_version: "agent-session.remote-message.v2", category: "progress" };
    for (const packet of [
      { ...v2, category: undefined }, { ...v2, category: null, forwarding: null },
      { ...v2, category: "unknown" }, { ...v2, category: "x".repeat(128 * 1024) },
      { ...v2, category: 1 }, { ...v2, unknown: true }, { ...v2, forwarding: [] },
      { ...v2, from: { ...v2.from, service_id: "hybrid" } },
      { ...v2, schema_version: "agent-session.remote-service-message.v2" },
      { ...v2, schema_version: "agent-session.remote-message.v3" },
      { ...f.envelope, category: "progress" }, { ...f.envelope, forwarding: null },
      { ...v2, body: "x".repeat(16 * 1024 + 1) },
    ]) assert.equal((await send(f.base, packet)).status, 400);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("v2 rejects spoofed forwarding chains, loops, expanded expiry and malformed bounded metadata", async () => {
  const f = await fixture();
  try {
    const packet = forwardedEnvelope(f.envelope);
    const root = packet.forwarding;
    const hop = root.hops[0]!;
    const invalidRoots: unknown[] = [
      { ...root, attestation: "authenticated" }, { ...root, unknown: true },
      { ...root, original_message_id: "not-a-uuid" },
      { ...root, original_sender: { ...root.original_sender, machine: "x".repeat(129) } },
      { ...root, original_sender: { ...root.original_sender, extra: true } },
      { ...root, original_recipient: { ...root.original_recipient, session_incarnation: "spoof" } },
      { ...root, original_created_at_epoch: -1 },
      { ...root, original_created_at_epoch: packet.created_at_epoch + 120 },
      { ...root, original_expires_at_epoch: root.original_created_at_epoch + 7 * 24 * 3600 + 1 },
      { ...root, original_expires_at_epoch: packet.expires_at_epoch - 1 },
      { ...root, body_sha256: "0".repeat(64) }, { ...root, hops: [] },
      forwardedEnvelope(f.envelope, 9).forwarding,
      ...[
        { ...hop, source_message_id: "33333333-3333-4333-8333-333333333333" },
        { ...hop, source_revision: 0 }, { ...hop, source_revision: 1.5 },
        { ...hop, source_revision: Number.MAX_SAFE_INTEGER + 1 },
        { ...hop, forwarder: { ...hop.forwarder, session_incarnation: "spoof" } },
        { ...hop, recipient: { ...hop.recipient, session_incarnation: "spoof" } },
        { ...hop, forwarded_at_epoch: root.original_created_at_epoch - 1 },
        { ...hop, forwarded_at_epoch: packet.created_at_epoch + 120 },
        { ...hop, unknown: true },
      ].map(value => ({ ...root, hops: [value] })),
    ];
    for (const key of Object.keys(root)) {
      const incomplete = { ...root } as Record<string, unknown>;
      delete incomplete[key];
      invalidRoots.push(incomplete);
    }
    for (const forwarding of invalidRoots) {
      assert.equal((await send(f.base, { ...packet, forwarding })).status, 400, JSON.stringify(forwarding));
    }
    const multi = forwardedEnvelope(f.envelope, 2);
    assert.equal((await send(f.base, { ...multi, forwarding: { ...multi.forwarding, hops: [
      multi.forwarding.hops[0], { ...multi.forwarding.hops[1], forwarder: multi.forwarding.original_recipient },
    ] } })).status, 400);
    assert.equal((await send(f.base, { ...multi, forwarding: { ...multi.forwarding, hops: [
      { ...multi.forwarding.hops[0], forwarded_at_epoch: packet.created_at_epoch + 1 }, multi.forwarding.hops[1],
    ] } })).status, 400);
    for (const original_sender of [packet.to, { ...packet.to, session_incarnation: "prior-incarnation" }]) {
      assert.equal((await send(f.base, { ...packet, forwarding: { ...root, original_sender } })).status, 400);
    }
    const self = { ...packet, to: packet.from, forwarding: { ...root, hops: [{ ...hop, recipient: packet.from }] } };
    assert.equal((await send(f.base, self)).status, 400);
    const spoofedMachine = { ...packet, from: { ...packet.from, machine: "cedar" }, forwarding: {
      ...root, original_recipient: { ...packet.from, machine: "cedar" },
      hops: [{ ...hop, forwarder: { ...packet.from, machine: "cedar" } }],
    } };
    assert.equal((await send(f.base, spoofedMachine)).status, 403);
    assert.equal((await send(f.base, { ...packet, to: { ...packet.to, session_id: "other-user", session_incarnation: "other-inc" },
      forwarding: { ...root, hops: [{ ...hop, recipient: { ...packet.to, session_id: "other-user", session_incarnation: "other-inc" } }] },
    })).status, 403);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

// The received copy is carried locally by the preceding forwarding controller;
// the resumed recipient then appends a fresh final hop to the wire chain.
function transferredEnvelope(base: Awaited<ReturnType<typeof fixture>>["envelope"], counts = [1]) {
  const packet = forwardedEnvelope(base, counts.length + 1);
  const root = packet.forwarding;
  root.original_recipient.machine = base.from.machine;
  const hops = root.hops.map((hop, index) => {
    hop.forwarder.machine = base.from.machine;
    if (index === counts.length) return { ...hop, recipient_transfers: [] };
    const finalRecipient = { ...hop.recipient, machine: base.from.machine };
    const recipient = { ...finalRecipient, session_incarnation: `before-${index}` };
    let from = recipient;
    const recipient_transfers = Array.from({ length: counts[index]! }, (_, transferIndex) => {
      const to = { ...finalRecipient, session_incarnation: transferIndex === counts[index]! - 1
        ? finalRecipient.session_incarnation : `carry-${index}-${transferIndex}` };
      const transfer = { message_id: root.hops[index + 1]!.source_message_id, from, to,
        controller: { ...hop.forwarder }, source_revision: transferIndex + 1,
        transferred_at_epoch: hop.forwarded_at_epoch };
      from = to;
      return transfer;
    });
    root.hops[index + 1]!.source_revision = counts[index]! + 1;
    return { ...hop, recipient, recipient_transfers };
  });
  return { ...packet, forwarding: { ...root, hops } };
}

test("v2 preserves authorized historical recipient carries and the authenticated source clock unchanged", async () => {
  const f = await fixture();
  try {
    for (const counts of [[1], [8], [4, 4]]) {
      const packet = transferredEnvelope(f.envelope, counts);
      // A delayed ingress must not replace the source/root creation epoch.
      packet.forwarding.original_created_at_epoch = f.envelope.created_at_epoch - 3600;
      assert.equal((await send(f.base, packet)).status, 200);
      assert.deepEqual(f.state.seen, packet);
    }
    const packet = forwardedEnvelope(f.envelope);
    const empty = { ...packet, forwarding: { ...packet.forwarding,
      hops: packet.forwarding.hops.map(hop => ({ ...hop, recipient_transfers: [] })) } };
    assert.equal((await send(f.base, empty)).status, 200);
    assert.deepEqual(f.state.seen, empty);
    const service = { ...packet, forwarding: { ...packet.forwarding, original_sender: {
      machine: "user@historical-host", service_id: "monitor.service", service_generation: "generation-1",
    } } };
    assert.equal((await send(f.base, service)).status, 200);
    assert.deepEqual(f.state.seen, service);
    assert.equal(f.state.writes, 5);
  } finally { await f.cleanup(); }
});

test("v2 rejects malformed, spoofed, discontinuous and globally oversized recipient transfers", async () => {
  const f = await fixture();
  try {
    const packet = transferredEnvelope(f.envelope, [2]);
    const root = packet.forwarding;
    const hop = root.hops[0]!;
    const transfer = hop.recipient_transfers[0]!;
    const other = hop.recipient_transfers[1]!;
    const invalidTransfers: unknown[] = [null, [],
      { ...transfer, message_id: "not-a-uuid" }, { ...transfer, unknown: true },
      { ...transfer, from: { ...transfer.from, session_incarnation: "spoof" } },
      { ...transfer, to: { ...transfer.to, session_id: "different" } },
      { ...transfer, to: { ...transfer.to, machine: "remote-host" } },
      { ...transfer, to: transfer.from },
      { ...transfer, controller: { ...transfer.controller, session_incarnation: "spoof" } },
      { ...transfer, from: { ...transfer.from, unknown: true } },
      { ...transfer, to: { ...transfer.to, session_incarnation: "" } },
      { ...transfer, controller: { ...transfer.controller, machine: "x".repeat(129) } },
      ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", null].map(source_revision => ({ ...transfer, source_revision })),
      ...[hop.forwarded_at_epoch - 1, f.envelope.created_at_epoch + 120,
        Number.MAX_SAFE_INTEGER + 1, 1.5, "1", null].map(transferred_at_epoch => ({ ...transfer, transferred_at_epoch })),
    ];
    for (const key of Object.keys(transfer)) {
      const incomplete = { ...transfer } as Record<string, unknown>;
      delete incomplete[key];
      invalidTransfers.push(incomplete);
    }
    const invalidRoots: unknown[] = invalidTransfers.map(value => ({ ...root,
      hops: [{ ...hop, recipient_transfers: [value, other] }, root.hops[1]] }));
    for (const recipient_transfers of [null, {}, "transfers"])
      invalidRoots.push({ ...root, hops: [{ ...hop, recipient_transfers }, root.hops[1]] });
    for (const value of [
      { ...other, message_id: "33333333-3333-4333-8333-333333333333" },
      { ...other, source_revision: transfer.source_revision },
      { ...other, source_revision: transfer.source_revision - 1 },
      { ...other, from: transfer.from },
      { ...other, transferred_at_epoch: transfer.transferred_at_epoch - 1 },
    ]) invalidRoots.push({ ...root, hops: [{ ...hop, recipient_transfers: [transfer, value] }, root.hops[1]] });
    for (const next of [
      { ...root.hops[1], source_message_id: "33333333-3333-4333-8333-333333333333" },
      { ...root.hops[1], source_revision: other.source_revision },
      { ...root.hops[1], forwarder: hop.recipient },
      { ...root.hops[1], forwarded_at_epoch: hop.forwarded_at_epoch - 1 },
      // The final hop cannot claim a local carry, even when structurally valid.
      { ...root.hops[1], recipient_transfers: [{ ...transfer, from: packet.to,
        to: { ...packet.to, session_incarnation: "replacement" }, controller: packet.from,
        transferred_at_epoch: packet.created_at_epoch }] },
    ]) invalidRoots.push({ ...root, hops: [hop, next] });
    // Structurally continuous remote controller guidance cannot authorize carry.
    const remoteController = { ...hop.forwarder, machine: "remote-host" };
    invalidRoots.push({ ...root, original_recipient: remoteController, hops: [{ ...hop,
      forwarder: remoteController, recipient_transfers: hop.recipient_transfers.map(t => ({ ...t, controller: remoteController })),
    }, root.hops[1]] });
    invalidRoots.push(transferredEnvelope(f.envelope, [9]).forwarding,
      transferredEnvelope(f.envelope, [5, 4]).forwarding);
    // Carry history does not bypass participant loop detection across incarnations.
    invalidRoots.push({ ...root, hops: [hop, { ...root.hops[1], recipient: { ...root.original_recipient, session_incarnation: "new" } }] });
    for (const forwarding of invalidRoots)
      assert.equal((await send(f.base, { ...packet, forwarding })).status, 400, JSON.stringify(forwarding));
    // This otherwise-continuous same-machine terminal claim must fail on the
    // ingress rule itself, before live ownership checks could reject its target.
    const localTarget = { ...packet.to, machine: packet.from.machine };
    const terminal = { ...packet, to: localTarget, forwarding: { ...root, hops: [hop, {
      ...root.hops[1], recipient: localTarget, recipient_transfers: [{ ...transfer,
        from: localTarget, to: { ...localTarget, session_incarnation: "replacement" },
        controller: packet.from, transferred_at_epoch: packet.created_at_epoch,
      }],
    }] } };
    assert.equal((await send(f.base, terminal)).status, 400);
    for (const schema_version of ["agent-session.remote-message.v1", "agent-session.remote-message.v2"]) {
      assert.equal((await send(f.base, { ...packet, schema_version, remote_created_at_epoch: packet.created_at_epoch })).status, 400);
    }
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

// The federation contract accepts a resume-carry controller equal to the hop's
// forwarder or to the carry's own from address; the daemon writes the second
// form when the recipient session resumed before it forwarded the message.
test("v2 accepts resume-carry controllers written as the transfer's from address", async () => {
  const f = await fixture();
  try {
    // One resume carry reaches the target daemon unchanged.
    const single = transferredEnvelope(f.envelope, [1]);
    const transfer = single.forwarding.hops[0].recipient_transfers[0];
    const carried = { ...single, forwarding: { ...single.forwarding, hops: [
      { ...single.forwarding.hops[0], recipient_transfers: [{ ...transfer, controller: { ...transfer.from } }] },
      single.forwarding.hops[1],
    ] } };
    assert.equal((await send(f.base, carried)).status, 200);
    assert.deepEqual(f.state.seen, carried);
    // Repeated carries and both forms mixed on one hop pass up to the limit.
    for (const counts of [[8], [4, 4]]) {
      const mixed = transferredEnvelope(f.envelope, counts);
      mixed.forwarding.hops.forEach((hop, index) => {
        if (!hop.recipient_transfers) return;
        hop.recipient_transfers = hop.recipient_transfers.map((entry, transferIndex) =>
          (index + transferIndex) % 2 === 0 ? { ...entry, controller: { ...entry.from } } : entry);
      });
      assert.equal((await send(f.base, mixed)).status, 200, JSON.stringify(counts));
      assert.deepEqual(f.state.seen, mixed);
    }
    // The carry passes when the hop's forwarder sits on another machine than
    // the carried recipient.
    const remoteForwarder = { ...transferredEnvelope(f.envelope, [1]).forwarding.hops[0].forwarder, machine: "cedar" };
    const crossMachine = transferredEnvelope(f.envelope, [1]);
    crossMachine.forwarding.original_recipient = remoteForwarder;
    crossMachine.forwarding.hops[0].forwarder = remoteForwarder;
    const crossTransfer = crossMachine.forwarding.hops[0].recipient_transfers[0];
    crossMachine.forwarding.hops[0].recipient_transfers = [{ ...crossTransfer, controller: { ...crossTransfer.from } }];
    assert.equal((await send(f.base, crossMachine)).status, 200);
    assert.deepEqual(f.state.seen, crossMachine);
    // Only the forwarder and the exact from address remain authorized.
    const rejected = transferredEnvelope(f.envelope, [1]);
    const hop = rejected.forwarding.hops[0];
    const base = hop.recipient_transfers[0];
    for (const controller of [
      { ...base.to },
      { ...base.from, session_incarnation: "wrong-incarnation" },
      { ...base.from, machine: "remote-host" },
      { ...base.from, session_id: "third-session" },
    ]) {
      const forwarding = { ...rejected.forwarding, hops: [
        { ...hop, recipient_transfers: [{ ...base, controller }] }, rejected.forwarding.hops[1],
      ] };
      assert.equal((await send(f.base, { ...rejected, forwarding })).status, 400, JSON.stringify(controller));
    }
    // The final hop still cannot claim a resume carry in either form.
    const finalHop = transferredEnvelope(f.envelope, [1]);
    const lastTransfer = { ...finalHop.forwarding.hops[0].recipient_transfers[0],
      from: finalHop.from, to: { ...finalHop.from, session_incarnation: "replacement" },
      controller: finalHop.from, transferred_at_epoch: finalHop.created_at_epoch };
    finalHop.forwarding.hops[1].recipient_transfers = [lastTransfer];
    assert.equal((await send(f.base, finalHop)).status, 400);
    assert.equal(f.state.writes, 4);
  } finally { await f.cleanup(); }
});

test("browser credential cannot invoke daemon relay or discovery", async () => {
  const f = await fixture();
  try {
    assert.equal((await send(f.base, f.envelope, "browser-tess")).status, 401);
    const peers = await fetch(`${f.base}/api/coordination/peers/v1?source_session_id=source&source_incarnation=src-inc`, { headers: { authorization: "Bearer browser-tess" } });
    assert.equal(peers.status, 401);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("origin spoof, cross-principal, unknown owner and stale incarnation fail before writes", async () => {
  const f = await fixture();
  try {
    assert.equal((await send(f.base, { ...f.envelope, from: { ...f.envelope.from, machine: "cedar" } })).status, 403);
    assert.equal((await send(f.base, { ...f.envelope, to: { ...f.envelope.to, session_id: "other-user", session_incarnation: "other-inc" } })).status, 403);
    assert.equal((await send(f.base, { ...f.envelope, from: { ...f.envelope.from, session_id: "unowned", session_incarnation: "unknown-inc" } })).status, 403);
    assert.equal((await send(f.base, { ...f.envelope, to: { ...f.envelope.to, session_incarnation: "old-inc" } })).status, 409);
    f.state.destinationIncarnation = "replacement-inc";
    assert.equal((await send(f.base, f.envelope)).status, 409);
    f.state.destinationIncarnation = "dest-inc";
    f.state.sourceIncarnation = "replacement-source";
    assert.equal((await send(f.base, f.envelope)).status, 409);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("peer discovery accepts native flat coordination availability and returns only current allowed same-owner identities", async () => {
  const f = await fixture();
  try {
    const response = await fetch(`${f.base}/api/coordination/peers/v1?source_session_id=source&source_incarnation=src-inc`, { headers: { authorization: "Bearer source-relay" } });
    assert.equal(response.status, 200);
    const body = await response.json() as { schema_version: string; peers: unknown[] };
    assert.equal(body.schema_version, "agent-session.remote-peers.v1");
    assert.deepEqual(body.peers, [
      { machine: "summit", session_id: "source", session_incarnation: "src-inc", runtime_status: "running", messaging_supported: true, messaging_unavailable_reason: null },
      { machine: "cedar", session_id: "destination", session_incarnation: "dest-inc", runtime_status: "running", messaging_supported: true, messaging_unavailable_reason: null },
    ]);
  } finally { await f.cleanup(); }
});

test("peer diagnostics separate runtime state from mailbox availability without exposing raw startup errors", async () => {
  const f = await fixture();
  try {
    const cases = [
      { status: "stopped", available: false, supported: true, mode: "advisory", runtime: "stopped", reason: "coordination-unavailable" },
      { status: "running", available: true, supported: false, mode: "advisory", runtime: "running", reason: "daemon-unsupported" },
      { status: "running", available: true, supported: true, mode: "off", runtime: "running", reason: "coordination-disabled" },
      { status: undefined, available: false, supported: true, mode: "advisory", runtime: "unknown", reason: "coordination-unavailable" },
      { status: "private-status-sentinel", available: true, supported: true, mode: "advisory", runtime: "unknown", reason: null },
      { status: "stopped", available: true, supported: true, mode: "advisory", runtime: "stopped", reason: null },
    ];
    for (const row of cases) {
      Object.assign(f.state, { destinationStatus: row.status, destinationAvailable: row.available, destinationSupported: row.supported, destinationMode: row.mode });
      const response = await fetch(`${f.base}/api/coordination/peers/v1?source_session_id=source&source_incarnation=src-inc`, { headers: { authorization: "Bearer source-relay" } });
      assert.equal(response.status, 200);
      const body = await response.json() as { peers: Array<Record<string, unknown>> };
      const peer = body.peers.find(p => p.machine === "cedar")!;
      assert.equal(peer.runtime_status, row.runtime);
      assert.equal(peer.messaging_unavailable_reason, row.reason);
      assert.equal(peer.messaging_supported, row.reason === null);
      assert.equal(JSON.stringify(body).includes("private-status-sentinel"), false);
    }
    for (const code of ["runtime-helper-unavailable", "provider-client-exited", "private-failure-sentinel"]) {
      f.state.destinationStartup = { state: "failed", failure_code: code, message: "private-provider-sentinel", extra: "private-extra-sentinel" };
      const response = await fetch(`${f.base}/api/coordination/peers/v1?source_session_id=source&source_incarnation=src-inc`, { headers: { authorization: "Bearer source-relay" } });
      const body = await response.json() as { peers: Array<Record<string, unknown>> };
      assert.equal(body.peers.find(p => p.machine === "cedar")?.startup_failure_code, code === "private-failure-sentinel" ? undefined : code);
      assert.equal(JSON.stringify(body).includes("private-"), false);
    }
    f.state.destinationStartup = { state: "ready", failure_code: "provider-client-exited" };
    const response = await fetch(`${f.base}/api/coordination/peers/v1?source_session_id=source&source_incarnation=src-inc`, { headers: { authorization: "Bearer source-relay" } });
    const body = await response.json() as { peers: Array<Record<string, unknown>> };
    assert.equal(body.peers.find(p => p.machine === "cedar")?.startup_failure_code, undefined);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("destination response loss remains delivery-unknown and never a false delivered receipt", async () => {
  const f = await fixture();
  try {
    f.state.loseResponse = true;
    const result = await send(f.base, f.envelope);
    assert.equal(result.status, 502);
    assert.deepEqual(result.body, { ok: false, error: { code: "delivery-unknown", message: "remote delivery result is unknown" } });
    assert.equal(f.state.writes, 1);
  } finally { await f.cleanup(); }
});

test("invalid digest, oversized body, arbitrary routing and expired message do not write", async () => {
  const f = await fixture();
  try {
    assert.equal((await send(f.base, { ...f.envelope, body_sha256: "0".repeat(64) })).status, 400);
    const body = "x".repeat(16 * 1024 + 1);
    assert.equal((await send(f.base, { ...f.envelope, body, body_sha256: createHash("sha256").update(body).digest("hex") })).status, 400);
    assert.equal((await send(f.base, { ...f.envelope, url: "https://arbitrary.example.test" })).status, 400);
    assert.equal((await send(f.base, { ...f.envelope, to: { ...f.envelope.to, machine: "unknown" } })).status, 403);
    assert.equal((await send(f.base, { ...f.envelope, created_at_epoch: 1, expires_at_epoch: 2 })).status, 410);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("relay errors and message content never enter browser debug projections", async () => {
  const f = await fixture();
  try {
    await send(f.base, f.envelope);
    await send(f.base, { ...f.envelope, body_sha256: "private-error-sentinel" });
    const response = await fetch(`${f.base}/api/debug/events`, { headers: { authorization: "Bearer browser-tess" } });
    assert.equal(response.status, 200);
    const debug = await response.text();
    for (const value of ["private-message-sentinel", "private-error-sentinel", "source-relay", "dest-ingress", "/api/coordination/"]) assert.equal(debug.includes(value), false);
  } finally { await f.cleanup(); }
});

test("configured principal machine grants fence relay and discovery", async () => {
  const f = await fixture(["summit"]);
  try {
    const result = await send(f.base, f.envelope);
    assert.equal(result.status, 403);
    assert.equal(f.state.writes, 0);
    const response = await fetch(`${f.base}/api/coordination/peers/v1?source_session_id=source&source_incarnation=src-inc`, { headers: { authorization: "Bearer source-relay" } });
    const body = await response.json() as { peers: Array<{ machine: string }> };
    assert.deepEqual(body.peers.map(p => p.machine), ["summit"]);
  } finally { await f.cleanup(); }
});

test("unsupported or unavailable coordination is projected and rejected before writes", async () => {
  const f = await fixture();
  try {
    for (const update of [{ destinationMode: "off" }, { destinationMode: "advisory", destinationAvailable: false }, { destinationAvailable: undefined }, { destinationAvailable: true, destinationSupported: false }]) {
      Object.assign(f.state, update);
      assert.equal((await send(f.base, f.envelope)).status, 422);
      const response = await fetch(`${f.base}/api/coordination/peers/v1?source_session_id=source&source_incarnation=src-inc`, { headers: { authorization: "Bearer source-relay" } });
      const body = await response.json() as { peers: Array<{ machine: string; messaging_supported: boolean }> };
      assert.equal(body.peers.find(p => p.machine === "cedar")?.messaging_supported, false);
    }
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("known destination errors retain bounded code and malformed receipts remain ambiguous", async () => {
  const f = await fixture();
  try {
    f.state.destinationError = "session-incarnation-conflict";
    const result = await send(f.base, { ...f.envelope, reply_to: null });
    assert.equal(result.status, 409);
    assert.deepEqual(result.body, { ok: false, error: { code: "session-incarnation-conflict", message: "destination rejected remote message" } });
    assert.equal(JSON.stringify(result.body).includes("private-upstream-error-sentinel"), false);
    f.state.destinationError = "";
    f.state.badReceipt = true;
    assert.equal((await send(f.base, f.envelope)).status, 502);
  } finally { await f.cleanup(); }
});

test("destination coordination authentication rejection stays a terminal bounded 401", async () => {
  const f = await fixture();
  try {
    f.state.destinationError = "coordination-unauthorized";
    f.state.destinationErrorStatus = 401;
    const result = await send(f.base, f.envelope);
    assert.equal(result.status, 401);
    assert.deepEqual(result.body, { ok: false, error: { code: "coordination-unauthorized", message: "destination rejected remote message" } });
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("destination quota refusals preserve only the five public detail fields", async () => {
  const f = await fixture(undefined, { source: "fixture-source", destination: "fixture-destination" });
  try {
    const details = { quota: "recipient-messages", count: 256, limit: 256, host: "fixture-destination", side: "destination" };
    f.state.destinationError = "quota-exceeded";
    f.state.destinationErrorStatus = 429;
    f.state.destinationErrorDetails = { ...details, message: "private-detail-sentinel", body: "private-message-sentinel", session_id: "private-id-sentinel", pending: 42 };
    const result = await send(f.base, f.envelope);
    assert.equal(result.status, 429);
    assert.deepEqual(result.body, { ok: false, error: { code: "quota-exceeded", message: "destination rejected remote message", details } });
    assert.equal(f.state.writes, 0);
    assert.deepEqual(f.state.seen, f.envelope);
  } finally { await f.cleanup(); }
});

test("destination quota details keep bounded strings and unsigned safe integers", async () => {
  const f = await fixture();
  try {
    f.state.destinationError = "quota-exceeded";
    f.state.destinationErrorDetails = { quota: "q".repeat(128), count: 0, limit: Number.MAX_SAFE_INTEGER, host: "é".repeat(64), side: "destination" };
    const result = await send(f.base, f.envelope);
    assert.deepEqual(result.body, { ok: false, error: { code: "quota-exceeded", message: "destination rejected remote message", details: f.state.destinationErrorDetails } });
    f.state.destinationErrorDetails = { quota: [], count: 2, limit: -1, host: "é".repeat(65), side: { private: true }, unknown: "private-detail-sentinel" };
    assert.deepEqual((await send(f.base, f.envelope)).body, { ok: false, error: { code: "quota-exceeded", message: "destination rejected remote message", details: { count: 2 } } });
  } finally { await f.cleanup(); }
});

test("destination quota refusals omit absent malformed and empty filtered details", async () => {
  const f = await fixture();
  try {
    f.state.destinationError = "quota-exceeded";
    for (const details of [undefined, null, [], "private-detail-sentinel", {}, { unknown: "private-detail-sentinel" },
      { quota: true, count: -1, limit: 1.5, host: "x".repeat(129), side: [] }, { count: Number.MAX_SAFE_INTEGER + 1 }]) {
      f.state.destinationErrorDetails = details;
      assert.deepEqual((await send(f.base, f.envelope)).body, { ok: false, error: { code: "quota-exceeded", message: "destination rejected remote message" } });
    }
  } finally { await f.cleanup(); }
});

test("destination nonquota errors never forward details and unknown codes stay ambiguous", async () => {
  const f = await fixture();
  try {
    f.state.destinationErrorDetails = { quota: "recipient-messages", count: 256, limit: 256, host: "fixture-destination", side: "destination" };
    for (const code of ["session-incarnation-conflict", "rate-limited", "send-label-mismatch"]) {
      f.state.destinationError = code;
      const result = await send(f.base, f.envelope);
      assert.equal(result.status, 409);
      assert.deepEqual(result.body, { ok: false, error: { code, message: "destination rejected remote message" } });
    }
    f.state.destinationError = "private-unknown-code";
    const result = await send(f.base, f.envelope);
    assert.equal(result.status, 502);
    assert.deepEqual(result.body, { ok: false, error: { code: "delivery-unknown", message: "remote delivery result is unknown" } });
  } finally { await f.cleanup(); }
});

test("configured user@host identities support discovery and envelopes with exact inventory binding", async () => {
  const f = await fixture(undefined, { source: "user@summit", destination: "user@cedar" });
  try {
    const peers = await fetch(`${f.base}/api/coordination/peers/v1?source_session_id=source&source_incarnation=src-inc`, { headers: { authorization: "Bearer source-relay" } });
    assert.equal(peers.status, 200);
    assert.deepEqual((await peers.json() as { peers: unknown[] }).peers, [
      { machine: "user@summit", session_id: "source", session_incarnation: "src-inc", runtime_status: "running", messaging_supported: true, messaging_unavailable_reason: null },
      { machine: "user@cedar", session_id: "destination", session_incarnation: "dest-inc", runtime_status: "running", messaging_supported: true, messaging_unavailable_reason: null },
    ]);
    assert.equal((await send(f.base, f.envelope)).status, 200);
    assert.equal((await send(f.base, { ...f.envelope, from: { ...f.envelope.from, machine: "other@summit" } })).status, 403);
    assert.equal((await send(f.base, { ...f.envelope, to: { ...f.envelope.to, machine: "other@cedar" } })).status, 403);
    assert.equal(f.state.writes, 1);
  } finally { await f.cleanup(); }
});

async function wakeStatus(base: string, query: unknown, token = "source-relay") {
  const response = await fetch(`${base}/api/coordination/wake-status/v1`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(query) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
const UNAVAILABLE = { state: "unavailable", reason: "wake-status-unavailable", detail: null };

test("wake status forwards only the exact query and returns only allowlisted codes", async () => {
  const f = await fixture();
  try {
    const query = { message_id: f.envelope.message_id, from: f.envelope.from, to: f.envelope.to };
    const cases: [wake: unknown, expected: unknown][] = [
      ...[
        { state: "prompt_submitted", reason: "prompt-accepted", detail: null },
        { state: "attempt_unknown", reason: "mailbox-drained", detail: null },
        { state: "attempt_unknown", reason: "agy-quota-exhausted", detail: null },
        { state: "queued", reason: "provider-not-ready", detail: "prompt-submission-refused:serve-task-failed" },
        { state: "queued", reason: "provider-not-ready", detail: "agy-login-expired" },
        { state: "queued", reason: "provider-not-ready", detail: "agy-worker-unsettled" },
        { state: "queued", reason: "recipient-coordination-not-quiescent", detail: "active-claim" },
        { state: "queued", reason: "recipient-coordination-not-quiescent", detail: "resume-fenced" },
      ].map(wake => [{ ...wake, body: "private-response-sentinel" }, wake] as [unknown, unknown]),
      [{ state: "queued", reason: "recipient-working", detail: "private-response-sentinel" }, { state: "queued", reason: "recipient-working", detail: null }],
      // A code valid only for another reason or state is not a known pair.
      [{ state: "queued", reason: "recipient-working", detail: "active-claim" }, { state: "queued", reason: "recipient-working", detail: null }],
      [{ state: "queued", reason: "prompt-accepted", detail: null }, UNAVAILABLE],
      [{ state: "private-response-sentinel", reason: "prompt-accepted", detail: null }, UNAVAILABLE],
      [{ state: "constructor", reason: "name", detail: null }, UNAVAILABLE],
      [null, UNAVAILABLE],
    ];
    for (const [wake, expected] of cases) {
      f.state.wakeReply = seen => ({ status: 200, body: { ...seen, wake, envelope: { body: "private-response-sentinel" } } });
      assert.deepEqual(await wakeStatus(f.base, query), { status: 200, body: { ...query, wake: expected } });
      assert.deepEqual(f.state.wakeQueries.pop(), query);
    }
    // A reply about another message or address is never attributed to this one.
    for (const other of [{ message_id: "00000000-0000-4000-8000-000000000000" }, { from: query.to }, { to: query.from }]) {
      f.state.wakeReply = seen => ({ status: 200, body: { ...seen, ...other, wake: { state: "prompt_submitted", reason: "prompt-accepted", detail: null } } });
      assert.deepEqual(await wakeStatus(f.base, query), { status: 200, body: { ...query, wake: UNAVAILABLE } });
    }
    assert.equal((await wakeStatus(f.base, { ...query, body: "extra" })).status, 400);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("wake status keeps its original refusals without send-only recipient details and asks no daemon", async () => {
  const f = await fixture();
  try {
    const { from, to } = f.envelope;
    const foreign = { machine: "cedar", session_id: "other-user", session_incarnation: "other-inc" };
    const access = new AccessStore(f.db);
    try { access.claimSession({ principalId: "tess", machine: "cedar", sessionId: "absent", incarnation: "missing" }); }
    finally { access.close(); }
    const cases: [name: string, change: Partial<Pick<typeof f.envelope, "from" | "to">>, status: number, token?: string][] = [
      ["unknown relay", {}, 401, "browser-tess"],
      ["sender on another machine", { from: { ...from, machine: "cedar" } }, 403],
      ["sender without an owner", { from: { ...from, session_id: "unowned", session_incarnation: "unknown-inc" } }, 403],
      ["sender owned by another principal", { from: foreign, to: from }, 403, "dest-relay"],
      ["recipient owned by another principal", { to: foreign }, 403],
      ["recipient on an unknown machine", { to: { ...to, machine: "unknown" } }, 403],
      ["missing recipient", { to: { ...to, session_id: "absent", session_incarnation: "missing" } }, 404],
      ["stopped recipient", {}, 422],
      ["replaced recipient", { to: { ...to, session_incarnation: "old-inc" } }, 409],
    ];
    for (const [name, change, status, token] of cases) {
      f.state.destinationStatus = name === "stopped recipient" ? "stopped" : "running";
      f.state.destinationAvailable = name !== "stopped recipient";
      const sent = await send(f.base, { ...f.envelope, ...change }, token);
      f.state.wakeReply = seen => ({ status: 200, body: { ...seen, wake: { state: "prompt_submitted", reason: "prompt-accepted", detail: null } } });
      const wake = await wakeStatus(f.base, { message_id: f.envelope.message_id, from, to, ...change }, token);
      const rejection = name === "replaced recipient" ? {
        code: "session-incarnation-conflict", reason: "recipient-restarted",
        message: "session continuity is unproven; a board read, mailbox send or session refresh advances it once the machine reports provider continuity; otherwise ask the maintainer to recover session ownership with scoped import-owner --repair-session",
      } : name === "missing recipient" ? {
        code: "message-not-found", reason: "recipient-unknown", message: "session is unavailable",
      } : name === "stopped recipient" ? {
        code: "remote-messaging-unsupported", reason: "recipient-retired", message: "remote messaging is unsupported",
      } : null;
      if (rejection) {
        const { reason, ...error } = rejection;
        assert.deepEqual(wake, { status, body: { ok: false, error } });
        assert.deepEqual(sent, { status, body: { ok: false, error: { ...error,
          details: { stage: "pre-ingress", reason } } } });
      } else assert.deepEqual(wake, sent, name);
      f.state.wakeReply = null;
      assert.equal(sent.status, status, name);
    }
    assert.deepEqual(f.state.wakeQueries, []);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("wake status reports an older or unreachable daemon as an explicit state", async () => {
  const f = await fixture();
  try {
    const query = { message_id: f.envelope.message_id, from: f.envelope.from, to: f.envelope.to };
    const wake = async () => {
      const result = await wakeStatus(f.base, query);
      assert.equal(result.status, 200);
      return result.body.wake;
    };
    f.state.wakeReply = () => ({ status: 404, body: null });
    assert.deepEqual(await wake(), { state: "unavailable", reason: "wake-status-unsupported", detail: null });
    // An unknown message and a daemon failure look the same to the sender.
    for (const reply of [
      { status: 401, body: { ok: false, error: { code: "coordination-unauthorized", message: "private-upstream-error-sentinel" } } },
      { status: 500, body: null },
      "drop",
    ] as const) {
      f.state.wakeReply = () => reply;
      assert.deepEqual(await wake(), UNAVAILABLE);
    }
    f.state.destinationDown = true;
    assert.deepEqual(await wake(), UNAVAILABLE);
  } finally { await f.cleanup(); }
});

const TRANSFER_SCHEMA = "agent-session.remote-transfer.v1";
const STOPPED = { status: "stopped", coordination_available: false };
type RelayFixture = Awaited<ReturnType<typeof fixture>>;
function transferEnvelope(f: RelayFixture, ends: Partial<Pick<RelayFixture["envelope"], "from" | "to">> = {}) {
  return { ...forwardedEnvelope({ ...f.envelope, ...ends }), schema_version: TRANSFER_SCHEMA };
}
function errorCode(result: { body: Record<string, unknown> }): unknown {
  return (result.body.error as Record<string, unknown> | undefined)?.code;
}

test("a transfer from an exactly matching stopped source reaches a live same-owner recipient unchanged", async () => {
  const f = await fixture();
  try {
    const before = readGrant(f.db, "summit", "source");
    const packet = transferEnvelope(f);
    const { category: _category, ...uncategorized } = packet;
    for (const [fields, sent] of [
      [STOPPED, packet],
      [{ ...STOPPED, coordination_mode: "enforce" }, { ...packet, reply_by_epoch: packet.created_at_epoch + 60 }],
      [{ status: "stopped", coordination_available: undefined }, uncategorized],
    ] as const) {
      f.state.sourceFields = fields;
      const result = await send(f.base, sent);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.schema_version, "agent-session.remote-delivery.v1");
      assert.equal(result.body.state, "delivered");
      assert.deepEqual(result.body.recipient, packet.to);
      assert.deepEqual(f.state.seen, sent);
    }
    assert.equal(f.state.writes, 3);
    assert.deepEqual(readGrant(f.db, "summit", "source"), before);
  } finally { await f.cleanup(); }
});

test("ordinary messages and wake status from a stopped source are still refused", async () => {
  const f = await fixture();
  try {
    f.state.sourceFields = STOPPED;
    for (const packet of [
      f.envelope,
      forwardedEnvelope(f.envelope),
      { ...f.envelope, schema_version: "agent-session.remote-message.v3", expect_label: { key: "role", value: "reviewer" } },
    ]) {
      const result = await send(f.base, packet);
      assert.equal(result.status, 422, packet.schema_version);
      assert.equal(errorCode(result), "remote-messaging-unsupported");
    }
    f.state.wakeReply = seen => ({ status: 200, body: { ...seen, wake: { state: "prompt_submitted", reason: "prompt-accepted", detail: null } } });
    const wake = await wakeStatus(f.base, { message_id: f.envelope.message_id, from: f.envelope.from, to: f.envelope.to });
    assert.equal(wake.status, 422);
    assert.equal(errorCode(wake), "remote-messaging-unsupported");
    assert.deepEqual(f.state.wakeQueries, []);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("a transfer accepts only a session source with forwarding evidence and no label", async () => {
  const f = await fixture();
  try {
    f.state.sourceFields = STOPPED;
    const packet = transferEnvelope(f);
    const { forwarding: _forwarding, ...missing } = packet;
    for (const invalid of [
      missing,
      { ...packet, forwarding: null },
      { ...packet, forwarding: { ...packet.forwarding, hops: [{ ...packet.forwarding.hops[0], forwarder: packet.to }] } },
      { ...packet, from: SERVICE_ORIGIN },
      { ...packet, expect_label: { key: "role", value: "reviewer" } },
      { ...packet, category: "unknown" },
    ]) {
      const result = await send(f.base, invalid);
      assert.equal(result.status, 400);
      assert.equal(errorCode(result), "remote-message-invalid");
    }
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

for (const [name, status, code, arrange] of [
  ["source on another machine", 403, "origin-forbidden", f => ({ token: "dest-relay", packet: transferEnvelope(f) })],
  ["source without an owner", 403, "ownership-unknown", f => ({
    packet: transferEnvelope(f, { from: { ...f.envelope.from, session_id: "unowned", session_incarnation: "unknown-inc" } }) })],
  ["recipient with another owner", 403, "principal-forbidden", f => ({
    packet: transferEnvelope(f, { to: { ...f.envelope.to, session_id: "other-user", session_incarnation: "other-inc" } }) })],
  ["source missing from the snapshot", 404, "message-not-found", f => { f.state.sourceFields.id = "renamed"; }],
  ["snapshot with another incarnation", 409, "session-incarnation-conflict", f => { f.state.sourceIncarnation = "replacement"; }],
  ["running source", 409, "transfer-source-not-stopped", f => { f.state.sourceFields.status = "running"; }],
  ["running source with a ready broker", 409, "transfer-source-not-stopped", f => { f.state.sourceFields = {}; }],
  ["stopped source with a ready broker", 409, "transfer-source-not-stopped", f => { f.state.sourceFields.coordination_available = true; }],
  ["unknown source status", 409, "transfer-source-not-stopped", f => { f.state.sourceFields.status = "unknown"; }],
  ["missing source status", 409, "transfer-source-not-stopped", f => { f.state.sourceFields.status = undefined; }],
  ["unsupported source daemon", 422, "remote-messaging-unsupported", f => { f.state.sourceSupported = false; }],
  ["source coordination off", 422, "remote-messaging-unsupported", f => { f.state.sourceFields.coordination_mode = "off"; }],
  ["unavailable source snapshot", 503, "remote-messaging-unavailable", f => { f.state.sourceDown = true; }],
  ["recipient without a ready broker", 422, "remote-messaging-unsupported", f => { f.state.destinationAvailable = false; }],
] as [string, number, string, (f: RelayFixture) => { token?: string; packet: unknown } | void][]) {
  test(`a transfer is refused before delivery: ${name}`, async () => {
    const f = await fixture();
    try {
      f.state.sourceFields = { ...STOPPED };
      const { token, packet } = { token: undefined, ...(arrange(f) ?? { packet: transferEnvelope(f) }) };
      const result = await send(f.base, packet, token);
      assert.equal(errorCode(result), code);
      assert.equal(result.status, status);
      assert.equal(f.state.writes, 0);
      assert.deepEqual(f.state.seen, {});
    } finally { await f.cleanup(); }
  });
}

test("a transfer never advances an ownership grant for an older incarnation", async () => {
  const f = await fixture();
  try {
    const before = readGrant(f.db, "summit", "source");
    // The same provider conversation is what lets an ordinary send advance it.
    f.state.sourceIncarnation = "native-next";
    const packet = transferEnvelope(f, { from: { ...f.envelope.from, session_incarnation: "native-next" } });
    for (const fields of [STOPPED, { status: "running" }]) {
      f.state.sourceFields = fields;
      const result = await send(f.base, packet);
      assert.equal(errorCode(result), "session-incarnation-conflict");
      assert.equal(result.status, 409);
      assert.deepEqual(readGrant(f.db, "summit", "source"), before);
    }
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("a cross-owner messaging rule does not allow a transfer", async () => {
  const f = await fixture();
  try {
    Object.assign(f.config, { crossOwnerMessaging: [{ from: "tess", to: "dana", recipients: [{ repo_name: "steward" }] }] });
    const to = { ...f.envelope.to, session_id: "other-user", session_incarnation: "other-inc" };
    assert.equal((await send(f.base, { ...f.envelope, to })).status, 200);
    assert.equal(f.state.writes, 1);
    f.state.sourceFields = STOPPED;
    const result = await send(f.base, transferEnvelope(f, { to }));
    assert.equal(errorCode(result), "principal-forbidden");
    assert.equal(result.status, 403);
    assert.equal(f.state.writes, 1);
  } finally { await f.cleanup(); }
});

test("a transfer is refused when the source grant changes during the destination lookup", async () => {
  for (const [change, status, code] of [
    ["principal_id = 'dana'", 403, "principal-forbidden"],
    ["incarnation = 'replacement'", 409, "session-incarnation-conflict"],
  ] as const) {
    const f = await fixture();
    try {
      // The new owner may use the source machine, so only the owner recheck refuses.
      Object.assign(f.config.principals[1]!, { machines: ["summit", "cedar"] });
      f.state.sourceFields = STOPPED;
      f.state.beforeDestinationSnapshot = () => {
        const db = new DatabaseSync(f.db);
        try { assert.equal(db.prepare(`UPDATE session_ownership SET ${change} WHERE session_id = 'source'`).run().changes, 1); }
        finally { db.close(); }
      };
      const result = await send(f.base, transferEnvelope(f));
      assert.equal(errorCode(result), code);
      assert.equal(result.status, status);
      assert.equal(f.state.writes, 0);
    } finally { await f.cleanup(); }
  }
});

test("only recipient failures before ingress identify the rejection stage and reason", async () => {
  const f = await fixture();
  try {
    for (const side of ["from", "to"] as const) {
      const address = f.envelope[side];
      const field = side === "from" ? "sourceIncarnation" : "destinationIncarnation";
      f.state[field] = "replacement";
      const conflict = await send(f.base, f.envelope);
      assert.equal(errorCode(conflict), "session-incarnation-conflict");
      assert.deepEqual((conflict.body.error as { details?: unknown }).details,
        side === "to" ? { stage: "pre-ingress", reason: "recipient-restarted" } : undefined);
      f.state[field] = address.session_incarnation;
      const access = new AccessStore(f.db);
      try { access.claimSession({ principalId: "tess", machine: address.machine, sessionId: "absent", incarnation: "missing" }); }
      finally { access.close(); }
      const missing = await send(f.base, { ...f.envelope, [side]: { ...address, session_id: "absent", session_incarnation: "missing" } });
      assert.equal(errorCode(missing), "message-not-found");
      assert.deepEqual((missing.body.error as { details?: unknown }).details,
        side === "to" ? { stage: "pre-ingress", reason: "recipient-unknown" } : undefined);
    }
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

function exclusion(f: RelayFixture) {
  const { message_id, from, to, created_at_epoch, expires_at_epoch } = f.envelope;
  return { schema_version: "agent-session.remote-exclusion.v1", message_id, from, to,
    envelope_sha256: createHash("sha256").update(JSON.stringify(f.envelope)).digest("hex"), created_at_epoch, expires_at_epoch };
}

function exclusionReceipt(f: RelayFixture) {
  const request = exclusion(f);
  return { ...request, schema_version: "agent-session.remote-exclusion-receipt.v1", state: "excluded", reason: "recipient-retired",
    persisted_at_epoch: request.created_at_epoch, retain_until_epoch: request.expires_at_epoch + 86400 };
}

async function exclude(f: RelayFixture, request: unknown = exclusion(f), token = "source-relay") {
  const response = await fetch(f.base + "/api/coordination/exclude/v1", { method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(request) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test("exclusion reaches a retired recipient without discovery and returns only the bound receipt", async () => {
  const f = await fixture();
  try {
    f.envelope.to.session_id = "retired";
    const request = exclusion(f);
    const access = new AccessStore(f.db);
    try { access.claimSession({ principalId: "tess", machine: "cedar", sessionId: "retired", incarnation: "dest-inc" }); }
    finally { access.close(); }
    const receipt = exclusionReceipt(f);
    f.state.exclusionReply = { status: 200, body: { ...receipt, diagnostic: "private" } };
    assert.deepEqual(await exclude(f), { status: 200, body: receipt });
    assert.deepEqual(f.state.seen, request);
    assert.equal(f.state.destinationRequests, 1);
  } finally { await f.cleanup(); }
});

test("exclusion requires authenticated live source and exact same-owner grants without advancing either", async () => {
  const f = await fixture();
  try {
    const request = exclusion(f);
    assert.equal((await exclude(f, request, "browser-tess")).status, 401);
    assert.equal((await exclude(f, request, "dest-relay")).status, 403);
    assert.equal((await exclude(f, { ...request, body: "unexpected" })).status, 400);
    assert.equal((await exclude(f, { ...request, envelope_sha256: "A".repeat(64) })).status, 400);
    assert.equal((await exclude(f, { ...request, to: { ...request.to, session_id: "missing" } })).status, 403);
    const foreign = { ...request.to, session_id: "other-user", session_incarnation: "other-inc" };
    assert.equal((await exclude(f, { ...request, to: foreign })).status, 403);
    f.state.destinationIncarnation = "new";
    assert.equal((await exclude(f, { ...request, to: { ...request.to, session_incarnation: "new" } })).status, 409);
    assert.equal(readGrant(f.db, "cedar", "destination")?.incarnation, "dest-inc");
    f.state.sourceIncarnation = "new";
    assert.equal((await exclude(f, { ...request, from: { ...request.from, session_incarnation: "new" } })).status, 409);
    assert.equal(readGrant(f.db, "summit", "source")?.incarnation, "src-inc");
    assert.equal((await exclude(f)).status, 409);
    f.state.sourceIncarnation = "src-inc";
    for (const machines of [["summit"], ["cedar"]]) {
      Object.assign(f.config.principals[0]!, { machines });
      assert.equal((await exclude(f)).status, 403);
    }
    assert.equal(f.state.destinationRequests, 0);
  } finally { await f.cleanup(); }
});

test("exclusion rechecks both grants after the live sender lookup", async () => {
  for (const target of ["source", "destination"]) {
    const f = await fixture();
    try {
      Object.assign(f.config.principals[1]!, { machines: ["summit", "cedar"] });
      f.state.beforeSourceSnapshot = () => {
        const db = new DatabaseSync(f.db);
        try { assert.equal(db.prepare("UPDATE session_ownership SET principal_id = 'dana' WHERE session_id = ?").run(target).changes, 1); }
        finally { db.close(); }
      };
      assert.equal((await exclude(f)).status, 403);
      assert.equal(f.state.destinationRequests, 0);
    } finally { await f.cleanup(); }
  }
});

test("exclusion rejects altered bindings and incomplete evidence", async () => {
  const f = await fixture();
  try {
    const receipt = exclusionReceipt(f);
    for (const change of [
      { message_id: "7f502746-1a36-45b6-83aa-484f370e280b" }, { from: receipt.to },
      { to: { ...receipt.to, session_incarnation: "replacement" } }, { envelope_sha256: "a".repeat(64) },
      { expires_at_epoch: receipt.expires_at_epoch + 1 }, { created_at_epoch: receipt.created_at_epoch - 1 },
      { retain_until_epoch: receipt.retain_until_epoch - 1 }, { reason: "unknown" }, { state: "pending" },
      { persisted_at_epoch: null }, { schema_version: "unknown" },
    ]) {
      f.state.exclusionReply = { status: 200, body: { ...receipt, ...change } };
      assert.equal(errorCode(await exclude(f)), "exclusion-unknown");
    }
  } finally { await f.cleanup(); }
});

test("exclusion distinguishes an older destination from a lost response or timeout", async () => {
  const f = await fixture();
  try {
    for (const status of [404, 405]) {
      f.state.exclusionReply = { status, body: null };
      const result = await exclude(f);
      assert.equal(result.status, 422);
      assert.equal(errorCode(result), "retarget-unsupported");
    }
    for (const failure of ["drop", "timeout"] as const) {
      f.state.exclusionReply = failure;
      assert.equal(errorCode(await exclude(f)), "exclusion-unknown");
    }
  } finally { await f.cleanup(); }
});

for (const change of ["principal_id = 'dana'", "incarnation = 'replacement'"]) {
  for (const recipient of ["retired", "unknown", "restarted"]) {
    test(`send omits recipient-${recipient} details when the source changes to ${change} during lookup`, async () => {
      const f = await fixture();
      try {
        const { from, to, message_id } = f.envelope;
        if (recipient === "retired") {
          f.state.destinationStatus = "stopped";
          f.state.destinationAvailable = false;
        } else if (recipient === "unknown") {
          to.session_id = "absent";
          const access = new AccessStore(f.db);
          try { access.claimSession({ principalId: "tess", machine: to.machine, sessionId: to.session_id, incarnation: to.session_incarnation }); }
          finally { access.close(); }
        } else f.state.destinationIncarnation = "replacement";

        const refusal = await wakeStatus(f.base, { message_id, from, to });
        assert.equal(refusal.status, recipient === "retired" ? 422 : recipient === "unknown" ? 404 : 409);
        f.state.beforeDestinationSnapshot = () => {
          const db = new DatabaseSync(f.db);
          try { assert.equal(db.prepare(`UPDATE session_ownership SET ${change} WHERE session_id = 'source'`).run().changes, 1); }
          finally { db.close(); }
        };
        assert.deepEqual(await send(f.base, f.envelope), refusal);
        assert.equal(f.state.writes, 0);
      } finally { await f.cleanup(); }
    });
  }
}

test("send distinguishes a stopped recipient from other unsupported and cross-owner recipients", async () => {
  const f = await fixture();
  try {
    f.state.destinationAvailable = false;
    const unavailable = await send(f.base, f.envelope);
    assert.equal(unavailable.status, 422);
    assert.equal(errorCode(unavailable), "remote-messaging-unsupported");
    assert.equal(Object.hasOwn(unavailable.body.error as object, "details"), false);
    f.state.destinationStatus = "stopped";
    const retired = await send(f.base, f.envelope);
    assert.equal(retired.status, 422);
    assert.equal(errorCode(retired), "remote-messaging-unsupported");
    assert.deepEqual((retired.body.error as { details: unknown }).details, { stage: "pre-ingress", reason: "recipient-retired" });
    Object.assign(f.config, { crossOwnerMessaging: [{ from: "tess", to: "dana", recipients: [{ repo_name: "steward" }] }] });
    const to = { ...f.envelope.to, session_id: "other-user", session_incarnation: "old" };
    const foreign = await send(f.base, { ...f.envelope, to });
    assert.equal(foreign.status, 409);
    assert.equal(errorCode(foreign), "session-incarnation-conflict");
    assert.equal(Object.hasOwn(foreign.body.error as object, "details"), false);
    assert.equal(f.state.writes, 0);
  } finally { await f.cleanup(); }
});

test("exclusion replays saved results after expiry and keeps prior delivery distinct", async () => {
  const f = await fixture();
  try {
    f.envelope.created_at_epoch -= 7200;
    f.envelope.expires_at_epoch -= 7200;
    const receipt = exclusionReceipt(f);
    const delivered = { ...receipt, state: "delivered", reason: "already-delivered", retain_until_epoch: null };
    for (const body of [delivered, { ...receipt, reason: "recipient-unknown" }]) {
      f.state.exclusionReply = { status: 200, body: { ...body, diagnostic: "private" } };
      assert.deepEqual(await exclude(f), { status: 200, body });
    }
    f.state.exclusionReply = { status: 200, body: { ...delivered, retain_until_epoch: receipt.retain_until_epoch } };
    assert.equal(errorCode(await exclude(f)), "exclusion-unknown");
  } finally { await f.cleanup(); }
});

test("exclusion forwards only matching refusal statuses, codes and reasons", async () => {
  const f = await fixture();
  try {
    const ineligible = "remote-exclusion-ineligible";
    const refuse = async (status: number, code: string, reason: string) => {
      f.state.exclusionReply = { status, body: { ok: false, error: { code, message: "private", details: { reason, extra: "private" } } } };
      return exclude(f);
    };
    for (const [status, code, reason] of [
      [409, ineligible, "coverage-gap"], [409, ineligible, "evidence-storage-full"], [409, ineligible, "expired"],
      [409, ineligible, "recipient-active"], [409, ineligible, "recipient-restarted"], [409, "idempotency-key-conflict"],
      [400, "invalid-json-body"], [422, "remote-message-invalid"], [401, "unauthorized"],
      [401, "coordination-unauthorized"], [503, "remote-messaging-unavailable"],
    ] as const) {
      const result = await refuse(status, code, reason ?? "private");
      assert.equal(result.status, status);
      assert.deepEqual(result.body, { ok: false, error: { code, message: "destination refused exclusion", ...(reason ? { details: { reason } } : {}) } });
    }
    for (const [status, code, reason] of [[409, ineligible, "other"], [400, ineligible, "expired"], [409, "other", "expired"]] as const) {
      const result = await refuse(status, code, reason);
      assert.equal(result.status, 502);
      assert.equal(errorCode(result), "exclusion-unknown");
    }
  } finally { await f.cleanup(); }
});
