import type { AccessStore } from "../accessStore.ts";
import type { EdgeConfig, PrincipalConfig } from "../config.ts";
import type { HandoverAudit } from "./audit.ts";
import type { Limits } from "./clock.ts";
import type { HandoverAuthority } from "./authority.ts";
import type { Identity } from "./events.ts";
import { Refusal } from "./refusal.ts";
import { sameIdentity, type ClientRequest } from "./wire.ts";

/** What a recorded effect needs to reach its hosts. It has no ownership records, so nothing can be admitted with it. */
export interface EffectContext {
  readonly config: EdgeConfig;
  readonly authority: Pick<HandoverAuthority, "evidence">;
  readonly limits: Limits;
}

export interface HandoverContext extends EffectContext {
  readonly store: AccessStore;
  readonly authority: HandoverAuthority;
  /** The configured key that names this relay in its own failures. */
  readonly authorityKey: string;
  readonly audit: HandoverAudit;
  readonly disabledMachines: (principal: PrincipalConfig) => ReadonlySet<string>;
}

export interface Admission {
  readonly owner: string;
  /** The hosts that this operation needs, in key order. No other host gets a call. */
  readonly machines: readonly string[];
  /** Every machine that the owner can use now. */
  readonly usable: readonly string[];
}

/**
 * Checks the designation and the ownership as they are now. It is synchronous, and every caller repeats it after
 * an await, so a revocation applies before the next call and before any disclosure. A grant must already name the
 * exact launch: unlike the mail relay, this check never advances one.
 */
export function admit({ config, store, authority, disabledMachines }: HandoverContext, caller: Identity, request: ClientRequest): Admission {
  if (!sameIdentity(authority.currentCoordinator(), caller)) throw new Refusal("coordinator-not-current");
  const sessions = [caller, request.source, request.destination, ...("child" in request ? [request.child] : [])];
  const grants = sessions.map(({ machine, session_id }) => store.sessionGrant(machine, session_id));
  const owner = config.principals.find(principal => principal.id === grants[0]?.principalId);
  const disabled = owner ? disabledMachines(owner) : new Set<string>();
  const usable = owner ? owner.machines.filter(key => !disabled.has(key) && config.machines.some(item => item.name === key && item.active !== false)) : [];
  const allowed = owner && sessions.every(({ machine, session_incarnation }, index) => grants[index]?.principalId === owner.id
    && grants[index].incarnation === session_incarnation && usable.includes(machine));
  if (!allowed) throw new Refusal("handover-owner-mismatch");
  // The keys that a refusal may show come from the configured owner mapping.
  return { owner: owner.id, machines: usable.filter(key => sessions.some(({ machine }) => machine === key)).sort(), usable };
}
