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
      case "batch-recorded": this.batches.set(event.payload.request_id, event.payload.rows); break;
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

  /** Whether this request has learned that the destination lacks its copy of a message. */
  missesCopy(requestId: string, messageId: string): boolean {
    return [...this.effects.values()].some(({ opened, decided }) => decided?.reason === COPY_MISSING && opened.request_id === requestId
      && opened.target.kind === "mail" && opened.target.source_message_id === messageId);
  }

  /** Whether this handover holds one of the sessions, under any incarnation. */
  holds(sessions: readonly Identity[]): boolean {
    return this.pair !== undefined && [this.bound.predecessor.identity, this.bound.successor.identity].some(held => sessions.some(session =>
      held.machine === session.machine && held.session_id === session.session_id && held.session_created_at === session.session_created_at));
  }
}
