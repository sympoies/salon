import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readAloudFailureReason } from "../src/readAloudFailure.ts";
import { CHUNK_CACHE_MAX_BYTES, CHUNK_CACHE_TTL_MS, chunkCacheKey, createChunkCache, type ChunkStore } from "../src/speechCache.ts";

function memoryStore() {
  const entries = new Map<string, { meta: { key: string; storedAt: number; bytes: number }; audio: ArrayBuffer }>();
  const store: ChunkStore = {
    getAudio: async key => entries.get(key)?.audio,
    getMeta: async key => entries.get(key)?.meta,
    put: async (meta, audio) => { entries.set(meta.key, { meta, audio }); },
    remove: async key => { entries.delete(key); },
    list: async () => [...entries.values()].map(entry => entry.meta),
  };
  return { store, entries };
}

test("a cached chunk is returned until 24 hours pass, then it is deleted", async () => {
  const { store, entries } = memoryStore();
  let now = 1_000;
  const cache = createChunkCache(store, () => now);
  const key = chunkCacheKey("speech", "bright", "Hello.");
  await cache.put(key, new Uint8Array([1, 2]).buffer);
  now += CHUNK_CACHE_TTL_MS - 1;
  assert.deepEqual(new Uint8Array((await cache.get(key))!), new Uint8Array([1, 2]));
  now += 1;
  assert.equal(await cache.get(key), undefined);
  assert.equal(entries.size, 0, "the expired entry is removed");
});

test("the key separates voices and texts", () => {
  assert.notEqual(chunkCacheKey("speech", "bright", "Hello."), chunkCacheKey("speech", "calm", "Hello."));
  assert.notEqual(chunkCacheKey("speech", "bright", "Hello."), chunkCacheKey("speech", "bright", "Hello"));
});

test("writing past the size bound evicts the oldest entries and drops expired ones", async () => {
  const { store, entries } = memoryStore();
  let now = 0;
  const cache = createChunkCache(store, () => now);
  const big = new ArrayBuffer(CHUNK_CACHE_MAX_BYTES / 2);
  await cache.put("old", big);
  now += 10;
  await cache.put("middle", big);
  now += 10;
  await cache.put("new", big);
  assert.deepEqual([...entries.keys()].sort(), ["middle", "new"]);
  now += CHUNK_CACHE_TTL_MS;
  await cache.put("fresh", new ArrayBuffer(4));
  assert.deepEqual([...entries.keys()], ["fresh"]);
});

test("failure reasons name the cause instead of a generic message", () => {
  assert.equal(readAloudFailureReason("speech-provider-unavailable", 503), "The speech service is unavailable");
  assert.equal(readAloudFailureReason("invalid-provider-audio", 502), "The speech service returned unusable audio");
  assert.equal(readAloudFailureReason("speech-provider-busy", 429), "The speech service is busy, try again shortly");
  assert.equal(readAloudFailureReason(null, 502), "Read aloud failed (HTTP 502)");
  assert.equal(readAloudFailureReason(null, null), "Could not reach the speech service");
});
