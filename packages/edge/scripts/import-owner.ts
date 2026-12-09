import { pathToFileURL } from "node:url";
import { AccessStore } from "../src/accessStore.ts";
import { loadConfig, type EdgeConfig, type MachineConfig } from "../src/config.ts";
import type { EdgeExtension } from "../src/extensions.ts";
import { daemonFetch } from "../src/upstream.ts";

interface LiveRecord {
  readonly machine: string;
  readonly id: string;
  readonly incarnation: string;
  readonly provider?: string;
  readonly providerSessionId?: string;
  readonly runtimeStartedAt?: string;
}

interface HistoryRecord {
  readonly machine: string;
  readonly id: string;
  readonly provider: string;
  readonly providerSessionId: string;
}

export interface OwnershipImportResult {
  readonly principals: 1;
  readonly machines: number;
  readonly liveSessions: number;
  readonly historySessions: number;
  readonly repairMode?: "check" | "apply";
  // The grant change a scoped session repair plans (check) or made (apply).
  readonly change?: {
    readonly fromIncarnation: string;
    readonly toIncarnation: string;
    readonly fromProviderSessionId: string | null;
    readonly toProviderSessionId: string;
  };
}

export interface ScopedOwnershipRepair {
  readonly machine: string;
  readonly sessionId: string;
  readonly expectedOldIncarnation: string;
  readonly expectedCurrentIncarnation: string;
  // Required to move a grant to a changed provider conversation.
  readonly expectedCurrentProviderSessionId?: string;
  readonly checkOnly?: boolean;
}

export interface ScopedSessionClaim {
  readonly machine: string;
  readonly sessionId: string;
  readonly expectedIncarnation: string;
  readonly checkOnly?: boolean;
}

export interface ScopedUnownedRepair extends ScopedSessionClaim {
  readonly operator: string;
}

function validRepairOperator(operator: string): boolean {
  return operator.trim().length > 0 && [...operator].length <= 64 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(operator);
}

export interface ScopedProviderImport {
  readonly machine: string;
  readonly provider: string;
  readonly providerSessionId: string;
  readonly checkOnly?: boolean;
}

export interface DeletedOwnershipCleanup {
  readonly machine: string;
  readonly checkOnly?: boolean;
}

export async function cleanupDeletedOwnership(config: EdgeConfig, principalId: string, scope: DeletedOwnershipCleanup): Promise<{ checked: number; eligible: number; revoked: number }> {
  if (!config.multiUser || !config.accessDbPath) throw new Error("multi-user state is not configured");
  const principal = config.principals.find((candidate) => candidate.id === principalId);
  if (!principal) throw new Error("unknown principal");
  if (!principal.machines.includes(scope.machine)) throw new Error("machine is not allowed for principal");
  const machine = config.machines.find((candidate) => candidate.name === scope.machine);
  if (!machine) throw new Error("machine is not configured");
  const store = new AccessStore(config.accessDbPath);
  try {
    const grants = store.sessionGrantsForPrincipal(principalId, scope.machine);
    const data = daemonData(await daemonFetch(machine, "/sessions"));
    if (!Array.isArray(data.sessions)) throw new Error("daemon session inventory is invalid");
    if (!scope.checkOnly && grants.length > 0 && data.sessions.length === 0) throw new Error("daemon session inventory is empty");
    const present = new Set<string>();
    for (const value of data.sessions) {
      if (!value || typeof value !== "object" || Array.isArray(value)
        || typeof (value as Record<string, unknown>).id !== "string" || !(value as Record<string, unknown>).id) {
        throw new Error("daemon session inventory is invalid");
      }
      present.add((value as { id: string }).id);
    }
    const eligible = grants.filter((grant) => !present.has(grant.sessionId));
    let revoked = 0;
    if (!scope.checkOnly) {
      for (const grant of eligible) {
        if (store.revokeSession(principalId, scope.machine, grant.sessionId, grant.incarnation)) revoked += 1;
      }
    }
    return { checked: grants.length, eligible: eligible.length, revoked };
  } finally { store.close(); }
}

