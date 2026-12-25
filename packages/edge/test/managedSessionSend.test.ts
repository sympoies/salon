import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { runTestCredential } from "../scripts/test-credential.ts";
import { AccessStore } from "../src/accessStore.ts";
import { loadConfig } from "../src/config.ts";
import type { EdgeManagedSessionAccessContext } from "../src/extensions.ts";
import { OutboxStore } from "../src/outboxStore.ts";
import { createEdgeServer } from "../src/server.ts";
import { outboxCredentialGeneration, SharedOutboxDispatcher } from "../src/sharedOutbox.ts";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { listenOnLoopback } from "./support.ts";

const SENDER = "sender-fixture";
const READER = "tester-reader";
const CREATED = "2030-01-01T00:00:00Z";
const intent = (n: number) => `3b9a6a3e-6a0a-4a2a-9d0b-6f9a2f6a6b${String(n).padStart(2, "0")}`;
type Row = Record<string, unknown> & { id: string };

const session = (id: string, overrides: Record<string, unknown> = {}): Row => ({ id, agent: "codex", status: "running",
  session_incarnation: `${id}-inc`, created_at: CREATED, runtime_started_at: CREATED,
  provider_resume: { provider: "codex", session_id: `thread-${id}` }, ...overrides });

async function until(condition: () => boolean | Promise<boolean>, message: string): Promise<void> {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(message);
}
/** Long enough for several dispatcher rounds, so a wrong delivery would have happened. */
const rounds = () => new Promise(resolve => setTimeout(resolve, 200));

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "console-managed-send-"));
  const path = join(dir, "access.sqlite");
  const credentials = new TestCredentialStore(path);
  const tokens: Record<string, string> = { owner: "owner-fixture" };
  for (const id of [SENDER, READER, "tester-other"]) credentials.issue(id, value => { tokens[id] = value; });
  /** `idle` is configured as inactive, and `second` is outside the sender's machines. */
  const rows: Record<string, Row[]> = { fixture: [session("shared")], second: [], idle: [] };
  const state = {
    phase: "waiting",
    /** `lost` accepts the prompt but fails the response, so only the receipt can settle it. */
    post: "normal" as "normal" | "lost",
    receiptsReadable: true,
    listHold: undefined as Promise<void> | undefined, listsHeld: 0,
    postHold: undefined as Promise<void> | undefined,
  };
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const receipts = new Map<string, Record<string, unknown>>();
  const calls: string[] = [];
  let lookups = 0;
  const daemon = createServer(async (req, res) => {
    const machine = req.headers.authorization!.replace("Bearer daemon-", "");
    const url = new URL(req.url!, "http://daemon");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/sessions") {
      if (state.listHold) { state.listsHeld++; await state.listHold; }
      res.end(JSON.stringify({ ok: true, data: { sessions: rows[machine]!.map(row => ({ ...row,
        capabilities: ["agent-session.reply-delivery.idle-boundary.v1"],
        turn_state: { schema_version: "agent-session.turn-state.v1", phase: state.phase, revision: 1, phase_changed_at: CREATED,
          source: { kind: "provider_hook", provider: "codex", confidence: "observed" },
          ...(state.phase === "needs_input" ? { current_turn: { started_at: CREATED,
            attention: { kind: "approval", requested_at: CREATED, pending_count: 1 } } } : {}) } })) } }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const [, , sessionId = ""] = url.pathname.split("/");
    if (url.pathname.includes("/receipts/")) {
      lookups++;
      const receipt = state.receiptsReadable ? receipts.get(url.pathname.split("/").at(-1)!) : undefined;
      if (!receipt) res.writeHead(404);
      res.end(JSON.stringify(receipt ? { ok: true, data: { receipt } } : { ok: false, error: { code: "receipt-not-found" } }));
      return;
    }
    calls.push(`${req.method} ${url.pathname}`);
    if (url.pathname.endsWith("/prompt/v2")) {
      const body = JSON.parse(raw) as { text: string; request_id: string; expected_session_incarnation: string };
      prompts.push({ sessionId, text: body.text });
      const receipt = { request_id: body.request_id, session_id: sessionId, session_incarnation: body.expected_session_incarnation,
        outcome: "submitted", code: null };
      receipts.set(body.request_id, receipt);
      await state.postHold;
      if (state.post === "lost") { res.writeHead(502); res.end("{}"); return; }
      res.end(JSON.stringify({ ok: true, data: { receipt, submitted: true, session_incarnation: body.expected_session_incarnation } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, data: { attachment: { path: "/attachments/note.txt", bytes: raw.length } } }));
  });
  const url = (await listenOnLoopback(daemon)).base;
  const config = loadConfig({
    AGENT_CONSOLE_STATE_DB: path, AGENT_CONSOLE_INSECURE_COOKIE: "1",
    AGENT_CONSOLE_MACHINES: JSON.stringify([
      { name: "fixture", url, token: "daemon-fixture" },
      { name: "second", url, token: "daemon-second" },
      { name: "idle", url, token: "daemon-idle", active: false },
    ]),
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([
      { id: "root", token: "root-fixture", machines: [], permissions: [] },
      { id: "owner", token: "owner-fixture", machines: ["fixture", "second", "idle"], permissions: [] },
      { id: "narrow-owner", token: "narrow-owner-fixture", machines: ["second"], permissions: [] },
      { id: READER, managedCredential: true, machines: ["fixture"], permissions: [] },
      { id: "tester-other", managedCredential: true, machines: ["fixture"], permissions: [] },
      { id: SENDER, managedCredential: true, sendOnly: true, machines: ["fixture", "idle"], permissions: [] },
    ]),
  });
  const access = new AccessStore(path);
  const claim = (principalId: string, sessionId: string, machine = "fixture") => access.claimSession({ principalId, machine, sessionId,
    incarnation: `${sessionId}-inc`, provider: "codex", providerSessionId: `thread-${sessionId}`, runtimeStartedAt: CREATED });
  claim("owner", "shared");

  const asked: EdgeManagedSessionAccessContext[] = [];
  let answer: (ctx: EdgeManagedSessionAccessContext) => unknown = () => false;
  const edge = createEdgeServer(config, { outboxPollIntervalMs: 10, extensions: [{ id: "directory",
    managedSessionAccess(ctx) { asked.push(ctx); return answer(ctx) as boolean; } }] });
  const { base } = await listenOnLoopback(edge);
  t.after(async () => {
    for (const server of [edge, daemon]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    access.close(); credentials.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (endpoint: string, init: RequestInit = {}, principal = SENDER) => fetch(base + endpoint, { ...init,
    headers: { authorization: `Bearer ${tokens[principal]}`, "x-console-expected-principal": principal, ...init.headers as Record<string, string> } });
  const status = async (response: Promise<Response>) => { const settled = await response; await settled.arrayBuffer(); return settled.status; };
  const upload = (id = "shared", machine = "fixture") => status(call(`/api/sessions/${machine}/${id}/attachments?filename=note.txt`, {
    method: "POST", headers: { "content-type": "text/plain" }, body: "synthetic" }));
  const queue = (n: number, id = "shared", { machine = "fixture", incarnation = `${id}-inc` } = {}) =>
    status(call(`/api/sessions/${machine}/${id}/outbox/${intent(n)}`, { method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `message ${n}`, expected_session_incarnation: incarnation }) }));
  /** The sender's own view of one queued item. */
  const item = async (n: number) => {
    const response = await call(`/api/sessions/fixture/shared/outbox/${intent(n)}?expected_session_incarnation=shared-inc`);
    assert.equal(response.status, 200);
    const { state, error_code } = (await response.json() as { data: { item: { state: string; error_code: string | null } } }).data.item;
    return [state, error_code];
  };
  /** The durable state, readable while the sender has no access. */
  const stored = (n: number) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return (db.prepare("SELECT json_extract(intent_json,'$.state') AS state FROM outbox_items WHERE id=?").get(intent(n)) as { state: string }).state; }
    finally { db.close(); }
  };
  const queued = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return (db.prepare("SELECT count(*) AS count FROM outbox_items").get() as { count: number }).count; }
    finally { db.close(); }
  };
  const settles = (n: number, expected: string) => until(async () => (await item(n))[0] === expected, `message ${n} becomes ${expected}`);
  return { path, access, rows, state, prompts, calls, asked, claim, call, status, upload, queue, item, stored, queued, settles,
    lookups: () => lookups, answer(next: typeof answer) { answer = next; },
    allow(id = "shared", incarnation = `${id}-inc`, createdAt = CREATED) {
      answer = ({ access: kind, target }) => kind === "send" && target.machine === "fixture" && target.sessionId === id
        && target.sessionIncarnation === incarnation && target.sessionCreatedAt === createdAt;
    } };
}

