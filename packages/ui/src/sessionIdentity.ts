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

/** Trims and collapses whitespace runs — including the no-break space — to single spaces. */
function canonicalText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/**
 * Normalizes a consumer-supplied identity for label formatting: validates the
 * runtime shape before touching fields — the identity must be a non-null
 * object with a string name, a non-string scope counts as absent, and anything
 * else counts as no identity — then trims and collapses whitespace runs
 * (including no-break spaces), drops a blank scope as absent, and returns
 * undefined when the name is blank after normalization. A caller that receives
 * undefined treats the record as carrying no identity and keeps the previous
 * rendering.
 */
export function normalizeSessionIdentity(identity: SessionIdentity): SessionIdentity | undefined {
  if (typeof identity !== "object" || !identity) return undefined;
  const name = typeof identity.name === "string" ? canonicalText(identity.name) : "";
  if (!name) return undefined;
  if (typeof identity.scope !== "string") return { name };
  const scope = canonicalText(identity.scope);
  return scope ? { name, scope } : { name };
}

/**
 * Compact sender label for one session: the identity name alone when it is
 * unique among the visible identities, widened with ` · scope` when the name
 * alone collides, and with the first 8 characters of the session id when
 * `name · scope` still collides. Name and scope are trimmed and whitespace
 * runs — including no-break spaces — are collapsed before comparing and
 * rendering, and a blank scope counts as absent, so whitespace-only fields
 * never produce a leading or trailing separator and names that look the same
 * once collapsed always collide.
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
  const name = canonicalText(target.identity.name);
  const scope = target.identity.scope ? canonicalText(target.identity.scope) : undefined;
  const sameName = visibleIdentities.filter(entry => canonicalText(entry.identity.name) === name);
  if (sameName.length <= 1) return name;
  if (!scope) return `${name} · ${target.sessionId.slice(0, 8)}`;
  const sameScope = sameName.filter(entry => entry.identity.scope && canonicalText(entry.identity.scope) === scope);
  if (sameScope.length <= 1) return `${name} · ${scope}`;
  return `${name} · ${scope} · ${target.sessionId.slice(0, 8)}`;
}