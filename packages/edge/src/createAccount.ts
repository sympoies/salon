import { ACCOUNT_PROVIDERS, isAccountProvider, normalizeAccountNickname, type AccountStatusByProvider } from "@agent-console/shared/api";
import type { MachineConfig } from "./config.ts";
import type { SessionAccountRequest } from "./extensions.ts";
import { aggregateSessions } from "./upstream.ts";

export const ACCOUNT_UPDATE_MESSAGE = "Update the app to use the account field for session requests.";

function legacyAccountField(body: Record<string, unknown>): string | undefined {
  for (const provider of ACCOUNT_PROVIDERS) {
    const key = `${provider}_account`;
    if (Object.hasOwn(body, key)) return key;
  }
}

export function hasLegacyAccount(body: Record<string, unknown> | null): boolean {
  return body !== null && legacyAccountField(body) !== undefined;
}

/** Only true accepts a selection. An agy refusal names the field without exposing its value. */
export function projectAccount(body: Record<string, unknown>, output: Record<string, unknown>): boolean | string {
  const agy = body.agent === "agy";
  const legacy = legacyAccountField(body);
  if (legacy) return agy ? legacy : false;
  if (agy && Object.hasOwn(body, "agy_account")) return "agy_account";
  if (body.account === undefined) return true;
  if (agy) {
    for (const key of ["resume", "provider_resume_id", "resume_id"]) {
      if (body[key] !== undefined) return key;
    }
  }
  const account = normalizeAccountNickname(body.account);
  if (account === null) return agy ? "account" : false;
  if (!agy && !isAccountProvider(body.agent)) return false;
  output.account = account;
  return true;
}

export async function accountCapabilityError(machine: MachineConfig, body: Record<string, unknown>) {
  if (body.account === undefined) return;
  const target = (await aggregateSessions([machine])).machines[0];
  if (body.agent === "agy") {
    if (target?.ok && target.capabilities?.agy_create_account === true) return;
    return { status: 409, code: "agy-account-unsupported", message: "Antigravity account selection is unavailable on this machine" };
  }
  const resume = body.resume !== undefined;
  if (!target?.ok) {
    return { status: 503, code: resume ? "resume-preflight-unavailable" : "account-check-unavailable",
      message: "Could not check account support on the target machine." };
  }
  if (target.capabilities?.session_account_field !== true) {
    return { status: 422, code: resume ? "resume-unsupported" : "account-unsupported",
      message: "Upgrade agent-session to v1.40.14 or later to select an account." };
  }
}

export type SessionAccountCheck = (request: SessionAccountRequest) => Promise<string | undefined>;

/** The extension refusal for the account a projected create body starts on; `undefined` when it is allowed. */
export async function refusedAccount(check: SessionAccountCheck | undefined, machine: MachineConfig, body: Record<string, unknown>): Promise<string | undefined> {
  const provider = body.agent;
  if (!check || (provider !== "agy" && !isAccountProvider(provider))) return undefined;
  const account = body.account;
  if (typeof account === "string") return check({ machine: machine.name, provider, account });
  if (provider === "agy") return undefined;
  // A launch profile owns its provider login. Only a new Codex session still binds the default account under one.
  const imports = body.provider_resume_id !== undefined || body.resume_id !== undefined;
  if (body.agent_profile !== undefined && (provider === "claude" || imports)) return undefined;
  return check({ machine: machine.name, provider, account: null });
}

/** The extension refusal for the accounts a stored session resumes on; `undefined` when each is allowed. */
export async function refusedStoredAccount(check: SessionAccountCheck, machine: MachineConfig, sessionId: string): Promise<string | undefined> {
  const unavailable = "account check unavailable";
  const snapshot = await aggregateSessions([machine]);
  // The daemon also accepts an abbreviated id, so a session the listing does not contain cannot be checked.
  const session = snapshot.sessions.find(entry => entry.id === sessionId);
  if (snapshot.machines[0]?.ok !== true || !session) return unavailable;
  const provider = session.agent;
  if (!isAccountProvider(provider)) return undefined;
  // The listed projection is already normalized: absent means no binding, `null` means one that could not be read.
  const status = session[`${provider}_account`] as AccountStatusByProvider[typeof provider] | null | undefined;
  const next = status?.next;
  if (status === null || status?.failure_reason === "binding_invalid" || (next && !next.account)) return unavailable;
  // A queued Claude switch replaces the bound account at resume. Codex does that only for a failed binding;
  // otherwise it starts on the bound account and then switches. It never applies a failed switch.
  // The listing does not say who queued a Codex switch, so an automatic failover is asked about like an explicit one.
  const queued = provider === "codex" && next?.state === "failed" ? undefined : next?.account;
  const accounts: Array<string | null> = queued === undefined ? [] : [queued];
  if (queued === undefined || (provider === "codex" && status?.state !== "failed")) {
    const bound = status?.selected_account;
    if (bound !== undefined || session.agent_profile === undefined) accounts.unshift(bound ?? null);
  }
  for (const account of accounts) {
    const refusal = await check({ machine: machine.name, provider, account });
    if (refusal !== undefined) return refusal;
  }
  return undefined;
}

export function accountRefusal(reason: string) {
  return { ok: false, error: { code: "account-refused", message: reason } };
}
