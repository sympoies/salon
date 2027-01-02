import { missing } from "./refusal.ts";
import type { ParentAttestation } from "./wire.ts";

/**
 * Every required host must have the same lifecycle setting as the writer, the host of the child. A host that
 * enforces it must also say whether each of its sessions is managed. Returns the settings in the order of the hosts.
 */
export function verifyPolicy(machines: readonly string[], attestations: readonly ParentAttestation[], writer: string): boolean[] {
  const settings = attestations.map(({ lifecycle_enforced }) => lifecycle_enforced);
  for (const [index, machine] of machines.entries()) {
    if (settings[index] && attestations[index]!.runtimes.some(({ lifecycle_managed }) => lifecycle_managed === null)) throw missing(machine, "missing-evidence");
    if (settings[index] !== settings[machines.indexOf(writer)]) throw missing(machine, "policy-mismatch");
  }
  return settings;
}
