import type { SessionAttentionCoverage, UiExtension } from "./extensions.tsx";
import { classifySessionStatus, sessionStatusEvidence } from "./sessionStatusGroups.ts";
import { DASHBOARD_ATTENTION_REASON, type DashboardSession } from "./types.ts";

/** Resolve once per session snapshot. Facets and cards only read the projected records. */
export function projectSessionAttention(
  sessions: readonly DashboardSession[], machines: readonly string[],
  policy: UiExtension["sessionAttention"], ext?: Readonly<Record<string, unknown>>,
) {
  const coverage = new Map<string, SessionAttentionCoverage>();
  if (!policy) return { sessions, coverage };
  try {
    const result = policy(sessions, ext, machines);
    for (const machine of machines) {
      const gap = result?.coverageByMachine?.get(machine);
      if (gap) coverage.set(machine, gap);
    }
    const reasonFor = result?.reasonFor;
    if (!reasonFor) return { sessions, coverage };
    const projected = sessions.map(session => {
      const group = classifySessionStatus(sessionStatusEvidence(session));
      if (group !== "waiting" && group !== "attention") return session;
      try {
        const reason = reasonFor(session)?.trim();
        return reason ? { ...session, [DASHBOARD_ATTENTION_REASON]: reason } : session;
      } catch {
        if (machines.includes(session.machine)) coverage.set(session.machine, "unknown");
        return session;
      }
    });
    return { sessions: projected, coverage };
  } catch {
    for (const machine of machines) coverage.set(machine, "unknown");
    return { sessions, coverage };
  }
}