export function importErrorMessage(error: unknown, mode: "repair" | "provider" | "claim" | "revoke" | "cleanup" | "bulk"): string {
  const safeRepairErrors = new Set([
    "multi-user state is not configured", "unknown principal",
    "exact old and current session identities are required", "machine is not allowed for principal",
    "machine is not configured", "daemon inventory request failed",
    "daemon session inventory is invalid", "exact daemon session was not found",
    "daemon session runtime changed", "daemon session has no exact provider identity",
    "session and provider ownership do not match", "session ownership changed during repair",
    "daemon session conversation does not match the expected value",
    "changed conversation requires the expected current provider session id",
    "session provider changed", "earlier provider conversation is not owned by principal",
    "provider is already owned by another principal",
  ]);
  const safeProviderErrors = new Set([
    "multi-user state is not configured", "unknown principal",
    "machine is not allowed for principal", "machine is not configured",
    "exact provider identity is required", "daemon inventory request failed",
    "daemon history inventory is invalid", "daemon history inventory lacks an exact identity",
    "daemon history cursor did not advance", "exact provider history was not found",
  ]);
  const safeClaimErrors = new Set([
    "multi-user state is not configured", "unknown principal",
    "exact session identity is required", "machine is not allowed for principal",
    "machine is not configured", "daemon inventory request failed",
    "daemon session inventory is invalid", "exact daemon session was not found",
    "daemon session runtime changed", "session is already owned by another principal",
    "provider is already owned by another principal",
    "session is already owned or has pending intent", "valid operator identity is required",
  ]);
  const safeRevokeErrors = new Set(["multi-user state is not configured", "unknown principal", "exact session identity is required", "session ownership does not match"]);
  const safeCleanupErrors = new Set(["multi-user state is not configured", "unknown principal", "machine is not allowed for principal", "machine is not configured", "daemon inventory request failed", "daemon session inventory is invalid", "daemon session inventory is empty"]);
  const safe = { repair: safeRepairErrors, provider: safeProviderErrors, claim: safeClaimErrors, revoke: safeRevokeErrors, cleanup: safeCleanupErrors, bulk: new Set<string>() }[mode];
  if (error instanceof Error && safe.has(error.message)) return error.message;
  return mode === "repair" ? "ownership repair failed" : mode === "claim" ? "ownership claim failed" : mode === "revoke" ? "ownership revocation failed" : "ownership import failed";
}

export async function revokeSessionOwner(config: EdgeConfig, principalId: string, scope: ScopedSessionClaim): Promise<OwnershipImportResult> {
  if (!config.multiUser || !config.accessDbPath) throw new Error("multi-user state is not configured");
  if (!config.principals.some((principal) => principal.id === principalId)) throw new Error("unknown principal");
  if (!scope.machine || !scope.sessionId || !scope.expectedIncarnation) throw new Error("exact session identity is required");
  const store = new AccessStore(config.accessDbPath);
  try {
    if (!store.revokeSession(principalId, scope.machine, scope.sessionId, scope.expectedIncarnation, scope.checkOnly)) {
      throw new Error("session ownership does not match");
    }
  } finally { store.close(); }
  return { principals: 1, machines: 1, liveSessions: 1, historySessions: 0, repairMode: scope.checkOnly ? "check" : "apply" };
}

// Grants one running session that has no owner, such as a session an agent
// started with `agent-session start` before owned child sessions existed. The
// exact current incarnation is required, and a session another principal owns
// is refused, never transferred.
export async function claimSessionOwner(
  config: EdgeConfig, principalId: string, scope: ScopedSessionClaim,
): Promise<OwnershipImportResult> {
  return claimSessionOwnerInternal(config, principalId, scope);
}

