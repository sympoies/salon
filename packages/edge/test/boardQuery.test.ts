import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { runTestCredential } from "../scripts/test-credential.ts";
import { AccessStore } from "../src/accessStore.ts";
import { sessionViewerAccess } from "../src/crossOwnerSessionAccess.ts";
import { buildBoardView, parseBoardQuery, type BoardView } from "../src/board/query.ts";
import type { BoardRecord } from "../src/board/record.ts";
import { BoardStore } from "../src/board/store.ts";
import { boardViewForRequest } from "../src/board/routes.ts";
import type { BoardService } from "../src/board/service.ts";
import type { EdgeConfig } from "../src/config.ts";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "agent-console-board-query-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));
let counter = 0;

const NOW = Date.parse("2030-01-10T00:00:00Z");
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

function row(machine: string, id: string, overrides: Partial<Record<keyof BoardRecord, unknown>> = {}): BoardRecord {
  return {
    machine,
    session_id: id,
    session_incarnation: `${id}-inc`,
    messaging_supported: true,
    repo_name: "nils-cli",
    cwd: "~/workspace/nils-cli",
    provider: "claude",
    agent_profile: null,
    title: `private-title-${id}`,
    title_state: null,
    turn_state: null,
    state: "live",
    runtime_status: "running",
    created_at: "2030-01-01T00:00:00Z",
    updated_at: iso(NOW - HOUR),
    closed_at: null,
    close_reason: null,
    summary: null,
    ...overrides,
  } as BoardRecord;
}

function closed(machine: string, id: string, closedAtMs: number, reason = "deleted"): BoardRecord {
  return row(machine, id, {
    state: "closed", runtime_status: null, messaging_supported: false, closed_at: iso(closedAtMs), close_reason: reason,
  });
}

interface Fixture {
  base: string;
  edge: Server;
  cleanup: () => Promise<void>;
}

