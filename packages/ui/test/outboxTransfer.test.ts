import { strict as assert } from "node:assert";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { ConversationOutbox } from "../src/conversationOutbox.ts";
import { makeSession } from "./support/fixtures.ts";

async function seed(factory: IDBFactory, namespace: string, items: object[]) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("agent-console-conversation-outbox", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("queues", { keyPath: "key" }).createIndex("namespace", "namespace");
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("queues", "readwrite");
    tx.objectStore("queues").put({ key: JSON.stringify([namespace, "fixture", "session-a"]), namespace, machine: "fixture", session: "session-a", items });
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
  });
  db.close();
}

test("an interrupted local transfer retries the same ID and never dispatches", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const factory = new IDBFactory(), namespace = "fixture-namespace";
  const oldDb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB"), oldNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: factory });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name: string, _opts: unknown, callback: (lock: object) => unknown) => callback({}) } } });
  const session = makeSession({ machine: "fixture", id: "session-a", session_incarnation: "inc-a" });
  try {
    await seed(factory, namespace, [{ id: "intent-a", requestId: "intent-a", text: "Saved reply", incarnation: "inc-a", state: "queued", queuedAt: 1 }]);
    let store = new ConversationOutbox(namespace); await store.ready;
    await assert.rejects(store.transfer(session, async () => { throw new Error("interrupted"); }));
    assert.equal(store.items(session)[0]?.state, "transferring");
    assert.match(store.items(session)[0]?.error ?? "", /text is kept/i);
    const version = store.snapshot(); t.mock.timers.tick(5_000);
    assert.ok(store.snapshot() > version, "the retained transfer wakes for another attempt");
    store = new ConversationOutbox(namespace); await store.ready;
    const admitted: string[] = [];
    await store.transfer(session, async items => { admitted.push(...items.map(item => `${item.id}:${item.text}`)); });
    assert.deepEqual(admitted, ["intent-a:Saved reply"]);
    assert.equal(store.items(session).length, 0);
  } finally {
    oldDb ? Object.defineProperty(globalThis, "indexedDB", oldDb) : Reflect.deleteProperty(globalThis, "indexedDB");
    oldNavigator ? Object.defineProperty(globalThis, "navigator", oldNavigator) : Reflect.deleteProperty(globalThis, "navigator");
  }
});

test("historical attempts transfer as lookup-only in the original local order", async () => {
  const factory = new IDBFactory(), namespace = "fixture-namespace";
  const oldDb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB"), oldNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: factory });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name: string, _opts: unknown, callback: (lock: object) => unknown) => callback({}) } } });
  const session = makeSession({ machine: "fixture", id: "session-a", session_incarnation: "inc-a" });
  try {
    await seed(factory, namespace, [
      { id: "uncertain", requestId: "request-a", text: "Earlier attempt", incarnation: "inc-a", state: "dispatching", queuedAt: 1, attemptedAt: 2 },
      { id: "waiting", requestId: "waiting", text: "Later reply", incarnation: "inc-a", state: "queued", queuedAt: 3 },
    ]);
    const store = new ConversationOutbox(namespace); await store.ready;
    let transferred: readonly { id: string; text: string; request_id: string | null }[] = [];
    await store.transfer(session, async items => { transferred = items; });
    assert.deepEqual(transferred.map(item => [item.id, item.request_id]), [["uncertain", "request-a"], ["waiting", null]]);
    assert.equal(store.items(session).length, 0);
  } finally {
    oldDb ? Object.defineProperty(globalThis, "indexedDB", oldDb) : Reflect.deleteProperty(globalThis, "indexedDB");
    oldNavigator ? Object.defineProperty(globalThis, "navigator", oldNavigator) : Reflect.deleteProperty(globalThis, "navigator");
  }
});

test("a failed transfer lets the user dismiss one retained reply", async () => {
  const factory = new IDBFactory(), namespace = "failed-transfer";
  const oldDb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB"), oldNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: factory });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name: string, _opts: unknown, callback: (lock: object) => unknown) => callback({}) } } });
  const session = makeSession({ machine: "fixture", id: "session-a", session_incarnation: "inc-a" });
  try {
    await seed(factory, namespace, [
      { id: "first", requestId: "first", text: "First", incarnation: "inc-a", state: "queued", queuedAt: 1 },
      { id: "second", requestId: "second", text: "Second", incarnation: "inc-a", state: "queued", queuedAt: 2 },
    ]);
    const store = new ConversationOutbox(namespace); await store.ready;
    await assert.rejects(store.transfer(session, async () => { throw new Error("capacity"); }));
    assert.equal(store.canDismiss(store.items(session)[0]!, session), true);
    assert.equal(await store.dismiss(session, "first", "inc-a", []), true);
    assert.deepEqual(store.items(session).map(item => item.id), ["second"]);
  } finally {
    oldDb ? Object.defineProperty(globalThis, "indexedDB", oldDb) : Reflect.deleteProperty(globalThis, "indexedDB");
    oldNavigator ? Object.defineProperty(globalThis, "navigator", oldNavigator) : Reflect.deleteProperty(globalThis, "navigator");
  }
});

test("an empty local queue does not schedule transfer or wake the UI", async () => {
  const factory = new IDBFactory(), namespace = "empty-namespace";
  const oldDb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB"), oldNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: factory });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_name: string, _opts: unknown, callback: (lock: object) => unknown) => callback({}) } } });
  const session = makeSession({ machine: "fixture", id: "session-a", session_incarnation: "inc-a" });
  try {
    const store = new ConversationOutbox(namespace); await store.ready;
    const version = store.snapshot(); let transfers = 0;
    await store.transfer(session, async () => { transfers++; });
    await store.transfer(session, async () => { transfers++; });
    assert.equal(transfers, 0); assert.equal(store.snapshot(), version);
  } finally {
    oldDb ? Object.defineProperty(globalThis, "indexedDB", oldDb) : Reflect.deleteProperty(globalThis, "indexedDB");
    oldNavigator ? Object.defineProperty(globalThis, "navigator", oldNavigator) : Reflect.deleteProperty(globalThis, "navigator");
  }
});
