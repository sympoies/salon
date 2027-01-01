import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
const uiRequire = createRequire(new URL("../../packages/ui/package.json", import.meta.url));
const { IDBFactory } = uiRequire("fake-indexeddb");
const { Window } = uiRequire("happy-dom");
const { act, createElement } = uiRequire("react");
const { createRoot } = uiRequire("react-dom/client");
import type { ConversationReplyDrafts } from "../../packages/ui/src/ConversationComposer.tsx";
import { createEdgeServer } from "../../packages/edge/src/server.ts";
import { listenOnLoopback, loginCookie, makeEdgeConfig } from "../../packages/edge/test/support.ts";
import { makeSession } from "../../packages/ui/test/support/fixtures.ts";
import { createUiSsrHarness } from "../../packages/ui/test/support/ssr.ts";

async function stop(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function pause() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

/** Real edge HTTP, durable outbox, dispatcher, UI client and rendered rows. Only the provider endpoint is synthetic. */
async function conversation(t: TestContext, provider: "codex" | "claude" = "codex") {
  // Undo in reverse order, also when a later setup step fails.
  const cleanup: (() => unknown)[] = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const directory = mkdtempSync(join(tmpdir(), "salon-queued-actions-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const session = makeSession({ machine: "fixture", id: "session-a", agent: provider, session_incarnation: "inc-a",
    provider_resume: { provider, session_id: "provider-a" } });
  let status = "starting", compacting = false, gate: Promise<void> | undefined, staleView: Promise<void> | undefined;
  const posts: string[] = [];
  const daemon = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/sessions") return void response.end(JSON.stringify({ ok: true, data: { sessions: [{ ...session, status }] } }));
    if (request.url === "/sessions/session-a/prompt/v2" && request.method === "POST") {
      let raw = ""; for await (const chunk of request) raw += String(chunk);
      const body = JSON.parse(raw);
      posts.push(body.text);
      await gate;
      const receipt = { request_id: body.request_id, session_id: session.id, session_incarnation: session.session_incarnation,
        outcome: compacting ? "refused" : "submitted", code: compacting ? "claude-compaction-in-progress" : null };
      if (compacting) {
        response.writeHead(409);
        return void response.end(JSON.stringify({ ok: false, error: { code: receipt.code, details: { receipt } } }));
      }
      return void response.end(JSON.stringify({ ok: true, data: { receipt, submitted: true, session_incarnation: session.session_incarnation } }));
    }
    response.writeHead(404); response.end(JSON.stringify({ ok: false, error: { code: "not-found" } }));
  });
  const upstream = await listenOnLoopback(daemon);
  cleanup.push(() => stop(daemon));
  const edge = createEdgeServer(makeEdgeConfig({ openAccess: false, clientToken: "synthetic-client-token",
    accessDbPath: join(directory, "state.sqlite"), machines: [{ name: "fixture", url: upstream.base, token: "synthetic-provider-token" }] }),
    { outboxPollIntervalMs: 20 });
  const { base } = await listenOnLoopback(edge);
  cleanup.push(() => stop(edge));
  const cookie = await loginCookie(base, "synthetic-client-token");
  const nativeFetch = globalThis.fetch;
  const request = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const headers = new Headers(init?.headers); headers.set("cookie", cookie); headers.set("origin", base);
    return nativeFetch(new URL(String(input), base), { ...init, headers });
  };
  const window = new Window({ url: base });
  cleanup.push(() => window.happyDOM.close());
  const globals = { window, navigator: window.navigator, document: window.document, HTMLElement: window.HTMLElement,
    indexedDB: new IDBFactory(), IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      // The edge shares this global for its provider calls; only the view's own reads wait.
      if ((init?.method ?? "GET") === "GET" && String(input).startsWith("/api/")) await staleView;
      return request(input, init);
    } };
  const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  cleanup.push(() => { for (const [key, descriptor] of saved) descriptor ? Object.defineProperty(globalThis, key, descriptor) : Reflect.deleteProperty(globalThis, key); });
  const container = window.document.createElement("div"); window.document.body.append(container);
  const root = createRoot(container), ssr = createUiSsrHarness();
  cleanup.push(() => ssr.close(), () => act(async () => root.unmount()));
  const storage = await ssr.loadModule<typeof import("../../packages/ui/src/storage.ts")>("/src/storage.ts");
  storage.setPrincipalStorageNamespace("legacy");
  const module = await ssr.loadModule<typeof import("../../packages/ui/src/sharedOutboxClient.ts")>("/src/sharedOutboxClient.ts");
  const { SharedOutgoingReplies } = await ssr.loadModule<typeof import("../../packages/ui/src/SharedOutgoingReplies.tsx")>("/src/SharedOutgoingReplies.tsx");
  const client = module.sharedOutboxClient(), target = module.sharedOutboxTarget(session);
  cleanup.push(() => client.close());
  await client.ready;
  const drafts: ConversationReplyDrafts = new Map();
  await act(async () => root.render(createElement(SharedOutgoingReplies, { session, messages: [], replyDrafts: drafts })));
  const until = async (condition: () => boolean | Promise<boolean>, message: string) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      if (await condition()) return;
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    }
    assert.fail(message);
  };
  /** The durable server rows, read without touching the client under test. */
  const server = async (): Promise<{ text: string; state: string }[]> => {
    const response = await request(`/api/sessions/fixture/session-a/outbox?expected_session_incarnation=inc-a`,
      { headers: { "x-console-expected-principal": "legacy" } });
    return (await response.json()).data.items;
  };
  return {
    container, posts, server, until, client, session, draft: () => [...drafts.values()][0],
    text: () => container.textContent ?? "",
    bubbles: () => [...container.querySelectorAll(".history-outgoing-text")].map((node: { textContent: string }) => node.textContent),
    buttons: (label: string): { click(): void }[] => [...container.querySelectorAll("button")].filter((node: { textContent: string }) => node.textContent === label),
    status(value: string) { status = value; },
    compacting(value: boolean) { compacting = value; },
    /** Give the dispatcher several of its 20 ms rounds to send something it should not. */
    async rounds() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); }); },
    /** The view's reads wait until released, so it keeps showing its last snapshot. */
    holdView() { const { promise, resolve } = pause(); staleView = promise; return () => { staleView = undefined; resolve(); }; },
    holdProvider() { const { promise, resolve } = pause(); gate = promise; return () => { gate = undefined; resolve(); }; },
    async queue(text: string) {
      await act(async () => { await client.enqueue(session, text); await client.sync(target); await client.sync(target); });
      await until(() => client.state(target).snapshot.items.some(item => item.text === text), "the edge did not admit the reply");
    },
    running: () => client.state(target).snapshot.items.some(item => client.cancelRunning(target, item.id)),
    async sync() { await act(async () => { await client.sync(target); }); },
    async click(node: { click(): void } | undefined) { assert.ok(node); await act(async () => node.click()); },
  };
}

