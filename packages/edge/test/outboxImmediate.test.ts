import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { OUTBOX_COMPACTION_RETRY_EXHAUSTED } from "@agent-console/shared/shared-outbox";
import type { MachineConfig, PrincipalConfig } from "../src/config.ts";
import { OutboxStore } from "../src/outboxStore.ts";
import { outboxCredentialGeneration, SharedOutboxDispatcher, type OutboxDispatchOptions } from "../src/sharedOutbox.ts";
import { listenOnLoopback } from "./support.ts";

const target = { principalId: "owner", machine: "fixture", sessionId: "session-a", incarnation: "inc-a" };
const other = { ...target, sessionId: "session-b" };
const multiline = "First line\n\n  indented second line\nlast line";

async function fixture(t: TestContext, provider: "claude" | "codex" | "agy" = "claude", seed?: (path: string, generation: string) => void,
  options: Partial<OutboxDispatchOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "outbox-immediate-"));
  const daemon = {
    phase: "waiting",
    /** The daemon's launch projection, when the listing carries one. */
    startup: null as "starting" | "ready" | null,
    /** Offered, or not, as the listing pleases; it must not matter. */
    boundary: null as string | null,
    requireUnblocked: undefined as unknown,
    lostAcknowledgement: false,
    dropResponse: false,
    dropLookup: false,
    refusal: null as string | null,
    status: "running",
    listing: true,
    onListed: () => {},
    dropListing: false,
    /** A second session on the same machine, when set. */
    otherPhase: null as string | null,
    /** More sessions on the same machine, all waiting. */
    extra: [] as string[],
    /** A returned promise holds the answer to that session until it settles. */
    onPost: (_sessionId: string): void | Promise<void> => {},
    capabilities: ["agent-session.reply-delivery.idle-boundary.v1"],
    /** How the shell route answers: an outcome, a refusal code, or no answer at all. */
    shell: "command_dispatched" as string,
    paths: [] as string[],
    receiptRequests: [] as string[],
    lookups: [] as string[],
    /** The receipt every lookup finds, when the daemon has one. */
    lookup: null as { outcome: string; code: string | null } | null,
    posts: [] as Record<string, unknown>[],
    delivered: [] as string[],
  };
  const listed = (sessionId: string, phase: string) => {
    const busy = phase === "working" || phase === "needs_input";
    return { id: sessionId, status: daemon.status, agent: provider, session_incarnation: target.incarnation,
      capabilities: daemon.capabilities,
      ...(daemon.startup ? { startup: { schema_version: "agent-session.startup.v1", state: daemon.startup,
        stage: "provider_client", started_at: "2026-01-01T00:00:00Z" } } : {}),
      ...(daemon.boundary ? { idle_ready_boundary: { token: daemon.boundary, generation: "1" } } : {}),
      turn_state: { schema_version: "agent-session.turn-state.v1", phase, revision: 1,
        phase_changed_at: "2026-01-01T00:00:00Z", source: { kind: "provider_hook", provider, confidence: "observed" },
        ...(busy ? { current_turn: { started_at: "2026-01-01T00:00:00Z", ...(phase === "needs_input"
          ? { attention: { kind: "approval", requested_at: "2026-01-01T00:00:00Z", pending_count: 1 } } : {}) } } : {}) } };
  };
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      if (daemon.dropListing) return void req.socket.destroy();
      if (!daemon.listing) { res.writeHead(503); return void res.end("{}"); }
      const capabilities = daemon.requireUnblocked === undefined ? undefined : { require_unblocked: daemon.requireUnblocked };
      res.end(JSON.stringify({ ok: true, data: { capabilities, sessions: [listed(target.sessionId, daemon.phase),
        ...(daemon.otherPhase ? [listed(other.sessionId, daemon.otherPhase)] : []),
        ...daemon.extra.map(sessionId => listed(sessionId, "waiting"))] } }));
      return daemon.onListed();
    }
    if (req.url?.includes("/receipts/")) {
      const requestId = req.url.split("/receipts/")[1]!.split("?")[0]!;
      daemon.receiptRequests.push(`${req.method} ${req.url}`);
      daemon.lookups.push(requestId);
      if (daemon.dropLookup) return void req.socket.destroy();
      if (!daemon.lookup) { res.writeHead(404); return void res.end("{}"); }
      return void res.end(JSON.stringify({ ok: true, data: { receipt: { request_id: requestId, session_id: req.url.split("/")[2],
        session_incarnation: target.incarnation, ...daemon.lookup } } }));
    }
    let raw = ""; for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw) as { text: string; request_id: string; require_idle: boolean; require_unblocked?: boolean };
    const sessionId = req.url!.split("/")[2]!;
    daemon.posts.push(body);
    daemon.paths.push(req.url!);
    await daemon.onPost(sessionId);
    if (req.url!.endsWith("/shell/v1")) {
      const mode = daemon.shell;
      if (mode === "hang") return;
      if (mode === "lost") return void req.socket.destroy();
      const identity = { request_id: body.request_id, session_id: sessionId, session_incarnation: target.incarnation };
      const data = { session_incarnation: target.incarnation, submitted: false };
      if (mode === "pending") { res.writeHead(202);
        return void res.end(JSON.stringify({ ok: true, data: { ...data, pending: true, receipt: { ...identity, outcome: "pending", code: null } } })); }
      if (mode === "command_dispatched") return void res.end(JSON.stringify({ ok: true,
        data: { ...data, command_dispatched: true, receipt: { ...identity, outcome: mode, code: null } } }));
      if (mode === "unknown") { res.writeHead(500);
        return void res.end(JSON.stringify({ ok: false, error: { code: "structured-prompt-outcome-unknown",
          details: { receipt: { ...identity, outcome: mode, code: "structured-prompt-outcome-unknown" } } } })); }
      res.writeHead(409);
      return void res.end(JSON.stringify({ ok: false, error: { code: mode, details: { receipt: { ...identity, outcome: "refused", code: mode } } } }));
    }
    const code = body.require_unblocked && daemon.phase === "needs_input" ? "agent-blocked" : daemon.refusal;
    if (code === "pending") {
      const receipt = { request_id: body.request_id, session_id: sessionId, session_incarnation: target.incarnation,
        outcome: "pending", code: null };
      res.writeHead(202); return void res.end(JSON.stringify({ ok: true, data: { receipt, pending: true } }));
    }
    const receipt = { request_id: body.request_id, session_id: sessionId, session_incarnation: target.incarnation,
      outcome: code ? "refused" : "submitted", code };
    if (daemon.dropResponse) return void req.socket.destroy();
    if (daemon.lostAcknowledgement) {
      const code = "structured-prompt-outcome-unknown";
      res.writeHead(500);
      return void res.end(JSON.stringify({ ok: false, error: { code, details: { receipt: { ...receipt, outcome: "unknown", code } } } }));
    }
    if (code === "structured-prompt-outcome-unknown") {
      res.writeHead(503); return void res.end("{}");
    }
    if (code) { res.writeHead(409); return void res.end(JSON.stringify({ ok: false, error: { code, details: { receipt } } })); }
    daemon.delivered.push(body.text);
    res.end(JSON.stringify({ ok: true, data: { receipt, submitted: true, session_incarnation: target.incarnation } }));
  });
  const { base } = await listenOnLoopback(server);
  const machine = { name: "fixture", url: base, token: "synthetic-upstream" } as MachineConfig;
  const principal = { id: "owner", token: "synthetic-client" } as PrincipalConfig;
  const generation = outboxCredentialGeneration(principal, machine);
  const path = join(directory, "state.sqlite");
  seed?.(path, generation);
  let store = new OutboxStore(path);
  const open = () => new SharedOutboxDispatcher({ store, access: () => ({ machine, principal }), shellAllowed: () => true, ...options });
  let dispatcher = open();
  t.after(async () => {
    dispatcher.stop(); store.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    daemon, path, generation,
    get store() { return store; },
    get dispatcher() { return dispatcher; },
    /** A new edge process on the same state. */
    restart() { dispatcher.stop(); store.close(); store = new OutboxStore(path); dispatcher = open(); },
    admit: (id: string, text: string, to = target) => store.admit(to, id, text, generation),
    item: (id: string, of = target) => store.get(of, id)!,
    hold(id: string) { store.holdQueueItem(target, id, store.get(target, id)!.revision, "edit-hold"); },
  };
}

