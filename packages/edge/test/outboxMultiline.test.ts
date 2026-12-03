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

/**
 * The agent-session v1.46.8 prompt/v2 admission rules this queue depends on:
 * a boundary needs require_idle; the guarded path checks idle and an empty
 * composer (`busy`) before a Claude pane refuses an inner newline, pasting
 * nothing and keeping the boundary; only a guarded delivery consumes a boundary
 * and reports delivery_kind. The list can still offer a boundary during a turn.
 */
async function fixture(t: TestContext, provider: "claude" | "codex" = "claude") {
  const directory = mkdtempSync(join(tmpdir(), "outbox-multiline-"));
  const path = join(directory, "state.sqlite");
  const daemon = {
    boundary: crypto.randomUUID() as string | null,
    /** A refusal of the ungated path, or of every Codex request. */
    refusal: null as string | null,
    turnRunning: false,
    draft: false,
    capable: true,
    loseRefusal: false,
    loseResponse: false,
    posts: [] as Record<string, unknown>[],
    delivered: [] as string[],
    receipts: new Map<string, Record<string, unknown>>(),
    /** The provider ran a turn and became idle again. */
    finishTurn() { this.boundary = crypto.randomUUID(); },
  };
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    const send = (status: number, body: unknown) => { res.writeHead(status); res.end(JSON.stringify(body)); };
    if (req.url === "/sessions") return send(200, { ok: true, data: { sessions: [{ id: target.sessionId, status: "running",
      agent: provider, session_incarnation: target.incarnation,
      ...(daemon.capable ? { capabilities: ["agent-session.reply-delivery.idle-boundary.v1"],
        ...(daemon.boundary ? { idle_ready_boundary: { token: daemon.boundary, generation: "1" } } : {}) } : {}) }] } });
    if (req.url?.includes("/receipts/")) {
      const receipt = daemon.receipts.get(req.url.split("/receipts/")[1]!.split("?")[0]!);
      return receipt ? send(200, { ok: true, data: { receipt } }) : send(404, { ok: false, error: { code: "prompt-receipt-not-found" } });
    }
    let raw = ""; for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw) as { text: string; request_id: string; require_idle: boolean; expected_idle_ready_boundary?: string };
    daemon.posts.push(body);
    const boundary = body.expected_idle_ready_boundary;
    if (boundary !== undefined && !body.require_idle) return send(400, { ok: false, error: { code: "invalid-idle-ready-boundary" } });
    const code = (body.require_idle && provider === "claude" ? null : daemon.refusal)
      ?? (boundary !== undefined && boundary !== daemon.boundary ? "stale-idle-ready-boundary" : null)
      ?? (body.require_idle && (daemon.turnRunning || daemon.draft) ? "busy" : null)
      ?? (!body.require_idle && daemon.draft ? "composer-not-empty" : null)
      ?? (provider === "claude" && body.require_idle && /[\r\n]/.test(body.text.replace(/[\r\n]+$/, "")) ? "send-text-multiline" : null);
    const receipt = { request_id: body.request_id, session_id: target.sessionId, session_incarnation: target.incarnation,
      outcome: code ? "refused" : "submitted", code, ...(!code && boundary !== undefined ? { delivery_kind: "idle_boundary" } : {}) };
    daemon.receipts.set(body.request_id, receipt);
    if (code && daemon.loseRefusal) return void req.socket.destroy();
    if (code) return send(409, { ok: false, error: { code, details: { receipt } } });
    daemon.delivered.push(body.text);
    if (boundary !== undefined) daemon.boundary = null;
    if (daemon.loseResponse) return void req.socket.destroy();
    send(200, { ok: true, data: { receipt, submitted: true, session_incarnation: target.incarnation } });
  });
  const { base } = await listenOnLoopback(server);
  const machine = { name: "fixture", url: base, token: "synthetic-upstream" } as MachineConfig;
  const principal = { id: "owner", token: "synthetic-client" } as PrincipalConfig;
  const generation = outboxCredentialGeneration(principal, machine);
  const open = () => {
    const store = new OutboxStore(path);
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
  return {
    daemon, generation,
    get store() { return current.store; },
    admit: (id: string, text: string) => current.store.admit(target, id, text, generation),
    state: (id: string) => current.store.get(target, id)!.state,
    /** Several rounds, including any cleanup they start. */
    async rounds(count = 3) {
      for (let round = 0; round < count; round++) {
        await current.dispatcher.tick();
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    },
    restart() { close(); current = open(); },
    retry(id: string) {
      const item = current.store.get(target, id)!;
      current.store.actOnRefused(target, id, { operation: "retry_refused", base_revision: item.revision,
        expected_session_incarnation: target.incarnation }, generation);
    },
  };
}

test("a multi-line Claude reply is delivered once, newlines intact, one reply per idle period", async t => {
  const f = await fixture(t);
  f.admit("first", multiline);
  f.admit("second", "Second reply");
  await f.rounds();
  assert.deepEqual(f.daemon.delivered, [multiline]);
  assert.equal(f.state("first"), "submitted");
  assert.deepEqual(f.daemon.posts.map(post => post.require_idle), [true, false], "gated probe, then the ungated send");
  assert.equal("expected_idle_ready_boundary" in f.daemon.posts[1]!, false);
  assert.equal(f.state("second"), "queued", "the observed idle period already released one reply");
  f.daemon.finishTurn();
  await f.rounds();
  assert.deepEqual(f.daemon.delivered, [multiline, "Second reply"]);
  assert.equal(f.daemon.posts[2]!.require_idle, true, "single-line text keeps the atomic idle gate");
});

test("a multi-line Claude reply waits until an idle boundary is observed", async t => {
  const f = await fixture(t);
  f.daemon.boundary = null;
  f.admit("first", multiline);
  await f.rounds();
  assert.deepEqual(f.daemon.posts, []);
  f.daemon.finishTurn();
  await f.rounds();
  assert.deepEqual(f.daemon.delivered, [multiline]);
});

test("a multi-line Codex reply keeps the atomic idle gate", async t => {
  const f = await fixture(t, "codex");
  const boundary = f.daemon.boundary;
  f.admit("first", multiline);
  await f.rounds();
  assert.deepEqual(f.daemon.delivered, [multiline]);
  assert.equal(f.daemon.posts[0]!.require_idle, true);
  assert.equal(f.daemon.posts[0]!.expected_idle_ready_boundary, boundary);
});

test("a lost acknowledgement of a multi-line reply resolves by lookup after restart without a second POST", async t => {
  const f = await fixture(t);
  f.daemon.loseResponse = true;
  f.admit("first", multiline);
  await f.rounds(1);
  f.restart();
  f.daemon.finishTurn();
  await f.rounds();
  assert.equal(f.state("first"), "submitted");
  assert.equal(f.daemon.posts.length, 2);
});

test("a refused multi-line reply stays refused after the condition clears, until an explicit retry", async t => {
  const f = await fixture(t);
  f.daemon.refusal = "send-text-multiline";
  f.admit("first", multiline);
  await f.rounds();
  f.daemon.refusal = null;
  f.daemon.finishTurn();
  f.restart();
  await f.rounds();
  assert.equal(f.state("first"), "refused");
  assert.equal(f.daemon.posts.length, 2);
});

test("an explicit retry of an ungated refusal sends once in the same idle period", async t => {
  const f = await fixture(t);
  f.daemon.refusal = "agent-blocked";
  f.admit("first", multiline);
  await f.rounds();
  f.daemon.refusal = null;
  f.retry("first");
  await f.rounds();
  assert.deepEqual(f.daemon.delivered, [multiline]);
  assert.equal(f.state("first"), "submitted");
});

test("a refusal that left the boundary unspent can be retried in the same idle period", async t => {
  const f = await fixture(t);
  f.daemon.refusal = "claude-compaction-in-progress";
  f.admit("first", multiline);
  await f.rounds(1);
  f.daemon.refusal = null;
  // The queue waits its own compaction delay before the automatic retry.
  await new Promise(resolve => setTimeout(resolve, 2_100));
  await f.rounds();
  assert.deepEqual(f.daemon.delivered, [multiline]);
  assert.equal(f.state("first"), "submitted");
});

test("refused, retried on a new boundary and refused again stays terminal and is never redispatched", async t => {
  const f = await fixture(t);
  f.daemon.refusal = "send-text-multiline";
  f.admit("first", multiline);
  await f.rounds();
  f.daemon.finishTurn();
  f.retry("first");
  await f.rounds();
  assert.equal(f.daemon.posts.length, 4);
  f.daemon.refusal = null;
  f.daemon.finishTurn();
  f.restart();
  await f.rounds();
  assert.equal(f.state("first"), "refused");
  assert.equal(f.store.get(target, "first")!.error_code, "send-text-multiline");
  assert.equal(f.daemon.posts.length, 4);
});

test("a turn hidden by a stale boundary is not joined: the gated probe finds it busy", async t => {
  const f = await fixture(t);
  f.daemon.turnRunning = true;
  f.admit("first", multiline);
  await f.rounds();
  assert.deepEqual(f.daemon.delivered, []);
  assert.equal(f.state("first"), "queued");
  f.daemon.turnRunning = false;
  f.daemon.finishTurn();
  await new Promise(resolve => setTimeout(resolve, 2_100));
  await f.rounds();
  assert.deepEqual(f.daemon.delivered, [multiline]);
});

test("a probe with an unknown outcome never falls back to the ungated path", async t => {
  const f = await fixture(t);
  f.daemon.loseRefusal = true;
  f.admit("first", multiline);
  await f.rounds(1);
  assert.deepEqual(f.daemon.posts.map(post => post.require_idle), [true]);
  assert.deepEqual(f.daemon.delivered, []);
});

test("a composer draft retries an ungated reply with backoff instead of refusing it", async t => {
  const f = await fixture(t);
  f.daemon.capable = false;
  f.daemon.draft = true;
  f.admit("first", "First reply");
  await f.rounds();
  assert.equal(f.state("first"), "queued");
  assert.equal(f.daemon.posts.length, 1, "the next attempt waits for the backoff");
  f.daemon.draft = false;
  await new Promise(resolve => setTimeout(resolve, 2_100));
  await f.rounds();
  assert.deepEqual(f.daemon.delivered, ["First reply"]);
});