async function claimSessionOwnerInternal(
  config: EdgeConfig, principalId: string, scope: ScopedSessionClaim, repairOperator?: string,
): Promise<OwnershipImportResult> {
  if (!config.multiUser || !config.accessDbPath) throw new Error("multi-user state is not configured");
  const principal = config.principals.find((candidate) => candidate.id === principalId);
  if (!principal) throw new Error("unknown principal");
  if (!scope.machine || !scope.sessionId || !scope.expectedIncarnation) {
    throw new Error("exact session identity is required");
  }
  if (!principal.machines.includes(scope.machine)) throw new Error("machine is not allowed for principal");
  const machine = config.machines.find((candidate) => candidate.name === scope.machine);
  if (!machine) throw new Error("machine is not configured");
  const data = daemonData(await daemonFetch(machine, "/sessions"));
  if (!Array.isArray(data.sessions)) throw new Error("daemon session inventory is invalid");
  const matches = data.sessions.filter((value) => (
    value && typeof value === "object" && !Array.isArray(value)
    && (value as Record<string, unknown>).id === scope.sessionId
  ));
  if (matches.length !== 1) throw new Error("exact daemon session was not found");
  const session = matches[0] as Record<string, unknown>;
  if (session.status !== "running" || session.session_incarnation !== scope.expectedIncarnation) {
    throw new Error("daemon session runtime changed");
  }
  const resume = session.provider_resume as { provider?: unknown; session_id?: unknown } | undefined;
  const provider = typeof resume?.provider === "string" && resume.provider
    && typeof resume.session_id === "string" && resume.session_id
    ? { provider: resume.provider, providerSessionId: resume.session_id } : undefined;
  const store = new AccessStore(config.accessDbPath);
  try {
    store.claimImport({
      principalId,
      sessions: [{
        principalId, machine: machine.name, sessionId: scope.sessionId, incarnation: scope.expectedIncarnation,
        ...(typeof session.runtime_started_at === "string" ? { runtimeStartedAt: session.runtime_started_at } : {}),
        ...provider,
      }],
      providers: provider ? [{ machine: machine.name, ...provider }] : [],
      histories: [],
    }, scope.checkOnly, repairOperator);
  } finally {
    store.close();
  }
  return {
    principals: 1, machines: 1, liveSessions: 1, historySessions: 0,
    repairMode: scope.checkOnly ? "check" : "apply",
  };
}

export async function repairUnownedSession(config: EdgeConfig, principalId: string, scope: ScopedUnownedRepair): Promise<OwnershipImportResult> {
  if (typeof scope.operator !== "string" || !validRepairOperator(scope.operator)) throw new Error("valid operator identity is required");
  return claimSessionOwnerInternal(config, principalId, scope, scope.operator);
}

export async function importProviderOwner(
  config: EdgeConfig, principalId: string, scope: ScopedProviderImport,
): Promise<OwnershipImportResult> {
  if (!config.multiUser || !config.accessDbPath) throw new Error("multi-user state is not configured");
  const principal = config.principals.find((candidate) => candidate.id === principalId);
  if (!principal) throw new Error("unknown principal");
  if (!principal.machines.includes(scope.machine)) throw new Error("machine is not allowed for principal");
  const machine = config.machines.find((candidate) => candidate.name === scope.machine);
  if (!machine) throw new Error("machine is not configured");
  if (!scope.provider || !scope.providerSessionId) throw new Error("exact provider identity is required");
  const history = await collectExactProviderHistory(machine, scope.provider, scope.providerSessionId);
  if (history.length !== 1) throw new Error("exact provider history was not found");
  const store = new AccessStore(config.accessDbPath);
  try {
    store.claimImport({
      principalId, sessions: [], providers: [],
      histories: history.map((record) => ({
        machine: record.machine, historyId: record.id,
        provider: record.provider, providerSessionId: record.providerSessionId,
      })),
    }, scope.checkOnly);
  } finally {
    store.close();
  }
  return {
    principals: 1, machines: 1, liveSessions: 0, historySessions: 1,
    repairMode: scope.checkOnly ? "check" : "apply",
  };
}

function daemonData(result: { readonly status: number; readonly body: unknown }): Record<string, unknown> {
  const body = result.body as { ok?: unknown; data?: unknown } | undefined;
  if (
    result.status < 200 || result.status >= 300
    || body?.ok === false
    || !body?.data
    || typeof body.data !== "object"
    || Array.isArray(body.data)
  ) throw new Error("daemon inventory request failed");
  return body.data as Record<string, unknown>;
}

