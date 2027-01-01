import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { PROMPT_CREATE_TIMEOUT_MS } from "@agent-console/shared/api";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { AccessStore } from "../src/accessStore.ts";
import { BoardStore } from "../src/board/store.ts";
import { projectBoardRecord } from "../src/board/record.ts";
import type { BoardView } from "../src/board/query.ts";
import { MachinePreferencesStore } from "../src/machinePreferences.ts";
import { createEdgeServer, type EdgeServerOptions } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

// A daemon that exposes its sessions and records create and relay requests.
function daemon(machine: string, operatorToken: string, sessions: Array<Record<string, unknown>>) {
  const creates: Array<Record<string, unknown>> = [];
  const received: Array<{ ingressToken: string | string[] | undefined; message: unknown }> = [];
  const observedAt = new Date().toISOString();
  // `createFailure` makes a create keep its session but answer with an error
  // (`status`) or drop the connection (`"drop"`), as a create that outlives a
  // serve-side or edge-side budget does. `createNothing` fails without creating.
  // `createHold` keeps the session but holds its answer until the promise settles.
  const state: {
    echoLineage?: boolean;
    failList: boolean;
    listDelayMs?: number;
    stallList?: boolean;
    agyAccount?: boolean;
    snapshot?: unknown;
    createFailure?: { status: number; code: string } | "drop" | "drop-then-appear";
    createNothing?: { status: number; code: string; details?: unknown };
    createHold?: Promise<void>;
  } = { failList: false };
  const history: Array<Record<string, unknown>> = [];
  let listCalls = 0;
  let listStarted = 0;
  let pendingSession: Record<string, unknown> | undefined;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    assert.equal(req.headers.authorization, `Bearer ${operatorToken}`);
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && req.url === "/sessions" && state.failList) {
      listCalls++;
      res.writeHead(500);
      res.end(JSON.stringify({ ok: false, error: { code: "internal", message: "unavailable" } }));
      return;
    }
    if (req.method === "GET" && req.url === "/sessions") {
      listStarted++;
      if (state.stallList) return;
      if (state.listDelayMs) await new Promise(resolve => setTimeout(resolve, state.listDelayMs));
      listCalls += 1;
      if (pendingSession && listCalls >= 2) {
        sessions.push(pendingSession);
        pendingSession = undefined;
      }
      res.end(JSON.stringify(state.snapshot ?? { ok: true, data: { capabilities: { session_account_field: true, agy_create_account: state.agyAccount }, coordination: { remote_messaging_supported: true }, sessions } }));
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/history/sessions")) {
      res.end(JSON.stringify({ ok: true, data: { sessions: history, truncated: false } }));
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/board/closed/v1")) {
      res.end(JSON.stringify({ ok: true, data: { board_closed: {
        schema_version: "agent-session.board-closed.v1", record_schema: "agent-session.board-record.v1",
        machine, entries: [], next_cursor: "ledger:0",
      } } }));
      return;
    }
    if (req.method === "GET" && req.url === "/board/v1") {
      const records = sessions.filter(session => session.status === "running").map(session => ({
        machine, session_id: session.id, session_incarnation: session.session_incarnation,
        messaging_supported: session.coordination_available === true, provider: session.agent ?? "claude",
        state: "live", runtime_status: session.status, created_at: observedAt, updated_at: observedAt,
        repo_name: null, cwd: null, agent_profile: null, title: null, title_state: null, turn_state: null,
        closed_at: null, close_reason: null, summary: null,
      }));
      res.end(JSON.stringify({ ok: true, data: { board: {
        schema_version: "agent-session.board.v1", record_schema: "agent-session.board-record.v1",
        machine, records, skipped_count: 0,
      } } }));
      return;
    }
    if (req.method === "POST" && req.url === "/coordination/messages/receive/v1") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const message = JSON.parse(Buffer.concat(chunks).toString()) as { message_id: string; to: unknown };
      received.push({ ingressToken: req.headers["x-agent-session-relay-token"], message });
      res.end(JSON.stringify({
        schema_version: "agent-session.remote-delivery.v1", state: "delivered", message_id: message.message_id,
        recipient: message.to, persisted_at_epoch: Math.floor(Date.now() / 1000),
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/sessions") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      creates.push(body);
      if (state.createNothing) {
        res.writeHead(state.createNothing.status);
        res.end(JSON.stringify({ ok: false, error: { code: state.createNothing.code, message: "failed", ...(state.createNothing.details ? { details: state.createNothing.details } : {}) } }));
        return;
      }
      // A lineage-aware daemon (agent-session 1.31.9+) records and echoes
      // the lineage, work, and role it was given.
      const session = {
        id: body.id, agent: body.agent, cwd: body.cwd, title: body.title ?? null,
        ...(body.agent === "agy" ? { model: "fixture-confirmed-model" } : {}),
        status: "running", session_incarnation: `inc-${String(body.id)}`, coordination_mode: "advisory", coordination_available: true,
        ...(state.echoLineage && body.lineage ? {
          lineage: { ...(body.lineage as object), parent_revision: 0 },
        } : {}),
        ...(state.echoLineage && body.work ? { work: body.work } : {}),
        ...(state.echoLineage && body.role ? { role: body.role } : {}),
        ...(Object.hasOwn(body, "workspace") ? { workspace: body.workspace } : {}),
        ...(Object.hasOwn(body, "launch_env") ? { launch_env: body.launch_env } : {}),
        ...(body.origin ? { origin: body.origin } : {}),
        ...(body.session_mode ? { session_mode: body.session_mode } : {}),
      };
      if (state.createFailure === "drop-then-appear") {
        // The session shows up only on a later list, as one serve is still starting.
        listCalls = 0;
        pendingSession = session;
        req.socket.destroy();
        return;
      }
      sessions.push(session);
      if (state.createFailure === "drop") {
        req.socket.destroy();
        return;
      }
      if (state.createFailure) {
        res.writeHead(state.createFailure.status);
        res.end(JSON.stringify({ ok: false, error: { code: state.createFailure.code, message: "unknown" } }));
        return;
      }
      if (state.createHold) await state.createHold;
      res.writeHead(201);
      res.end(JSON.stringify({ ok: true, data: { session } }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false, error: { code: "not-found", message: "not found" } }));
  });
  return { server, creates, received, sessions, state, history, listCalls: () => listCalls, listStarted: () => listStarted };
}