function assertSentUngated(post: Record<string, unknown>) {
  assert.equal(post.require_idle, false);
  assert.equal("expected_idle_ready_boundary" in post, false);
}

for (const provider of ["claude", "codex"] as const) {
  for (const phase of ["starting", "working", "waiting", "unknown"] as const) {
    for (const [name, text] of [["single-line", "Only line"], ["multi-line", multiline]] as const) {
      test(`a ${name} reply to a ${provider} session in ${phase} is sent in the first round`, async t => {
        const f = await fixture(t, provider);
        f.daemon.phase = phase;
        f.admit("first", text);
        await f.dispatcher.tick();
        assert.deepEqual(f.daemon.delivered, [text]);
        assertSentUngated(f.daemon.posts[0]!);
        assert.equal("require_unblocked" in f.daemon.posts[0]!, false);
        assert.equal(f.item("first").state, "submitted");
      });
    }
  }
}

for (const provider of ["codex", "claude", "agy"] as const) {
  test(`only queued Codex prompts use the advertised attention guard (${provider})`, async t => {
    const f = await fixture(t, provider);
    f.daemon.requireUnblocked = true;
    f.daemon.phase = provider === "agy" ? "waiting" : "working";
    f.admit("first", "Reply");
    await f.dispatcher.tick();
    assert.deepEqual(f.daemon.delivered, ["Reply"]);
    assert.deepEqual(f.daemon.posts, [{ text: "Reply", request_id: f.item("first").request_id,
      expected_session_incarnation: target.incarnation, require_idle: provider === "agy",
      ...(provider === "codex" && { require_unblocked: true }) }]);
  });
}

test("a Codex prompt opening after the list read holds the reply until it clears", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, "codex");
  f.daemon.requireUnblocked = true;
  f.daemon.phase = "working";
  f.daemon.onListed = () => { f.daemon.phase = "needs_input"; };
  f.admit("first", "Reply");
  await f.dispatcher.tick();
  assert.equal(f.item("first").state, "queued");
  assert.equal(f.item("first").error_code, "agent-blocked");
  now += 10 * 60_000;
  await f.dispatcher.tick();
  assert.equal(f.daemon.posts.length, 1);
  assert.deepEqual(f.daemon.delivered, []);
  f.daemon.onListed = () => {};
  f.daemon.phase = "working";
  await f.dispatcher.tick();
  await f.dispatcher.tick();
  assert.equal(f.daemon.posts.length, 2);
  assert.notEqual(f.daemon.posts[0]!.request_id, f.daemon.posts[1]!.request_id);
  assert.deepEqual(f.daemon.delivered, ["Reply"]);
});

test("a guarded Codex control timeout retries with a fresh ID within the ordinary wait limit", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, "codex");
  f.daemon.requireUnblocked = true;
  f.daemon.refusal = "structured-prompt-unavailable";
  f.admit("first", "Reply");
  await f.dispatcher.tick();
  assert.equal(f.item("first").state, "queued");
  now += 2_500;
  f.daemon.refusal = null;
  await f.dispatcher.tick();
  assert.equal(f.daemon.posts.length, 2);
  assert.notEqual(f.daemon.posts[0]!.request_id, f.daemon.posts[1]!.request_id);
  assert.deepEqual(f.daemon.delivered, ["Reply"]);

  f.admit("second", "Late reply");
  f.daemon.refusal = "structured-prompt-unavailable";
  await f.dispatcher.tick();
  now += 5 * 60_000 + 1;
  f.daemon.refusal = null;
  await f.dispatcher.tick();
  assert.equal(f.item("second").error_code, "outbox-reply-stale");
  assert.deepEqual(f.daemon.delivered, ["Reply"]);
});

test("a non-boolean capability does not opt Codex into control timeout retries", async t => {
  const f = await fixture(t, "codex");
  f.daemon.requireUnblocked = "true";
  f.daemon.refusal = "structured-prompt-unavailable";
  f.admit("first", "Reply");
  await f.dispatcher.tick();
  assert.equal("require_unblocked" in f.daemon.posts[0]!, false);
  assert.equal(f.item("first").state, "refused");
});

for (const code of ["agent-blocked", "structured-prompt-unavailable"]) {
  test(`a guarded Codex reply retries after lookup confirms ${code} following a lost response`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = await fixture(t, "codex");
    f.daemon.requireUnblocked = true;
    f.daemon.refusal = code;
    f.daemon.dropResponse = true;
    f.admit("first", "Reply");
    await f.dispatcher.tick();
    const id = f.daemon.posts[0]!.request_id;
    assert.equal(f.daemon.posts[0]!.require_unblocked, true);
    assert.equal(f.item("first").state, "unknown");
    if (code === "structured-prompt-unavailable") f.restart();
    f.daemon.dropResponse = false;
    f.daemon.lookup = { outcome: "refused", code };
    for (let n = 0; n < 8 && f.item("first").state === "unknown"; n++) await round(f);
    assert.deepEqual([...new Set(f.daemon.lookups)], [id]);
    assert.equal(f.item("first").state, "queued");
    f.daemon.refusal = null;
    now += 1_999;
    await f.dispatcher.tick();
    assert.equal(f.daemon.posts.length, 1);
    now += code === "agent-blocked" ? 10 * 60_000 : 1;
    await f.dispatcher.tick();
    await f.dispatcher.tick();
    assert.equal(f.daemon.posts.length, 2);
    assert.notEqual(f.daemon.posts[1]!.request_id, id);
    assert.deepEqual(f.daemon.delivered, ["Reply"]);
  });
}

test("a lost guarded POST followed by an unknown receipt only repeats the lookup", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, "codex");
  f.daemon.requireUnblocked = true;
  f.daemon.dropResponse = true;
  f.admit("first", "Reply");
  for (let n = 0; n < 8 && !f.daemon.lookups.length; n++) await round(f);
  const id = f.daemon.posts[0]!.request_id;
  assert.equal(f.daemon.posts[0]!.require_unblocked, true);
  f.daemon.dropResponse = false;
  assert.ok(f.daemon.lookups.length > 0);
  f.daemon.dropLookup = true;
  const missing = f.daemon.lookups.length;
  for (let n = 0; n < 8 && f.daemon.lookups.length === missing; n++) await round(f);
  assert.ok(f.daemon.lookups.length > missing);
  f.daemon.dropLookup = false;
  f.daemon.lookup = { outcome: "unknown", code: "structured-prompt-outcome-unknown" };
  now += 60_000;
  f.restart();
  const failed = f.daemon.lookups.length;
  for (let n = 0; n < 8 && f.daemon.lookups.length < failed + 2; n++) await round(f);
  assert.ok(f.daemon.lookups.length >= failed + 2);
  assert.deepEqual([...new Set(f.daemon.lookups)], [id]);
  assert.equal(f.item("first").state, "unknown");
  assert.equal(f.item("first").request_id, id);
  assert.equal(f.daemon.posts.length, 1);
});

test("opening a previous outbox does not infer a guard from current capabilities", async t => {
  const f = await fixture(t, "codex", (path, generation) => {
    const previous = new OutboxStore(path);
    previous.admit(target, "first", "Reply", generation);
    const attempt = previous.claim(previous.candidate(target)!, null, undefined, true)!;
    previous.settle(attempt, null);
    previous.close();
    using db = new DatabaseSync(path);
    if (db.prepare("SELECT 1 FROM pragma_table_info('outbox_attempts') WHERE name='require_unblocked'").get())
      db.exec("ALTER TABLE outbox_attempts DROP COLUMN require_unblocked");
  });
  const id = f.item("first").request_id;
  f.daemon.requireUnblocked = true;
  f.daemon.lookup = { outcome: "refused", code: "agent-blocked" };
  for (let n = 0; n < 8 && f.item("first").state === "unknown"; n++) await round(f);
  assert.deepEqual(f.daemon.lookups, [id]);
  assert.equal(f.item("first").state, "refused");
  assert.equal(f.daemon.posts.length, 0);
});

