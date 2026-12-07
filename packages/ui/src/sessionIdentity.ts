/**
 * A consumer-supplied compact identity for a session's sender label. The
 * record field is optional; nothing in this repository produces it.
 */
export interface SessionIdentity {
  readonly name: string;
  readonly scope?: string;
}

/** One visible session's identity paired with its session id for the collision fallback. */
export interface VisibleSessionIdentity {
  readonly sessionId: string;
  readonly identity: SessionIdentity;
}

/**
 * Compact sender label for one session: the identity name alone when it is
 * unique among the visible identities, widened with ` · scope` when the name
 * alone collides, and with the first 8 characters of the session id when
 * `name · scope` still collides.
 */
export function formatSessionIdentity(
  target: VisibleSessionIdentity,
  visibleIdentities: readonly VisibleSessionIdentity[],
): string {
  const { name, scope } = target.identity;
  const sameName = visibleIdentities.filter(entry => entry.identity.name === name);
  if (sameName.length <= 1) return name;
  if (scope === undefined) return `${name} · ${target.sessionId.slice(0, 8)}`;
  const sameScope = sameName.filter(entry => entry.identity.scope === scope);
  if (sameScope.length <= 1) return `${name} · ${scope}`;
  return `${name} · ${scope} · ${target.sessionId.slice(0, 8)}`;
}