test("a sender uploads, queues and reads its status only while the extension allows the session", async t => {
  const f = await fixture(t);
  f.allow();
  assert.equal(await f.upload(), 200);
  assert.equal(await f.queue(1), 201);
  await f.settles(1, "submitted");
  assert.deepEqual(f.prompts, [{ sessionId: "shared", text: "message 1" }]);
  assert.equal(f.lookups(), 0, "the delivery response settles it without a receipt lookup");
  for (const ctx of f.asked) {
    assert.deepEqual(ctx, { principalId: SENDER, access: "send", target: { machine: "fixture", sessionId: "shared",
      sessionIncarnation: "shared-inc", sessionCreatedAt: CREATED } });
  }
  assert.deepEqual(f.access.managedGrants(), [], "an answer is never stored");
  assert.equal(f.access.ownsSession("owner", "fixture", "shared", "shared-inc"), true, "sending never moves ownership");
  for (const endpoint of ["/api/sessions", "/api/sessions/fixture/shared/buffer", "/api/history/sessions?machine=fixture"]) {
    assert.equal(await f.status(f.call(endpoint)), 403, endpoint);
  }

  f.answer(() => false);
  f.calls.length = 0;
  assert.equal(await f.queue(2), 403);
  assert.equal(await f.upload(), 403);
  assert.equal(await f.status(f.call(`/api/sessions/fixture/shared/outbox/${intent(1)}?expected_session_incarnation=shared-inc`)), 403);
  await rounds();
  assert.deepEqual(f.calls, [], "nothing reaches the session after access ended");
});

