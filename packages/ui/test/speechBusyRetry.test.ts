import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import type { SynthesisResult } from "../src/api.ts";
import { BUSY_BUDGET_MS, retryBusySynthesis } from "../src/speechBusyRetry.ts";

// The upstream speech provider rate-limits on a per-minute window, so busy waits
// must grow and stay inside a budget that can cross one. These tests pin the
// wait schedule, the Retry-After handling, cancellation and the non-busy path.

const settle = () => new Promise(resolve => setImmediate(resolve));

const busy = (retryAfterMs: number | null = null): SynthesisResult =>
  ({ code: "speech-provider-busy", status: 429, retryAfterMs });

/** Always answers the same result and records each request's mocked-clock time. */
function always(requested: number[], answer: SynthesisResult) {
  return async (): Promise<SynthesisResult> => {
    requested.push(Date.now());
    return answer;
  };
}

const waitsBetween = (requested: number[]) => requested.slice(1).map((at, index) => at - requested[index]!);

/** Ticks the mocked clock until the retry run settles or the guard window passes. */
async function tickUntilSettled(t: TestContext, pending: Promise<unknown>, guardMs: number): Promise<boolean> {
  let settled = false;
  void pending.then(() => { settled = true; });
  // One millisecond per tick keeps the measured waits exact instead of rounding
  // them up to a coarse clock step. The first drain lets the run schedule its
  // initial wait before the clock moves, so no wait is measured a tick long.
  await settle();
  for (let elapsed = 0; elapsed < guardMs && !settled; elapsed += 1) {
    t.mock.timers.tick(1);
    await settle();
  }
  return settled;
}

test("busy retries wait with growing, jittered delays inside the budget", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(Math, "random", () => 0.5);
  const start = Date.now();
  const requested: number[] = [];
  const controller = new AbortController();
  const pending = retryBusySynthesis(always(requested, busy()), controller.signal);
  assert.equal(await tickUntilSettled(t, pending, 2 * BUSY_BUDGET_MS), true, "the budget ends the run");
  const result = await pending;
  assert.equal("pcm" in result, false);
  assert.equal(result.code, "speech-provider-busy");
  // Equal jitter (half to full) on a doubling 500ms backoff capped at 8s: the
  // waits grow to the cap, and the remaining budget clamps the final wait so
  // the run spends exactly the budget before it gives up.
  assert.deepEqual(waitsBetween(requested), [375, 750, 1500, 3000, 6000, 6000, 6000, 6000, 375]);
  assert.equal(requested.at(-1)!, start + BUSY_BUDGET_MS);
});

test("jitter keeps every busy wait inside its backoff band", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let draw = 0;
  t.mock.method(Math, "random", () => (draw++ % 2 === 0 ? 0 : 0.99));
  const requested: number[] = [];
  const controller = new AbortController();
  const pending = retryBusySynthesis(always(requested, busy()), controller.signal);
  assert.equal(await tickUntilSettled(t, pending, 2 * BUSY_BUDGET_MS), true, "the budget ends the run");
  await pending;
  const waits = waitsBetween(requested);
  assert.ok(waits.length > 5, `the run outlives the old fixed retry count (waits: ${waits.length})`);
  waits.forEach((wait, attempt) => {
    const backoff = Math.min(500 * 2 ** attempt, 8000);
    assert.ok(wait >= backoff / 2 && wait <= backoff,
      `wait ${attempt} (${wait}) is outside the jittered band [${backoff / 2}, ${backoff}]`);
  });
});

test("a Retry-After answer is waited out at least that long", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(Math, "random", () => 0.5);
  const requested: number[] = [];
  const controller = new AbortController();
  const pending = retryBusySynthesis(always(requested, busy(10_000)), controller.signal);
  assert.equal(await tickUntilSettled(t, pending, 2 * BUSY_BUDGET_MS), true);
  const result = await pending;
  assert.equal(result.code, "speech-provider-busy");
  // The jittered backoff never wins against a longer honest wait.
  assert.deepEqual(waitsBetween(requested), [10_000, 10_000, 10_000]);
});

test("a Retry-After longer than the budget is capped by it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(Math, "random", () => 0.5);
  const requested: number[] = [];
  const controller = new AbortController();
  const pending = retryBusySynthesis(always(requested, busy(120_000)), controller.signal);
  assert.equal(await tickUntilSettled(t, pending, 2 * BUSY_BUDGET_MS), true);
  const result = await pending;
  assert.equal(result.code, "speech-provider-busy");
  assert.deepEqual(waitsBetween(requested), [BUSY_BUDGET_MS]);
  assert.equal(requested.length, 2, "one wait and one refused retry, then the budget decides");
});

test("cancelling during a busy wait stops further requests", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(Math, "random", () => 0.5);
  const requested: number[] = [];
  const controller = new AbortController();
  const pending = retryBusySynthesis(always(requested, busy()), controller.signal);
  await settle();
  assert.equal(requested.length, 1);
  controller.abort();
  await settle();
  assert.equal(await pending.then(result => result.code), "speech-provider-busy");
  t.mock.timers.tick(2 * BUSY_BUDGET_MS);
  await settle();
  assert.equal(requested.length, 1, "no request follows the cancelled wait");
});

test("a non-busy answer and a success settle without waiting", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const controller = new AbortController();
  const refused: number[] = [];
  const refusal = retryBusySynthesis(always(refused, { code: "speech-provider-unavailable", status: 503, retryAfterMs: null }), controller.signal);
  await settle();
  assert.equal((await refusal).code, "speech-provider-unavailable");
  assert.equal(refused.length, 1, "a non-busy failure is never retried");
  const audio: number[] = [];
  const pcm = new DataView(new ArrayBuffer(4));
  const success = retryBusySynthesis(always(audio, { pcm }), controller.signal);
  await settle();
  const settled = await success;
  assert.ok("pcm" in settled && settled.pcm === pcm, "the success answer passes through unchanged");
  assert.equal(audio.length, 1, "a success is never retried");
});