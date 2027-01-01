import { DatabaseSync } from "node:sqlite";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import type { BoardRecord } from "../src/board/record.ts";
import { BoardStore } from "../src/board/store.ts";
import { loadConfig, type ConsoleStartServiceConfig } from "../src/config.ts";
import type { EdgeExtension } from "../src/extensions.ts";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const NOW = Date.parse("2030-01-10T00:00:00Z");
const OPERATION = "019a3560-0000-7000-8000-000000000001";
const ROOT_LINEAGE = {
  schema_version: "agent-session.session-lineage.v2", parent: null, opener: null,
  starter: { kind: "console", via: "console" },
};
const SERVICE = { source_service_id: "integration", source_service_generation: "generation-1", owner: "tess", machine: "cedar" };
const SESSION = { agent: "claude", cwd: "/abs/path", title: "Service task", prompt: "run", lineage: ROOT_LINEAGE };
const ADMISSION = { relay_machine: "summit", service_id: "integration", service_generation: "generation-1",
  capabilities: ["console-start"] as const, owners: ["tess"], machines: ["summit", "cedar", "maple"] };

function daemon(token: string) {
  const creates: Array<Record<string, unknown>> = [];
  const state: { agyAccount?: boolean; refuse?: boolean; hold?: Promise<void>; full?: boolean; requests: number } = { requests: 0 };
  const sessions: Array<Record<string, unknown>> = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    state.requests++;
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") {
      res.end(JSON.stringify({ ok: true, data: { capabilities: { agy_create_account: state.agyAccount }, coordination: { remote_messaging_supported: true }, sessions } }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    creates.push(body);
    if (state.full) {
      res.writeHead(409);
      res.end(JSON.stringify({ ok: false, error: { code: "session-capacity-exceeded", details: {
        max_active_sessions: 1, active_sessions: 2, retryable: true, recovery: { safe_to_retry: true },
      } } }));
      return;
    }
    if (state.refuse) {
      res.writeHead(422);
      res.end(JSON.stringify({ ok: false, error: { code: "start-failed", message: "refused" } }));
      return;
    }
    await state.hold;
    const session = { id: body.id, agent: body.agent, cwd: body.cwd, title: body.title ?? null, status: "running", ...(body.notice_kind ? { launch_notice: "written" } : {}), ...(body.session_mode ? { session_mode: body.session_mode } : {}), session_incarnation: `inc-${String(body.id)}` };
    sessions.push(session);
    res.writeHead(201);
    res.end(JSON.stringify({ ok: true, data: { session } }));
  });
  return { server, creates, state, sessions };
}

