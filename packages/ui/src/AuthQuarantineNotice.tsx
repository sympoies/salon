import { useState } from "react";
import { authRecoveryView, isAuthQuarantined, reverifyTarget, type ReverifyOutcome } from "./authQuarantine.ts";
import { isReadOnlySession, READ_ONLY_HINT } from "./readOnlySession.ts";
import type { Session } from "./types.ts";

/**
 * Names the cause when a session is under authentication quarantine and, for a
 * bound Claude session the viewer owns, offers one recovery action: Re-verify,
 * or the guarded same-account restart once the daemon reports newer published
 * credentials. While credentials are not republished it shows a waiting state
 * with the last publication time. The action's own answer is not trusted: the
 * refreshed session's incident decides whether it was released, so the notice
 * also clears when the daemon recovers the session by itself. A read-only
 * viewer is offered no action: the edge refuses it on a session the viewer
 * does not own.
 */
function scheduledAttempts(session: Session): number {
  return session.auth_incident?.auto_settle?.attempts.length ?? 0;
}

export function AuthQuarantineNotice({ session, onReverify }: {
  readonly session: Session;
  /** Resolves once the session has been refreshed, with a safe error text when the recheck was refused. */
  readonly onReverify: (session: Session) => Promise<ReverifyOutcome>;
}) {
  const [pending, setPending] = useState(false);
  const [stored, setStored] = useState<{ readonly outcome: ReverifyOutcome; readonly attempts: number } | null>(null);
  if (!isAuthQuarantined(session)) return null;
  // An answer describes the daemon as of the click: once the incident reports
  // a different number of scheduled attempts, the live projection decides.
  const outcome = stored && stored.attempts === scheduledAttempts(session) ? stored.outcome : null;
  const readOnly = isReadOnlySession(session);
  const target = readOnly ? null : reverifyTarget(session);
  const view = authRecoveryView(session, outcome?.recheck);
  const reverify = async () => {
    setPending(true);
    const attempts = scheduledAttempts(session);
    try {
      setStored({ outcome: await onReverify(session), attempts });
    } catch {
      setStored({ outcome: { error: "Re-verify failed. Try again." }, attempts });
    } finally {
      setPending(false);
    }
  };
  // The waiting state replaces the edge's "not republished yet" refusal text.
  const error = outcome?.recheck?.state === "waiting_for_credential_sync" ? null : outcome?.error;
  const restart = view.kind === "restart";
  return (
    <div className="auth-quarantine-notice" role="alert" data-testid="auth-quarantine"
      style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap", padding: "0.5rem", flexShrink: 0 }}>
      <span>
        This session is under authentication quarantine: the provider rejected its credentials, so replies and terminal input are refused.
        {target ? "" : readOnly ? ` ${READ_ONLY_HINT}` : " Restore its credentials outside Console."}
        {view.kind === "waiting"
          ? view.publishedAt
            ? <> Waiting for credential sync; the account was last published <time dateTime={new Date(view.publishedAt).toISOString()}>{new Date(view.publishedAt).toLocaleString()}</time>.</>
            : " Waiting for credential sync. No credential publication is known yet."
          : view.kind === "restart" && !error
            ? view.failed
              ? " The last restart with refreshed sign-in did not reach readiness."
              : " Newer credentials are published; the session restarts with them once it is idle with an empty composer."
            : null}
        {error ? ` ${error}` : outcome?.error === null ? " The quarantine was not released." : ""}
      </span>
      {target
        ? <button type="button" className="btn ghost" disabled={pending} onClick={() => void reverify()}>
          {restart ? (pending ? "Restarting…" : "Restart with refreshed sign-in") : "Re-verify"}
        </button>
        : null}
    </div>
  );
}