test("a lost guarded Codex acknowledgement keeps the original ID for lookup only", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, "codex");
  f.daemon.requireUnblocked = true;
  f.daemon.lostAcknowledgement = true;
  f.daemon.lookup = { outcome: "unknown", code: "structured-prompt-outcome-unknown" };
  f.admit("first", "Reply");
  await round(f);
  const id = f.daemon.posts[0]!.request_id;
  assert.equal(f.daemon.posts[0]!.require_unblocked, true);
  f.daemon.lostAcknowledgement = false;
  now += 60_000;
  f.restart();
  await round(f);
  await round(f);
  assert.equal(f.item("first").state, "unknown");
  assert.equal(f.item("first").request_id, id);
  assert.equal(f.daemon.posts.length, 1);
  assert.deepEqual([...new Set(f.daemon.lookups)], [id]);
});

test("agy waits through a long observed turn and delivers the queue in order once idle", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, "agy");
  f.daemon.boundary = crypto.randomUUID();
  f.admit("first", multiline);
  const anotherSender = { ...target, principalId: "second-owner" };
  f.admit("second", "Later reply", anotherSender);
  for (const phase of ["starting", "working", "working", "working", "working"]) {
    f.daemon.phase = phase;
    await f.dispatcher.tick();
    assert.equal(f.item("first").state, "queued");
    assert.equal(f.item("first").request_id, null);
    assert.equal(f.item("second", anotherSender).state, "queued");
    assert.deepEqual(f.daemon.posts, []);
    now += 4 * 60_000;
  }
  f.daemon.phase = "idle";
  await f.dispatcher.tick();
  await f.dispatcher.tick();
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, [multiline, "Later reply"]);
  assert.equal(f.daemon.posts.length, 2);
  for (const post of f.daemon.posts) {
    assert.equal(post.require_idle, true);
    assert.equal(post.expected_session_incarnation, target.incarnation);
    assert.equal(typeof post.request_id, "string");
    assert.equal("expected_idle_ready_boundary" in post, false);
  }
});

// A new session stays in `starting` until its first turn, and only this queue can begin that turn.
test("agy gets the first prompt once its startup is ready, while the phase is still starting", async t => {
  const f = await fixture(t, "agy");
  f.daemon.phase = "starting";
  f.daemon.startup = "ready";
  f.admit("first", "First prompt");
  await f.dispatcher.tick();
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["First prompt"]);
  assert.equal(f.daemon.posts.length, 1);
  assert.equal(f.daemon.posts[0]!.require_idle, true, "the daemon still decides whether the session is idle");
  assert.equal(f.item("first").state, "submitted");
});

for (const startup of ["starting", null] as const) {
  test(`agy holds the first prompt while its startup is ${startup ?? "not reported"}`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = await fixture(t, "agy");
    f.daemon.phase = "starting";
    f.daemon.startup = startup;
    f.admit("first", "First prompt");
    for (let round = 0; round < 3; round += 1) {
      await f.dispatcher.tick();
      assert.equal(f.item("first").state, "queued");
      now += 4 * 60_000;
    }
    assert.deepEqual(f.daemon.posts, []);
  });
}

test("agy requeues the first prompt when a ready session is not idle, then delivers it once", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, "agy");
  f.daemon.phase = "starting";
  f.daemon.startup = "ready";
  f.daemon.refusal = "send-session-not-idle";
  f.admit("first", "First prompt");
  await f.dispatcher.tick();
  assert.equal(f.item("first").state, "queued");
  assert.equal(f.item("first").receipt?.code, "send-session-not-idle");
  f.daemon.refusal = null;
  await f.dispatcher.tick();
  assert.equal(f.daemon.posts.length, 1, "the retry waits for its delay");
  now += 2_000;
  await f.dispatcher.tick();
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["First prompt"]);
  assert.equal(f.daemon.posts.length, 2);
  assert.equal(f.item("first").state, "submitted");
});

// The listing can still say `starting` for a while after the first prompt is accepted. The daemon
// opens a turn only while idle, so it refuses the second prompt until the first turn ends.
test("agy sends two prompts queued on a starting session in order, the second after the first turn", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, "agy");
  f.daemon.phase = "starting";
  f.daemon.startup = "ready";
  let turnRunning = false;
  f.daemon.onPost = () => {
    f.daemon.refusal = turnRunning ? "send-session-not-idle" : null;
    turnRunning = true;
  };
  f.admit("first", "First prompt");
  f.admit("second", "Second prompt");
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["First prompt"]);
  assert.equal(f.item("second").state, "queued");
  for (const phase of ["starting", "working"]) {
    f.daemon.phase = phase;
    for (let round = 0; round < 3; round += 1) {
      now += 2_000;
      await f.dispatcher.tick();
      assert.deepEqual(f.daemon.delivered, ["First prompt"], `the second prompt waits while the listing says ${phase}`);
      assert.equal(f.item("second").state, "queued");
    }
  }
  f.restart();
  turnRunning = false;
  f.daemon.phase = "waiting";
  now += 60_000;
  await f.dispatcher.tick();
  now += 60_000;
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["First prompt", "Second prompt"]);
  assert.ok(f.daemon.posts.every(post => post.require_idle === true));
  assert.equal(f.item("first").state, "submitted");
  assert.equal(f.item("second").state, "submitted");
});

test("agy does not dispatch without a known idle phase or preserve a backlog through an outage", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, "agy");
  f.admit("first", "Queued reply");
  for (const phase of ["unknown", "unresponsive", "working"]) {
    f.daemon.phase = phase;
    await f.dispatcher.tick();
    assert.equal(f.item("first").state, "queued");
  }
  f.daemon.listing = false;
  now += 6 * 60_000;
  await f.dispatcher.tick();
  f.daemon.listing = true;
  f.daemon.phase = "idle";
  await f.dispatcher.tick();
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
  assert.deepEqual(f.daemon.posts, []);
});

for (const code of ["busy", "send-session-not-idle"]) {
  test(`agy requeues a definite ${code} refusal with backoff and delivers once when waiting`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = await fixture(t, "agy");
    f.daemon.refusal = code;
    f.admit("first", "Queued reply");
    await f.dispatcher.tick();
    assert.equal(f.item("first").state, "queued");
    assert.equal(f.item("first").receipt?.code, code);
    f.daemon.refusal = null;
    await f.dispatcher.tick();
    assert.equal(f.daemon.posts.length, 1);
    now += 2_000;
    await f.dispatcher.tick();
    await f.dispatcher.tick();
    assert.equal(f.item("first").state, "submitted");
    assert.deepEqual(f.daemon.delivered, ["Queued reply"]);
    assert.equal(f.daemon.posts.length, 2);
    assert.notEqual(f.daemon.posts[0]!.request_id, f.daemon.posts[1]!.request_id);
  });
}

test("agy refuses a leading bang before dispatch, including after a queue edit", async t => {
  const f = await fixture(t, "agy");
  f.admit("first", "Ordinary text");
  f.hold("first");
  f.store.editQueueItem(target, "first", f.item("first").revision, "edit-hold", "  !echo hello");
  await f.dispatcher.tick();
  assert.equal(f.item("first").state, "refused");
  assert.deepEqual(f.daemon.posts, []);
});

// Codex reads a pasted "!" as plain input, so as a prompt it would start or join a model turn (#991).
for (const phase of ["idle", "working"] as const) {
  test(`a queued Codex shell reply is refused while ${phase}, and a later reply still goes out`, async t => {
    const f = await fixture(t, "codex");
    f.daemon.phase = phase;
    f.admit("shell", "  !echo hello");
    f.admit("later", "Is this done!");
    await f.dispatcher.tick();
    await f.dispatcher.tick();
    assert.deepEqual(f.daemon.delivered, ["Is this done!"]);
    assert.deepEqual(f.daemon.paths, [`/sessions/${target.sessionId}/prompt/v2`]);
    const { state, error_code, text, revision } = f.item("shell");
    assert.deepEqual([state, error_code, text], ["refused", "outbox-shell-unavailable", "  !echo hello"]);
    f.store.actOnRefused(target, "shell", { operation: "discard_refused", expected_session_incarnation: target.incarnation,
      base_revision: revision }, f.generation);
    assert.equal(f.item("shell").state, "cancelled");
  });
}

