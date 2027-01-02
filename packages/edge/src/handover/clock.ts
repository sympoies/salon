import { HandoverError } from "./events.ts";

/** An admitted operation that may already have effects ran out of time. The same request continues it. */
export class Unfinished extends HandoverError {
  constructor() { super("handover-in-progress"); }
}

export interface Limits {
  /** One call to one daemon. */
  readonly callMs: number;
  /** After this much work no further call starts. The last call then still ends before the caller stops waiting. */
  readonly workMs: number;
  /** All hosts must repeat their reservation of a child within this time, directly before the decision. */
  readonly roundMs: number;
}
export const LIMITS: Limits = { callMs: 15_000, workMs: 100_000, roundMs: 15_000 };

/** The time of one client request, from its arrival. */
export class Clock {
  readonly limits: Limits;
  readonly #started = performance.now();
  constructor(limits: Limits) { this.limits = limits; }
  /** No further step may start. */
  get over(): boolean { return performance.now() - this.#started >= this.limits.workMs; }
  /** Called before each daemon call. */
  start(): void { if (this.over) throw new Unfinished(); }
}
