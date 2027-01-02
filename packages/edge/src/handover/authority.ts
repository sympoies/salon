import type { AccessStore } from "../accessStore.ts";
import type { EdgeConfig } from "../config.ts";
import { CoverageGap, type Identity } from "./events.ts";
import { HandoverEvidence, type AssertCovered, type HandoverDirectories } from "./evidence.ts";
import { EvidenceUnavailable } from "./journal.ts";
import { coveredOwner, readPlacement, type Placement } from "./placement.ts";
import { ProtectedRecords } from "./protectedRecord.ts";

/** The machines that the operator lists for one owner. */
export interface Participants { readonly placement_revision: number; readonly participants: readonly string[] }

/** What the relay must know before it may route a handover step. */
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

  #covered(placement: Placement): AssertCovered {
    return (owner, held) => { coveredOwner(placement, owner, this.#config, this.#accessStore.ownershipMachines(owner), held); };
  }

  /** The participant set of an owner under the current placement, after the journal has recorded that revision. */
  participants(owner: string): Participants {
    const placement = readPlacement(this.#records);
    this.evidence.acceptPlacement(placement, owner, this.#covered(placement));
    return { placement_revision: placement.revision, participants: placement.owners.find(entry => entry.owner === owner)!.participants };
  }

  /** Refuses unless the current placement is valid for the owner and names every given host. It records nothing. */
  checkParticipants(owner: string, machines: readonly string[]): Participants {
    const placement = readPlacement(this.#records);
    const listed = placement.owners.find(entry => entry.owner === owner)?.participants;
    const outside = listed && machines.find(machine => !listed.includes(machine));
    if (outside) throw new CoverageGap("machine-uncovered", outside);
    this.evidence.checkPlacement(placement, owner, this.#covered(placement));
    return { placement_revision: placement.revision, participants: listed! };
  }

  close(): void { this.evidence.close(); }
}

/** Opens the authority when the operator has switched it on. Missing continuity never stops the edge. */
export function openHandoverAuthority(config: EdgeConfig, accessStore: AccessStore | null, records?: ProtectedRecords): HandoverAuthority | null {
  if (!config.handover || !accessStore) return null;
  const authority = new HandoverAuthority(config.handover, config, accessStore, records);
  try { authority.evidence.verify(); }
  catch (error) {
    if (!(error instanceof EvidenceUnavailable)) throw error;
    console.warn(JSON.stringify({ code: error.code, cause: error.cause, failure: error.failure }));
  }
  return authority;
}