test("a Codex shell reply waiting for another attempt is not sent after an edge restart or a resend", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, "codex");
  f.admit("first", "! echo hello");
  // An earlier edge version claimed it, and the daemon refused it behind a terminal draft.
  const claimed = f.store.claim(f.store.candidate(target)!, null, undefined, true)!;
  f.store.settle(claimed, { request_id: claimed.item.request_id!, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "refused", code: "composer-not-empty" });
  assert.equal(f.item("first").state, "queued");
  f.restart();
  now += 60_000;
  await f.dispatcher.tick();
  assert.deepEqual([f.item("first").state, f.item("first").error_code], ["refused", "outbox-shell-unavailable"]);
  f.store.actOnRefused(target, "first", { operation: "retry_refused", expected_session_incarnation: target.incarnation,
    base_revision: f.item("first").revision }, f.generation);
  assert.equal(f.item("first").state, "queued");
  await f.dispatcher.tick();
  assert.deepEqual([f.item("first").state, f.item("first").error_code], ["refused", "outbox-shell-unavailable"]);
  assert.deepEqual(f.daemon.paths, []);
});

const SHELL = "agy_shell_v1";
const SHELL_PATH = `/sessions/${target.sessionId}/shell/v1`;
type Fixture = Awaited<ReturnType<typeof fixture>>;
/** One dispatch round, with time for the receipt lookups it starts in the background. */
async function round(f: Fixture) {
  await f.dispatcher.tick();
  await new Promise(resolve => setTimeout(resolve, 15));
}

for (const text of ["!echo hello", "  ! echo hello"]) {
  test(`agy runs ${JSON.stringify(text)} once on the shell route of a capable idle session`, async t => {
    const f = await fixture(t, "agy");
    f.daemon.capabilities.push(SHELL);
    f.admit("first", text);
    await round(f);
    await round(f);
    assert.deepEqual(f.daemon.paths, [SHELL_PATH]);
    assert.deepEqual(f.daemon.posts, [{ text: "! echo hello", expected_session_incarnation: target.incarnation,
      request_id: f.item("first").request_id }]);
    assert.equal(f.item("first").state, "command_dispatched");
  });
}

test("an agy shell reply waits in the edge through a long turn, then runs once", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, "agy");
  f.daemon.capabilities.push(SHELL);
  f.daemon.phase = "working";
  f.admit("first", "! echo hello");
  for (let n = 0; n < 4; n++) {
    await f.dispatcher.tick();
    assert.equal(f.item("first").state, "queued");
    now += 4 * 60_000;
  }
  assert.deepEqual(f.daemon.paths, []);
  f.daemon.phase = "idle";
  await round(f);
  await round(f);
  assert.deepEqual(f.daemon.paths, [SHELL_PATH]);
  assert.equal(f.item("first").state, "command_dispatched");
});

// Whatever interrupts the one request, only lookups with the same request ID follow it.
for (const interruption of ["pending", "lost", "timeout", "restart"] as const) {
  for (const [outcome, code] of [["command_dispatched", null], ["refused", "agy-shell-wait-timeout"]] as const) {
    test(`an agy shell reply interrupted by ${interruption} is sent once and settles as ${outcome}`, async t => {
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      const f = await fixture(t, "agy");
      f.daemon.capabilities.push(SHELL);
      f.daemon.shell = interruption === "timeout" || interruption === "restart" ? "hang" : interruption;
      f.admit("first", "! echo hello");
      if (interruption === "timeout") {
        const claim = f.store.claim.bind(f.store);
        // Most of the submit window has passed, so the open request times out at once.
        t.mock.method(f.store, "claim", (...args: Parameters<typeof claim>) => {
          const claimed = claim(...args);
          now += 79_500;
          return claimed;
        });
      }
      if (interruption === "restart") {
        const posted = new Promise<void>(resolve => { f.daemon.onPost = () => resolve(); });
        await Promise.race([posted, f.dispatcher.tick()]);
        f.restart();
        now += 81_000;
      } else await round(f);
      assert.deepEqual(f.daemon.paths, [SHELL_PATH]);
      assert.equal(f.item("first").state, interruption === "lost" || interruption === "timeout" ? "unknown" : "sending");
      const requestId = f.item("first").request_id;
      f.daemon.lookup = { outcome, code };
      for (let n = 0; n < 40 && f.item("first").state !== outcome; n++) await round(f);
      await round(f);
      await round(f);
      assert.deepEqual(f.daemon.paths, [SHELL_PATH], "exactly one shell request, and never a prompt");
      assert.ok(f.daemon.lookups.length > 0 && f.daemon.lookups.every(id => id === requestId));
      const { state, text, request_id, error_code } = f.item("first");
      assert.deepEqual({ state, text, request_id, error_code },
        { state: outcome, text: "! echo hello", request_id: requestId, error_code: code });
    });
  }
}

test("a long pending agy shell reply settles soon after its command ends", async t => {
  const f = await fixture(t, "agy");
  f.daemon.capabilities.push(SHELL);
  f.daemon.shell = "pending";
  f.daemon.lookup = { outcome: "pending", code: null };
  f.admit("first", "! echo hello");
  for (let n = 0; n < 40; n++) await round(f);
  assert.equal(f.item("first").state, "sending");
  f.daemon.lookup = { outcome: "command_dispatched", code: null };
  let rounds = 0;
  for (; rounds < 60 && f.item("first").state === "sending"; rounds++) await round(f);
  assert.equal(f.item("first").state, "command_dispatched");
  assert.ok(rounds <= 12, `took ${rounds} rounds`);
  assert.equal(f.daemon.posts.length, 1);
});

test("a prompt receipt cannot confirm an agy shell reply", async t => {
  const f = await fixture(t, "agy");
  f.daemon.capabilities.push(SHELL);
  f.daemon.shell = "lost";
  f.daemon.lookup = { outcome: "submitted", code: null };
  f.admit("first", "! echo hello");
  for (let n = 0; n < 4; n++) await round(f);
  assert.ok(f.daemon.lookups.length > 0);
  assert.equal(f.item("first").state, "unknown");
});

for (const code of ["agy-shell-wait-timeout", "send-session-not-idle"]) {
  test(`an agy shell reply refused with ${code} runs again only after Resend, with a new request ID`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = await fixture(t, "agy");
    f.daemon.capabilities.push(SHELL);
    f.daemon.shell = code;
    f.admit("first", "! echo hello");
    for (let n = 0; n < 3; n++) { await round(f); now += 60_000; }
    assert.equal(f.daemon.posts.length, 1);
    assert.deepEqual([f.item("first").state, f.item("first").error_code, f.item("first").text], ["refused", code, "! echo hello"]);
    const resend = (id: string, resend_of?: string) => f.store.actOnRefused(target, id, { operation: "retry_refused", resend_of,
      expected_session_incarnation: target.incarnation, base_revision: f.item(id).revision }, f.generation).id;
    f.daemon.shell = "command_dispatched";
    f.daemon.capabilities.pop();
    const next = resend("first", f.item("first").request_id!);
    assert.notEqual(next, "first");
    await round(f);
    assert.deepEqual([f.item(next).state, f.item(next).error_code], ["refused", "outbox-shell-unavailable"]);
    assert.equal(f.daemon.posts.length, 1, "a resend without the capability reaches neither route");
    f.daemon.capabilities.push(SHELL);
    // Refused before a claim, so there is no request to supersede.
    assert.equal(resend(next), next);
    await round(f);
    assert.equal(f.item(next).state, "command_dispatched");
    assert.deepEqual(f.daemon.paths, [SHELL_PATH, SHELL_PATH]);
    assert.notEqual(f.daemon.posts[0]!.request_id, f.daemon.posts[1]!.request_id);
  });
}

for (const [reason, options, prepare] of [
  ["the owner check denies it", { shellAllowed: () => false }, f => { f.admit("first", "! echo hello"); }],
  ["there is no owner check", { shellAllowed: undefined }, f => { f.admit("first", "! echo hello"); }],
  ["the command is blank", {}, f => { f.admit("first", "!  "); }],
  ["an extension admitted it", { extensionGrantActive: () => true }, f => {
    f.store.admitExtensionInput({ principalId: target.principalId, extensionId: "fixture", channel: "fixture", inputId: "first" },
      { target, source: { channel: "fixture", label: "Fixture", prefix: "! " }, grant: { routeKey: "fixture:inputs", permission: "debug" } },
      "echo hello", f.generation, null);
  }],
] as [string, Partial<OutboxDispatchOptions>, (f: Fixture) => void][]) {
  test(`agy refuses a shell reply before claiming it when ${reason}`, async t => {
    const f = await fixture(t, "agy", undefined, options);
    f.daemon.capabilities.push(SHELL);
    prepare(f);
    await round(f);
    const [item] = f.store.snapshot(target).items;
    assert.deepEqual([item!.state, item!.error_code, item!.request_id], ["refused", "outbox-shell-unavailable", null]);
    assert.deepEqual(f.daemon.paths, []);
  });
}

