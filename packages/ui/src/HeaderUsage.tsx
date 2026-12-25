import { useUiExtensions } from "./extensions.tsx";
import { createContext, useCallback, useContext, useMemo, type CSSProperties, type ReactNode } from "react";
import type { UsageProvider } from "@agent-console/shared/api";
import { usage, type ProviderUsage, type UsageResult, type UsageWindow } from "./api.ts";
import { AgentBadge } from "./AgentBadge.tsx";
import { formatResetCountdown } from "./format.ts";
import { useReachablePoll, type ReachablePollState } from "./reachable.ts";
import {
  headerUsageAccessibleLabel,
  headerUsageName,
  headerUsageWindows,
  narrowUsageWindow,
  pickHeaderUsage,
  projectProviderUsageForDisplay,
  providerUsagePresentation,
  remainingUsagePercent,
  shortWindowLabel,
  usageMeterLevel,
  windowTitle,
  type RetainedUsageStatusText,
} from "./headerUsageModel.ts";
import { CalendarIcon, ClockIcon } from "./icons.tsx";
import { useSharedClock } from "./useSharedClock.ts";
import { HeaderUsagePreferenceContext, useHeaderUsagePreference } from "./headerUsagePreference.ts";
import { useAccountDefaults } from "./accountDefaults.tsx";
import { Tooltipped } from "./Tooltipped.tsx";

// Usage changes slowly (codex updates per turn, claude only after a run), so poll
// unhurriedly.
const POLL_MS = 15000;
// A 1s tick keeps the reset countdowns live between usage polls.

export interface DashboardUsageSnapshot {
  readonly providers: readonly ProviderUsage[];
  readonly reachable: boolean;
  readonly loaded: boolean;
  readonly error: string | null;
  readonly refresh: ReachablePollState<ProviderUsage[]>["refresh"];
}

const EMPTY_DASHBOARD_USAGE: DashboardUsageSnapshot = {
  providers: [],
  reachable: true,
  loaded: false,
  error: null,
  refresh: async () => {},
};

export const DashboardUsageContext = createContext<DashboardUsageSnapshot>(EMPTY_DASHBOARD_USAGE);

export interface DashboardUsageProviderProps {
  readonly children: ReactNode;
  // False for a principal without the usage permission: /api/usage would only
  // answer 403, so no request is made and no outage is reported.
  readonly enabled?: boolean;
  readonly fetcher?: typeof usage;
  readonly pollDelayMs?: number;
}

const noUsage = async (): Promise<UsageResult> => ({ providers: [], reachable: true });

export function DashboardUsageProvider({
  children,
  enabled = true,
  fetcher = usage,
  pollDelayMs = POLL_MS,
}: DashboardUsageProviderProps) {
  const { usageProviders } = useUiExtensions();
  const selectProviders = useCallback((result: UsageResult): ProviderUsage[] => usageProviders?.(result.providers) ?? result.providers, [usageProviders]);
  const usageState = useReachablePoll({
    fetcher: enabled ? fetcher : noUsage,
    selectData: selectProviders,
    delayMs: pollDelayMs,
    initialData: [],
    retainDataWhenUnreachable: true,
  });
  const value = useMemo<DashboardUsageSnapshot>(() => ({
    providers: usageState.data,
    reachable: usageState.reachable,
    loaded: usageState.loaded,
    error: usageState.error,
    refresh: usageState.refresh,
  }), [usageState.data, usageState.error, usageState.loaded, usageState.reachable, usageState.refresh]);

  const preference = useHeaderUsagePreference();
  return (
    <DashboardUsageContext.Provider value={value}>
      <HeaderUsagePreferenceContext.Provider value={preference}>{children}</HeaderUsagePreferenceContext.Provider>
    </DashboardUsageContext.Provider>
  );
}

export function useDashboardUsage(): DashboardUsageSnapshot {
  return useContext(DashboardUsageContext);
}

export interface HeaderUsageProps {
  // Opens Usage anchored to the header widget.
  readonly onOpen: (anchor: HTMLElement) => void;
}

export interface HeaderUsageReadoutProps extends HeaderUsageProps {
  readonly providers: readonly ProviderUsage[];
  readonly now: number;
  /** Each provider's default account supplied by the installed distribution. */
  readonly defaults?: Partial<Readonly<Record<UsageProvider, string | null>>>;
}

// The dashboard shows one account per provider. Clicking opens the full Usage page.
// Renders nothing until there is data, so the header stays clean when usage is
// unavailable.
export function HeaderUsage({ onOpen }: HeaderUsageProps) {
  const now = useSharedClock(true);
  const usageState = useDashboardUsage();
  const defaults = useAccountDefaults();

  return (
    <HeaderUsageReadout
      providers={usageState.providers}
      now={now}
      defaults={{ agy: defaults.agy.activeAccount, codex: defaults.codex.activeAccount, claude: defaults.claude.activeAccount }}
      onOpen={onOpen}
    />
  );
}