/** Admits a message behind a permission prompt, where it waits. */
async function held(t: TestContext) {
  const f = await fixture(t);
  f.allow();
  f.state.phase = "needs_input";
  assert.equal(await f.queue(1), 201);
  assert.deepEqual(await f.item(1), ["queued", null]);
  return f;
}

for (const [name, end] of [
  ["the extension stops allowing it", f => { f.answer(() => false); }],
  ["the extension throws", f => { f.answer(() => { throw new Error("synthetic failure"); }); }],
  ["the session is replaced under the same incarnation", f => { f.rows.fixture = [session("shared", { created_at: "2030-01-01T06:00:00Z" })]; }],
  ["the owner's record names another incarnation", f => {
    f.access.claimSession({ principalId: "owner", machine: "fixture", sessionId: "shared", incarnation: "next-inc" });
  }],
  ["the session moves to a managed owner", f => {
    f.access.revokeSession("owner", "fixture", "shared", "shared-inc");
    f.claim("tester-other", "shared");
  }],
] as Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => void]>) {
  test(`queued input is refused and never delivered once ${name}`, async t => {
    const f = await held(t);
    end(f);
    await until(() => f.stored(1) === "refused", "the waiting message is refused");
    f.state.phase = "waiting";
    await rounds();
    assert.deepEqual(f.prompts, []);

    // Restoring access lets the sender read the item. The refusal stays final.
    f.rows.fixture = [session("shared")];
    f.access.revokeSession("tester-other", "fixture", "shared", "shared-inc");
    f.claim("owner", "shared");
    f.allow();
    assert.deepEqual(await f.item(1), ["refused", "outbox-authorization-changed"]);
    await rounds();
    assert.deepEqual(f.prompts, []);
  });
}

test("access that ends while the dispatcher reads the session list stops delivery", async t => {
  const f = await held(t);
  let release = () => {};
  f.state.listHold = new Promise(resolve => { release = resolve; });
  f.state.phase = "waiting";
  await until(() => f.state.listsHeld > 0, "the dispatcher waits for the session list");
  f.answer(() => false);
  f.state.listHold = undefined;
  release();
  await until(() => f.stored(1) !== "queued", "the dispatcher decides about the message");
  assert.deepEqual(f.prompts, []);
  f.allow();
  assert.deepEqual(await f.item(1), ["refused", "outbox-authorization-changed"]);
});

