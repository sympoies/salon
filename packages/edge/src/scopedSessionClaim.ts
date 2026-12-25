import { AccessStore } from "./accessStore.ts";
import { principalCanAccessMachine, type EdgeConfig } from "./config.ts";
import { daemonFetch } from "./upstream.ts";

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

export interface ScopedSessionClaim {
  readonly machine: string;
  readonly sessionId: string;
  readonly expectedIncarnation: string;
  readonly checkOnly?: boolean;
}

export interface ScopedUnownedRepair extends ScopedSessionClaim {
  readonly operator: string;
}

export function validRepairOperator(operator: string): boolean {
  return operator.trim().length > 0 && [...operator].length <= 64 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(operator);
}

/** Validates one daemon inventory envelope and returns its data object. */
export function daemonData(result: { readonly status: number; readonly body: unknown }): Record<string, unknown> {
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
  // Root's scope follows every configured machine, like the rest of the
  // console; ordinary principals keep their machine allowlist (#881).
  if (!principalCanAccessMachine(principal, scope.machine)) throw new Error("machine is not allowed for principal");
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
      // The claim refuses a conversation another principal's session grant
      // names, like the changed-conversation repair (#940).
      refuseForeignConversationGrant: true,
    }, scope.checkOnly, repairOperator);
  } finally {
    store.close();
  }
  return {
    principals: 1, machines: 1, liveSessions: 1, historySessions: 0,
    repairMode: scope.checkOnly ? "check" : "apply",
  };
}

// The audited repair: the same verified scoped claim as `claimSessionOwner`,
// recorded with the operator who ran it (#851). The operator identity is
// self-declared by the caller; the console route passes the authenticated
// principal (#881).
export async function repairUnownedSession(config: EdgeConfig, principalId: string, scope: ScopedUnownedRepair): Promise<OwnershipImportResult> {
  if (typeof scope.operator !== "string" || !validRepairOperator(scope.operator)) throw new Error("valid operator identity is required");
  return claimSessionOwnerInternal(config, principalId, scope, scope.operator);
}