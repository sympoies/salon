import { createHash } from "node:crypto";
import { principalCanAccessMachine, type EdgeConfig } from "../config.ts";
import { count, CoverageGap, label, list, oneOf, shape } from "./events.ts";
import type { ProtectedRecords } from "./protectedRecord.ts";

// handover-placement.json: which machines take part in a handover of which owner.

const MAX_PLACEMENT_BYTES = 256 * 1024;

const placementFile = shape({
  schema_version: oneOf("salon.handover-placement.v1"),
  revision: count,
  owners: list(shape({ owner: label, participants: list(label, 1024, 1), excluded: list(label, 1024) }), 1024),
});

export interface PlacementOwner { readonly owner: string; readonly participants: string[]; readonly excluded: string[] }
export interface Placement { readonly revision: number; readonly sha256: string; readonly owners: PlacementOwner[] }

const distinct = (values: readonly string[]): boolean => new Set(values).size === values.length;

/** Reads the record again on every call and refuses anything that is not exactly the documented shape. */
export function readPlacement(records: ProtectedRecords): Placement {
  const record = records.read("handover-placement.json", MAX_PLACEMENT_BYTES);
  if ("failure" in record) throw new CoverageGap(`placement-${record.failure}`);
  let file;
  try { file = placementFile(record.value); } catch { throw new CoverageGap("placement-invalid"); }
  if (!distinct(file.owners.map(entry => entry.owner))
    || !file.owners.every(entry => distinct([...entry.participants, ...entry.excluded]))) throw new CoverageGap("placement-invalid");
  // The digest covers the content, not the layout: white space and member order do not matter.
  return { revision: file.revision, sha256: createHash("sha256").update(JSON.stringify(file)).digest("hex"), owners: file.owners };
}

/**
 * Checks one listed owner against the machines that can hold its sessions now: each machine that the
 * edge configuration lets the owner use, and each one with a retained ownership record. A machine that
 * an open handover of the owner holds stays valid after both are gone. That gives no access to it.
 * The check never asks whether a machine is online.
 */
export function coveredOwner(placement: Placement, owner: string, config: EdgeConfig, retained: readonly string[], held: readonly string[]): PlacementOwner {
  const entry = placement.owners.find(candidate => candidate.owner === owner);
  const principal = config.principals.find(candidate => candidate.id === owner);
  if (!entry || !principal) throw new CoverageGap("owner-not-listed");
  const registered = config.machines.map(machine => machine.name);
  const inventory = new Set([...retained, ...registered.filter(machine =>
    principalCanAccessMachine(principal, machine) || principal.dispatchMachines?.includes(machine))]);
  if (entry.excluded.some(machine => inventory.has(machine))) throw new CoverageGap("machine-excluded");
  for (const machine of inventory) if (!entry.participants.includes(machine)) throw new CoverageGap("machine-uncovered");
  if (!entry.participants.every(machine => inventory.has(machine) || registered.includes(machine) || held.includes(machine))) throw new CoverageGap("machine-unknown");
  return entry;
}