const CODEX_SHELL = "codex_shell_v1";
test("the queue rechecks a late Codex shell capability before refusing", async t => {
  const f = await fixture(t, "codex");
  f.daemon.onListed = () => { f.daemon.capabilities.push(CODEX_SHELL); };
  f.admit("shell", "! echo hello");
  await round(f);
  assert.deepEqual(f.daemon.paths, [SHELL_PATH]);
});

for (const phase of ["idle", "working"]) {
  test(`a capable Codex session runs a shell reply at once while ${phase}, in its queue order`, async t => {
    const f = await fixture(t, "codex");
    f.daemon.capabilities.push(CODEX_SHELL);
    f.daemon.requireUnblocked = true;
    f.daemon.phase = phase;
    f.admit("before", "First prompt");
    f.admit("shell", "  !echo hello");
    f.admit("after", "Second prompt");
    for (let n = 0; n < 4; n++) await round(f);
    const prompt = `/sessions/${target.sessionId}/prompt/v2`;
    assert.deepEqual(f.daemon.paths, [prompt, SHELL_PATH, prompt]);
    assert.deepEqual(f.daemon.posts[1], { text: "! echo hello", expected_session_incarnation: target.incarnation,
      request_id: f.item("shell").request_id });
    assert.equal(f.item("shell").state, "command_dispatched");
    assert.deepEqual(f.daemon.delivered, ["First prompt", "Second prompt"]);
  });
}

for (const [reason, options, prepare] of [
  ["the session lists only the agy capability", {}, f => { f.daemon.capabilities.splice(0, Infinity, SHELL); f.admit("first", "! echo hello"); }],
  ["the owner check denies it", { shellAllowed: () => false }, f => { f.admit("first", "! echo hello"); }],
  ["the command is blank", {}, f => { f.admit("first", "!  "); }],
  ["an extension admitted it", { extensionGrantActive: () => true }, f => {
    f.store.admitExtensionInput({ principalId: target.principalId, extensionId: "fixture", channel: "fixture", inputId: "first" },
      { target, source: { channel: "fixture", label: "Fixture", prefix: "! " }, grant: { routeKey: "fixture:inputs", permission: "debug" } },
      "echo hello", f.generation, null);
  }],
] as [string, Partial<OutboxDispatchOptions>, (f: Fixture) => void][]) {
  test(`Codex refuses a shell reply before claiming it when ${reason}`, async t => {
    const f = await fixture(t, "codex", undefined, options);
    f.daemon.capabilities.push(CODEX_SHELL);
    prepare(f);
    await round(f);
    const [item] = f.store.snapshot(target).items;
    assert.deepEqual([item!.state, item!.error_code, item!.request_id], ["refused", "outbox-shell-unavailable", null]);
    assert.deepEqual(f.daemon.paths, []);
  });
}

// The last two codes make an ordinary Codex prompt wait and go out again by itself.
for (const code of ["codex-shell-unsupported", "codex-shell-unavailable", "codex-shell-input-blocked", "codex-shell-rejected",
  "composer-not-empty", "busy"]) {
  test(`a Codex shell reply refused with ${code} keeps its text and is not sent again`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = await fixture(t, "codex");
    f.daemon.capabilities.push(CODEX_SHELL);
    f.daemon.shell = code;
    f.admit("first", "! echo hello");
    for (let n = 0; n < 3; n++) { await round(f); now += 60_000; }
    assert.deepEqual(f.daemon.paths, [SHELL_PATH]);
    assert.deepEqual([f.item("first").state, f.item("first").error_code, f.item("first").text], ["refused", code, "! echo hello"]);
  });
}

for (const interruption of ["lost", "restart", "unknown"] as const) {
  test(`a Codex shell reply that ends ${interruption} makes exactly one shell request`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = await fixture(t, "codex");
    f.daemon.capabilities.push(CODEX_SHELL);
    f.daemon.shell = interruption === "restart" ? "hang" : interruption;
    // A prompt outcome proves nothing about a command.
    f.daemon.lookup = { outcome: "submitted", code: null };
    f.admit("first", "! echo hello");
    if (interruption === "restart") {
      const posted = new Promise<void>(resolve => { f.daemon.onPost = () => resolve(); });
      await Promise.race([posted, f.dispatcher.tick()]);
      f.restart();
      now += 81_000;
    }
    for (let n = 0; n < 4; n++) await round(f);
    const { state, request_id, revision } = f.item("first");
    assert.equal(state, "unknown");
    f.store.finishInconclusiveSettle(f.store.unknownAttempt(target, request_id!)!,
      f.store.beginSettle(f.store.unknownAttempt(target, request_id!)!));
    assert.throws(() => f.store.resendUnconfirmed(target, "first", { operation: "resend_unconfirmed", resend_of: request_id!,
      expected_session_incarnation: target.incarnation, base_revision: revision }, f.generation), /outbox-shell-resend-unavailable/);
    f.daemon.lookup = { outcome: "command_dispatched", code: null };
    for (let n = 0; n < 40 && f.item("first").state === "unknown"; n++) await round(f);
    assert.equal(f.item("first").state, "command_dispatched");
    assert.deepEqual(f.daemon.paths, [SHELL_PATH]);
    assert.ok(f.daemon.lookups.every(id => id === request_id));
  });
}

// Releasing the queue does not settle an unconfirmed command; only its own receipt does.
for (const released of [false, true]) {
  for (const [outcome, code] of [["command_dispatched", null], ["refused", "agy-shell-wait-timeout"]] as const) {
    test(`an unconfirmed agy shell reply ${released ? "released from the queue " : ""}stays unknown until its receipt settles as ${outcome}`, async t => {
      const f = await fixture(t, "agy");
      f.daemon.capabilities.push(SHELL);
      f.daemon.shell = "lost";
      f.admit("first", "! echo hello");
      await round(f);
      if (released) {
        const [blocker] = f.store.queueBlockers(target);
        f.store.releaseBlocker(target, blocker!.id, blocker!.item.revision, false);
      }
      await round(f);
      assert.equal(f.item("first").state, "unknown");
      assert.equal(f.store.queueBlockers(target).length, released ? 0 : 1);
      f.daemon.lookup = { outcome, code };
      for (let n = 0; n < 40 && f.item("first").state !== outcome; n++) await round(f);
      assert.deepEqual([f.item("first").state, f.item("first").error_code], [outcome, code]);
      assert.equal(f.daemon.posts.length, 1);
    });
  }
}

test("an unconfirmed ordinary agy reply still settles as submitted from its receipt", async t => {
  const f = await fixture(t, "agy");
  f.daemon.refusal = "structured-prompt-outcome-unknown";
  f.admit("first", "Only line");
  await round(f);
  assert.equal(f.item("first").state, "unknown");
  f.daemon.lookup = { outcome: "submitted", code: null };
  for (let n = 0; n < 40 && f.item("first").state !== "submitted"; n++) await round(f);
  assert.equal(f.item("first").state, "submitted");
  assert.equal(f.daemon.posts.length, 1);
});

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