test("moving a waiting reply changes dispatch order without sending twice", { timeout: 60_000 }, async t => {
  const h = await conversation(t);
  for (const text of ["Alpha", "Beta", "Gamma"]) await h.queue(text);
  await h.click(h.buttons("Move up")[1]);
  await h.until(() => h.bubbles()[1] === "Gamma", "the conversation did not reflect the move");
  assert.deepEqual(h.bubbles(), ["Alpha", "Gamma", "Beta"]);
  assert.deepEqual(h.posts, []);
  h.status("running");
  await h.until(async () => (await h.server()).every(item => item.state === "submitted"), "dispatch did not finish");
  await h.rounds();
  assert.deepEqual(h.posts, ["Alpha", "Gamma", "Beta"]);
});

test("a cancelled reply is never sent after the session becomes available, and later replies continue", { timeout: 60_000 }, async t => {
  const h = await conversation(t);
  await h.queue("Cancelled synthetic request");
  await h.queue("Later synthetic request");
  assert.equal(h.buttons("Cancel").length, 2, "each queued reply can be cancelled");
  await h.click(h.buttons("Cancel")[0]);
  await h.until(() => h.bubbles().length === 1, "the cancelled reply stayed in the conversation");
  assert.deepEqual(h.bubbles(), ["Later synthetic request"]);
  assert.deepEqual((await h.server()).map(item => item.state), ["cancelled", "queued"]);
  assert.deepEqual(h.posts, []);
  h.status("running");
  await h.until(async () => (await h.server())[1]?.state === "submitted", "the later reply was not sent");
  await h.rounds();
  assert.deepEqual(h.posts, ["Later synthetic request"]);
  assert.equal((await h.server())[0]?.state, "cancelled");
});

