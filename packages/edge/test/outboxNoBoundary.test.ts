import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { normalizeActivityTurnState } from "@agent-console/shared/activity";
import type { MachineConfig, PrincipalConfig } from "../src/config.ts";
import { OutboxStore } from "../src/outboxStore.ts";
import { outboxCredentialGeneration, SharedOutboxDispatcher } from "../src/sharedOutbox.ts";
import { listenOnLoopback } from "./support.ts";

const target = { principalId: "owner", machine: "fixture", sessionId: "session-a", incarnation: "inc-a" };
const multiline = "First line\nsecond line";
const other = { ...target, sessionId: "session-b" };

/**
 * agent-session v1.46.8 can list an idle Claude session with the idle-boundary
 * capability and `turn_state.phase` `waiting`, yet no `idle_ready_boundary`.
 */
async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "outbox-no-boundary-"));
  const daemon = {
    phase: "waiting",
    confidence: "observed",
    phaseChangedAt: "2026-01-01T00:00:00Z",
    boundary: null as string | null,
    refusal: null as string | null,
    /** A second session on the same machine, when set. */
    otherPhase: null as string | null,
    /** An unconfirmed shape: a current turn outside working, or no turn state at all. */
    currentTurn: false,
    noTurnState: false,
    onPost: (_sessionId: string) => {},
    posts: [] as Record<string, unknown>[],
    delivered: [] as string[],
  };
  const turnState = (phase: string) => ({ schema_version: "agent-session.turn-state.v1", phase, revision: 1,
    phase_changed_at: daemon.phaseChangedAt,
    source: { kind: "provider_hook", provider: "claude", confidence: daemon.confidence },
    ...(phase === "working" || phase === "needs_input" || daemon.currentTurn ? { current_turn: { provider_turn_id: `turn-${daemon.phaseChangedAt.replace(/\W/g, "")}`,
      started_at: daemon.phaseChangedAt,
      ...(phase === "needs_input" ? { attention: { kind: "approval", requested_at: daemon.phaseChangedAt, pending_count: 1 } } : {}) } } : {}) });
  const listed = (sessionId: string, phase: string) => ({ id: sessionId, status: "running", agent: "claude",
    session_incarnation: target.incarnation, capabilities: ["agent-session.reply-delivery.idle-boundary.v1"],
    ...(daemon.boundary ? { idle_ready_boundary: { token: daemon.boundary, generation: "1" } } : {}),
    ...(daemon.noTurnState ? {} : { turn_state: turnState(phase) }) });
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      return void res.end(JSON.stringify({ ok: true, data: { sessions: [listed(target.sessionId, daemon.phase),
        ...(daemon.otherPhase ? [listed(other.sessionId, daemon.otherPhase)] : [])] } }));
    }
    if (req.url?.includes("/receipts/")) { res.writeHead(404); return void res.end("{}"); }
    let raw = ""; for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw) as { text: string; request_id: string; require_idle: boolean };
    const sessionId = req.url!.split("/")[2]!;
    daemon.posts.push(body);
    daemon.onPost(sessionId);
    const code = daemon.refusal;
    if (!code) daemon.delivered.push(body.text);
    const receipt = { request_id: body.request_id, session_id: sessionId, session_incarnation: target.incarnation,
      outcome: code ? "refused" : "submitted", code, ...(!code && body.require_idle ? { delivery_kind: "idle_boundary" } : {}) };
    if (code) { res.writeHead(409); return void res.end(JSON.stringify({ ok: false, error: { code, details: { receipt } } })); }
    res.end(JSON.stringify({ ok: true, data: { receipt, submitted: true, session_incarnation: target.incarnation } }));
  });
  const { base } = await listenOnLoopback(server);
  const machine = { name: "fixture", url: base, token: "synthetic-upstream" } as MachineConfig;
  const principal = { id: "owner", token: "synthetic-client" } as PrincipalConfig;
  const generation = outboxCredentialGeneration(principal, machine);
  const store = new OutboxStore(join(directory, "state.sqlite"));
  const dispatcher = new SharedOutboxDispatcher({ store, access: () => ({ machine, principal }) });
  t.after(async () => {
    dispatcher.stop(); store.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    daemon,
    turnState,
    admit: (id: string, text: string, to = target) => store.admit(to, id, text, generation),
    item: (id: string, of = target) => store.get(of, id)!,
    /** The session changes phase at the current (possibly mocked) time. */
    turn(phase: string) { daemon.phase = phase; daemon.phaseChangedAt = new Date(Date.now()).toISOString(); },
    retry(id: string) {
      store.actOnRefused(target, id, { operation: "retry_refused", base_revision: store.get(target, id)!.revision,
        expected_session_incarnation: target.incarnation }, generation);
    },
    async rounds(count: number) { for (let round = 0; round < count; round++) await dispatcher.tick(); },
  };
}

