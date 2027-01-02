import { envelope as parseEnvelope } from "../coordinationRelay.ts";
import type { HandoverContext } from "./admission.ts";
import { Unfinished, type Clock } from "./clock.ts";
import { HandoverError, type CloseReason, type HandoverEvent, type Identity } from "./events.ts";
import { EvidenceUnavailable } from "./journal.ts";
import { COPY_MISSING, endpointsOf, sameAddress, sinceCreation, type Address, type Effect, type Ledger } from "./ledger.ts";
import { MissingCopy, missing, Refusal, RowRefusal, stillOpen, unresolved } from "./refusal.ts";
import { verifyPolicy } from "./policy.ts";
import { verifyEndpoints } from "./transfer.ts";
import { callDaemon, type Step } from "./transport.ts";
import {
  encodeExact, parseParentAttestation, parsePrepared, parseSettlement, parseTransferObservation, SCHEMA, sameIdentity, wireRuntime,
  type ClientRequest, type Delivery, type Lineage, type Observation, type ParentAttestation, type ParentRequest, type Prepared, type Receipt, type Settlement,
} from "./wire.ts";

// One effect of an applied transfer or of a parent change, from its first call to its last confirmation. The journal has each step
// before a daemon hears of it. A missing answer is never read as an abort: the daemon is asked what it stored.

/** The checked members of an envelope, with their exact integers. */
interface SentEnvelope {
  readonly message_id: string; readonly body_sha256: string; readonly expires_at_epoch: bigint;
  readonly forwarding: { readonly original_message_id: string; readonly hops: readonly {
    readonly source_message_id: string; readonly source_revision: bigint; readonly forwarder: Address; readonly recipient: Address; readonly forwarded_at_epoch: bigint;
    readonly recipient_transfers?: readonly { readonly message_id: string; readonly from: Address; readonly to: Address; readonly controller: Address; readonly source_revision: bigint; readonly transferred_at_epoch: bigint }[];
  }[] };
}
type Call = Pick<Step, "step" | "members" | "row" | "copied">;

/** One effect with everything that its calls need. It is rebuilt from the journal after an interruption. */
export class RelayEffect {
  readonly id: string;
  readonly caller: Identity;
  readonly request: ClientRequest;
  readonly machines: readonly string[];
  readonly #ctx: HandoverContext;
  readonly #owner: string;
  readonly #clock: Clock;
  readonly #close: CloseReason | undefined;
  #lineage: Lineage | undefined;

  constructor(ctx: HandoverContext, clock: Clock, owner: string, id: string, caller: Identity, request: ClientRequest, close?: { readonly reason: CloseReason; readonly machines: readonly string[] }) {
    this.#ctx = ctx; this.#clock = clock; this.#owner = owner; this.#close = close?.reason;
    this.id = id; this.caller = caller; this.request = request;
    this.machines = close?.machines ?? [...new Set([caller, request.source, request.destination, ...("child" in request ? [request.child] : [])].map(({ machine }) => machine))].sort();
  }

  static recorded(ctx: HandoverContext, clock: Clock, handoverId: string, ledger: Ledger, effect: Effect): RelayEffect {
    const { id, opened } = effect;
    const { request_id, caller, direction, final } = ledger.requests.get(opened.request_id)!;
    const common = { schema_version: SCHEMA, handover_id: handoverId, request_id, direction, source: opened.source.identity, destination: opened.destination.identity } as const;
    const { target } = opened;
    return new RelayEffect(ctx, clock, ledger.bound.owner, id, caller, target.kind === "child"
      ? { ...common, child: target.child, runtime_generation: target.runtime_generation, if_revision: target.if_revision } : { ...common, apply: true, final },
      target.kind === "close" ? { reason: target.reason, machines: ledger.hosts(effect) } : undefined);
  }

  async #call<T>(machine: string, call: Call, parse: (data: unknown) => T): Promise<T> {
    this.#clock.start();
    return await callDaemon(this.#ctx, { owner: this.#owner }, machine, { operation: "child" in this.request ? "parent" : "transfer", caller: this.caller, request: this.request, effectId: this.id, close: this.#close, ...call }, parse);
  }

