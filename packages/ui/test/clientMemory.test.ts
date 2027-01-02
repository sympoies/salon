import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { Window } from "happy-dom";
import {
  CLIENT_MEMORY_INTERVAL_MS, countReplyDrafts, createClientMemoryRecorder, HOST_READ_TIMEOUT_MS,
  type ClientMemorySources, type ReadProcessFootprintBytes,
} from "../src/clientMemory.ts";
import { ConversationImageCache } from "../src/conversationImageCache.ts";
import { ConversationOutbox, type QueuedReply } from "../src/conversationOutbox.ts";
import { SharedOutboxClient, sharedOutboxNamespace, type SharedClientTarget } from "../src/sharedOutboxClient.ts";
import { makeSession } from "./support/fixtures.ts";
import { seedLegacyOutbox } from "./support/legacyOutbox.ts";

const app = { version: "1.2.3", build_sha: "abc123", surface: "web" as const,
  url: "https://secret.example/private", server_url: "https://secret.example", user_agent: "private-device" };
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

function setup(t: TestContext, overrides: Partial<ClientMemorySources> = {}, readProcessFootprintBytes?: ReadProcessFootprintBytes) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
  const timers = new Set<unknown>();
  const started = <T>(handle: T) => { timers.add(handle); return handle; };
  const recorder = createClientMemoryRecorder({
    app,
    sources: {
      uptimeMs: () => Date.now() + 7, visibility: () => "visible", sessions: () => 0, mountedPanes: () => 0,
      images: () => 0, audio: () => 0, messages: () => [], replyChecks: () => [],
      drafts: () => 0, unresolvedReplies: () => 0, takenBackReplies: () => 0, createPrompts: () => 0, recordings: () => 0,
      ...overrides,
    },
    readProcessFootprintBytes,
    // defaultScheduler binds the real timers when it loads.
    scheduler: {
      setTimeout: (run, ms) => { const handle = started(setTimeout(() => { timers.delete(handle); run(); }, ms)); return handle; },
      clearTimeout: handle => { timers.delete(handle); clearTimeout(handle); },
      setInterval: (run, ms) => started(setInterval(run, ms)),
      clearInterval: handle => { timers.delete(handle); clearInterval(handle); },
    },
  });
  t.after(() => recorder.dispose());
  const ticks = (count: number) => { for (let i = 0; i < count; i++) t.mock.timers.tick(CLIENT_MEMORY_INTERVAL_MS); };
  return { recorder, ticks, timers, latest: () => recorder.snapshot().at(-1)! };
}

function imageCache(t: TestContext, maxCount?: number) {
  const window = new Window({ url: "http://localhost" }), previousWindow = globalThis.window;
  let requests = 0;
  Object.assign(globalThis, { window });
  t.mock.method(globalThis, "fetch", async () => { requests++; return new Response(new Uint8Array(4), { headers: { "content-type": "image/png" } }); });
  const cache = new ConversationImageCache(maxCount);
  t.after(() => { cache.clear(); globalThis.window = previousWindow; window.close(); });
  const target = (i: number) => ({ machine: "fixture", history: "history", image: `${"a".repeat(16)}.0.0.${String(i).padStart(32, "0")}` });
  const load = async (i: number) => {
    const handle = cache.watch(target(i), () => {});
    handle.setVisible(true); await flush();
    return handle;
  };
  return { cache, load, state: (i: number) => cache.peek(target(i)).state, requests: () => requests };
}

test("retained data is visible in the samples and the first reading outlives 49 later ones", async t => {
  const { cache, load } = imageCache(t, 100);
  const { recorder, ticks } = setup(t, { images: () => cache.residentBytes() });
  for (let i = 1; i <= 60; i++) {
    await load(i);
    ticks(1);
    if (i === 48) assert.equal(recorder.snapshot()[0]!.at, "1970-01-01T00:00:00.000Z", "the first sample is present after four hours");
  }
  const samples = recorder.snapshot();
  const expected = [0, ...Array.from({ length: 49 }, (_, i) => i + 12)];
  assert.deepEqual(samples.map(sample => Date.parse(sample.at) / CLIENT_MEMORY_INTERVAL_MS), expected);
  assert.deepEqual(samples.map(sample => sample.retained_bytes.images), expected.map(i => i * 4));
  assert.equal(samples.at(-1)!.uptime_ms, 60 * CLIENT_MEMORY_INTERVAL_MS + 7);
});