for (const [name, text] of [["single-line", "Only line"], ["multi-line", multiline]] as const) {
  test(`an idle session that offers no boundary gets a ${name} reply once, after a few rounds`, async t => {
    const f = await fixture(t);
    f.admit("first", text);
    await f.rounds(2);
    assert.deepEqual(f.daemon.delivered, [], "a boundary may still be on its way");
    await f.rounds(8);
    assert.deepEqual(f.daemon.delivered, [text]);
    assert.equal(f.item("first").state, "submitted");
    assert.equal(f.daemon.posts[0]!.require_idle, false);
    assert.equal("expected_idle_ready_boundary" in f.daemon.posts[0]!, false);
  });
}

test("one idle period with no boundary releases one reply", async t => {
  const f = await fixture(t);
  f.admit("first", "First");
  f.admit("second", "Second");
  await f.rounds(20);
  assert.deepEqual(f.daemon.delivered, ["First"]);
  f.daemon.phaseChangedAt = "2026-01-01T00:01:00Z";
  await f.rounds(10);
  assert.deepEqual(f.daemon.delivered, ["First", "Second"]);
});

test("a refused ungated reply can be retried in the same idle period", async t => {
  const f = await fixture(t);
  f.daemon.refusal = "structured-prompt-unsupported";
  f.admit("first", "Only line");
  await f.rounds(10);
  assert.equal(f.item("first").state, "refused");
  f.daemon.refusal = null;
  f.retry("first");
  await f.rounds(10);
  assert.deepEqual(f.daemon.delivered, ["Only line"]);
});

test("a composer draft does not use up the idle period", async t => {
  const f = await fixture(t);
  f.daemon.refusal = "composer-not-empty";
  f.admit("first", "Only line");
  await f.rounds(6);
  assert.equal(f.item("first").state, "queued");
  f.daemon.refusal = null;
  const later = Date.now() + 3_000;
  t.mock.method(Date, "now", () => later);
  await f.rounds(10);
  assert.deepEqual(f.daemon.delivered, ["Only line"]);
});

test("draft retries on a session with no boundary end at the age limit", async t => {
  const f = await fixture(t);
  f.daemon.refusal = "composer-not-empty";
  f.admit("first", "Only line");
  await f.rounds(6);
  f.daemon.refusal = null;
  const later = Date.now() + 16 * 60_000;
  t.mock.method(Date, "now", () => later);
  await f.rounds(10);
  assert.deepEqual(f.daemon.delivered, []);
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
});

test("a session that started a turn while another target was sent receives nothing", async t => {
  const f = await fixture(t);
  f.daemon.otherPhase = "waiting";
  f.daemon.onPost = sessionId => {
    if (sessionId === target.sessionId) f.daemon.otherPhase = "working";
    else f.daemon.phase = "working";
  };
  f.admit("first", "For one session");
  f.admit("first", "For the other", other);
  await f.rounds(12);
  assert.equal(f.daemon.posts.length, 1);
});

for (const [name, phase, confidence] of [["working", "working", "observed"],
  ["waiting on a permission prompt", "needs_input", "observed"], ["only guessed to be idle", "waiting", "inferred"]] as const) {
  test(`a session that is ${name} and offers no boundary receives nothing`, async t => {
    const f = await fixture(t);
    f.daemon.phase = phase;
    f.daemon.confidence = confidence;
    assert.ok(normalizeActivityTurnState(f.turnState(phase)), "the fixture turn state is readable");
    f.admit("first", "Only line");
    await f.rounds(12);
    assert.deepEqual(f.daemon.posts, []);
    assert.equal(f.item("first").state, "queued");
  });
}

test("a turn that ran between observations restarts the idle count", async t => {
  const f = await fixture(t);
  f.admit("first", "Only line");
  await f.rounds(3);
  f.daemon.phaseChangedAt = "2026-01-01T00:01:00Z";
  await f.rounds(3);
  assert.deepEqual(f.daemon.posts, []);
});

test("an old reply to an idle session with no boundary is refused as stale instead of sent", async t => {
  const f = await fixture(t);
  f.admit("first", "Only line");
  const later = Date.now() + 6 * 60_000;
  t.mock.method(Date, "now", () => later);
  await f.rounds(10);
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.item("first").state, "refused");
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
});