  #record(event: Omit<HandoverEvent, "handover_id" | "effect_id">): void {
    this.#ctx.authority.evidence.append({ ...event, handover_id: this.request.handover_id, effect_id: this.id } as HandoverEvent);
  }

  #recorded(): Effect { return this.#ctx.authority.evidence.ledger(this.request.handover_id)!.effects.get(this.id)!; }

  observe(machine: string): Promise<Observation> {
    return this.#call(machine, { step: "observe" }, data => parseTransferObservation(data, machine, this.request));
  }

  observeParent(machine: string): Promise<ParentAttestation> {
    return this.#call(machine, { step: "observe" }, data => parseParentAttestation(data, "observed", machine, this.request));
  }

  /** Asks a host about an effect that it can already hold, or tells it the decision. */
  #resolve(machine: string, step: "inspect" | "commit" | "abort", members?: Call["members"]): Promise<Settlement> {
    return this.#call(machine, { step, members }, parseSettlement).catch(failure => { throw unresolved(failure); });
  }

  #inspect(machine: string): Promise<Settlement> { return this.#resolve(machine, "inspect"); }

  /**
   * Asks one host to reserve. Any other answer leaves open what the host stored, so it is asked again. A host that
   * holds the reservation gets one more chance to attest it.
   */
  async #prepare(machine: string, members: Call["members"], copied = false): Promise<Prepared | ParentAttestation> {
    const row = this.#recorded().opened.target.kind === "mail";
    const ask = (): Promise<Prepared | ParentAttestation> => this.#call(machine, { step: "prepare", members, row, copied }, data => "child" in this.request
      ? parseParentAttestation(data, "prepared", machine, this.request)
      : parsePrepared(data, machine, this.request, row));
    try { return await ask(); }
    catch (failure) {
      // Without an answer the refusal is not settled, so the caller learns that the question is still open.
      const { state } = await this.#inspect(machine).catch(error => { throw new Pending(error); });
      // Only the journal decides. Another copy of the request can have recorded that in the meantime. A host that
      // decided on its own contradicts the journal.
      if (state === "committed" || state === "aborted") throw this.#recorded().decided ? new Refusal("handover-reconcile-required") : new Pending(missing(machine, "missing-evidence"));
      if (state === "absent" || settledRefusal(failure)) throw failure;
      return await ask().catch(again => { throw unanswered(again) ? new Pending(again) : again; });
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
      const prepared = new Map<string, Prepared | ParentAttestation>();
      let delivery: Delivery | undefined;
      if (target.kind === "mail") {
        const first = await this.#prepare(source.machine, { source_message_id: target.source_message_id, source_revision: BigInt(target.source_revision) }) as Prepared;
        prepared.set(source.machine, first);
        delivery = first.delivery;
        if (delivery) this.#verifyDelivery(delivery, target);
      }
      const reserve = async (): Promise<void> => {
        const rest = this.machines.filter(machine => !prepared.has(machine));
        const results = await Promise.allSettled(rest.map(machine => this.#prepare(machine,
          machine === destination.machine && delivery ? this.#forDestination(delivery) : undefined, machine === destination.machine && delivery?.alreadyForwarded)));
        // An unclear host outweighs a clear refusal, because an abort needs no open question. A missing copy is
        // only a result of the row when nothing else failed.
        const failures = results.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
        const failure = failures.find(reason => reason instanceof Pending) ?? failures.find(reason => !(reason instanceof MissingCopy)) ?? failures[0];
        if (failure) throw failure;
        for (const [index, machine] of rest.entries()) prepared.set(machine, (results[index] as PromiseFulfilledResult<Prepared | ParentAttestation>).value);
      };
      await reserve();
      if (target.kind === "child") await this.#repeat(() => { prepared.clear(); return reserve(); });
      const reservations = this.machines.map(machine => prepared.get(machine)!);
      const versions = verifyEndpoints(this.machines, reservations, this.caller, this.request, this.#ctx.authority.evidence.ledger(this.request.handover_id));
      // Only the release after the deletion goes without the predecessor, and that one needs the proof.
      if (versions.deleted !== (this.#close === "predecessor-deleted")) throw missing(source.machine, "missing-evidence");
      this.#verifyBound(versions.source.runtime_generation, versions.destination.runtime_generation);
      const policies = target.kind === "child" ? verifyPolicy(this.machines, reservations as ParentAttestation[], target.child.machine) : null;
      recheck();
      this.#record({ kind: "effect-reserved", payload: {
        reservations: this.machines.map((machine, index) => ({ machine, lifecycle_enforced: policies?.[index] ?? null, runtimes: reservations[index]!.runtimes })),
        delivery: delivery ? this.#evidence(delivery) : null, parent_before: target.kind === "child" ? source : null,
      } });
      this.#decide("commit", null);
    } catch (failure) {
      if (failure instanceof Pending) throw failure.reason;
      // A lost admission or a changed placement also ends here. Without a provable journal nothing can be decided.
      if (!(failure instanceof HandoverError) || failure instanceof Unfinished || failure instanceof EvidenceUnavailable || this.#recorded().decided) throw failure;
      // These two are the result of the row, and the batch goes on. So every host has to confirm first.
      // A child has no result for its key, so its next attempt must not meet this one.
      await this.abort(failure instanceof MissingCopy ? COPY_MISSING : failure.code, failure instanceof RowRefusal || failure instanceof MissingCopy || target.kind === "child");
      throw failure;
    }
  }

  /**
   * The host of a child cannot refuse after the decision. So every host checks everything once more directly before
   * it, and a round that took too long proves nothing.
   */
  async #repeat(reserve: () => Promise<void>): Promise<void> {
    let started: number;
    do {
      started = performance.now();
      await reserve();
    } while (performance.now() - started > this.#clock.limits.roundMs);
  }

  /** Each restart raises the generation, also under the same identity. */
  #verifyBound(source: string, destination: string): void {
    const { opened } = this.#recorded();
    for (const [{ identity, runtime_generation }, current] of [[opened.source, source], [opened.destination, destination]] as const) {
      if (runtime_generation !== current) throw new Refusal("session-incarnation-conflict", { machine: identity.machine });
    }
  }

  /** The copy must be made from exactly the selected row, for exactly this destination. */
  #verifyDelivery({ link }: Delivery, { source_message_id, source_revision }: { source_message_id: string; source_revision: string }): void {
    const { source, destination } = this.request;
    // The checks of the ordinary relay use numbers. A value beyond their exact range is refused there.
    const returned = link.kind === "return";
    // A copy that this handover delivered goes back with its whole way, never as a message of its own.
    const copied = this.request.direction === "rollback" && link.kind === "ordinary" && this.#ctx.authority.evidence.ledger(this.request.handover_id)!.delivered(source_message_id);
    const collectedReply = link.kind === "reply" || (returned && this.#forward(link)?.reserved?.delivery?.kind === "reply");
    const envelope = parseEnvelope(JSON.parse(encodeExact(link.envelope)), { collectedReply, returned, withoutBody: source.machine === destination.machine });
    const same = (left: object, right: Identity): boolean => "session_id" in left && sameAddress(left as Address, right);
    const hop = (link.envelope as { forwarding?: { hops: { source_message_id: string; source_revision: bigint }[] } }).forwarding?.hops.at(-1);
    const proved = !copied && envelope?.schema_version === "agent-session.remote-transfer.v1" && same(envelope.from, source) && same(envelope.to, destination)
      && link.source_message_id === source_message_id && link.source_revision === source_revision
      && (link.kind === "return" ? this.#provedReturn(link) : hop?.source_message_id === source_message_id && String(hop.source_revision) === source_revision)
      && (link.kind !== "reply" || this.#provedReply(link));
    if (!proved) throw returned || copied ? new Refusal("handover-rollback-forbidden", { machine: source.machine, failure: "return-invalid" }) : missing(source.machine, "missing-evidence");
  }

  /**
   * The successor wrote the reply to the predecessor itself, after it had received the copy, and the copy is not such a
   * reply. An earlier launch can have received the copy. Only a final pass collects replies. The envelope check proved
   * that the first hop starts at the original recipient and the last one at the source, so one hop has both.
   */
  #provedReply(link: Delivery["link"] & { readonly kind: "reply" }): boolean {
    const ledger = this.#ctx.authority.evidence.ledger(this.request.handover_id)!;
    const { original_sender, hops } = (link.envelope as { forwarding: { original_sender: Address; hops: unknown[] } }).forwarding;
    const receipt = this.#forwardReceipt(link);
    const holder = receipt ? ledger.launchOf("successor", receipt.recipient) : -1;
    return "final" in this.request && this.request.final && holder >= 0
      && ledger.effects.get(link.forward_effect_id)!.reserved?.delivery?.kind === "ordinary" && hops.length === 1
      && ledger.launchOf("successor", original_sender) >= holder;
  }

  /**
   * The copy is exactly the one that a forward effect delivered. Every launch of the successor since then has handed it
   * on, in order, and nothing else has. The way back is no hop, so its last hop is still the one of that effect. The
   * envelope check proved that each carry starts where the one before it ended, for the same message. Only a copy that
   * the journal has as already forwarded can have an older way, and for that part the word of the successor's host has
   * to do.
   */
  #provedReturn(link: Delivery["link"] & { readonly kind: "return" }): boolean {
    const { opened, reserved } = this.#forward(link) ?? {};
    const receipt = this.#forwardReceipt(link);
    const delivered = reserved?.delivery;
    if (!receipt || !delivered || opened?.target.kind !== "mail") return false;
    const { expires_at_epoch, body_sha256, forwarding } = link.envelope as unknown as SentEnvelope;
    const carriers = this.#ctx.authority.evidence.ledger(this.request.handover_id)!.carriers(receipt.recipient);
    if (!carriers) return false;
    const { source_message_id, source_revision } = opened.target, { identity } = opened.source;
    const { recipient, recipient_transfers: carries = [] } = forwarding.hops.at(-1)!;
    const older = delivered.already_forwarded ? Math.max(0, carries.length - carriers.length) : 0;
    const forwarded = delivered.already_forwarded
      ? forwarding.hops.some(hop => hop.source_message_id === source_message_id && hop.forwarder.machine === identity.machine
        && hop.forwarder.session_id === identity.session_id && sinceCreation(identity, Number(hop.forwarded_at_epoch)))
      : forwarding.hops.slice(-1).every(hop => hop.source_message_id === source_message_id && String(hop.source_revision) === source_revision && sameAddress(hop.forwarder, identity));
    return forwarded && forwarding.original_message_id === delivered.original_message_id && body_sha256 === delivered.body_sha256 && Number(expires_at_epoch) === delivered.expires_at_epoch
      && carries.length === older + carriers.length && sameAddress(carries[older - 1]?.to ?? recipient, receipt.recipient)
      && carries.slice(older).every(({ from, to, controller }, index) => sameAddress(to, carriers[index]!) && sameAddress(controller, from))
      && carries.slice(-1).every(({ message_id, source_revision: carried }) => message_id === receipt.message_id && carried < BigInt(link.source_revision));
  }

  /** The effect that a reply or a return names. Only one of the forward direction has a launch of the successor as its recipient. */
  #forward(link: Delivery["link"]): Effect | undefined {
    return link.kind === "ordinary" ? undefined : this.#ctx.authority.evidence.ledger(this.request.handover_id)!.effects.get(link.forward_effect_id);
  }

  /** The receipt of the committed effect that delivered the copy which goes back, or the message that a reply answers. */
  #forwardReceipt(link: Delivery["link"]): Receipt | undefined {
    const forward = this.#forward(link);
    const receipt = forward?.settled.get(forward.opened.destination.identity.machine)?.receipt;
    return forward?.decided?.result === "commit" && receipt?.message_id === (link.kind === "reply" ? link.reply_copy_id : link.source_message_id) ? wireReceipt(receipt) : undefined;
  }

  #forDestination({ sent, link }: Delivery): object {
    const forward_receipt = this.#forwardReceipt(link);
    return { delivery: sent, ...(forward_receipt ? { forward_receipt } : {}) };
  }

  #evidence({ link, alreadyForwarded }: Delivery) {
    const envelope = link.envelope as unknown as SentEnvelope;
    return {
      destination_message_id: envelope.message_id, original_message_id: envelope.forwarding.original_message_id, body_sha256: envelope.body_sha256,
      expires_at_epoch: Number(envelope.expires_at_epoch), kind: link.kind, already_forwarded: alreadyForwarded,
      forward_effect_id: link.kind === "ordinary" ? null : link.forward_effect_id, reply_copy_id: link.kind === "reply" ? link.reply_copy_id : null,
      carries: link.kind !== "return" ? [] : (envelope.forwarding.hops.at(-1)!.recipient_transfers ?? []).map(({ source_revision, transferred_at_epoch, ...carry }) =>
        ({ ...carry, source_revision: String(source_revision), transferred_at_epoch: Number(transferred_at_epoch) })),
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

  /**
   * Brings every host to the recorded decision. The destination stores the copy before the source gives up its row,
   * and the host of a child writes the new parent before the others end their reservations.
   */
  async settle(): Promise<void> {
    try { await this.#settleAll(); }
    catch (failure) {
      // A child that is not settled has no result yet, whatever its host says. Only the audit names the host.
      if (failure instanceof Refusal && "child" in this.request) throw stillOpen(failure);
      throw failure;
    }
  }

  async #settleAll(): Promise<void> {
    const { decided, settled, opened } = this.#recorded();
    const open = this.machines.filter(machine => !settled.has(machine));
    if (decided!.result === "abort" || opened.target.kind === "pair" || opened.target.kind === "close") {
      const results = await Promise.allSettled(open.map(machine => this.#settle(machine)));
      const failed = results.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
      return;
    }
    const { source, destination } = this.request;
    const order = [...new Set([...(opened.target.kind === "child" ? [opened.target.child.machine] : [destination.machine, source.machine]), ...this.machines])];
    for (const machine of order) if (open.includes(machine)) await this.#settle(machine);
  }

  async #settle(machine: string): Promise<void> {
    const { decided, opened, settled } = this.#recorded();
    const { source, destination } = this.request;
    const { predecessor, successor } = endpointsOf(this.request);
    const commit = decided!.result === "commit";
    const row = opened.target.kind === "mail";
    const writes = commit && opened.target.kind === "child" && machine === opened.target.child.machine;
    const stored = settled.get(destination.machine)?.receipt;
    const members = commit && row && machine === source.machine && machine !== destination.machine ? { receipt: wireReceipt(stored!) }
      : writes ? { runtimes: [predecessor, successor].map(identity => this.#attested(identity)) } : undefined;
    const wanted = commit ? "committed" : "aborted";
    const send = (): Promise<Settlement> => this.#resolve(machine, commit ? "commit" : "abort", members);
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
    const lineage = writes ? this.#verifyLineage(answer) : null;
    this.#record({ kind: "effect-settled", payload: {
      machine, state: wanted, lineage: lineage && { parent: lineage.parent, parent_revision: lineage.parent_revision },
      receipt: receipt ? { message_id: receipt.message_id, recipient: receipt.recipient, persisted_at_epoch: receipt.persisted_at_epoch, notification_suppressed: "notification_suppressed" in receipt } : null,
    } });
  }

  /** The runtime of an endpoint exactly as its own host attested it for this effect. */
  #attested(identity: Identity): object {
    const reservation = this.#recorded().reserved!.reservations.find(({ machine }) => machine === identity.machine)!;
    return wireRuntime(reservation.runtimes.find(runtime => sameIdentity(runtime.identity, identity))!);
  }

  /** The child must have exactly the destination as its parent, at the next revision. */
  #verifyLineage({ lineage }: Settlement): Lineage {
    const { child, if_revision } = this.request as ParentRequest;
    if (!lineage || !sameIdentity(lineage.parent, this.request.destination) || BigInt(lineage.parent_revision) !== BigInt(if_revision) + 1n) throw missing(child.machine, "missing-evidence");
    return this.#lineage = lineage;
  }

  /** The recorded change of a committed child effect. After an interruption its host is asked for it. */
  async lineage(): Promise<object> {
    const { child } = this.request as ParentRequest;
    return (this.#lineage ?? this.#verifyLineage(await this.#inspect(child.machine))).sent;
  }

  /** The receipt is of this copy at this destination. A copy that was forwarded before is not older than its session. */
  #ownReceipt(receipt: Receipt | undefined): boolean {
    const delivery = this.#recorded().reserved?.delivery;
    const { machine, session_id, session_incarnation } = this.request.destination;
    return receipt !== undefined && receipt.message_id === delivery?.destination_message_id && (!delivery.already_forwarded || sinceCreation(this.request.destination, receipt.persisted_at_epoch)) && receipt.recipient.machine === machine
      && receipt.recipient.session_id === session_id && receipt.recipient.session_incarnation === session_incarnation;
  }
}

/** A question to a host is still open, so nothing may be decided. It carries the failure that the caller sees. */
class Pending extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) { super("handover-pending"); this.reason = reason; }
}

/** The host answered with a fixed refusal of its own state. Anything else can be a passing fault. */
const settledRefusal = (failure: unknown): boolean => failure instanceof RowRefusal || failure instanceof MissingCopy || (failure instanceof Refusal && failure.cause === null);
const unanswered = (failure: unknown): boolean => !(failure instanceof RowRefusal || (failure instanceof Refusal && failure.cause !== "unreachable"));

export function wireReceipt({ message_id, recipient, persisted_at_epoch, notification_suppressed }: NonNullable<HandoverEvent<"effect-settled">["payload"]["receipt"]>): Receipt {
  return { schema_version: "agent-session.remote-delivery.v1", message_id, state: "delivered", recipient, persisted_at_epoch, ...(notification_suppressed ? { notification_suppressed } : {}) };
}