test("an upgrade from 0.1.120 dispatches a new reply without replaying the uncertain one", async t => {
  const recorded = Date.now() - 2 * 60 * 60_000;
  const requestId = crypto.randomUUID();
  const id = "historical";
  const f = await fixture(t, "claude", (path, generation) => {
    const scope = JSON.stringify([target.principalId, target.machine, target.sessionId, target.incarnation]);
    const receipt = { request_id: requestId, session_id: target.sessionId, session_incarnation: target.incarnation,
      outcome: "unknown", code: "structured-prompt-outcome-unknown" };
    const historical = { id, text: "Earlier reply", session_incarnation: target.incarnation, state: "unknown",
      revision: 3, created_at: recorded - 80_000, updated_at: recorded, request_id: requestId, receipt,
      edit_hold: null, error_code: receipt.code };
    using db = new DatabaseSync(path);
    db.exec(`CREATE TABLE outbox_targets (scope TEXT PRIMARY KEY, target TEXT NOT NULL, revision INTEGER NOT NULL, holds TEXT NOT NULL) STRICT;
      CREATE TABLE outbox_items (sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
        admission_hash TEXT NOT NULL, credential_generation TEXT NOT NULL, next_attempt_at INTEGER NOT NULL,
        value TEXT NOT NULL, native_handoff INTEGER NOT NULL DEFAULT 0, device_id TEXT,
        compaction_retry_until INTEGER NOT NULL DEFAULT 0, UNIQUE(scope,id)) STRICT;
      CREATE TABLE outbox_attempts (request_id TEXT PRIMARY KEY, scope TEXT NOT NULL, intent_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL, receipt TEXT) STRICT;`);
    db.prepare("INSERT INTO outbox_targets VALUES(?,?,3,'[]')").run(scope, JSON.stringify(target));
    db.prepare(`INSERT INTO outbox_items(scope,id,admission_hash,credential_generation,next_attempt_at,value,native_handoff)
      VALUES(?,?,?,?,?,?,1)`).run(scope, id, "historical-hash", generation, 0, JSON.stringify(historical));
    db.prepare("INSERT INTO outbox_attempts VALUES(?,?,?,?,?)")
      .run(requestId, scope, id, "payload-hash", JSON.stringify(receipt));
  });
  f.admit("new", "New reply");
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["New reply"]);
  assert.equal(f.item(id).state, "unknown");
  assert.equal(f.item(id).request_id, requestId);
  assert.equal(f.store.queueRetirements(target, true)[0]?.since, recorded, "history shows when delivery became uncertain");
  using db = new DatabaseSync(f.path);
  assert.equal(db.prepare("SELECT idle_without_boundary FROM outbox_attempts WHERE request_id=?").get(requestId)?.idle_without_boundary, 0);
  assert.equal(db.prepare("SELECT reason FROM outbox_queue_acknowledgements WHERE request_id=?").get(requestId)?.reason,
    "pre-queue-upgrade");
  assert.equal(db.prepare("SELECT unknown_since FROM outbox_attempts WHERE request_id=?").get(requestId)?.unknown_since,
    recorded);
});

for (const [state, code, column] of [
  ["unknown", "structured-prompt-outcome-unknown", "unknown_since"], ["pending", "pending", "pending_since"],
] as const) {
  test(`reopening an already upgraded database restores the original ${state} time`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = await fixture(t);
    f.daemon.refusal = code;
    f.admit("uncertain", "Earlier reply");
    await f.dispatcher.tick();
    const earlier = f.item("uncertain");
    using db = new DatabaseSync(f.path);
    db.prepare(`UPDATE outbox_attempts SET ${column}=? WHERE request_id=?`)
      .run(earlier.updated_at + 60_000, earlier.request_id);
    now += 91_000;
    const reopened = new OutboxStore(f.path);
    try {
      assert.equal(reopened.queueBlockers(target)[0]?.since, earlier.updated_at);
    } finally { reopened.close(); }
  });
}

test("automatic release proceeds during repeated listing transport failures", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  f.admit("first", "Reply on the first target");
  f.store.transfer(other, [{ id: "uncertain", text: "Earlier reply", request_id: crypto.randomUUID() }], f.generation);
  f.daemon.dropListing = true;
  await f.dispatcher.tick();
  assert.equal(f.store.queueBlockers(other).length, 1);
  now += 2 * 60_000;
  await f.dispatcher.tick();
  await f.dispatcher.tick();
  assert.equal(f.store.queueBlockers(other).length, 0, "the listing failure cannot keep the other queue blocked");
  assert.equal(f.item("uncertain", other).state, "unknown");
});

test("expiry stays attributed to its blocker when both deadlines cross during a later send", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  f.admit("expires", "Waiting reply");
  now += 3 * 60_000 - 1_000;
  f.store.transfer(target, [{ id: "uncertain", text: "Earlier reply", request_id: crypto.randomUUID() }], f.generation);
  now += 2 * 60_000 - 1;
  f.daemon.otherPhase = "working";
  f.admit("later", "Reply on another target", other);
  f.daemon.onPost = () => { now += 1_002; };
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["Reply on another target"]);

  await f.dispatcher.tick();
  assert.equal(f.item("expires").error_code, "outbox-reply-blocked");
  assert.equal(f.item("expires").request_id, null);
  assert.deepEqual(f.store.queueBlockers(target), []);
});

test("an expired reply names the queue blocker and Continue queue releases fresh replies", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  f.admit("expires", "Expired reply");
  now += 5 * 60_000 - 1_000;
  // A browser can transfer an uncertain attempt while an older reply waits.
  f.store.transfer(target, [{ id: "uncertain", text: "Earlier reply", request_id: crypto.randomUUID() }], f.generation);
  now += 1_001;
  await f.dispatcher.tick();
  assert.equal(f.item("expires").state, "refused");
  assert.equal(f.item("expires").error_code, "outbox-reply-blocked");
  assert.equal(f.item("expires").request_id, null);

  f.admit("fresh", "Fresh reply");
  await f.dispatcher.tick();
  assert.equal(f.item("fresh").state, "queued");
  const [blocker] = f.store.queueBlockers(target);
  assert.equal(blocker?.item.id, "uncertain");
  f.store.releaseBlocker(target, blocker!.id, blocker!.item.revision, false);
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["Fresh reply"]);
  assert.equal(f.daemon.posts.length, 1);
  assert.equal(f.item("uncertain").state, "unknown");
});

test("one retire of an unconfirmed attempt releases the queue and removes the attempt", async t => {
  const f = await fixture(t);
  f.store.transfer(target, [{ id: "uncertain", text: "Earlier reply", request_id: crypto.randomUUID() }], f.generation);
  f.admit("fresh", "Fresh reply");
  await f.dispatcher.tick();
  assert.equal(f.item("fresh").state, "queued");
  const [blocker] = f.store.queueBlockers(target);
  const [entry] = f.store.queueRetirements(target, false);
  assert.equal(entry?.id, blocker?.id, "the blocker and the retirement are one attempt");
  assert.equal(entry?.intent_id, "uncertain", "the sender can tell which of its replies this is");
  assert.throws(() => f.store.retireAttempt(target, entry!.id, entry!.revision + 1, false), /outbox-revision-conflict/);
  assert.equal(f.store.queueBlockers(target).length, 1, "a rejected retire changes nothing");
  f.store.retireAttempt(target, entry!.id, entry!.revision, false);
  assert.deepEqual(f.store.queueBlockers(target), []);
  assert.deepEqual(f.store.queueRetirements(target, false), []);
  assert.equal(f.store.get(target, "uncertain"), undefined, "the saved text is removed");
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["Fresh reply"]);
  assert.equal(f.daemon.posts.length, 1, "the earlier attempt is never resent");
});

test("another sender's unconfirmed attempt keeps its retire guard", async t => {
  const f = await fixture(t);
  const viewer = { ...target, principalId: "viewer" };
  f.store.transfer(target, [{ id: "uncertain", text: "Earlier reply", request_id: crypto.randomUUID() }], f.generation);
  const [blocker] = f.store.queueBlockers(target);
  assert.deepEqual(f.store.queueRetirements(viewer, false), [], "a viewer is not offered another sender's attempt");
  assert.throws(() => f.store.retireAttempt(viewer, blocker!.id, blocker!.item.revision, false), /outbox-intent-not-found/);
  assert.equal(f.store.queueBlockers(target).length, 1);
  const [offered] = f.store.queueRetirements(viewer, true);
  assert.equal(offered?.own, false);
  assert.equal(offered?.intent_id, undefined, "another sender's reply identity stays private");
  f.store.retireAttempt(viewer, blocker!.id, blocker!.item.revision, true);
  assert.deepEqual(f.store.queueBlockers(target), []);
});

