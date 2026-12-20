import type { SynthesisResult } from "./api.ts";

/** A wait that ends early when the signal aborts, so Stop and unmount settle a pending retry at once. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

// The upstream speech provider rate-limits on a per-minute window, so busy waits
// grow exponentially with jitter and stop inside a total budget long enough to
// cross one window. The fixed short waits this replaces all landed in the same
// window and the chunk failed as busy.
export const BUSY_BUDGET_MS = 30_000;
const BUSY_BASE_BACKOFF_MS = 500;
const BUSY_MAX_BACKOFF_MS = 8_000;

type BusySynthesisResult = Exclude<SynthesisResult, { pcm: DataView }>;

function isBusy(result: SynthesisResult): result is BusySynthesisResult {
  return !("pcm" in result) && result.code === "speech-provider-busy";
}

/** The jittered wait for one busy attempt, never past the remaining budget. */
function busyWaitMs(attempt: number, retryAfterMs: number | null, remainingMs: number, random: () => number): number {
  const backoff = Math.min(BUSY_BASE_BACKOFF_MS * 2 ** attempt, BUSY_MAX_BACKOFF_MS);
  // Equal jitter (half to full) keeps the waits growing without overshooting the backoff.
  const jittered = backoff * (0.5 + 0.5 * random());
  return Math.min(Math.max(jittered, retryAfterMs ?? 0), remainingMs);
}

/**
 * One synthesis request per busy answer, with growing jittered waits inside
 * BUSY_BUDGET_MS and an honest Retry-After waited out within that budget; the
 * first success or non-busy answer settles at once and an abort ends the run.
 */
export async function retryBusySynthesis(
  request: (signal: AbortSignal) => Promise<SynthesisResult>,
  signal: AbortSignal,
): Promise<SynthesisResult> {
  let deadline = 0;
  for (let attempt = 0; ; attempt++) {
    const result = await request(signal);
    if (signal.aborted || !isBusy(result)) return result;
    if (attempt === 0) deadline = Date.now() + BUSY_BUDGET_MS;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return result;
    await pause(busyWaitMs(attempt, result.retryAfterMs, remaining, Math.random), signal);
    if (signal.aborted) return result;
  }
}