test("send access follows one exact session identity and reaches a replacement without a grant", async t => {
  const f = await fixture(t);
  f.allow();
  assert.equal(await f.upload(), 200);
  const restarted = session("shared", { session_incarnation: "next-inc", runtime_started_at: "2030-01-01T06:00:00Z" });
  for (const row of [session("shared", { created_at: "2030-01-01T06:00:00Z" }), restarted]) {
    f.rows.fixture = [row];
    assert.equal(await f.upload(), 403);
    assert.equal(await f.queue(1, "shared", { incarnation: row.session_incarnation as string }), 403);
  }
  // Core follows the restart for the owner, so the refusals above came from the hook.
  f.allow("shared", "next-inc");
  assert.equal(await f.upload(), 200);

  f.rows.fixture = [session("replacement")];
  f.claim("owner", "replacement");
  assert.equal(await f.queue(2, "replacement"), 403, "a replacement does not inherit access");
  f.allow("replacement");
  assert.equal(await f.queue(2, "replacement"), 201);
  await until(() => f.prompts.length === 1, "the replacement receives the message");
  assert.deepEqual(f.prompts, [{ sessionId: "replacement", text: "message 2" }]);
  assert.deepEqual(f.access.managedGrants(), []);
});

test("any send answer other than true refuses", async t => {
  const f = await fixture(t);
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", record);
  t.after(() => { process.off("unhandledRejection", record); });
  const answers: Array<[string, () => unknown]> = [
    ["undefined", () => undefined], ["1", () => 1], ["a resolved promise", () => Promise.resolve(true)],
    ["a rejected promise", () => Promise.reject(new Error("synthetic rejection"))],
    ["a throw", () => { throw new Error("synthetic failure"); }],
  ];
  for (const [name, answer] of answers) {
    f.asked.length = 0;
    f.answer(answer);
    assert.equal(await f.queue(1), 403, name);
    assert.ok(f.asked.length > 0, `${name}: the extension was asked`);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

test("core refuses an ineligible send target before asking the extension", async t => {
  const f = await fixture(t);
  f.answer(() => true);
  const refused: Array<[machine: string, id: string]> = [["fixture", "tester-owned"], ["fixture", "unowned"], ["fixture", "unknown-owner"],
    ["fixture", "owner-without-machine"], ["fixture", "no-created-at"], ["second", "outside-machines"], ["idle", "inactive-machine"]];
  for (const [machine, id] of refused) f.rows[machine]!.push(session(id));
  delete f.rows.fixture!.find(row => row.id === "no-created-at")!.created_at;
  f.claim("tester-other", "tester-owned");
  f.claim("retired-owner", "unknown-owner");
  f.claim("narrow-owner", "owner-without-machine");
  f.claim("owner", "no-created-at");
  f.claim("owner", "outside-machines", "second");
  f.claim("owner", "inactive-machine", "idle");
  for (const [machine, id] of refused) {
    assert.equal(await f.upload(id, machine), 403, id);
    assert.equal(await f.queue(1, id, { machine }), 403, id);
  }
  assert.deepEqual(f.asked, []);
  assert.equal(await f.upload(), 200, "the same extension still opens an eligible session");
});

test("core refuses a send to a root-owned session before asking the extension", async t => {
  const f = await fixture(t);
  f.answer(() => true);
  f.access.revokeSession("owner", "fixture", "shared", "shared-inc");
  f.claim("root", "shared");
  assert.equal(f.access.ownsSession("root", "fixture", "shared", "shared-inc"), true);
  assert.equal(await f.queue(1), 403);
  assert.equal(await f.upload(), 403);
  await rounds();
  assert.equal(f.queued(), 0, "nothing is queued");
  assert.deepEqual(f.calls, [], "nothing reaches the session");
  assert.deepEqual(f.asked, []);
});

test("read access never allows a send, and send access never allows a read", async t => {
  const f = await fixture(t);
  const listed = async () => {
    const response = await f.call("/api/sessions", {}, READER);
    assert.equal(response.status, 200);
    return (await response.json() as { data: { sessions: Row[] } }).data.sessions.map(row => row.id);
  };
  const buffer = () => f.status(f.call("/api/sessions/fixture/shared/buffer", {}, READER));
  f.answer(ctx => ctx.access === "read");
  assert.deepEqual(await listed(), ["shared"]);
  assert.equal(await buffer(), 200);
  assert.equal(await f.upload(), 403);
  assert.equal(await f.queue(1), 403);
  f.answer(ctx => ctx.access === "send");
  assert.deepEqual(await listed(), []);
  assert.equal(await buffer(), 404);
  assert.equal(await f.upload(), 200);
  assert.equal(await f.queue(1), 201);
  assert.ok(f.asked.every(ctx => ctx.principalId === SENDER ? ctx.access === "send" : ctx.access === "read" || ctx.access === "list"));
});

test("an uncertain delivery settles from its receipt while access remains, without a second prompt", async t => {
  const f = await fixture(t);
  f.allow();
  f.state.post = "lost";
  f.state.receiptsReadable = false;
  assert.equal(await f.queue(1), 201);
  await f.settles(1, "unknown");
  await until(() => f.lookups() > 0, "the receipt is looked up");

  // Without access the receipt is not read either, and the item keeps its uncertain state.
  f.answer(() => false);
  await rounds();
  const before = f.lookups();
  f.state.receiptsReadable = true;
  await rounds();
  assert.equal(f.lookups(), before);
  assert.equal(f.stored(1), "unknown");
  f.allow();
  await f.settles(1, "submitted");
  assert.equal(f.prompts.length, 1);
});

test("access that ends during the delivery leaves the result to the receipt", async t => {
  const f = await fixture(t);
  f.allow();
  let release = () => {};
  f.state.postHold = new Promise(resolve => { release = resolve; });
  assert.equal(await f.queue(1), 201);
  await until(() => f.prompts.length === 1, "the prompt is being delivered");
  f.answer(() => false);
  release();
  await until(() => f.stored(1) === "unknown", "the result is not taken without access");
  await rounds();
  assert.equal(f.lookups(), 0, "no receipt is read without access");
  f.allow();
  await f.settles(1, "submitted");
  assert.ok(f.lookups() > 0, "the receipt settled it");
  assert.equal(f.prompts.length, 1);
});

test("a stored send grant works without asking the extension", async t => {
  const f = await fixture(t);
  f.answer(() => { throw new Error("synthetic failure"); });
  const change = (action: string) => runTestCredential([action, "--db", f.path, "--principal", SENDER, "--machine", "fixture", "--session", "shared"]);
  change("grant");
  assert.equal(await f.upload(), 200);
  f.state.post = "lost";
  assert.equal(await f.queue(1), 201);
  await f.settles(1, "submitted");
  assert.deepEqual(f.asked, []);
  change("ungrant");
  assert.equal(await f.upload(), 403);
});

test("an uncertain message without access reads the session list with a growing delay", async t => {
  const dir = mkdtempSync(join(tmpdir(), "console-managed-reconcile-"));
  let lists = 0;
  const daemon = createServer((_req, res) => {
    lists++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data: { sessions: [session("shared")] } }));
  });
  const machine = { name: "fixture", url: (await listenOnLoopback(daemon)).base, token: "daemon-fixture" };
  t.after(async () => {
    daemon.closeAllConnections();
    await new Promise(resolve => daemon.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const principal = { id: SENDER, token: "sender-token", machines: ["fixture"], permissions: [] };
  const target = { principalId: SENDER, machine: "fixture", sessionId: "shared", incarnation: "shared-inc" };
  const reads = async (name: string, accessNeedsObservation: boolean) => {
    const store = new OutboxStore(join(dir, `${name}.sqlite`));
    store.admit(target, intent(1), "message", outboxCredentialGeneration(principal, machine), null);
    store.settle(store.claim(store.candidate(target)!, null, undefined, true)!, null);
    const offered: Array<string | undefined> = [];
    const dispatcher = new SharedOutboxDispatcher({ store, accessNeedsObservation: () => accessNeedsObservation,
      access: (_target, purpose, observedCreatedAt) => {
        if (purpose === "observe") return { machine, principal };
        offered.push(observedCreatedAt);
        return null;
      } });
    lists = 0;
    for (let round = 0; round < 40; round++) {
      await dispatcher.tick();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    dispatcher.stop(); store.close();
    return { lists, offered };
  };
  const ordinary = await reads("ordinary", false);
  const extension = await reads("extension", true);
  assert.ok(extension.offered.includes(CREATED), "the live creation time reaches the access check");
  assert.ok(!ordinary.offered.includes(CREATED));
  const added = extension.lists - ordinary.lists;
  assert.ok(added > 0 && added <= 6, `40 rounds added ${added} reads`);
});
