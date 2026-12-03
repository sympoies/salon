import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { MachineConfig, PrincipalConfig } from "../src/config.ts";
import { OutboxStore } from "../src/outboxStore.ts";
import { outboxCredentialGeneration, SharedOutboxDispatcher } from "../src/sharedOutbox.ts";
import { listenOnLoopback } from "./support.ts";

const target = { principalId: "owner", machine: "fixture", sessionId: "session-a", incarnation: "inc-a" };

/**
 * agent-session v1.46.8 lists a session it cannot gate with neither the
 * capability nor a boundary. Its ungated prompt/v2 path still delivers when the
 * runtime takes structured prompts, and refuses `structured-prompt-unsupported`
 * when it does not.
 */
async function fixture(t: TestContext, structuredPrompts: boolean) {
  const directory = mkdtempSync(join(tmpdir(), "outbox-ungated-session-"));
  const daemon = { posts: [] as Record<string, unknown>[], delivered: [] as string[], compacting: false, capable: false };
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") return void res.end(JSON.stringify({ ok: true, data: { sessions: [
      { id: target.sessionId, status: "running", agent: "claude", session_incarnation: target.incarnation,
        // Busy: capable, with no boundary offered.
        ...(daemon.capable ? { capabilities: ["agent-session.reply-delivery.idle-boundary.v1"] } : {}) }] } }));
    let raw = ""; for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw) as { text: string; request_id: string; require_idle: boolean };
    daemon.posts.push(body);
    const code = !structuredPrompts ? "structured-prompt-unsupported" : daemon.compacting ? "claude-compaction-in-progress" : null;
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
  const open = () => {
    const store = new OutboxStore(join(directory, "state.sqlite"));
    return { store, dispatcher: new SharedOutboxDispatcher({ store, access: () => ({ machine, principal }) }) };
  };
  let current = open();
  const close = () => { current.dispatcher.stop(); current.store.close(); };
  t.after(async () => {
    close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  return { daemon, get store() { return current.store; }, get dispatcher() { return current.dispatcher; },
    admit: (id: string, text: string) => current.store.admit(target, id, text, generation),
    state: (id: string) => current.store.get(target, id)!.state,
    restart(prepare?: (db: DatabaseSync) => void) {
      close();
      if (prepare) { const db = new DatabaseSync(join(directory, "state.sqlite")); prepare(db); db.close(); }
      current = open();
    },
    retry(id: string) {
      current.store.actOnRefused(target, id, { operation: "retry_refused", base_revision: current.store.get(target, id)!.revision,
        expected_session_incarnation: target.incarnation }, generation);
    } };
}

test("a session without the idle-boundary capability gets each reply once, in order, on the ungated path", async t => {
  const f = await fixture(t, true);
  f.admit("first", "First\nreply");
  f.admit("second", "Second reply");
  await f.dispatcher.tick();
  await f.dispatcher.tick();
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["First\nreply", "Second reply"]);
  assert.equal(f.state("second"), "submitted");
  assert.ok(f.daemon.posts.every(post => post.require_idle === false && !("expected_idle_ready_boundary" in post)));
});

test("an ungated reply refused during compaction is retried, not refused for good", async t => {
  const f = await fixture(t, true);
  f.daemon.compacting = true;
  f.admit("first", "First reply");
  await f.dispatcher.tick();
  assert.equal(f.state("first"), "queued");
  f.daemon.compacting = false;
  await new Promise(resolve => setTimeout(resolve, 2_100));
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["First reply"]);
});

test("a session that cannot take structured prompts shows each reply refused and never posts it again", async t => {
  const f = await fixture(t, false);
  f.admit("first", "First reply");
  await f.dispatcher.tick();
  await f.dispatcher.tick();
  assert.equal(f.state("first"), "refused");
  assert.equal(f.store.get(target, "first")!.error_code, "structured-prompt-unsupported");
  assert.equal(f.daemon.posts.length, 1);
});

test("a session once seen with the capability is never sent ungated, also after an edge restart", async t => {
  const f = await fixture(t, true);
  f.daemon.capable = true;
  f.admit("first", "First reply");
  f.admit("multiline", "Second\nreply");
  await f.dispatcher.tick();
  f.daemon.capable = false;
  await f.dispatcher.tick();
  f.restart();
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.state("first"), "queued");
});

const SIX_MINUTES = 6 * 60_000;
const age = (db: DatabaseSync) => db.prepare("UPDATE outbox_items SET intent_json=json_set(intent_json,'$.created_at',?)")
  .run(Date.now() - SIX_MINUTES);

test("a reply that waited over five minutes is refused as stale, not sent ungated, until an explicit retry", async t => {
  const f = await fixture(t, true);
  f.admit("first", "First reply");
  f.restart(age);
  await f.dispatcher.tick();
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.state("first"), "refused");
  assert.equal(f.store.get(target, "first")!.error_code, "outbox-reply-stale");
  f.retry("first");
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["First reply"]);
});

/** The previous build had neither the capability memory nor the retry time. */
const previousBuild = (db: DatabaseSync) => {
  db.exec("DROP TABLE IF EXISTS outbox_gateable_sessions");
  const columns = db.prepare("PRAGMA table_info(outbox_items)").all() as { name: string }[];
  if (columns.some(column => column.name === "retried_at")) db.exec("ALTER TABLE outbox_items DROP COLUMN retried_at");
};

test("a reply left queued by the previous build is not delivered after the upgrade", async t => {
  const f = await fixture(t, true);
  f.admit("backlog", "Old reply");
  f.restart(db => { age(db); previousBuild(db); });
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.store.get(target, "backlog")!.error_code, "outbox-reply-stale");
});

test("an upgrade remembers sessions that earlier attempts show were gateable", async t => {
  const f = await fixture(t, true);
  f.admit("earlier", "Earlier reply");
  const attempt = f.store.claim(f.store.candidate(target)!, crypto.randomUUID())!;
  f.store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "submitted", code: null, delivery_kind: "idle_boundary" });
  f.admit("next", "Next reply");
  f.restart(previousBuild);
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.state("next"), "queued");
});
