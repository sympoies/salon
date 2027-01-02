import type { HandoverEvent, Identity } from "./events.ts";

// What the journal says about one handover, as the relay needs it to continue after any interruption.

type Payload<K extends HandoverEvent["kind"]> = HandoverEvent<K>["payload"];

/** How many effects one direction of a handover can hold on a daemon: 1,024 children, 256 mail rows and one pair. */
export const MAX_EFFECTS = 1281;

/** The reason of an abort because the destination lacks its copy of a message that was forwarded before. */
export const COPY_MISSING = "forwarded-copy-missing";

export interface Effect {
  readonly id: string;
  readonly opened: Payload<"effect-opened">;
  reserved: Payload<"effect-reserved"> | null;
  decided: Payload<"effect-decided"> | null;
  readonly settled: Map<string, Payload<"effect-settled">>;
}

/** Changes only through `apply`, as the journal is replayed or appended. */
export class Ledger {
  readonly bound: Payload<"handover-bound">;
  readonly requests = new Map<string, Payload<"request-bound">>();
  readonly batches = new Map<string, Payload<"batch-recorded">["rows"]>();
  /** The requests whose source had messages that cannot move. */
  readonly #unresolved = new Set<string>();
  /** In the order in which they were opened. */
  readonly effects = new Map<string, Effect>();
  #pair: Effect | undefined;
  /** The newest effect of each message. */
  readonly #mail = new Map<string, Effect>();

  constructor(bound: Payload<"handover-bound">) { this.bound = bound; }

  apply(event: HandoverEvent): void {
    const effect = event.effect_id === null ? undefined : this.effects.get(event.effect_id);
    switch (event.kind) {
      case "request-bound": this.requests.set(event.payload.request_id, event.payload); break;
      case "batch-recorded":
        this.batches.set(event.payload.request_id, event.payload.rows);
        if (event.payload.unresolved) this.#unresolved.add(event.payload.request_id);
        break;
      case "effect-opened": {
        const opened: Effect = { id: event.effect_id!, opened: event.payload, reserved: null, decided: null, settled: new Map() };
        this.effects.set(opened.id, opened);
        if (event.payload.target.kind === "pair") this.#pair = opened;
        if (event.payload.target.kind === "mail") this.#mail.set(event.payload.target.source_message_id, opened);
        break;
      }
      case "effect-reserved": effect!.reserved = event.payload; break;
      case "effect-decided": effect!.decided = event.payload; break;
      case "effect-settled": effect!.settled.set(event.payload.machine, event.payload);
    }
  }

  /** The effect that holds the two endpoints. An aborted one holds nothing. */
  get pair(): Effect | undefined { return this.#pair?.decided?.result === "abort" ? undefined : this.#pair; }

  /** The newest effect of a message, from any request, because a message moves only once. */
  mail(messageId: string): Effect | undefined { return this.#mail.get(messageId); }

  /** Why the newest attempt of one request to move a message was given up. */
  abortReason(requestId: string, messageId: string): string | null {
    return [...this.effects.values()].findLast(({ opened }) => opened.request_id === requestId
      && opened.target.kind === "mail" && opened.target.source_message_id === messageId)?.decided?.reason ?? null;
  }

  /**
   * Whether a request has changed something or still can: one of its effects is not given up, or its batch has moved.
   * An empty batch has moved once the pair is held.
   */
  touched(requestId: string): boolean {
    if ([...this.effects.values()].some(({ opened, decided }) => opened.request_id === requestId && decided?.result !== "abort")) return true;
    const batch = this.batches.get(requestId);
    return batch !== undefined && (batch.length === 0 ? this.pair?.decided?.result === "commit"
      : batch.some(row => this.mail(row.source_message_id)?.decided?.result === "commit"));
  }

  /** The hosts that hold an effect, in key order. */
  hosts({ opened }: Effect): string[] {
    const { caller } = this.requests.get(opened.request_id)!;
    const sessions = [caller, opened.source.identity, opened.destination.identity, ...(opened.target.kind === "child" ? [opened.target.child] : [])];
    return [...new Set(sessions.map(({ machine }) => machine))].sort();
  }

  /** An effect is decided, and every host has confirmed that. */
  closed(effect: Effect): boolean { return effect.decided !== null && this.hosts(effect).every(machine => effect.settled.has(machine)); }

  /** Every host of a committed effect has confirmed it. */
  done(effect: Effect | undefined): boolean {
    return effect?.decided?.result === "commit" && this.closed(effect);
  }

  /** Children may move once the pair is held and one recorded batch left no unread message of its moment behind. */
  get childrenMayMove(): boolean {
    return this.done(this.pair) && [...this.batches].some(([request, rows]) => !this.#unresolved.has(request) && rows.every(row => this.done(this.mail(row.source_message_id))));
  }

  /** The newest effect of a parent request. */
  childEffect(requestId: string): Effect | undefined {
    return [...this.effects.values()].findLast(({ opened }) => opened.request_id === requestId && opened.target.kind === "child");
  }

  /** Whether this handover holds one of the sessions, under any incarnation. */
  holds(sessions: readonly Identity[]): boolean {
    return this.pair !== undefined && [this.bound.predecessor.identity, this.bound.successor.identity].some(held => sessions.some(session =>
      held.machine === session.machine && held.session_id === session.session_id && held.session_created_at === session.session_created_at));
  }
}
