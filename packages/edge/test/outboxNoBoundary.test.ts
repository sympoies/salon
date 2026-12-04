import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { MachineConfig, PrincipalConfig } from "../src/config.ts";
import { OutboxStore } from "../src/outboxStore.ts";
import { outboxCredentialGeneration, SharedOutboxDispatcher } from "../src/sharedOutbox.ts";
import { listenOnLoopback } from "./support.ts";

const target = { principalId: "owner", machine: "fixture", sessionId: "session-a", incarnation: "inc-a" };
const multiline = "First line\nsecond line";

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
    posts: [] as Record<string, unknown>[],
    delivered: [] as string[],
  };
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      const turn = { turn_id: "turn-a", started_at: daemon.phaseChangedAt,
        ...(daemon.phase === "needs_input" ? { attention: { kind: "permission", since: daemon.phaseChangedAt } } : {}) };
      return void res.end(JSON.stringify({ ok: true, data: { sessions: [{ id: target.sessionId, status: "running",
        agent: "claude", session_incarnation: target.incarnation,
        capabilities: ["agent-session.reply-delivery.idle-boundary.v1"],
        ...(daemon.boundary ? { idle_ready_boundary: { token: daemon.boundary, generation: "1" } } : {}),
        turn_state: { schema_version: "agent-session.turn-state.v1", phase: daemon.phase, revision: 1,
          phase_changed_at: daemon.phaseChangedAt,
          source: { kind: "provider_hook", provider: "claude", confidence: daemon.confidence },
          ...(daemon.phase === "working" || daemon.phase === "needs_input" ? { current_turn: turn } : {}) } }] } }));
    }
    if (req.url?.includes("/receipts/")) { res.writeHead(404); return void res.end("{}"); }
    let raw = ""; for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw) as { text: string; request_id: string; require_idle: boolean };
    daemon.posts.push(body);
    daemon.delivered.push(body.text);
    const receipt = { request_id: body.request_id, session_id: target.sessionId, session_incarnation: target.incarnation,
      outcome: "submitted", code: null, ...(body.require_idle ? { delivery_kind: "idle_boundary" } : {}) };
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
    admit: (id: string, text: string) => store.admit(target, id, text, generation),
    item: (id: string) => store.get(target, id)!,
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

test("a second reply to an idle session with no boundary waits for its own run of rounds", async t => {
  const f = await fixture(t);
  f.admit("first", "First");
  f.admit("second", "Second");
  await f.rounds(5);
  assert.deepEqual(f.daemon.delivered, ["First"]);
  await f.rounds(2);
  assert.deepEqual(f.daemon.delivered, ["First"]);
  await f.rounds(8);
  assert.deepEqual(f.daemon.delivered, ["First", "Second"]);
});

for (const [name, phase, confidence] of [["working", "working", "observed"],
  ["waiting on a permission prompt", "needs_input", "observed"], ["only guessed to be idle", "waiting", "inferred"]] as const) {
  test(`a session that is ${name} and offers no boundary receives nothing`, async t => {
    const f = await fixture(t);
    f.daemon.phase = phase;
    f.daemon.confidence = confidence;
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
  const turnEnd = Date.now() + 10 * 60_000;
  t.mock.method(Date, "now", () => turnEnd + 6 * 60_000);
  f.daemon.phase = "waiting";
  f.daemon.phaseChangedAt = new Date(turnEnd).toISOString();
  await f.rounds(10);
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
});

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