test("layout keeps configured machines outside the principal view and filters stale keys before the bound", async () => {
  const f = await fixture();
  try {
    const response = await fetch(`${f.base}/api/layout`, {
      method: "PUT", headers: { authorization: "Bearer browser-dana", "content-type": "application/json" },
      body: JSON.stringify({ order: [...Array.from({ length: 256 }, (_, i) => `retired/s${i}`), "host-a/unseen", "host-b/new"], base_revision: 0 }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { data: { order: string[]; revision: number } };
    assert.deepEqual(body.data.order, ["host-a/unseen", "host-b/new"]);
    assert.equal(body.data.revision, 1);
  } finally { await f.cleanup(); }
});

test("board startup retention updates an inactive principal layout", async () => {
  const f = await fixture({ seedLayouts: true, autoStart: true });
  try {
    const response = await fetch(`${f.base}/api/layout`, { headers: { authorization: "Bearer browser-dana" } });
    const body = await response.json() as { data: { order: string[]; revision: number } };
    assert.deepEqual(body.data.order, ["host-b/b-live"]);
    assert.equal(body.data.revision, 2);
  } finally { await f.cleanup(); }
});

// tess owns every seeded session except dana's b-live, so tess's scoped view
// exercises the filters; principal scoping itself is boardPrincipalScope.test.ts.
const OWNER_SESSIONS: ReadonlyArray<[string, string]> = [
  ["host-a", "a-live"], ["host-a", "a-newer"], ["host-a", "a-stopped"], ["host-a", "a-old-stopped"],
  ["host-a", "a-closed"], ["host-a", "a-old-closed"], ["host-b", "b-stopped"], ["host-b", "b-closed"],
];

async function fixture(options: {
  board?: boolean;
  seed?: (store: BoardStore) => void;
  retention?: "3d" | "1mo";
  ownerSessions?: ReadonlyArray<[string, string]>;
  seedLayouts?: boolean;
  autoStart?: boolean;
  serviceGrant?: boolean;
  serviceOwners?: string[];
  serviceMachines?: string[];
  rootPrincipal?: boolean;
  managedPrincipal?: boolean;
  interactiveOwner?: boolean;
  inactiveMachine?: string;
  secondRelay?: boolean;
  consoleAdmission?: boolean;
  startMarks?: ReadonlyArray<{ sessionId: string; dispatcher?: { machine: string; sessionId: string; repoName?: string }; launcher?: { machine: string; sessionId: string; repoName?: string } }>;
} = {}): Promise<Fixture> {
  const dir = join(tempRoot, `case-${++counter}`);
  const accessDb = join(dir, "access.sqlite");
  const boardDb = join(dir, "board.sqlite");
  const access = new AccessStore(accessDb);
  if (options.seedLayouts) access.writeLayout("dana", ["host-a/a-old-closed", "host-b/b-live"], 0);
  access.claimSession({ principalId: "dana", machine: "host-b", sessionId: "b-live", incarnation: "b-live-inc" });
  if (options.interactiveOwner) access.claimSession({
    principalId: "tester-interactive", machine: "host-a", sessionId: "interactive-live", incarnation: "interactive-live-inc",
  });
  access.close();
  // One transaction keeps the bulk cases fast.
  const db = new DatabaseSync(accessDb);
  const insert = db.prepare("INSERT INTO session_ownership (machine, session_id, incarnation, principal_id) VALUES (?, ?, ?, 'tess')");
  db.exec("BEGIN");
  for (const [machine, sessionId] of [...OWNER_SESSIONS, ...(options.ownerSessions ?? [])]) insert.run(machine, sessionId, `${sessionId}-inc`);
  db.exec("COMMIT");
  db.close();
  if (options.managedPrincipal) {
    runTestCredential(["grant", "--db", accessDb, "--principal", "tester-reader", "--machine", "host-a", "--session", "a-live"]);
  }
  if (options.startMarks) {
    const marked = new AccessStore(accessDb);
    for (const { sessionId, ...mark } of options.startMarks) {
      marked.claimSession({ principalId: "tess", machine: "host-a", sessionId, incarnation: `${sessionId}-inc`, ...mark });
    }
    marked.close();
  }
  if (options.board !== false) {
    const store = new BoardStore(boardDb);
    // host-a is fresh; host-b was last seen long ago and is unavailable.
    store.applySnapshot("host-b", [
      row("host-b", "b-live"),
      row("host-b", "b-stopped", { state: "stopped", runtime_status: "stopped" }),
    ], true, NOW - 2 * DAY);
    store.applyClosed("host-b", [closed("host-b", "b-closed", NOW - 3 * HOUR, "archived")], "L1:1");
    store.applySnapshot("host-a", [
      ...(options.interactiveOwner ? [row("host-a", "interactive-live")] : []),
      row("host-a", "a-live", { updated_at: iso(NOW - 2 * HOUR) }),
      row("host-a", "a-newer", { updated_at: iso(NOW - HOUR), repo_name: "agent-console" }),
      row("host-a", "a-stopped", { state: "stopped", runtime_status: "missing", updated_at: iso(NOW - 2 * DAY) }),
      row("host-a", "a-old-stopped", { state: "stopped", runtime_status: "stopped", updated_at: iso(NOW - 10 * DAY) }),
    ], true, NOW - 10_000);
    store.applyClosed("host-a", [
      closed("host-a", "a-closed", NOW - 30 * 60_000),
      closed("host-a", "a-old-closed", NOW - 5 * DAY),
    ], "L1:2");
    options.seed?.(store);
    store.close();
  }
  const config: EdgeConfig = makeEdgeConfig({
    openAccess: false,
    multiUser: true,
    accessDbPath: accessDb,
    principals: [
      { id: "tess", token: "browser-tess", machines: ["host-a", "host-b"], permissions: ["debug"], ...(options.serviceGrant ? { boardServiceGrants: [{ service_id: "reader", service_generation: "1", source_machines: ["host-a"], owners: options.serviceOwners ?? ["tess", "dana"], machines: options.serviceMachines ?? ["host-a", "host-b"] }] } : {}) },
      { id: "dana", token: "browser-dana", machines: ["host-b"], permissions: [] },
      ...(options.rootPrincipal ? [{ id: "root", token: "root-token", machines: [], permissions: [] }] : []),
      ...(options.interactiveOwner ? [
        { id: "tester-interactive", token: "", managedCredential: true, interactiveTest: true as const, machines: ["host-a"], permissions: [] },
        { id: "sender-fixture", token: "", managedCredential: true, sendOnly: true as const, machines: ["host-a"], permissions: [] },
      ] : []),
      ...(options.managedPrincipal ? [{ id: "tester-reader", token: "", managedCredential: true, machines: ["host-a"], permissions: [] }] : []),
    ],
    machines: [
      { name: "host-b", url: "http://127.0.0.1:9", token: "b-operator", ...(options.inactiveMachine === "host-b" ? { active: false } : {}) },
      { name: "host-a", url: "http://127.0.0.1:9", token: "a-operator" },
    ],
    ...(options.consoleAdmission ? { consoleStartServices: [{ relay_machine: "host-a", service_id: "reader", service_generation: "1", capabilities: ["console-start"], owners: ["tess"], machines: ["host-a"] }] } : {}),
    coordinationRelays: [{ machine: "host-a", token: "host-a-relay-token", ingress_token: "host-a-ingress-token" }, ...(options.secondRelay ? [{ machine: "host-b", token: "host-b-relay-token", ingress_token: "host-b-ingress-token" }] : [])],
    ...(options.board === false ? {} : { board: { dbPath: boardDb, retention: options.retention ?? "3d" } }),
  });
  const edge = createEdgeServer(config, { board: { autoStart: options.autoStart ?? false, now: () => NOW } });
  const { base } = await listenOnLoopback(edge);
  return {
    base,
    edge,
    cleanup: async () => {
      await new Promise<void>((resolve) => { edge.closeAllConnections(); edge.close(() => resolve()); });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface View {
  schema_version: string;
  record_schema: string;
  generated_at: string;
  retention: string;
  effective_since: string;
  since_capped: boolean;
  machines: Array<{ machine: string; available: boolean; last_seen_at: string | null }>;
  records: Array<BoardRecord & { console_owner?: string | null }>;
  truncated: boolean;
  grant_complete?: boolean;
  excluded_owner_count?: number;
}

async function uiBoard(base: string, query = "", token = "browser-tess"): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/api/board${query}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, body: await response.json() };
}

async function relayBoard(base: string, query = "", token = "host-a-relay-token"): Promise<{ status: number; body: any }> {
  const sep = query ? "&" : "";
  const response = await fetch(
    `${base}/api/coordination/board/v1?source_session_id=a-live&source_incarnation=a-live-inc${sep}${query}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  return { status: response.status, body: await response.json() };
}

const keys = (view: View): string[] => view.records.map((record) => `${record.machine}/${record.session_id}`);

test("the console route serves the reader's scoped view in the board-view shape", async () => {
  const f = await fixture();
  try {
    const result = await uiBoard(f.base);
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    const view = result.body.data.board as View;
    assert.equal(view.schema_version, "agent-session.board-view.v1");
    assert.equal(view.record_schema, "agent-session.board-record.v1");
    assert.equal(view.generated_at, iso(NOW));
    assert.equal(view.retention, "3d");
    assert.equal(view.effective_since, iso(NOW - 3 * DAY));
    assert.equal(view.since_capped, false);
    assert.deepEqual(view.machines, [
      { machine: "host-a", available: true, last_seen_at: iso(NOW - 10_000) },
      { machine: "host-b", available: false, last_seen_at: iso(NOW - 2 * DAY) },
    ]);
    // host-b is unavailable, so only its closed row remains. Rows beyond the
    // retention window are omitted.
    assert.deepEqual(keys(view), [
      "host-a/a-newer", "host-a/a-live", "host-a/a-stopped", "host-a/a-closed", "host-b/b-closed",
    ]);
    assert.equal(view.truncated, false);
    const owners = Object.fromEntries(view.records.map((record) => [record.session_id, record.console_owner]));
    assert.deepEqual(owners, { "a-newer": "tess", "a-live": "tess", "a-stopped": "tess", "a-closed": "tess", "b-closed": "tess" });
    // messaging_supported keeps the peers meaning: only relay-registered machines.
    assert.equal(view.records.find((record) => record.session_id === "a-live")?.messaging_supported, true);
    assert.equal(view.records.find((record) => record.session_id === "b-closed")?.messaging_supported, false);

    // dana may use host-b only, and her one session there is on an unavailable machine.
    const dana = (await uiBoard(f.base, "", "browser-dana")).body.data.board as View;
    assert.deepEqual(dana.machines.map((machine) => machine.machine), ["host-b"]);
    assert.deepEqual(keys(dana), []);
  } finally {
    await f.cleanup();
  }
});

test("state, since, repo, and machine filter the view and since is clamped to retention", async () => {
  const f = await fixture();
  try {
    const cases: Array<[string, string[]]> = [
      ["?state=live", ["host-a/a-newer", "host-a/a-live"]],
      ["?state=stopped", ["host-a/a-stopped"]],
      ["?state=closed", ["host-a/a-closed", "host-b/b-closed"]],
      ["?state=all&since=1h", ["host-a/a-newer", "host-a/a-live", "host-a/a-closed"]],
      ["?since=90m", ["host-a/a-newer", "host-a/a-live", "host-a/a-closed"]],
      ["?repo=agent-console", ["host-a/a-newer"]],
      ["?repo=Agent-Console", []],
      ["?machine=host-b", ["host-b/b-closed"]],
      ["?machine=host-a&state=closed", ["host-a/a-closed"]],
    ];
    for (const [query, expected] of cases) {
      const result = await uiBoard(f.base, query);
      assert.equal(result.status, 200, query);
      assert.deepEqual(keys(result.body.data.board), expected, query);
    }
    const filtered = (await uiBoard(f.base, "?machine=host-a")).body.data.board as View;
    assert.equal(filtered.machines.length, 2, "machines lists every machine of the reader regardless of the filter");

    const capped = (await uiBoard(f.base, "?since=1mo")).body.data.board as View;
    assert.equal(capped.since_capped, true);
    assert.equal(capped.effective_since, iso(NOW - 3 * DAY));
    const exact = (await uiBoard(f.base, "?since=3d")).body.data.board as View;
    assert.equal(exact.since_capped, false);
    const week = (await uiBoard(f.base, "?since=1w")).body.data.board as View;
    assert.equal(week.since_capped, true);
    // An over-long since is clamped, never rejected.
    for (const since of ["1000000m", "99999999999999999999999d"]) {
      const huge = await uiBoard(f.base, `?since=${since}`);
      assert.equal(huge.status, 200, since);
      assert.equal(huge.body.data.board.since_capped, true, since);
      assert.equal(huge.body.data.board.effective_since, iso(NOW - 3 * DAY), since);
    }
  } finally {
    await f.cleanup();
  }
});

// lineage.v2: a coordinator tree on available host-a; the tree follows `parent` only.
const CREATED = "2030-01-01T00:00:00Z";
const ref = (id: string, machine = "host-a") => ({ machine, session_id: id, session_created_at: CREATED });
function treeLineage(parent: string | null, parentMachine = "host-a", parentCreatedAt = CREATED) {
  const parentRef = parent === null ? null : { ...ref(parent, parentMachine), session_created_at: parentCreatedAt };
  return {
    parent: parentRef,
    opener: parentRef,
    parent_revision: 0,
    starter: parent === null ? { kind: "operator", via: "console" } : { kind: "session", via: "console" },
    budget: null,
  };
}
// "ghost" is tess's session that is gone from the store; dana owns
// "dana-kid" and "dana-steward" on host-a.
const TREE_SESSIONS: ReadonlyArray<[string, string]> = [
  ...[
    "boss", "boss2", "kid", "grand", "grand2", "old-grand", "solo", "solo-kid", "remote-kid", "gone-kid", "legacy",
    "adopted-kid", "b-orphan", "ghost",
  ].map((id): [string, string] => ["host-a", id]),
  ["host-b", "b-parent"],
];
function seedTree(store: BoardStore): void {
  store.applySnapshot("host-a", [
    row("host-a", "a-live"),
    row("host-a", "boss", { role: "coordinator", lineage: treeLineage(null) }),
    row("host-a", "boss2", { role: "coordinator", lineage: treeLineage(null) }),
    row("host-a", "grand", { lineage: treeLineage("kid") }),
    row("host-a", "grand2", { state: "stopped", runtime_status: "stopped", lineage: treeLineage("kid") }),
    row("host-a", "solo", { lineage: treeLineage(null) }),
    row("host-a", "solo-kid", { lineage: treeLineage("solo") }),
    row("host-a", "remote-kid", { lineage: treeLineage("b-x", "host-b") }),
    row("host-a", "gone-kid", { lineage: treeLineage("ghost") }),
    row("host-a", "legacy"),
    row("host-a", "old-grand", {
      state: "stopped", runtime_status: "stopped", updated_at: iso(NOW - 2 * DAY), lineage: treeLineage("kid"),
    }),
    row("host-a", "dana-kid", { lineage: treeLineage("boss") }),
    row("host-a", "dana-steward"),
    row("host-a", "adopted-kid", { lineage: { ...treeLineage("dana-steward"), opener: ref("boss"), parent_revision: 1 } }),
    row("host-a", "b-orphan", { lineage: treeLineage("b-parent", "host-b") }),
  ], true, NOW - 5_000);
  store.applyClosed("host-a", [
    { ...closed("host-a", "kid", NOW - HOUR), lineage: treeLineage("boss") },
  ], "L1:3");
  // host-b is unavailable; its closed row is still known within retention.
  store.applyClosed("host-b", [closed("host-b", "b-parent", NOW - 2 * HOUR)], "L1:4");
}

test("lineage.v2: the view carries role, lineage, and work, the root filter, and tree annotations", async () => {
  const f = await fixture({ seed: seedTree, ownerSessions: TREE_SESSIONS });
  try {
    const view = (await uiBoard(f.base)).body.data.board as View & { extensions: string[] };
    assert.deepEqual(view.extensions, ["lineage.v2", "work.v1"]);
    const byId = new Map(view.records.map((record) => [record.session_id, record as any]));
    for (const record of view.records) {
      for (const key of ["role", "lineage", "work"]) assert.ok(key in record, `${record.session_id} has ${key}`);
    }
    // Coordinators, and a --no-parent root that is not one.
    assert.equal(byId.get("boss").role, "coordinator");
    assert.deepEqual(byId.get("grand").coordinator_tree, { depth: 2 }, "a retained closed ancestor still counts");
    assert.equal(byId.get("boss2").role, "coordinator", "two coordinators at once");
    assert.equal(byId.get("solo").role, null);
    assert.equal(byId.get("solo").lineage.parent, null);
    // orphaned: a closed or missing effective parent on an available machine.
    assert.equal(byId.get("grand").orphaned, true, "its parent kid is closed");
    assert.equal(byId.get("grand2").orphaned, true);
    assert.equal(byId.get("gone-kid").orphaned, true, "its parent is absent from its available machine");
    assert.equal(byId.get("b-orphan").orphaned, true, "its parent closed, even on a machine that is now unavailable");
    assert.equal(byId.get("adopted-kid").orphaned, false, "a live steward the reader does not own is never judged missing");
    assert.equal(byId.has("dana-kid"), false);
    assert.equal(byId.get("solo-kid").orphaned, false);
    assert.equal(byId.get("remote-kid").orphaned, false, "a parent on an unavailable machine is not judged missing");
    assert.equal(byId.get("boss").orphaned, false, "a root has no parent");
    assert.equal("orphaned" in byId.get("legacy"), false, "a record without lineage is not annotated");
    assert.equal("orphaned" in byId.get("kid"), false, "a closed record is not annotated");
    // subtree: other non-closed records whose parent chain reaches each root.
    // grand (live); grand2, old-grand (stopped). The chains of remote-kid,
    // gone-kid, adopted-kid and b-orphan end at a parent outside the view or
    // at another session, and dana's child is not counted for tess.
    assert.deepEqual(byId.get("boss").subtree, { live: 1, stopped: 2 });
    assert.deepEqual(byId.get("boss2").subtree, { live: 0, stopped: 0 });
    assert.deepEqual(byId.get("solo").subtree, { live: 1, stopped: 0 });
    for (const id of ["grand", "solo-kid", "legacy", "kid"]) assert.equal("subtree" in byId.get(id), false, id);

    const tree = (await uiBoard(f.base, "?root=boss")).body.data.board as View;
    assert.deepEqual(keys(tree).sort(), [
      "host-a/boss", "host-a/grand", "host-a/grand2", "host-a/kid", "host-a/old-grand",
    ], "the root filter keeps the root and every record whose parent chain reaches it, closed ones too");
    // A shorter window narrows the stopped subtree count but not the orphan judgement.
    const recent = new Map(((await uiBoard(f.base, "?since=1d")).body.data.board as View).records.map((record) => [record.session_id, record as any]));
    assert.deepEqual(recent.get("boss").subtree, { live: 1, stopped: 1 });
    const narrow = new Map(((await uiBoard(f.base, "?since=1h")).body.data.board as View).records.map((record) => [record.session_id, record as any]));
    assert.equal(narrow.get("b-orphan").orphaned, true, "a parent closed before the window is still judged within retention");
    const relay = await relayBoard(f.base, "root=solo");
    assert.equal(relay.status, 200);
    assert.deepEqual(keys(relay.body).sort(), ["host-a/solo", "host-a/solo-kid"]);
    const invalid = await uiBoard(f.base, "?root=");
    assert.equal(invalid.status, 400);
  } finally {
    await f.cleanup();
  }
});

test("lineage.v2: a parent with the same id and another created_at is not the parent", async () => {
  const f = await fixture({
    seed: (store) => store.applySnapshot("host-a", [
      row("host-a", "boss", { lineage: treeLineage(null) }),
      row("host-a", "kid", { lineage: treeLineage("boss") }),
      row("host-a", "resumed-kid", { lineage: treeLineage("boss", "host-a", "2031-06-01T00:00:00Z") }),
    ], true, NOW - 5_000),
    ownerSessions: [["host-a", "boss"], ["host-a", "kid"], ["host-a", "resumed-kid"]],
  });
  try {
    const view = (await uiBoard(f.base)).body.data.board as View;
    const byId = new Map(view.records.map((record) => [record.session_id, record as any]));
    assert.deepEqual(keys((await uiBoard(f.base, "?root=boss")).body.data.board as View).sort(), ["host-a/boss", "host-a/kid"]);
    assert.deepEqual(byId.get("boss").subtree, { live: 1, stopped: 0 });
    assert.equal(byId.get("kid").orphaned, false);
    assert.equal(byId.get("resumed-kid").orphaned, true, "the id is present, but not as that creation: the parent is missing");
  } finally {
    await f.cleanup();
  }
});

test("an adopted operator start moves its worker into the coordinator tree even when stopped", async () => {
  const f = await fixture({
    ownerSessions: TREE_SESSIONS,
    startMarks: [
      { sessionId: "grand", dispatcher: { machine: "host-a", sessionId: "kid" } },
      { sessionId: "legacy", dispatcher: { machine: "host-a", sessionId: "boss" } },
    ],
    seed: store => store.applySnapshot("host-a", [
      row("host-a", "boss", { role: "domain-coordinator", lineage: treeLineage(null) }),
      row("host-a", "kid", { state: "stopped", runtime_status: "stopped",
        lineage: { ...treeLineage(null), parent: ref("boss"), parent_revision: 1 } }),
      row("host-a", "grand", { lineage: treeLineage("kid") }),
      row("host-a", "solo", { role: "ops", lineage: treeLineage(null) }),
      row("host-a", "solo-kid", { lineage: treeLineage("solo") }),
      row("host-a", "legacy", { repo_name: "old", lineage: null }),
    ], true, NOW - 5_000),
  });
  try {
    const board: BoardView = (await uiBoard(f.base)).body.data.board;
    const depths = new Map(board.records.map(record => [record.session_id, record.coordinator_tree?.depth]));
    assert.equal(depths.get("grand"), 2);
    assert.equal(depths.get("kid"), 1);
    assert.equal(depths.get("boss"), 0);
    for (const id of ["solo", "solo-kid", "legacy"]) {
      assert.ok(depths.has(id), id);
      assert.equal(depths.get(id), undefined, id);
    }
    assert.deepEqual(keys((await uiBoard(f.base, "?root=boss")).body.data.board).sort(), ["host-a/boss", "host-a/grand", "host-a/kid"]);
    assert.deepEqual((await uiBoard(f.base, "?repo=old")).body.data.board.context_records ?? [], []);
  } finally {
    await f.cleanup();
  }
});

test("lineage.v2: re-parenting moves the subtree and the root filter follows the parent", async () => {
  const f = await fixture({
    seed: (store) => {
      store.applySnapshot("host-a", [
        row("host-a", "boss", { lineage: treeLineage(null) }),
        row("host-a", "boss2", { lineage: treeLineage(null) }),
        row("host-a", "kid", { lineage: treeLineage("boss") }),
        row("host-a", "grand", { lineage: treeLineage("kid") }),
      ], true, NOW - 5_000);
      // Only the re-parented session is reported again; its child is not ingested again.
      store.applySnapshot("host-a", [
        row("host-a", "kid", { lineage: { ...treeLineage("boss2"), opener: ref("boss"), parent_revision: 1 } }),
      ], false, NOW - 4_000);
    },
    ownerSessions: [["host-a", "boss"], ["host-a", "boss2"], ["host-a", "kid"], ["host-a", "grand"]],
  });
  try {
    assert.deepEqual(keys((await uiBoard(f.base, "?root=boss")).body.data.board as View).sort(), ["host-a/boss"]);
    assert.deepEqual(keys((await uiBoard(f.base, "?root=boss2")).body.data.board as View).sort(), ["host-a/boss2", "host-a/grand", "host-a/kid"]);
    const byId = new Map(((await uiBoard(f.base)).body.data.board as View).records.map((record) => [record.session_id, record as any]));
    assert.deepEqual(byId.get("boss2").subtree, { live: 2, stopped: 0 });
    assert.deepEqual(byId.get("boss").subtree, { live: 0, stopped: 0 });
  } finally {
    await f.cleanup();
  }
});

test("lineage.v2: ancestor context follows the current parent, not the opener", async () => {
  const f = await fixture({
    seed: (store) => store.applySnapshot("host-a", [
      row("host-a", "boss", { lineage: treeLineage(null) }),
      row("host-a", "boss2", { lineage: treeLineage(null) }),
      row("host-a", "kid", { lineage: { ...treeLineage("boss2"), opener: ref("boss"), parent_revision: 1 } }),
      row("host-a", "grand", { repo_name: "other-repo", lineage: treeLineage("kid") }),
    ], true, NOW - 5_000),
    ownerSessions: [["host-a", "boss"], ["host-a", "boss2"], ["host-a", "kid"], ["host-a", "grand"]],
  });
  try {
    const view = (await uiBoard(f.base, "?repo=other-repo")).body.data.board as View & { context_records?: Array<{ session_id: string }> };
    assert.deepEqual(view.records.map((record) => record.session_id), ["grand"]);
    assert.deepEqual(view.context_records?.map((record) => record.session_id), ["kid", "boss2"]);
  } finally {
    await f.cleanup();
  }
});

test("messaging_supported is true only on machines the edge can relay to", async () => {
  // host-b is configured without a coordination relay; make it available.
  const f = await fixture({ seed: (store) => store.applySnapshot("host-b", [row("host-b", "b-live")], true, NOW - 10_000) });
  try {
    const view = (await uiBoard(f.base, "?state=live")).body.data.board as View;
    const supported = Object.fromEntries(view.records.map((record) => [`${record.machine}/${record.session_id}`, record.messaging_supported]));
    assert.deepEqual(supported, { "host-a/a-newer": true, "host-a/a-live": true });
    const dana = (await uiBoard(f.base, "?state=live", "browser-dana")).body.data.board as View;
    assert.deepEqual(dana.records.map((record) => [record.session_id, record.messaging_supported, record.console_owner]), [
      ["b-live", false, "dana"],
    ]);
  } finally {
    await f.cleanup();
  }
});

test("a longer configured retention widens the default window", async () => {
  const f = await fixture({ retention: "1mo" });
  try {
    const view = (await uiBoard(f.base)).body.data.board as View;
    assert.equal(view.retention, "1mo");
    assert.equal(view.effective_since, iso(NOW - 31 * DAY));
    assert.ok(keys(view).includes("host-a/a-old-stopped"));
    assert.ok(keys(view).includes("host-a/a-old-closed"));
    assert.equal(((await uiBoard(f.base, "?since=1mo")).body.data.board as View).since_capped, false);
  } finally {
    await f.cleanup();
  }
});

test("invalid board queries fail with board-query-invalid on both routes", async () => {
  const f = await fixture();
  try {
    for (const query of [
      "?state=open", "?state=live&state=closed", "?since=0d", "?since=3x", "?since=3D", "?since=-1d", "?since=",
      "?repo=", "?machine=", "?principal=tess", "?since=1d&since=2d",
    ]) {
      const result = await uiBoard(f.base, query);
      assert.equal(result.status, 400, query);
      assert.equal(result.body.ok, false);
      assert.equal(result.body.error.code, "board-query-invalid", query);
      assert.equal(typeof result.body.error.message, "string");
      const relay = await relayBoard(f.base, query.slice(1));
      assert.equal(relay.status, 400, `relay ${query}`);
      assert.equal(relay.body.error.code, "board-query-invalid", `relay ${query}`);
    }
  } finally {
    await f.cleanup();
  }
});

test("the relay route authenticates relay credentials and returns the raw view", async () => {
  const f = await fixture();
  try {
    const result = await relayBoard(f.base, "state=live");
    assert.equal(result.status, 200);
    assert.equal(result.body.schema_version, "agent-session.board-view.v1");
    assert.deepEqual(keys(result.body as View), ["host-a/a-newer", "host-a/a-live"]);

    for (const token of ["", "browser-tess", "a-operator", "host-a-ingress-token"]) {
      const denied = await relayBoard(f.base, "", token);
      assert.equal(denied.status, 401, `token ${token || "(none)"}`);
    }
    const missingSource = await fetch(`${f.base}/api/coordination/board/v1`, {
      headers: { authorization: "Bearer host-a-relay-token" },
    });
    assert.equal(missingSource.status, 400);
    assert.equal(((await missingSource.json()) as any).error.code, "board-query-invalid");
  } finally {
    await f.cleanup();
  }
});

// A clear keeps the incarnation but changes the conversation; an in-place
// account switch then starts a new incarnation on that conversation. The
// grant still names the pre-clear conversation, so only the daemon's
// continuity chain proves the caller is the same session.
const SWITCHED_SESSION = {
  id: "a-live", status: "running", session_incarnation: "a-live-switched",
  provider_resume: { provider: "claude", session_id: "conversation-b" },
  provider_continuity: { schema_version: "agent-session.provider-continuity.v1", provider: "claude", links: [
    { kind: "clear", from_incarnation: "a-live-inc", to_incarnation: "a-live-inc", from_conversation: "conversation-a", to_conversation: "conversation-b", at_epoch: 1 },
    { kind: "resume", from_incarnation: "a-live-inc", to_incarnation: "a-live-switched", from_conversation: "conversation-b", to_conversation: "conversation-b", at_epoch: 2 },
  ] },
};

test("the relay route advances a grant through the caller's proven continuity", async () => {
  const dir = join(tempRoot, `case-${++counter}`);
  const accessDb = join(dir, "access.sqlite");
  const boardDb = join(dir, "board.sqlite");
  let sessions: Array<Record<string, unknown>> = [SWITCHED_SESSION];
  const daemon = createServer((req, res) => {
    assert.equal(req.url, "/sessions");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data: { coordination: { remote_messaging_supported: true }, sessions } }));
  });
  const { base: daemonBase } = await listenOnLoopback(daemon);
  const access = new AccessStore(accessDb);
  access.claimSession({ principalId: "tess", machine: "host-a", sessionId: "a-live", incarnation: "a-live-inc", provider: "claude", providerSessionId: "conversation-a" });
  access.close();
  const store = new BoardStore(boardDb);
  store.applySnapshot("host-a", [row("host-a", "a-live", { session_incarnation: "a-live-switched" })], true, NOW - 10_000);
  store.close();
  const edge = createEdgeServer(makeEdgeConfig({
    openAccess: false, multiUser: true, accessDbPath: accessDb,
    principals: [{ id: "tess", token: "browser-tess", machines: ["host-a"], permissions: [] }],
    machines: [{ name: "host-a", url: daemonBase, token: "a-operator" }],
    coordinationRelays: [{ machine: "host-a", token: "host-a-relay-token", ingress_token: "host-a-ingress-token" }],
    board: { dbPath: boardDb, retention: "3d" },
  }), { board: { autoStart: false, now: () => NOW } });
  const { base } = await listenOnLoopback(edge);
  const read = async (incarnation: string) => {
    const response = await fetch(`${base}/api/coordination/board/v1?source_session_id=a-live&source_incarnation=${incarnation}`,
      { headers: { authorization: "Bearer host-a-relay-token" } });
    return { status: response.status, body: await response.json() as any };
  };
  const grant = () => {
    const reader = new AccessStore(accessDb);
    try { return reader.sessionGrant("host-a", "a-live"); } finally { reader.close(); }
  };
  try {
    const switched = await read("a-live-switched");
    assert.equal(switched.status, 200);
    assert.deepEqual(keys(switched.body as View), ["host-a/a-live"]);
    assert.equal(grant()?.incarnation, "a-live-switched");
    assert.equal(grant()?.providerSessionId, "conversation-b");

    // Another conversation without a chain from the granted one stays refused.
    sessions = [{ ...SWITCHED_SESSION, session_incarnation: "a-live-other",
      provider_resume: { provider: "claude", session_id: "conversation-c" }, provider_continuity: undefined }];
    const unproven = await read("a-live-other");
    assert.equal(unproven.status, 409);
    assert.equal(unproven.body.error.code, "session-incarnation-conflict");
    assert.match(unproven.body.error.message, /board read, mailbox send or session refresh advances it .*import-owner --repair-session/);
    assert.ok(Buffer.byteLength(unproven.body.error.message, "utf8") <= 256);
    assert.equal(grant()?.incarnation, "a-live-switched");
  } finally {
    await Promise.all([edge, daemon].map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the view is bounded to 1024 records and reports truncation", async () => {
  const bulk = Array.from({ length: 1030 }, (_, index) => `bulk-${String(index).padStart(4, "0")}`);
  const f = await fixture({
    ownerSessions: bulk.map((id) => ["host-a", id] as [string, string]),
    seed: (store) => store.applySnapshot(
      "host-a",
      bulk.map((id) => row("host-a", id)),
      true,
      NOW - 10_000,
    ),
  });
  try {
    const view = (await uiBoard(f.base, "?state=live")).body.data.board as View;
    assert.equal(view.records.length, 1024);
    assert.equal(view.truncated, true);
    // Equal updated_at: machine then session_id ascending.
    assert.deepEqual(view.records.slice(0, 3).map((record) => record.session_id), ["a-newer", "bulk-0000", "bulk-0001"]);
  } finally {
    await f.cleanup();
  }
});

test("the capability and routes follow board enablement", async () => {
  const on = await fixture();
  const off = await fixture({ board: false });
  try {
    const sessions = async (base: string) => {
      const response = await fetch(`${base}/api/sessions`, { headers: { authorization: "Bearer browser-tess" } });
      return (await response.json() as { data: { capabilities: Record<string, unknown> } }).data.capabilities;
    };
    assert.equal((await sessions(on.base)).session_board, true);
    assert.equal((await sessions(off.base)).session_board, undefined);
    const ui = await uiBoard(off.base);
    assert.equal(ui.status, 404);
    assert.equal(ui.body.error.code, "board-disabled");
    const relay = await relayBoard(off.base);
    assert.equal(relay.status, 404);
    assert.equal(relay.body.error.code, "board-disabled");
  } finally {
    await on.cleanup();
    await off.cleanup();
  }
});

test("board rows never enter the browser debug ring", async () => {
  const f = await fixture();
  try {
    await uiBoard(f.base, "", "browser-tess");
    await uiBoard(f.base, "?repo=private-repo-filter", "browser-tess");
    await relayBoard(f.base);
    const debug = await (await fetch(`${f.base}/api/debug/events`, { headers: { authorization: "Bearer browser-tess" } })).text();
    for (const value of ["private-title-", "~/Project", "private-repo-filter", "host-a-relay-token", "/api/coordination/"]) {
      assert.equal(debug.includes(value), false, value);
    }
  } finally {
    await f.cleanup();
  }
});

test("redesign host selection scopes Board matches before its cap and never broadens grants", async () => {
  const f = await fixture({ seed: store => store.applyClosed("host-a", Array.from({ length: 1100 }, (_, i) => closed("host-a", `bulk-${i}`, NOW - i * 1000)), "bulk"),
    ownerSessions: Array.from({ length: 1100 }, (_, i) => ["host-a", `bulk-${i}`] as [string, string]) });
  try {
    const query = (machines: string[]) => `?machines=${encodeURIComponent(JSON.stringify(machines))}`;
    const empty = await uiBoard(f.base, query([]));
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.data.board.records, []);
    const selected = await uiBoard(f.base, query(["host-b"]));
    assert.equal(selected.status, 200);
    assert.deepEqual(keys(selected.body.data.board), ["host-b/b-closed"]);
    assert.equal(selected.body.data.board.truncated, false);
    const otherPrincipal = await uiBoard(f.base, query(["host-a"]), "browser-dana");
    assert.equal(otherPrincipal.status, 200);
    assert.deepEqual(otherPrincipal.body.data.board.records, []);
  } finally { await f.cleanup(); }
});


test("service board requires a distinct grant and preserves federated freshness", async () => {
  for (const granted of [false, true]) {
    const f = await fixture({ serviceGrant: granted });
    try {
      const read = async (query: string) => {
        const response = await fetch(`${f.base}/api/coordination/board/service/v1?${query}`, { headers: { authorization: "Bearer host-a-relay-token" } });
        return { status: response.status, body: await response.json() as any };
      };
      const query = "source_service_id=reader&source_service_generation=1";
      const result = await read(query);
      if (!granted) {
        assert.equal(result.status, 403);
        assert.equal(result.body.error.code, "board-service-denied");
      } else {
        assert.equal(result.status, 200);
        assert.equal(result.body.grant_complete, true);
        assert.equal(result.body.excluded_owner_count, 0);
        assert.deepEqual(result.body.machines, [
          { machine: "host-a", available: true, last_seen_at: iso(NOW - 10_000) },
          { machine: "host-b", available: false, last_seen_at: iso(NOW - 2 * DAY) },
        ]);
        assert.deepEqual(keys(result.body), ["host-a/a-newer", "host-a/a-live", "host-a/a-stopped", "host-a/a-closed", "host-b/b-closed"]);
        assert.ok(result.body.records.every((record: object) => !("console_owner" in record)));
        const wrongId = await read("source_service_id=other&source_service_generation=1");
        assert.equal(wrongId.status, 403);
        assert.equal(wrongId.body.error.code, "board-service-denied");
        const denied = await read("source_service_id=reader&source_service_generation=2");
        assert.equal(denied.status, 403);
        assert.equal(denied.body.error.code, "board-service-denied");
      }
    } finally { await f.cleanup(); }
  }
});


test("every board route shows a failure reason only for machines the reader can already see", async () => {
  const f = await fixture({
    serviceGrant: true, serviceMachines: ["host-a"],
    seed: (store) => {
      store.recordFailure("host-a", { class: "http-status", status: 401 }, NOW - HOUR);
      store.recordFailure("host-b", { class: "timeout" }, NOW - 2 * HOUR);
    },
  });
  try {
    const hostA = { machine: "host-a", available: false, last_seen_at: iso(NOW - 10_000), failure: { class: "http-status", status: 401, since: iso(NOW - HOUR) } };
    const hostB = { machine: "host-b", available: false, last_seen_at: iso(NOW - 2 * DAY), failure: { class: "timeout", since: iso(NOW - 2 * HOUR) } };
    assert.deepEqual((await uiBoard(f.base)).body.data.board.machines, [hostA, hostB]);
    assert.deepEqual((await uiBoard(f.base, "", "browser-dana")).body.data.board.machines, [hostB]);
    assert.deepEqual((await relayBoard(f.base)).body.machines, [hostA, hostB]);
    const service = await fetch(`${f.base}/api/coordination/board/service/v1?source_service_id=reader&source_service_generation=1`, { headers: { authorization: "Bearer host-a-relay-token" } });
    assert.deepEqual((await service.json() as { machines: unknown }).machines, [hostA]);
  } finally { await f.cleanup(); }
});

test("service board completeness does not count the root principal as an excluded owner", async () => {
  // The root reader sits outside every grant but is never an excluded owner:
  // completeness covers configured non-root owners only, and neither the root
  // identity nor an omitted ordinary owner is named in the response.
  for (const [owners, complete, excluded] of [
    [["tess", "dana"], true, 0],
    [["tess"], false, 1],
  ] as const) {
    const f = await fixture({ serviceGrant: true, serviceOwners: [...owners], rootPrincipal: true });
    try {
      const response = await fetch(`${f.base}/api/coordination/board/service/v1?source_service_id=reader&source_service_generation=1`, { headers: { authorization: "Bearer host-a-relay-token" } });
      const body = await response.json() as View;
      assert.equal(response.status, 200);
      assert.equal(body.grant_complete, complete, `owners=${owners.join(",")}`);
      assert.equal(body.excluded_owner_count, excluded, `owners=${owners.join(",")}`);
      assert.ok(!JSON.stringify(body).includes('"root"'));
      if (excluded > 0) assert.ok(!JSON.stringify(body).includes('"dana"'));
    } finally { await f.cleanup(); }
  }
});


test("service board completeness does not count a managed reader with a session grant as an excluded owner", async () => {
  // Reading a session does not make the reader an owner;
  // an omitted ordinary owner still makes the grant incomplete beside it.
  for (const [owners, complete, excluded] of [
    [["tess", "dana"], true, 0],
    [["tess"], false, 1],
  ] as const) {
    const f = await fixture({ serviceGrant: true, serviceOwners: [...owners], managedPrincipal: true });
    try {
      const response = await fetch(`${f.base}/api/coordination/board/service/v1?source_service_id=reader&source_service_generation=1`, { headers: { authorization: "Bearer host-a-relay-token" } });
      const body = await response.json() as View;
      assert.equal(response.status, 200);
      assert.equal(body.grant_complete, complete, `owners=${owners.join(",")}`);
      assert.equal(body.excluded_owner_count, excluded, `owners=${owners.join(",")}`);
    } finally { await f.cleanup(); }
  }
});

test("service board completeness counts an interactive owner without revealing its session", async () => {
  const f = await fixture({ serviceGrant: true, interactiveOwner: true, managedPrincipal: true });
  try {
    const response = await fetch(`${f.base}/api/coordination/board/service/v1?source_service_id=reader&source_service_generation=1`,
      { headers: { authorization: "Bearer host-a-relay-token" } });
    assert.equal(response.status, 200);
    const body = await response.json() as View;
    assert.equal(body.grant_complete, false);
    assert.equal(body.excluded_owner_count, 1);
    assert.ok(body.records.some(record => record.session_id === "a-live"));
    assert.doesNotMatch(JSON.stringify(body), /tester-interactive|interactive-live/);
  } finally { await f.cleanup(); }
});

test("service board refuses out-of-scope selectors and filters records by owner", async () => {
  const f = await fixture({ serviceGrant: true, serviceOwners: ["dana"], secondRelay: true });
  try {
    const request = async (query: string, token = "host-a-relay-token") => {
      const response = await fetch(`${f.base}/api/coordination/board/service/v1?${query}`, { headers: { authorization: `Bearer ${token}` } });
      return { status: response.status, body: await response.json() as any };
    };
    const query = "source_service_id=reader&source_service_generation=1";
    const view = await request(query);
    assert.equal(view.status, 200);
    assert.equal(view.body.grant_complete, false);
    assert.equal(view.body.excluded_owner_count, 1);
    assert.ok(!JSON.stringify(view.body).includes('"tess"'));
    assert.deepEqual(view.body.records, []);
    for (const [suffix, token] of [["&machine=unknown", "host-a-relay-token"], ["", "host-b-relay-token"], ["&machines=%5B%22unknown%22%5D", "host-a-relay-token"]]) {
      const denied = await request(query + suffix, token);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.error.code, "board-service-denied");
    }
    assert.equal((await request(`${query}&unknown=1`)).status, 400);
    assert.equal((await request("source_service_id=reader")).status, 403);
  } finally { await f.cleanup(); }
});


test("board grants and console-start admissions do not authorize each other", async () => {
  const selector = "source_service_id=reader&source_service_generation=1";
  const admitted = await fixture({ consoleAdmission: true });
  const boardGranted = await fixture({ serviceGrant: true });
  try {
    const read = async (base: string, path: string) => fetch(`${base}${path}`, { headers: { authorization: "Bearer host-a-relay-token" } });
    const denied = await read(admitted.base, `/api/coordination/board/service/v1?${selector}`);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json() as any).error.code, "board-service-denied");
    const start = await read(boardGranted.base, `/api/coordination/board/v1?${selector}&owner=tess&machine=host-a`);
    assert.equal(start.status, 403);
    assert.equal((await start.json() as any).error.code, "console-start-service-unauthorized");
    const browser = await fetch(`${boardGranted.base}/api/coordination/board/service/v1?${selector}`, { headers: { authorization: "Bearer browser-tess" } });
    assert.equal(browser.status, 401);
  } finally { await admitted.cleanup(); await boardGranted.cleanup(); }
});


test("service board excludes inactive and ungranted machines and unowned records", async () => {
  const seed = (store: BoardStore) => store.applySnapshot("host-a", [row("host-a", "a-live"), row("host-a", "unowned")], true, NOW - 1000);
  for (const options of [{ serviceMachines: ["host-a"] }, { inactiveMachine: "host-b" }]) {
    const f = await fixture({ serviceGrant: true, seed, ...options });
    try {
      const response = await fetch(`${f.base}/api/coordination/board/service/v1?source_service_id=reader&source_service_generation=1`, { headers: { authorization: "Bearer host-a-relay-token" } });
      const body = await response.json() as View;
      assert.equal(response.status, 200);
      assert.equal(body.grant_complete, options.inactiveMachine === "host-b");
      assert.equal(body.excluded_owner_count, 0);
      if (options.serviceMachines) assert.ok(!JSON.stringify(body).includes('"host-b"'));
      assert.deepEqual(body.machines.map(item => item.machine), ["host-a"]);
      assert.ok(keys(body).includes("host-a/a-live"));
      assert.ok(keys(body).every(key => key.startsWith("host-a/") && key !== "host-a/unowned"));
    } finally { await f.cleanup(); }
  }
});

test("service board publishes dispatched_by and launched_by only for sessions inside the grant", async () => {
  const startMarks = [{
    sessionId: "a-live",
    dispatcher: { machine: "host-a", sessionId: "a-newer", repoName: "agent-console" },
    launcher: { machine: "host-b", sessionId: "b-live" },
  }];
  const selector = "source_service_id=reader&source_service_generation=1";
  const serviceRecord = async (options: { serviceOwners?: string[] }) => {
    const f = await fixture({ serviceGrant: true, startMarks, ...options });
    try {
      const response = await fetch(`${f.base}/api/coordination/board/service/v1?${selector}`, { headers: { authorization: "Bearer host-a-relay-token" } });
      assert.equal(response.status, 200);
      const record = ((await response.json()) as View).records.find(item => item.session_id === "a-live") as any;
      const relay = (await relayBoard(f.base)).body.records.find((item: any) => item.session_id === "a-live");
      return { record, relay };
    } finally { await f.cleanup(); }
  };
  const inside = await serviceRecord({});
  assert.deepEqual(inside.record.dispatched_by, { machine: "host-a", session_id: "a-newer", repo_name: "agent-console" });
  assert.deepEqual(inside.record.launched_by, { machine: "host-b", session_id: "b-live" });
  assert.deepEqual(inside.record.dispatched_by, inside.relay.dispatched_by);
  assert.deepEqual(inside.record.launched_by, inside.relay.launched_by);
  // The launcher is owned by a principal the grant does not cover.
  const outside = await serviceRecord({ serviceOwners: ["tess"] });
  assert.deepEqual(outside.record.dispatched_by, inside.record.dispatched_by);
  assert.equal("launched_by" in outside.record, false);
});

test("console and relay board root filtering do equal scope work for hidden and unknown roots", async t => {
  for (const size of [1, 128]) {
    for (const route of ["console", "relay"]) {
      await t.test(`${route}: ${size} hidden descendants`, () => {
        const store = new BoardStore(":memory:");
        const access = new AccessStore(":memory:");
        try {
          const machine = "host-a";
          const descendants = Array.from({ length: size }, (_, i) => row(machine, `child-${i}`, {
            lineage: treeLineage("hidden-root"),
          }));
          store.applySnapshot(machine, [row(machine, "hidden-root"), ...descendants], true, NOW);
          const config = makeEdgeConfig({ multiUser: true, machines: [{ name: machine, url: "http://127.0.0.1:9", token: "machine-token" }],
            principals: [{ id: "reader", token: "reader-token", machines: [machine], permissions: [] }] });
          const board = { store, retention: "3d", now: () => NOW } as BoardService;
          const queryRows = store.queryRows.bind(store);
          let checks = 0;
          store.queryRows = query => queryRows({ ...query, include: query.include && (record => { checks++; return query.include!(record); }) });
          const work = (root: string) => {
            checks = 0;
            const view = boardViewForRequest(board, config, access, config.principals![0]!, new URLSearchParams({ root }), [], route === "console");
            assert.deepEqual(view.records, []);
            return checks;
          };
          const unknown = work("unknown-root");
          const hidden = work("hidden-root");
          assert.equal(hidden, unknown, `hidden=${hidden}, unknown=${unknown}`);
          access.claimSession({ principalId: "reader", machine, sessionId: "child-0", incarnation: "child-0-inc" });
          const visible = boardViewForRequest(board, config, access, config.principals![0]!,
            new URLSearchParams({ root: "hidden-root" }), [], route === "console");
          assert.deepEqual(visible.records.map(record => record.session_id), ["child-0"]);
        } finally { store.close(); access.close(); }
      });
    }
  }
});

test("a globalRead reader gets root's board scope across machines without owning the records", () => {
  const store = new BoardStore(":memory:");
  const access = new AccessStore(":memory:");
  try {
    for (const machine of ["host-a", "host-b"]) {
      store.applySnapshot(machine, ["own", "foreign"].map(id => row(machine, id)), true, NOW);
      for (const id of ["own", "foreign"]) access.claimSession({ principalId: id === "own" ? "reader" : "owner", machine, sessionId: id, incarnation: `${id}-inc` });
    }
    const config = makeEdgeConfig({ multiUser: true,
      machines: ["host-a", "host-b"].map(name => ({ name, url: "http://127.0.0.1:9", token: `${name}-token` })),
      principals: [
        { id: "reader", token: "reader-token", machines: ["host-a"], permissions: [] },
        { id: "observer", token: "observer-token", machines: ["host-a"], permissions: [], globalRead: true },
      ],
    });
    const board = { store, retention: "3d", now: () => NOW } as BoardService;
    const read = (index: number) => boardViewForRequest(board, config, access, config.principals![index]!, new URLSearchParams(), [], false)
      .records.map(record => `${record.machine}/${record.session_id}`).sort();
    assert.deepEqual(read(0), ["host-a/own"]);
    assert.deepEqual(read(1), ["host-a/foreign", "host-a/own", "host-b/foreign", "host-b/own"]);
  } finally { store.close(); access.close(); }
});

test("root candidate scope preserves owner, cross-owner viewer, and restricted results", () => {
  const store = new BoardStore(":memory:");
  const access = new AccessStore(":memory:");
  try {
    const machine = "host-a";
    const ids = ["own", "selected", "unselected"];
    store.applySnapshot(machine, ids.map(id => row(machine, id, { lineage: treeLineage("root") })), true, NOW);
    for (const id of ids) access.claimSession({ principalId: id === "own" ? "reader" : "owner", machine, sessionId: id, incarnation: `${id}-inc` });
    access.beginServiceStart({ relayMachine: machine, serviceId: "fixture-service", operationId: "op-selected", sessionId: "selected", machine, agent: "codex", fingerprint: "fixture" });
    assert.equal(access.confirmServiceStart(machine, "fixture-service", "op-selected", machine, "selected", "owner", "selected-inc"), true);
    const config = makeEdgeConfig({ multiUser: true,
      machines: [{ name: machine, url: "http://127.0.0.1:9", token: "machine-token" }],
      principals: [{ id: "reader", token: "reader-token", machines: [machine], permissions: [] }],
      crossOwnerSessionAccess: [{ owner: "owner", viewer: "reader", services: [{ relay_machine: machine, service_id: "fixture-service", machine }] }],
    });
    const board = { store, retention: "3d", now: () => NOW } as BoardService;
    const viewer = sessionViewerAccess(config.crossOwnerSessionAccess, access, "reader");
    const cases = [
      { viewer: null, only: null, expected: ["own"] },
      { viewer, only: null, expected: ["own", "selected"] },
      { viewer, only: (id: string) => id === "selected", expected: ["selected"] },
    ];
    for (const entry of cases) {
      const read = (root: boolean) => boardViewForRequest(board, config, access, config.principals![0]!,
        new URLSearchParams(root ? { root: "root" } : {}), [], false, new Set(), entry.viewer, entry.only)
        .records.map(record => record.session_id).sort();
      assert.deepEqual(read(false), entry.expected);
      assert.deepEqual(read(true), read(false));
    }
  } finally { store.close(); access.close(); }
});

test("root-filtered board work does not grow with grants that have no board record", () => {
  const work = (extraGrants: number): number => {
    const store = new BoardStore(":memory:");
    const access = new AccessStore(":memory:");
    try {
      const machine = "host-a";
      store.applySnapshot(machine, [row(machine, "root"), row(machine, "child", { lineage: treeLineage("root") })], true, NOW);
      const claim = (principalId: string, sessionId: string) =>
        access.claimSession({ principalId, machine, sessionId, incarnation: `${sessionId}-inc` });
      claim("reader", "child");
      for (let i = 0; i < extraGrants; i++) {
        claim("reader", `reader-past-${i}`);
        claim("owner", `owner-past-${i}`);
      }
      const config = makeEdgeConfig({ multiUser: true,
        machines: [{ name: machine, url: "http://127.0.0.1:9", token: "machine-token" }],
        principals: [{ id: "reader", token: "reader-token", machines: [machine], permissions: [] }],
        crossOwnerSessionAccess: [{ owner: "owner", viewer: "reader", services: [{ relay_machine: machine, service_id: "fixture-service", machine }] }],
      });
      // Every access store call counts once, or once per row it returns.
      let reads = 0;
      const counted = new Proxy(access, { get: (target, key) => {
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value !== "function" ? value : (...args: unknown[]) => {
          const result = value.apply(target, args) as unknown;
          reads += Array.isArray(result) ? result.length : 1;
          return result;
        };
      } });
      const board = { store, retention: "3d", now: () => NOW } as BoardService;
      const view = boardViewForRequest(board, config, counted, config.principals![0]!, new URLSearchParams({ root: "root" }),
        [], false, new Set(), sessionViewerAccess(config.crossOwnerSessionAccess, counted, "reader"));
      assert.deepEqual(view.records.map(record => record.session_id), ["child"]);
      return reads;
    } finally { store.close(); access.close(); }
  };
  assert.equal(work(200), work(0));
});

test("service board root filtering does equal grant work for inaccessible and unknown roots", async (t) => {
  for (const size of [1, 128]) {
    await t.test(`${size} visible descendants`, () => {
      const store = new BoardStore(":memory:");
      try {
        const machine = "host-a";
        const descendants = Array.from({ length: size }, (_, index) => {
          const id = `child-${index}`;
          return row(machine, id, { lineage: treeLineage("hidden-root") });
        });
        store.applySnapshot(machine, [row(machine, "hidden-root"), ...descendants], true, NOW);
        const grantedIds = new Set(descendants.map(record => record.session_id));
        const grantChecks = (root: string): number => {
          let checks = 0;
          const permitted = (record: Pick<BoardRecord, "machine" | "session_id">): boolean => {
            checks++;
            return record.machine === machine && grantedIds.has(record.session_id);
          };
          const view = buildBoardView({
            store, retention: "3d", machines: [machine], nowMs: NOW, messagingMachines: new Set(),
            include: permitted, rootVisible: permitted,
          }, parseBoardQuery(new URLSearchParams({ root })));
          assert.deepEqual(view.records, []);
          return checks;
        };
        const unknownChecks = grantChecks("unknown-root");
        assert.equal(grantChecks("hidden-root"), unknownChecks);
        assert.equal(unknownChecks, 1, "only the granted machine needs a root lookup");
      } finally {
        store.close();
      }
    });
  }
});

test("service board redacts lineage references outside the grant", async () => {
  const seed = (store: BoardStore) => store.applySnapshot("host-a", [
    row("host-a", "a-live", { lineage: treeLineage("a-newer") }),
    row("host-a", "a-newer", { lineage: { ...treeLineage("unowned"), opener: ref("b-live", "host-b") } }),
    row("host-a", "unowned"),
  ], true, NOW - 1000);
  for (const scope of [{ serviceMachines: ["host-a"] }, { serviceOwners: ["tess"] }]) {
  const f = await fixture({ serviceGrant: true, ...scope, seed });
  try {
    const response = await fetch(`${f.base}/api/coordination/board/service/v1?source_service_id=reader&source_service_generation=1`, { headers: { authorization: "Bearer host-a-relay-token" } });
    const body = await response.json() as View;
    const records = new Map(body.records.map(record => [record.session_id, record]));
    const allowed = records.get("a-live")!.lineage!;
    assert.deepEqual(allowed.parent, ref("a-newer"));
    assert.equal(allowed.opener?.session_id, "a-newer");
    const hidden = records.get("a-newer")!.lineage!;
    assert.equal(hidden.parent, null);
    assert.equal(hidden.opener, null, "an opener outside the grant is redacted");
    assert.equal(records.has("unowned"), false);
    const filtered = async (root: string) => {
      const result = await fetch(`${f.base}/api/coordination/board/service/v1?source_service_id=reader&source_service_generation=1&root=${root}`, { headers: { authorization: "Bearer host-a-relay-token" } });
      return { status: result.status, body: await result.json() };
    };
    const inaccessible = await filtered("unowned");
    const unknown = await filtered("unknown");
    for (const result of [inaccessible, unknown]) {
      assert.equal(result.status, 200);
      assert.deepEqual(result.body.records, []);
    }
    assert.deepEqual(inaccessible, unknown);
    const visible = await filtered("a-newer");
    assert.equal(visible.status, 200);
    assert.deepEqual(keys(visible.body).sort(), ["host-a/a-live", "host-a/a-newer"]);
  } finally { await f.cleanup(); }
  }
});

test("service board root filtering distinguishes identical session IDs by machine", async () => {
  const seed = (store: BoardStore) => {
    store.applySnapshot("host-a", [row("host-a", "b-live")], true, NOW);
    store.applySnapshot("host-b", [
      row("host-b", "b-live"),
      row("host-b", "visible-child", { lineage: treeLineage("b-live") }),
      row("host-b", "hidden-root-child", {
        lineage: treeLineage("b-live", "host-b"),
      }),
    ], true, NOW);
  };
  const f = await fixture({
    seed, serviceGrant: true, serviceOwners: ["tess"],
    ownerSessions: [["host-a", "b-live"], ["host-b", "visible-child"], ["host-b", "hidden-root-child"]],
  });
  try {
    const read = async (filter = "") => {
      const response = await fetch(`${f.base}/api/coordination/board/service/v1?source_service_id=reader&source_service_generation=1${filter}`, {
        headers: { authorization: "Bearer host-a-relay-token" },
      });
      assert.equal(response.status, 200);
      return keys(await response.json() as View).sort();
    };
    assert.ok((await read()).includes("host-b/hidden-root-child"), "the child of the ungranted root is itself granted");
    assert.deepEqual(await read("&root=b-live"), ["host-a/b-live", "host-b/visible-child"]);
    assert.deepEqual(await read("&root=b-live&machine=host-b"), ["host-b/visible-child"]);
  } finally {
    await f.cleanup();
  }
});
