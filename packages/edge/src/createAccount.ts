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

/** The extension refusal for the account a stored session resumes on. A session the machine does not list is left to the daemon. */
export async function refusedStoredAccount(check: SessionAccountCheck, machine: MachineConfig, sessionId: string): Promise<string | undefined> {
  const snapshot = await aggregateSessions([machine]);
  if (snapshot.machines[0]?.ok !== true) return "account check unavailable";
  const session = snapshot.sessions.find(entry => entry.id === sessionId);
  const provider = session?.agent;
  if (!session || !isAccountProvider(provider)) return undefined;
  // The listed projection is already normalized: absent means no binding, `null` means one that could not be read.
  const status = session[`${provider}_account`] as AccountStatusByProvider[typeof provider] | null | undefined;
  if (status === null) return "account check unavailable";
  // A resume applies a queued Claude switch in place of the bound account; Codex resumes on the bound one first.
  const account = provider === "claude"
    ? status?.next?.account ?? status?.selected_account
    : status?.selected_account ?? status?.next?.account;
  if (account === undefined && session.agent_profile !== undefined) return undefined;
  return check({ machine: machine.name, provider, account: account ?? null });
}

export function accountRefusal(reason: string) {
  return { ok: false, error: { code: "account-refused", message: reason } };
}
