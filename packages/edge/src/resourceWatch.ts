import { normalizeConversationSnapshot, type ConversationSnapshot } from "@agent-console/shared/resources";
import { createHash } from "node:crypto";

// Keep only a digest. Callers select semantic fields before observation.
export function resourceFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value) ?? "null").digest("hex");
}
// A change signal source (the daemon history change stream) wakes the watch
// instead of waiting out the poll interval. While it reports healthy the poll
// stretches to a bounded reconcile; otherwise polling is exactly as before.
export interface ResourceWakeControl {
  readonly signal: AbortSignal;
  changed(): void;
  setHealthy(healthy: boolean): void;
}
const HEALTHY_RECONCILE_MS = 30_000;
// Per-conversation cap on signal-driven reads: a leading read after idle, then at
// most one trailing read per interval while changes continue.
const MIN_WAKE_GAP_MS = 1000;
export interface ResourceObservation { readonly changed: boolean; readonly revision: number; readonly available: boolean; readonly value?: ConversationSnapshot }
interface Watch {
  readonly listeners: Map<(event: ResourceObservation) => void, boolean>;
  readonly controller: AbortController;
  timer?: NodeJS.Timeout;
  timerDelay: number;
  healthy: boolean;
  running: boolean;
  dirty: boolean;
  lastStart: number;
  digest?: string;
  revision: number;
  latest?: ResourceObservation;
}

// One source read at a time, shared by equivalent subscriptions. A bounded
// conversation page is delivered with its observation, never cached for replay.
// Late subscribers reconcile through HTTP; last subscriber owns teardown.
export class ResourceWatchRegistry {
  readonly #watches = new Map<string, Watch>();
  readonly schedule: typeof setTimeout;
  readonly cancel: typeof clearTimeout;
  constructor(schedule: typeof setTimeout = setTimeout, cancel: typeof clearTimeout = clearTimeout) {
    this.schedule = schedule;
    this.cancel = cancel;
  }
  hasCapacity(keys: readonly string[]): boolean {
    return this.#watches.size + [...new Set(keys)].filter((key) => !this.#watches.has(key)).length <= 256;
  }
  subscribe(key: string, load: (signal: AbortSignal) => Promise<unknown>, delayMs: number,
    listener: (event: ResourceObservation) => void, includeConversation = false,
    follow?: (control: ResourceWakeControl) => void): () => void {
    let watch = this.#watches.get(key);
    if (!watch) {
      if (this.#watches.size >= 256) throw new Error("resource watch capacity reached");
      watch = { listeners: new Map(), controller: new AbortController(), revision: 0,
        timerDelay: 0, healthy: false, running: false, dirty: false, lastStart: -Infinity };
      this.#watches.set(key, watch);
      const captured = watch;
      const arm = (delay: number) => {
        if (captured.controller.signal.aborted) return;
        this.cancel(captured.timer);
        captured.timerDelay = delay;
        captured.timer = this.schedule(() => void run(), delay);
        captured.timer.unref();
      };
      const wakeDelay = () => Math.max(0, MIN_WAKE_GAP_MS - (performance.now() - captured.lastStart));
      const run = async () => {
        captured.running = true; captured.dirty = false; captured.lastStart = performance.now();
        let available = true;
        let changed = false;
        let snapshot: ConversationSnapshot | undefined;
        try {
          const value = await load(captured.controller.signal);
          const digest = resourceFingerprint(value);
          changed = digest !== captured.digest || captured.latest?.available === false;
          if (changed) {
            captured.digest = digest; captured.revision += 1;
            if ([...captured.listeners.values()].some(Boolean)) snapshot = normalizeConversationSnapshot(value);
          }
        } catch { available = false; }
        captured.running = false;
        if (captured.controller.signal.aborted) return;
        captured.latest = { available, changed, revision: captured.revision };
        const observation = { ...captured.latest, ...(available && changed && snapshot ? { value: snapshot } : {}) };
        for (const [notify, wantsSnapshot] of captured.listeners) notify(wantsSnapshot ? observation : captured.latest);
        arm(captured.dirty ? wakeDelay() : captured.healthy ? HEALTHY_RECONCILE_MS : delayMs);
      };
      follow?.({
        signal: captured.controller.signal,
        changed: () => {
          if (captured.controller.signal.aborted) return;
          if (captured.running) { captured.dirty = true; return; }
          arm(wakeDelay());
        },
        setHealthy: (healthy) => {
          captured.healthy = healthy;
          // Fall back to the poll interval without lengthening a pending wake.
          if (!healthy && !captured.running && captured.timerDelay > delayMs) arm(delayMs);
        },
      });
      // Let the initiating subscriber register before the first observation.
      void Promise.resolve().then(run);
    }
    const captured = watch;
    captured.listeners.set(listener, includeConversation);
    // A cached page could predate the new reader's initial HTTP result.
    if (captured.latest) listener({ ...captured.latest, changed: captured.latest.available });
    return () => {
      captured.listeners.delete(listener);
      if (captured.listeners.size !== 0) return;
      captured.controller.abort();
      this.cancel(captured.timer);
      if (this.#watches.get(key) === captured) this.#watches.delete(key);
    };
  }
  close(): void {
    for (const watch of this.#watches.values()) { watch.controller.abort(); this.cancel(watch.timer); }
    this.#watches.clear();
  }
}
