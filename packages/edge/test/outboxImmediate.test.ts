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
const multiline = "First line\n\n  indented second line\nlast line";

async function fixture(t: TestContext, provider: "claude" | "codex" = "claude") {
  const directory = mkdtempSync(join(tmpdir(), "outbox-immediate-"));
  const daemon = {
    phase: "waiting",
    /** Offered, or not, as the listing pleases; it must not matter. */
    boundary: null as string | null,
    refusal: null as string | null,
    posts: [] as Record<string, unknown>[],
    delivered: [] as string[],
  };
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      const busy = daemon.phase === "working" || daemon.phase === "needs_input";
      return void res.end(JSON.stringify({ ok: true, data: { sessions: [{ id: target.sessionId, status: "running",
        agent: provider, session_incarnation: target.incarnation,
        capabilities: ["agent-session.reply-delivery.idle-boundary.v1"],
        ...(daemon.boundary ? { idle_ready_boundary: { token: daemon.boundary, generation: "1" } } : {}),
        turn_state: { schema_version: "agent-session.turn-state.v1", phase: daemon.phase, revision: 1,
          phase_changed_at: "2026-01-01T00:00:00Z", source: { kind: "provider_hook", provider, confidence: "observed" },
          ...(busy ? { current_turn: { started_at: "2026-01-01T00:00:00Z", ...(daemon.phase === "needs_input"
            ? { attention: { kind: "approval", requested_at: "2026-01-01T00:00:00Z", pending_count: 1 } } : {}) } } : {}) } }] } }));
    }
    if (req.url?.includes("/receipts/")) { res.writeHead(404); return void res.end("{}"); }
    let raw = ""; for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw) as { text: string; request_id: string; require_idle: boolean };
    daemon.posts.push(body);
    const code = daemon.refusal;
    const receipt = { request_id: body.request_id, session_id: target.sessionId, session_incarnation: target.incarnation,
      outcome: code ? "refused" : "submitted", code };
    if (code) { res.writeHead(409); return void res.end(JSON.stringify({ ok: false, error: { code, details: { receipt } } })); }
    daemon.delivered.push(body.text);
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
    daemon, dispatcher,
    admit: (id: string, text: string) => store.admit(target, id, text, generation),
    item: (id: string) => store.get(target, id)!,
  };
}

function assertSentUngated(post: Record<string, unknown>) {
  assert.equal(post.require_idle, false);
  assert.equal("expected_idle_ready_boundary" in post, false);
}

for (const provider of ["claude", "codex"] as const) {
  for (const phase of ["working", "waiting", "unknown"] as const) {
    for (const [name, text] of [["single-line", "Only line"], ["multi-line", multiline]] as const) {
      test(`a ${name} reply to a ${provider} session in ${phase} is sent in the first round`, async t => {
        const f = await fixture(t, provider);
        f.daemon.phase = phase;
        f.admit("first", text);
        await f.dispatcher.tick();
        assert.deepEqual(f.daemon.delivered, [text]);
        assertSentUngated(f.daemon.posts[0]!);
        assert.equal(f.item("first").state, "submitted");
      });
    }
  }
}

test("an offered idle boundary is not used", async t => {
  const f = await fixture(t);
  f.daemon.boundary = crypto.randomUUID();
  f.admit("first", "Only line");
  await f.dispatcher.tick();
  assertSentUngated(f.daemon.posts[0]!);
});

test("queued replies go out in order, one per round, in the same turn", async t => {
  const f = await fixture(t);
  f.daemon.phase = "working";
  f.admit("first", "First");
  f.admit("second", "Second");
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["First"]);
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["First", "Second"]);
});

test("a refusal stays visible and is not sent again by itself", async t => {
  const f = await fixture(t);
  f.daemon.refusal = "structured-prompt-unsupported";
  f.admit("first", "Only line");
  await f.dispatcher.tick();
  await f.dispatcher.tick();
  assert.equal(f.daemon.posts.length, 1);
  assert.equal(f.item("first").state, "refused");
});

test("a composer draft requeues the reply with a growing delay until the composer is empty", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  f.daemon.refusal = "composer-not-empty";
  f.admit("first", "Only line");
  await f.dispatcher.tick();
  assert.equal(f.item("first").state, "queued");
  await f.dispatcher.tick();
  assert.equal(f.daemon.posts.length, 1, "not before the delay");
  now += 2_500;
  await f.dispatcher.tick();
  assert.equal(f.daemon.posts.length, 2);
  now += 2_500;
  await f.dispatcher.tick();
  assert.equal(f.daemon.posts.length, 2, "the delay grows");
  f.daemon.refusal = null;
  now += 2_500;
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["Only line"]);
});

test("composer-draft retries end with a stale refusal after five minutes", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  f.daemon.refusal = "composer-not-empty";
  f.admit("first", "Only line");
  await f.dispatcher.tick();
  f.daemon.refusal = null;
  now += 6 * 60_000;
  await f.dispatcher.tick();
  assert.equal(f.daemon.posts.length, 1);
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
});

for (const provider of ["claude", "codex"] as const) {
  test(`a reply to a ${provider} session on a permission prompt waits, then goes out when it clears`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = await fixture(t, provider);
    f.daemon.phase = "needs_input";
    f.admit("first", multiline);
    await f.dispatcher.tick();
    now += 10 * 60_000;
    await f.dispatcher.tick();
    assert.deepEqual(f.daemon.posts, []);
    assert.equal(f.item("first").state, "queued");
    f.daemon.phase = "working";
    await f.dispatcher.tick();
    assert.deepEqual(f.daemon.delivered, [multiline]);
  });
}

test("a reply still behind a permission prompt after fifteen minutes is refused as stale", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  f.daemon.phase = "needs_input";
  f.admit("first", "Only line");
  await f.dispatcher.tick();
  now += 16 * 60_000;
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
});

test("a reply that could not be sent within five minutes is refused as stale", async t => {
  const f = await fixture(t);
  f.admit("first", "Only line");
  const later = Date.now() + 6 * 60_000;
  t.mock.method(Date, "now", () => later);
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
});
