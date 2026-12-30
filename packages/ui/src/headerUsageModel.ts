import { USAGE_PROVIDERS, agyUsageNickname, type UsageProvider } from "@agent-console/shared/api";
import type { HeaderUsagePreference } from "./headerUsagePreference.ts";
import type { ProviderUsage, ProviderUsageReason, UsageWindow } from "./api.ts";
import { formatResetCountdown, relativeEpochSeconds } from "./format.ts";

// Short window label for the compact header: the weekly window shows as "1w"
// (the reader labels it "Weekly"); other windows keep their label (e.g. "5h").
// Used as the text fallback when a window has no dedicated glyph.
export function shortWindowLabel(window: UsageWindow): string {
  return window.key === "weekly" ? "1w" : window.label;
}

// Full window name for the glyph's tooltip, since the compact widget shows an
// icon (clock = 5h, calendar = weekly) rather than text.
export function windowTitle(window: UsageWindow): string {
  const name = window.key === "weekly" ? "Weekly" : window.key === "5h" ? "5h" : window.label;
  return `${window.group_label ? `${window.group_label} ` : ""}${name} window`;
}

const COMPACT_USAGE_WINDOW_LIMIT = 2;
const COMPACT_USAGE_PROVIDER_LIMIT = USAGE_PROVIDERS.length;
const COMPACT_ACCOUNT_LIMIT = 48;
const COMPACT_PROVIDER_LIMIT = 32;
const COMPACT_WINDOW_LABEL_LIMIT = 24;
const COMPACT_PROVIDER_SUMMARY_LIMIT = 200;
export const HEADER_USAGE_ACCESSIBLE_LABEL_LIMIT = 512;

const COMPACT_ACCESSIBLE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu;

