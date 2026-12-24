import type { SessionAttentionCoverage } from "./extensions.tsx";
import { CardStatusIcon } from "./CardStatusIcon.tsx";
import { HeaderCountsNotice } from "./HeaderCountsNotice.tsx";
import type { OfflineCountMachine } from "./headerCountAvailability.ts";
import { sessionFacetCount, type SessionRoleResolver, type FilterRecord, type SessionFilters } from "./sessionFilters.ts";
import { SESSION_STATUS_GROUPS, SESSION_STATUS_LABELS, type SessionStatusGroup } from "./sessionStatusGroups.ts";
import { Tooltipped } from "./Tooltipped.tsx";

export type SessionStatusCountValues = Readonly<Record<SessionStatusGroup, number | "–">>;

/** Each group's count under the other filters; "–" until the hosts have answered. */
export function sessionStatusCountValues(records: readonly FilterRecord[], filters: SessionFilters, available: boolean,
  roleOf?: SessionRoleResolver): SessionStatusCountValues {
  return Object.fromEntries(SESSION_STATUS_GROUPS.map(group => [group,
    available ? sessionFacetCount(records, filters, { statusGroup: group }, roleOf) : "–"])) as SessionStatusCountValues;
}

export interface SessionStatusCountButtonsProps {
  readonly attentionCoverage?: ReadonlyMap<string, SessionAttentionCoverage>;
  readonly hosts?: readonly string[] | null;
  readonly counts: SessionStatusCountValues;
  readonly activeGroup: SessionStatusGroup | null | undefined;
  readonly offlineCountMachines: readonly OfflineCountMachine[];
  readonly onToggle: (group: SessionStatusGroup) => void;
}

/** The title bar's status count buttons, shared by the session list and the single-session view (#938). */
export function SessionStatusCountButtons({ counts, activeGroup, offlineCountMachines, onToggle,
  attentionCoverage, hosts }: SessionStatusCountButtonsProps) {
  const gaps = [...(attentionCoverage ?? [])].filter(([machine]) => !hosts || hosts.includes(machine));
  return <div className="session-status-counts" role="group" aria-label="Session status counts">
    {SESSION_STATUS_GROUPS.map(group => {
      const label = SESSION_STATUS_LABELS[group];
      const uncertain = group === "attention" && gaps.length > 0;
      const count = uncertain && counts[group] === 0 ? "–" : counts[group];
      const accessibleName = `${label}: ${count} ${count === 1 ? "session" : "sessions"}${offlineCountMachines.length || uncertain ? " (partial counts)" : ""}`;
      // State unknown is exceptional: shown only while a session is in it or
      // its filter is on, so the usual header keeps its four counts (#873).
      if (group === "unknown" && !(typeof count === "number" && count > 0) && activeGroup !== group) return null;
      const iconState = group === "attention" ? "blocked" : group === "stopped" ? "stopped" : group;
      return <Tooltipped as="button" key={group} type="button" className={`control-counter session-status-count card-state-${iconState} ${group === "stopped" ? "is-stopped" : ""}`}
        data-status-group={group} tooltip={accessibleName}
        aria-label={accessibleName}
        aria-pressed={activeGroup === group} onClick={() => onToggle(group)}>
        <CardStatusIcon state={iconState} dot /><span aria-hidden="true">{count}</span>
        <span className="sr-only">{accessibleName}</span>
      </Tooltipped>;
    })}<HeaderCountsNotice machines={offlineCountMachines} gaps={gaps} />
  </div>;
}