for (const action of ["Cancel", "Edit"]) test(`a claim that wins the race refuses ${action}, sends once and shows the real state`, { timeout: 60_000 }, async t => {
  const h = await conversation(t);
  const release = h.holdProvider();
  t.after(release);
  await h.queue("Claimed synthetic request");
  const stale = h.buttons(action)[0];
  assert.ok(stale);
  const refreshView = h.holdView();
  t.after(refreshView);
  h.status("running");
  await h.until(() => h.posts.length === 1, "the edge did not claim the reply");
  assert.equal(h.buttons("Cancel").length, 1, "the view has not seen the claim yet");
  await h.click(stale);
  refreshView();
  await h.until(() => /already being sent/.test(h.text()), "the refused cancel was not explained");
  assert.deepEqual(h.bubbles(), ["Claimed synthetic request"]);
  assert.match(h.text(), /Sending…/);
  assert.equal(h.buttons("Cancel").length + h.buttons("Edit").length, 0);
  assert.equal(h.draft(), undefined, "a claimed reply never reaches the composer");
  assert.deepEqual(h.client.targets(h.session).flatMap(row => row.takenBack ?? []), []);
  release();
  await h.until(async () => (await h.server())[0]?.state === "submitted", "the claimed reply was not sent");
  await h.sync(); await h.rounds();
  assert.deepEqual(h.posts, ["Claimed synthetic request"]);
  assert.deepEqual(h.bubbles(), ["Claimed synthetic request"], "the text stays until the transcript has it");
});

test("an edited reply frees the queue, waits in the composer and is sent once at the end", { timeout: 60_000 }, async t => {
  const h = await conversation(t);
  await h.queue("Original synthetic request");
  await h.queue("Later synthetic request");
  await h.click(h.buttons("Edit")[0]);
  await h.until(() => h.draft()?.text === "Original synthetic request", "the text did not reach the composer");
  assert.deepEqual(h.bubbles(), ["Later synthetic request"]);
  h.status("running");
  await h.until(async () => (await h.server())[1]?.state === "submitted", "the edited reply blocked the later one");
  await h.rounds();
  assert.deepEqual(h.posts, ["Later synthetic request"], "nothing is sent while the user edits");
  await act(async () => { await h.client.enqueue(h.session, "Edited synthetic request", [], h.draft()!.takenBack); });
  await h.until(() => h.posts.length === 2, "the edited reply was not sent");
  await h.rounds();
  assert.deepEqual(h.posts, ["Later synthetic request", "Edited synthetic request"]);
  assert.deepEqual(h.client.takenBack(h.session), []);
});

for (const action of ["Cancel", "Edit"]) for (const ends of ["refused", "accepted"]) {
  test(`${action} while Claude compacts and an attempt is held follows the attempt that is ${ends}`, { timeout: 60_000 }, async t => {
    const h = await conversation(t, "claude");
    h.compacting(true); h.status("running");
    await h.queue("Waiting synthetic request");
    await h.until(async () => { await h.sync(); return /Waiting for Claude to finish compacting/.test(h.text()); }, "no compaction refusal");
    const release = h.holdProvider();
    t.after(release);
    await h.until(() => h.posts.length === 2, "the edge did not try again");
    await h.sync(); await h.queue("Later synthetic request");
    await h.click(h.buttons(action)[0]);
    await h.until(() => /requested\./.test(h.text()), "the request was not accepted");
    // Pressing Edit opens the composer itself if the result arrives before its own refresh ends.
    await h.until(() => !h.running(), "the press did not finish");
    assert.equal(h.draft(), undefined, "the attempt may still deliver the text");
    if (ends === "accepted") h.compacting(false);
    release();
    const state = ends === "accepted" ? "submitted" : "cancelled";
    await h.until(async () => { await h.sync(); return (await h.server())[0]?.state === state; }, `the reply did not end as ${state}`);
    h.compacting(false);
    await h.until(async () => (await h.server())[1]?.state === "submitted", "the later reply was not sent");
    await h.sync(); await h.rounds();
    assert.deepEqual(h.posts.filter(text => text !== "Later synthetic request"), Array(2).fill("Waiting synthetic request"), "no further attempt");
    if (ends === "accepted") assert.match(h.text(), /Too late to take this reply back/);
    else if (action === "Cancel") assert.deepEqual(h.bubbles(), ["Later synthetic request"]);
    else {
      assert.match(h.text(), /Taken back for editing\. It has not been sent\./);
      await h.click(h.buttons("Edit").at(-1));
      assert.equal(h.draft()?.text, "Waiting synthetic request");
    }
  });
}
