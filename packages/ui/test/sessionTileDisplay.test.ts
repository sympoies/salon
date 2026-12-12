import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  clearSessionTileDisplay, loadSessionTileDisplays, saveSessionTileDisplay, SESSION_TILE_DISPLAY_STORAGE_KEY,
} from "../src/sessionTileDisplay.ts";
import { setPrincipalStorageNamespace } from "../src/storage.ts";

function storage() {
  const values = new Map<string, string>();
  return { values, getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); } };
}

test("tile displays load empty from missing, invalid or unknown stored values", () => {
  const store = storage();
  assert.equal(loadSessionTileDisplays(store).size, 0);
  store.values.set(SESSION_TILE_DISPLAY_STORAGE_KEY, "{not json");
  assert.equal(loadSessionTileDisplays(store).size, 0);
  store.values.set(SESSION_TILE_DISPLAY_STORAGE_KEY, JSON.stringify({ "a/1": "terminal", "a/2": "panel", "a/3": 4, "a/4": "conversation" }));
  assert.deepEqual([...loadSessionTileDisplays(store)], [["a/1", "terminal"], ["a/4", "conversation"]]);
  store.values.set(SESSION_TILE_DISPLAY_STORAGE_KEY, JSON.stringify(["terminal"]));
  assert.equal(loadSessionTileDisplays(store).size, 0);
});

test("a saved tile display round-trips and clearing removes only its session", () => {
  const store = storage();
  assert.deepEqual([...saveSessionTileDisplay("a/1", "conversation", store)!], [["a/1", "conversation"]]);
  saveSessionTileDisplay("a/2", "terminal", store);
  assert.deepEqual([...loadSessionTileDisplays(store)], [["a/1", "conversation"], ["a/2", "terminal"]]);
  assert.deepEqual([...clearSessionTileDisplay("a/1", store)!], [["a/2", "terminal"]]);
  assert.deepEqual([...loadSessionTileDisplays(store)], [["a/2", "terminal"]]);
});

test("tile displays stay isolated in each principal namespace", () => {
  const store = storage();
  try {
    setPrincipalStorageNamespace("viewer-one");
    saveSessionTileDisplay("a/1", "conversation", store);
    setPrincipalStorageNamespace("viewer-two");
    assert.equal(loadSessionTileDisplays(store).size, 0);
    setPrincipalStorageNamespace("viewer-one");
    assert.equal(loadSessionTileDisplays(store).get("a/1"), "conversation");
  } finally { setPrincipalStorageNamespace(null); }
});

test("the stored map keeps the newest 200 sessions and a write moves its key to the end", () => {
  const store = storage();
  for (let index = 0; index < 201; index += 1) saveSessionTileDisplay(`a/${index}`, "terminal", store);
  const loaded = loadSessionTileDisplays(store);
  assert.equal(loaded.size, 200);
  assert.equal(loaded.has("a/0"), false);
  assert.equal(loaded.has("a/200"), true);
  saveSessionTileDisplay("a/1", "conversation", store);
  const rewritten = [...loadSessionTileDisplays(store)];
  assert.deepEqual(rewritten.at(-1), ["a/1", "conversation"]);
  assert.equal(rewritten.length, 200);
});

test("unavailable storage reports a failed save", () => {
  const store = { getItem() { throw new Error("unavailable"); }, setItem() { throw new Error("unavailable"); } };
  assert.equal(loadSessionTileDisplays(store).size, 0);
  assert.equal(saveSessionTileDisplay("a/1", "conversation", store), null);
});