test("a reply that waited out a long turn is sent once the session is idle", async t => {
  const f = await fixture(t);
  f.daemon.phase = "working";
  f.admit("first", "Only line");
  await f.rounds(2);
  const turnEnd = Date.now() + 10 * 60_000;
  t.mock.method(Date, "now", () => turnEnd);
  f.daemon.phase = "waiting";
  f.daemon.phaseChangedAt = new Date(turnEnd).toISOString();
  await f.rounds(10);
  assert.deepEqual(f.daemon.delivered, ["Only line"]);
  assert.equal(f.item("first").state, "submitted");
});

test("a reply still undelivered five minutes into an idle period is refused as stale", async t => {
  const f = await fixture(t);
  f.daemon.phase = "working";
  f.admit("first", "Only line");
  await f.rounds(2);
  const turnEnd = Date.now() + 6 * 60_000;
  let now = turnEnd;
  t.mock.method(Date, "now", () => now);
  f.turn("waiting");
  now += 6 * 60_000;
  await f.rounds(10);
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
});

test("an old backlog is not revived by a later turn", async t => {
  const f = await fixture(t);
  f.admit("first", "First");
  f.admit("second", "Second");
  let now = Date.now() + 6 * 60 * 60_000;
  t.mock.method(Date, "now", () => now);
  f.turn("working");
  await f.rounds(2);
  now += 60_000;
  f.turn("waiting");
  await f.rounds(20);
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
  assert.equal(f.item("second").error_code, "outbox-reply-stale");
});

test("a reply older than fifteen minutes is refused even if it only waited behind one turn", async t => {
  const f = await fixture(t);
  f.turn("working");
  f.admit("first", "Only line");
  await f.rounds(2);
  const turnEnd = Date.now() + 16 * 60_000;
  t.mock.method(Date, "now", () => turnEnd);
  f.turn("waiting");
  await f.rounds(10);
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
});

test("replies queued behind a turn go out one per turn", async t => {
  const f = await fixture(t);
  f.turn("working");
  f.admit("first", "First");
  f.admit("second", "Second");
  await f.rounds(2);
  let now = Date.now() + 6 * 60_000;
  t.mock.method(Date, "now", () => now);
  f.turn("waiting");
  await f.rounds(8);
  assert.deepEqual(f.daemon.delivered, ["First"]);
  now += 1_000;
  f.turn("working");
  await f.rounds(2);
  now += 6 * 60_000;
  f.turn("waiting");
  await f.rounds(8);
  assert.deepEqual(f.daemon.delivered, ["First", "Second"]);
});

for (const [name, phase, shape] of [["in an unknown state", "unknown", {}], ["interrupted with a turn still current", "unknown", { currentTurn: true }],
  ["waiting with a current turn", "waiting", { currentTurn: true }], ["only guessed to be idle", "waiting", { confidence: "inferred" }],
  ["starting", "starting", {}], ["without a turn state", "waiting", { noTurnState: true }]] as const) {
  test(`a reply to a boundaryless session ${name} is refused as stale after fifteen minutes`, async t => {
    const f = await fixture(t);
    Object.assign(f.daemon, shape);
    f.daemon.phase = phase;
    f.admit("first", "Only line");
    let now = Date.now() + 10 * 60_000;
    t.mock.method(Date, "now", () => now);
    await f.rounds(8);
    assert.equal(f.item("first").state, "queued");
    now += 6 * 60_000;
    await f.rounds(2);
    assert.deepEqual(f.daemon.posts, []);
    assert.equal(f.item("first").error_code, "outbox-reply-stale");
  });
}

for (const phase of ["working", "needs_input"] as const) {
  test(`a reply waiting on a ${phase} session is not refused however long the turn runs`, async t => {
    const f = await fixture(t);
    f.daemon.phase = phase;
    f.admit("first", "Only line");
    const later = Date.now() + 60 * 60_000;
    t.mock.method(Date, "now", () => later);
    await f.rounds(8);
    assert.deepEqual(f.daemon.posts, []);
    assert.equal(f.item("first").state, "queued");
  });
}

test("a boundary that appears keeps the guarded path", async t => {
  const f = await fixture(t);
  f.admit("first", "Only line");
  await f.rounds(2);
  const boundary = crypto.randomUUID();
  f.daemon.boundary = boundary;
  await f.rounds(1);
  assert.equal(f.daemon.posts.length, 1);
  assert.equal(f.daemon.posts[0]!.require_idle, true);
  assert.equal(f.daemon.posts[0]!.expected_idle_ready_boundary, boundary);
});