async function fixture(options: EdgeServerOptions = {}, attestedCreate = false, successionStop = false, resumeMove = false) {
  const ownerToken = "browser-tess";
  const otherMachine = "cedar";
  const dir = mkdtempSync(join(tmpdir(), "owned-create-test-"));
  const db = join(dir, "access.sqlite");
  const source = daemon("summit", "source-operator", [
    { id: "dispatcher", agent: "claude", status: "running", session_incarnation: "disp-inc", coordination_mode: "advisory", coordination_available: true, repo_name: "legacy-root" },
    { id: "unowned", agent: "claude", status: "running", session_incarnation: "unowned-inc" },
  ]);
  const other = daemon("cedar", "cedar-operator", []);
  const viewerOnly = daemon("maple", "maple-operator", []);
  const sourceAddr = await listenOnLoopback(source.server);
  const otherAddr = await listenOnLoopback(other.server);
  const viewerAddr = await listenOnLoopback(viewerOnly.server);
  const access = new AccessStore(db);
  access.claimSession({ principalId: "tess", machine: "summit", sessionId: "dispatcher", incarnation: "disp-inc" });
  access.close();
  const config = makeEdgeConfig({
    openAccess: false, multiUser: true, accessDbPath: db,
    ...(options.board ? { board: { dbPath: join(dir, "board.sqlite"), retention: "3d" as const } } : {}),
    ...(attestedCreate ? { attestedCreateEnabled: true } : {}),
    ...(successionStop ? { successionStopEnabled: true } : {}),
    ...(resumeMove ? { resumeMove: true } : {}),
    principals: [
      ...(options.board ? [{ id: "tester-reader", token: "", managedCredential: true, machines: ["summit", "cedar"], permissions: [] }] : []),
      { id: "tess", token: ownerToken, machines: ["summit", otherMachine], permissions: [] },
      { id: "dana", token: "browser-dana", machines: ["summit", "maple"], permissions: [] },
    ],
    machines: [
      { name: "summit", url: sourceAddr.base, token: "source-operator" },
      { name: otherMachine, url: otherAddr.base, token: "cedar-operator" },
      { name: "maple", url: viewerAddr.base, token: "maple-operator" },
    ],
    coordinationRelays: [
      { machine: "summit", token: "source-relay", ingress_token: "source-ingress" },
      { machine: "cedar", token: "cedar-relay", ingress_token: "cedar-ingress" },
    ],
  });
  // The one-second default would drop `repo_name` on a loaded machine.
  const edgeOptions = { callerListTimeoutMs: 60_000, ...options };
  const edge = createEdgeServer(config, edgeOptions);
  const { base } = await listenOnLoopback(edge);
  return {
    base, source, other, viewerOnly, dir, db, ownerToken, otherMachine, config, edgeOptions,
    cleanup: async () => {
      await Promise.all([edge, source.server, other.server, viewerOnly.server].map((server) => new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("coordination routes reject missing and duplicate relay authorization before parsing", async () => {
  const f = await fixture({}, true, true, true);
  try {
    const routes = [
      ["POST", "/api/coordination/sessions/v1"],
      ["POST", "/api/coordination/resume-move/v1"],
      ["POST", "/api/coordination/prompter/v1/messages"],
      ["GET", "/api/coordination/attested-create/v1"],
      ["POST", "/api/coordination/sessions/summit/dispatcher/stop/v1"],
    ];
    for (const [method, path] of routes) {
      for (const headers of [[], ["Authorization", "Bearer source-relay", "authorization", "Bearer source-relay"]]) {
        const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = request(`${f.base}${path}`, { method, headers: [...headers, "Host", "localhost", "Content-Length", "1"] }, res => {
            const chunks: Buffer[] = [];
            res.on("data", chunk => chunks.push(chunk));
            res.on("end", () => { resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString() }); req.destroy(); });
          });
          req.on("error", reject);
          req.setTimeout(2000, () => req.destroy(new Error("response waited for request body")));
          req.flushHeaders();
        });
        assert.equal(result.status, 401, `${method} ${path} with ${headers.length / 2} authorization headers`);
        if (path === "/api/coordination/resume-move/v1") assert.equal(JSON.parse(result.body).error.code, "resume-move-unavailable");
      }
    }
  } finally { await f.cleanup(); }
});

const caller = { source_session_id: "dispatcher", source_incarnation: "disp-inc" };

async function create(base: string, body: unknown, token = "source-relay") {
  const response = await fetch(`${base}/api/coordination/sessions/v1`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

async function listSessions(base: string, token: string, machines: string): Promise<any[]> {
  const response = await fetch(`${base}/api/sessions?machines=${machines}`, { headers: { authorization: `Bearer ${token}` } });
  const body = await response.json() as any;
  return body.data.sessions;
}

async function listIds(base: string, token: string, machines: string): Promise<string[]> {
  return (await listSessions(base, token, machines)).map((session: any) => session.id);
}

type RelayIdentity = { machine: string; session_id: string; session_incarnation: string };

async function boardView(base: string, token: string): Promise<BoardView> {
  const response = await fetch(`${base}/api/board?machine=cedar&state=live`, { headers: { authorization: `Bearer ${token}` } });
  const body = await response.json() as { data: { board: BoardView } };
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.data.board;
}

async function assertPeer(base: string, token: string, from: RelayIdentity, peer: RelayIdentity) {
  const query = new URLSearchParams({ source_session_id: from.session_id, source_incarnation: from.session_incarnation });
  const response = await fetch(`${base}/api/coordination/peers/v1?${query}`, { headers: { authorization: `Bearer ${token}` } });
  const body = await response.json() as { peers: Array<RelayIdentity & { messaging_supported: boolean }> };
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body.peers.filter(row => row.machine === peer.machine), [{
    ...peer, runtime_status: "running", messaging_supported: true, messaging_unavailable_reason: null,
  }]);
}

async function relayMessage(base: string, token: string, from: RelayIdentity, to: RelayIdentity, body: string, replyTo?: string) {
  const now = Math.floor(Date.now() / 1000);
  const message = {
    schema_version: "agent-session.remote-message.v1", message_id: randomUUID(), from, to, body,
    body_sha256: createHash("sha256").update(body).digest("hex"), created_at_epoch: now, expires_at_epoch: now + 60,
    ...(replyTo ? { reply_to: replyTo, reply_depth: 1 } : { reply_depth: 0 }),
  };
  const response = await fetch(`${base}/api/coordination/relay/v1`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(message),
  });
  const receipt = await response.json() as { message_id: string; recipient: RelayIdentity; state: string };
  assert.equal(response.status, 200, JSON.stringify(receipt));
  assert.equal(receipt.state, "delivered");
  assert.equal(receipt.message_id, message.message_id);
  assert.deepEqual(receipt.recipient, to);
  return message;
}

test("a restarted edge recovers an authorized create for the owner's board, peers, and two-way messaging", { timeout: 60_000 }, async (t) => {
  // The test limit is the only deadline: its signal ends the wait.
  const until = async (check: () => boolean | Promise<boolean>) => { while (!await check()) await sleep(10, undefined, { signal: t.signal }); };
  const f = await fixture();
  let release!: () => void;
  f.other.state.createHold = new Promise<void>(resolve => { release = resolve; });
  f.other.state.echoLineage = true;
  const config = {
    ...f.config,
    board: { dbPath: join(f.dir, "board.sqlite"), retention: "3d" as const },
    principals: f.config.principals.map(principal => principal.id === "dana"
      ? { ...principal, machines: [...principal.machines, "cedar"] } : principal),
  };
  const script = `import { createEdgeServer } from './packages/edge/src/server.ts';
    const server = createEdgeServer(JSON.parse(process.argv[1]));
    server.listen(0, '127.0.0.1', () => console.log('READY ' + server.address().port));`;
  const child = spawn(process.execPath, ['--conditions=source', '--input-type=module', '-e', script, JSON.stringify(config)],
    { cwd: join(import.meta.dirname, '../../..'), stdio: ['ignore', 'pipe', 'pipe'] });
  let restarted: ReturnType<typeof createEdgeServer> | undefined;
  let pending: Promise<unknown> | undefined;
  try {
    let output = '';
    const port = await new Promise<number>((resolve, reject) => {
      child.stdout.on('data', chunk => { output += chunk; const match = /READY (\d+)/.exec(output); if (match) resolve(Number(match[1])); });
      child.once('exit', () => reject(new Error('edge exited before readiness')));
    });
    pending = create(`http://127.0.0.1:${port}`, { ...caller, machine: "cedar", session: { agent: "claude", cwd: "/tmp", lineage: childLineage } }).catch(() => {});
    await until(() => f.other.creates.length > 0);
    assert.equal(f.other.creates.length, 1);
    const id = String(f.other.creates[0]!.id);
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    f.other.sessions.push({ id: "lineage-only", status: "running", session_incarnation: "orphan-inc", lineage: childLineage });
    const existing = new AccessStore(f.db);
    try {
      assert.equal(existing.sessionGrant("cedar", id), undefined);
      assert.ok(existing.pendingSessionClaims().some(claim => claim.machine === "cedar" && claim.sessionId === id && claim.principalId === "tess"));
      existing.claimSession({ principalId: "dana", machine: "cedar", sessionId: "already-owned", incarnation: "existing-inc" });
    } finally { existing.close(); }
    f.other.sessions.push({ id: "already-owned", status: "running", session_incarnation: "other-inc", lineage: childLineage });
    restarted = createEdgeServer(config, f.edgeOptions);
    const { base } = await listenOnLoopback(restarted);
    let grant: ReturnType<AccessStore["sessionGrant"]>;
    await until(() => {
      const store = new AccessStore(f.db);
      try { grant = store.sessionGrant("cedar", id); } finally { store.close(); }
      return grant !== undefined;
    });
    assert.equal(grant?.principalId, "tess");
    assert.equal(grant?.incarnation, `inc-${id}`);
    assert.equal(grant?.dispatcher?.machine, "summit");
    assert.equal(grant?.dispatcher?.sessionId, "dispatcher");
    let board!: BoardView;
    // The pre-crash snapshot may have been written before the child appeared.
    await until(async () => {
      board = await boardView(base, f.ownerToken);
      return board.records.some(row => row.session_id === id);
    });
    assert.deepEqual(board.records.map(row => [row.session_id, row.session_incarnation, row.console_owner, row.messaging_supported]),
      [[id, `inc-${id}`, "tess", true]]);
    const viewerBoard = await boardView(base, "browser-dana");
    assert.deepEqual(viewerBoard.records.map(row => [row.session_id, row.console_owner]), [["already-owned", "dana"]]);

    const parent = { machine: "summit", session_id: caller.source_session_id, session_incarnation: caller.source_incarnation };
    const recovered = { machine: "cedar", session_id: id, session_incarnation: `inc-${id}` };
    await assertPeer(base, "source-relay", parent, recovered);
    await assertPeer(base, "cedar-relay", recovered, parent);

    const outbound = await relayMessage(base, "source-relay", parent, recovered, "Work is ready to review.");
    assert.deepEqual(f.other.received, [{ ingressToken: "cedar-ingress", message: outbound }]);
    const reply = await relayMessage(base, "cedar-relay", recovered, parent, "Review received.", outbound.message_id);
    assert.deepEqual(f.source.received, [{ ingressToken: "source-ingress", message: reply }]);
    const verify = new AccessStore(f.db);
    try {
      assert.equal(verify.sessionGrant("cedar", "lineage-only"), undefined);
      assert.equal(verify.sessionGrant("cedar", "already-owned")?.principalId, "dana");
      assert.equal(verify.sessionGrant("cedar", "already-owned")?.incarnation, "existing-inc");
    } finally { verify.close(); }
    assert.equal(f.other.creates.length, 1);
  } finally {
    child.kill('SIGKILL');
    release();
    await pending;
    await restarted?.shutdown();
    await f.cleanup();
  }
});

test("recovery refuses invalid pending claims and never rebinds an owner", async () => {
  const f = await fixture();
  const now = Date.now();
  const variants = [
    { id: "missing-parent", parentId: "absent" },
    { id: "stale-parent", parentIncarnation: "old-inc" },
    { id: "foreign-parent", parentId: "other-parent" },
    { id: "wrong-parent-machine", lineage: { ...childLineage, opener: { ...callerRef, machine: "elsewhere" } } },
    { id: "wrong-parent-id", lineage: { ...childLineage, opener: { ...callerRef, session_id: "another" } } },
    { id: "wrong-id", actualId: "different-id" },
    { id: "missing-lineage", lineage: {} },
    { id: "wrong-lineage", lineage: { ...childLineage, opener: { ...callerRef, session_incarnation: "old-inc" } } },
    { id: "wrong-via", lineage: { ...childLineage, starter: { kind: "session", via: "terminal" } } },
    { id: "missing-incarnation", incarnation: "" },
    { id: "stopped", status: "stopped" },
    { id: "expired", expiresAt: now - 1 },
    { id: "already-owned", owned: true },
    { id: "owned-same", ownedSelf: true },
    { id: "valid" },
    // The opener names the creator for good; the parent has since moved.
    { id: "reparented", lineage: { ...childLineage, parent: { ...callerRef, session_id: "new-parent" }, parent_revision: 1 } },
  ];
  const store = new AccessStore(f.db);
  try {
    store.claimSession({ principalId: "dana", machine: "summit", sessionId: "other-parent", incarnation: "disp-inc" });
    for (const item of variants) {
      store.savePendingSessionClaim({ machine: "cedar", sessionId: item.id, principalId: "tess", parentMachine: "summit",
        parentId: item.parentId ?? "dispatcher", parentIncarnation: item.parentIncarnation ?? "disp-inc", operationId: item.id,
        startMark: {}, expiresAt: item.expiresAt ?? now + 60_000 });
      if (item.owned) store.claimSession({ principalId: "dana", machine: "cedar", sessionId: item.id, incarnation: "existing" });
      if (item.ownedSelf) store.claimSession({ principalId: "tess", machine: "cedar", sessionId: item.id, incarnation: `inc-${item.id}` });
      f.other.sessions.push({ id: item.actualId ?? item.id, status: item.status ?? "running", session_incarnation: item.incarnation ?? `inc-${item.id}`,
        lineage: item.lineage ?? childLineage });
    }
  } finally { store.close(); }
  const restarted = createEdgeServer(f.config, f.edgeOptions);
  try {
    await listenOnLoopback(restarted);
    let valid;
    for (let n = 0; n < 100; n++) {
      const check = new AccessStore(f.db);
      try { valid = check.sessionGrant("cedar", "valid"); } finally { check.close(); }
      if (valid) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(valid?.principalId, "tess");
    const check = new AccessStore(f.db);
    try {
      assert.equal(check.sessionGrant("cedar", "reparented")?.principalId, "tess", "a re-parented child is still claimed by its opener's owner");
      for (const item of variants.filter(item => item.id !== "valid" && item.id !== "reparented" && !item.owned && !item.ownedSelf)) assert.equal(check.sessionGrant("cedar", item.id), undefined, item.id);
      assert.equal(check.sessionGrant("cedar", "already-owned")?.principalId, "dana");
      assert.equal(check.sessionGrant("cedar", "already-owned")?.incarnation, "existing");
      assert.equal(check.pendingSessionClaims().some(item => item.sessionId === "valid" || item.sessionId === "expired" || item.sessionId === "owned-same"), false);
    } finally { check.close(); }
  } finally {
    await new Promise<void>(resolve => { restarted.closeAllConnections(); restarted.close(() => resolve()); });
    await f.cleanup();
  }
});

test("recovery shortens an absent child's claim without extending it on later sweeps", async () => {
  const f = await fixture({ pendingRecoveryIntervalMs: 30 });
  const before = Date.now();
  const store = new AccessStore(f.db);
  try {
    store.savePendingSessionClaim({ machine: "cedar", sessionId: "absent", principalId: "tess", parentMachine: "summit",
      parentId: "dispatcher", parentIncarnation: "disp-inc", operationId: "operation", startMark: {}, expiresAt: before + 24 * 60 * 60_000 });
  } finally { store.close(); }
  const restarted = createEdgeServer(f.config, f.edgeOptions);
  try {
    await listenOnLoopback(restarted);
    let firstExpiry: number | undefined;
    for (let n = 0; n < 100; n++) {
      const check = new AccessStore(f.db);
      try { firstExpiry = check.pendingSessionClaims().find(item => item.sessionId === "absent")?.expiresAt; }
      finally { check.close(); }
      if (firstExpiry && firstExpiry <= before + 5 * 60_000 + 1000) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(firstExpiry && firstExpiry > before && firstExpiry <= before + 5 * 60_000 + 1000);
    const firstCalls = f.other.listCalls();
    for (let n = 0; n < 100 && f.other.listCalls() <= firstCalls; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.other.listCalls() > firstCalls);
    const check = new AccessStore(f.db);
    try { assert.equal(check.pendingSessionClaims().find(item => item.sessionId === "absent")?.expiresAt, firstExpiry); }
    finally { check.close(); }
  } finally {
    await new Promise<void>(resolve => { restarted.closeAllConnections(); restarted.close(() => resolve()); });
    await f.cleanup();
  }
});

test("a failed session list preserves the pending claim expiry", async () => {
  const f = await fixture({ pendingRecoveryIntervalMs: 30 });
  f.other.state.failList = true;
  const expiry = Date.now() + 24 * 60 * 60_000;
  const store = new AccessStore(f.db);
  try {
    store.savePendingSessionClaim({ machine: "cedar", sessionId: "unavailable", principalId: "tess", parentMachine: "summit",
      parentId: "dispatcher", parentIncarnation: "disp-inc", operationId: "operation", startMark: {}, expiresAt: expiry });
  } finally { store.close(); }
  const restarted = createEdgeServer(f.config, f.edgeOptions);
  try {
    await listenOnLoopback(restarted);
    for (let n = 0; n < 100 && f.other.listCalls() < 2; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.other.listCalls() >= 2);
    const check = new AccessStore(f.db);
    try { assert.equal(check.pendingSessionClaims().find(item => item.sessionId === "unavailable")?.expiresAt, expiry); }
    finally { check.close(); }
  } finally {
    await new Promise<void>(resolve => { restarted.closeAllConnections(); restarted.close(() => resolve()); });
    await f.cleanup();
  }
});

test("recovery removes a claim when another principal owns the child", async () => {
  const f = await fixture();
  const store = new AccessStore(f.db);
  try {
    store.savePendingSessionClaim({ machine: "cedar", sessionId: "foreign", principalId: "tess", parentMachine: "summit",
      parentId: "dispatcher", parentIncarnation: "disp-inc", operationId: "operation", startMark: {}, expiresAt: Date.now() + 60_000 });
    store.savePendingSessionClaim({ machine: "cedar", sessionId: "probe", principalId: "tess", parentMachine: "summit", parentId: "dispatcher", parentIncarnation: "disp-inc", operationId: "probe", startMark: {}, expiresAt: Date.now() + 60_000 });
    store.claimSession({ principalId: "dana", machine: "cedar", sessionId: "foreign", incarnation: "existing" });
  } finally { store.close(); }
  const restarted = createEdgeServer(f.config, f.edgeOptions);
  try {
    await listenOnLoopback(restarted);
    for (let n = 0; n < 100 && f.other.listCalls() === 0; n++) await new Promise(resolve => setTimeout(resolve, 10));
    const check = new AccessStore(f.db);
    try {
      assert.equal(check.pendingSessionClaims().some(item => item.sessionId === "foreign"), false);
      assert.equal(check.sessionGrant("cedar", "foreign")?.principalId, "dana");
    } finally { check.close(); }
  } finally {
    await new Promise<void>(resolve => { restarted.closeAllConnections(); restarted.close(() => resolve()); });
    await f.cleanup();
  }
});

test("periodic recovery claims a pending child that appears after startup", async () => {
  const f = await fixture({ pendingRecoveryIntervalMs: 30 });
  const store = new AccessStore(f.db);
  try {
    store.savePendingSessionClaim({ machine: "cedar", sessionId: "delayed", principalId: "tess", parentMachine: "summit",
      parentId: "dispatcher", parentIncarnation: "disp-inc", operationId: "operation", startMark: {}, expiresAt: Date.now() + 60_000 });
  } finally { store.close(); }
  const restarted = createEdgeServer(f.config, f.edgeOptions);
  try {
    await listenOnLoopback(restarted);
    for (let n = 0; n < 100 && f.other.listCalls() === 0; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.other.listCalls() > 0);
    f.other.sessions.push({ id: "delayed", status: "running", session_incarnation: "child-inc", lineage: childLineage });
    let grant;
    for (let n = 0; n < 100; n++) {
      const check = new AccessStore(f.db);
      try { grant = check.sessionGrant("cedar", "delayed"); } finally { check.close(); }
      if (grant) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(grant?.principalId, "tess");
    assert.equal(grant?.incarnation, "child-inc");
    assert.ok(f.other.listCalls() >= 2);
  } finally {
    await new Promise<void>(resolve => { restarted.closeAllConnections(); restarted.close(() => resolve()); });
    await f.cleanup();
  }
});

test("recovery refuses a destination disabled during its snapshot", async () => {
  const f = await fixture();
  const store = new AccessStore(f.db);
  try {
    store.savePendingSessionClaim({ machine: "cedar", sessionId: "late-disable", principalId: "tess", parentMachine: "summit",
      parentId: "dispatcher", parentIncarnation: "disp-inc", operationId: "operation", startMark: {}, expiresAt: Date.now() + 60_000 });
  } finally { store.close(); }
  f.other.sessions.push({ id: "late-disable", status: "running", session_incarnation: "child-inc", lineage: childLineage });
  f.other.state.listDelayMs = 300;
  const restarted = createEdgeServer(f.config, f.edgeOptions);
  try {
    await listenOnLoopback(restarted);
    for (let n = 0; n < 100 && f.other.listStarted() === 0; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.other.listStarted() > 0);
    const prefs = new MachinePreferencesStore(f.db);
    try { prefs.write("tess", "cedar", false, "test disable", "maintainer"); } finally { prefs.close(); }
    for (let n = 0; n < 100 && f.other.listCalls() === 0; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(f.other.listCalls() > 0);
    await new Promise(resolve => setTimeout(resolve, 50));
    const check = new AccessStore(f.db);
    try { assert.equal(check.sessionGrant("cedar", "late-disable"), undefined); } finally { check.close(); }
  } finally {
    await new Promise<void>(resolve => { restarted.closeAllConnections(); restarted.close(() => resolve()); });
    await f.cleanup();
  }
});

test("a definitive create refusal settles its pending claim", async () => {
  const f = await fixture();
  try {
    f.other.state.createNothing = { status: 409, code: "cwd-unavailable" };
    const result = await create(f.base, { ...caller, machine: "cedar", session: { agent: "claude", cwd: "/missing", lineage: childLineage } });
    assert.equal(result.status, 409);
    const store = new AccessStore(f.db);
    try { assert.deepEqual(store.pendingSessionClaims(), []); } finally { store.close(); }
  } finally { await f.cleanup(); }
});

for (const [code, status, details] of [
  ["session-mode-unsupported", 422, { reason_code: "structured-not-available" }],
  ["invalid-session-mode", 400], ["session-mode-not-selectable", 400],
  ["session-mode-resume-unsupported", 422], ["session-mode-config-invalid", 422],
] as const) test(`a ${code} refusal settles its pending claim after one create`, async () => {
  const f = await fixture();
  try {
    f.other.state.createNothing = { status, code, details };
    const result = await create(f.base, { ...caller, machine: "cedar", session: { agent: "claude", cwd: "/tmp", session_mode: "structured", lineage: childLineage } });
    assert.equal(result.status, status);
    assert.equal(result.body.error.code, code);
    assert.deepEqual(result.body.error.details, details);
    assert.equal(f.other.creates.length, 1, "no second create with another mode");
    const store = new AccessStore(f.db);
    try { assert.deepEqual(store.pendingSessionClaims(), []); } finally { store.close(); }
  } finally { await f.cleanup(); }
});

test("a proven capacity refusal settles its pending claim", async () => {
  const f = await fixture();
  try {
    f.other.state.createNothing = { status: 429, code: "session-capacity-exceeded",
      details: { max_active_sessions: 2, active_sessions: 2, retryable: true, recovery: { safe_to_retry: true } } };
    const result = await create(f.base, { ...caller, machine: "cedar", session: { agent: "claude", cwd: "/tmp", lineage: childLineage } });
    assert.equal(result.status, 429);
    const store = new AccessStore(f.db);
    try { assert.deepEqual(store.pendingSessionClaims(), []); } finally { store.close(); }
  } finally { await f.cleanup(); }
});

test("an inconsistent capacity refusal retains its pending claim", async () => {
  const f = await fixture();
  try {
    f.other.state.createNothing = { status: 429, code: "session-capacity-exceeded",
      details: { max_active_sessions: 2, active_sessions: 1, retryable: true, recovery: { safe_to_retry: true } } };
    const result = await create(f.base, { ...caller, machine: "cedar", session: { agent: "claude", cwd: "/tmp", lineage: childLineage } });
    assert.equal(result.status, 429);
    const store = new AccessStore(f.db);
    try { assert.equal(store.pendingSessionClaims().length, 1); } finally { store.close(); }
  } finally { await f.cleanup(); }
});

test("pending claim limit refuses creates before contacting the daemon", async () => {
  const f = await fixture();
  const store = new AccessStore(f.db);
  try {
    for (let n = 0; n < 128; n++) store.savePendingSessionClaim({ machine: "cedar", sessionId: `pending-${n}`,
      principalId: "tess", parentMachine: "summit", parentId: "dispatcher", parentIncarnation: "disp-inc",
      operationId: `operation-${n}`, startMark: {}, expiresAt: Date.now() + 60_000 });
  } finally { store.close(); }
  try {
    const result = await create(f.base, { ...caller, machine: "cedar", session: { agent: "claude", cwd: "/tmp", lineage: childLineage } });
    assert.equal(result.status, 503);
    assert.equal(f.other.creates.length, 0);
  } finally { await f.cleanup(); }
});

test("a conflicting pending row cannot starve later claims or multiply snapshot reads", async () => {
  const f = await fixture();
  const store = new AccessStore(f.db);
  try {
    store.claimProvider("dana", "cedar", "codex", "foreign-provider");
    for (const id of ["corrupt", "conflict", "valid-later"]) {
      store.savePendingSessionClaim({ machine: "cedar", sessionId: id, principalId: "tess", parentMachine: "summit",
        parentId: "dispatcher", parentIncarnation: "disp-inc", operationId: id, startMark: {}, expiresAt: Date.now() + 60_000 });
      f.other.sessions.push({ id, status: "running", session_incarnation: `inc-${id}`, lineage: childLineage,
        ...(id === "conflict" ? { provider_resume: { provider: "codex", session_id: "foreign-provider" } } : {}) });
    }
  } finally { store.close(); }
  const db = new DatabaseSync(f.db);
  try { db.prepare("UPDATE pending_session_claim SET start_mark = ? WHERE session_id = ?").run("{", "corrupt"); }
  finally { db.close(); }
  const restarted = createEdgeServer(f.config, f.edgeOptions);
  try {
    await listenOnLoopback(restarted);
    let grant;
    for (let n = 0; n < 100; n++) {
      const check = new AccessStore(f.db);
      try { grant = check.sessionGrant("cedar", "valid-later"); } finally { check.close(); }
      if (grant) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(grant?.principalId, "tess");
    assert.equal(f.other.listCalls(), 1);
  } finally {
    await new Promise<void>(resolve => { restarted.closeAllConnections(); restarted.close(() => resolve()); });
    await f.cleanup();
  }
});

test("an owned session starts a child session claimed for its own owner", async () => {
  const f = await fixture();
  try {
    const result = await create(f.base, {
      ...caller, session: { agent: "claude", cwd: "/work/repo", title: "Child task", prompt: "do the thing" },
    });
    assert.equal(result.status, 201);
    assert.equal(result.body.ok, true);
    const child = result.body.data.session;
    assert.equal(f.source.creates.length, 1);
    assert.equal(f.source.creates[0].id, child.id);
    assert.equal(f.source.creates[0].prompt, "do the thing");
    assert.match(child.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(await listIds(f.base, "browser-tess", "summit"), ["dispatcher", child.id]);
    assert.deepEqual(await listIds(f.base, "browser-dana", "summit"), []);
    const attach = await fetch(`${f.base}/api/sessions/summit/${child.id}/glance`, { headers: { authorization: "Bearer browser-dana" } });
    assert.equal(attach.status, 404);
  } finally { await f.cleanup(); }
});

test("the child session may start on another machine the owner is permitted", async () => {
  const f = await fixture();
  try {
    const result = await create(f.base, { ...caller, machine: "cedar", session: { agent: "codex", cwd: "/w" } });
    assert.equal(result.status, 201);
    assert.equal(f.source.creates.length, 0);
    assert.equal(f.other.creates.length, 1);
    assert.deepEqual(await listIds(f.base, "browser-tess", "cedar"), [result.body.data.session.id]);
  } finally { await f.cleanup(); }
});

test("a coordinated create forwards session_mode unchanged and returns the confirmed mode", async () => {
  const f = await fixture();
  try {
    const structured = await create(f.base, { ...caller, session: { agent: "claude", cwd: "/w", session_mode: "structured" } });
    assert.equal(structured.status, 201);
    assert.equal(structured.body.data.session.session_mode, "structured");
    const omitted = await create(f.base, { ...caller, session: { agent: "claude", cwd: "/w" } });
    assert.equal(omitted.status, 201);
    assert.equal(Object.hasOwn(omitted.body.data.session, "session_mode"), false, "an unreported mode stays visible as missing");
    assert.equal(f.source.creates[0]!.session_mode, "structured");
    assert.equal(Object.hasOwn(f.source.creates[1]!, "session_mode"), false);
    assert.equal((await create(f.base, { ...caller, session: { agent: "claude", cwd: "/w", session_mode: true } })).body.error.code, "invalid-request");
    assert.equal(f.source.creates.length, 2);
  } finally { await f.cleanup(); }
});

test("a coordinated create returns the daemon-confirmed model", async () => {
  const f = await fixture();
  try {
    const result = await create(f.base, {
      ...caller, machine: f.otherMachine, session: { agent: "agy", cwd: "/fixture" },
    });
    assert.equal(result.status, 201);
    assert.equal(f.other.creates.length, 1);
    assert.equal(result.body.data.session.model, "fixture-confirmed-model");
  } finally { await f.cleanup(); }
});

for (const [name, launch_env, agent = "codex"] of [
  ["literal values", {
    AGENT_RUNTIME_SUPPRESS_MEMORY: "1",
    AGENT_RUNTIME_SUPPRESS_HEALTH: "",
    AGENT_RUNTIME_CUSTOM_SWITCH: "  a=b=$(literal)  ",
  }],
  ["agy model and forge principal", {
    AGENT_SESSION_AGY_MODEL: "fixture-model",
    FORGE_IDENTITY_PRINCIPAL: "fixture-worker",
  }, "agy"],
  ["empty map", {}],
  ["absent map", undefined],
] as const) {
  test(`a coordinated create preserves public launch_env with ${name}`, async () => {
    const f = await fixture();
    try {
      const result = await create(f.base, {
        ...caller, machine: f.otherMachine,
        session: {
          agent, ...(launch_env !== undefined ? { launch_env } : {}),
          env: { PRIVATE_TOKEN: "fixture-only" }, environment: { PRIVATE_TOKEN: "fixture-only" },
          credentials: { token: "fixture-only" }, private_extra: "fixture-only",
        },
      });
      assert.equal(result.status, 201);
      assert.equal(f.source.creates.length, 0);
      assert.equal(f.other.creates.length, 1, "one request must create only one synthetic session");
      const forwarded = f.other.creates[0]!;
      assert.deepEqual(forwarded.launch_env, launch_env, "the target receives the exact map");
      assert.equal(Object.hasOwn(forwarded, "launch_env"), launch_env !== undefined);
      const child = result.body.data.session;
      assert.deepEqual(child.launch_env, launch_env, "the daemon confirmation survives projection");
      assert.equal(Object.hasOwn(child, "launch_env"), launch_env !== undefined);
      for (const field of ["env", "environment", "credentials", "private_extra"]) {
        assert.equal(Object.hasOwn(forwarded, field), false);
        assert.equal(Object.hasOwn(child, field), false);
      }
      const listed = await listSessions(f.base, f.ownerToken, f.otherMachine);
      assert.equal(listed.length, 1);
      assert.equal(listed[0].id, child.id);
      assert.deepEqual(listed[0].launch_env, launch_env);
      assert.equal(Object.hasOwn(listed[0], "launch_env"), launch_env !== undefined);
    } finally { await f.cleanup(); }
  });
}

test("malformed or private launch_env is refused before creating a session", async () => {
  const f = await fixture();
  try {
    for (const launch_env of [null, [], "bad", { PRIVATE_TOKEN: "fixture-only" },
      { AGENT_SESSION_AGY_MODEL_EXTRA: "fixture-model" }, { FORGE_IDENTITY_PRINCIPAL_EXTRA: "fixture-worker" },
      { AGENT_RUNTIME_API_KEY: "fixture-only" }, { AGENT_RUNTIME_SUPPRESS_MEMORY: 1 },
      { AGENT_RUNTIME_SUPPRESS_MEMORY: "bad\nvalue" },
      { AGENT_RUNTIME_SUPPRESS_MEMORY: "é".repeat(513) },
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`AGENT_RUNTIME_SWITCH_${i}`, "1"])),
    ]) {
      const result = await create(f.base, { ...caller, machine: f.otherMachine, session: { agent: "codex", launch_env } });
      assert.equal(result.status, 400);
      assert.equal(result.body.error.code, "invalid-request");
    }
    assert.equal(f.source.creates.length + f.other.creates.length, 0);
  } finally { await f.cleanup(); }
});

test("the child session carries the console's account and agent argument selection", async () => {
  const f = await fixture();
  try {
    // The fake daemon does not confirm account bindings, so the edge answers
    // 502 after forwarding, as the browser route does; this checks what the
    // daemon was asked to create.
    await create(f.base, {
      ...caller, session: { agent: "claude", account: "work", agent_args: ["--model", "opus"] },
    });
    await create(f.base, { ...caller, session: { agent: "codex", account: "spare" } });
    assert.deepEqual(f.source.creates.map(({ id: _id, ...body }) => body), [
      { agent: "claude", account: "work", agent_args: ["--model", "opus"] },
      { agent: "codex", account: "spare" },
    ]);
    const mismatched = await create(f.base, { ...caller, session: { agent: "claude", codex_account: "spare" } });
    assert.equal(mismatched.status, 400);
    assert.equal(mismatched.body.error.code, "invalid-request");
    assert.equal(f.source.creates.length, 2);
  } finally { await f.cleanup(); }
});

test("a relay create the account check refuses never reaches the daemon", async () => {
  const seen: unknown[] = [];
  const f = await fixture({ extensions: [{ id: "account-policy", checkSessionAccount: request => { seen.push(request); return request.account === "gone" ? "account is not registered" : undefined; } }] });
  try {
    const refused = await create(f.base, { ...caller, session: { agent: "claude", account: "gone" } });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "account-refused");
    assert.deepEqual(f.source.creates, []);
    await create(f.base, { ...caller, session: { agent: "codex", account: "spare" } });
    assert.equal(f.source.creates.length, 1, "an allowed account still starts");
    assert.deepEqual(seen, [{ machine: "summit", provider: "claude", account: "gone" }, { machine: "summit", provider: "codex", account: "spare" }]);
  } finally { await f.cleanup(); }
});

test("a caller without an ownership grant is refused before any create", async () => {
  const f = await fixture();
  try {
    const result = await create(f.base, {
      source_session_id: "unowned", source_incarnation: "unowned-inc", session: { agent: "claude" },
    });
    assert.equal(result.status, 403);
    assert.equal(result.body.error.code, "ownership-unknown");
    assert.equal(f.source.creates.length, 0);
  } finally { await f.cleanup(); }
});

test("the owner cannot be chosen and the request cannot widen the create", async () => {
  const f = await fixture();
  try {
    for (const body of [
      { ...caller, principal: "dana", session: { agent: "claude" } },
      { ...caller, session: { agent: "claude", id: "chosen-id" } },
      { ...caller, session: { agent: "claude", provider_resume_id: "p1" } },
      { ...caller, session: { agent: "claude", resume_id: "p1" } },
      { ...caller, session: { agent: 7 } },
      { ...caller, machine: 7, session: { agent: "claude" } },
      { ...caller, machine: "", session: { agent: "claude" } },
      { ...caller },
      { source_session_id: "dispatcher", session: { agent: "claude" } },
    ]) {
      const result = await create(f.base, body);
      assert.equal(result.status, 400, JSON.stringify(body));
      assert.equal(result.body.error.code, "invalid-request", JSON.stringify(body));
    }
    const stale = await create(f.base, { ...caller, source_incarnation: "old-inc", session: { agent: "claude" } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "session-incarnation-conflict");
    for (const machine of ["maple", "unknown"]) {
      const result = await create(f.base, { ...caller, machine, session: { agent: "claude" } });
      assert.equal(result.status, 403, machine);
      assert.equal(result.body.error.code, "machine-forbidden", machine);
    }
    assert.equal(f.source.creates.length + f.other.creates.length + f.viewerOnly.creates.length, 0);
  } finally { await f.cleanup(); }
});

test("a browser credential cannot start a child session through the relay", async () => {
  const f = await fixture();
  try {
    const result = await create(f.base, { ...caller, session: { agent: "claude" } }, "browser-tess");
    assert.equal(result.status, 401);
    assert.equal(f.source.creates.length, 0);
  } finally { await f.cleanup(); }
});

test("an oversize create body is refused as request-too-large, not invalid-request", async () => {
  const f = await fixture();
  try {
    // A valid caller and session padded past the 64 KiB body read limit: the
    // refusal must name the limit instead of collapsing into invalid-request.
    const result = await create(f.base, { ...caller, session: { agent: "claude", prompt: "x".repeat(70_000) } });
    assert.equal(result.status, 413);
    assert.equal(result.body.error.code, "request-too-large");
    assert.match(result.body.error.message, /65536/);
    assert.equal(f.source.creates.length, 0);
    // A small malformed body still returns the generic invalid-request.
    const malformed = await fetch(`${f.base}/api/coordination/sessions/v1`, {
      method: "POST",
      headers: { authorization: "Bearer source-relay", "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(malformed.status, 400);
    assert.equal(((await malformed.json()) as { error?: { code?: string } }).error?.code, "invalid-request");
    assert.equal(f.source.creates.length, 0);
  } finally { await f.cleanup(); }
});

test("the owner's list names the dispatching session of a child it started", async () => {
  const f = await fixture();
  try {
    const result = await create(f.base, { ...caller, session: { agent: "claude", cwd: "/w" } });
    const remote = await create(f.base, { ...caller, machine: "cedar", session: { agent: "codex", cwd: "/w" } });
    const browser = await fetch(`${f.base}/api/sessions/summit`, {
      method: "POST",
      headers: { authorization: "Bearer browser-tess", "content-type": "application/json", origin: f.base },
      body: JSON.stringify({ agent: "claude", cwd: "/w" }),
    });
    assert.equal(browser.status, 201);
    const browserId = (await browser.json() as any).data.session.id;
    const byId = new Map((await listSessions(f.base, "browser-tess", "summit,cedar")).map((s: any) => [s.id, s]));
    const dispatcher = { machine: "summit", session_id: "dispatcher", repo_name: "legacy-root" };
    assert.deepEqual(byId.get(result.body.data.session.id)?.dispatched_by, dispatcher);
    assert.deepEqual(byId.get(remote.body.data.session.id)?.dispatched_by, dispatcher);
    assert.equal("dispatched_by" in byId.get("dispatcher"), false);
    assert.equal("dispatched_by" in byId.get(browserId), false);
  } finally { await f.cleanup(); }
});

// The lineage the caller's daemon computes for a relayed start
// (nils-cli session-lineage-work-v2): the caller is the parent.
const LINEAGE_SCHEMA = "agent-session.session-lineage.v2";
const callerRef = { machine: "summit", session_id: "dispatcher", session_created_at: "2026-10-02T10:00:00Z", session_incarnation: "disp-inc" };
const childLineage = { schema_version: LINEAGE_SCHEMA, opener: callerRef, parent: callerRef, starter: { kind: "session", via: "console" } };
const rootLineage = { schema_version: LINEAGE_SCHEMA, parent: null, opener: null, starter: { kind: "operator", via: "console" } };
const work = { program: { provider: "github", repository: "example-org/agent-console", number: 1 }, issues: [], inherited: true };

for (const [name, lineage, role] of [
  ["child", childLineage, "reviewer"],
  ["root role", rootLineage, "domain-coordinator"],
] as const) {
  test(`a relayed ${name} preserves public workspace and authenticated origin`, async () => {
    const f = await fixture();
    try {
      const origin = { parent: { machine: callerRef.machine, session_id: callerRef.session_id } };
      const result = await create(f.base, {
        ...caller, machine: f.otherMachine, session: { agent: "codex", lineage, role, workspace: "project.alpha", origin },
      });
      assert.equal(result.status, 201, JSON.stringify(result.body));
      assert.equal(f.other.creates[0]!.workspace, "project.alpha");
      assert.deepEqual(f.other.creates[0]!.origin, origin);
      assert.equal(result.body.data.session.workspace, "project.alpha");
      assert.deepEqual(result.body.data.session.origin, origin);
      const sessions = await listSessions(f.base, f.ownerToken, f.otherMachine);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].workspace, "project.alpha", "the Workspace filter consumes this public field");
      assert.deepEqual(sessions[0].origin, origin);
    } finally { await f.cleanup(); }
  });
}

test("relayed workspace accepts public slug bounds and absent/null compatibility", async () => {
  const f = await fixture();
  try {
    for (const workspace of [undefined, null, "a", "0", "team-1", "a".repeat(64)]) {
      const result = await create(f.base, { ...caller, session: { agent: "codex", workspace } });
      assert.equal(result.status, 201);
      const forwarded = f.source.creates.at(-1)!;
      assert.equal(forwarded.workspace, workspace);
      assert.equal(Object.hasOwn(forwarded, "workspace"), workspace !== undefined);
      assert.equal(Object.hasOwn(forwarded, "origin"), false, "older daemons need not send origin");
    }
  } finally { await f.cleanup(); }
});

test("malformed workspace and forged origin never reach the target daemon", async () => {
  const f = await fixture();
  try {
    for (const workspace of ["", "A", "a_b", "a..b", "a.-b", "-a", "a.", "/private/path", "sk-example", "a".repeat(65), 1, {}, []]) {
      const result = await create(f.base, { ...caller, session: { agent: "codex", workspace } });
      assert.equal(result.status, 400, JSON.stringify(workspace));
    }
    for (const origin of [null, {}, { parent: null }, { parent: { machine: "other-host", session_id: callerRef.session_id } },
      { parent: { machine: callerRef.machine, session_id: "someone-else" } }]) {
      const result = await create(f.base, { ...caller, session: { agent: "codex", workspace: "project.alpha", origin } });
      assert.equal(result.status, 400, JSON.stringify(origin));
      assert.equal(result.body.error.code, "origin-invalid");
    }
    assert.equal(f.source.creates.length, 0);
    assert.equal(f.other.creates.length, 0);
  } finally { await f.cleanup(); }
});

test("a relayed start forwards the caller's lineage, work, and role to the target daemon", async () => {
  const f = await fixture();
  try {
    const result = await create(f.base, {
      ...caller, machine: "cedar", session: { agent: "claude", cwd: "/w", lineage: childLineage, work, role: null, title_mode: "pinned" },
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const { id: _id, ...forwarded } = f.other.creates[0]!;
    assert.deepEqual(forwarded, { agent: "claude", cwd: "/w", lineage: childLineage, work, role: null, title_mode: "pinned" });
    const root = await create(f.base, { ...caller, session: { agent: "codex", lineage: rootLineage, role: "domain-coordinator" } });
    assert.equal(root.status, 201);
    assert.deepEqual(f.source.creates[0]!.lineage, rootLineage, "a root start is forwarded as a root");
    assert.equal(f.source.creates[0]!.role, "domain-coordinator", "a root start may declare the domain-coordinator role");
    const reviewer = await create(f.base, {
      ...caller, machine: "cedar", session: { agent: "claude", lineage: childLineage, role: "reviewer", title_mode: "auto" },
    });
    assert.equal(reviewer.status, 201, JSON.stringify(reviewer.body));
    assert.equal(f.other.creates[1]!.role, "reviewer", "a non-coordinator role is forwarded");
    assert.equal(f.other.creates[1]!.title_mode, "auto", "automatic title mode is forwarded");
    const childCoordinator = await create(f.base, {
      ...caller, session: { agent: "codex", lineage: childLineage, role: "domain-coordinator" },
    });
    assert.equal(childCoordinator.status, 400);
    assert.equal(childCoordinator.body.error.code, "role-requires-root");
    const invalidRole = await create(f.base, {
      ...caller, session: { agent: "codex", lineage: childLineage, role: "invalid role" },
    });
    assert.equal(invalidRole.status, 400);
    assert.equal(invalidRole.body.error.code, "role-invalid");
    const invalidTitleMode = await create(f.base, {
      ...caller, session: { agent: "codex", lineage: childLineage, title_mode: "sometimes" },
    });
    assert.equal(invalidTitleMode.status, 400);
    assert.equal(invalidTitleMode.body.error.code, "title-mode-invalid");
    const bare = await create(f.base, { ...caller, session: { agent: "codex" } });
    assert.equal(bare.status, 201);
    for (const key of ["lineage", "work", "role", "title_mode"]) {
      assert.equal(Object.hasOwn(f.source.creates[1]!, key), false, `an older daemon relay sends no ${key}`);
    }
  } finally { await f.cleanup(); }
});

test("the owner's list shows the lineage, work, and role a lineage-aware daemon recorded", async () => {
  const f = await fixture();
  try {
    f.source.state.echoLineage = true;
    const child = await create(f.base, { ...caller, session: { agent: "claude", lineage: childLineage, work } });
    const coordinator = await create(f.base, { ...caller, session: { agent: "claude", lineage: rootLineage, role: "coordinator" } });
    const byId = new Map((await listSessions(f.base, "browser-tess", "summit")).map((s: any) => [s.id, s]));
    const listedChild = byId.get(child.body.data.session.id);
    assert.deepEqual(listedChild.lineage, { ...childLineage, parent_revision: 0 });
    assert.deepEqual(listedChild.work, work);
    assert.deepEqual(listedChild.dispatched_by, { machine: "summit", session_id: "dispatcher", repo_name: "legacy-root" },
      "the dispatcher mark stays as the fallback for older daemons");
    const listedCoordinator = byId.get(coordinator.body.data.session.id);
    assert.equal(listedCoordinator.role, "coordinator");
    assert.equal(listedCoordinator.lineage.parent, null);
    assert.equal("dispatched_by" in listedCoordinator, false);
  } finally { await f.cleanup(); }
});

test("a relayed lineage must name the calling session as its parent", async () => {
  const f = await fixture();
  try {
    for (const parent of [
      { ...callerRef, session_id: "someone-else" },
      { ...callerRef, session_incarnation: "old-inc" },
      { ...callerRef, machine: "cedar" },
      { machine: "summit", session_id: "dispatcher", session_created_at: "2026-10-02T10:00:00Z" },
      null,
    ]) {
      const result = await create(f.base, { ...caller, session: { agent: "claude", lineage: { ...childLineage, parent } } });
      assert.equal(result.status, 400, JSON.stringify(parent));
      assert.equal(result.body.error.code, "lineage-parent-mismatch", JSON.stringify(parent));
    }
    const foreignOnRoot = await create(f.base, {
      ...caller, session: { agent: "claude", lineage: { ...rootLineage, parent: { ...callerRef, session_id: "someone-else" } } },
    });
    assert.equal(foreignOnRoot.body.error.code, "lineage-parent-mismatch", "a parent is checked whatever the starter kind");
    const mainAgent = await create(f.base, {
      ...caller, session: { agent: "claude", lineage: { ...childLineage, parent: { ...callerRef, session_id: "x" }, starter: { kind: "main-agent", via: "console" } } },
    });
    assert.equal(mainAgent.body.error.code, "lineage-parent-mismatch");
    for (const lineage of ["root", 7, [], { ...childLineage, starter: "session" }]) {
      const result = await create(f.base, { ...caller, session: { agent: "claude", lineage } });
      assert.equal(result.status, 400, JSON.stringify(lineage));
      assert.equal(result.body.error.code, "lineage-invalid", JSON.stringify(lineage));
    }
    for (const role of ["invalid role", "", 1, {}]) {
      const result = await create(f.base, { ...caller, session: { agent: "claude", role } });
      assert.equal(result.status, 400, JSON.stringify(role));
      assert.equal(result.body.error.code, "role-invalid", JSON.stringify(role));
    }
    // Only a root start (`--no-parent`) may declare a coordinator, so a session
    // cannot make a coordinator inside its own tree.
    for (const session of [
      { agent: "claude", lineage: childLineage, role: "coordinator" },
      { agent: "claude", role: "coordinator" },
    ]) {
      const result = await create(f.base, { ...caller, session });
      assert.equal(result.status, 400, JSON.stringify(session));
      assert.equal(result.body.error.code, "role-requires-root", JSON.stringify(session));
    }
    const badWork = await create(f.base, { ...caller, session: { agent: "claude", work: "a/b#1" } });
    assert.equal(badWork.body.error.code, "work-ref-invalid");
    assert.equal(f.source.creates.length, 0, "nothing reaches the daemon");
  } finally { await f.cleanup(); }
});

test("a browser create starts a console root", async () => {
  const f = await fixture();
  try {
    const response = await fetch(`${f.base}/api/sessions/summit`, {
      method: "POST",
      headers: { authorization: "Bearer browser-tess", "content-type": "application/json", origin: f.base },
      body: JSON.stringify({ agent: "claude", cwd: "/w", lineage: childLineage, role: "coordinator", workspace: "team-1",
        origin: { parent: { machine: callerRef.machine, session_id: callerRef.session_id } } }),
    });
    assert.equal(response.status, 201);
    assert.deepEqual(f.source.creates[0]!.lineage, {
      schema_version: LINEAGE_SCHEMA, parent: null, opener: null, starter: { kind: "console", via: "console" },
    }, "the browser cannot name a parent");
    assert.equal(Object.hasOwn(f.source.creates[0]!, "role"), false, "the browser cannot claim a role");
    assert.equal(f.source.creates[0]!.workspace, "team-1");
    assert.equal(Object.hasOwn(f.source.creates[0]!, "origin"), false, "the browser cannot claim an origin");
    f.source.sessions.find((s) => s.id === f.source.creates[0]!.id)!.repo_name = "legacy-root";
    const created = (await listSessions(f.base, "browser-tess", "summit")).find((s: any) => s.id === f.source.creates[0]!.id);
    assert.equal("coordinator_tree" in created, false, "a session the user starts is outside every coordinator's tree, even in the legacy-root repo");
    assert.equal("dispatched_by" in created, false);
  } finally { await f.cleanup(); }
});

test("a root start (`--no-parent`, e.g. a legacy-root successor) records no dispatcher", async () => {
  const f = await fixture();
  try {
    const root = await create(f.base, { ...caller, session: { agent: "claude", cwd: "/w", lineage: rootLineage } });
    assert.equal(root.status, 201);
    const child = await create(f.base, { ...caller, session: { agent: "claude", cwd: "/w", lineage: childLineage } });
    const byId = new Map((await listSessions(f.base, "browser-tess", "summit")).map((s: any) => [s.id, s]));
    assert.equal("dispatched_by" in byId.get(root.body.data.session.id), false);
    assert.deepEqual(byId.get(child.body.data.session.id)?.dispatched_by, { machine: "summit", session_id: "dispatcher", repo_name: "legacy-root" });
  } finally { await f.cleanup(); }
});

for (const [name, failure] of [["success", undefined], ["daemon error", { status: 500, code: "structured-prompt-outcome-unknown" }], ["connection drop", "drop"]] as const) {
  test(`a root create records its launcher in its first claim (${name})`, async () => {
    const f = await fixture();
    try {
      f.other.state.createFailure = failure;
      const result = await create(f.base, { ...caller, machine: "cedar", session: { agent: "codex", cwd: "/w", prompt: "go", lineage: rootLineage } });
      assert.equal(result.status, failure ? 502 : 201);
      const id = String(f.other.creates[0]!.id);
      const launcher = { machine: "summit", session_id: "dispatcher", repo_name: "legacy-root" };
      const child = (await listSessions(f.base, "browser-tess", "cedar")).find((s: any) => s.id === id);
      assert.deepEqual(child?.launched_by, launcher);
      assert.equal("dispatched_by" in child, false, "root launches keep their root semantics");
      assert.equal("coordinator_tree" in child, false);
      const store = new AccessStore(f.db);
      assert.deepEqual(store.sessionGrant("cedar", id)?.launcher, { machine: "summit", sessionId: "dispatcher", repoName: "legacy-root" });
      store.claimSession({ principalId: "tess", machine: "cedar", sessionId: id, incarnation: `inc-${id}` });
      assert.deepEqual(store.sessionGrant("cedar", id)?.launcher, { machine: "summit", sessionId: "dispatcher", repoName: "legacy-root" });
      store.close();
      assert.deepEqual(await listIds(f.base, "browser-dana", "summit"), []);
    } finally { await f.cleanup(); }
  });
}

test("a dispatcher without a repository is recorded without a repo name", async () => {
  const f = await fixture();
  try {
    f.source.sessions.splice(0, 1, { id: "dispatcher", agent: "claude", status: "running", session_incarnation: "disp-inc" });
    const result = await create(f.base, { ...caller, session: { agent: "claude", cwd: "/w" } });
    const child = (await listSessions(f.base, "browser-tess", "summit")).find((s: any) => s.id === result.body.data.session.id);
    assert.deepEqual(child.dispatched_by, { machine: "summit", session_id: "dispatcher" });
  } finally { await f.cleanup(); }
});

test("a failed caller snapshot never blocks the create; the mark then has no repo name", async () => {
  const f = await fixture();
  try {
    f.source.state.failList = true;
    const result = await create(f.base, { ...caller, machine: "cedar", session: { agent: "codex", cwd: "/w" } });
    assert.equal(result.status, 201);
    f.source.state.failList = false;
    const child = (await listSessions(f.base, "browser-tess", "cedar")).find((s: any) => s.id === result.body.data.session.id);
    assert.deepEqual(child.dispatched_by, { machine: "summit", session_id: "dispatcher" });
  } finally { await f.cleanup(); }
});

test("a caller list read past its limit never blocks the create; the mark then has no repo name", async () => {
  const f = await fixture({ callerListTimeoutMs: undefined });
  try {
    f.source.state.stallList = true;
    const result = await create(f.base, { ...caller, machine: "cedar", session: { agent: "codex", cwd: "/w" } });
    assert.equal(result.status, 201);
    f.source.state.stallList = false;
    const child = (await listSessions(f.base, "browser-tess", "cedar")).find((s: any) => s.id === result.body.data.session.id);
    assert.deepEqual(child.dispatched_by, { machine: "summit", session_id: "dispatcher" });
  } finally { await f.cleanup(); }
});

test("a coordinator's tree depth follows the current parent through stopped sessions", async () => {
  const f = await fixture();
  try {
    f.source.state.echoLineage = true;
    const start = async (from: string, session: Record<string, unknown> = {}) => {
      const incarnation = from === "dispatcher" ? "disp-inc" : `inc-${from}`;
      const parent = { machine: "summit", session_id: from, session_created_at: "2026-10-02T10:00:00Z", session_incarnation: incarnation };
      const result = await create(f.base, {
        source_session_id: from, source_incarnation: incarnation,
        session: { agent: "claude", lineage: { ...childLineage, opener: parent, parent }, ...session },
      });
      assert.equal(result.status, 201, JSON.stringify(result.body));
      const id = result.body.data.session.id as string;
      f.source.sessions.find(s => s.id === id)!.created_at = callerRef.session_created_at;
      return id;
    };
    const rootStart = (from: string, role: "coordinator" | "domain-coordinator" | null) => start(from, { lineage: rootLineage, role });
    const boss = await rootStart("dispatcher", "coordinator");
    const successor = await rootStart(boss, "coordinator");
    const domainBoss = await rootStart("dispatcher", "domain-coordinator");
    const domainKid = await start(domainBoss);
    const kid = await start(boss);
    const grand = await start(kid);
    const great = await start(grand);
    f.source.sessions.find(s => s.id === kid)!.status = "stopped";
    const solo = await rootStart(boss, null);
    // A --no-parent root in the legacy-root repository that does not declare the
    // role is still outside every tree, and so are its children.
    f.source.sessions.find((s) => s.id === solo)!.repo_name = "legacy-root";
    const soloKid = await start(solo);
    const legacyKid = await start("dispatcher");
    const legacyGrand = await start(legacyKid);
    // A legacy-root-repository worker that a session outside every tree started is
    // not a coordinator, so its child is outside the tree too.
    const outsider = await rootStart("dispatcher", null);
    const outsiderWorker = await start(outsider);
    f.source.sessions.find((s) => s.id === outsiderWorker)!.repo_name = "legacy-root";
    const outsiderChild = await start(outsiderWorker);
    const byId = new Map((await listSessions(f.base, "browser-tess", "summit")).map((s: any) => [s.id, s]));
    const depth = (id: string) => byId.get(id)?.coordinator_tree?.depth;
    assert.equal(depth(boss), 0, "an explicit coordinator");
    assert.equal(depth(successor), 0, "a second coordinator during a handoff");
    assert.equal(depth(domainBoss), 0, "a domain coordinator starts its own tree");
    assert.equal(depth(domainKid), 1, "a child of a domain coordinator is one level deep");
    assert.equal(depth(grand), 2, "the stopped parent still counts");
    assert.equal(depth(great), 3);
    assert.equal(depth(kid), 1);
    for (const id of [solo, soloKid]) {
      assert.equal("coordinator_tree" in byId.get(id), false, "a --no-parent root and its children are outside the tree");
    }
    const adopted = f.source.sessions.find(s => s.id === solo)!;
    adopted.lineage = { ...rootLineage, parent: { ...callerRef, session_id: boss }, parent_revision: 1 };
    const moved = await listSessions(f.base, "browser-tess", "summit");
    assert.deepEqual(moved.find(s => s.id === solo).coordinator_tree, { depth: 1 });
    assert.deepEqual(moved.find(s => s.id === soloKid).coordinator_tree, { depth: 2 });
    for (const id of ["dispatcher", legacyKid, legacyGrand]) {
      assert.equal(depth(id), undefined, "a repository name cannot establish coordinator membership");
    }
    for (const id of [outsiderWorker, outsiderChild]) {
      assert.equal("coordinator_tree" in byId.get(id), false, "a dispatched legacy-root-repo worker is not a legacy coordinator");
    }
  } finally { await f.cleanup(); }
});

test("session info links the current parent, distinguishes the opener and explains the marker", async () => {
  const f = await fixture();
  try {
    const root = f.source.sessions[0]!;
    Object.assign(root, { created_at: callerRef.session_created_at, role: "coordinator", lineage: { ...rootLineage, parent_revision: 0 } });
    f.source.state.echoLineage = true;
    const result = await create(f.base, { ...caller, session: { agent: "claude", lineage: childLineage } });
    const id = result.body.data.session.id;
    const child = f.source.sessions.find(row => row.id === id)!;
    child.created_at = "2026-10-02T10:01:00Z";
    const read = async (path: string, token = f.ownerToken) => {
      const response = await fetch(f.base + path, { headers: { authorization: `Bearer ${token}` } });
      return { status: response.status, body: await response.json() as any };
    };
    const path = `/api/sessions/summit/${id}/info`;
    const first = await read(path);
    assert.equal(first.status, 200);
    assert.equal(first.body.data.parent.session_id, "dispatcher");
    assert.equal("opener" in first.body.data, false);
    assert.deepEqual(first.body.data.badge_source, { kind: "parent", depth: 1 });
    child.role = "ops";
    assert.deepEqual((await read(path)).body.data.badge_source, { kind: "role", role: "ops" });
    delete child.role;
    const link = first.body.data.parent.href;
    assert.deepEqual((await read(link)).body.data.badge_source, { kind: "role", role: "coordinator" });
    assert.equal((await read(path, "browser-dana")).status, 404);
    root.created_at = "2026-10-02T10:02:00Z";
    assert.equal((await read(link)).status, 404, "a replacement session cannot take over a parent link");
    child.lineage = { ...childLineage, parent: null, parent_revision: 1 };
    const detached = (await read(path)).body.data;
    assert.equal(detached.parent, null);
    assert.equal(detached.opener.session_id, "dispatcher");
    assert.equal(detached.badge_source, null);
    const grants = new AccessStore(f.db);
    try {
      grants.claimSession({ principalId: "dana", machine: "summit", sessionId: "unowned", incarnation: "unowned-inc" });
    } finally { grants.close(); }
    child.lineage = {
      ...childLineage, parent_revision: 2,
      parent: { ...callerRef, session_id: "unowned" },
      opener: { ...callerRef, machine: "maple", session_id: "other-opener" },
    };
    const restricted = (await read(path)).body.data;
    assert.deepEqual([restricted.parent, "opener" in restricted, restricted.badge_source], [null, false, null]);
  } finally { await f.cleanup(); }
});

test("the owner's history marks the entry of a child the dispatcher started", async t => {
  const f = await fixture({ board: { autoStart: false } });
  try {
    const result = await create(f.base, { ...caller, session: { agent: "claude", cwd: "/w" } });
    const childId = result.body.data.session.id as string;
    // The child reports its provider session once the agent starts; the dispatcher has its own.
    for (const session of f.source.sessions) {
      if (session.id === childId) session.provider_resume = { provider: "claude", session_id: "prov-child" };
      if (session.id === "dispatcher") session.provider_resume = { provider: "claude", session_id: "prov-disp" };
    }
    await listSessions(f.base, "browser-tess", "summit");
    const entry = (id: string, providerSessionId: string, repo: string) => ({
      id, provider: "claude", provider_session_id: providerSessionId, cwd: "/w", repo_name: repo,
      created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:01:00Z", resumable: true,
    });
    f.source.history.push(entry("h-child", "prov-child", "agent-console"), entry("h-disp", "prov-disp", "legacy-root"));
    const response = await fetch(`${f.base}/api/history/sessions?machine=summit`, {
      headers: { authorization: "Bearer browser-tess" },
    });
    assert.equal(response.status, 200);
    const byId = new Map(((await response.json() as any).data.sessions as any[]).map((s) => [s.id, s]));
    assert.deepEqual(byId.get("h-child")?.dispatched_by, { machine: "summit", session_id: "dispatcher", repo_name: "legacy-root" });
    assert.equal(byId.get("h-child")?.coordinator_tree, undefined, "a dispatcher without lineage supplies no depth");
    assert.equal("dispatched_by" in byId.get("h-disp"), false, "legacy-root's own history entry has no dispatcher");

    // Only the board still has the stopped parent. Its new parent changes
    // both the filtered session list and history, without changing the grants.
    const start = callerRef.session_created_at;
    const child = f.source.sessions.find(session => session.id === childId)!;
    Object.assign(child, { created_at: start, lineage: { ...childLineage, parent_revision: 0 } });
    f.source.sessions.splice(f.source.sessions.findIndex(session => session.id === "dispatcher"), 1);
    const owner = new AccessStore(f.db);
    owner.claimSession({ machine: "cedar", sessionId: "center", principalId: "tess", incarnation: "center-inc" });
    owner.close();
    const board = new BoardStore(f.config.board!.dbPath);
    const center = { ...callerRef, machine: "cedar", session_id: "center" };
    const record = (machine: string, id: string, incarnation: string, parent: typeof callerRef | null, stopped = false) => {
      const row = projectBoardRecord({
        machine, session_id: id, session_incarnation: incarnation, provider: "claude",
        created_at: start, updated_at: new Date().toISOString(), state: stopped ? "stopped" : "live",
        runtime_status: stopped ? "stopped" : "running", messaging_supported: false,
        title: null, title_state: null, turn_state: null, agent_profile: null, repo_name: null,
        cwd: null, closed_at: null, close_reason: null, summary: null,
        role: id === "center" ? "coordinator" : null,
        lineage: { ...(id === childId ? childLineage : rootLineage), parent, parent_revision: stopped ? 1 : 0, budget: null },
      }, machine, "snapshot");
      assert.ok(row);
      return row;
    };
    try {
      board.applySnapshot("cedar", [record("cedar", "center", "center-inc", null)], true, Date.now());
      board.applySnapshot("summit", [record("summit", "dispatcher", "disp-inc", center, true),
        record("summit", childId, String(child.session_incarnation), callerRef)], true, Date.now());
    } finally { board.close(); }
    const listed = await listSessions(f.base, "browser-tess", "summit");
    assert.deepEqual(listed.find(session => session.id === childId).coordinator_tree, { depth: 2 });
    await t.test("list-only grants cannot supply retained ancestors hidden from the board", async () => {
      const credentials = new TestCredentialStore(f.db);
      let reader = "";
      try { credentials.issue("tester-reader", value => { reader = value; }); }
      finally { credentials.close(); }
      const grants = new AccessStore(f.db);
      try {
        grants.addManagedGrant("tester-reader", "summit", childId);
        grants.addManagedGrant("tester-reader", "summit", "dispatcher");
        grants.addManagedGrant("tester-reader", "cedar", "center");
      } finally { grants.close(); }
      assert.deepEqual((await boardView(f.base, reader)).records, []);
      const visible = await listSessions(f.base, reader, "summit");
      assert.deepEqual(visible.map(row => row.id), [childId]);
      assert.equal(visible[0].coordinator_tree, undefined);
    });
    const updated = await fetch(`${f.base}/api/history/sessions?machine=summit`, { headers: { authorization: "Bearer browser-tess" } });
    const history = (await updated.json() as any).data.sessions;
    assert.deepEqual(history.find((row: any) => row.id === "h-child").coordinator_tree, { depth: 2 });
    assert.deepEqual(history.find((row: any) => row.id === "h-disp").coordinator_tree, { depth: 1 });

    const dana = await fetch(`${f.base}/api/history/sessions?machine=summit`, { headers: { authorization: "Bearer browser-dana" } });
    assert.deepEqual((await dana.json() as any).data.sessions, [], "another principal sees neither entry");
  } finally { await f.cleanup(); }
});

for (const [name, failure] of [
  ["answers that its prompt outcome is unknown", { status: 500, code: "structured-prompt-outcome-unknown" }],
  ["drops the create request", "drop"],
] as const) {
  test(`a create that keeps its session but ${name} is claimed for the owner`, async () => {
    const f = await fixture();
    try {
      f.source.state.createFailure = failure;
      const result = await create(f.base, { ...caller, session: { agent: "codex", cwd: "/w", prompt: "go" } });
      const id = String(f.source.creates[0]?.id);
      assert.equal(result.status, 502);
      assert.equal(result.body.ok, false);
      assert.equal(result.body.error.code, "create-outcome-unknown");
      assert.equal(result.body.error.session_id, id);
      assert.equal(result.body.error.session_incarnation, `inc-${id}`);
      assert.match(result.body.error.message, new RegExp(`session ${id} `));
      assert.equal(f.source.creates.length, 1);
      const child = (await listSessions(f.base, "browser-tess", "summit")).find((s: any) => s.id === id);
      assert.deepEqual(child?.dispatched_by, { machine: "summit", session_id: "dispatcher", repo_name: "legacy-root" });
      assert.deepEqual(await listIds(f.base, "browser-dana", "summit"), []);
    } finally { await f.cleanup(); }
  });
}

// Timers are mocked, so the loopback sockets advance only on real event-loop turns.
async function eventLoopTurns(count = 50) {
  for (let turn = 0; turn < count; turn += 1) await new Promise(resolve => setImmediate(resolve));
}

// The edge reads the caller's session list alongside the create, with its own time
// limit. Let that read finish too, or moving the mocked clock ends it and drops `repo_name`.
async function createHeldAfterListRead(f: Awaited<ReturnType<typeof fixture>>) {
  while (f.source.creates.length === 0 || f.source.listCalls() === 0) await eventLoopTurns(1);
  await eventLoopTurns();
}

// A Claude create without an account carries only the prompt budget.
const promptCreate = { ...caller, session: { agent: "claude", cwd: "/w", prompt: "go" } };

test("a held prompt create against the mocked edge request deadline", async (t) => {
  // One mock for both cases: fetch keeps timers across requests, and clearing a
  // timer from an earlier mock removes an unrelated timer from a later mock's queue.
  t.mock.timers.enable({ apis: ["setTimeout"] });

  await t.test("answered after 31 s it reaches the origin as created", async () => {
    const f = await fixture();
    try {
      let answer = () => {};
      f.source.state.createHold = new Promise<void>((resolve) => { answer = resolve; });
      const pending = create(f.base, promptCreate);
      await createHeldAfterListRead(f);
      t.mock.timers.tick(31_000);
      await eventLoopTurns();
      answer();
      const result = await pending;
      const id = String(f.source.creates[0]?.id);
      assert.equal(result.status, 201);
      assert.equal(result.body.data.session.id, id);
      assert.equal(f.source.creates.length, 1);
      const child = (await listSessions(f.base, "browser-tess", "summit")).find((s: any) => s.id === id);
      assert.deepEqual(child?.dispatched_by, { machine: "summit", session_id: "dispatcher", repo_name: "legacy-root" });
      assert.deepEqual(await listIds(f.base, "browser-dana", "summit"), []);
    } finally { await f.cleanup(); }
  });

  await t.test("never answered it stays unknown at the deadline, without a second create", async () => {
    const f = await fixture();
    try {
      f.source.state.createHold = new Promise<void>(() => {});
      let settled = false;
      const pending = create(f.base, promptCreate).finally(() => { settled = true; });
      await createHeldAfterListRead(f);
      t.mock.timers.tick(PROMPT_CREATE_TIMEOUT_MS - 1);
      await eventLoopTurns();
      assert.equal(settled, false);
      t.mock.timers.tick(1);
      const result = await pending;
      const id = String(f.source.creates[0]?.id);
      assert.equal(result.status, 502);
      assert.equal(result.body.error.code, "create-outcome-unknown");
      assert.match(result.body.error.message, new RegExp(`session ${id} `));
      assert.equal(f.source.creates.length, 1);
      const child = (await listSessions(f.base, "browser-tess", "summit")).find((s: any) => s.id === id);
      assert.deepEqual(child?.dispatched_by, { machine: "summit", session_id: "dispatcher", repo_name: "legacy-root" });
      assert.deepEqual(await listIds(f.base, "browser-dana", "summit"), []);
    } finally { await f.cleanup(); }
  });
});

test("a create that fails without a session keeps the daemon's failure", async () => {
  const f = await fixture();
  try {
    f.source.state.createNothing = { status: 409, code: "cwd-unavailable" };
    const result = await create(f.base, { ...caller, session: { agent: "codex", cwd: "/w" } });
    assert.equal(result.status, 409);
    assert.equal(result.body.error.code, "cwd-unavailable");
    assert.deepEqual(await listIds(f.base, "browser-tess", "summit"), ["dispatcher"]);
  } finally { await f.cleanup(); }
});

test("a dropped create polls until serve lists the session, then claims it", async () => {
  const f = await fixture({ failedCreateLookupMs: 5_000, failedCreateLookupIntervalMs: 20 });
  try {
    f.source.state.createFailure = "drop-then-appear";
    const result = await create(f.base, { ...caller, session: { agent: "codex", cwd: "/w", prompt: "go" } });
    const id = String(f.source.creates[0]?.id);
    assert.equal(result.status, 502);
    assert.equal(result.body.error.code, "create-outcome-unknown");
    assert.ok(f.source.listCalls() >= 2);
    assert.ok((await listIds(f.base, "browser-tess", "summit")).includes(id));
  } finally { await f.cleanup(); }
});

test("a create to an unreachable machine fails without waiting out the lookup", async () => {
  const f = await fixture({ failedCreateLookupMs: 10_000, failedCreateLookupIntervalMs: 20 });
  try {
    await new Promise<void>((resolve) => {
      f.other.server.closeAllConnections();
      f.other.server.close(() => resolve());
    });
    // Keep the parent lookup in flight until after the unreachable target fails.
    f.source.state.listDelayMs = 50;
    const started = Date.now();
    const result = await create(f.base, { ...caller, machine: "cedar", session: { agent: "codex", cwd: "/w" } });
    assert.ok(Date.now() - started < 5_000);
    assert.notEqual(result.body.error?.code, "create-outcome-unknown");
    assert.equal(result.body.ok, false);
  } finally { await f.cleanup(); }
});

test("an unreachable create remains fast when parent metadata stalls", async () => {
  const f = await fixture({ failedCreateLookupMs: 10_000, failedCreateLookupIntervalMs: 20, callerListTimeoutMs: undefined });
  try {
    await new Promise<void>((resolve) => {
      f.other.server.closeAllConnections();
      f.other.server.close(() => resolve());
    });
    f.source.state.stallList = true;
    const started = Date.now();
    const result = await create(f.base, { ...caller, machine: "cedar", session: { agent: "codex", cwd: "/w" } });
    assert.ok(Date.now() - started < 5_000, "best-effort parent metadata cannot consume the failed-create lookup budget");
    assert.notEqual(result.body.error?.code, "create-outcome-unknown");
    assert.equal(result.body.ok, false);
  } finally { await f.cleanup(); }
});


test("attested create capability requires the authenticated origin and operator opt-in", async () => {
  const f = await fixture({}, true);
  try {
    const endpoint = `${f.base}/api/coordination/attested-create/v1`;
    const denied = await fetch(endpoint);
    assert.equal(denied.status, 401);
    const response = await fetch(endpoint, { headers: { authorization: "Bearer source-relay" } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { schema_version: "agent-session.console-attested-create-capability.v1", ok: true, data: { machine: "summit", capability: "console-attested-create/v1" } });
  } finally { await f.cleanup(); }
});

for (const [reason, ok, sessions] of [
  ["failed envelope", false, [{ id: "listed", agent: "agy", status: "running", session_incarnation: "listed-inc" }]],
  ["missing sessions", true, undefined],
  ["non-array sessions", true, {}],
] as const) {
  test(`agy account selection rejects a snapshot with ${reason}`, async () => {
    const f = await fixture();
    try {
      const capabilities = { agy_create_account: true, session_account_field: true };
      const access = new AccessStore(f.db);
      access.claimSession({ principalId: "tess", machine: f.otherMachine, sessionId: "listed", incarnation: "listed-inc" });
      access.close();
      f.other.state.snapshot = { ok, data: { capabilities, sessions } };
      const listing = await fetch(`${f.base}/api/sessions`, { headers: { authorization: `Bearer ${f.ownerToken}` } });
      const data = (await listing.json() as any).data;
      const target = data.machines.find((m: any) => m.name === f.otherMachine);
      const result = await create(f.base, { ...caller, machine: f.otherMachine, session: { agent: "agy", account: "example" } });
      assert.deepEqual({
        status: result.status, code: result.body.error?.code, posts: f.other.creates.length,
        advertised: target.capabilities?.agy_create_account,
      }, { status: 409, code: "agy-account-unsupported", posts: 0, advertised: undefined });
      assert.equal(target.ok, true);
      assert.equal(target.capabilities.session_account_field, true);
      assert.deepEqual(data.sessions.filter((s: any) => s.machine === f.otherMachine).map((s: any) => s.id),
        Array.isArray(sessions) ? ["listed"] : []);
    } finally { await f.cleanup(); }
  });
}

test("relay checks the target agy capability again after discovery", async () => {
  const f = await fixture();
  try {
    f.other.state.agyAccount = true;
    const listing = await fetch(`${f.base}/api/sessions`, { headers: { authorization: `Bearer ${f.ownerToken}` } });
    const { machines } = (await listing.json() as any).data;
    assert.deepEqual(machines.filter((m: any) => m.capabilities?.agy_create_account).map((m: any) => m.name), [f.otherMachine]);
    const session = { agent: "agy", account: "example" };
    const request = { ...caller, machine: f.otherMachine, session };
    assert.equal((await create(f.base, { ...caller, session })).body.error.code, "agy-account-unsupported");
    assert.equal((await create(f.base, request)).status, 201);
    f.other.state.failList = true;
    const unreadable = await create(f.base, request);
    assert.equal(unreadable.status, 409);
    assert.equal(unreadable.body.error.code, "agy-account-unsupported");
    f.other.state.failList = false;
    f.other.state.agyAccount = false;
    assert.equal((await create(f.base, request)).body.error.code, "agy-account-unsupported");
    for (const key of ["codex_account", "claude_account"]) {
      for (const value of ["example", "other"]) {
        const refused = await create(f.base, { ...request, session: { ...session, [key]: value } });
        assert.equal(refused.status, 400);
        assert.deepEqual(refused.body.error, { code: "invalid-request", message: "Update the app to use the account field for session requests." });
      }
    }
    assert.equal(f.source.creates.length, 0);
    assert.deepEqual(f.other.creates.map(({ id: _id, ...body }) => body), [session]);
    f.other.state.agyAccount = true;
    for (const field of ["resume", "resume_id", "provider_resume_id", "agy_account"]) {
      const result = await create(f.base, { ...request, session: { ...session, [field]: "example" } });
      assert.equal(result.status, 400);
      assert.match(result.body.error.message, new RegExp(field));
      assert.doesNotMatch(result.body.error.message, /example/);
    }
    assert.equal(f.other.creates.length, 1);
  } finally { await f.cleanup(); }
});

test("an agy usage refusal settles the pending claim without retrying", async () => {
  const f = await fixture();
  try {
    f.other.state.agyAccount = true;
    f.other.state.createNothing = { status: 422, code: "agy-account-usage-unverified" };
    const result = await create(f.base, { ...caller, machine: f.otherMachine, session: { agent: "agy", account: "example", lineage: childLineage } });
    assert.equal(result.body.error.code, "agy-account-usage-unverified");
    assert.equal(f.other.creates.length, 1);
    const store = new AccessStore(f.db);
    try { assert.deepEqual(store.pendingSessionClaims(), []); } finally { store.close(); }
  } finally { await f.cleanup(); }
});

for (const [code, status, message] of [
  ["agy-model-unsupported", 400, "Antigravity model selection requires a fresh Antigravity session"],
  ["launch-env-key-duplicate", 400, "A launch environment setting was specified more than once"],
] as const) test(`a ${code} refusal settles its pending claim without retrying`, async () => {
  const f = await fixture();
  try {
    f.other.state.createNothing = { status, code };
    const result = await create(f.base, {
      ...caller, machine: f.otherMachine,
      session: { agent: "agy", launch_env: { AGENT_SESSION_AGY_MODEL: "fixture-model" }, lineage: childLineage },
    });
    assert.equal(result.status, status);
    assert.deepEqual(result.body.error, { code, message });
    assert.equal(f.other.creates.length, 1);
    const store = new AccessStore(f.db);
    try { assert.deepEqual(store.pendingSessionClaims(), []); } finally { store.close(); }
  } finally { await f.cleanup(); }
});

for (const [code, message] of [
  ["agy-model-unverified", "Selected Antigravity model could not be verified"],
  ["agy-not-logged-in", "Antigravity is not signed in on this machine"],
] as const) test(`a ${code} refusal retains its pending claim until host listing confirms absence`, async () => {
  const f = await fixture();
  try {
    f.other.state.createNothing = { status: 422, code };
    const result = await create(f.base, {
      ...caller, machine: f.otherMachine,
      session: { agent: "agy", launch_env: { AGENT_SESSION_AGY_MODEL: "fixture-model" }, lineage: childLineage },
    });
    assert.equal(result.status, 422);
    assert.deepEqual(result.body.error, { code, message });
    assert.equal(f.other.creates.length, 1);
    const store = new AccessStore(f.db);
    try { assert.equal(store.pendingSessionClaims().length, 1); } finally { store.close(); }
  } finally { await f.cleanup(); }
});

test("fresh agy without a model, codex, and claude creates remain unchanged", async () => {
  const f = await fixture();
  try {
    for (const agent of ["agy", "codex", "claude"] as const) {
      const result = await create(f.base, {
        ...caller, machine: f.otherMachine,
        session: { agent, cwd: "/fixture", lineage: childLineage },
      });
      assert.equal(result.status, 201, agent);
      assert.equal(result.body.data.session.agent, agent);
      assert.equal(Object.hasOwn(result.body.data.session, "launch_env"), false, agent);
    }
    assert.deepEqual(f.other.creates.map(item => item.agent), ["agy", "codex", "claude"]);
    for (const forwarded of f.other.creates) {
      assert.equal(Object.hasOwn(forwarded, "launch_env"), false);
      assert.equal(Object.hasOwn(forwarded, "model"), false);
    }
    const store = new AccessStore(f.db);
    try { assert.deepEqual(store.pendingSessionClaims(), []); } finally { store.close(); }
  } finally { await f.cleanup(); }
});