async function collectExactProviderHistory(
  machine: MachineConfig, provider: string, providerSessionId: string,
): Promise<HistoryRecord[]> {
  const matches: HistoryRecord[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (;;) {
    const query = new URLSearchParams({ q: providerSessionId, provider, limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const data = daemonData(await daemonFetch(machine, `/history/sessions?${query.toString()}`));
    if (!Array.isArray(data.sessions)) throw new Error("daemon history inventory is invalid");
    for (const value of data.sessions) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("daemon history inventory is invalid");
      }
      const record = value as Record<string, unknown>;
      if (typeof record.id !== "string" || typeof record.provider !== "string"
        || typeof record.provider_session_id !== "string") {
        throw new Error("daemon history inventory lacks an exact identity");
      }
      if (record.provider === provider && record.provider_session_id === providerSessionId) {
        matches.push({ machine: machine.name, id: record.id, provider, providerSessionId });
        if (matches.length > 1) throw new Error("exact provider history was not found");
      }
    }
    if (typeof data.next_cursor !== "string" || data.next_cursor.length === 0) break;
    if (seenCursors.has(data.next_cursor)) throw new Error("daemon history cursor did not advance");
    seenCursors.add(data.next_cursor);
    cursor = data.next_cursor;
  }
  return matches;
}

async function collectMachine(machine: MachineConfig): Promise<{
  readonly live: LiveRecord[];
  readonly history: HistoryRecord[];
}> {
  const liveData = daemonData(await daemonFetch(machine, "/sessions"));
  if (!Array.isArray(liveData.sessions)) throw new Error("daemon session inventory is invalid");
  const live = liveData.sessions.map((value): LiveRecord => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("daemon session inventory is invalid");
    }
    const session = value as Record<string, unknown>;
    if (
      typeof session.id !== "string"
      || typeof session.session_incarnation !== "string"
      || session.id.length === 0
      || session.session_incarnation.length === 0
    ) throw new Error("daemon session inventory lacks an exact incarnation");
    const resume = session.provider_resume as { provider?: unknown; session_id?: unknown } | undefined;
    return {
      machine: machine.name,
      id: session.id,
      incarnation: session.session_incarnation,
      ...(typeof session.runtime_started_at === "string"
        ? { runtimeStartedAt: session.runtime_started_at } : {}),
      ...(typeof resume?.provider === "string" && typeof resume.session_id === "string"
        ? { provider: resume.provider, providerSessionId: resume.session_id }
        : {}),
    };
  });

  const history: HistoryRecord[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (;;) {
    const query = new URLSearchParams({ limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const data = daemonData(await daemonFetch(machine, `/history/sessions?${query.toString()}`));
    if (!Array.isArray(data.sessions)) throw new Error("daemon history inventory is invalid");
    for (const value of data.sessions) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("daemon history inventory is invalid");
      }
      const session = value as Record<string, unknown>;
      if (
        typeof session.id !== "string"
        || typeof session.provider !== "string"
        || typeof session.provider_session_id !== "string"
      ) throw new Error("daemon history inventory lacks an exact identity");
      history.push({
        machine: machine.name,
        id: session.id,
        provider: session.provider,
        providerSessionId: session.provider_session_id,
      });
    }
    if (typeof data.next_cursor !== "string" || data.next_cursor.length === 0) break;
    if (seenCursors.has(data.next_cursor)) throw new Error("daemon history cursor did not advance");
    seenCursors.add(data.next_cursor);
    cursor = data.next_cursor;
  }
  return { live, history };
}