// Reader text is untrusted even though React safely escapes it. Keep the
// compact accessible name single-line and strictly bounded so account/window
// metadata cannot amplify into an oversized or direction-changing attribute.
function compactAccessibleFragment(value: string, limit: number): string {
  const normalized = value
    .slice(0, limit * 4)
    .replace(COMPACT_ACCESSIBLE_CONTROL_RE, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (normalized.length <= limit) {
    return normalized;
  }
  const prefix = normalized.slice(0, limit - 1).replace(/[\ud800-\udbff]$/u, "");
  return `${prefix}…`;
}

// One fixed order for the usage windows every surface lists: the short window
// (5h) first, then weekly, then any other window. Readers do not agree on the
// array order (the agy reader reports weekly first), so the presentation order
// comes from this shared rule, not from the payload. Array#sort is stable, so
// windows that are neither 5h nor weekly keep their reported relative order.
export function orderedUsageWindows(windows: readonly UsageWindow[]): readonly UsageWindow[] {
  const rank = (window: UsageWindow): number =>
    window.key === "5h" ? 0 : window.key === "weekly" ? 1 : 2;
  return [...windows].sort((a, b) => rank(a) - rank(b));
}

export interface UsageWindowGroup {
  readonly key: string;
  // Null when the windows need no heading: they have no group, or the entry
  // reports only one.
  readonly label: string | null;
  readonly windows: readonly UsageWindow[];
}

// The windows of one entry by quota group, in reader order. `reported` is the
// entry before display filtering, so a group keeps its heading after the
// windows of the other group expire.
export function usageWindowGroups(
  windows: readonly UsageWindow[],
  reported: readonly UsageWindow[],
): readonly UsageWindowGroup[] {
  const headed = new Set(reported.map((window) => window.group)).size > 1;
  return [...new Set(windows.map((window) => window.group))].map((group) => {
    const members = windows.filter((window) => window.group === group);
    return { key: group ?? "", label: headed ? members[0]?.group_label ?? null : null, windows: members };
  });
}

// Header visuals and accessibility text must share this bounded selector: the
// fixed window order first, then the bounded subset. The reader can add future
// windows, but the one-second header render stays concise and cannot serialize
// more state than the user sees. An entry with quota groups shows its first
// group only. A key that repeats there belongs to different groups, which
// cannot be told apart, so only one window is shown.
export function compactUsageWindows(provider: Pick<ProviderUsage, "windows">): readonly UsageWindow[] {
  const group = provider.windows.find((window) => window.group !== undefined)?.group;
  const windows = orderedUsageWindows(provider.windows.filter((window) => window.group === group));
  const repeated = group !== undefined && new Set(windows.map((window) => window.key)).size < windows.length;
  return windows.slice(0, repeated ? 1 : COMPACT_USAGE_WINDOW_LIMIT);
}

// The windows the top bar strip shows for one account. With the 5h window
// turned off, an account that reports no weekly window still shows it. The
// bound applies first, so no other window takes the place of the 5h one.
export function headerUsageWindows(
  provider: Pick<ProviderUsage, "windows">,
  showFiveHour: boolean,
): readonly UsageWindow[] {
  const windows = compactUsageWindows(provider);
  return showFiveHour || !windows.some((window) => window.key === "weekly")
    ? windows
    : windows.filter((window) => window.key !== "5h");
}

// The window that stays when a narrow top bar has room for one per account:
// weekly, else the lowest known remaining percentage (the first one in a tie).
export function narrowUsageWindow(windows: readonly UsageWindow[]): UsageWindow | undefined {
  return windows.find((window) => window.key === "weekly")
    ?? windows.reduce<UsageWindow | undefined>((lowest, window) => {
      if (!lowest) return window;
      const remaining = remainingUsagePercent(window.used_percent) ?? Infinity;
      const lowestRemaining = remainingUsagePercent(lowest.used_percent) ?? Infinity;
      return remaining < lowestRemaining ? window : lowest;
    }, undefined);
}

// Keep unmatched login labels out of the card and header.
export function usageAccountName(provider: Pick<ProviderUsage, "provider" | "account">): string | null {
  if (!provider.account) return null;
  return provider.provider === "agy" ? agyUsageNickname(provider.account) : provider.account;
}

// The account label the Usage cards and the header share: the name the account
// is switched by (a Codex nickname, or the token-authority profile a Claude
// account is saved under), else the entry's own account label (a Claude email).
export function usageAccountAlias(provider: Pick<ProviderUsage, "provider" | "account" | "switch_key">): string | null {
  return provider.switch_key ?? usageAccountName(provider);
}

// The header names an account by its alias. A per-host Claude entry without a
// profile is named by the first of its hosts in roster order (the edge host,
// then managed spokes). An entry that names no account (no alias, host or
// account label) falls back to the canonical display name, so the visible name
// matches the accessible name (providerDisplayName) instead of echoing whatever
// label the reader happened to report.
export function headerUsageName(
  provider: Pick<ProviderUsage, "provider" | "account" | "label" | "hosts" | "switch_key">,
): string {
  if (provider.switch_key) {
    return provider.switch_key;
  }
  if (provider.provider === "claude" && provider.hosts && provider.hosts.length > 0) {
    return provider.hosts[0] as string;
  }
  return usageAccountName(provider) ?? providerDisplayName(provider);
}

export interface UsageCardSelection {
  readonly isDefault: boolean;
  readonly switchable: boolean;
  readonly pending: boolean;
}

// Usage page cards of one provider: the card whose switch key is that
// provider's default is marked, and any other listed account can become the
// default while its controller is reachable. Entries without a switch key never
// switch.
export function usageCardSelection(
  provider: UsageProvider,
  defaults: {
    readonly activeAccount: string | null;
    readonly accounts: readonly string[];
    readonly reachable: boolean;
    readonly pendingAccount: string | null;
  },
): (entry: ProviderUsage) => UsageCardSelection {
  return (entry) => {
    const key = entry.provider === provider ? entry.switch_key ?? null : null;
    return {
      switchable: defaults.reachable && key !== null && defaults.accounts.includes(key),
      isDefault: key !== null && (defaults.activeAccount === null && provider === "agy"
        ? entry.current === true : key === defaults.activeAccount),
      pending: key !== null && key === defaults.pendingAccount,
    };
  };
}

type HeaderFallback = (entries: readonly ProviderUsage[], defaultKey: string | null) => ProviderUsage | null;

// When no entry carries the provider default, the header falls back per
// provider. The Codex default is unknown only while its controller is
// unavailable, so the most recently updated account stands in; a reported
// default without usage shows nothing. The Claude reader lists the configured
// default first, so the first labelled entry stands in.
const HEADER_FALLBACK: Readonly<Record<UsageProvider, HeaderFallback>> = {
  codex: (entries, defaultKey) => defaultKey
    ? null
    : entries.reduce<ProviderUsage | null>(
      (latest, entry) => latest === null || (entry.updated_at ?? -Infinity) > (latest.updated_at ?? -Infinity)
        ? entry
        : latest,
      null,
    ),
  claude: (entries) => entries.find((entry) => entry.account !== null) ?? entries[0] ?? null,
  agy: (entries) => entries.find(entry => entry.current) ?? entries[0] ?? null,
};

export function headerProviderEntry(
  providers: readonly ProviderUsage[],
  provider: UsageProvider,
  defaultKey: string | null = null,
): ProviderUsage | null {
  const entries = providers.filter((entry) => entry.provider === provider);
  return (defaultKey ? entries.find((entry) => entry.switch_key === defaultKey) : undefined)
    ?? (Object.hasOwn(HEADER_FALLBACK, provider)
      ? HEADER_FALLBACK[provider](entries, defaultKey)
      : entries[0] ?? null);
}

// Keep the original order for unsaved harnesses, then append unfamiliar IDs.
export function headerUsageOrder(providers: readonly ProviderUsage[], saved: readonly string[]) {
  const present = new Set(providers.map(entry => entry.provider));
  const order = new Set<string>([...saved, ...[...USAGE_PROVIDERS].reverse(), ...present]);
  return [...order].filter((id): id is UsageProvider => present.has(id as UsageProvider));
}

export function pickHeaderUsage(
  providers: readonly ProviderUsage[],
  defaults: Partial<Readonly<Record<UsageProvider, string | null>>> = {},
  preference: Pick<HeaderUsagePreference, "order" | "hidden"> = { order: [], hidden: [] },
): ProviderUsage[] {
  return headerUsageOrder(providers, preference.order).flatMap((provider) => {
    if (preference.hidden.includes(provider)) return [];
    const entry = headerProviderEntry(providers, provider, defaults[provider] ?? null);
    return entry ? [entry] : [];
  });
}

// Safe one-line context for the compact header. The reader contract limits
// error/note to non-secret human-readable strings; prefer the explicit provider
// error, then a stale/no-window note. Healthy providers need no extra tooltip.
export function providerReasonMessage(
  provider: Pick<ProviderUsage, "label" | "provider" | "reason_code">,
): string | null {
  const label = providerDisplayName(provider);
  const messages: Record<ProviderUsageReason, string> = {
    auth_required: `Sign in to ${label} to view usage.`,
    auth_expired: `Your ${label} sign-in has expired. Sign in again.`,
    billing_past_due: `Your ${label} subscription payment is past due. Pay the overdue invoice to restore access, or contact your company admin.`,
    subscription_inactive: `Your ${label} subscription is inactive. Renew it or contact your company admin to restore access.`,
    organization_disabled: provider.provider === "claude"
      ? "Your organization has disabled Claude access. Use an Anthropic API key instead, or contact your company admin to restore access."
      : `Your organization has disabled ${label} access. Contact your company admin to restore access.`,
    permission_denied: `Your account does not have access to ${label}. Contact your company admin.`,
    rate_limited: `${label} usage is temporarily rate limited. Try again later.`,
    service_unavailable: `${label} usage is unavailable right now.`,
    timeout: `${label} usage refresh timed out.`,
    unknown: `Unknown error. ${label} usage is unavailable right now.`,
  };
  return provider.reason_code ? messages[provider.reason_code] ?? null : null;
}

const RATE_LIMIT_FRESH_USAGE_SECONDS = 15 * 60;

export function isFreshRateLimitedUsage(provider: ProviderUsage, now: number): boolean {
  return provider.ok && provider.stale && provider.retained === true && provider.windows.length > 0
    && provider.reason_code === "rate_limited" && provider.updated_at !== null
    && Number.isFinite(provider.updated_at) && Number.isFinite(now)
    && now / 1000 - provider.updated_at >= 0
    && now / 1000 - provider.updated_at <= RATE_LIMIT_FRESH_USAGE_SECONDS;
}

export function providerUsageStatus(provider: ProviderUsage, now: number): string | null {
  if (isFreshRateLimitedUsage(provider, now)) return null;
  // Both a missing installation and a failed read use service_unavailable.
  if (provider.provider === "agy" && provider.reason_code === "service_unavailable"
    && provider.error === "Agy is not installed.") return provider.error;
  const reasonMessage = providerReasonMessage(provider);
  if (!provider.ok) {
    return reasonMessage ?? provider.error ?? "Unknown error. Usage unavailable for this provider";
  }
  if (provider.windows.length === 0) {
    return reasonMessage ?? provider.note ?? "No usage windows reported";
  }
  if (provider.stale) {
    return reasonMessage ?? provider.note ?? "Usage may be stale";
  }
  return null;
}

export type ProviderUsagePresentationKind = "windows" | "expired" | "unavailable" | "current-empty";

export interface ProviderUsagePresentation {
  readonly kind: ProviderUsagePresentationKind;
  readonly compactStatus: string | null;
  readonly status: string | null;
  readonly freshness: string | null;
  readonly warn: boolean;
  readonly retainedStatus?: RetainedUsageStatusText;
}

export interface RetainedUsageStatusText {
  readonly age: string;
  readonly refresh: string | null;
}

const USAGE_MAX_DISPLAY_AGE_SECONDS = 600;
const USAGE_MAX_RETAINED_AGE_SECONDS = 6 * 60 * 60;
const USAGE_FUTURE_TOLERANCE_SECONDS = 5;
const MAX_DATE_EPOCH_SECONDS = 8_640_000_000_000;

// Reader responses and retained last-good snapshots can outlive the poll that
// produced them. Re-project display eligibility from updated_at on every shared
// clock tick so both UI surfaces enforce the same exact boundary independently
// of reader reachability or poll completion. Keep all safe diagnostic context;
// only quota windows become ineligible. Missing/non-finite timestamps and clock
// skew beyond the reader/CLI five-second tolerance fail closed.
export function projectProviderUsageForDisplay(provider: ProviderUsage, nowMs: number): ProviderUsage {
  const updatedAt = provider.updated_at;
  const updatedAtSafe = updatedAt !== null
    && Number.isFinite(updatedAt)
    && Math.abs(updatedAt) <= MAX_DATE_EPOCH_SECONDS;
  const ageSeconds = Number.isFinite(nowMs) && updatedAtSafe
    ? nowMs / 1000 - updatedAt
    : null;
  const validAge = ageSeconds !== null && ageSeconds >= -USAGE_FUTURE_TOLERANCE_SECONDS;
  const withinDisplayAge = validAge
    && ageSeconds < USAGE_MAX_DISPLAY_AGE_SECONDS;
  const retained = provider.retained === true;
  if (withinDisplayAge && !retained) {
    return provider;
  }
  const keepRetainedWindows = retained && validAge && ageSeconds < USAGE_MAX_RETAINED_AGE_SECONDS;
  return {
    ...provider,
    stale: true,
    windows: keepRetainedWindows
      ? provider.windows.filter((window) => window.resets_at === null || window.resets_at > nowMs / 1000)
      : [],
    // The opt-in extends quota windows only. Reset eligibility still expires
    // on the normal schedule.
    ...(!withinDisplayAge && provider.limit_resets !== undefined ? { limit_resets: null } : {}),
    updated_at: updatedAtSafe ? updatedAt : null,
  };
}

const COMPACT_REASON_STATUS: Record<ProviderUsageReason, string> = {
  auth_required: "Sign in",
  auth_expired: "Sign in",
  billing_past_due: "Billing issue",
  subscription_inactive: "Inactive",
  organization_disabled: "Disabled",
  permission_denied: "No access",
  rate_limited: "Rate limited",
  service_unavailable: "Unavailable",
  timeout: "Timed out",
  unknown: "Unavailable",
};

function providerUsageKind(provider: ProviderUsage): ProviderUsagePresentationKind {
  if (provider.windows.length > 0 && (provider.ok || provider.retained === true)) {
    return "windows";
  }
  if (!provider.ok) {
    return provider.stale ? "expired" : "unavailable";
  }
  return provider.stale ? "expired" : "current-empty";
}

// One classification owns the compact label, full-card status, timestamp
// wording, and warning treatment. Empty windows are authoritative, but only a
// reader-marked stale result proves expiry; a fresh successful empty response
// is a valid current check and must stay neutral.
export function providerUsagePresentation(provider: ProviderUsage, now: number): ProviderUsagePresentation {
  const kind = providerUsageKind(provider);
  const retained = kind === "windows" && provider.retained === true && provider.updated_at !== null;
  let compactStatus: string | null = null;
  if (kind !== "windows") {
    // Agy quota that cannot be read is unknown, never a number.
    compactStatus = provider.provider === "agy"
      ? "Unknown"
      : provider.reason_code
      ? COMPACT_REASON_STATUS[provider.reason_code]
      : kind === "expired"
        ? "Expired"
        : kind === "unavailable"
          ? "Unavailable"
          : "No windows";
  }

  let freshness: string | null = null;
  if (!retained && provider.updated_at !== null) {
    const prefix = kind === "expired" ? "last success" : kind === "windows" ? "updated" : "checked";
    freshness = `${prefix} ${relativeEpochSeconds(provider.updated_at, now)}`;
  }

  let retainedStatus: RetainedUsageStatusText | undefined;
  if (retained) {
    const backoffUntil = provider.backoff_until;
    const countdown = backoffUntil !== undefined && Number.isFinite(backoffUntil)
      && Math.abs(backoffUntil) <= MAX_DATE_EPOCH_SECONDS
      ? formatResetCountdown(backoffUntil, now)
      : null;
    retainedStatus = {
      age: relativeEpochSeconds(provider.updated_at, now),
      refresh: countdown === null ? null : countdown === "now" ? "Refresh due" : `Refresh in ${countdown}`,
    };
  }

  return {
    kind,
    compactStatus,
    status: providerUsageStatus(provider, now),
    freshness,
    warn: !isFreshRateLimitedUsage(provider, now)
      && (kind === "expired" || kind === "unavailable" || provider.stale || retained || provider.reason_code !== null),
    ...(retainedStatus ? { retainedStatus } : {}),
  };
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

// Canonical user-visible name for the three known providers; unknown providers
// fall back to their reported label. Single source so the badge, Usage card,
// header and picker all agree on the display name regardless of the label a
// reader or machine happens to report.
export function providerDisplayName(provider: Pick<ProviderUsage, "label" | "provider">): string {
  if (provider.provider === "claude") {
    return "Claude";
  }
  if (provider.provider === "codex") {
    return "Codex";
  }
  if (provider.provider === "agy") {
    return "Antigravity";
  }
  return provider.label || provider.provider || "Provider";
}

function compactProviderName(provider: Pick<ProviderUsage, "label" | "provider">): string {
  if (
    provider.provider === "claude"
    || provider.provider === "codex"
    || provider.provider === "agy"
  ) {
    return providerDisplayName(provider);
  }
  return compactAccessibleFragment(provider.label || provider.provider || "Provider", COMPACT_PROVIDER_LIMIT);
}

function compactReasonStatus(provider: Pick<ProviderUsage, "reason_code">): string | null {
  return provider.reason_code ? COMPACT_REASON_STATUS[provider.reason_code] ?? "Unavailable" : null;
}

// The outer header button owns focus, so its accessible name must carry the
// provider/account identity and state that a descendant title cannot expose.
export function providerUsageAccessibleSummary(provider: ProviderUsage, now: number): string {
  const presentation = providerUsagePresentation(provider, now);
  const providerName = compactProviderName(provider);
  const alias = provider.switch_key ?? null;
  const host = provider.provider === "claude" && !alias ? provider.hosts?.[0] : undefined;
  const account = alias ?? usageAccountName(provider);
  const identity = host
    ? `${providerName} on ${compactAccessibleFragment(host, COMPACT_ACCOUNT_LIMIT) || "host"}`
    : account
      ? `${providerName} account ${compactAccessibleFragment(account, COMPACT_ACCOUNT_LIMIT) || "Account"}`
      : providerName;
  const windows = presentation.kind === "windows" ? compactUsageWindows(provider) : [];
  const group = compactAccessibleFragment(windows[0]?.group_label ?? "", COMPACT_WINDOW_LABEL_LIMIT);
  const parts: string[] = [];

  if (presentation.retainedStatus) {
    parts.push(`Stale, ${presentation.retainedStatus.age}`);
    if (presentation.retainedStatus.refresh) {
      parts.push(presentation.retainedStatus.refresh);
    }
  }
  if (presentation.kind === "windows") {
    parts.push(...windows.map((window) => {
      const remaining = remainingUsagePercent(window.used_percent);
      const value = remaining === null ? "unknown" : `${remaining}% left`;
      const label = compactAccessibleFragment(window.label, COMPACT_WINDOW_LABEL_LIMIT) || "Window";
      return `${label} ${value}`;
    }));
    const reason = isFreshRateLimitedUsage(provider, now)
      ? null
      : compactReasonStatus(provider);
    const state = reason ?? (provider.stale && !presentation.retainedStatus ? "Stale" : null);
    if (state) {
      parts.push(state);
    }
  } else if (presentation.compactStatus) {
    parts.push(presentation.compactStatus);
  }
  if (presentation.freshness) {
    parts.push(`${presentation.freshness[0]?.toUpperCase() ?? ""}${presentation.freshness.slice(1)}`);
  }
  return compactAccessibleFragment(
    `${identity}${group ? `, ${group} quota` : ""}: ${parts.map(sentence).join(" ")}`,
    COMPACT_PROVIDER_SUMMARY_LIMIT,
  );
}

// Retain the fixed action at the end while bounding the dynamic body. The
// caller normally passes pickHeaderUsage(), but this seam also defends its own
// provider count for tests and future call sites.
export function headerUsageAccessibleLabel(providers: readonly ProviderUsage[], now: number): string {
  const prefix = "Usage. ";
  const suffix = " Open Usage details.";
  const bodyLimit = HEADER_USAGE_ACCESSIBLE_LABEL_LIMIT - prefix.length - suffix.length;
  const body = compactAccessibleFragment(
    providers
      .slice(0, COMPACT_USAGE_PROVIDER_LIMIT)
      .map((provider) => providerUsageAccessibleSummary(provider, now))
      .join(" "),
    bodyLimit,
  );
  return `${prefix}${body}${suffix}`;
}

// Presentation order for the full Usage page: Claude first, then Codex, then
// agy, then any other provider — matching the header widget's Claude-first order (see
// pickHeaderUsage). The reader payload's order is not guaranteed, so the page
// imposes its own. Inside a provider, accounts that cannot be used (see
// UNUSABLE_USAGE_REASONS) and accounts the host marks as paused sort last,
// after every working account. The other accounts come by the weekly window's
// reset timestamp, soonest first, so the account whose quota frees up next
// reads first; accounts without a known weekly reset go after those with one
// but before the moved accounts. The moved accounts keep the same
// weekly-reset order among themselves. The stable sort keeps the reader's
// relative order for ties. A Map (not a plain object) is used for the rank
// lookup so a reader-supplied provider name like "toString" can't resolve to
// an inherited member and poison the comparator with a non-number.
const PROVIDER_ORDER = new Map<string, number>([
  ["claude", 0],
  ["codex", 1],
  ["agy", 2],
]);

// Reason codes that mean the account cannot be used right now: the sign-in is
// required or expired, the subscription is inactive or past due, the
// organization is disabled, or the account has no permission. Such an account
// sorts last within its provider even while a cached window still carries a
// reset time. Temporary read failures (rate_limited, timeout,
// service_unavailable, unknown, null) do not move an account.
const UNUSABLE_USAGE_REASONS = new Set<ProviderUsageReason>([
  "auth_required",
  "auth_expired",
  "subscription_inactive",
  "billing_past_due",
  "organization_disabled",
  "permission_denied",
]);

// An account the host marks as paused, or whose reason code says it cannot be
// used, sorts last within its provider. Both share one rank, so the paused and
// unusable accounts keep the weekly-reset order among themselves.
function unusableUsageRank(provider: ProviderUsage): number {
  return provider.paused === true
    || (provider.reason_code !== null && UNUSABLE_USAGE_REASONS.has(provider.reason_code))
    ? 1
    : 0;
}

// The weekly window's reset timestamp in epoch seconds — the same value the
// Weekly bar renders as "resets in …". Null when the provider reports no
// weekly window or no known reset time; the 5h window never affects the order.
// With quota groups, this is the first group that reports a weekly window.
function weeklyResetAt(provider: ProviderUsage): number | null {
  const weekly = provider.windows.find((window) => window.key === "weekly");
  const resetsAt = weekly?.resets_at;
  return typeof resetsAt === "number" && Number.isFinite(resetsAt) ? resetsAt : null;
}

export function orderUsageProviders(providers: readonly ProviderUsage[]): ProviderUsage[] {
  const rank = (p: ProviderUsage): number => PROVIDER_ORDER.get(p.provider) ?? 3;
  return [...providers].sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) {
      return byRank;
    }
    const byUnusable = unusableUsageRank(a) - unusableUsageRank(b);
    if (byUnusable !== 0) {
      return byUnusable;
    }
    const resetA = weeklyResetAt(a);
    const resetB = weeklyResetAt(b);
    if (resetA === null || resetB === null) {
      // Unknown weekly resets sort last, in payload order.
      return resetA === null && resetB === null ? 0 : resetA === null ? 1 : -1;
    }
    return resetA - resetB;
  });
}

// Convert the reader's consumed percentage into the battery-style capacity the
// UI presents. codex-cli diag rounds the remaining value, so the text, bar
// width, accessible name, and threshold color all share the same integer.
export function remainingUsagePercent(usedPercent: number | null): number | null {
  if (usedPercent === null || !Number.isFinite(usedPercent)) {
    return null;
  }
  return Math.round(100 - Math.max(0, Math.min(100, usedPercent)));
}

// codex-cli diag remaining-capacity bands: cyan-green at 80%+, green at 60%+,
// sand at 40%+, orange at 20%+, red below 20%, and gray when fully depleted.
// Unknown values stay neutral and render with an empty bar.
export function usageMeterLevel(
  remainingPercent: number | null,
): "" | "empty" | "plenty" | "good" | "fair" | "low" | "critical" {
  if (remainingPercent === null) {
    return "";
  }
  if (remainingPercent <= 0) {
    return "empty";
  }
  if (remainingPercent >= 80) {
    return "plenty";
  }
  if (remainingPercent >= 60) {
    return "good";
  }
  if (remainingPercent >= 40) {
    return "fair";
  }
  if (remainingPercent >= 20) {
    return "low";
  }
  return "critical";
}
