import { envelope as parseEnvelope } from "../coordinationRelay.ts";
import type { HandoverContext } from "./admission.ts";
import { Unfinished, type Clock } from "./clock.ts";
import { HandoverError, type HandoverEvent, type Identity } from "./events.ts";
import { EvidenceUnavailable } from "./journal.ts";
import { COPY_MISSING, type Effect, type Ledger } from "./ledger.ts";
import { MissingCopy, missing, Refusal, RowRefusal } from "./refusal.ts";
import { verifyEndpoints } from "./transfer.ts";
import { callDaemon, type Step } from "./transport.ts";
import {
  encodeExact, parsePrepared, parseSettlement, parseTransferObservation, SCHEMA, type Delivery, type Observation, type Prepared, type Receipt, type Settlement, type TransferRequest,
} from "./wire.ts";

// One effect of an applied transfer, from its first call to its last confirmation. The journal has each step
// before a daemon hears of it. A missing answer is never read as an abort: the daemon is asked what it stored.

type Call = Pick<Step, "step" | "members" | "row">;

/** One effect with everything that its calls need. It is rebuilt from the journal after an interruption. */
export class TransferEffect {
  readonly id: string;
  readonly caller: Identity;
  readonly request: TransferRequest;
  readonly machines: readonly string[];
  readonly #ctx: HandoverContext;
  readonly #owner: string;
  readonly #clock: Clock;

  constructor(ctx: HandoverContext, clock: Clock, owner: string, id: string, caller: Identity, request: TransferRequest) {
    this.#ctx = ctx; this.#clock = clock; this.#owner = owner;
    this.id = id; this.caller = caller; this.request = request;
    this.machines = [...new Set([caller, request.source, request.destination].map(({ machine }) => machine))].sort();
  }

  static recorded(ctx: HandoverContext, clock: Clock, handoverId: string, ledger: Ledger, { id, opened }: Effect): TransferEffect {
    const { request_id, caller, direction, final } = ledger.requests.get(opened.request_id)!;
    return new TransferEffect(ctx, clock, ledger.bound.owner, id, caller, {
      schema_version: SCHEMA, handover_id: handoverId, request_id, direction, source: opened.source.identity, destination: opened.destination.identity, apply: true, final,
    });
  }

  async #call<T>(machine: string, call: Call, parse: (data: unknown) => T): Promise<T> {
    this.#clock.start();
    return await callDaemon(this.#ctx, { owner: this.#owner }, machine, { operation: "transfer", caller: this.caller, request: this.request, effectId: this.id, ...call }, parse);
  }