// The running runtime a scoped repair targets, refused unless it is exactly the
// one the operator named.
async function readRepairTarget(machine: MachineConfig, repair: ScopedOwnershipRepair): Promise<{
  readonly provider: string;
  readonly providerSessionId: string;
  readonly runtimeStartedAt?: string;
}> {
  const data = daemonData(await daemonFetch(machine, "/sessions"));
  if (!Array.isArray(data.sessions)) throw new Error("daemon session inventory is invalid");
  const matches = data.sessions.filter((value) => (
    value && typeof value === "object" && !Array.isArray(value)
    && (value as Record<string, unknown>).id === repair.sessionId
  ));
  if (matches.length !== 1) throw new Error("exact daemon session was not found");
  const session = matches[0] as Record<string, unknown>;
  if (
    session.status !== "running"
    || session.session_incarnation !== repair.expectedCurrentIncarnation
  ) throw new Error("daemon session runtime changed");
  const resume = session.provider_resume as { provider?: unknown; session_id?: unknown } | undefined;
  if (
    typeof resume?.provider !== "string" || !resume.provider
    || typeof resume.session_id !== "string" || !resume.session_id
  ) throw new Error("daemon session has no exact provider identity");
  if (
    repair.expectedCurrentProviderSessionId !== undefined
    && resume.session_id !== repair.expectedCurrentProviderSessionId
  ) throw new Error("daemon session conversation does not match the expected value");
  return {
    provider: resume.provider,
    providerSessionId: resume.session_id,
    ...(typeof session.runtime_started_at === "string" ? { runtimeStartedAt: session.runtime_started_at } : {}),
  };
}

export async function importOwner(
  config: EdgeConfig,
  principalId: string,
  repair?: ScopedOwnershipRepair,
): Promise<OwnershipImportResult> {
  if (!config.multiUser || !config.accessDbPath) throw new Error("multi-user state is not configured");
  const principal = config.principals.find((candidate) => candidate.id === principalId);
  if (!principal) throw new Error("unknown principal");
  if (repair) {
    if (
      !repair.machine || !repair.sessionId || !repair.expectedOldIncarnation
      || !repair.expectedCurrentIncarnation
      || repair.expectedOldIncarnation === repair.expectedCurrentIncarnation
    ) throw new Error("exact old and current session identities are required");
    if (!principal.machines.includes(repair.machine)) throw new Error("machine is not allowed for principal");
    const machine = config.machines.find((candidate) => candidate.name === repair.machine);
    if (!machine) throw new Error("machine is not configured");
    const target = await readRepairTarget(machine, repair);
    const store = new AccessStore(config.accessDbPath);
    let previousProviderSessionId: string | null;
    try {
      if (!store.ownsSession(principalId, machine.name, repair.sessionId, repair.expectedOldIncarnation)) {
        throw new Error("session and provider ownership do not match");
      }
      const grant = store.sessionGrant(machine.name, repair.sessionId)!;
      previousProviderSessionId = grant.providerSessionId;
      if (
        previousProviderSessionId !== null
        && (grant.provider !== target.provider || previousProviderSessionId !== target.providerSessionId)
      ) {
        if (repair.expectedCurrentProviderSessionId === undefined) {
          throw new Error("changed conversation requires the expected current provider session id");
        }
        // Read the daemon again immediately before the write, so a runtime that
        // moved since the first read is refused.
        const latest = await readRepairTarget(machine, repair);
        if (latest.provider !== target.provider) throw new Error("daemon session runtime changed");
        store.repairSessionConversation({
          principalId, machine: machine.name, sessionId: repair.sessionId,
          previousIncarnation: repair.expectedOldIncarnation,
          nextIncarnation: repair.expectedCurrentIncarnation,
          provider: latest.provider,
          previousProviderSessionId, nextProviderSessionId: latest.providerSessionId,
          ...(latest.runtimeStartedAt ? { nextRuntimeStartedAt: latest.runtimeStartedAt } : {}),
        }, repair.checkOnly);
      } else {
        if (!store.ownsProvider(principalId, machine.name, target.provider, target.providerSessionId)) {
          throw new Error("session and provider ownership do not match");
        }
        if (!store.repairSessionIncarnation(
          principalId, machine.name, repair.sessionId,
          repair.expectedOldIncarnation, repair.expectedCurrentIncarnation,
          target.provider, target.providerSessionId, true, repair.checkOnly, target.runtimeStartedAt,
        )) throw new Error("session ownership changed during repair");
      }
    } finally {
      store.close();
    }
    return {
      principals: 1, machines: 1, liveSessions: 1, historySessions: 0,
      repairMode: repair.checkOnly ? "check" : "apply",
      change: {
        fromIncarnation: repair.expectedOldIncarnation, toIncarnation: repair.expectedCurrentIncarnation,
        fromProviderSessionId: previousProviderSessionId, toProviderSessionId: target.providerSessionId,
      },
    };
  }
  const allowed = new Set(principal.machines);
  const machines = config.machines.filter((machine) => allowed.has(machine.name));
  const inventories = [];
  for (const machine of machines) inventories.push(await collectMachine(machine));

  // Inventory is fully validated before the first write. Repeating the same
  // principal import is idempotent; conflicting ownership fails closed.
  const store = new AccessStore(config.accessDbPath);
  try {
    store.claimImport({
      principalId,
      sessions: inventories.flatMap((inventory) => inventory.live.map((session) => ({
          principalId,
          machine: session.machine,
          sessionId: session.id,
          incarnation: session.incarnation,
          ...(session.runtimeStartedAt ? { runtimeStartedAt: session.runtimeStartedAt } : {}),
          ...(session.provider && session.providerSessionId
            ? { provider: session.provider, providerSessionId: session.providerSessionId }
            : {}),
      }))),
      providers: inventories.flatMap((inventory) => inventory.live.flatMap((session) => (
        session.provider && session.providerSessionId
          ? [{
            machine: session.machine,
            provider: session.provider,
            providerSessionId: session.providerSessionId,
          }]
          : []
      ))),
      histories: inventories.flatMap((inventory) => inventory.history.map((history) => ({
        machine: history.machine,
        historyId: history.id,
        provider: history.provider,
        providerSessionId: history.providerSessionId,
      }))),
    });
  } finally {
    store.close();
  }
  return {
    principals: 1,
    machines: machines.length,
    liveSessions: inventories.reduce((sum, inventory) => sum + inventory.live.length, 0),
    historySessions: inventories.reduce((sum, inventory) => sum + inventory.history.length, 0),
  };
}