test("counting images reads each entry once and keeps the eviction order", async t => {
  const { cache, load, state, requests } = imageCache(t, 2);
  (await load(0)).setVisible(false);
  (await load(0)).setVisible(false);
  (await load(1)).setVisible(false);
  const { latest } = setup(t, { images: () => cache.residentBytes() });
  assert.equal(latest().retained_bytes.images, 8);
  assert.equal(requests(), 2, "a reading starts no request");
  (await load(2)).setVisible(false);
  assert.deepEqual([state(0), state(1), state(2)], ["loading", "ready", "ready"]);
});

test("each reading stands alone: measured zero stays zero and an unread source is unknown", t => {
  let visibility = "visible", panes = 2;
  const { ticks, latest } = setup(t, {
    visibility: () => visibility, mountedPanes: () => panes, sessions: () => null,
    audio: () => { throw new Error("synthetic failure"); }, messages: () => null, drafts: () => Number.NaN, recordings: () => 3,
  });
  assert.deepEqual(latest(), {
    at: "1970-01-01T00:00:00.000Z", app: { version: "1.2.3", build_sha: "abc123", surface: "web" },
    uptime_ms: 7, visibility: "visible", session_count: null, mounted_pane_count: 2,
    retained_bytes: { images: 0, messages: null, reply_checks: 0, audio: null },
    protected_items: { drafts: null, unresolved_replies: 0, taken_back_replies: 0, create_prompts: 0, recordings: 3 },
    host_process_bytes: null,
  });
  visibility = "hidden"; panes = 0; ticks(1);
  assert.equal(latest().visibility, "hidden");
  assert.equal(latest().mounted_pane_count, 0);
});

test("rows count as UTF-8 JSON once, and reply checks skip rows that messages already counted", t => {
  const shared = { id: "one", text: "héllo", tool_parts: [{ name: "synthetic" }] }, second = { id: "two", text: "b" };
  const older = { id: "three", text: "older" };
  let messages = [[shared, second], [shared]];
  const { ticks, latest } = setup(t, { messages: () => messages, replyChecks: () => [[second, older]] });
  assert.equal(latest().retained_bytes.messages, bytes(shared) + bytes(second));
  assert.equal(latest().retained_bytes.reply_checks, bytes(older));
  messages = [[shared]]; ticks(1);
  assert.equal(latest().retained_bytes.messages, bytes(shared));
  assert.equal(latest().retained_bytes.reply_checks, bytes(second) + bytes(older));
});

test("samples hold no content, identifier, credential or address", t => {
  const { recorder } = setup(t, { messages: () => [[{ id: "secret-session", text: "secret message", token: "secret-token" }]] });
  assert.doesNotMatch(JSON.stringify(recorder.snapshot()), /secret|private|https?:/);
});

for (const [name, read, expected] of [
  ["a value", () => 512, 512], ["a promise", async () => 0, 0], ["null", () => null, null],
  ["a throw", () => { throw new Error("synthetic failure"); }, null],
  ["a rejection", async () => { throw new Error("synthetic failure"); }, null],
  ["a negative number", () => -1, null], ["text", () => "512" as unknown as number, null],
] as const) test(`a host reader that gives ${name} reads as ${expected ?? "unknown"}`, async t => {
  const { recorder, ticks, latest } = setup(t, { images: () => 5 }, read);
  await flush();
  assert.equal(latest().host_process_bytes, expected);
  ticks(1); await flush();
  assert.deepEqual(recorder.snapshot().map(sample => [sample.retained_bytes.images, sample.host_process_bytes]), [[5, expected], [5, expected]]);
});

test("a host read that ignores its deadline is never doubled and cannot fill a later sample", async t => {
  const reads: { signal: AbortSignal; resolve: (value: number) => void }[] = [];
  const { recorder, ticks } = setup(t, {}, signal => new Promise<number>(resolve => { reads.push({ signal, resolve }); }));
  t.mock.timers.tick(HOST_READ_TIMEOUT_MS);
  assert.equal(reads[0]!.signal.aborted, true);
  ticks(3);
  assert.equal(reads.length, 1, "one read is outstanding at most");
  assert.equal(recorder.snapshot().length, 4, "page readings continue");
  reads[0]!.resolve(99); await flush();
  ticks(1);
  assert.equal(reads.length, 2, "a settled read allows the next one");
  reads[1]!.resolve(42); await flush();
  assert.deepEqual(recorder.snapshot().map(sample => sample.host_process_bytes), [null, null, null, null, 42]);
});

test("disposal stops the timers, the host read and the notifications, and drops the history", async t => {
  let resolve!: (value: number) => void, signal!: AbortSignal, readings = 0, notified = 0;
  const { recorder, ticks } = setup(t, { images: () => ++readings }, current => new Promise<number>(done => { signal = current; resolve = done; }));
  recorder.subscribe(() => { notified++; });
  ticks(1);
  assert.deepEqual([readings, notified], [2, 1]);
  recorder.dispose();
  assert.equal(signal.aborted, true);
  resolve(42); await flush(); ticks(3);
  assert.deepEqual([readings, notified], [2, 1]);
  assert.deepEqual(recorder.snapshot(), []);
});

