import type { Session } from "./types.ts";

/** Short badge text for a session the viewer may read but not change. */
export const READ_ONLY_LABEL = "Read-only";

/** Why a read-only session offers no write or control actions. */
export const READ_ONLY_HINT = "Read-only: this session belongs to another account, so it can be viewed but not changed.";

/** Shown when a write reaches the edge anyway (a stale view or a race) and is refused. */
export const READ_ONLY_REFUSAL = "Read-only access: only a session's owner can change it.";

/**
 * The edge marks every session a read-only global viewer does not own. The mark
 * is display only: the edge refuses the writes regardless of what the UI shows.
 */
export function isReadOnlySession(session: Pick<Session, "read_only">): boolean {
  return session.read_only === true;
}