  #record(event: Omit<HandoverEvent, "handover_id" | "effect_id">): void {
    this.#ctx.authority.evidence.append({ ...event, handover_id: this.request.handover_id, effect_id: this.id } as HandoverEvent);
  }

  #recorded(): Effect { return this.#ctx.authority.evidence.ledger(this.request.handover_id)!.effects.get(this.id)!; }

  observe(machine: string): Promise<Observation> {
    return this.#call(machine, { step: "observe" }, data => parseTransferObservation(data, machine === this.request.source.machine, machine === this.request.destination.machine));
  }

  #inspect(machine: string): Promise<Settlement> { return this.#call(machine, { step: "inspect" }, parseSettlement); }

  /**
   * Asks one host to reserve. Any other answer leaves open what the host stored, so it is asked again. A host that
   * holds the reservation gets one more chance to attest it.
   */
  async #prepare(machine: string, members: Call["members"]): Promise<Prepared> {
    const { source, destination } = this.request;
    const row = this.#recorded().opened.target.kind === "mail";
    const ask = (): Promise<Prepared> => this.#call(machine, { step: "prepare", members, row },
      data => parsePrepared(data, machine === source.machine, machine === destination.machine, row));
    try { return await ask(); }
    catch (failure) {
      // Without an answer the refusal is not settled, so the caller learns which host did not answer.
      const { state } = await this.#inspect(machine).catch(error => { throw new Pending(error); });
      // Only the journal decides. A host that decided on its own contradicts it.
      if (state === "committed" || state === "aborted") throw new Pending(missing(machine, "missing-evidence"));
      if (state === "absent" || settledRefusal(failure)) throw failure;
      return await ask().catch(again => { throw settledRefusal(again) ? again : new Pending(again); });
    }
  }

  /**
   * Reserves the effect on every host and records the commit decision. `recheck` runs directly before that record.
   * A refusal that proves that nothing was decided becomes a recorded abort. An unclear answer stays open.
   */
  async prepare(recheck: () => void): Promise<void> {
    const { source, destination } = this.request;
    const { target } = this.#recorded().opened;
    try {
      const prepared = new Map<string, Prepared>();
      let delivery: Delivery | undefined;
      if (target.kind === "mail") {
        const first = await this.#prepare(source.machine, { source_message_id: target.source_message_id, source_revision: BigInt(target.source_revision) });
        prepared.set(source.machine, first);
        delivery = first.delivery;
        if (delivery) this.#verifyDelivery(delivery, target);
      }
      const rest = this.machines.filter(machine => !prepared.has(machine));
      const results = await Promise.allSettled(rest.map(machine => this.#prepare(machine,
        machine === destination.machine && delivery ? this.#forDestination(delivery) : undefined)));
      // An unclear host outweighs a clear refusal, because an abort needs no open question.
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
      const failure = failures.find(reason => reason instanceof Pending) ?? failures[0];
      if (failure) {
        const copyMissing = delivery?.alreadyForwarded && failures.length === 1 && failure instanceof Refusal
          && failure.machine === destination.machine && failure.cause === "missing-evidence";
        throw copyMissing ? new MissingCopy(destination.machine) : failure;
      }
      for (const [index, machine] of rest.entries()) prepared.set(machine, (results[index] as PromiseFulfilledResult<Prepared>).value);
      const reservations = this.machines.map(machine => prepared.get(machine)!);
      const { predecessor, successor } = verifyEndpoints(this.machines, reservations, this.caller, this.request);
      this.#verifyBound(predecessor.runtime_generation, successor.runtime_generation);
      recheck();
      this.#record({ kind: "effect-reserved", payload: {
        reservations: this.machines.map((machine, index) => ({ machine, lifecycle_enforced: null, runtimes: reservations[index]!.runtimes })),
        delivery: delivery ? this.#evidence(delivery) : null, parent_before: null,
      } });
      this.#decide("commit", null);
    } catch (failure) {
      if (failure instanceof Pending) throw failure.reason;
      // A lost admission or a changed placement also ends here. Without a provable journal nothing can be decided.
      if (!(failure instanceof HandoverError) || failure instanceof Unfinished || failure instanceof EvidenceUnavailable || this.#recorded().decided) throw failure;
      // These two are the result of the row, and the batch goes on. So every host has to confirm first.
      await this.abort(failure instanceof MissingCopy ? COPY_MISSING : failure.code, failure instanceof RowRefusal || failure instanceof MissingCopy);
      throw failure;
    }
  }

  /** Each restart raises the generation, also under the same identity. */
  #verifyBound(predecessor: string, successor: string): void {
    const { opened } = this.#recorded();
    if (opened.source.runtime_generation !== predecessor || opened.destination.runtime_generation !== successor) throw new Refusal("session-incarnation-conflict");
  }

  /** The copy must be made from exactly the selected row, for exactly this successor. */
  #verifyDelivery({ link }: Delivery, { source_message_id, source_revision }: { source_message_id: string; source_revision: string }): void {
    const { source, destination } = this.request;
    // The checks of the ordinary relay use numbers. A value beyond their exact range is refused there.
    const envelope = parseEnvelope(JSON.parse(encodeExact(link.envelope)), { collectedReply: link.kind === "reply", withoutBody: source.machine === destination.machine });
    const same = (left: object, right: Identity): boolean => "session_id" in left && "session_incarnation" in left && "machine" in left
      && left.machine === right.machine && left.session_id === right.session_id && left.session_incarnation === right.session_incarnation;
    const hop = (link.envelope as { forwarding?: { hops: { source_message_id: string; source_revision: bigint }[] } }).forwarding?.hops.at(-1);
    const proved = envelope?.schema_version === "agent-session.remote-transfer.v1" && same(envelope.from, source) && same(envelope.to, destination)
      && link.source_message_id === source_message_id && link.source_revision === source_revision
      && hop?.source_message_id === source_message_id && String(hop.source_revision) === source_revision
      && (link.kind !== "reply" || this.#forwardReceipt(link) !== undefined);
    if (!proved) throw missing(source.machine, "missing-evidence");
  }

  /** The receipt of the committed effect that delivered the message which this reply answers. */
  #forwardReceipt(link: Delivery["link"]): Receipt | undefined {
    if (link.kind !== "reply") return undefined;
    const forward = this.#ctx.authority.evidence.ledger(this.request.handover_id)!.effects.get(link.forward_effect_id);
    const receipt = forward?.settled.get(this.request.destination.machine)?.receipt;
    return forward?.decided?.result === "commit" && receipt?.message_id === link.reply_copy_id ? wireReceipt(receipt) : undefined;
  }

  #forDestination({ sent, link }: Delivery): object {
    const forward_receipt = this.#forwardReceipt(link);
    return { delivery: sent, ...(forward_receipt ? { forward_receipt } : {}) };
  }

  #evidence({ link, alreadyForwarded }: Delivery) {
    const envelope = link.envelope as { message_id: string; body_sha256: string; expires_at_epoch: bigint; forwarding: { original_message_id: string } };
    return {
      destination_message_id: envelope.message_id, original_message_id: envelope.forwarding.original_message_id, body_sha256: envelope.body_sha256,
      expires_at_epoch: Number(envelope.expires_at_epoch), kind: link.kind, already_forwarded: alreadyForwarded,
      forward_effect_id: link.kind === "reply" ? link.forward_effect_id : null, reply_copy_id: link.kind === "reply" ? link.reply_copy_id : null, carries: [],
    };
  }

  /** Another request can decide the same effect first. Its decision stands. */
  #decide(result: "commit" | "abort", reason: string | null): void {
    try { this.#ctx.authority.evidence.decide(this.request.handover_id, this.id, result, reason); }
    catch (error) { throw error instanceof HandoverError && error.code === "handover-decision-conflict" ? new Refusal("handover-reconcile-required") : error; }
  }

  /**
   * Gives up an undecided effect whose hosts no longer see what they saw before. Each host is asked first,
   * because an abort must not contradict one that has committed. It returns only when every host has confirmed.
   */
  async giveUp(reason: string): Promise<void> {
    const answers = await Promise.all(this.machines.map(machine => this.#inspect(machine)));
    const committed = answers.findIndex(({ state }) => state === "committed");
    if (committed >= 0) throw missing(this.machines[committed]!, "missing-evidence");
    this.#decide("abort", reason);
    await this.settle();
  }

  /** Every host has confirmed the recorded decision. */
  get confirmed(): boolean { return this.#recorded().settled.size === this.machines.length; }

  /**
   * Records an abort and tells every host. What a host does not confirm stays open and is sent again
   * later. With `confirmed` such a host is a failure, so nothing else may start.
   */
  async abort(reason: string, confirmed = false): Promise<void> {
    this.#decide("abort", reason);
    await this.settle().catch(failure => { if (confirmed) throw failure; });
  }

  /** Brings every host to the recorded decision. The destination stores the copy before the source gives up its row. */
  async settle(): Promise<void> {
    const { decided, settled, opened } = this.#recorded();
    const open = this.machines.filter(machine => !settled.has(machine));
    if (decided!.result === "abort" || opened.target.kind === "pair") {
      const results = await Promise.allSettled(open.map(machine => this.#settle(machine)));
      const failed = results.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
      return;
    }
    const { source, destination } = this.request;
    const order = [...new Set([destination.machine, source.machine, ...this.machines])];
    for (const machine of order) if (open.includes(machine)) await this.#settle(machine);
  }

  async #settle(machine: string): Promise<void> {
    const { decided, opened, settled } = this.#recorded();
    const { source, destination } = this.request;
    const commit = decided!.result === "commit";
    const row = opened.target.kind === "mail";
    const stored = settled.get(destination.machine)?.receipt;
    const members = commit && row && machine === source.machine && machine !== destination.machine ? { receipt: wireReceipt(stored!) } : undefined;
    const wanted = commit ? "committed" : "aborted";
    const send = (): Promise<Settlement> => this.#call(machine, { step: commit ? "commit" : "abort", members }, parseSettlement);
    let answer: Settlement;
    try {
      answer = await send();
      if (answer.state !== wanted) throw missing(machine, "missing-evidence");
    } catch (failure) {
      answer = await this.#inspect(machine);
      // The host still waits for the decision, or an abort has to exclude a prepare that is still under way.
      if (answer.state === "prepared" || (!commit && answer.state === "absent")) answer = await send();
      if (answer.state !== wanted) throw answer.state === "prepared" ? failure : missing(machine, "missing-evidence");
    }
    const receipt = commit && row && machine === destination.machine ? answer.receipt : undefined;
    if (commit && row && machine === destination.machine && !this.#ownReceipt(receipt)) throw missing(machine, "missing-evidence");
    this.#record({ kind: "effect-settled", payload: {
      machine, state: wanted, lineage: null,
      receipt: receipt ? { message_id: receipt.message_id, recipient: receipt.recipient, persisted_at_epoch: receipt.persisted_at_epoch, notification_suppressed: "notification_suppressed" in receipt } : null,
    } });
  }

  #ownReceipt(receipt: Receipt | undefined): boolean {
    const copy = this.#recorded().reserved?.delivery?.destination_message_id;
    const { machine, session_id, session_incarnation } = this.request.destination;
    return receipt !== undefined && receipt.message_id === copy && receipt.recipient.machine === machine
      && receipt.recipient.session_id === session_id && receipt.recipient.session_incarnation === session_incarnation;
  }
}

/** A question to a host is still open, so nothing may be decided. It carries the failure that the caller sees. */
class Pending extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) { super("handover-pending"); this.reason = reason; }
}

/** The host answered with a fixed refusal of its own state. Anything else can be a passing fault. */
const settledRefusal = (failure: unknown): boolean => failure instanceof RowRefusal || (failure instanceof Refusal && failure.cause === null);

export function wireReceipt({ message_id, recipient, persisted_at_epoch, notification_suppressed }: NonNullable<HandoverEvent<"effect-settled">["payload"]["receipt"]>): Receipt {
  return { schema_version: "agent-session.remote-delivery.v1", message_id, state: "delivered", recipient, persisted_at_epoch, ...(notification_suppressed ? { notification_suppressed } : {}) };
}
