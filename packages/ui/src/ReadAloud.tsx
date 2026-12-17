import { createContext, type ReactNode, useEffect, useRef, useState } from "react";
import type { SpeechProviderSummary, SpeechSynthesisCapabilities } from "@agent-console/shared/speech";
import { getSpeechProviders, synthesizeChunk } from "./api.ts";
import { recordDebugEvent } from "./debugLog.ts";
import { markdownToPlainText } from "./markdownPlainText.ts";
import { readAloudFailureReason } from "./readAloudFailure.ts";
import { chunkCacheKey, createChunkCache, indexedDbChunkStore, type ChunkCache } from "./speechCache.ts";
import { CHUNK_CHARS, FIRST_CHUNK_CHARS, splitSpeechText } from "./speechChunks.ts";
import { loadSpeechEngine } from "./speechEngine.ts";

type Provider = SpeechProviderSummary & { synthesis: SpeechSynthesisCapabilities };

export const SynthesisProviders = createContext<readonly Provider[]>([]);

// A cold native shell can fail the first discovery attempt while the connection settles.
// Bounded retries keep one transient failure from hiding the action for the whole session,
// and the terminal outcome is recorded so a hidden action always leaves a diagnosable trace.
const DISCOVERY_RETRIES = 3;
const DISCOVERY_BACKOFF_MS = 1000;

// The API layer's own discovery failures are fixed, safe messages; a transport
// rejection's text can carry the request endpoint, so anything else is logged
// as one fixed classification.
const DISCOVERY_API_FAILURES = new Set([
  "Speech providers are unavailable",
  "Speech providers returned an invalid response",
]);
function discoveryErrorText(err: unknown): string {
  return err instanceof Error && DISCOVERY_API_FAILURES.has(err.message) ? err.message : "transport_error";
}

export function ReadAloudProvider({ children }: { children: ReactNode }) {
  const [providers, setProviders] = useState<Provider[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function discover() {
      for (let attempt = 0; ; attempt++) {
        if (signal.aborted) return;
        try {
          const items = await getSpeechProviders(signal);
          // The response can settle just as the provider unmounts; a late result must not resurrect state.
          if (signal.aborted) return;
          const synthesis = items.filter((item): item is Provider => Boolean(item.synthesis));
          setProviders(synthesis);
          if (synthesis.length === 0) {
            // Name the reason the action is hidden: no synthesis service, not a discovery failure.
            recordDebugEvent({ source: "client", method: "GET", route: "/read-aloud/discovery",
              operation: "read_aloud_discovery", ok: true, attempt: attempt + 1, outcome: "no_synthesis_providers" });
          } else if (attempt > 0) {
            recordDebugEvent({ source: "client", method: "GET", route: "/read-aloud/discovery",
              operation: "read_aloud_discovery", ok: true, attempt: attempt + 1, outcome: "recovered" });
          }
          return;
        } catch (err) {
          if (signal.aborted) return;
          if (attempt >= DISCOVERY_RETRIES) {
            recordDebugEvent({ source: "client", method: "GET", route: "/read-aloud/discovery",
              operation: "read_aloud_discovery", ok: false, attempt: attempt + 1, outcome: "exhausted",
              error: discoveryErrorText(err) });
            return;
          }
          await pause(DISCOVERY_BACKOFF_MS * (attempt + 1), signal);
        }
      }
    }
    void discover();
    return () => controller.abort();
  }, []);
  return <SynthesisProviders.Provider value={providers}>{children}</SynthesisProviders.Provider>;
}

// Multiple conversation panes can be visible in the same window.
let stopActive: (() => void) | undefined;

const BUSY_RETRIES = 5;
const BUSY_BACKOFF_MS = 400;

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

let sharedCache: ChunkCache | undefined | null = null;
function chunkCache() {
  if (sharedCache === null) {
    const store = indexedDbChunkStore();
    sharedCache = store && createChunkCache(store);
  }
  return sharedCache;
}