test("a submitted receipt keeps the reply as submitted, releases the queue and sends nothing again", async t => {
  const f = await fixture(t);
  f.store.transfer(target, [{ id: "uncertain", text: "Earlier reply", request_id: crypto.randomUUID() }], f.generation);
  f.admit("fresh", "Fresh reply");
  const attempt = f.store.uncertain(target)[0]!;
  f.store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "submitted", code: null, delivery_proof: "transcript_match" });
  assert.equal(f.item("uncertain").state, "submitted");
  assert.equal(f.item("uncertain").text, "Earlier reply", "the reply stays in history for the transcript to match");
  assert.deepEqual(f.store.queueBlockers(target), []);
  assert.deepEqual(f.store.queueRetirements(target, true), []);
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["Fresh reply"]);
  assert.equal(f.daemon.posts.length, 1, "the earlier attempt is never resent");
});

test("an attempt the edge already released after two minutes can still be confirmed delivered", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  f.daemon.refusal = "structured-prompt-outcome-unknown";
  f.admit("uncertain", "Earlier reply");
  await f.dispatcher.tick();
  f.daemon.refusal = null;
  now += 2 * 60_000;
  await f.dispatcher.tick();
  assert.deepEqual(f.store.queueBlockers(target), [], "the queue has moved on");
  const [entry] = f.store.queueRetirements(target, false);
  assert.equal(entry?.intent_id, "uncertain", "the released attempt still holds its saved text");
  const attempt = f.store.uncertain(target)[0]!;
  f.store.settle(attempt, { request_id: attempt.item.request_id, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "submitted", code: null, delivery_proof: "transcript_match" });
  assert.equal(f.item("uncertain").state, "submitted");
  assert.deepEqual(f.store.queueRetirements(target, true), []);
  assert.equal(f.daemon.posts.length, 1, "nothing is resent");
});

test("a pending attempt cannot be retired before its grace ends", async t => {
  const f = await fixture(t);
  f.daemon.refusal = "pending";
  f.admit("uncertain", "Earlier reply");
  await f.dispatcher.tick();
  assert.equal(f.item("uncertain").state, "sending");
  assert.deepEqual(f.store.queueRetirements(target, true), []);
  using db = new DatabaseSync(f.path);
  const guessed = (db.prepare("SELECT blocker_id FROM outbox_attempts").get() as { blocker_id: string }).blocker_id;
  assert.throws(() => f.store.retireAttempt(target, guessed, f.item("uncertain").revision, true), /outbox-intent-not-found/);
  assert.equal(f.item("uncertain").state, "sending");
});

for (const [state, code] of [["unknown", "structured-prompt-outcome-unknown"], ["sending", "pending"]] as const) {
  test(`an unconfirmed ${state} attempt releases a queued follow-up at two minutes without replay`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = await fixture(t);
    f.daemon.refusal = code;
    f.admit("uncertain", "Earlier reply");
    await f.dispatcher.tick();
    const recorded = now;
    f.daemon.refusal = null;
    now += 10_000;
    f.admit("fresh", "Fresh reply");
    await f.dispatcher.tick();
    assert.equal(f.item("fresh").state, "queued");

    now = recorded + 2 * 60_000 - 1;
    await f.dispatcher.tick();
    assert.equal(f.store.queueBlockers(target)[0]?.since, recorded);
    assert.equal(f.item("fresh").state, "queued");

    now += 1;
    await f.dispatcher.tick();
    assert.deepEqual(f.store.queueBlockers(target), []);
    await f.dispatcher.tick();
    assert.deepEqual(f.daemon.delivered, ["Fresh reply"]);
    assert.equal(f.item("fresh").state, "submitted");
    assert.equal(f.daemon.posts.length, 2);
    assert.equal(f.item("uncertain").state, state);
    assert.equal(f.store.queueRetirements(target, true)[0]?.since, recorded);
    using db = new DatabaseSync(f.path);
    assert.equal(db.prepare("SELECT reason FROM outbox_queue_acknowledgements").get()?.reason, "unconfirmed-delivery-timeout");
  });
}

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

test("only a compaction refusal restarts the five minutes, so a later draft still ends the queue", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  f.admit("first", "First");
  f.admit("second", "Second");
  const minutes = async (count: number) => {
    for (let minute = 0; minute < count; minute++) { await f.dispatcher.tick(); now += 60_000; }
    return [f.item("first").state, f.item("second").state];
  };
  f.daemon.refusal = "claude-compaction-in-progress";
  assert.deepEqual(await minutes(10), ["queued", "queued"]);
  f.daemon.refusal = "composer-not-empty";
  assert.deepEqual(await minutes(4), ["queued", "queued"]);
  assert.ok(f.daemon.posts.length > 12, "the draft refused several attempts");
  assert.deepEqual(await minutes(3), ["refused", "refused"]);
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
  assert.equal(f.item("second").error_code, "outbox-reply-stale");
  assert.deepEqual(f.daemon.delivered, []);
});

for (const [route, provider, held] of [["prompt", "claude", "Held"], ["shell", "agy", "! held"]] as const) {
  test(`a held ${route} attempt does not delay another session, and its own later replies still wait`, async t => {
    const f = await fixture(t, provider);
    f.daemon.otherPhase = "waiting";
    f.daemon.capabilities.push("agy_shell_v1");
    const answer = Promise.withResolvers<void>();
    f.daemon.onPost = sessionId => sessionId === target.sessionId ? answer.promise : undefined;
    const colleague = { ...target, principalId: "colleague" };
    f.admit("first", held);
    f.admit("second", "Later");
    f.admit("first", "From a colleague", colleague);
    const rounds = [f.dispatcher.tick()];
    try {
      for (let n = 0; n < 200 && f.daemon.posts.length === 0; n++) await new Promise(resolve => setTimeout(resolve, 10));
      f.admit("first", "For the other", other);
      for (let n = 0; n < 40 && ["queued", "sending"].includes(f.item("first", other).state); n++) {
        rounds.push(f.dispatcher.tick());
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(f.item("first").state, "sending", "the attempt is still held");
      assert.equal(f.item("first", other).state, "submitted");
      assert.deepEqual(f.daemon.posts.map(post => post.text), [held, "For the other"]);
    } finally { answer.resolve(); await Promise.all(rounds); }
    await f.dispatcher.tick();
    await f.dispatcher.tick();
    assert.deepEqual(f.daemon.posts.map(post => post.text), [held, "For the other", "Later", "From a colleague"]);
  });
}

test("held attempts never exceed eight at once, and the next session goes out when one settles", async t => {
  const f = await fixture(t);
  const sessions = Array.from({ length: 9 }, (_, index) => ({ ...target, sessionId: `held-${index}` }));
  f.daemon.extra = sessions.map(session => session.sessionId);
  const answers = new Map<string, () => void>();
  f.daemon.onPost = sessionId => new Promise<void>(resolve => { answers.set(sessionId, resolve); });
  for (const session of sessions) f.admit("first", session.sessionId, session);
  const rounds = [f.dispatcher.tick()];
  const running = async (count: number) => {
    for (let n = 0; n < 150 && f.daemon.posts.length < count; n++) {
      rounds.push(f.dispatcher.tick());
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  try {
    await running(8);
    // Give a ninth attempt more than a full round to appear.
    await new Promise(resolve => setTimeout(resolve, 1_500));
    rounds.push(f.dispatcher.tick());
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(f.daemon.posts.length, 8);
    answers.values().next().value!();
    await running(9);
    assert.equal(f.daemon.posts.length, 9);
  } finally {
    f.daemon.onPost = () => {};
    for (const resolve of answers.values()) resolve();
    await Promise.all(rounds);
  }
});

for (const ends of [true, false]) {
  test(`later replies resent long after admission ${ends ? "wait through a compaction" : "still end when a compaction never does"}`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = await fixture(t);
    const ids = ["first", "second", "third"];
    const states = () => ids.map(id => f.item(id).state);
    for (const id of ids) f.admit(id, id);
    f.daemon.listing = false;
    now += 40 * 60_000;
    await f.dispatcher.tick();
    f.daemon.listing = true;
    f.daemon.refusal = "claude-compaction-in-progress";
    for (const id of ids) {
      assert.equal(f.item(id).error_code, "outbox-reply-stale");
      f.store.actOnRefused(target, id, { operation: "retry_refused", base_revision: f.item(id).revision,
        expected_session_incarnation: target.incarnation }, f.generation);
    }
    const minutes = async (count: number) => { for (let n = 0; n < count; n++) { await f.dispatcher.tick(); now += 60_000; } };
    await minutes(20);
    assert.deepEqual(states(), ["queued", "queued", "queued"]);
    if (ends) {
      f.daemon.refusal = null;
      await minutes(3);
      assert.deepEqual(f.daemon.delivered, ids);
    } else {
      await minutes(45);
      assert.deepEqual(states(), ["refused", "refused", "refused"]);
      assert.deepEqual(f.daemon.delivered, []);
    }
  });
}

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

test("a prompt that starts during another session's send is not posted into", async t => {
  const f = await fixture(t);
  f.daemon.otherPhase = "working";
  f.daemon.onPost = sessionId => {
    if (sessionId === target.sessionId) f.daemon.otherPhase = "needs_input";
    else f.daemon.phase = "needs_input";
  };
  f.admit("first", "For one session");
  f.admit("first", "For the other", other);
  await f.dispatcher.tick();
  assert.equal(f.daemon.posts.length, 1);
  assert.deepEqual([f.item("first").state, f.item("first", other).state].sort(), ["queued", "submitted"]);
});

test("a prompt refusal from the daemon requeues the reply until the prompt clears", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t, "codex");
  f.daemon.refusal = "agent-blocked";
  f.admit("first", "Only line");
  await f.dispatcher.tick();
  assert.equal(f.item("first").state, "queued");
  f.daemon.refusal = null;
  now += 10 * 60_000;
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.delivered, ["Only line"]);
});

