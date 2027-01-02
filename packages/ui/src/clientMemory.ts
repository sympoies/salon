import type { DebugClientInfo } from "@agent-console/shared/api";
import type { ConversationReplyDrafts } from "./ConversationComposer.tsx";
import { exportedClientInfo, type ExportedClientInfo } from "./performanceSummary.ts";
import { defaultScheduler, type Scheduler } from "./scheduler.ts";

export const CLIENT_MEMORY_INTERVAL_MS = 300_000;
export const HOST_READ_TIMEOUT_MS = 10_000;
/** Readings kept after the first one. */
const LATER_SAMPLES_KEPT = 49;

/** A finite count, or `null` when the source is not loaded or its read failed. Zero is a measured zero. */
type Reading = number | null;

/** Supplied by a host application. `signal` aborts when the reading is no longer wanted. */
export type ReadProcessFootprintBytes = (signal: AbortSignal) => Reading | Promise<Reading>;

/** The values overlap and are not process memory, so nothing adds them up. */
export interface ClientMemorySample {
  readonly at: string;
  readonly app: ExportedClientInfo;
  readonly uptime_ms: Reading;
  readonly visibility: "visible" | "hidden" | null;
  readonly session_count: Reading;
  readonly mounted_pane_count: Reading;
  readonly retained_bytes: {
    readonly images: Reading;
    /** An estimate: the UTF-8 length of each row's JSON. */
    readonly messages: Reading;
    /** The same estimate, without the rows counted in `messages`. */
    readonly reply_checks: Reading;
    readonly audio: Reading;
  };
  readonly protected_items: {
    readonly drafts: Reading;
    readonly unresolved_replies: Reading;
    readonly taken_back_replies: Reading;
    readonly create_prompts: Reading;
    readonly recordings: Reading;
  };
  readonly host_process_bytes: Reading;
}

type Read = () => Reading;
type ReadRows = () => Iterable<readonly object[]> | null;

/** Each source only reads what the page already holds. */
export interface ClientMemorySources {
  readonly uptimeMs: Read;
  readonly visibility: () => string;
  readonly sessions: Read;
  readonly mountedPanes: Read;
  readonly images: Read;
  readonly audio: Read;
  /** The rows of each mounted conversation reader. */
  readonly messages: ReadRows;
  /** The older rows of each delivery check. */
  readonly replyChecks: ReadRows;
  readonly drafts: Read;
  readonly unresolvedReplies: Read;
  readonly takenBackReplies: Read;
  readonly createPrompts: Read;
  readonly recordings: Read;
}

export interface ClientMemoryRecorder {
  /** The first sample and the newest later ones, oldest first. The array changes only with its content. */
  snapshot(): readonly ClientMemorySample[];
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

const encoder = new TextEncoder();
const rowBytes = new WeakMap<object, number>();

/** Adds each measured row to `counted`, so no later call with the same set counts it again. */
function measureRows(held: Iterable<readonly object[]> | null, counted: Set<object>): Reading {
  if (!held) return null;
  let total = 0;
  for (const rows of held) for (const row of rows) {
    if (counted.has(row)) continue;
    counted.add(row);
    let size = rowBytes.get(row);
    if (size === undefined) {
      size = encoder.encode(JSON.stringify(row)).byteLength;
      rowBytes.set(row, size);
    }
    total += size;
  }
  return total;
}

/** Drafts with text or attachments. A map that several views share counts once. */
export function countReplyDrafts(maps: Iterable<ConversationReplyDrafts>): number {
  let count = 0;
  for (const drafts of new Set(maps)) for (const draft of drafts.values()) {
    if (draft.text || draft.attachments?.length) count += 1;
  }
  return count;
}

const valid = (value: unknown): Reading => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;

function attempt<T>(read: () => T): T | null {
  try { return read(); } catch { return null; }
}

/** Samples at once and then at every interval, until disposal. */
export function createClientMemoryRecorder({ app, sources, readProcessFootprintBytes, scheduler = defaultScheduler }: {
  readonly app: DebugClientInfo;
  readonly sources: ClientMemorySources;
  readonly readProcessFootprintBytes?: ReadProcessFootprintBytes;
  readonly scheduler?: Pick<Scheduler, "setTimeout" | "clearTimeout" | "setInterval" | "clearInterval">;
}): ClientMemoryRecorder {
  const client = exportedClientInfo(app);
  const listeners = new Set<() => void>();
  let samples: readonly ClientMemorySample[] = [];
  let cancelHostRead: (() => void) | null = null;

  const publish = (next: readonly ClientMemorySample[]) => {
    samples = next;
    for (const listener of listeners) listener();
  };

  const readPage = (): ClientMemorySample => {
    const count = (read: Read) => valid(attempt(read));
    const counted = new Set<object>();
    const rows = (read: ReadRows) => attempt(() => measureRows(read(), counted));
    const visibility = attempt(sources.visibility);
    return {
      at: new Date().toISOString(),
      app: client,
      uptime_ms: count(sources.uptimeMs),
      visibility: visibility === "visible" || visibility === "hidden" ? visibility : null,
      session_count: count(sources.sessions),
      mounted_pane_count: count(sources.mountedPanes),
      retained_bytes: {
        images: count(sources.images),
        messages: rows(sources.messages),
        reply_checks: rows(sources.replyChecks),
        audio: count(sources.audio),
      },
      protected_items: {
        drafts: count(sources.drafts),
        unresolved_replies: count(sources.unresolvedReplies),
        taken_back_replies: count(sources.takenBackReplies),
        create_prompts: count(sources.createPrompts),
        recordings: count(sources.recordings),
      },
      host_process_bytes: null,
    };
  };

  /** One read at a time: a host that ignores the signal gets no second call until it settles. */
  const readHost = async (sample: ClientMemorySample) => {
    if (!readProcessFootprintBytes || cancelHostRead) return;
    const controller = new AbortController();
    const timer = scheduler.setTimeout(() => controller.abort(), HOST_READ_TIMEOUT_MS);
    cancelHostRead = () => { scheduler.clearTimeout(timer); controller.abort(); };
    let value: Reading = null;
    try { value = valid(await readProcessFootprintBytes(controller.signal)); } catch { /* The reading stays unknown. */ }
    scheduler.clearTimeout(timer);
    cancelHostRead = null;
    if (value === null || controller.signal.aborted) return;
    publish(samples.map(current => current === sample ? { ...sample, host_process_bytes: value } : current));
  };

  const take = () => {
    const sample = readPage();
    publish(samples.length ? [samples[0]!, ...samples.slice(1).slice(-(LATER_SAMPLES_KEPT - 1)), sample] : [sample]);
    void readHost(sample);
  };

  take();
  const interval = scheduler.setInterval(take, CLIENT_MEMORY_INTERVAL_MS);

  return {
    snapshot: () => samples,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      scheduler.clearInterval(interval);
      cancelHostRead?.();
      listeners.clear();
      samples = [];
    },
  };
}
