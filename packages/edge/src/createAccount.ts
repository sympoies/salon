import { ACCOUNT_PROVIDERS, isAccountProvider, normalizeAccountNickname } from "@agent-console/shared/api";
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

/** The extension refusal for the account a projected create body selects; `undefined` when none is selected or allowed. */
export async function refusedAccount(check: SessionAccountCheck | undefined, machine: MachineConfig, body: Record<string, unknown>): Promise<string | undefined> {
  const provider = body.agent;
  if (!check || !isAccountProvider(provider)) return undefined;
  const account = body[`${provider}_account`];
  return typeof account === "string" ? check({ machine: machine.name, provider, account }) : undefined;
}

export function accountRefusal(reason: string) {
  return { ok: false, error: { code: "account-refused", message: reason } };
}