/** One chunk's audio: from this device when cached, else from the edge (a busy answer is retried, not failed). */
async function loadChunk(provider: Provider, text: string, signal: AbortSignal): Promise<DataView | string> {
  const key = chunkCacheKey(provider.id, provider.synthesis.default_voice, text);
  const cache = chunkCache();
  const cached = await cache?.get(key).catch(() => undefined);
  if (cached) return new DataView(cached);
  for (let attempt = 0; ; attempt++) {
    const result = await synthesizeChunk(provider.id, text, signal);
    if (signal.aborted) return "";
    if ("pcm" in result) {
      void cache?.put(key, result.pcm.buffer as ArrayBuffer).catch(() => {});
      return result.pcm;
    }
    if (result.code !== "speech-provider-busy" || attempt >= BUSY_RETRIES) return readAloudFailureReason(result.code, result.status);
    await pause(BUSY_BACKOFF_MS * (attempt + 1), signal);
  }
}

export function ReadAloud({ providers, text, onKeep, clearSignal }: {
  providers: readonly Provider[];
  text: string;
  /** Reports whether the message's row must stay visible: while loading or playing, and while an error shows. */
  onKeep?: (keep: boolean) => void;
  /** Changing this clears a shown error (a dismiss action elsewhere); loading or playing is not affected. */
  clearSignal?: number;
}) {
  const [status, setStatus] = useState("");
  const stop = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stop.current?.(), []);

  async function play() {
    stopActive?.();
    const provider = providers.find(item => loadSpeechEngine(item.id)) ?? providers[0];
    if (!provider) return setStatus("No speech provider");
    const limit = provider.synthesis.max_text_length;
    const chunks = splitSpeechText(markdownToPlainText(text, "speech"), Math.min(FIRST_CHUNK_CHARS, limit), Math.min(CHUNK_CHARS, limit));
    if (!chunks.length) return setStatus("Nothing to read");

    const request = new AbortController();
    let context: AudioContext | undefined;
    function finish(message = "") {
      if (request.signal.aborted) return;
      request.abort();
      void context?.close();
      stopActive = stop.current = undefined;
      setStatus(message);
    }
    stopActive = stop.current = finish;
    setStatus("Loading…");
    try {
      // Resume within the click gesture, before waiting for the edge.
      context = new AudioContext();
      void context.resume();
      const audio = context;
      const playChunk = (pcm: DataView) => new Promise<void>(resolve => {
        const buffer = audio.createBuffer(1, pcm.byteLength / 2, 8000);
        const samples = buffer.getChannelData(0);
        for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(i * 2, true) / 32768;
        const source = audio.createBufferSource();
        source.buffer = buffer;
        source.connect(audio.destination);
        source.onended = () => resolve();
        request.signal.addEventListener("abort", () => resolve(), { once: true });
        source.start();
      });
      // A chunk that is fetched ahead and then cancelled by Stop rejects with nobody waiting for it.
      const fetchChunk = (text: string) => {
        const pending = loadChunk(provider, text, request.signal);
        pending.catch(() => {});
        return pending;
      };
      let next = fetchChunk(chunks[0]!);
      for (let index = 0; index < chunks.length; index++) {
        const pcm = await next;
        if (request.signal.aborted) return;
        if (typeof pcm === "string") return finish(pcm);
        // The next chunk is fetched while this one plays.
        if (index + 1 < chunks.length) next = fetchChunk(chunks[index + 1]!);
        setStatus("Playing");
        await playChunk(pcm);
        if (request.signal.aborted) return;
        if (index + 1 < chunks.length) setStatus("Loading…");
      }
      finish();
    } catch {
      finish("Read aloud failed");
    }
  }

  const active = status === "Playing" || status === "Loading…";
  // The message's button row stays reachable (with Stop, or the error) while this is loading, playing or failed.
  const keep = active || status !== "";
  useEffect(() => { onKeep?.(keep); }, [keep, onKeep]);
  useEffect(() => { if (clearSignal !== undefined && !stop.current) setStatus(""); }, [clearSignal]);
  return <div className="read-aloud">
    <button type="button" onClick={active ? () => stop.current?.() : play}>{active ? "Stop" : "Read aloud"}</button>
    <span role="status">{status}</span>
  </div>;
}
