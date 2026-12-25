import { readFileSync } from "node:fs";
import { AccessStore, type SessionGrantVersion } from "./accessStore.ts";
import { readBoardSnapshot } from "./board/ingest.ts";
import type { EdgeConfig, MachineConfig } from "./config.ts";
import { MachinePreferencesStore } from "./machinePreferences.ts";
import { objectProp as object } from "./normalize.ts";
import { createPrivateFile, requirePrivateFile } from "./operatorFile.ts";
import { daemonData } from "./scopedSessionClaim.ts";
import { daemonFetch } from "./upstream.ts";

const PLAN_SCHEMA = "deleted-grant-cleanup-plan.v1";

export interface DeletedOwnershipCleanup {
  readonly machine: string;
  // A dry run writes its plan here; an apply run reads it.
  readonly planFile?: string;
  // Without this the run only reports.
  readonly apply?: boolean;
}

export interface DeletedOwnershipCleanupResult {
  readonly checked: number;
  readonly eligible: number;
  readonly revoked: number;
  readonly skipped: number;
}

// The daemon keeps a record for a stopped or replaced session and removes it
// only on delete or archive. `/sessions` leaves out a record it cannot read
// without saying so; the board counts it. An ID is therefore proven absent only
// when neither read has it and the board is complete.
async function presentSessionIds(machine: MachineConfig): Promise<ReadonlySet<string>> {
  // First, because daemonFetch refuses the offline test fixture.
  const response = await daemonFetch(machine, "/sessions").catch(() => {
    throw new Error("daemon inventory request failed");
  });
  const data = daemonData(response);
  if (data.machine !== undefined && data.machine !== machine.name) throw new Error("daemon session inventory names another machine");
  if (!Array.isArray(data.sessions)) throw new Error("daemon session inventory is invalid");
  const present = new Set<string>();
  for (const value of data.sessions as unknown[]) {
    const id = object(value)?.id;
    if (typeof id !== "string" || !id) throw new Error("daemon session inventory is invalid");
    present.add(id);
  }
  const board = await readBoardSnapshot(machine).catch(() => {
    throw new Error("daemon session board is unavailable or invalid");
  });
  if (!board.complete) throw new Error("daemon session inventory is incomplete");
  for (const record of board.records) present.add(record.session_id);
  // A daemon that lost its state directory also answers with an empty list.
  if (present.size === 0) throw new Error("daemon session inventory is empty");
  return present;
}

function readPlan(path: string, principalId: string, machine: string): SessionGrantVersion[] {
  try {
    requirePrivateFile(path);
    const plan = object(JSON.parse(readFileSync(path, "utf8")));
    if (plan?.schema_version !== PLAN_SCHEMA || plan.principal !== principalId || plan.machine !== machine) throw new Error("plan mismatch");
    return (plan.rows as unknown[]).map((value) => {
      const row = object(value);
      if (typeof row?.session_id !== "string" || typeof row.version !== "string") throw new Error("invalid plan row");
      return { sessionId: row.session_id, version: row.version };
    });
  } catch {
    throw new Error("cleanup plan is not usable");
  }
}

function writePlan(path: string, principalId: string, machine: string, grants: readonly SessionGrantVersion[]): void {
  const rows = grants.map((grant) => ({ session_id: grant.sessionId, version: grant.version }));
  try {
    createPrivateFile(path, `${JSON.stringify({ schema_version: PLAN_SCHEMA, principal: principalId, machine, rows })}\n`);
  } catch {
    throw new Error("cleanup plan file could not be created");
  }
}

/**
 * Finds the principal's session grants on one machine whose session was
 * deleted. A dry run reports them and can save a plan. An apply run removes
 * only planned grants that did not change and whose session is still absent.
 */
export async function cleanupDeletedOwnership(
  config: EdgeConfig, principalId: string, scope: DeletedOwnershipCleanup,
): Promise<DeletedOwnershipCleanupResult> {
  if (!config.multiUser || !config.accessDbPath) throw new Error("multi-user state is not configured");
  const principal = config.principals.find((candidate) => candidate.id === principalId);
  if (!principal) throw new Error("unknown principal");
  if (!principal.machines.includes(scope.machine)) throw new Error("machine is not allowed for principal");
  const machine = config.machines.find((candidate) => candidate.name === scope.machine);
  if (!machine) throw new Error("machine is not configured");
  if (scope.apply && !scope.planFile) throw new Error("a cleanup plan file is required to apply");
  const store = new AccessStore(config.accessDbPath);
  try {
    const preferences = new MachinePreferencesStore(config.accessDbPath);
    try {
      if (machine.active === false || preferences.disabled(principalId).has(machine.name)) throw new Error("machine is disabled");
    } finally { preferences.close(); }
    // Grants are read before the daemon, so a session created in between is not taken for a deleted one.
    const grants = store.sessionGrantVersions(principalId, machine.name);
    const candidates = scope.apply ? readPlan(scope.planFile!, principalId, machine.name) : grants;
    const present = await presentSessionIds(machine);
    const absent = candidates.filter((grant) => !present.has(grant.sessionId));
    if (!scope.apply) {
      if (scope.planFile) writePlan(scope.planFile, principalId, machine.name, absent);
      return { checked: grants.length, eligible: absent.length, revoked: 0, skipped: 0 };
    }
    const revoked = store.revokeUnchangedSessionGrants(principalId, machine.name, absent);
    return { checked: grants.length, eligible: candidates.length, revoked, skipped: candidates.length - revoked };
  } finally { store.close(); }
}
