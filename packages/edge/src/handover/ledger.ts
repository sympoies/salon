import type { DeletedClose, HandoverEvent, Identity } from "./events.ts";

export type Address = Pick<Identity, "machine" | "session_id" | "session_incarnation">;
export const sameAddress = (left: Address, right: Address): boolean =>
  left.machine === right.machine && left.session_id === right.session_id && left.session_incarnation === right.session_incarnation;
/** The same session, whatever its launch is. */
export const sameSession = (left: Identity, right: Identity): boolean =>
  left.machine === right.machine && left.session_id === right.session_id && left.session_created_at === right.session_created_at;

/**
 * Whether something happened in the lifetime of a session. Mail names a session without its creation time, so a session
 * that was created again under the same ID shows only by this. Mail has whole seconds, and the same second counts.
 */
export const sinceCreation = ({ session_created_at }: Identity, epoch: number): boolean => epoch >= Date.parse(session_created_at.replace(/\.\d+/, "")) / 1000;

// What the journal says about one handover, as the relay needs it to continue after any interruption.

type Payload<K extends HandoverEvent["kind"]> = HandoverEvent<K>["payload"];

/** How many effects one direction of a handover can hold on a daemon: 1,024 children, 256 mail rows and one pair. */
export const MAX_EFFECTS = 1281;

/** The reason of an abort because the destination lacks its copy of a message that was forwarded before. */
export const COPY_MISSING = "forwarded-copy-missing";

export type Endpoint = Payload<"endpoint-resumed">["endpoint"];
/** One start of an endpoint with its generation. */
export type Launch = Payload<"handover-bound">["successor"];
export type Direction = Payload<"effect-opened">["direction"];
/** The two sides of a request or an effect by their part in the handover. A rollback goes from the successor to the predecessor. */
export const endpointsOf = <T>({ direction, source, destination }: { readonly direction: Direction; readonly source: T; readonly destination: T }): Readonly<Record<Endpoint, T>> =>
  direction === "forward" ? { predecessor: source, successor: destination } : { predecessor: destination, successor: source };