test("disposal during a host read that ignores the signal leaves no timer", t => {
  const { recorder, timers } = setup(t, {}, () => new Promise<number>(() => {}));
  assert.equal(timers.size, 2, "the interval and the limit of the host read");
  recorder.dispose();
  assert.equal(timers.size, 0);
});

test("drafts with text or attachments count once per map in use", () => {
  const draft = (text: string, attachments: { path: string }[] = []) => ({ text, attachments, incarnation: undefined, error: "" });
  const drafts = new Map([["a", draft("text", [{ path: "one" }, { path: "two" }])], ["b", draft("", [{ path: "three" }])], ["c", draft("")]]);
  assert.equal(countReplyDrafts([drafts, drafts, new Map([["a", draft("other")]])]), 3);
});

const session = makeSession({ machine: "fixture", id: "counted", agent: "codex", session_incarnation: "inc-1" });

test("the shared outbox counts unresolved and taken-back replies over all its targets", async t => {
  const window = new Window({ url: "http://localhost" }), previous = globalThis.window;
  Object.assign(globalThis, { window });
  t.after(() => { globalThis.window = previous; window.close(); });
  const factory = new IDBFactory(), namespace = sharedOutboxNamespace();
  const item = (id: string, state: string) => ({ id, text: id, session_incarnation: "inc-1", state, revision: 1, created_at: 1, updated_at: 1,
    request_id: null, receipt: null, edit_hold: null, error_code: null });
  const copy = (id: string, status: string) => ({ id, text: id, attachments: [], revision: 1, status });
  const row = (id: string, rest: object) => ({ key: JSON.stringify([namespace, "fixture", id, "inc-1"]), namespace,
    target: { machine: "fixture", id, incarnation: "inc-1" }, admissions: [], localIntentIds: [], ...rest }) as unknown as SharedClientTarget;
  const open = factory.open("agent-console-shared-admissions", 1);
  await new Promise<void>((resolve, reject) => {
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore("targets", { keyPath: "key" });
      store.createIndex("namespace", "namespace");
      store.put(row("one", { localIntentIds: ["q", "u", "done"], takenBack: [copy("q2", "pending"), copy("r", "ready")],
        snapshot: { revision: 1, items: [item("q", "queued"), item("u", "unknown"), item("done", "submitted"), item("other-device", "queued")], compose_holds: [] } }));
      store.put(row("two", { admissions: [{ id: "new", text: "new", created_at: 1, attempted: false }],
        snapshot: { revision: 0, items: [], compose_holds: [] }, takenBack: [copy("s", "unconfirmed")] }));
    };
    open.onsuccess = () => { open.result.close(); resolve(); }; open.onerror = () => reject(open.error);
  });
  const client = new SharedOutboxClient(namespace, factory);
  assert.deepEqual([client.unresolvedCount(), client.takenBackCount()], [null, null], "unknown until the store is read");
  await client.ready;
  assert.deepEqual([client.unresolvedCount(), client.takenBackCount()], [3, 3]);
  const empty = new SharedOutboxClient(namespace, new IDBFactory()); await empty.ready;
  assert.deepEqual([empty.unresolvedCount(), empty.takenBackCount()], [0, 0]);
  const failed = new SharedOutboxClient(namespace, { open() { throw new Error("synthetic failure"); } } as unknown as IDBFactory);
  await failed.ready;
  assert.deepEqual([failed.unresolvedCount(), failed.takenBackCount()], [null, null]);
});

test("the conversation outbox counts every reply that is not delivered", async t => {
  const previous = globalThis.indexedDB;
  t.after(() => { globalThis.indexedDB = previous; });
  globalThis.indexedDB = new IDBFactory();
  const store = new ConversationOutbox("fixture");
  assert.equal(store.unresolvedCount(), null, "unknown until the store is read");
  await store.ready;
  assert.equal(store.unresolvedCount(), 0);
  const reply = (id: string, state: QueuedReply["state"]): QueuedReply => ({ id, text: id, incarnation: "inc-1", requestId: id, state });
  await seedLegacyOutbox(store, session, reply("refused", "refused"));
  await seedLegacyOutbox(store, { ...session, id: "delivered" }, reply("delivered", "delivered"));
  await seedLegacyOutbox(store, { ...session, id: "unknown" }, reply("unknown", "unknown"));
  assert.equal(store.unresolvedCount(), 2);
});