async function fixture(admissions: readonly ConsoleStartServiceConfig[] = [ADMISSION], crossOwnerMessaging: unknown[] = [], ownerGlobalRead = false, extensions: EdgeExtension[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "service-console-start-test-"));
  const db = join(dir, "access.sqlite");
  const boardDb = join(dir, "board.sqlite");
  const summit = daemon("summit-operator");
  const cedar = daemon("cedar-operator");
  const summitAddress = await listenOnLoopback(summit.server);
  const cedarAddress = await listenOnLoopback(cedar.server);
  const edge = createEdgeServer(makeEdgeConfig({
    openAccess: false, multiUser: true, accessDbPath: db,
    principals: [
      { id: "tess", token: "browser-tess", machines: ["summit", "cedar"], permissions: [], ...(ownerGlobalRead ? { globalRead: true as const } : {}) },
      { id: "dana", token: "browser-dana", machines: ["summit", "cedar"], permissions: [] },
    ],
    machines: [
      { name: "summit", url: summitAddress.base, token: "summit-operator" },
      { name: "cedar", url: cedarAddress.base, token: "cedar-operator" },
      { name: "maple", url: "http://127.0.0.1:9", token: "maple-operator" },
    ],
    coordinationRelays: [
      { machine: "summit", token: "summit-relay", ingress_token: "summit-ingress" },
      { machine: "cedar", token: "cedar-relay", ingress_token: "cedar-ingress" },
    ],
    consoleStartServices: admissions,
    ...{ crossOwnerMessaging },
    board: { dbPath: boardDb, retention: "3d" },
  }), { board: { autoStart: false, now: () => NOW }, extensions });
  const { base } = await listenOnLoopback(edge);
  return {
    base, db, boardDb, summit, cedar,
    cleanup: async () => {
      await Promise.all([edge, summit.server, cedar.server].map((server) => new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function create(base: string, body: unknown, operation: string | null = OPERATION, token = "summit-relay") {
  const response = await fetch(`${base}/api/coordination/sessions/v1`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json",
      ...(operation === null ? {} : { "x-agent-session-operation-id": operation }),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

async function scan(base: string, query: Record<string, string>, token = "summit-relay") {
  const response = await fetch(`${base}/api/coordination/board/v1?${new URLSearchParams(query)}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, body: await response.json() as any };
}

function boardRow(machine: string, id: string, lineage: unknown): BoardRecord {
  return {
    machine, session_id: id, session_incarnation: `${id}-inc`, messaging_supported: true, repo_name: "repo", cwd: "/abs/path",
    provider: "claude", agent_profile: null, title: id, title_state: null, turn_state: null, state: "live",
    runtime_status: "running", created_at: "2030-01-09T00:00:00Z", updated_at: "2030-01-09T23:00:00Z",
    closed_at: null, close_reason: null, summary: null, lineage,
  } as unknown as BoardRecord;
}

const rootLineage = (machine: string, id: string) => ({
  schema_version: "agent-session.session-lineage.v2", parent: null, opener: null, parent_revision: 0,
  starter: { kind: "console", via: "console" }, ended_ancestors: [],
});

test("service create forwards optional launch notices and rejects invalid fields", async () => {
  const notice = { notice_kind: "dispatch.bootstrap", notice_source: "producer", notice_id: "notice-1" };
  const f = await fixture();
  try {
    const result = await create(f.base, { ...SERVICE, session: { ...SESSION, ...notice } });
    assert.equal(result.status, 201);
    assert.deepEqual(Object.fromEntries(Object.keys(notice).map(key => [key, f.cedar.creates[0][key]])), notice);
    assert.equal(result.body.data.session.launch_notice, "written");
    const absent = await create(f.base, { ...SERVICE, session: SESSION }, "019a3560-0000-7000-8000-000000000002");
    assert.equal(absent.status, 201);
    for (const key of Object.keys(notice)) assert.equal(Object.hasOwn(f.cedar.creates[1], key), false);
    for (const key of Object.keys(notice)) for (const value of [42, "x".repeat(4097)]) {
      const result = await create(f.base, { ...SERVICE, session: { ...SESSION, [key]: value } }, "019a3560-0000-7000-8000-000000000003");
      assert.equal(result.status, 400);
    }
    assert.equal(f.cedar.creates.length, 2);
  } finally { await f.cleanup(); }
});

test("service create forwards session_mode unchanged and returns the confirmed mode", async () => {
  const f = await fixture();
  try {
    const result = await create(f.base, { ...SERVICE, session: { ...SESSION, session_mode: "structured" } });
    assert.equal(result.status, 201);
    assert.equal(f.cedar.creates[0].session_mode, "structured");
    assert.equal(result.body.data.session.session_mode, "structured");
    assert.equal((await create(f.base, { ...SERVICE, session: SESSION }, "019a3560-0000-7000-8000-000000000002")).status, 201);
    assert.equal(Object.hasOwn(f.cedar.creates[1], "session_mode"), false);
    assert.equal((await create(f.base, { ...SERVICE, session: { ...SESSION, session_mode: 1 } }, "019a3560-0000-7000-8000-000000000003")).status, 400);
    assert.equal(f.cedar.creates.length, 2);
  } finally { await f.cleanup(); }
});

test("obsolete account keys do not reserve a service operation and unsupported accounts never start", async () => {
  const f = await fixture();
  try {
    const old = await create(f.base, { ...SERVICE, session: { ...SESSION, claude_account: "work" } });
    assert.equal(old.status, 400);
    assert.match(old.body.error.message, /update.*app/i);
    const corrected = await create(f.base, { ...SERVICE, session: { ...SESSION, account: "work" } });
    assert.equal(corrected.status, 422);
    assert.equal(corrected.body.error.code, "account-unsupported");
    assert.deepEqual(f.cedar.creates, []);
  } finally { await f.cleanup(); }
});

test("a service create the account check refuses never reaches the daemon", async () => {
  const seen: unknown[] = [];
  let refuse = true;
  const f = await fixture(undefined, undefined, undefined, [{ id: "account-policy", checkSessionAccount: request => {
    seen.push(request);
    return refuse ? "account is not registered" : undefined;
  } }]);
  try {
    for (const [index, account] of [{}, { account: "gone" }].entries()) {
      const refused = await create(f.base, { ...SERVICE, session: { ...SESSION, ...account } }, `019a3560-0000-7000-8000-00000000000${index + 1}`);
      assert.equal(refused.status, 409);
      assert.deepEqual(refused.body.error, { code: "account-refused", message: "account is not registered" });
    }
    assert.equal(f.cedar.creates.length, 0);
    refuse = false;
    assert.equal((await create(f.base, { ...SERVICE, session: SESSION }, "019a3560-0000-7000-8000-000000000003")).status, 201);
    assert.deepEqual(seen, [null, "gone", null].map(account => ({ machine: "cedar", provider: "claude", account })));
  } finally { await f.cleanup(); }
});

test("an admitted service starts a root session owned by the named owner on the named machine", async () => {
  const f = await fixture();
  try {
    const result = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(result.status, 201);
    assert.equal(result.body.ok, true);
    const session = result.body.data.session;
    assert.equal(f.summit.creates.length, 0);
    assert.equal(f.cedar.creates.length, 1);
    assert.equal(f.cedar.creates[0].id, session.id);
    assert.deepEqual(f.cedar.creates[0].lineage, ROOT_LINEAGE);
    assert.equal(f.cedar.creates[0].prompt, "run");
    const access = new AccessStore(f.db);
    const grant = access.sessionGrant("cedar", session.id);
    assert.equal(access.isConfirmedServiceRoot("summit", "integration", "cedar", session.id, "tess"), true);
    access.close();
    assert.equal(grant?.principalId, "tess");
    assert.equal(grant?.incarnation, session.session_incarnation);
    assert.equal(grant?.launcher, null);
    assert.equal(grant?.dispatcher, null);
  } finally { await f.cleanup(); }
});

test("service anchor follows verified incarnation advancement but not an unconfirmed replacement", async () => {
  const f = await fixture();
  try {
    const result = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(result.status, 201);
    const session = result.body.data.session;
    const access = new AccessStore(f.db);
    try {
      assert.equal(access.isConfirmedServiceRoot("summit", "integration", "cedar", session.id, "tess"), true);
      assert.equal(access.isConfirmedServiceRoot("summit", "other", "cedar", session.id, "tess"), false);
      assert.equal(access.isConfirmedServiceRoot("summit", "integration", "cedar", session.id, "dana"), false);
      assert.equal(access.advanceSessionIncarnation("tess", "cedar", session.id, session.session_incarnation, "verified-next"), true);
      assert.equal(access.isConfirmedServiceRoot("summit", "integration", "cedar", session.id, "tess"), true);
      access.claimSession({ principalId: "tess", machine: "cedar", sessionId: session.id, incarnation: "unconfirmed-next" });
      assert.equal(access.isConfirmedServiceRoot("summit", "integration", "cedar", session.id, "tess"), false);
    } finally { access.close(); }
  } finally { await f.cleanup(); }
});

const COORDINATOR_ADMISSION = { ...ADMISSION, console_role: "coordinator" } as unknown as ConsoleStartServiceConfig;
const PLAIN_ADMISSION = { ...ADMISSION, service_id: "plain" };
const PLAIN_SERVICE = { ...SERVICE, source_service_id: "plain" };
const SECOND_OPERATION = "019a3560-0000-7000-8000-000000000002";

function grantOf(db: string, sessionId: string) {
  const access = new AccessStore(db);
  try { return access.sessionGrant("cedar", sessionId); } finally { access.close(); }
}

for (const kind of ["managed", "service"]) {
  const source = kind === "service" ? SERVICE
    : { source_session_id: "caller", source_incarnation: "caller-inc", machine: "cedar" };
  const session = kind === "service" ? SESSION : { agent: "claude" };

  test(`${kind} starts forward the exact replacement and preserve capacity counts`, async t => {
    const f = await fixture();
    t.after(f.cleanup);
    const store = new AccessStore(f.db);
    store.claimSession({ principalId: "tess", machine: "summit", sessionId: "caller", incarnation: "caller-inc" });
    store.claimSession({ principalId: "tess", machine: "cedar", sessionId: "Old_1", incarnation: "old-inc" });
    store.close();
    assert.equal((await create(f.base, { ...source, session })).status, 201);
    assert.equal(Object.hasOwn(f.cedar.creates[0], "replaces"), false);
    f.cedar.state.full = true;
    const result = await create(f.base, { ...source, session: { ...session, replaces: "Old_1" } }, SECOND_OPERATION);
    assert.equal(f.cedar.creates[1]?.replaces, "Old_1");
    assert.equal(result.status, 409);
    assert.equal(result.body.error.code, "session-capacity-exceeded");
    assert.equal(result.body.error.details.active_sessions, 2);
    assert.equal(result.body.error.details.max_active_sessions, 1);
  });

  test(`${kind} starts reject invalid or unowned replacements before any daemon call`, async t => {
    const f = await fixture();
    t.after(f.cleanup);
    const store = new AccessStore(f.db);
    store.claimSession({ principalId: "tess", machine: "summit", sessionId: "caller", incarnation: "caller-inc" });
    store.claimSession({ principalId: "tess", machine: "cedar", sessionId: "owned-full", incarnation: "old-inc" });
    store.claimSession({ principalId: "dana", machine: "cedar", sessionId: "foreign", incarnation: "other-inc" });
    store.close();
    const start = (replaces: unknown) => create(f.base, { ...source, session: { ...session, replaces } });
    for (const value of [null, "", 1, " owned-full ", "invalid.id"]) {
      const result = await start(value);
      assert.equal(result.status, 400);
      assert.equal(result.body.error.code, "replaces-invalid");
    }
    const unknown = await start("missing");
    assert.equal(unknown.status, 403);
    assert.equal(unknown.body.error.code, "replaces-forbidden");
    for (const id of ["foreign", "owned", "caller"]) assert.deepEqual(await start(id), unknown);
    assert.equal(f.summit.state.requests + f.cedar.state.requests, 0);
    assert.equal((await start("owned-full")).status, 201);
    assert.equal(f.cedar.creates[0].replaces, "owned-full");
  });
}

test("service replacement replay survives revocation only for the original caller and input", async t => {
  const f = await fixture([{ ...ADMISSION, owners: ["tess", "dana"] }, PLAIN_ADMISSION]);
  t.after(f.cleanup);
  const store = new AccessStore(f.db);
  t.after(() => store.close());
  store.claimSession({ principalId: "tess", machine: "cedar", sessionId: "old", incarnation: "old-inc" });
  const request = { ...SERVICE, session: { ...SESSION, replaces: "old" } };
  const first = await create(f.base, request);
  assert.equal(first.status, 201);
  assert.equal(store.revokeSession("tess", "cedar", "old", "old-inc"), true);
  const replay = await create(f.base, request);
  assert.equal(replay.status, 201);
  assert.equal(replay.body.data.session.id, first.body.data.session.id);
  for (const change of [{ session: { ...SESSION, replaces: "different" } }, { owner: "dana" }]) {
    const result = await create(f.base, { ...request, ...change });
    assert.equal(result.status, 409);
    assert.equal(result.body.error.code, "console-start-operation-conflict");
  }
  const other = await create(f.base, { ...PLAIN_SERVICE, session: request.session });
  assert.equal(other.status, 403);
  assert.equal(other.body.error.code, "replaces-forbidden");
  assert.equal(f.cedar.state.requests, 1);
});

test("a service parent must be within the service and owner scope before reserving an operation", async () => {
  const f = await fixture([{ ...ADMISSION, machines: ["cedar", "maple"] }]);
  try {
    const store = new AccessStore(f.db);
    try {
      for (const machine of ["summit", "maple", "cedar"]) {
        store.claimSession({ principalId: machine === "cedar" ? "dana" : "tess", machine, sessionId: "lead", incarnation: "lead-inc" });
      }
    } finally { store.close(); }
    // Excluded by the service, excluded by the owner, then owned by another principal.
    for (const machine of ["summit", "maple", "cedar"]) {
      const parent = { machine, session_id: "lead", session_created_at: "2030-01-01T00:00:00Z" };
      const session = { ...SESSION, lineage: { ...ROOT_LINEAGE, parent } };
      const result = await create(f.base, { ...SERVICE, session });
      assert.equal(result.status, 422, machine);
      assert.equal(result.body.error.code, "console-start-service-target-denied");
    }
    assert.equal(f.cedar.creates.length, 0);
    assert.equal((await create(f.base, { ...SERVICE, session: SESSION })).status, 201);
  } finally { await f.cleanup(); }
});

test("an admitted service can name a parent and a role without granting messaging authority", async () => {
  const f = await fixture();
  const parent = { machine: "summit", session_id: "lead", session_created_at: "2030-01-01T00:00:00Z" };
  const session = { ...SESSION, role: "reviewer", lineage: { ...ROOT_LINEAGE, parent } };
  try {
    const store = new AccessStore(f.db);
    try { store.claimSession({ principalId: "tess", machine: parent.machine, sessionId: parent.session_id, incarnation: "lead-inc" }); }
    finally { store.close(); }
    const created = await create(f.base, { ...SERVICE, session });
    assert.equal(created.status, 201);
    assert.equal(f.cedar.creates[0]?.role, "reviewer");
    assert.deepEqual(f.cedar.creates[0]?.lineage, session.lineage);
    const grant = grantOf(f.db, created.body.data.session.id);
    assert.equal(grant?.consoleRole, null);
    assert.equal(grant?.dispatcher, null);
    const denied = await create(f.base, { ...SERVICE, source_service_generation: "other", session });
    assert.equal(denied.status, 403);
    assert.equal(f.cedar.creates.length, 1);
    const invalid = await create(f.base, { ...SERVICE, session: { ...session, role: "coordinator" } });
    assert.equal(invalid.body.error.code, "role-requires-root");
    const retry = await create(f.base, { ...SERVICE, session: { ...session, lineage: ROOT_LINEAGE } });
    assert.equal(retry.body.error.code, "console-start-operation-conflict");
    assert.equal(f.cedar.creates.length, 1);
  } finally { await f.cleanup(); }
});

test("ownership grants omit tree depth even on a coordinator start", async () => {
  const f = await fixture([COORDINATOR_ADMISSION]);
  try {
    const created = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(created.status, 201);
    const grant = grantOf(f.db, created.body.data.session.id)!;
    assert.equal(grant.consoleRole, "coordinator");
    assert.equal(Object.hasOwn(grant, "treeDepth"), false);
    const db = new DatabaseSync(f.db);
    try {
      assert.equal(db.prepare("SELECT name FROM pragma_table_info('session_ownership') WHERE name = 'tree_depth'").get(), undefined);
    } finally { db.close(); }
  } finally { await f.cleanup(); }
});

test("an admission with a console role records it on the root, and an admission without one records none", async () => {
  const f = await fixture([COORDINATOR_ADMISSION, PLAIN_ADMISSION]);
  try {
    const withRole = await create(f.base, { ...SERVICE, session: SESSION });
    const without = await create(f.base, { ...PLAIN_SERVICE, session: SESSION }, SECOND_OPERATION);
    assert.equal(withRole.status, 201);
    assert.equal(without.status, 201);
    const granted = grantOf(f.db, withRole.body.data.session.id);
    assert.equal(granted?.consoleRole, "coordinator");
    assert.equal(granted?.launcher, null);
    assert.equal(granted?.dispatcher, null);
    const plain = grantOf(f.db, without.body.data.session.id);
    assert.equal(plain?.consoleRole, null);
    // Only admission grants a messaging role.
    for (const body of f.cedar.creates) assert.equal(JSON.stringify(body).includes("console_role"), false);
  } finally { await f.cleanup(); }
});

test("admitted domain coordinator reaches the daemon while a plain service carries no role", async () => {
  const domain = { ...ADMISSION, console_role: "coordinator", session_role: "domain-coordinator" } as unknown as ConsoleStartServiceConfig;
  const f = await fixture([domain, PLAIN_ADMISSION]);
  try {
    const result = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(result.status, 201);
    assert.equal((await create(f.base, { ...PLAIN_SERVICE, session: SESSION }, SECOND_OPERATION)).status, 201);
    assert.equal(f.cedar.creates[0]?.role, "domain-coordinator");
    assert.equal(grantOf(f.db, result.body.data.session.id)?.consoleRole, "coordinator");
    const conflict = await create(f.base, { ...SERVICE, session: { ...SESSION, role: "reviewer" } });
    assert.equal(conflict.body.error.code, "role-invalid");
    assert.equal(Object.hasOwn(f.cedar.creates[1]!, "role"), false);
  } finally { await f.cleanup(); }
});

for (const [sessionRole, consoleRole] of [
  [undefined, undefined], [undefined, "coordinator"], ["coordinator", undefined],
  ["domain-coordinator", undefined], ["domain-coordinator", "coordinator"],
] as const) {
  test(`service native role ${sessionRole ?? "none"} and messaging role ${consoleRole ?? "none"} are independent`, async () => {
    const admission = { ...ADMISSION, ...(sessionRole ? { session_role: sessionRole } : {}),
      ...(consoleRole ? { console_role: consoleRole } : {}) } as ConsoleStartServiceConfig;
    const f = await fixture([admission]);
    try {
      const result = await create(f.base, { ...SERVICE, session: SESSION });
      assert.equal(result.status, 201);
      assert.equal(f.cedar.creates[0]?.role, sessionRole);
      const grant = grantOf(f.db, result.body.data.session.id);
      assert.equal(grant?.consoleRole, consoleRole ?? null);
    } finally { await f.cleanup(); }
  });
}

test("an idempotent replay keeps the role recorded by the first create", async () => {
  const f = await fixture([COORDINATOR_ADMISSION]);
  try {
    const first = await create(f.base, { ...SERVICE, session: SESSION });
    const replay = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(first.status, 201);
    assert.equal(replay.status, 201);
    assert.equal(replay.body.data.session.id, first.body.data.session.id);
    assert.equal(f.cedar.creates.length, 1);
    const granted = grantOf(f.db, first.body.data.session.id);
    assert.equal(granted?.consoleRole, "coordinator");
  } finally { await f.cleanup(); }
});

test("a root admitted with a console role matches coordinator selectors as sender and recipient", async () => {
  const toCoordinators = { from: "dana", to: "tess", recipients: [{ role: "coordinator" }] };
  const fromCoordinators = { from: "tess", to: "dana", senders: [{ role: "coordinator" }], recipients: [{ repo_name: "control" }] };
  const domain = { ...COORDINATOR_ADMISSION, session_role: "domain-coordinator" } as ConsoleStartServiceConfig;
  const nativeOnly = { ...PLAIN_ADMISSION, session_role: "domain-coordinator" } as ConsoleStartServiceConfig;
  const f = await fixture([domain, nativeOnly], [toCoordinators, fromCoordinators]);
  try {
    const coordinator = (await create(f.base, { ...SERVICE, session: SESSION })).body.data.session;
    assert.equal(f.cedar.creates[0]?.role, "domain-coordinator");
    const plain = (await create(f.base, { ...PLAIN_SERVICE, session: SESSION }, SECOND_OPERATION)).body.data.session;
    for (const session of f.cedar.sessions) Object.assign(session, { coordination_mode: "advisory", coordination_available: true });
    const access = new AccessStore(f.db);
    access.claimSession({ principalId: "dana", machine: "summit", sessionId: "peer", incarnation: "peer-inc" });
    access.close();
    f.summit.sessions.push({ id: "peer", repo_name: "control", status: "running", session_incarnation: "peer-inc", coordination_mode: "advisory", coordination_available: true });
    const peers = async (token: string, id: string, incarnation: string) => {
      const response = await fetch(`${f.base}/api/coordination/peers/v1?${new URLSearchParams({ source_session_id: id, source_incarnation: incarnation })}`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(response.status, 200);
      return (await response.json() as { peers: { session_id: string }[] }).peers.map(peer => peer.session_id);
    };
    // Recipient selector: the peer reaches only the coordinator root.
    const reachable = await peers("summit-relay", "peer", "peer-inc");
    assert.equal(reachable.includes(coordinator.id), true);
    assert.equal(reachable.includes(plain.id), false);
    // Sender selector: only the coordinator root may reach the peer.
    assert.equal((await peers("cedar-relay", coordinator.id, coordinator.session_incarnation)).includes("peer"), true);
    assert.equal((await peers("cedar-relay", plain.id, plain.session_incarnation)).includes("peer"), false);
  } finally { await f.cleanup(); }
});

test("every unadmitted selector is refused before anything is created", async () => {
  const f = await fixture();
  try {
    const unauthorized = [403, "console-start-service-unauthorized"] as const;
    const ownerDenied = [422, "console-start-service-owner-denied"] as const;
    const targetDenied = [422, "console-start-service-target-denied"] as const;
    const refused: Array<[Record<string, string>, readonly [number, string], string?]> = [
      [{ ...SERVICE, source_service_id: "stranger" }, unauthorized],
      [{ ...SERVICE, source_service_generation: "generation-0" }, unauthorized],
      [{ ...SERVICE }, unauthorized, "cedar-relay"],
      [{ ...SERVICE, owner: "dana" }, ownerDenied],
      [{ ...SERVICE, machine: "pine" }, targetDenied],
      // Admitted for the service, but outside the owner's own machine allowlist.
      [{ ...SERVICE, machine: "maple" }, targetDenied],
    ];
    for (const [selectors, [status, code], token] of refused) {
      const result = await create(f.base, { ...selectors, session: SESSION }, OPERATION, token);
      assert.equal(result.status, status, code);
      assert.equal(result.body.error.code, code);
      const read = await scan(f.base, selectors, token);
      assert.equal(read.status, status, code);
      assert.equal(read.body.error.code, code);
      assert.equal(read.body.records, undefined, code);
    }
    assert.equal(f.summit.creates.length + f.cedar.creates.length, 0);
    // A refusal burns no operation id.
    assert.equal((await create(f.base, { ...SERVICE, session: SESSION })).status, 201);
  } finally { await f.cleanup(); }
});

test("a deployment without admissions refuses service creates", async () => {
  const f = await fixture([]);
  try {
    const result = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(result.status, 403);
    assert.equal(result.body.error.code, "console-start-service-unauthorized");
    assert.equal(f.cedar.creates.length, 0);
  } finally { await f.cleanup(); }
});

test("a message-only service cannot create or scan console starts", async () => {
  const f = await fixture([{ ...ADMISSION, capabilities: ["message"] }]);
  try {
    const created = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(created.status, 403);
    assert.equal(created.body.error.code, "console-start-service-unauthorized");
    assert.equal(f.cedar.creates.length, 0);
    const scanned = await scan(f.base, SERVICE);
    assert.equal(scanned.status, 403);
    assert.equal(scanned.body.error.code, "console-start-service-unauthorized");
  } finally { await f.cleanup(); }
});

test("a service with both capabilities can create a root and discover it", async () => {
  const f = await fixture([{ ...ADMISSION, capabilities: ["message", "console-start"] }]);
  try {
    const created = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(created.status, 201);
    const { source_service_id, source_service_generation } = SERVICE;
    const query = new URLSearchParams({ source_service_id, source_service_generation });
    const response = await fetch(`${f.base}/api/coordination/peers/v1?${query}`, {
      headers: { authorization: "Bearer summit-relay" },
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { peers: Array<{ session_id: string }> };
    assert.deepEqual(body.peers.map(peer => peer.session_id), [created.body.data.session.id]);
  } finally { await f.cleanup(); }
});

test("a malformed service create is refused and never reaches a session-scoped path", async () => {
  const f = await fixture();
  try {
    const cases: Array<[unknown, string | null, string]> = [
      [{ ...SERVICE, session: SESSION }, null, "invalid-request"],
      [{ ...SERVICE, session: SESSION }, "not-a-uuid", "invalid-request"],
      // A canonical UUIDv4 is not a UUIDv7.
      [{ ...SERVICE, session: SESSION }, "019a3560-0000-4000-8000-000000000001", "invalid-request"],
      [{ ...SERVICE, source_session_id: "dispatcher", source_incarnation: "inc", session: SESSION }, OPERATION, "invalid-request"],
      [{ ...SERVICE, session: SESSION, extra: true }, OPERATION, "invalid-request"],
      [{ ...SERVICE, owner: undefined, session: SESSION }, OPERATION, "invalid-request"],
      [{ ...SERVICE, machine: undefined, session: SESSION }, OPERATION, "invalid-request"],
      [{ ...SERVICE, source_service_id: "bad id", session: SESSION }, OPERATION, "invalid-request"],
      [{ ...SERVICE, session: { ...SESSION, id: "chosen" } }, OPERATION, "invalid-request"],
      [{ ...SERVICE, session: { ...SESSION, provider_resume_id: "resume" } }, OPERATION, "invalid-request"],
      [{ ...SERVICE, session: { ...SESSION, resume: "resume" } }, OPERATION, "invalid-request"],
      [{ ...SERVICE, session: { ...SESSION, role: "bad role" } }, OPERATION, "role-invalid"],
      [{ ...SERVICE, session: { ...SESSION, lineage: { ...ROOT_LINEAGE, opener: { machine: "summit", session_id: "other", session_created_at: "2030-01-01T00:00:00Z" } } } }, OPERATION, "lineage-invalid"],
      [{ ...SERVICE, session: { ...SESSION, console_role: "coordinator" } }, OPERATION, "invalid-request"],
      [{ ...SERVICE, console_role: "coordinator", session: SESSION }, OPERATION, "invalid-request"],
      [{ ...SERVICE, session: { ...SESSION, work: {} } }, OPERATION, "invalid-request"],
      [{ ...SERVICE, session: { ...SESSION, origin: { parent: { machine: "summit", session_id: "x" } } } }, OPERATION, "invalid-request"],
      [{ ...SERVICE, session: { ...SESSION, agent: "" } }, OPERATION, "invalid-request"],
      [{ ...SERVICE, session: { ...SESSION, agent_args: ["--unknown-option"] } }, OPERATION, "invalid-request"],
      [{ ...SERVICE, session: { agent: "claude", cwd: "/abs/path" } }, OPERATION, "lineage-invalid"],
      [{ ...SERVICE, session: { ...SESSION, lineage: { ...ROOT_LINEAGE, parent: { machine: "summit", session_id: "x", session_incarnation: "y" } } } }, OPERATION, "lineage-invalid"],
      [{ ...SERVICE, session: { ...SESSION, lineage: { ...ROOT_LINEAGE, starter: { kind: "session", via: "console" } } } }, OPERATION, "lineage-invalid"],
    ];
    for (const [body, operation, code] of cases) {
      const result = await create(f.base, body, operation);
      assert.equal(result.status, 400, JSON.stringify(body));
      assert.equal(result.body.error.code, code, JSON.stringify(body));
    }
    assert.equal(f.summit.creates.length + f.cedar.creates.length, 0);
    assert.equal((await create(f.base, { ...SERVICE, session: SESSION })).status, 201);
  } finally { await f.cleanup(); }
});

test("an oversize service create body is refused as request-too-large", async () => {
  const f = await fixture();
  try {
    const result = await create(f.base, { ...SERVICE, session: { ...SESSION, prompt: "x".repeat(70_000) } });
    assert.equal(result.status, 413);
    assert.equal(result.body.error.code, "request-too-large");
    assert.match(result.body.error.message, /65536/);
    assert.equal(f.summit.creates.length + f.cedar.creates.length, 0);
  } finally { await f.cleanup(); }
});

test("an identical retry replays the session and never creates a second one", async () => {
  const f = await fixture();
  try {
    const first = await create(f.base, { ...SERVICE, session: SESSION });
    const replay = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(replay.status, 201);
    const { id, agent, session_incarnation } = first.body.data.session;
    assert.deepEqual(replay.body, { ok: true, data: { session: { id, agent, session_incarnation } } });
    assert.equal(f.cedar.creates.length, 1);
    assert.equal(new Set(f.cedar.creates.map(body => body.id)).size, 1);
  } finally { await f.cleanup(); }
});

test("check-only ownership repair leaves the service anchor and ownership unchanged", () => {
  const access = new AccessStore(":memory:");
  try {
    access.claimSession({ principalId: "tess", machine: "cedar", sessionId: "root", incarnation: "old", provider: "codex", providerSessionId: "conversation", runtimeStartedAt: "2030-01-01T00:00:00Z" });
    access.claimProvider("tess", "cedar", "codex", "conversation");
    access.beginServiceStart({ relayMachine: "summit", serviceId: "integration", operationId: "op", sessionId: "root", machine: "cedar", agent: "codex", fingerprint: "fixture" });
    assert.equal(access.confirmServiceStart("summit", "integration", "op", "cedar", "root", "tess", "old"), true);
    assert.equal(access.repairSessionIncarnation("tess", "cedar", "root", "old", "new", "codex", "conversation", false, true, "2030-01-02T00:00:00Z"), true);
    assert.equal(access.sessionGrant("cedar", "root")?.incarnation, "old");
    assert.equal(access.isConfirmedServiceRoot("summit", "integration", "cedar", "root", "tess"), true);
    assert.equal(access.repairSessionIncarnation("tess", "cedar", "root", "old", "new", "codex", "conversation", false, false, "2030-01-02T00:00:00Z"), true);
    assert.equal(access.sessionGrant("cedar", "root")?.incarnation, "new");
    assert.equal(access.isConfirmedServiceRoot("summit", "integration", "cedar", "root", "tess"), true);
  } finally { access.close(); }
});

test("service confirmation failure rolls back the ownership claim", () => {
  const access = new AccessStore(":memory:");
  try {
    access.beginServiceStart({ relayMachine: "summit", serviceId: "integration", operationId: "op", sessionId: "root", machine: "cedar", agent: "codex", fingerprint: "fixture" });
    assert.throws(() => access.claimImport({ principalId: "tess", sessions: [{ principalId: "tess", machine: "cedar", sessionId: "root", incarnation: "inc" }], providers: [], histories: [] }, false, undefined, () => {
      assert.equal(access.confirmServiceStart("summit", "integration", "op", "cedar", "root", "tess", "inc"), true);
      throw new Error("simulated interruption");
    }), /simulated interruption/);
    assert.equal(access.sessionGrant("cedar", "root"), undefined);
    assert.equal(access.isConfirmedServiceRoot("summit", "integration", "cedar", "root", "tess"), false);
  } finally { access.close(); }
});

test("a replay cannot report success when the service confirmation is missing", async () => {
  const f = await fixture();
  try {
    const first = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(first.status, 201);
    const db = new DatabaseSync(f.db);
    try { db.prepare("DELETE FROM service_start_confirmation WHERE operation_id = ?").run(OPERATION); }
    finally { db.close(); }
    const replay = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(replay.status, 409);
    assert.equal(replay.body.error.code, "console-start-unavailable");
    assert.equal(f.cedar.creates.length, 1);
  } finally { await f.cleanup(); }
});

test("a replay survives a generation rotation and is scoped to the service", async () => {
  const rotated = { ...ADMISSION, service_generation: "generation-2" };
  const other = { ...ADMISSION, service_id: "other" };
  const f = await fixture([ADMISSION, rotated, other]);
  try {
    const first = await create(f.base, { ...SERVICE, session: SESSION });
    const replay = await create(f.base, { ...SERVICE, source_service_generation: "generation-2", session: SESSION });
    assert.equal(replay.body.data.session.id, first.body.data.session.id);
    assert.equal(f.cedar.creates.length, 1);
    const independent = await create(f.base, { ...SERVICE, source_service_id: "other", session: SESSION });
    assert.notEqual(independent.body.data.session.id, first.body.data.session.id);
    assert.equal(f.cedar.creates.length, 2);
  } finally { await f.cleanup(); }
});

test("a different request under the same operation id conflicts", async () => {
  const f = await fixture([{ ...ADMISSION, owners: ["tess", "dana"] }]);
  try {
    await create(f.base, { ...SERVICE, session: SESSION });
    for (const change of [{ machine: "summit" }, { owner: "dana" }, { session: { ...SESSION, prompt: "other" } }]) {
      const result = await create(f.base, { ...SERVICE, session: SESSION, ...change });
      assert.equal(result.status, 409, JSON.stringify(change));
      assert.equal(result.body.error.code, "console-start-operation-conflict");
    }
    assert.equal(f.summit.creates.length + f.cedar.creates.length, 1);
  } finally { await f.cleanup(); }
});

test("a concurrent retry and a retry after a failed create never post again", async () => {
  const f = await fixture();
  try {
    let release = (): void => {};
    f.cedar.state.hold = new Promise(resolve => { release = resolve; });
    const pending = create(f.base, { ...SERVICE, session: SESSION });
    for (let tries = 0; f.cedar.creates.length === 0 && tries < 200; tries += 1) await new Promise(resolve => setTimeout(resolve, 5));
    const concurrent = await create(f.base, { ...SERVICE, session: SESSION });
    assert.equal(concurrent.status, 409);
    assert.equal(concurrent.body.error.code, "console-start-unavailable");
    release();
    assert.equal((await pending).status, 201);
    assert.equal(f.cedar.creates.length, 1);

    const failedOperation = "019a3560-0000-7000-8000-000000000002";
    f.cedar.state.refuse = true;
    assert.equal((await create(f.base, { ...SERVICE, session: SESSION }, failedOperation)).status, 422);
    f.cedar.state.refuse = false;
    const retry = await create(f.base, { ...SERVICE, session: SESSION }, failedOperation);
    assert.equal(retry.status, 409);
    assert.equal(retry.body.error.code, "console-start-unavailable");
    assert.equal(f.cedar.creates.length, 2);
  } finally { await f.cleanup(); }
});

test("the operation record outlives the store that wrote it", async () => {
  const f = await fixture();
  try {
    const created = await create(f.base, { ...SERVICE, session: SESSION });
    const reopened = new AccessStore(f.db);
    const row = reopened.beginServiceStart({ relayMachine: "summit", serviceId: "integration", operationId: OPERATION, sessionId: "unused", machine: "cedar", agent: "claude", fingerprint: "unused" });
    reopened.close();
    assert.equal(row.sessionId, created.body.data.session.id);
  } finally { await f.cleanup(); }
});

test("the scan returns only this service's root sessions for the owner on the machine", async () => {
  const f = await fixture([{ ...ADMISSION, owners: ["tess", "dana"] }, { ...ADMISSION, service_id: "other" }]);
  try {
    const mine = (await create(f.base, { ...SERVICE, session: SESSION })).body.data.session.id as string;
    const otherOwner = (await create(f.base, { ...SERVICE, owner: "dana", session: SESSION }, "019a3560-0000-7000-8000-000000000002")).body.data.session.id as string;
    const otherMachine = (await create(f.base, { ...SERVICE, machine: "summit", session: SESSION }, "019a3560-0000-7000-8000-000000000003")).body.data.session.id as string;
    const otherService = (await create(f.base, { ...SERVICE, source_service_id: "other", session: SESSION }, "019a3560-0000-7000-8000-000000000004")).body.data.session.id as string;
    const access = new AccessStore(f.db);
    access.claimSession({ principalId: "tess", machine: "cedar", sessionId: "owner-root", incarnation: "owner-root-inc" });
    access.close();
    const board = new BoardStore(f.boardDb);
    board.applySnapshot("cedar", [
      boardRow("cedar", mine, rootLineage("cedar", mine)),
      boardRow("cedar", otherOwner, rootLineage("cedar", otherOwner)),
      boardRow("cedar", otherService, rootLineage("cedar", otherService)),
      boardRow("cedar", "owner-root", rootLineage("cedar", "owner-root")),
    ], true, NOW - 1000);
    board.applySnapshot("summit", [boardRow("summit", otherMachine, rootLineage("summit", otherMachine))], true, NOW - 1000);
    board.close();

    const { machine, ...selectors } = SERVICE;
    const result = await scan(f.base, { ...selectors, machine });
    assert.equal(result.status, 200);
    assert.equal(result.body.schema_version, "agent-session.board-view.v1");
    assert.deepEqual(result.body.records.map((record: any) => [record.machine, record.session_id, record.console_owner, record.lineage.parent]), [["cedar", mine, "tess", null]]);
    assert.deepEqual(result.body.machines.map((entry: any) => entry.machine), ["cedar"]);
  } finally { await f.cleanup(); }
});

test("the scan keeps its started-session and owner scope for an owner with globalRead", async () => {
  const f = await fixture([{ ...ADMISSION, owners: ["tess", "dana"] }], [], true);
  try {
    const mine = (await create(f.base, { ...SERVICE, session: SESSION })).body.data.session.id as string;
    const otherOwner = (await create(f.base, { ...SERVICE, owner: "dana", session: SESSION }, SECOND_OPERATION)).body.data.session.id as string;
    const access = new AccessStore(f.db);
    access.claimSession({ principalId: "tess", machine: "cedar", sessionId: "not-started", incarnation: "not-started-inc" });
    access.claimSession({ principalId: "dana", machine: "cedar", sessionId: "foreign-root", incarnation: "foreign-root-inc" });
    access.close();
    const board = new BoardStore(f.boardDb);
    board.applySnapshot("cedar", [mine, otherOwner, "not-started", "foreign-root"]
      .map(id => boardRow("cedar", id, rootLineage("cedar", id))), true, NOW - 1000);
    board.close();

    const result = await scan(f.base, SERVICE);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.records.map((record: any) => record.session_id), [mine]);
  } finally { await f.cleanup(); }
});

test("a scan root filter outside the grant answers like an unknown id", async () => {
  for (const ownerGlobalRead of [false, true]) {
    const f = await fixture([ADMISSION], [], ownerGlobalRead);
    try {
      const access = new AccessStore(f.db);
      access.claimSession({ principalId: "tess", machine: "cedar", sessionId: "granted-root", incarnation: "granted-root-inc" });
      access.claimSession({ principalId: "dana", machine: "cedar", sessionId: "foreign-root", incarnation: "foreign-root-inc" });
      access.claimSession({ principalId: "tess", machine: "summit", sessionId: "elsewhere-root", incarnation: "elsewhere-root-inc" });
      access.close();
      const started = new Map<string, string>();
      const rows: BoardRecord[] = [];
      for (const [index, [machine, root]] of [["cedar", "granted-root"], ["cedar", "foreign-root"], ["summit", "elsewhere-root"], ["cedar", "unowned-root"]].entries()) {
        const id = (await create(f.base, { ...SERVICE, session: SESSION }, `019a3560-0000-7000-8000-00000000000${index + 1}`)).body.data.session.id as string;
        started.set(root!, id);
        rows.push(boardRow("cedar", id, { ...rootLineage("cedar", id),
          parent: { machine, session_id: root, session_created_at: "2030-01-09T00:00:00Z" }, parent_revision: 1 }));
      }
      const board = new BoardStore(f.boardDb);
      board.applySnapshot("cedar", [...rows, ...["granted-root", "foreign-root", "unowned-root"].map(id => boardRow("cedar", id, rootLineage("cedar", id)))], true, NOW - 1000);
      board.applySnapshot("summit", [boardRow("summit", "elsewhere-root", rootLineage("summit", "elsewhere-root"))], true, NOW - 1000);
      board.close();

      const unknown = await scan(f.base, { ...SERVICE, root: "unknown-root" });
      assert.equal(unknown.status, 200);
      assert.deepEqual(unknown.body.records, []);
      for (const root of ["foreign-root", "elsewhere-root", "unowned-root"]) {
        assert.deepEqual(await scan(f.base, { ...SERVICE, root }), unknown, `${root}, globalRead ${ownerGlobalRead}`);
      }
      const granted = await scan(f.base, { ...SERVICE, root: "granted-root" });
      assert.deepEqual(granted.body.records.map((record: any) => record.session_id), [started.get("granted-root")]);
    } finally { await f.cleanup(); }
  }
});

test("the scan shows a re-parented start as a root and a session with an opener as not a root", async () => {
  const f = await fixture();
  try {
    const reparented = (await create(f.base, { ...SERVICE, session: SESSION })).body.data.session.id as string;
    const opened = (await create(f.base, { ...SERVICE, session: SESSION }, SECOND_OPERATION)).body.data.session.id as string;
    const elsewhere = { machine: "cedar", session_id: "elsewhere", session_created_at: "2030-01-09T00:00:00Z" };
    const board = new BoardStore(f.boardDb);
    board.applySnapshot("cedar", [
      // Started by this service and re-parented since: the opener stays null,
      // so the scan still shows it as the root top-level session.
      boardRow("cedar", reparented, {
        schema_version: "agent-session.session-lineage.v2", parent: elsewhere, opener: null, parent_revision: 1,
        starter: { kind: "console", via: "console" }, ended_ancestors: [],
      }),
      // Started by another session: a non-null opener rules it out as a root,
      // even though it carries no parent.
      boardRow("cedar", opened, {
        schema_version: "agent-session.session-lineage.v2", parent: null, opener: elsewhere, parent_revision: 0,
        starter: { kind: "session", via: "console" }, ended_ancestors: [],
      }),
    ], true, NOW - 1000);
    board.close();
    const result = await scan(f.base, SERVICE);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.records.map((record: any) => [record.machine, record.session_id]), [["cedar", reparented]]);
  } finally { await f.cleanup(); }
});

test("the scan publishes a start-mark ref only when its session is inside the grant", async () => {
  const f = await fixture();
  try {
    const inside = (await create(f.base, { ...SERVICE, session: SESSION })).body.data.session.id as string;
    const outside = (await create(f.base, { ...SERVICE, session: SESSION }, SECOND_OPERATION)).body.data.session.id as string;
    // inside-mark is owned by the grant's principal on the queried machine.
    // foreign-mark is owned by a principal the grant does not cover (owner
    // exclusion); elsewhere-mark is on a machine outside the query (machine
    // exclusion). Both mark records the service started, so the records are
    // published even though their refs are not.
    const access = new AccessStore(f.db);
    access.claimSession({ principalId: "tess", machine: "cedar", sessionId: "inside-mark", incarnation: "inside-mark-inc" });
    access.claimSession({ principalId: "dana", machine: "cedar", sessionId: "foreign-mark", incarnation: "foreign-mark-inc" });
    access.claimSession({ principalId: "tess", machine: "summit", sessionId: "elsewhere-mark", incarnation: "elsewhere-mark-inc" });
    access.claimSession({ principalId: "tess", machine: "cedar", sessionId: inside, incarnation: `inc-${inside}`,
      dispatcher: { machine: "cedar", sessionId: "inside-mark", repoName: "repo" } });
    access.claimSession({ principalId: "tess", machine: "cedar", sessionId: outside, incarnation: `inc-${outside}`,
      dispatcher: { machine: "cedar", sessionId: "foreign-mark" },
      launcher: { machine: "summit", sessionId: "elsewhere-mark" } });
    access.close();
    const board = new BoardStore(f.boardDb);
    board.applySnapshot("cedar", [
      boardRow("cedar", inside, rootLineage("cedar", inside)),
      boardRow("cedar", outside, rootLineage("cedar", outside)),
    ], true, NOW - 1000);
    board.close();

    const result = await scan(f.base, SERVICE);
    assert.equal(result.status, 200);
    const insideRecord = result.body.records.find((item: any) => item.session_id === inside);
    const outsideRecord = result.body.records.find((item: any) => item.session_id === outside);
    assert.ok(insideRecord, "the service-started root is published");
    assert.ok(outsideRecord, "the service-started root is published");
    // The ref inside the grant is published unchanged.
    assert.deepEqual(insideRecord.dispatched_by, { machine: "cedar", session_id: "inside-mark", repo_name: "repo" });
    // The dispatcher is owned by a principal outside the grant and the launcher
    // sits on a machine outside the query, so neither ref is published.
    assert.equal("dispatched_by" in outsideRecord, false);
    assert.equal("launched_by" in outsideRecord, false);
  } finally { await f.cleanup(); }
});

test("the scan nulls a re-parented start's parent unless its session is inside the grant", async () => {
  const f = await fixture();
  try {
    const parentedInside = (await create(f.base, { ...SERVICE, session: SESSION })).body.data.session.id as string;
    const parentedForeign = (await create(f.base, { ...SERVICE, session: SESSION }, SECOND_OPERATION)).body.data.session.id as string;
    const parentedElsewhere = (await create(f.base, { ...SERVICE, session: SESSION }, "019a3560-0000-7000-8000-000000000003")).body.data.session.id as string;
    const parentedUngranted = (await create(f.base, { ...SERVICE, session: SESSION }, "019a3560-0000-7000-8000-000000000004")).body.data.session.id as string;
    // The parent refs: parent-inside is owned by the grant's principal on the
    // queried machine; parent-foreign is owned by a principal the grant does
    // not cover (owner exclusion); parent-elsewhere is on a machine outside
    // the query (machine exclusion); ungranted-mark carries no grant at all
    // and fails closed. Each is a session this service started and re-parented
    // since, so the records are published even though their parents are not.
    const access = new AccessStore(f.db);
    access.claimSession({ principalId: "tess", machine: "cedar", sessionId: "parent-inside", incarnation: "parent-inside-inc" });
    access.claimSession({ principalId: "dana", machine: "cedar", sessionId: "parent-foreign", incarnation: "parent-foreign-inc" });
    access.claimSession({ principalId: "tess", machine: "summit", sessionId: "parent-elsewhere", incarnation: "parent-elsewhere-inc" });
    access.close();
    const parentRef = (machine: string, sessionId: string) => ({ machine, session_id: sessionId, session_created_at: "2030-01-09T00:00:00Z" });
    const reparentedLineage = (parent: { machine: string; session_id: string; session_created_at: string }) => ({
      schema_version: "agent-session.session-lineage.v2", parent, opener: null, parent_revision: 1,
      starter: { kind: "console", via: "console" }, ended_ancestors: [],
    });
    const board = new BoardStore(f.boardDb);
    board.applySnapshot("cedar", [
      boardRow("cedar", parentedInside, reparentedLineage(parentRef("cedar", "parent-inside"))),
      boardRow("cedar", parentedForeign, reparentedLineage(parentRef("cedar", "parent-foreign"))),
      boardRow("cedar", parentedElsewhere, reparentedLineage(parentRef("summit", "parent-elsewhere"))),
      boardRow("cedar", parentedUngranted, reparentedLineage(parentRef("cedar", "ungranted-mark"))),
    ], true, NOW - 1000);
    board.close();

    const result = await scan(f.base, SERVICE);
    assert.equal(result.status, 200);
    const parentOf = (sessionId: string) => {
      const record = result.body.records.find((item: any) => item.session_id === sessionId);
      assert.ok(record, "the re-parented service-started root is published");
      return record.lineage.parent;
    };
    // The parent inside the grant is published unchanged.
    assert.deepEqual(parentOf(parentedInside), parentRef("cedar", "parent-inside"));
    // The parents outside the grant are redacted: owner exclusion, machine
    // exclusion, and no grant at all.
    assert.equal(parentOf(parentedForeign), null);
    assert.equal(parentOf(parentedElsewhere), null);
    assert.equal(parentOf(parentedUngranted), null);
  } finally { await f.cleanup(); }
});

test("a session the service started that lost its root lineage is not a candidate", async () => {
  const f = await fixture();
  try {
    const id = (await create(f.base, { ...SERVICE, session: SESSION })).body.data.session.id as string;
    const board = new BoardStore(f.boardDb);
    board.applySnapshot("cedar", [boardRow("cedar", id, null)], true, NOW - 1000);
    board.close();
    assert.deepEqual((await scan(f.base, SERVICE)).body.records, []);
  } finally { await f.cleanup(); }
});

test("a malformed scan is refused without a session-scoped fallback", async () => {
  const f = await fixture();
  try {
    const { owner: _owner, ...withoutOwner } = SERVICE;
    const { machine: _machine, ...withoutMachine } = SERVICE;
    for (const query of [
      withoutOwner, withoutMachine,
      { ...SERVICE, source_session_id: "dispatcher", source_incarnation: "inc" },
      { ...SERVICE, state: "nonsense" },
      { ...SERVICE, unknown: "1" },
    ]) {
      const result = await scan(f.base, query);
      assert.equal(result.status, 400, JSON.stringify(query));
      assert.equal(result.body.error.code, "board-query-invalid", JSON.stringify(query));
    }
  } finally { await f.cleanup(); }
});

test("service admissions require explicit capabilities and configured relays, owners and machines", () => {
  const env = {
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([
      { id: "tess", token: "t".repeat(32), machines: ["summit"], permissions: [] },
      { id: "root", token: "r".repeat(32), machines: ["summit"], permissions: [] },
    ]),
    AGENT_CONSOLE_STATE_DB: "/data/access.sqlite",
    AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "summit", url: "http://127.0.0.1:1", token: "m".repeat(32) }]),
    AGENT_CONSOLE_COORDINATION_RELAYS: JSON.stringify([{ machine: "summit", token: "a".repeat(32), ingress_token: "b".repeat(32) }]),
  };
  const scope = { relay_machine: "summit", service_id: "integration", service_generation: "generation-1", owners: ["tess"], machines: ["summit"] };
  const entry = { ...scope, capabilities: ["message", "console-start"] };
  const load = (value: unknown) => loadConfig({ ...env, AGENT_CONSOLE_CONSOLE_START_SERVICES: JSON.stringify(value) }).consoleStartServices;
  assert.deepEqual(loadConfig(env).consoleStartServices, []);
  assert.throws(() => load([scope]), /CONSOLE_START_SERVICES/);
  assert.deepEqual(load([entry]), [entry]);
  // Two generations of one service may overlap during a rotation.
  assert.equal(load([entry, { ...entry, service_generation: "generation-2" }])?.length, 2);
  const coordinator = { ...entry, console_role: "coordinator" };
  assert.deepEqual(load([coordinator]), [coordinator]);
  const domain = { ...entry, console_role: "coordinator", session_role: "domain-coordinator" };
  assert.deepEqual(load([domain]), [domain]);
  for (const invalid of [
    {}, [{ ...entry, extra: 1 }], [entry, entry], [{ ...entry, relay_machine: "pine" }],
    [{ ...entry, service_id: "bad id" }], [{ ...entry, service_generation: "" }],
    [{ ...entry, owners: [] }], [{ ...entry, owners: ["stranger"] }], [{ ...entry, owners: ["root"] }],
    [{ ...entry, machines: [] }], [{ ...entry, machines: ["pine"] }],
    [{ ...entry, capabilities: [] }], [{ ...entry, capabilities: "message" }],
    [{ ...entry, capabilities: ["message", "unknown"] }],
    [{ ...entry, console_role: "worker" }], [{ ...entry, console_role: "domain-coordinator" }],
    [{ ...entry, session_role: "worker" }], [{ ...entry, session_role: "" }], [{ ...entry, session_role: null }],
    [{ ...entry, console_role: "" }], [{ ...entry, console_role: null }], [{ ...entry, console_role: true }],
  ]) assert.throws(() => load(invalid), /CONSOLE_START_SERVICES/, JSON.stringify(invalid));
});

test("a service can start agy with an account only on a supporting destination", async () => {
  const f = await fixture();
  try {
    const request = { ...SERVICE, session: { ...SESSION, agent: "agy", account: "example" } };
    assert.equal((await create(f.base, request)).body.error.code, "agy-account-unsupported");
    assert.equal(f.cedar.creates.length, 0);
    f.cedar.state.agyAccount = true;
    const invalid = await create(f.base, { ...request, session: { ...request.session, account: "bad/name" } }, "019a3560-0000-7000-8000-000000000002");
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error.message, "invalid create-session field: account");
    assert.equal(f.cedar.creates.length, 0);
    assert.equal((await create(f.base, request, "019a3560-0000-7000-8000-000000000003")).status, 201);
    assert.equal(f.cedar.creates[0]!.account, "example");
  } finally { await f.cleanup(); }
});

test("a managed agy start forwards an account and replacement only with account support", async t => {
  const f = await fixture();
  t.after(f.cleanup);
  const store = new AccessStore(f.db);
  t.after(() => store.close());
  store.claimSession({ principalId: "tess", machine: "summit", sessionId: "caller", incarnation: "caller-inc" });
  store.claimSession({ principalId: "tess", machine: "cedar", sessionId: "Old_1", incarnation: "old-inc" });
  const request = {
    source_session_id: "caller", source_incarnation: "caller-inc", machine: "cedar",
    session: { agent: "agy", account: "example", replaces: "Old_1" },
  };

  const refused = await create(f.base, request);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "agy-account-unsupported");
  assert.equal(f.cedar.creates.length, 0);

  f.cedar.state.agyAccount = true;
  const started = await create(f.base, request, SECOND_OPERATION);
  assert.equal(started.status, 201);
  assert.equal(f.cedar.creates.length, 1);
  assert.equal(f.cedar.creates[0].account, "example");
  assert.equal(f.cedar.creates[0].replaces, "Old_1");
});
