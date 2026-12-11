import { NormalizedSseDecoder } from "@agent-console/shared/sse";
import type { MachineConfig } from "./config.ts";

// Consumer of the daemon's per-conversation history change stream
// (agent-session history-change stream v1). The stream is only a wake-up
// signal: message content always comes from the messages GET.
export interface HistoryChangeControl {
  readonly signal: AbortSignal;
  /** The producer observed (or may have missed) a transcript change. */
  changed(): void;
  /** True while a connection has delivered its initial sync and is alive. */
  setHealthy(healthy: boolean): void;
}
export interface HistoryChangeOptions {
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly readIdleTimeoutMs?: number;
}

// Never retry faster than the conversation poll interval; a refused or
// flapping stream must not raise the per-conversation request rate.
const MIN_BACKOFF_MS = 3000;
const MAX_BACKOFF_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
// The producer sends a comment heartbeat every 15 s while idle.
const READ_IDLE_TIMEOUT_MS = 22_500;
const STABLE_CONNECTION_MS = 15_000;

interface HistoryChangeEvent { readonly type: "history-change"; readonly kind: "sync" | "changed" }

function decoderFor(id: string): NormalizedSseDecoder<HistoryChangeEvent> {
  return new NormalizedSseDecoder((value) => {
    const row = value as { schema_version?: unknown; history_id?: unknown; kind?: unknown } | null;
    if (row?.schema_version !== "agent-session.history-change.v1" || row.history_id !== id
      || (row.kind !== "sync" && row.kind !== "changed")) return null;
    return { type: "history-change", kind: row.kind };
  });
}

const defaultSleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) { resolve(); return; }
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
});

/** Follow one history identity until aborted or the provider reports 422 (unsupported). */
export async function followHistoryChanges(machine: Pick<MachineConfig, "url" | "token">, id: string,
  control: HistoryChangeControl, options: HistoryChangeOptions = {}): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const idleMs = options.readIdleTimeoutMs ?? READ_IDLE_TIMEOUT_MS;
  let backoff = MIN_BACKOFF_MS;
  while (!control.signal.aborted) {
    const started = Date.now();
    const connection = new AbortController();
    const signal = AbortSignal.any([control.signal, connection.signal]);
    let connected = false;
    try {
      const connectTimer = setTimeout(() => connection.abort(), CONNECT_TIMEOUT_MS);
      let response: Response;
      try {
        response = await fetchImpl(`${machine.url}/history/sessions/${encodeURIComponent(id)}/events/v1`, {
          method: "GET", headers: { accept: "text/event-stream", authorization: `Bearer ${machine.token}` },
          signal, redirect: "error",
        });
      } finally { clearTimeout(connectTimer); }
      if (response.status === 422) { await response.body?.cancel().catch(() => {}); return; }
      const sse = response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream");
      if (response.status !== 200 || !sse || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`history change stream status ${response.status}`);
      }
      const reader = response.body.getReader();
      const text = new TextDecoder();
      const decoder = decoderFor(id);
      try {
        for (;;) {
          const idle = setTimeout(() => connection.abort(), idleMs);
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try { chunk = await reader.read(); } finally { clearTimeout(idle); }
          if (chunk.done) break;
          for (const event of decoder.push(text.decode(chunk.value, { stream: true }))) {
            if (event.kind === "sync") { connected = true; control.setHealthy(true); }
            else if (!connected) continue;
            control.changed();
          }
        }
      } finally { reader.releaseLock(); }
    } catch {
      // Network failure, idle timeout or abort: reconnect below unless aborted.
    }
    if (connected) control.setHealthy(false);
    if (control.signal.aborted) return;
    if (connected && Date.now() - started >= STABLE_CONNECTION_MS) backoff = MIN_BACKOFF_MS;
    await sleep(backoff, control.signal);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
}
