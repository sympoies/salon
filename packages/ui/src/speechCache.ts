/** Synthesized chunks stay on this device for a day; the edge stores no audio. */
export const CHUNK_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const CHUNK_CACHE_MAX_BYTES = 64 * 1024 * 1024;

interface ChunkMeta {
  readonly key: string;
  readonly storedAt: number;
  readonly bytes: number;
}

export interface ChunkStore {
  getAudio(key: string): Promise<ArrayBuffer | undefined>;
  getMeta(key: string): Promise<ChunkMeta | undefined>;
  put(meta: ChunkMeta, audio: ArrayBuffer): Promise<void>;
  remove(key: string): Promise<void>;
  list(): Promise<readonly ChunkMeta[]>;
}

export const chunkCacheKey = (provider: string, voice: string, text: string) => `${provider}\n${voice}\n${text}`;

export interface ChunkCache {
  get(key: string): Promise<ArrayBuffer | undefined>;
  put(key: string, audio: ArrayBuffer): Promise<void>;
}

/** A cache over a store: entries expire after the TTL and the oldest go first once the size bound is passed. */
export function createChunkCache(store: ChunkStore, now: () => number = Date.now): ChunkCache {
  return {
    async get(key) {
      const meta = await store.getMeta(key);
      if (!meta) return undefined;
      if (now() - meta.storedAt >= CHUNK_CACHE_TTL_MS) {
        await store.remove(key);
        return undefined;
      }
      return store.getAudio(key);
    },
    async put(key, audio) {
      await store.put({ key, storedAt: now(), bytes: audio.byteLength }, audio);
      const entries = await store.list();
      const live: ChunkMeta[] = [];
      for (const entry of entries) {
        if (now() - entry.storedAt >= CHUNK_CACHE_TTL_MS) await store.remove(entry.key);
        else live.push(entry);
      }
      let total = live.reduce((sum, entry) => sum + entry.bytes, 0);
      for (const entry of live.sort((a, b) => a.storedAt - b.storedAt)) {
        if (total <= CHUNK_CACHE_MAX_BYTES) break;
        await store.remove(entry.key);
        total -= entry.bytes;
      }
    },
  };
}

const DB_NAME = "salon-read-aloud";
const request = <T,>(source: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  source.onsuccess = () => resolve(source.result);
  source.onerror = () => reject(source.error);
});
const done = (transaction: IDBTransaction) => new Promise<void>((resolve, reject) => {
  transaction.oncomplete = () => resolve();
  transaction.onerror = transaction.onabort = () => reject(transaction.error);
});

function openStore(): Promise<IDBDatabase> {
  const opening = indexedDB.open(DB_NAME, 1);
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore("audio");
    opening.result.createObjectStore("meta", { keyPath: "key" });
  };
  return request(opening);
}

/** The IndexedDB store, or undefined when the browser offers none; playback then simply skips the cache. */
export function indexedDbChunkStore(): ChunkStore | undefined {
  if (typeof indexedDB === "undefined") return undefined;
  const database = openStore();
  const run = async <T,>(mode: IDBTransactionMode, work: (audio: IDBObjectStore, meta: IDBObjectStore) => Promise<T> | T) => {
    const transaction = (await database).transaction(["audio", "meta"], mode);
    const finished = done(transaction);
    const result = await work(transaction.objectStore("audio"), transaction.objectStore("meta"));
    await finished;
    return result;
  };
  return {
    getAudio: key => run("readonly", audio => request<ArrayBuffer | undefined>(audio.get(key))),
    getMeta: key => run("readonly", (_audio, meta) => request<ChunkMeta | undefined>(meta.get(key))),
    put: (meta, audio) => run("readwrite", (store, metaStore) => {
      store.put(audio, meta.key);
      metaStore.put(meta);
    }),
    remove: key => run("readwrite", (audio, meta) => {
      audio.delete(key);
      meta.delete(key);
    }),
    list: () => run("readonly", (_audio, meta) => request<ChunkMeta[]>(meta.getAll())),
  };
}
