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

/**
 * agent-session v1.46.8 lists a session it cannot gate with neither the
 * capability nor a boundary. Its ungated prompt/v2 path still delivers when the
 * runtime takes structured prompts, and refuses `structured-prompt-unsupported`
 * when it does not.
 */
async function fixture(t: TestContext, structuredPrompts: boolean) {
  const directory = mkdtempSync(join(tmpdir(), "outbox-ungated-session-"));
  const daemon = { posts: [] as Record<string, unknown>[], delivered: [] as string[], compacting: false };
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") return void res.end(JSON.stringify({ ok: true, data: { sessions: [
      { id: target.sessionId, status: "running", agent: "claude", session_incarnation: target.incarnation }] } }));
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
  const store = new OutboxStore(join(directory, "state.sqlite"));
  const dispatcher = new SharedOutboxDispatcher({ store, access: () => ({ machine, principal }) });
  t.after(async () => {
    dispatcher.stop(); store.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  return { daemon, store, dispatcher, admit: (id: string, text: string) => store.admit(target, id, text, generation),
    state: (id: string) => store.get(target, id)!.state };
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
