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

type RestartState = "restart_deferred" | "restart_failed";
const isRestartState = (state: string | undefined): state is RestartState => state === "restart_deferred" || state === "restart_failed";

/**
 * How the quarantine notice presents recovery, from the latest Re-verify
 * answer and the session's own incident (so a daemon-side attempt shows
 * without a click). Only a daemon with the additive recheck contract sends a
 * recovery stage with `last_published_at`; an older daemon's bare stage, like
 * a daemon without any of these fields, keeps the plain Re-verify. A projected
 * stage that moved past waiting outranks a stored waiting answer.
 */
export type AuthRecoveryView =
  | { readonly kind: "restart"; readonly failed: boolean }
  | { readonly kind: "waiting"; readonly publishedAt: string | null }
  | { readonly kind: "reverify" };

export function authRecoveryView(session: Session, recheck: AuthRecheck | undefined): AuthRecoveryView {
  const incident = session.auth_incident;
  const lastAttempt = incident?.auto_settle?.attempts.at(-1)?.result;
  const restart = isRestartState(recheck?.state) ? recheck.state : isRestartState(lastAttempt) ? lastAttempt : undefined;
  if (restart) return { kind: "restart", failed: restart === "restart_failed" };
  const recovery = incident?.same_account_recovery;
  const projected = recovery && recovery.last_published_at !== undefined ? recovery : undefined;
  const waiting = projected ? projected.state === "waiting_generation" : recheck?.state === "waiting_for_credential_sync";
  if (!waiting) return { kind: "reverify" };
  const times = [recheck?.state === "waiting_for_credential_sync" ? recheck.last_published_at : undefined, projected?.last_published_at]
    .filter((at): at is string => typeof at === "string");
  const publishedAt = times.length > 0 ? times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a)) : null;
  return { kind: "waiting", publishedAt };
}
