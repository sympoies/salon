import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import { BoardAggregator } from "../src/board/ingest.ts";
import { BoardStore } from "../src/board/store.ts";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

// #1562: a session created through the web create route was missing from the
// relay board while a CLI-started session was listed. These scenarios create
// one session through the web create route and one through the coordination
// relay, then read the relay board (GET /api/coordination/board/v1, scoped to
// the principal that owns the calling session) as that principal.
//
// The stand-in daemon follows the create contract: a create `lineage` accepts
// only `schema_version`, `opener`, `parent` and `starter` (unknown keys are a
// 400 `lineage-invalid`), and the daemon stamps `parent_revision: 0` when it
// stores the lineage, which the board projection then sends.

const NOW = Date.parse("2030-01-10T00:00:00Z");
const CREATED_AT = "2030-01-09T12:00:00Z";
const MACHINE = "cedar";
const OPERATOR = "cedar-operator";
const RELAY = "cedar-relay";
const LINEAGE_KEYS = new Set(["schema_version", "opener", "parent", "starter"]);

interface DaemonSession {
  id: string;
  agent: string;
  cwd: string;
  title: string | null;
  status: string;
  session_incarnation: string;
  coordination_mode: string;
  coordination_available: boolean;
  lineage?: Record<string, unknown>;
}

function daemon() {
  const sessions: DaemonSession[] = [{
    id: "dispatcher", agent: "claude", cwd: "/abs/path", title: "Dispatcher",
    status: "running", session_incarnation: "disp-inc", coordination_mode: "advisory",
    coordination_available: true,
  }];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    assert.equal(req.headers.authorization, `Bearer ${OPERATOR}`);
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && req.url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { coordination: { remote_messaging_supported: true }, sessions } }));
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/board/closed/v1")) {
      res.end(JSON.stringify({ ok: true, data: { board_closed: {
        schema_version: "agent-session.board-closed.v1", record_schema: "agent-session.board-record.v1",
        machine: MACHINE, entries: [], next_cursor: "ledger:0",
      } } }));
      return;
    }
    if (req.method === "GET" && req.url === "/board/v1") {
      const records = sessions.filter(session => session.status === "running").map(session => ({
        machine: MACHINE, session_id: session.id, session_incarnation: session.session_incarnation,
        messaging_supported: session.coordination_available === true, provider: session.agent,
        state: "live", runtime_status: session.status, created_at: CREATED_AT, updated_at: CREATED_AT,
        repo_name: null, cwd: null, agent_profile: null, title: session.title, title_state: null,
        turn_state: null, closed_at: null, close_reason: null, summary: null,
        ...(session.lineage ? { lineage: session.lineage } : {}),
      }));
      res.end(JSON.stringify({ ok: true, data: { board: {
        schema_version: "agent-session.board.v1", record_schema: "agent-session.board-record.v1",
        machine: MACHINE, records, skipped_count: 0,
      } } }));
      return;
    }
    if (req.method === "POST" && req.url === "/sessions") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      // The create contract: only the four lineage members are accepted.
      if (body.lineage !== undefined && body.lineage !== null) {
        const keys = Object.keys(body.lineage as Record<string, unknown>);
        if (keys.some(key => !LINEAGE_KEYS.has(key))) {
          res.writeHead(400);
          res.end(JSON.stringify({ ok: false, error: { code: "lineage-invalid", message: "unknown lineage member" } }));
          return;
        }
      }
      const session: DaemonSession = {
        id: String(body.id), agent: String(body.agent), cwd: String(body.cwd ?? "/abs/path"),
        title: typeof body.title === "string" ? body.title : null, status: "running",
        session_incarnation: `inc-${String(body.id)}`, coordination_mode: "advisory",
        coordination_available: true,
        // The daemon stores the lineage and stamps the parent revision itself.
        ...(body.lineage ? { lineage: { ...(body.lineage as object), parent_revision: 0 } } : {}),
      };
      sessions.push(session);
      res.writeHead(201);
      res.end(JSON.stringify({ ok: true, data: { session } }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false, error: { code: "not-found", message: "not found" } }));
  });
  return { server, sessions };
}

interface Fixture {
  base: string;
  dir: string;
  accessDb: string;
  boardDb: string;
  daemonUrl: string;
  cleanup: () => Promise<void>;
}