for (const [name, block] of [["the listing is unavailable", (d: { listing: boolean }) => { d.listing = false; }],
  ["the session is not running", (d: { status: string }) => { d.status = "resumable"; }]] as const) {
  test(`a queued reply expires while ${name}`, async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = await fixture(t);
    block(f.daemon as never);
    f.admit("first", "First");
    f.admit("second", "Second");
    await f.dispatcher.tick();
    assert.equal(f.item("first").state, "queued");
    now += 6 * 60_000;
    await f.dispatcher.tick();
    assert.deepEqual(f.daemon.posts, []);
    assert.equal(f.item("first").error_code, "outbox-reply-stale");
    assert.equal(f.item("second").error_code, "outbox-reply-stale");
  });
}

test("a prompt first seen after a restart does not revive an expired reply", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  f.daemon.phase = "needs_input";
  f.admit("first", "Only line");
  await f.dispatcher.tick();
  now += 6 * 60_000;
  f.restart();
  await f.dispatcher.tick();
  f.daemon.phase = "waiting";
  await f.dispatcher.tick();
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.item("first").error_code, "outbox-reply-stale");
});

test("a reply held for editing does not expire while held", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  f.admit("first", "Only line");
  f.hold("first");
  now += 6 * 60_000;
  await f.dispatcher.tick();
  assert.equal(f.item("first").state, "queued");
  assert.deepEqual(f.daemon.posts, []);
});

test("a retired pending reply recovers its terminal receipt by GET alone", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await fixture(t);
  f.admit("first", "First reply");
  const attempt = f.store.claim(f.store.candidate(target)!, null)!;
  const requestId = attempt.item.request_id!;
  f.store.settle(attempt, { request_id: requestId, session_id: target.sessionId,
    session_incarnation: target.incarnation, outcome: "pending", code: null });
  now += 30_001;
  const blocker = f.store.queueBlockers(target)[0]!;
  f.store.retireAttempt(target, blocker.id, blocker.item.revision, false);
  f.daemon.lookup = { outcome: "submitted", code: null };
  const db = new DatabaseSync(f.path, { readOnly: true });
  t.after(() => db.close());
  const receipt = db.prepare("SELECT json_extract(receipt,'$.outcome') AS outcome FROM outbox_attempts WHERE request_id=?");
  await f.dispatcher.tick();
  for (let n = 0; n < 100 && receipt.get(requestId)?.outcome !== "submitted"; n++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(f.daemon.receiptRequests, [
    `GET /sessions/session-a/prompt/v2/receipts/${requestId}?expected_session_incarnation=inc-a`,
  ]);
  assert.equal(receipt.get(requestId)?.outcome, "submitted");
  assert.deepEqual(f.daemon.posts, []);
  assert.equal(f.store.get(target, "first"), undefined);
  assert.equal(f.store.candidate(target), undefined);
});

test("a retired unknown native reply survives busy until a later check confirms submission", async t => {
  const f = await fixture(t, "agy");
  f.admit("first", "First reply");
  const attempt = f.store.claim(f.store.candidate(target)!, null)!;
  const requestId = attempt.item.request_id!;
  const identity = { request_id: requestId, session_id: target.sessionId, session_incarnation: target.incarnation };
  f.store.settle(attempt, null);
  const entry = f.store.queueRetirements(target, false)[0]!;
  f.store.retireAttempt(target, entry.id, entry.revision, false);
  const db = new DatabaseSync(f.path, { readOnly: true });
  t.after(() => db.close());
  const receipt = db.prepare("SELECT json_extract(receipt,'$.outcome') AS outcome FROM outbox_attempts WHERE request_id=?");
  const now = Date.now();
  const first = f.store.reserveRetiredLookups(now, 1)[0]!;
  f.store.settle(first, { ...identity, outcome: "refused", code: "busy" });
  assert.equal(receipt.get(requestId)?.outcome, "unknown");
  const next = f.store.reserveRetiredLookups(now + 60_000, 1)[0];
  assert.equal(next?.item.request_id, requestId);
  f.store.settle(next!, { ...identity, outcome: "submitted", code: null });
  assert.equal(receipt.get(requestId)?.outcome, "submitted");
  assert.deepEqual(f.store.reserveRetiredLookups(now + 120_000, 1), []);
  assert.equal(f.store.get(target, "first"), undefined);
});

for (const end of ["resume", "expiry"] as const) {
  test(`a queued reply past the stale limit survives a pause and an edge restart, then is sent once after the ${end}`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const f = await fixture(t);
    f.admit("first", "Wait for the maintenance");
    f.store.pause("deploy-a", 10 * 60_000);
    t.mock.timers.tick(9 * 60_000);
    await f.dispatcher.tick();
    assert.equal(f.item("first").state, "queued");
    f.restart();
    await f.dispatcher.tick();
    assert.equal(f.item("first").state, "queued");
    assert.equal(f.daemon.posts.length, 0);
    if (end === "resume") f.store.resume("deploy-a");
    else t.mock.timers.tick(60_000);
    // Still no host answer: the reply gets its full waiting time from the real end of the pause.
    f.daemon.listing = false;
    t.mock.timers.tick(4 * 60_000);
    await f.dispatcher.tick();
    assert.equal(f.item("first").state, "queued");
    f.daemon.listing = true;
    await f.dispatcher.tick();
    await f.dispatcher.tick();
    assert.deepEqual(f.daemon.delivered, ["Wait for the maintenance"]);
  });
}

test("a pause leaves the compaction retry limit unchanged and keeps the refused text", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = await fixture(t);
  f.daemon.refusal = "claude-compaction-in-progress";
  f.admit("first", "Wait for the compaction");
  await f.dispatcher.tick();
  assert.equal(f.item("first").state, "queued");
  t.mock.timers.tick(20 * 60_000);
  f.store.pause("deploy-a", 15 * 60_000);
  t.mock.timers.tick(11 * 60_000);
  await f.dispatcher.tick();
  assert.equal(f.item("first").state, "refused");
  assert.equal(f.item("first").error_code, OUTBOX_COMPACTION_RETRY_EXHAUSTED);
  assert.equal(f.item("first").text, "Wait for the compaction");
});

test("a send that is open when the pause starts still settles", async t => {
  const f = await fixture(t);
  const posted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.daemon.onPost = () => { posted.resolve(); return release.promise; };
  f.admit("first", "Already on its way");
  const round = f.dispatcher.tick();
  await posted.promise;
  f.store.pause("deploy-a", 60_000);
  assert.equal(f.store.pauseStatus().in_flight, 1);
  release.resolve();
  await round;
  assert.equal(f.item("first").state, "submitted");
  assert.equal(f.store.pauseStatus().in_flight, 0);
});