export function parseImportArgs(args: readonly string[]): {
  readonly principalId: string;
  readonly repair?: ScopedOwnershipRepair;
  readonly providerImport?: ScopedProviderImport;
  readonly sessionClaim?: ScopedSessionClaim;
  readonly sessionRevoke?: ScopedSessionClaim;
  readonly deletedCleanup?: DeletedOwnershipCleanup;
  readonly unownedRepair?: ScopedUnownedRepair;
} {
  const flags = new Map<string, string>();
  let checkOnly = false;
  const allowed = new Set([
    "--principal", "--repair-session", "--machine",
    "--expected-old-incarnation", "--expected-current-incarnation", "--expected-current-provider-session-id",
    "--import-provider", "--provider-session-id",
    "--claim-session", "--revoke-session", "--cleanup-deleted", "--repair-unowned", "--operator", "--expected-incarnation",
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--check") {
      if (checkOnly) throw new Error("exact scoped repair arguments are required");
      checkOnly = true;
      continue;
    }
    const value = args[index + 1];
    if (!flag || !allowed.has(flag) || flags.has(flag) || !value || value.startsWith("--")) {
      throw new Error("exact scoped repair arguments are required");
    }
    flags.set(flag, value);
    index += 1;
  }
  const principalId = flags.get("--principal");
  if (!principalId) throw new Error("--principal is required");
  if (flags.size === 1 && !checkOnly) return { principalId };
  if (flags.has("--repair-unowned")) {
    const required = ["--principal", "--machine", "--repair-unowned", "--expected-incarnation", "--operator"];
    if (flags.size !== required.length || !required.every((flag) => flags.has(flag)) || !validRepairOperator(flags.get("--operator")!)) {
      throw new Error("exact scoped repair arguments are required");
    }
    return { principalId, unownedRepair: { machine: flags.get("--machine")!, sessionId: flags.get("--repair-unowned")!,
      expectedIncarnation: flags.get("--expected-incarnation")!, operator: flags.get("--operator")!, checkOnly } };
  }
  if (flags.has("--cleanup-deleted")) {
    if (flags.size !== 2) throw new Error("exact scoped repair arguments are required");
    return { principalId, deletedCleanup: { machine: flags.get("--cleanup-deleted")!, checkOnly } };
  }
  if (flags.has("--import-provider")) {
    const required = ["--principal", "--machine", "--import-provider", "--provider-session-id"];
    if (flags.size !== required.length || !required.every((flag) => flags.has(flag))) {
      throw new Error("exact scoped repair arguments are required");
    }
    return { principalId, providerImport: {
      machine: flags.get("--machine")!, provider: flags.get("--import-provider")!,
      providerSessionId: flags.get("--provider-session-id")!, checkOnly,
    } };
  }
  if (flags.has("--claim-session") || flags.has("--revoke-session")) {
    const revoke = flags.has("--revoke-session");
    const action = revoke ? "--revoke-session" : "--claim-session";
    const required = ["--principal", "--machine", action, "--expected-incarnation"];
    if (flags.size !== required.length || !required.every((flag) => flags.has(flag))) {
      throw new Error("exact scoped repair arguments are required");
    }
    const scope = {
      machine: flags.get("--machine")!, sessionId: flags.get(action)!,
      expectedIncarnation: flags.get("--expected-incarnation")!, checkOnly,
    };
    return revoke ? { principalId, sessionRevoke: scope } : { principalId, sessionClaim: scope };
  }
  const repairFlags = ["--principal", "--repair-session", "--machine",
    "--expected-old-incarnation", "--expected-current-incarnation"];
  const expectedConversation = flags.get("--expected-current-provider-session-id");
  if (
    flags.size !== repairFlags.length + (expectedConversation === undefined ? 0 : 1)
    || !repairFlags.every((flag) => flags.has(flag))
  ) throw new Error("exact scoped repair arguments are required");
  return {
    principalId,
    repair: {
      machine: flags.get("--machine")!,
      sessionId: flags.get("--repair-session")!,
      expectedOldIncarnation: flags.get("--expected-old-incarnation")!,
      expectedCurrentIncarnation: flags.get("--expected-current-incarnation")!,
      ...(expectedConversation === undefined ? {} : { expectedCurrentProviderSessionId: expectedConversation }),
      checkOnly,
    },
  };
}

