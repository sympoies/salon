import type { DaemonResult } from "./upstream.ts";
import type { OutboxAttempt } from "./outboxStore.ts";
import { outboxReceipt } from "./sharedOutbox.ts";

/** Dedicated terminal code; never one that `OutboxStore.settle` requeues, so it can never cause a second submit. */
export const TEST_REFUSED_AFTER_DELIVERY = "test-refused-after-delivery";

export interface DeliveredSendRefusalSelector { readonly machine: string; readonly session_id: string }

/**
 * Test-only, off by default, reachable only through edge startup configuration.
 * After the provider really accepted one send to the selected session, report a
 * definite refusal instead so the shared outbox reconciliation path can be
 * exercised on a real deployment. Converts at most one attempt per process.
 */
export class DeliveredSendRefusal {
  readonly #selector: DeliveredSendRefusalSelector;
  #spent = false;
  constructor(selector: DeliveredSendRefusalSelector) { this.#selector = selector; }
  convert(result: DaemonResult, attempt: OutboxAttempt): DaemonResult {
    if (this.#spent || attempt.target.machine !== this.#selector.machine || attempt.target.sessionId !== this.#selector.session_id
      || outboxReceipt(result, attempt, false)?.outcome !== "submitted") return result;
    this.#spent = true;
    // Lets a tester tell a fired switch from one that never matched. Fixed text only: no names, ids or message text.
    console.warn(JSON.stringify({ code: TEST_REFUSED_AFTER_DELIVERY, count: 1 }));
    const receipt = { request_id: attempt.item.request_id, session_id: attempt.target.sessionId,
      session_incarnation: attempt.target.incarnation, outcome: "refused", code: TEST_REFUSED_AFTER_DELIVERY };
    // 422 has no special handling in the dispatcher, so the refusal reaches `settle` unchanged.
    return { status: 422, body: { ok: false, error: { code: TEST_REFUSED_AFTER_DELIVERY, details: { receipt } } } } as DaemonResult;
  }
}