export type Resume = Omit<Payload<"endpoint-resumed">, "endpoint" | "position">;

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
  /** Every recorded resume of each endpoint, oldest first. The last one always succeeded. */
  readonly resumes: Readonly<Record<Endpoint, Resume[]>> = { predecessor: [], successor: [] };
  readonly requests = new Map<string, Payload<"request-bound">>();
  readonly batches = new Map<string, Payload<"batch-recorded">["rows"]>();
  /** The requests whose source had messages that cannot move. */
  readonly #unresolved = new Set<string>();
  /** In the order in which they were opened. */
  readonly effects = new Map<string, Effect>();
  readonly #pairs = new Map<Direction, Effect>();
  /** The newest effect of each message. */
  readonly #mail = new Map<string, Effect>();
  #close: Effect | undefined;
  #ended = false;

  constructor(bound: Payload<"handover-bound">) { this.bound = bound; }

  apply(event: HandoverEvent): void {
    const effect = event.effect_id === null ? undefined : this.effects.get(event.effect_id);
    switch (event.kind) {
      case "endpoint-resumed": {
        const { endpoint, position: _position, ...resume } = event.payload;
        this.resumes[endpoint].push(resume);
        break;
      }
      case "request-bound": this.requests.set(event.payload.request_id, event.payload); break;
      case "batch-recorded":
        this.batches.set(event.payload.request_id, event.payload.rows);
        if (event.payload.unresolved) this.#unresolved.add(event.payload.request_id);
        break;
      case "effect-opened": {
        const opened: Effect = { id: event.effect_id!, opened: event.payload, reserved: null, decided: null, settled: new Map() };
        this.effects.set(opened.id, opened);
        if (event.payload.target.kind === "pair") this.#pairs.set(event.payload.direction, opened);
        if (event.payload.target.kind === "mail") this.#mail.set(event.payload.target.source_message_id, opened);
        if (event.payload.target.kind === "close") this.#close = opened;
        break;
      }
      case "effect-reserved": effect!.reserved = event.payload; break;
      case "effect-decided": effect!.decided = event.payload; break;
      case "effect-settled": effect!.settled.set(event.payload.machine, event.payload); break;
      case "handover-closed": this.#ended = true;
    }
  }

  /** The launches that new effects of one direction are for. */
  current(direction: Direction): { readonly source: Launch; readonly destination: Launch } {
    const predecessor = this.resumes.predecessor.at(-1)?.to ?? this.bound.predecessor, successor = this.resumes.successor.at(-1)?.to ?? this.bound.successor;
    return direction === "forward" ? { source: predecessor, destination: successor } : { source: successor, destination: predecessor };
  }

  /** Whether the two sessions of a request are the endpoints, under any launch. */
  joins(request: { readonly direction: Direction; readonly source: Identity; readonly destination: Identity }): boolean {
    const { predecessor, successor } = endpointsOf(request);
    return sameSession(this.bound.predecessor.identity, predecessor) && sameSession(this.bound.successor.identity, successor);
  }

  /** The position of a launch of an endpoint among those that ran since the handover was bound, or -1. */
  launchOf(endpoint: Endpoint, address: Address): number {
    return [this.bound[endpoint], ...this.resumes[endpoint].filter(resume => resume.outcome === "resumed").map(resume => resume.to)].findIndex(({ identity }) => sameAddress(identity, address));
  }

  /** The launches of the successor that took over its unread mail, one after the other, since it got a message. Null if it never ran so. */
  carriers(recipient: Address): readonly Identity[] | null {
    const holders = [this.bound.successor, ...this.resumes.successor.filter(({ outcome }) => outcome !== "failed-record-only").map(({ to }) => to)].map(({ identity }) => identity);
    const start = holders.findIndex(identity => sameAddress(identity, recipient));
    return start < 0 ? null : holders.slice(start + 1);
  }

  /** The effect that holds the two endpoints for one direction. An aborted one holds nothing. */
  pair(direction: Direction): Effect | undefined {
    const pair = this.#pairs.get(direction);
    return pair?.decided?.result === "abort" ? undefined : pair;
  }

  /** The effect that releases the two sessions. An aborted one releases nothing. */
  get closing(): Effect | undefined { return this.#close?.decided?.result === "abort" ? undefined : this.#close; }

  /** The release is decided. From then on, the handover only answers what the journal has. */
  get released(): boolean { return this.#ended || this.closing?.decided?.result === "commit"; }

  /** What the release after the deletion of the predecessor recorded, once it is decided. */
  get deletion(): { readonly requestId: string; readonly target: DeletedClose } | null {
    const opened = this.closing?.opened;
    return this.released && opened?.target.kind === "close" && opened.target.reason === "predecessor-deleted" ? { requestId: opened.request_id, target: opened.target } : null;
  }

  /** Every host has confirmed the release, so the two sessions are free. */
  get ended(): boolean { return this.#ended; }

  /** The newest effect of a message, from any request, because a message moves only once. */
  mail(messageId: string): Effect | undefined { return this.#mail.get(messageId); }

  /** Whether an effect of this handover has delivered this copy. */
  delivered(messageId: string): boolean {
    return [...this.effects.values()].some(({ settled }) => [...settled.values()].some(({ receipt }) => receipt?.message_id === messageId));
  }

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
    return batch !== undefined && (batch.length === 0 ? this.pair(this.requests.get(requestId)!.direction)?.decided?.result === "commit"
      : batch.some(row => this.mail(row.source_message_id)?.decided?.result === "commit"));
  }

  /** The hosts that hold an effect, in key order. A close also goes to every host of an earlier committed effect. */
  hosts(effect: Effect): string[] {
    const { opened } = effect;
    const { caller } = this.requests.get(opened.request_id)!;
    const sessions = [caller, opened.source.identity, opened.destination.identity, ...(opened.target.kind === "child" ? [opened.target.child] : [])];
    const machines = new Set(sessions.map(({ machine }) => machine));
    if (opened.target.kind === "close") for (const earlier of this.effects.values()) {
      if (earlier === effect) break;
      if (earlier.decided?.result === "commit") for (const machine of this.hosts(earlier)) machines.add(machine);
    }
    return [...machines].sort();
  }

  /** An effect is decided, and every host has confirmed that. */
  closed(effect: Effect): boolean { return this.hosts(effect).every(machine => effect.settled.has(machine)); }

  /** Every host of a committed effect has confirmed it. */
  done(effect: Effect | undefined): boolean {
    return effect?.decided?.result === "commit" && this.closed(effect);
  }

  /**
   * Children may move once the pair is held and one recorded batch left no unread message of its moment behind. After the
   * first rollback, both must be of the rollback.
   */
  get childrenMayMove(): boolean {
    const direction = this.pair("rollback") ? "rollback" : "forward";
    return this.done(this.pair(direction)) && [...this.batches].some(([request, rows]) => this.requests.get(request)!.direction === direction && !this.#unresolved.has(request) && rows.every(row => this.done(this.mail(row.source_message_id))));
  }

  /** The newest effect of a parent request. */
  childEffect(requestId: string): Effect | undefined {
    return [...this.effects.values()].findLast(({ opened }) => opened.request_id === requestId && opened.target.kind === "child");
  }

  /**
   * Each child that the forward direction moved, with the effect that has its highest revision. The revision is null while
   * the host of the child has not confirmed the move. A decided return stands, also before its host has confirmed it.
   */
  movedChildren(): { readonly id: string; readonly child: Identity; readonly revision: string | null; readonly returned: boolean }[] {
    const moved: { id: string; child: Identity; revision: string | null; returned: boolean }[] = [];
    for (const { id, opened: { direction, target }, decided, settled } of this.effects.values()) {
      if (target.kind !== "child" || decided?.result !== "commit") continue;
      const { child } = target;
      const earlier = moved.findIndex(entry => sameSession(entry.child, child));
      if (direction === "rollback") { moved[earlier]!.returned = true; continue; }
      const entry = { id, child, revision: settled.get(child.machine)?.lineage?.parent_revision ?? null, returned: false };
      // A child moves again only after someone else gave it back, so the later effect has the higher revision.
      if (earlier < 0) moved.push(entry); else moved[earlier] = entry;
    }
    return moved;
  }

  /** Whether this handover still holds one of the sessions, under any incarnation. */
  holds(sessions: readonly Identity[]): boolean {
    return !this.#ended && this.pair("forward") !== undefined && [this.bound.predecessor.identity, this.bound.successor.identity].some(held => sessions.some(session => sameSession(held, session)));
  }
}
