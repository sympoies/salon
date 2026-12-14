import { isAccountProvider, isAuthQuarantined as hasAuthQuarantine, type AuthRecheck } from "@agent-console/shared/api";
import type { Session } from "./types.ts";

/** The refusal code the daemon answers with while a session is auth quarantined. */
export const AUTH_QUARANTINED_CODE = "auth-quarantined";

export const AUTH_QUARANTINE_REPLY_TEXT =
  "This session is under authentication quarantine, so this reply was not sent. Re-verify the account, then Retry.";
export const AUTH_QUARANTINE_TERMINAL_TEXT =
  "This session is under authentication quarantine, so terminal input is not accepted. Re-verify the account to release it.";

export function isAuthQuarantined(session: Session): boolean {
  return isAccountProvider(session.agent) && hasAuthQuarantine(session);
}

/** The bound Claude account a Re-verify checks; other sessions show the cause only. */
export function reverifyTarget(session: Session): { readonly account: string; readonly incarnation: string } | null {
  const status = session.claude_account;
  if (session.agent !== "claude" || !isAuthQuarantined(session) || !session.session_incarnation) return null;
  return status?.supported && status.state === "bound" && status.selected_account
    ? { account: status.selected_account, incarnation: session.session_incarnation }
    : null;
}

/** A Re-verify answer: a safe error text (null once the refreshed session was read) and the daemon's recheck state. */
export interface ReverifyOutcome {
  readonly error: string | null;
  readonly recheck?: AuthRecheck;
}

const RESTART_STATES: ReadonlySet<string> = new Set(["restart_deferred", "restart_failed"]);

/**
 * How the quarantine notice presents recovery, from the latest Re-verify
 * answer and the session's own incident (so a daemon-side attempt shows
 * without a click). A daemon without the additive recheck contract reports
 * neither signal, which keeps the plain Re-verify.
 */
export type AuthRecoveryView =
  | { readonly kind: "restart" }
  | { readonly kind: "waiting"; readonly publishedAt: string | null }
  | { readonly kind: "reverify" };

export function authRecoveryView(session: Session, recheck: AuthRecheck | undefined): AuthRecoveryView {
  const incident = session.auth_incident;
  const lastAttempt = incident?.auto_settle?.attempts.at(-1)?.result;
  if ((recheck && RESTART_STATES.has(recheck.state)) || (lastAttempt && RESTART_STATES.has(lastAttempt))) return { kind: "restart" };
  const recovery = incident?.same_account_recovery;
  if (recheck?.state !== "waiting_for_credential_sync" && recovery?.state !== "waiting_generation") return { kind: "reverify" };
  const times = [recheck?.last_published_at, recovery?.last_published_at].filter((at): at is string => typeof at === "string");
  const publishedAt = times.length > 0 ? times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)) : null;
  return { kind: "waiting", publishedAt };
}
