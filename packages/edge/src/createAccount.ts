import { ACCOUNT_PROVIDERS, isAccountProvider, normalizeAccountNickname, type AccountStatusByProvider } from "@agent-console/shared/api";
import type { MachineConfig } from "./config.ts";
import type { SessionAccountRequest } from "./extensions.ts";
import { aggregateSessions } from "./upstream.ts";

export function accountConflict(body: Record<string, unknown>): boolean {
  return body.account !== undefined && ACCOUNT_PROVIDERS.map(provider => body[`${provider}_account`])
    .some(value => value !== undefined && value !== body.account);
}

export function projectAccount(body: Record<string, unknown>, output: Record<string, unknown>): boolean {
  const provider = body.agent;
  const oldKey = isAccountProvider(provider) ? `${provider}_account` : null;
  if (ACCOUNT_PROVIDERS.some(provider => { const key = `${provider}_account`; return key !== oldKey && body[key] !== undefined; })) return false;
  const value = body.account ?? (oldKey ? body[oldKey] : undefined);
  if (value === undefined) return true;
  const account = normalizeAccountNickname(value);
  if (!oldKey || account === null) return false;
  output[oldKey] = account;
  return true;
}

export async function translateAccount(machine: MachineConfig, body: Record<string, unknown>): Promise<void> {
  const key = isAccountProvider(body.agent) ? `${body.agent}_account` : "";
  if (!key || body[key] === undefined) return;
  const snapshot = await aggregateSessions([machine]);
  if (snapshot.machines[0]?.capabilities?.session_account_field === true) {
    body.account = body[key];
    delete body[key];
  }
}

export type SessionAccountCheck = (request: SessionAccountRequest) => Promise<string | undefined>;

/** The extension refusal for the account a projected create body starts on; `undefined` when it is allowed. */
export async function refusedAccount(check: SessionAccountCheck | undefined, machine: MachineConfig, body: Record<string, unknown>): Promise<string | undefined> {
  const provider = body.agent;
  if (!check || !isAccountProvider(provider)) return undefined;
  const account = body[`${provider}_account`];
  if (typeof account === "string") return check({ machine: machine.name, provider, account });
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
