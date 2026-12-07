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
 * Normalizes a consumer-supplied identity for label formatting: trims the name
 * and scope, drops a blank scope as absent, and returns undefined when the
 * name is blank after trimming. A caller that receives undefined treats the
 * record as carrying no identity and keeps the previous rendering.
 */
export function normalizeSessionIdentity(identity: SessionIdentity): SessionIdentity | undefined {
  const name = identity.name.trim();
  if (!name) return undefined;
  const scope = identity.scope?.trim();
  return scope ? { name, scope } : { name };
}

/**
 * Compact sender label for one session: the identity name alone when it is
 * unique among the visible identities, widened with ` · scope` when the name
 * alone collides, and with the first 8 characters of the session id when
 * `name · scope` still collides. Name and scope are trimmed before comparing
 * and rendering, and a blank scope counts as absent, so whitespace-only
 * fields never produce a leading or trailing separator.
 *
 * Known limit: two sessions that share name and scope and whose ids start
 * with the same 8 characters still produce identical labels; the row keeps
 * the full title in its accessible text and expanded metadata, so the detail
 * is not lost. Identities reach this helper normalized (a non-blank name);
 * collect them with normalizeSessionIdentity.
 */
export function formatSessionIdentity(
  target: VisibleSessionIdentity,
  visibleIdentities: readonly VisibleSessionIdentity[],
): string {
  const name = target.identity.name.trim();
  const scope = target.identity.scope?.trim();
  const sameName = visibleIdentities.filter(entry => entry.identity.name.trim() === name);
  if (sameName.length <= 1) return name;
  if (!scope) return `${name} · ${target.sessionId.slice(0, 8)}`;
  const sameScope = sameName.filter(entry => entry.identity.scope?.trim() === scope);
  if (sameScope.length <= 1) return `${name} · ${scope}`;
  return `${name} · ${scope} · ${target.sessionId.slice(0, 8)}`;
}