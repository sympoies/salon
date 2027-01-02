import type { AccessStore } from "../accessStore.ts";
import type { EdgeConfig } from "../config.ts";
import type { Identity } from "./events.ts";
import { HandoverEvidence, type HandoverDirectories } from "./evidence.ts";
import { EvidenceUnavailable } from "./journal.ts";
import { coveredOwner, readPlacement } from "./placement.ts";
import { ProtectedRecords } from "./protectedRecord.ts";

/** What the relay must know before it may route a handover step. No route uses it yet. */
export class HandoverAuthority {
  readonly evidence: HandoverEvidence;
  readonly #config: EdgeConfig;
  readonly #accessStore: Pick<AccessStore, "ownershipMachines">;
  readonly #records: ProtectedRecords;

  constructor(directories: HandoverDirectories, config: EdgeConfig, accessStore: Pick<AccessStore, "ownershipMachines">, records = new ProtectedRecords()) {
    this.evidence = new HandoverEvidence(directories);
    this.#config = config;
    this.#accessStore = accessStore;
    this.#records = records;
  }

  currentCoordinator(): Identity { return this.#records.currentCoordinator(); }

  /** The participant set of an owner under the current placement, after the journal has recorded that revision. */
  participants(owner: string): { readonly placement_revision: number; readonly participants: readonly string[] } {
    const placement = readPlacement(this.#records);
    const covered = (name: string) => coveredOwner(placement, name, this.#config, this.#accessStore.ownershipMachines(name));
    const { participants } = covered(owner);
    this.evidence.acceptPlacement(placement, covered);
    return { placement_revision: placement.revision, participants };
  }

  close(): void { this.evidence.close(); }
}

/** Opens the authority when the operator has switched it on. Missing continuity never stops the edge. */
export function openHandoverAuthority(config: EdgeConfig, accessStore: AccessStore | null): HandoverAuthority | null {
  if (!config.handover || !accessStore) return null;
  const authority = new HandoverAuthority(config.handover, config, accessStore);
  try { authority.evidence.verify(); }
  catch (error) {
    if (!(error instanceof EvidenceUnavailable)) throw error;
    console.warn(JSON.stringify({ code: error.code, cause: error.cause, failure: error.failure }));
  }
  return authority;
}