async function fixture(grants: ReadonlyArray<{ principalId: string; sessionId: string; incarnation: string }>): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), "board-web-create-visibility-"));
  const accessDb = join(dir, "access.sqlite");
  const boardDb = join(dir, "board.sqlite");
  const d = daemon();
  const daemonAddress = await listenOnLoopback(d.server);
  const access = new AccessStore(accessDb);
  for (const grant of grants) access.claimSession({ principalId: grant.principalId, machine: MACHINE, ...grant });
  access.close();
  const config = makeEdgeConfig({
    openAccess: false, multiUser: true, accessDbPath: accessDb,
    principals: [
      { id: "tess", token: "browser-tess", machines: [MACHINE], permissions: [] },
      { id: "dana", token: "browser-dana", machines: [MACHINE], permissions: [] },
    ],
    machines: [{ name: MACHINE, url: daemonAddress.base, token: OPERATOR }],
    coordinationRelays: [{ machine: MACHINE, token: RELAY, ingress_token: "cedar-ingress" }],
    board: { dbPath: boardDb, retention: "3d" },
  });
  const edge = createEdgeServer(config, { board: { autoStart: false, now: () => NOW } });
  const { base } = await listenOnLoopback(edge);
  return {
    base, dir, accessDb, boardDb, daemonUrl: daemonAddress.base,
    cleanup: async () => {
      await Promise.all([edge, d.server].map((server) => new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** One aggregator poll, as the board's background ingestion would run it. */
async function ingest(f: Fixture): Promise<void> {
  const store = new BoardStore(f.boardDb);
  try {
    await new BoardAggregator(store, [{ name: MACHINE, url: f.daemonUrl, token: OPERATOR }], { retention: "3d", now: () => NOW }).ingestAll();
  } finally { store.close(); }
}

async function webCreate(f: Fixture, token: string, title: string): Promise<string> {
  const response = await fetch(`${f.base}/api/sessions/${MACHINE}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ agent: "claude", cwd: "/abs/path", title }),
  });
  const body = await response.json() as { data?: { session?: { id?: string } } };
  assert.equal(response.status, 201, JSON.stringify(body));
  assert.equal(typeof body.data?.session?.id, "string");
  return body.data!.session!.id!;
}

async function cliCreate(f: Fixture): Promise<string> {
  const dispatcherRef = { machine: MACHINE, session_id: "dispatcher", session_created_at: CREATED_AT, session_incarnation: "disp-inc" };
  const response = await fetch(`${f.base}/api/coordination/sessions/v1`, {
    method: "POST",
    headers: { authorization: `Bearer ${RELAY}`, "content-type": "application/json" },
    body: JSON.stringify({
      source_session_id: "dispatcher", source_incarnation: "disp-inc", machine: MACHINE,
      session: {
        agent: "claude", cwd: "/abs/path", title: "CLI-started",
        lineage: { schema_version: "agent-session.session-lineage.v2", opener: dispatcherRef, parent: dispatcherRef, starter: { kind: "session", via: "console" } },
      },
    }),
  });
  const body = await response.json() as { data?: { session?: { id?: string } } };
  assert.equal(response.status, 201, JSON.stringify(body));
  assert.equal(typeof body.data?.session?.id, "string");
  return body.data!.session!.id!;
}

async function relayBoard(f: Fixture): Promise<string[]> {
  const response = await fetch(
    `${f.base}/api/coordination/board/v1?source_session_id=dispatcher&source_incarnation=disp-inc`,
    { headers: { authorization: `Bearer ${RELAY}` } },
  );
  const body = await response.json() as { records?: Array<{ session_id: string }> };
  assert.equal(response.status, 200, JSON.stringify(body));
  return (body.records ?? []).map(record => record.session_id).sort();
}

test("relay board lists a web-Console-created session beside a CLI-started one for the same principal", async () => {
  const f = await fixture([{ principalId: "tess", sessionId: "dispatcher", incarnation: "disp-inc" }]);
  try {
    await ingest(f);
    const webId = await webCreate(f, "browser-tess", "Web-created");
    const cliId = await cliCreate(f);
    // The board reads only what ingestion has stored: both creates are
    // missing until the next poll, and present after it.
    assert.deepEqual(await relayBoard(f), ["dispatcher"],
      "creates are not listed until the next aggregator poll");
    await ingest(f);
    const grants = new AccessStore(f.accessDb);
    try {
      assert.equal(grants.sessionGrant(MACHINE, webId)?.principalId, "tess");
      assert.equal(grants.sessionGrant(MACHINE, cliId)?.principalId, "tess");
    } finally { grants.close(); }
    assert.deepEqual(await relayBoard(f), ["dispatcher", cliId, webId].sort(),
      "relay board lists the web-created session beside the CLI-started one");
  } finally { await f.cleanup(); }
});

test("relay board hides a web-Console-created session owned by another principal", async () => {
  const f = await fixture([{ principalId: "tess", sessionId: "dispatcher", incarnation: "disp-inc" }]);
  try {
    await ingest(f);
    // Fixture: the web route is exercised as dana; the relay reader is tess
    // (the dispatcher owner).
    const webId = await webCreate(f, "browser-dana", "Dana's web session");
    const cliId = await cliCreate(f);
    await ingest(f);
    // Ingestion kept the web-created row, so the omission below is the
    // relay scope, not a dropped record.
    const board = new BoardStore(f.boardDb);
    try {
      assert.ok(
        board.rows(MACHINE).some((row) => row.session_id === webId),
        "ingestion stored the web-created row",
      );
    } finally { board.close(); }
    const grants = new AccessStore(f.accessDb);
    try {
      assert.equal(grants.sessionGrant(MACHINE, webId)?.principalId, "dana");
      assert.equal(grants.sessionGrant(MACHINE, cliId)?.principalId, "tess");
    } finally { grants.close(); }
    assert.deepEqual(await relayBoard(f), ["dispatcher", cliId].sort(),
      "the relay board, scoped to the calling session's owner, omits dana's session");
  } finally { await f.cleanup(); }
});