// Run the ownership CLI. A distribution entry passes its edge extensions so
// principals may hold the permissions they declare, as with startEdge (#918).
export async function runOwnershipCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options: { extensions?: readonly EdgeExtension[] } = {},
): Promise<void> {
  let parsed: ReturnType<typeof parseImportArgs>;
  try {
    parsed = parseImportArgs(args);
  } catch (error) {
    console.error(JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : "invalid arguments",
    }));
    process.exitCode = 2;
    return;
  }
  try {
    const config = loadConfig(env, { extraPermissions: (options.extensions ?? []).flatMap((extension) => extension.permissions ?? []) });
    const result = parsed.unownedRepair
      ? await repairUnownedSession(config, parsed.principalId, parsed.unownedRepair)
      : parsed.deletedCleanup
      ? await cleanupDeletedOwnership(config, parsed.principalId, parsed.deletedCleanup)
      : parsed.sessionRevoke
      ? await revokeSessionOwner(config, parsed.principalId, parsed.sessionRevoke)
      : parsed.providerImport
      ? await importProviderOwner(config, parsed.principalId, parsed.providerImport)
      : parsed.sessionClaim
        ? await claimSessionOwner(config, parsed.principalId, parsed.sessionClaim)
        : await importOwner(config, parsed.principalId, parsed.repair);
    console.log(JSON.stringify({ ok: true, data: result }));
  } catch (error) {
    console.error(JSON.stringify({
      ok: false,
      error: importErrorMessage(
        error,
        parsed.repair ? "repair" : parsed.providerImport ? "provider" : parsed.sessionClaim || parsed.unownedRepair ? "claim" : parsed.sessionRevoke ? "revoke" : parsed.deletedCleanup ? "cleanup" : "bulk",
      ),
    }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await runOwnershipCli(process.argv.slice(2), process.env);
}