function headerResetWidth(window: UsageWindow, updatedAt: number | null): string | undefined {
  if (window.resets_at === null) return undefined;
  // Size for "23h 59m" and the longest day/hour form since the usage sample.
  // The live clock can shorten the countdown without changing this width.
  const days = Math.ceil(Math.max(0, window.resets_at - (updatedAt ?? 0)) / 86400);
  return `${Math.max(7, String(days).length + 5)}ch`;
}

/**
 * One compact usage window: its glyph, remaining-capacity meter, remaining
 * percentage and time to reset. The top-bar chip and the focused session
 * header's account quota share it so both read the same.
 */
export function UsageWindowChip({ window: w, now, resetWidth, keptWhenNarrow, ownTooltips = true }: {
  readonly window: UsageWindow;
  readonly now: number;
  readonly resetWidth?: string;
  /** The one window of its account that the narrow top bar steps keep. */
  readonly keptWhenNarrow?: boolean;
  /** False inside an element whose own title already covers the window, so two tooltips never show at once. */
  readonly ownTooltips?: boolean;
}) {
  const remaining = remainingUsagePercent(w.used_percent);
  return (
    <span className="hu-win" data-window-key={w.key} data-kept-when-narrow={keptWhenNarrow || undefined}
      style={resetWidth === undefined ? undefined : { "--hu-reset-width": resetWidth } as CSSProperties}>
      <Tooltipped as="span" className="hu-win-label" tooltip={ownTooltips ? windowTitle(w) : null}>
        {w.key === "5h" ? (
          <ClockIcon />
        ) : w.key === "weekly" ? (
          <CalendarIcon />
        ) : (
          shortWindowLabel(w)
        )}
      </Tooltipped>
      <span className="hu-meter">
        <span
          className={`hu-meter-fill ${usageMeterLevel(remaining)}`}
          style={{ width: `${remaining ?? 0}%` }}
        />
      </span>
      <span className="hu-pct">{remaining === null ? "—" : `${remaining}%`}</span>
      <Tooltipped as="span" className="hu-reset" tooltip={ownTooltips ? `${w.group_label ? `${w.group_label} ` : ""}${w.label} resets in ${formatResetCountdown(w.resets_at, now)}` : null}>
        {formatResetCountdown(w.resets_at, now)}
      </Tooltipped>
    </span>
  );
}

export function RetainedUsageStatus({ status }: { readonly status: RetainedUsageStatusText }) {
  return (
    <span className="usage-retained-status">
      <span>Stale · {status.age}</span>
      {status.refresh ? <span>{status.refresh}</span> : null}
    </span>
  );
}

export function HeaderUsageReadout({
  providers,
  now,
  defaults = {},
  onOpen,
}: HeaderUsageReadoutProps) {
  const { preference } = useContext(HeaderUsagePreferenceContext);
  const shown = pickHeaderUsage(providers, defaults, preference)
    .map((provider) => projectProviderUsageForDisplay(provider, now))
    .map((provider) => ({ ...provider, windows: headerUsageWindows(provider, preference.showFiveHour) }));
  if (shown.length === 0) {
    return null;
  }
  const accessibleLabel = headerUsageAccessibleLabel(shown, now);

  return (
    <Tooltipped as="button" type="button" className="header-usage" onClick={(event) => onOpen(event.currentTarget)} tooltip={accessibleLabel} aria-label={accessibleLabel}>
      <span className="hu-compact" aria-hidden="true">Usage</span>
      {shown.map((p) => {
        const presentation = providerUsagePresentation(p, now);
        const keptWindow = narrowUsageWindow(p.windows);
        return (
          <span className="hu-provider" data-provider={p.provider} key={`${p.provider}:${p.account ?? ""}`}>
            <AgentBadge agent={p.provider} />
            <span className="hu-name">{headerUsageName(p)}</span>
            {presentation.kind === "windows" ? (
              p.windows.map((w) => (
                <UsageWindowChip window={w} now={now} resetWidth={headerResetWidth(w, p.updated_at)}
                  keptWhenNarrow={w === keptWindow} key={w.key} />
              ))
            ) : (
              <span className={`hu-state ${presentation.warn ? "warn" : ""}`}>{presentation.compactStatus}</span>
            )}
            {presentation.retainedStatus ? <RetainedUsageStatus status={presentation.retainedStatus} /> : null}
          </span>
        );
      })}
    </Tooltipped>
  );
}
