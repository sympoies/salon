import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { Window } from "happy-dom";
import { act, createElement, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  providerUsagePresentation,
  providerUsageAccessibleSummary,
  projectProviderUsageForDisplay,
  orderUsageProviders,
  usageCardSelection,
  headerUsageName,
  usageAccountAlias,
  pickHeaderUsage,
  providerDisplayName,
  providerUsageStatus,
  remainingUsagePercent,
  usageMeterLevel,
  shortWindowLabel,
  windowTitle,
} from "../src/headerUsageModel.ts";
import type { ProviderUsage, UsageWindow } from "../src/api.ts";
import type { Session } from "../src/types.ts";
import { createUiSsrHarness, renderComponent } from "./support/ssr.ts";
import { assertNoElement } from "./support/domAssert.ts";
import { uiSource, uiStyles } from "./support/source.ts";

function usageWindow(over: Partial<UsageWindow>): UsageWindow {
  return { key: "5h", label: "5h", used_percent: null, window_minutes: null, resets_at: null, ...over };
}

// The weekly window carries the same stable key the UI labels it by; its
// resets_at is the value the Weekly bar renders as "resets in …".
function weeklyWindow(resetsAt: number | null): UsageWindow {
  return usageWindow({ key: "weekly", label: "Weekly", resets_at: resetsAt });
}

const componentSource = uiSource("HeaderUsage.tsx");
const dashboardSource = uiSource("Dashboard.tsx");
const css = uiStyles();
const ssr = createUiSsrHarness();

after(async () => {
  await ssr.close();
});

// Like the edge normalizer, a fixture names its switch key: the Codex nickname,
// or the Claude token-authority profile.
function provider(over: Partial<ProviderUsage>): ProviderUsage {
  const entry: ProviderUsage = {
    provider: "codex",
    account: null,
    label: "Codex",
    ok: true,
    stale: false,
    plan: null,
    windows: [],
    updated_at: null,
    note: null,
    error: null,
    reason_code: null,
    ...over,
  };
  const switchKey = entry.switch_key ?? (entry.provider === "codex" ? entry.account ?? undefined : entry.profile);
  return switchKey === undefined ? entry : { ...entry, switch_key: switchKey };
}

function decodeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

test("top bar settings persist order and visibility, including an empty strip and new harnesses", async () => {
  const { DashboardUsageProvider, HeaderUsageReadout } = await ssr.loadModule<typeof import("../src/HeaderUsage.tsx")>("/src/HeaderUsage.tsx");
  const { HeaderUsageSettings } = await ssr.loadModule<typeof import("../src/HeaderUsageSettings.tsx")>("/src/HeaderUsageSettings.tsx");
  const window = new Window({ url: "https://console.example.test" });
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div");
  const root = createRoot(container);
  const providers = [provider({ account: "blue" }), provider({ account: "green" }), provider({ provider: "claude", label: "Claude" })];
  const fetcher = async () => ({ providers, reachable: true });
  const render = (key: number) => act(async () => {
    root.render(createElement(DashboardUsageProvider, { key, fetcher, children: [
      createElement(HeaderUsageReadout, { key: "header", providers, now: 0, onOpen() {} }),
      createElement(HeaderUsageSettings, { key: "settings" }),
    ] }));
  });
  const shown = () => [...container.querySelectorAll<HTMLElement>(".hu-provider")].map(el => el.dataset.provider);
  const click = (selector: string) => act(async () => { container.querySelector<HTMLElement>(selector)!.click(); });
  try {
    await render(1);
    assert.deepEqual(shown(), ["claude", "codex"]);
    assert.equal(container.querySelectorAll("[data-reorder-key] input:checked").length, 2);
    await click('[aria-label="Move Codex left"]');
    assert.deepEqual(shown(), ["codex", "claude"]);
    await click('[data-reorder-key="claude"] input');
    await render(2);
    assert.deepEqual(shown(), ["codex"]);
    await click('[data-reorder-key="codex"] input');
    assertNoElement(container, ".header-usage");
    providers.unshift(provider({ provider: "future" as ProviderUsage["provider"], label: "Future" }));
    await render(3);
    assert.deepEqual(shown(), ["future"]);
    await click('[data-reorder-key="claude"] input');
    await click('[data-reorder-key="codex"] input');
    assert.deepEqual(shown(), ["codex", "claude", "future"]);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    await window.happyDOM.close();
  }
});

test("top bar settings show each harness mark between its checkbox and name", async () => {
  const { DashboardUsageProvider } = await ssr.loadModule<typeof import("../src/HeaderUsage.tsx")>("/src/HeaderUsage.tsx");
  const { HeaderUsageSettings } = await ssr.loadModule<typeof import("../src/HeaderUsageSettings.tsx")>("/src/HeaderUsageSettings.tsx");
  const window = new Window({ url: "https://console.example.test" });
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = window.document.createElement("div");
  const root = createRoot(container);
  const providers = [provider({ provider: "agy", label: "Antigravity" }), provider({}), provider({ provider: "claude", label: "Claude" })];
  try {
    await act(async () => root.render(createElement(DashboardUsageProvider, { fetcher: async () => ({ providers, reachable: true }), children: createElement(HeaderUsageSettings) })));
    const rows = [...container.querySelectorAll<HTMLElement>("[data-reorder-key] label")];
    assert.deepEqual(rows.map(row => [...row.children].map(child => child.tagName === "INPUT" ? "checkbox" : child.className.split(" ").slice(0, 2).join(" "))),
      ["claude", "codex", "agy"].map(agent => ["checkbox", `agent-badge ${agent}`, "settings-editor-name"]));
    assert.deepEqual(rows.map(row => row.querySelector(".settings-editor-name")?.textContent), ["Claude", "Codex", "Antigravity"]);
    assert.ok(rows.every(row => row.querySelector(".agent-badge svg")));
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    await window.happyDOM.close();
  }
});

test("pickHeaderUsage shows Claude and only the most-recently-updated codex account", () => {
  const claude = provider({ provider: "claude", label: "Claude", updated_at: 100 });
  const a1 = provider({ account: "acct-a", updated_at: 100 });
  const a2 = provider({ account: "acct-b", updated_at: 300 }); // most recent -> active
  const a3 = provider({ account: "acct-c", updated_at: 200 });
  const picked = pickHeaderUsage([a1, claude, a2, a3]);
  // Claude first, then the single active codex account.
  assert.deepEqual(
    picked.map((p) => `${p.provider}:${p.account ?? ""}`),
    ["claude:", "codex:acct-b"],
  );
});

test("pickHeaderUsage prefers the authoritative provider default over the recency heuristic", () => {
  const olderDefault = provider({ account: "acct-a", updated_at: 100 });
  const newerOther = provider({ account: "acct-b", updated_at: 300 });
  assert.deepEqual(
    pickHeaderUsage([newerOther, olderDefault], { codex: "acct-a" }).map((p) => p.account),
    ["acct-a"],
  );
});

test("orderUsageProviders sorts Claude ahead of Codex, then other providers", () => {
  const claude = provider({ provider: "claude", label: "Claude" });
  const c1 = provider({ account: "acct-a" });
  const c2 = provider({ account: "acct-b" });
  const other = provider({ provider: "gemini", label: "Gemini" });
  // Reader delivers Codex-first; the page must present Claude first.
  const ordered = orderUsageProviders([c1, other, claude, c2]);
  assert.deepEqual(
    ordered.map((p) => `${p.provider}:${p.account ?? ""}`),
    ["claude:", "codex:acct-a", "codex:acct-b", "gemini:"],
  );
});

test("orderUsageProviders is a stable, non-mutating sort", () => {
  // Rank-differing, pre-unsorted input with the equal-rank Codex pair split
  // around Claude, so both properties are load-bearing: a correct stable sort
  // moves Claude ahead while keeping acct-a before acct-b, and leaves the
  // caller's array untouched.
  const input = [
    provider({ account: "acct-a" }),
    provider({ provider: "claude", label: "Claude" }),
    provider({ account: "acct-b" }),
  ];
  const ordered = orderUsageProviders(input);
  assert.deepEqual(
    ordered.map((p) => `${p.provider}:${p.account ?? ""}`),
    ["claude:", "codex:acct-a", "codex:acct-b"],
  );
  // New array; the input keeps its original order.
  assert.notEqual(ordered, input);
  assert.deepEqual(
    input.map((p) => `${p.provider}:${p.account ?? ""}`),
    ["codex:acct-a", "claude:", "codex:acct-b"],
  );
});

test("orderUsageProviders tolerates reserved-word provider names without poisoning the sort", () => {
  // A malformed reader payload could name a provider "toString"/"constructor";
  // the Map-backed lookup must yield the default rank, not an inherited function,
  // so the comparator stays numeric and the entry sorts after known providers.
  const claude = provider({ provider: "claude", label: "Claude" });
  const weird = provider({ provider: "toString", label: "toString" });
  const codex = provider({ account: "acct-a" });
  const ordered = orderUsageProviders([weird, codex, claude]);
  assert.deepEqual(
    ordered.map((p) => p.provider),
    ["claude", "codex", "toString"],
  );
});

test("orderUsageProviders orders accounts within a provider by soonest weekly reset", () => {
  const later = provider({ provider: "claude", label: "Claude", account: "acct-later", windows: [weeklyWindow(3000)] });
  const soonest = provider({ provider: "claude", label: "Claude", account: "acct-soonest", windows: [weeklyWindow(1000)] });
  const middle = provider({ provider: "claude", label: "Claude", account: "acct-middle", windows: [weeklyWindow(2000)] });
  const ordered = orderUsageProviders([later, soonest, middle]);
  assert.deepEqual(
    ordered.map((p) => p.account),
    ["acct-soonest", "acct-middle", "acct-later"],
  );
});

test("orderUsageProviders keeps provider grouping ahead of the weekly-reset order", () => {
  // Claude has the latest weekly reset yet must still come first; Codex and
  // other-provider accounts keep their rank and order among themselves by
  // weekly reset.
  const claude = provider({ provider: "claude", label: "Claude", account: "acct-claude", windows: [weeklyWindow(9000)] });
  const codexSoon = provider({ account: "acct-codex-soon", windows: [weeklyWindow(1000)] });
  const codexLater = provider({ account: "acct-codex-later", windows: [weeklyWindow(5000)] });
  const other = provider({ provider: "gemini", label: "Gemini", account: "acct-other", windows: [weeklyWindow(500)] });
  const ordered = orderUsageProviders([codexLater, other, claude, codexSoon]);
  assert.deepEqual(
    ordered.map((p) => `${p.provider}:${p.account ?? ""}`),
    ["claude:acct-claude", "codex:acct-codex-soon", "codex:acct-codex-later", "gemini:acct-other"],
  );
});

test("orderUsageProviders puts accounts without a known weekly reset last within their provider", () => {
  const known = provider({ provider: "claude", label: "Claude", account: "acct-known", windows: [weeklyWindow(2000)] });
  // A 5h reset does not stand in for the weekly window.
  const noWeeklyWindow = provider({ provider: "claude", label: "Claude", account: "acct-no-weekly", windows: [usageWindow({ resets_at: 500 })] });
  const nullReset = provider({ provider: "claude", label: "Claude", account: "acct-null-reset", windows: [weeklyWindow(null)] });
  const ordered = orderUsageProviders([noWeeklyWindow, nullReset, known]);
  assert.deepEqual(
    ordered.map((p) => p.account),
    ["acct-known", "acct-no-weekly", "acct-null-reset"],
  );
});

test("orderUsageProviders keeps payload order when weekly resets tie", () => {
  const first = provider({ provider: "claude", label: "Claude", account: "acct-first", windows: [weeklyWindow(1000)] });
  const second = provider({ provider: "claude", label: "Claude", account: "acct-second", windows: [weeklyWindow(1000)] });
  const third = provider({ provider: "claude", label: "Claude", account: "acct-third", windows: [weeklyWindow(1000)] });
  const ordered = orderUsageProviders([third, first, second]);
  assert.deepEqual(
    ordered.map((p) => p.account),
    ["acct-third", "acct-first", "acct-second"],
  );
});

test("orderUsageProviders ignores the 5h window when ordering accounts", () => {
  // acct-a's 5h window resets sooner, but its weekly window resets later, so
  // acct-b (earlier weekly reset) must come first.
  const acctA = provider({
    provider: "claude",
    label: "Claude",
    account: "acct-a",
    windows: [usageWindow({ key: "5h", label: "5h", resets_at: 100 }), weeklyWindow(9000)],
  });
  const acctB = provider({
    provider: "claude",
    label: "Claude",
    account: "acct-b",
    windows: [usageWindow({ key: "5h", label: "5h", resets_at: 8000 }), weeklyWindow(2000)],
  });
  const ordered = orderUsageProviders([acctA, acctB]);
  assert.deepEqual(
    ordered.map((p) => p.account),
    ["acct-b", "acct-a"],
  );
});

test("orderUsageProviders sorts accounts with unusable reason codes last within their provider", () => {
  // An account whose sign-in failed or whose subscription cannot be used keeps
  // its place while a cached window still carries a reset time; it must sort
  // after every working account of the provider instead. The moved accounts
  // keep the weekly-reset order among themselves.
  const workingEarly = provider({ account: "acct-working-early", windows: [weeklyWindow(5000)] });
  const workingLate = provider({ account: "acct-working-late", windows: [weeklyWindow(9000)] });
  const authRequired = provider({ account: "acct-auth-required", ok: false, reason_code: "auth_required", windows: [weeklyWindow(1000)] });
  const authExpired = provider({ account: "acct-auth-expired", ok: false, reason_code: "auth_expired", windows: [weeklyWindow(2000)] });
  const subscriptionInactive = provider({ account: "acct-sub-inactive", ok: false, reason_code: "subscription_inactive", windows: [weeklyWindow(3000)] });
  const billingPastDue = provider({ account: "acct-billing", ok: false, reason_code: "billing_past_due", windows: [weeklyWindow(4000)] });
  const organizationDisabled = provider({ account: "acct-org-disabled", ok: false, reason_code: "organization_disabled", windows: [weeklyWindow(6000)] });
  const permissionDenied = provider({ account: "acct-no-access", ok: false, reason_code: "permission_denied", windows: [weeklyWindow(7000)] });
  const ordered = orderUsageProviders([
    organizationDisabled, workingLate, authRequired, workingEarly,
    authExpired, subscriptionInactive, billingPastDue, permissionDenied,
  ]);
  assert.deepEqual(
    ordered.map((p) => p.account),
    [
      "acct-working-early", "acct-working-late",
      "acct-auth-required", "acct-auth-expired", "acct-sub-inactive",
      "acct-billing", "acct-org-disabled", "acct-no-access",
    ],
  );
});

test("orderUsageProviders places accounts without a known weekly reset before moved accounts", () => {
  // A working account with no known weekly reset stays after working accounts
  // with a reset but ahead of any account moved last, even one whose cached
  // weekly window resets soonest.
  const working = provider({ account: "acct-working", windows: [weeklyWindow(5000)] });
  const noReset = provider({ account: "acct-no-reset", windows: [] });
  const authExpired = provider({ account: "acct-auth-expired", ok: false, reason_code: "auth_expired", windows: [weeklyWindow(1000)] });
  const ordered = orderUsageProviders([authExpired, noReset, working]);
  assert.deepEqual(
    ordered.map((p) => p.account),
    ["acct-working", "acct-no-reset", "acct-auth-expired"],
  );
});

test("orderUsageProviders sorts paused accounts last within their provider", () => {
  // A paused account stays visible but sorts last even while a cached weekly
  // window still carries the soonest reset. Paused accounts share the last
  // group with unusable reason codes and keep the weekly-reset order among
  // themselves; a working account without a known weekly reset stays ahead.
  const working = provider({ account: "acct-working", ok: true, windows: [weeklyWindow(5000)] });
  const workingNoReset = provider({ account: "acct-working-no-reset", ok: true, windows: [] });
  const paused = provider({ account: "acct-paused", ok: true, paused: true, windows: [weeklyWindow(1000)] });
  const authExpired = provider({ account: "acct-auth-expired", ok: false, reason_code: "auth_expired", windows: [weeklyWindow(2000)] });
  const pausedNoReset = provider({ account: "acct-paused-no-reset", paused: true, windows: [] });
  const ordered = orderUsageProviders([paused, authExpired, pausedNoReset, workingNoReset, working]);
  assert.deepEqual(
    ordered.map((p) => p.account),
    ["acct-working", "acct-working-no-reset", "acct-paused", "acct-auth-expired", "acct-paused-no-reset"],
  );
});

test("orderUsageProviders keeps accounts with transient read failures in weekly-reset order", () => {
  // A temporary read failure (rate limited, timeout, service unavailable,
  // unknown, or no reason code) does not move an account: the weekly-reset
  // order applies as if the reason code were absent.
  const rateLimited = provider({ account: "acct-rate-limited", ok: false, reason_code: "rate_limited", windows: [weeklyWindow(1000)] });
  const timeout = provider({ account: "acct-timeout", ok: false, reason_code: "timeout", windows: [weeklyWindow(2000)] });
  const unavailable = provider({ account: "acct-unavailable", ok: false, reason_code: "service_unavailable", windows: [weeklyWindow(3000)] });
  const noReason = provider({ account: "acct-no-reason", windows: [weeklyWindow(4000)] });
  const working = provider({ account: "acct-working", windows: [weeklyWindow(5000)] });
  const unknown = provider({ account: "acct-unknown", ok: false, reason_code: "unknown", windows: [weeklyWindow(null)] });
  const ordered = orderUsageProviders([working, unknown, unavailable, noReason, rateLimited, timeout]);
  assert.deepEqual(
    ordered.map((p) => p.account),
    ["acct-rate-limited", "acct-timeout", "acct-unavailable", "acct-no-reason", "acct-working", "acct-unknown"],
  );
});

test("orderUsageProviders keeps provider grouping ahead of the unusable-account order and leaves header selection unchanged", () => {
  // An unusable Claude account stays in the Claude group, ahead of every
  // working Codex account: the reason code only reorders accounts inside one
  // provider. The header still selects the provider default by its own rule,
  // independent of the Usage page order.
  const claudeUnusable = provider({ provider: "claude", label: "Claude", account: "acct-claude-out", ok: false, reason_code: "auth_expired", windows: [weeklyWindow(9000)] });
  const codexWorking = provider({ account: "acct-codex", windows: [weeklyWindow(1000)] });
  const codexFailed = provider({ account: "acct-codex-failed", ok: false, reason_code: "auth_required", windows: [weeklyWindow(500)] });
  const ordered = orderUsageProviders([codexFailed, claudeUnusable, codexWorking]);
  assert.deepEqual(
    ordered.map((p) => `${p.provider}:${p.account ?? ""}`),
    ["claude:acct-claude-out", "codex:acct-codex", "codex:acct-codex-failed"],
  );
  assert.deepEqual(
    pickHeaderUsage([codexFailed, claudeUnusable, codexWorking], { codex: "acct-codex" }).map((p) => `${p.provider}:${p.account ?? ""}`),
    ["claude:acct-claude-out", "codex:acct-codex"],
  );
});

test("pickHeaderUsage tolerates missing providers and null timestamps", () => {
  assert.deepEqual(pickHeaderUsage([]), []);
  assert.equal(pickHeaderUsage([provider({ provider: "claude", account: null })]).length, 1);
  assert.equal(pickHeaderUsage([provider({ account: "x", updated_at: null })]).length, 1);
});

test("providerUsageStatus exposes safe error and stale-note context", () => {
  assert.equal(
    providerUsageStatus(provider({ ok: false, error: "token expired" }), 0),
    "token expired",
  );
  assert.equal(
    providerUsageStatus(provider({ stale: true, note: "Claude refresh timed out" }), 0),
    "Claude refresh timed out",
  );
  assert.equal(
    providerUsageStatus(provider({ windows: [usageWindow({ used_percent: 10 })] }), 0),
    null,
  );
  assert.equal(
    providerUsageStatus(provider({
      provider: "codex",
      label: "Codex",
      ok: false,
      error: null,
      reason_code: "auth_expired",
    }), 0),
    "Your Codex sign-in has expired. Sign in again.",
  );
});

test("fresh retained rate-limited usage hides the warning through fifteen minutes", () => {
  const now = 1_784_025_200_000;
  const entry = provider({
    ok: true, stale: true, retained: true,
    windows: [usageWindow({ used_percent: 42 })],
    reason_code: "rate_limited", backoff_until: now / 1000 + 35,
  });
  const statusAt = (ageSeconds: number, overrides: Partial<ProviderUsage> = {}) =>
    providerUsagePresentation({ ...entry, updated_at: now / 1000 - ageSeconds, ...overrides }, now);
  const warning = "Codex usage is temporarily rate limited. Try again later.";

  assert.equal(statusAt(9 * 60).status, null);
  assert.equal(statusAt(9 * 60).warn, false);
  assert.equal(statusAt(9 * 60).compactStatus, null);
  assert.doesNotMatch(providerUsageAccessibleSummary({ ...entry, updated_at: now / 1000 - 9 * 60 }, now), /Rate limited/);
  assert.match(providerUsageAccessibleSummary({ ...entry, updated_at: now / 1000 - 16 * 60 }, now), /Rate limited/);
  assert.deepEqual(statusAt(9 * 60).retainedStatus, { age: "9m ago", refresh: "Refresh in 35s" });
  assert.equal(statusAt(15 * 60).status, null);
  assert.equal(statusAt(15 * 60 + 1).status, warning);
  assert.equal(statusAt(16 * 60).status, warning);
  assert.equal(statusAt(16 * 60).warn, true);
  assert.equal(statusAt(9 * 60, { windows: [] }).status, warning);
  assert.equal(statusAt(9 * 60, { reason_code: "auth_expired" }).status,
    "Your Codex sign-in has expired. Sign in again.");
});

test("expired empty-window usage exposes current state and last-success context without a percentage", () => {
  const expired = provider({
    provider: "claude",
    label: "Claude",
    stale: true,
    windows: [],
    updated_at: 1_784_000_000,
    reason_code: "rate_limited",
  });
  const now = 1_784_025_200_000;

  assert.deepEqual(providerUsagePresentation(expired, now), {
    kind: "expired",
    compactStatus: "Rate limited",
    status: "Claude usage is temporarily rate limited. Try again later.",
    freshness: "last success 7h ago",
    warn: true,
  });
});

test("fresh and bounded-stale windows keep the existing updated freshness wording", () => {
  const withWindows = provider({
    stale: true,
    windows: [usageWindow({ used_percent: 42 })],
    updated_at: 1_784_025_080,
  });
  assert.equal(providerUsagePresentation(withWindows, 1_784_025_200_000).freshness, "updated 2m ago");
});

test("fresh successful empty usage stays current and neutral", () => {
  const freshEmpty = provider({
    provider: "claude",
    label: "Claude",
    stale: false,
    windows: [],
    updated_at: 1_784_025_080,
  });
  const presentation = providerUsagePresentation(freshEmpty, 1_784_025_200_000);
  assert.deepEqual(presentation, {
    kind: "current-empty",
    compactStatus: "No windows",
    status: "No usage windows reported",
    freshness: "checked 2m ago",
    warn: false,
  });
  assert.doesNotMatch(`${presentation.compactStatus} ${presentation.freshness}`, /Expired|last success|No current data/i);
});

test("usage display projection expires windows at 600 seconds and fails closed on unsafe timestamps", () => {
  const now = 1_784_025_200_000;
  const retained = provider({
    provider: "claude",
    label: "Claude",
    windows: [usageWindow({ used_percent: 42 })],
    updated_at: now / 1000 - 599,
    note: "Last successful check retained during reader outage",
    error: "Usage reader is unreachable",
    reason_code: "service_unavailable",
  });

  assert.equal(projectProviderUsageForDisplay(retained, now).windows.length, 1);

  const expired = projectProviderUsageForDisplay({ ...retained, updated_at: now / 1000 - 600 }, now);
  assert.equal(expired.windows.length, 0);
  assert.equal(expired.stale, true);
  assert.equal(expired.note, retained.note);
  assert.equal(expired.error, retained.error);
  assert.equal(expired.reason_code, retained.reason_code);

  assert.equal(projectProviderUsageForDisplay({ ...retained, updated_at: now / 1000 + 5 }, now).windows.length, 1);
  assert.equal(projectProviderUsageForDisplay({ ...retained, updated_at: now / 1000 + 6 }, now).windows.length, 0);
  assert.equal(projectProviderUsageForDisplay({ ...retained, updated_at: null }, now).windows.length, 0);
  assert.equal(projectProviderUsageForDisplay({ ...retained, updated_at: Number.NaN }, now).windows.length, 0);
});

const retainedNow = 1_784_025_200_000;
const lastGoodUsage = provider({
  retained: true,
  windows: [usageWindow({ used_percent: 42 })],
  updated_at: retainedNow / 1000 - 20 * 60,
});

test("marked last-good usage keeps windows at twenty minutes and is always stale", () => {
  const display = projectProviderUsageForDisplay(lastGoodUsage, retainedNow);
  assert.deepEqual(display.windows, lastGoodUsage.windows);
  assert.equal(display.stale, true);
  assert.equal(display.updated_at, lastGoodUsage.updated_at);
  assert.deepEqual(providerUsagePresentation(display, retainedNow).retainedStatus, { age: "20m ago", refresh: null });
  const recent = { ...lastGoodUsage, updated_at: retainedNow / 1000 - 60 };
  assert.equal(projectProviderUsageForDisplay(recent, retainedNow).stale, true);
});

test("marked last-good usage expires at six hours even during backoff", () => {
  const backoff_until = retainedNow / 1000 + 3600;
  const atAge = (age: number) => projectProviderUsageForDisplay({
    ...lastGoodUsage,
    updated_at: retainedNow / 1000 - age,
    backoff_until,
    limit_resets: { juniper_tide: null, cedar_ember: null },
  }, retainedNow);
  assert.equal(atAge(6 * 3600 - 1).windows.length, 1);
  assert.deepEqual(atAge(6 * 3600).windows, []);
  assert.equal(atAge(6 * 3600 + 1).limit_resets, null);
});

test("marked last-good usage drops only windows whose reset has arrived", () => {
  const windows = [
    usageWindow({ key: "past", resets_at: retainedNow / 1000 - 1 }),
    usageWindow({ key: "due", resets_at: retainedNow / 1000 }),
    usageWindow({ key: "future", resets_at: retainedNow / 1000 + 1 }),
    usageWindow({ key: "unknown", resets_at: null }),
  ];
  const display = projectProviderUsageForDisplay({ ...lastGoodUsage, windows }, retainedNow);
  assert.deepEqual(display.windows, windows.slice(2));
});

test("marked last-good usage follows the same future-skew tolerance", () => {
  const atOffset = (offset: number) => projectProviderUsageForDisplay({
    ...lastGoodUsage,
    updated_at: retainedNow / 1000 + offset,
  }, retainedNow);
  assert.equal(atOffset(5).windows.length, 1);
  assert.deepEqual(atOffset(6).windows, []);
});

test("remainingUsagePercent converts consumed usage into a rounded, bounded capacity", () => {
  assert.equal(remainingUsagePercent(null), null);
  assert.equal(remainingUsagePercent(Number.NaN), null);
  assert.equal(remainingUsagePercent(0), 100);
  assert.equal(remainingUsagePercent(42.4), 58);
  assert.equal(remainingUsagePercent(100), 0);
  assert.equal(remainingUsagePercent(-5), 100);
  assert.equal(remainingUsagePercent(150), 0);
});

test("usageMeterLevel maps remaining capacity to codex-cli diag color bands", () => {
  assert.equal(usageMeterLevel(null), "");
  assert.equal(usageMeterLevel(0), "empty");
  assert.equal(usageMeterLevel(1), "critical");
  assert.equal(usageMeterLevel(19), "critical");
  assert.equal(usageMeterLevel(20), "low");
  assert.equal(usageMeterLevel(39), "low");
  assert.equal(usageMeterLevel(40), "fair");
  assert.equal(usageMeterLevel(59), "fair");
  assert.equal(usageMeterLevel(60), "good");
  assert.equal(usageMeterLevel(79), "good");
  assert.equal(usageMeterLevel(80), "plenty");
  assert.equal(usageMeterLevel(100), "plenty");

  for (const selector of ["hu-meter-fill", "usage-meter-fill"]) {
    assert.match(css, new RegExp(`\\.${selector}\\.empty \\{\\s*background: var\\(--meter-empty\\);`));
    assert.match(css, new RegExp(`\\.${selector}\\.plenty \\{\\s*background: var\\(--meter-plenty\\);`));
    assert.match(css, new RegExp(`\\.${selector}\\.good \\{\\s*background: var\\(--meter-good\\);`));
    assert.match(css, new RegExp(`\\.${selector}\\.fair \\{\\s*background: var\\(--meter-fair\\);`));
    assert.match(css, new RegExp(`\\.${selector}\\.low \\{\\s*background: var\\(--meter-low\\);`));
    assert.match(css, new RegExp(`\\.${selector}\\.critical \\{\\s*background: var\\(--meter-critical\\);`));
  }
});

test("shortWindowLabel abbreviates the weekly window and keeps others", () => {
  assert.equal(shortWindowLabel(usageWindow({ key: "weekly", label: "Weekly" })), "1w");
  assert.equal(shortWindowLabel(usageWindow({ key: "5h", label: "5h" })), "5h");
});

test("windowTitle names the window for the glyph tooltip", () => {
  assert.equal(windowTitle(usageWindow({ key: "weekly", label: "Weekly" })), "Weekly window");
  assert.equal(windowTitle(usageWindow({ key: "5h", label: "5h" })), "5h window");
  assert.equal(windowTitle(usageWindow({ key: "x", label: "Daily" })), "Daily window");
});

test("HeaderUsage renders 5h/weekly as gray clock/calendar glyphs", () => {
  assert.match(componentSource, /import \{ CalendarIcon, ClockIcon \} from "\.\/icons\.tsx";/);
  assert.match(componentSource, /w\.key === "5h" \? \(\s*<ClockIcon \/>/);
  assert.match(componentSource, /w\.key === "weekly" \? \(\s*<CalendarIcon \/>/);
  // Full name stays in the tooltip; short text remains the fallback for other keys.
  assert.match(componentSource, /tooltip=\{ownTooltips \? windowTitle\(w\) : null\}/);
  assert.match(componentSource, /shortWindowLabel\(w\)/);
  assert.match(css, /\.hu-win-label \{\s*color: var\(--muted\);/);
  assert.match(css, /\.hu-win-label \.win-icon \{/);
});

test("HeaderUsage renders a compact, clickable usage readout", () => {
  assert.match(componentSource, /import \{ usage, type ProviderUsage, type UsageResult, type UsageWindow \} from "\.\/api\.ts";/);
  assert.match(componentSource, /useReachablePoll/);
  assert.match(componentSource, /pickHeaderUsage/);
  assert.match(componentSource, /usageMeterLevel/);
  assert.match(componentSource, /<AgentBadge agent=\{p\.provider\}/);
  assert.match(componentSource, /className="header-usage"/);
  assert.match(componentSource, /onClick=\{\(event\) => onOpen\(event\.currentTarget\)\}/);
  assert.match(componentSource, /providerUsagePresentation\(p, now\)/);
  assert.match(componentSource, /projectProviderUsageForDisplay\(provider, now\)/);
  assert.match(componentSource, /headerUsageAccessibleLabel\(shown, now\)/);
  assert.match(componentSource, /retainDataWhenUnreachable: true/);
  // Renders nothing when there is no usage to show, so the header stays clean.
  assert.match(componentSource, /if \(shown\.length === 0\)/);
  assert.match(css, /\.header-usage \{/);
});

test("rendered expired header exposes status and last success without a percent at narrow widths", async () => {
  const module = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{
      readonly providers: readonly ProviderUsage[];
      readonly now: number;
      readonly onOpen: () => void;
    }>;
  }>("/src/HeaderUsage.tsx");
  const html = renderComponent(module.HeaderUsageReadout, {
    providers: [provider({
      provider: "claude",
      label: "Claude",
      stale: true,
      windows: [],
      updated_at: 1_784_000_000,
      reason_code: "rate_limited",
    })],
    now: 1_784_025_200_000,
    onOpen: () => {},
  });

  assert.match(html, /class="hu-state warn">Rate limited/);
  assert.match(html, /aria-label="[^"]*Claude[^"]*Rate limited[^"]*Last success 7h ago[^"]*Open Usage details/);
  assert.doesNotMatch(html, /\d+%/);
  assert.match(css, /\.hu-state \{[\s\S]*?max-width: 7\.5rem;[\s\S]*?overflow: hidden;[\s\S]*?text-overflow: ellipsis;/);
});

test("retained header snapshot stops rendering percentages on the shared-clock 599-to-600 transition", async () => {
  const module = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{
      readonly providers: readonly ProviderUsage[];
      readonly now: number;
      readonly onOpen: () => void;
    }>;
  }>("/src/HeaderUsage.tsx");
  const now = 1_784_025_200_000;
  const retained = provider({
    provider: "claude",
    label: "Claude",
    windows: [usageWindow({ used_percent: 42 })],
    updated_at: now / 1000 - 599,
    reason_code: "service_unavailable",
  });

  const bounded = renderComponent(module.HeaderUsageReadout, { providers: [retained], now, onOpen: () => {} });
  const expired = renderComponent(module.HeaderUsageReadout, {
    providers: [{ ...retained, updated_at: now / 1000 - 600 }],
    now,
    onOpen: () => {},
  });

  assert.match(bounded, />58%</);
  assert.doesNotMatch(expired, />58%</);
  assert.match(expired, /class="hu-state warn">Unavailable/);
  assert.match(expired, /Last success 10m ago/);
});

test("retained header renders safely when updated_at is non-finite or outside the Date range", async () => {
  const module = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{
      readonly providers: readonly ProviderUsage[];
      readonly now: number;
      readonly onOpen: () => void;
    }>;
  }>("/src/HeaderUsage.tsx");
  const invalidTimestamps = [Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE];

  for (const updatedAt of invalidTimestamps) {
    const html = renderComponent(module.HeaderUsageReadout, {
      providers: [provider({
        provider: "claude",
        label: "Claude",
        windows: [usageWindow({ used_percent: 42 })],
        updated_at: updatedAt,
        note: "Last safe reader context",
        error: "Usage reader is unreachable",
        reason_code: "service_unavailable",
      })],
      now: 1_784_025_200_000,
      onOpen: () => {},
    });

    assert.doesNotMatch(html, />58%</);
    assert.match(html, /class="hu-state warn">Unavailable/);
    assert.doesNotMatch(html, /Last success|Invalid Date|NaN|Infinity/);
  }
});

test("rendered header bounds visual and accessible windows to the same compact subset", async () => {
  const module = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{
      readonly providers: readonly ProviderUsage[];
      readonly now: number;
      readonly onOpen: () => void;
    }>;
  }>("/src/HeaderUsage.tsx");
  const html = renderComponent(module.HeaderUsageReadout, {
    providers: [provider({
      provider: "claude",
      label: "Claude",
      windows: [
        usageWindow({ key: "5h", label: "5h", used_percent: 10 }),
        usageWindow({ key: "weekly", label: "Weekly", used_percent: 20 }),
        usageWindow({ key: "daily", label: "Daily", used_percent: 99 }),
      ],
      updated_at: 1_784_025_080,
    })],
    now: 1_784_025_200_000,
    onOpen: () => {},
  });

  assert.match(html, /aria-label="[^"]*5h 90% left[^"]*Weekly 80% left[^"]*Open Usage details/);
  assert.match(html, />90%<[^]*>80%</);
  assert.doesNotMatch(html, /Daily|99%/);
});

test("header and Usage page render the same remaining value, fill width, color, and accessible meaning", async () => {
  const headerModule = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{
      readonly providers: readonly ProviderUsage[];
      readonly now: number;
      readonly onOpen: () => void;
    }>;
  }>("/src/HeaderUsage.tsx");
  const usageModule = await ssr.loadModule<{
    ProviderCard: ComponentType<{ readonly provider: ProviderUsage; readonly now: number }>;
  }>("/src/UsagePanel.tsx");
  const now = 1_784_025_200_000;
  const current = provider({
    windows: [usageWindow({ used_percent: 86 })],
    updated_at: now / 1000 - 120,
  });

  const headerHtml = renderComponent(headerModule.HeaderUsageReadout, {
    providers: [current],
    now,
    onOpen: () => {},
  });
  const pageHtml = renderComponent(usageModule.ProviderCard, { provider: current, now });

  assert.match(headerHtml, /aria-label="[^"]*5h 14% left/);
  assert.match(headerHtml, /class="hu-meter-fill critical" style="width:14%"/);
  assert.match(headerHtml, /class="hu-pct">14%/);
  assert.match(pageHtml, /class="usage-window-pct">14%/);
  assert.match(pageHtml, /aria-label="5h 14% left"/);
  assert.match(pageHtml, /class="usage-meter-fill critical" style="width:14%"/);
  assert.doesNotMatch(`${headerHtml}${pageHtml}`, /86%|used 14%/);
});

test("rendered compact header bounds and normalizes adversarial accessible text", async () => {
  const module = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{
      readonly providers: readonly ProviderUsage[];
      readonly now: number;
      readonly onOpen: () => void;
    }>;
  }>("/src/HeaderUsage.tsx");
  const controls = "\u0000\t\n\u001f\u007f\u0085\u061c\u200e\u202e\u2066";
  const markup = 'ACCOUNT_\"<script>alert(1)</script>';
  const hugeAccount = `${markup}${controls}${"A".repeat(20_000)}`;
  const hugeWindow = (marker: string): string => `${marker}_${controls}${"W".repeat(20_000)}`;
  const privateError = `FREE_FORM_ERROR secret.person@example.com ${controls}${"E".repeat(20_000)}`;
  const privateNote = `PRIVATE_NOTE another.person@example.com ${controls}${"N".repeat(20_000)}`;
  const html = renderComponent(module.HeaderUsageReadout, {
    providers: [
      provider({
        provider: "claude",
        account: hugeAccount,
        label: `CLAUDE_LABEL_PRIVATE ${privateNote}`,
        ok: false,
        stale: true,
        error: privateError,
        note: privateNote,
        updated_at: 1_784_000_000,
      }),
      provider({
        provider: "codex",
        account: hugeAccount,
        label: `CODEX_LABEL_PRIVATE ${privateNote}`,
        windows: [
          usageWindow({ key: "first", label: hugeWindow("FIRST_WINDOW"), used_percent: 10 }),
          usageWindow({ key: "second", label: hugeWindow("SECOND_WINDOW"), used_percent: 20 }),
          usageWindow({ key: "third", label: hugeWindow("THIRD_WINDOW"), used_percent: 99 }),
        ],
        updated_at: 1_784_025_080,
        note: privateNote,
      }),
      provider({
        provider: "codex",
        account: "OLD_ACCOUNT_PRIVATE",
        windows: [usageWindow({ label: "OLD_WINDOW_PRIVATE", used_percent: 88 })],
        updated_at: 1,
      }),
    ],
    now: 1_784_025_200_000,
    onOpen: () => {},
  });

  const encodedLabel = html.match(/aria-label="([^"]*)"/)?.[1];
  assert.ok(encodedLabel, "rendered header must have an aria-label");
  const accessibleLabel = decodeHtmlAttribute(encodedLabel);

  assert.ok(accessibleLabel.length <= 512, `aria-label must be <= 512 characters, got ${accessibleLabel.length}`);
  assert.doesNotMatch(accessibleLabel, /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u);
  assert.doesNotMatch(
    accessibleLabel,
    /FREE_FORM_ERROR|PRIVATE_NOTE|secret\.person@example\.com|another\.person@example\.com|CLAUDE_LABEL_PRIVATE|CODEX_LABEL_PRIVATE/,
  );
  assert.match(accessibleLabel, /^Usage\. Claude account /);
  assert.match(accessibleLabel, /Codex account /);
  assert.match(accessibleLabel, /FIRST_WINDOW[^.]*90% left/);
  assert.match(accessibleLabel, /SECOND_WINDOW[^.]*80% left/);
  assert.doesNotMatch(accessibleLabel, /THIRD_WINDOW|99%|OLD_ACCOUNT_PRIVATE|OLD_WINDOW_PRIVATE/);
  assert.match(accessibleLabel, /Open Usage details\.$/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
});

test("UsagePanel retains last-good providers across reader outages", () => {
  // The page reads the shared snapshot. usagePanel.test.ts renders the outage.
  assert.match(uiSource("UsagePanel.tsx"), /const usageState = useDashboardUsage\(\);/);
  assert.match(componentSource, /retainDataWhenUnreachable: true/);
});

test("HeaderUsage shows a live reset countdown per window", () => {
  assert.match(componentSource, /formatResetCountdown/);
  assert.match(componentSource, /className="hu-reset"/);
  // The shared 1s clock keeps countdowns live without a duplicate interval.
  assert.match(componentSource, /const now = useSharedClock\(true\)/);
  assert.doesNotMatch(componentSource, /setInterval/);
  assert.match(componentSource, /formatResetCountdown\(w\.resets_at, now\)/);
  // The countdown is plain text (no leading glyph); the flex gap spaces it.
  assert.doesNotMatch(componentSource, /↻/);
  assert.match(css, /\.hu-reset \{/);
});


test("Dashboard mounts the header usage widget wired to anchored Usage details", () => {
  assert.match(dashboardSource, /<HeaderUsage onOpen=\{onUsage\} \/>/);
  // A principal without the usage permission gets 403 from /api/usage, so the
  // shared poll is gated on the same capability that mounts the widget.
  assert.match(
    uiSource("App.tsx"),
    /<DashboardUsageProvider[^>]*?\s+enabled=\{operatorCapabilities\.usage\}/,
  );
  assert.match(componentSource, /export function DashboardUsageProvider/);
  assert.match(componentSource, /const usageState = useDashboardUsage\(\);/);
});

test("account inventories keep a machine's last good result through a failed refresh", async () => {
  const { reconcileAccountInventories } = await ssr.loadModule<typeof import("../src/sessionAccounts.ts")>(
    "/src/sessionAccounts.ts",
  );
  const sym = { accounts: [{ account: "sym", label: "Sym" }] };
  const retained = reconcileAccountInventories(
    { summit: sym, mesa: sym },
    [["summit", sym], ["mesa", null]],
  );
  assert.equal(retained.mesa?.accounts[0]?.account, "sym");
  // A machine no longer polled is dropped.
  assert.deepEqual(Object.keys(reconcileAccountInventories({ summit: sym, mesa: sym }, [["summit", null]])), ["summit"]);
});

test("prototype-key machine names reconcile as own inventory keys", async () => {
  const { reconcileAccountInventories } = await ssr.loadModule<typeof import("../src/sessionAccounts.ts")>(
    "/src/sessionAccounts.ts",
  );
  const prototypeNames = ["constructor", "__proto__", "toString"];
  const inventories = Object.fromEntries(prototypeNames.map((machine) => [
    machine,
    { accounts: [{ account: `account-${machine}`, label: machine }] },
  ]));
  const refreshed = reconcileAccountInventories({}, Object.entries(inventories));
  const retained = reconcileAccountInventories(inventories, prototypeNames.map((machine) => [machine, null]));
  const missing = reconcileAccountInventories({}, prototypeNames.map((machine) => [machine, null]));

  assert.deepEqual(Object.keys(missing), []);
  for (const machine of prototypeNames) {
    assert.equal(Object.hasOwn(refreshed, machine), true);
    assert.equal(Object.hasOwn(retained, machine), true);
  }
});

test("DashboardUsageProvider shares one retained poll across consumers", async () => {
  const module = await ssr.loadModule<{
    DashboardUsageProvider: ComponentType<{
      readonly children: ReactNode;
      readonly fetcher: () => Promise<{
        readonly providers: ProviderUsage[];
        readonly reachable: boolean;
        readonly error?: string;
      }>;
      readonly pollDelayMs: number;
    }>;
    useDashboardUsage: () => {
      readonly providers: readonly ProviderUsage[];
      readonly reachable: boolean;
      readonly loaded: boolean;
    };
  }>("/src/HeaderUsage.tsx");
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const retained = provider({ account: "sym", windows: [usageWindow({ used_percent: 42 })] });
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    return calls === 1
      ? { providers: [retained], reachable: true }
      : { providers: [], reachable: false, error: "reader unavailable" };
  };
  const Consumer = ({ id }: { readonly id: string }) => {
    const snapshot = module.useDashboardUsage();
    return createElement("output", { "data-consumer": id }, JSON.stringify({
      loaded: snapshot.loaded,
      providers: snapshot.providers.map((item) => item.account),
      reachable: snapshot.reachable,
    }));
  };
  try {
    await act(async () => {
      root.render(createElement(
        module.DashboardUsageProvider,
        { fetcher, pollDelayMs: 50 },
        createElement(Consumer, { id: "one" }),
        createElement(Consumer, { id: "two" }),
      ));
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });
    assert.equal(calls, 1);
    const first = container.querySelector('[data-consumer="one"]')?.textContent ?? "";
    const second = container.querySelector('[data-consumer="two"]')?.textContent ?? "";
    assert.equal(first, second);
    assert.match(first, /"providers":\["sym"\]/);
    assert.match(first, /"reachable":true/);

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 70));
    });
    assert.ok(calls >= 2);
    const retainedAfterOutage = container.querySelector('[data-consumer="one"]')?.textContent ?? "";
    assert.match(retainedAfterOutage, /"providers":\["sym"\]/);
    assert.match(retainedAfterOutage, /"reachable":false/);
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    window.close();
  }
});

test("DashboardUsageProvider never polls usage when the principal lacks it", async () => {
  const module = await ssr.loadModule<{
    DashboardUsageProvider: ComponentType<{
      readonly children: ReactNode;
      readonly enabled: boolean;
      readonly fetcher: () => Promise<{
        readonly providers: ProviderUsage[];
        readonly reachable: boolean;
      }>;
      readonly pollDelayMs: number;
    }>;
    useDashboardUsage: () => {
      readonly providers: readonly ProviderUsage[];
      readonly reachable: boolean;
    };
  }>("/src/HeaderUsage.tsx");
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    return { providers: [], reachable: false };
  };
  const Consumer = () => {
    const snapshot = module.useDashboardUsage();
    return createElement("output", null, JSON.stringify({
      providers: snapshot.providers.length,
      reachable: snapshot.reachable,
    }));
  };
  try {
    await act(async () => {
      root.render(createElement(
        module.DashboardUsageProvider,
        { enabled: false, fetcher, pollDelayMs: 20 },
        createElement(Consumer),
      ));
      await new Promise((resolve) => window.setTimeout(resolve, 70));
    });
    assert.equal(calls, 0);
    assert.equal(container.querySelector("output")?.textContent, '{"providers":0,"reachable":true}');
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    window.close();
  }
});

test("pickHeaderUsage shows the provider default Claude account and falls back to the first", () => {
  const max = provider({ provider: "claude", label: "Claude", account: "max@example.com", switch_key: "account-primary" });
  const team = provider({ provider: "claude", label: "Claude", account: "team@example.com", switch_key: "account-secondary" });
  const codex = provider({ account: "acct-a" });
  const claudeShown = (defaultProfile: string | null) =>
    pickHeaderUsage([max, team, codex], { codex: "acct-a", claude: defaultProfile }).find((p) => p.provider === "claude")?.account;
  assert.equal(claudeShown("account-secondary"), "team@example.com");
  assert.equal(claudeShown(null), "max@example.com");
  assert.equal(claudeShown("gone"), "max@example.com");
});

test("usageCardSelection marks a provider default and gates the switch by its switch key", () => {
  const legacy = provider({ provider: "claude", label: "Claude", account: "old@example.com", hosts: ["summit"] });
  const max = provider({ provider: "claude", label: "Claude", account: "max@example.com", switch_key: "account-primary", hosts: ["cedar", "mesa"] });
  const team = provider({ provider: "claude", label: "Claude", account: "team@example.com", switch_key: "account-secondary" });
  const codex = provider({ account: "acct-a" });
  const all = [max, team, legacy, codex];
  const defaults = { activeAccount: "account-primary", accounts: ["account-secondary", "account-primary"], reachable: true, pendingAccount: null };
  const select = usageCardSelection("claude", defaults);
  assert.equal(pickHeaderUsage(all, { codex: "acct-a", claude: "account-primary" })[0]?.account, "max@example.com");
  assert.deepEqual([max, team, legacy].map((p) => select(p)), [
    { switchable: true, isDefault: true, pending: false },
    { switchable: true, isDefault: false, pending: false },
    { switchable: false, isDefault: false, pending: false },
  ]);
  assert.equal(usageCardSelection("claude", { ...defaults, pendingAccount: "account-secondary" })(team).pending, true);
  assert.equal(select(codex).switchable, false);
  // The same rule selects Codex cards by nickname.
  const codexSelect = usageCardSelection("codex", { activeAccount: "acct-a", accounts: ["acct-a", "acct-b"], reachable: true, pendingAccount: "acct-b" });
  assert.deepEqual(codexSelect(codex), { switchable: true, isDefault: true, pending: false });
  assert.deepEqual(codexSelect(provider({ account: "acct-b" })), { switchable: true, isDefault: false, pending: true });
  assert.equal(codexSelect(max).switchable, false);
  // Unreachable controller or an unlisted switch_key: the default stays marked, nothing switches.
  const offline = usageCardSelection("claude", { ...defaults, reachable: false });
  assert.deepEqual(offline(max), { switchable: false, isDefault: true, pending: false });
  assert.equal(usageCardSelection("claude", { ...defaults, accounts: ["account-primary"] })(team).switchable, false);
});

test("the header names a Claude account by its alias, like a Codex nickname", () => {
  // The token-authority profile is the Claude alias; the first host and then the
  // email remain fallbacks for an entry that has no profile.
  assert.equal(headerUsageName(provider({ provider: "claude", label: "Claude", account: "max@example.com", switch_key: "20X", hosts: ["summit", "mesa"] })), "20X");
  assert.equal(headerUsageName(provider({ provider: "claude", label: "Claude", account: "team@example.com", hosts: ["cedar", "mesa"] })), "cedar");
  assert.equal(headerUsageName(provider({ provider: "claude", label: "Claude", account: "team@example.com" })), "team@example.com");
  assert.equal(headerUsageName(provider({ account: "account-secondary" })), "account-secondary");
});

test("the header names an account-less entry by its canonical display name, not the raw label", () => {
  // An entry that names no account must show the same canonical name the
  // accessible name uses, so the visible header text never disagrees with it
  // (e.g. an agy entry with no account reads "Antigravity", never the raw "Agy").
  assert.equal(headerUsageName(provider({ provider: "agy", label: "Agy", account: null })), "Antigravity");
  assert.equal(headerUsageName(provider({ provider: "agy", label: "", account: null })), "Antigravity");
  assert.equal(headerUsageName(provider({ provider: "codex", label: "Codex", account: null })), "Codex");
  assert.equal(headerUsageName(provider({ provider: "claude", label: "Claude", account: null })), "Claude");
  // The visible name equals the accessible provider name for the same entry.
  const agy = provider({ provider: "agy", label: "Agy", account: null });
  assert.equal(headerUsageName(agy), providerDisplayName(agy));
});

test("Usage cards and the header label a Claude account with the same alias", () => {
  assert.equal(usageAccountAlias(provider({ provider: "claude", account: "max@example.com", switch_key: "20X" })), "20X");
  assert.equal(usageAccountAlias(provider({ provider: "claude", account: "team@example.com" })), "team@example.com");
  assert.equal(usageAccountAlias(provider({ provider: "codex", account: "account-tertiary" })), "account-tertiary");
  assert.equal(usageAccountAlias(provider({ provider: "claude", account: null })), null);
});

test("rendered header shows the provider default Claude account by alias", async () => {
  const module = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{
      readonly providers: readonly ProviderUsage[];
      readonly now: number;
      readonly defaults?: { readonly claude?: string | null; readonly codex?: string | null };
      readonly onOpen: () => void;
    }>;
  }>("/src/HeaderUsage.tsx");
  const now = 1_784_000_000_000;
  const windows = [usageWindow({ key: "5h", label: "5h", used_percent: 10, resets_at: now / 1000 + 3600 })];
  const html = renderComponent(module.HeaderUsageReadout, {
    providers: [
      provider({ provider: "claude", label: "Claude", account: "max@example.com", switch_key: "account-primary", windows, updated_at: now / 1000 }),
      provider({ provider: "claude", label: "Claude", account: "team@example.com", switch_key: "account-secondary", hosts: ["cedar", "mesa"], windows, updated_at: now / 1000 }),
    ],
    now,
    defaults: { claude: "account-secondary" },
    onOpen: () => {},
  });
  assert.match(html, /class="hu-name">account-secondary</);
  assert.doesNotMatch(html, /team@example\.com|summit|>cedar</);
  assert.match(html, /aria-label="Usage\. Claude account account-secondary:/);
});

test("the Usage page and header read every provider default from the shared providers", () => {
  const panel = uiSource("UsagePanel.tsx");
  assert.match(panel, /const defaults = useAccountDefaults\(\);/);
  assert.match(panel, /onSwitch=\{isUsageProvider\(p\.provider\) \? defaults\[p\.provider\]\.switchAccount : undefined\}/);
  assert.match(componentSource, /defaults=\{\{ agy: defaults\.agy\.activeAccount, codex: defaults\.codex\.activeAccount, claude: defaults\.claude\.activeAccount \}\}/);
  assert.match(uiSource("App.tsx"), /<ExtensionAppProviders permissions=\{permissions\}>\{shell\}<\/ExtensionAppProviders>/);
  assert.doesNotMatch(uiSource("App.tsx"), /ClaudeDisplayAccount/);
});

// nils-cli v1.47.4 reports only the active Agy login.
const agyKnown = (): ProviderUsage => provider({
  provider: "agy",
  label: "Agy",
  account: "active",
  reset_credits: null,
  updated_at: 1_784_000_000,
  windows: [
    usageWindow({ key: "5h", label: "5h", used_percent: 25, window_minutes: 300, resets_at: 4102462800 }),
    usageWindow({ key: "weekly", label: "Weekly", used_percent: 40, window_minutes: 10080, resets_at: 4102963200 }),
  ],
});

test("pickHeaderUsage lists agy after Claude and Codex, and orderUsageProviders keeps agy before unlisted providers", () => {
  const claude = provider({ provider: "claude", label: "Claude" });
  const codex = provider({ account: "acct-a" });
  assert.deepEqual(
    pickHeaderUsage([agyKnown(), codex, claude]).map((p) => p.provider),
    ["claude", "codex", "agy"],
  );
  const other = provider({ provider: "gemini", label: "Gemini" });
  assert.deepEqual(
    orderUsageProviders([other, agyKnown(), codex, claude]).map((p) => p.provider),
    ["claude", "codex", "agy", "gemini"],
  );
});

test("providerDisplayName maps the known providers and falls back to the reported label", () => {
  assert.equal(providerDisplayName({ provider: "claude", label: "Claude" }), "Claude");
  assert.equal(providerDisplayName({ provider: "codex", label: "Codex" }), "Codex");
  // The agy display name never depends on the label a reader happens to report.
  assert.equal(providerDisplayName({ provider: "agy", label: "Agy" }), "Antigravity");
  assert.equal(providerDisplayName({ provider: "agy", label: "" }), "Antigravity");
  // Unknown providers keep the label they report, then fall back to the id.
  assert.equal(providerDisplayName({ provider: "gemini", label: "Gemini" }), "Gemini");
  assert.equal(providerDisplayName({ provider: "gemini", label: "" }), "gemini");
  assert.equal(providerDisplayName({ provider: "", label: "" }), "Provider");
});

test("an agy entry without readable usage is Unknown, never a percentage", async () => {
  const module = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{
      readonly providers: readonly ProviderUsage[];
      readonly now: number;
      readonly onOpen: () => void;
    }>;
  }>("/src/HeaderUsage.tsx");
  const usage = await ssr.loadModule<{
    ProviderCard: ComponentType<{ readonly provider: ProviderUsage; readonly now: number }>;
  }>("/src/UsagePanel.tsx");
  const now = 1_784_000_100_000;
  for (const [account, reason_code, error] of [
    ["active", "auth_required", "Sign in to Antigravity to view usage."],
    ["active", "service_unavailable", "Agy is not installed."],
    [null, "service_unavailable", "Antigravity usage is unavailable right now."],
  ] as const) {
    const entry = provider({
      provider: "agy", label: "Agy", account, ok: false, stale: true, reset_credits: null,
      note: error, error, reason_code,
    });
    const html = renderComponent(module.HeaderUsageReadout, { providers: [entry], now, onOpen: () => {} });
    assert.match(html, /class="hu-state warn">Unknown/);
    assert.match(html, /aria-label="[^"]*Antigravity[^"]*Unknown/);
    if (account === null || account === "active") {
      // The visible header name must agree with the accessible name: an
      // account-less agy entry reads "Antigravity" in .hu-name, never the raw
      // reported "Agy". An entry that names an account keeps that account name.
      assert.match(html, /class="hu-name">Antigravity</);
      assert.doesNotMatch(html, /class="hu-name">Agy</);
    } else {
      assert.match(html, new RegExp(`class="hu-name">${account}<`));
    }
    const card = renderComponent(usage.ProviderCard, { provider: entry, now });
    assert.match(card, /class="usage-current-state-label">Unknown/);
    assert.ok(card.includes(error));
    assert.doesNotMatch(html + card, /\d+%/);
  }
});

test("a known agy account renders its window beside Claude and Codex", async () => {
  const module = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{
      readonly providers: readonly ProviderUsage[];
      readonly now: number;
      readonly onOpen: () => void;
    }>;
  }>("/src/HeaderUsage.tsx");
  const html = renderComponent(module.HeaderUsageReadout, {
    providers: [
      provider({ provider: "claude", label: "Claude", updated_at: 1_784_000_000, windows: [usageWindow({ used_percent: 10 })] }),
      provider({ account: "acct-a", updated_at: 1_784_000_000 }),
      agyKnown(),
    ],
    now: 1_784_000_100_000,
    onOpen: () => {},
  });
  assert.match(html, /data-provider="agy"/);
  assert.match(html, /75%/);
  assert.match(html, /60%/);
  assert.match(html, /aria-label="[^"]*Antigravity:/);
  assert.doesNotMatch(html, /active/);
});

test("Antigravity uses the current profile until the controller selects another default", () => {
  const fern = { ...agyKnown(), account: "fern", switch_key: "fern" };
  const pine = { ...agyKnown(), account: "pine", switch_key: "pine", current: true as const };
  const profiles = [fern, pine];
  const defaults = { activeAccount: null, accounts: ["fern", "pine"], reachable: true, pendingAccount: null };
  const select = usageCardSelection("agy", defaults);
  assert.deepEqual(profiles.map(select), [
    { switchable: true, isDefault: false, pending: false },
    { switchable: true, isDefault: true, pending: false },
  ]);
  assert.deepEqual(pickHeaderUsage(profiles), [pine]);
  assert.deepEqual(pickHeaderUsage(profiles, { agy: "fern" }), [fern]);
  assert.equal(usageCardSelection("agy", { ...defaults, reachable: false })(pine).switchable, false);
});

test("the reader's internal active placeholder is never shown as an Antigravity account name", async () => {
  const header = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{ readonly providers: readonly ProviderUsage[]; readonly now: number; readonly onOpen: () => void }>;
  }>("/src/HeaderUsage.tsx");
  const usage = await ssr.loadModule<{
    ProviderCard: ComponentType<{ readonly provider: ProviderUsage; readonly now: number }>;
  }>("/src/UsagePanel.tsx");
  const now = 1_784_000_100_000;
  for (const account of ["active", "active-login", "active-login-2", ""]) {
    const entry = { ...agyKnown(), account };
    assert.equal(usageAccountAlias(entry), null);
    assert.equal(headerUsageName(entry), "Antigravity");
    assert.doesNotMatch(providerUsageAccessibleSummary(entry, now), /active|account/i);
    const html = renderComponent(header.HeaderUsageReadout, { providers: [entry], now, onOpen: () => {} })
      + renderComponent(usage.ProviderCard, { provider: entry, now });
    assert.doesNotMatch(html, /active/);
    assert.match(html, />Antigravity</);
  }
  // A reported name is shown, in the header, the card and the accessible name.
  const named = { ...agyKnown(), account: "team-a" };
  assert.equal(usageAccountAlias(named), "team-a");
  assert.equal(headerUsageName(named), "team-a");
  assert.match(providerUsageAccessibleSummary(named, now), /Antigravity account team-a/);
  const html = renderComponent(header.HeaderUsageReadout, { providers: [named], now, onOpen: () => {} })
    + renderComponent(usage.ProviderCard, { provider: named, now });
  assert.match(html, />team-a</);
  // Another provider's account named "active" is a real name.
  assert.equal(usageAccountAlias(provider({ provider: "codex", account: "active" })), "active");
});

// The agy card and header button carry the same inline provider mark Claude and
// Codex do, never the letter placeholder the badge falls back to.
test("the agy usage card and header button render the provider mark, not a letter placeholder", async () => {
  const headerModule = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{
      readonly providers: readonly ProviderUsage[];
      readonly now: number;
      readonly onOpen: () => void;
    }>;
  }>("/src/HeaderUsage.tsx");
  const cardModule = await ssr.loadModule<{
    ProviderCard: ComponentType<{ readonly provider: ProviderUsage; readonly now: number }>;
  }>("/src/UsagePanel.tsx");
  const now = 1_784_000_100_000;
  const entry = agyKnown();

  const header = renderComponent(headerModule.HeaderUsageReadout, { providers: [entry], now, onOpen: () => {} });
  assert.match(header, /class="agent-badge agy"/);
  assert.match(header, /class="agent-badge-icon agy-mark"/);
  assert.match(header, /role="img"/);
  assert.match(header, /aria-label="Antigravity"/);
  assert.doesNotMatch(header, /agent-badge-fallback/);

  const card = renderComponent(cardModule.ProviderCard, { provider: entry, now });
  assert.match(card, /class="agent-badge agy"/);
  assert.match(card, /class="agent-badge-icon agy-mark"/);
  assert.match(card, /role="img"/);
  assert.match(card, /aria-label="Antigravity"/);
  assert.doesNotMatch(card, /agent-badge-fallback/);
});

// The agy reader reports the weekly window before the 5h window, so keeping the
// reader's array order showed weekly first on the agy card and compact header
// while Claude and Codex showed 5h first. One shared UI-model rule fixes the
// order on every surface (#1149).
test("usage windows render 5h before weekly for every provider, whatever order the reader reports", async () => {
  const headerModule = await ssr.loadModule<{
    HeaderUsageReadout: ComponentType<{
      readonly providers: readonly ProviderUsage[];
      readonly now: number;
      readonly onOpen: () => void;
    }>;
  }>("/src/HeaderUsage.tsx");
  const cardModule = await ssr.loadModule<{
    ProviderCard: ComponentType<{ readonly provider: ProviderUsage; readonly now: number }>;
  }>("/src/UsagePanel.tsx");
  const now = 1_784_000_100_000;
  const weekly = usageWindow({ key: "weekly", label: "Weekly", used_percent: 40, window_minutes: 10080, resets_at: now / 1000 + 86_400 });
  const fiveHour = usageWindow({ key: "5h", label: "5h", used_percent: 25, window_minutes: 300, resets_at: now / 1000 + 3_600 });
  const cardRowOrder = (html: string) => ["5h", "Weekly"].map((label) => html.indexOf(`usage-window-label">${label}<`));
  const chipOrder = (html: string) => ["5h", "weekly"].map((key) => html.indexOf(`data-window-key="${key}"`));

  // Antigravity reports weekly first; both surfaces must still render 5h first.
  const agy = provider({ provider: "agy", label: "Agy", account: "active", updated_at: now / 1000 - 120, windows: [weekly, fiveHour] });
  const agyCard = renderComponent(cardModule.ProviderCard, { provider: agy, now });
  const [agyCard5h, agyCardWeekly] = cardRowOrder(agyCard);
  assert.ok(agyCard5h !== -1 && agyCardWeekly !== -1, "the card renders both windows");
  assert.ok(agyCard5h < agyCardWeekly, "the card renders the 5h window before Weekly");
  const agyHeader = renderComponent(headerModule.HeaderUsageReadout, { providers: [agy], now, onOpen: () => {} });
  const [agyChip5h, agyChipWeekly] = chipOrder(agyHeader);
  assert.ok(agyChip5h !== -1 && agyChipWeekly !== -1, "the compact header renders both chips");
  assert.ok(agyChip5h < agyChipWeekly, "the compact header renders the 5h chip before the weekly chip");
  // The accessible name follows the same order as the visible chips.
  assert.match(agyHeader, /aria-label="[^"]*5h 75% left[^"]*Weekly 60% left/);

  // Claude and Codex report 5h first and keep that order on both surfaces.
  for (const entry of [
    provider({ provider: "claude", label: "Claude", updated_at: now / 1000 - 120, windows: [fiveHour, weekly] }),
    provider({ account: "acct-a", updated_at: now / 1000 - 120, windows: [fiveHour, weekly] }),
  ]) {
    const card = renderComponent(cardModule.ProviderCard, { provider: entry, now });
    const [card5h, cardWeekly] = cardRowOrder(card);
    assert.ok(card5h !== -1 && cardWeekly !== -1, "the card renders both windows");
    assert.ok(card5h < cardWeekly, "the reported 5h-first order is unchanged");
    const header = renderComponent(headerModule.HeaderUsageReadout, { providers: [entry], now, onOpen: () => {} });
    const [chip5h, chipWeekly] = chipOrder(header);
    assert.ok(chip5h !== -1 && chipWeekly !== -1, "the compact header renders both chips");
    assert.ok(chip5h < chipWeekly, "the reported 5h-first order is unchanged");
  }
});

// The shared rule lifts the 5h and weekly windows ahead of any other window
// without reordering the others among themselves (#1149).
test("windows that are neither 5h nor weekly keep their reader order after the two", async () => {
  const cardModule = await ssr.loadModule<{
    ProviderCard: ComponentType<{ readonly provider: ProviderUsage; readonly now: number }>;
  }>("/src/UsagePanel.tsx");
  const now = 1_784_000_100_000;
  const entry = provider({
    provider: "agy", label: "Agy", account: "active", updated_at: now / 1000 - 120,
    windows: [
      usageWindow({ key: "weekly", label: "Weekly", used_percent: 40 }),
      usageWindow({ key: "daily", label: "Daily", used_percent: 55 }),
      usageWindow({ key: "5h", label: "5h", used_percent: 25 }),
      usageWindow({ key: "monthly", label: "Monthly", used_percent: 70 }),
    ],
  });
  const html = renderComponent(cardModule.ProviderCard, { provider: entry, now });
  const labels = ["5h", "Weekly", "Daily", "Monthly"];
  const order = labels.map((label) => html.indexOf(`usage-window-label">${label}<`));
  assert.ok(
    order.every((index, i) => index !== -1 && (i === 0 || order[i - 1] < index)),
    `the card renders 5h, then Weekly, then the other windows in reader order; got ${JSON.stringify(order)}`,
  );
});

// #1279: a header too narrow for both windows keeps the weekly one.
test("a one-window header keeps weekly, and the lowest remaining window when there is no weekly", async () => {
  const { HeaderUsageReadout } = await ssr.loadModule<typeof import("../src/HeaderUsage.tsx")>("/src/HeaderUsage.tsx");
  const now = 1_784_000_100_000;
  const kept = (windows: UsageWindow[]) => {
    const html = renderComponent(HeaderUsageReadout, {
      providers: [provider({ account: "acct-a", updated_at: now / 1000 - 120, windows })], now, onOpen() {},
    });
    return [...html.matchAll(/<span class="hu-win"[^>]*>/g)].filter(([tag]) => tag.includes("data-kept-when-narrow"))
      .map(([tag]) => /data-window-key="([^"]*)"/.exec(tag)?.[1]);
  };
  const fiveHour = usageWindow({ used_percent: 90 });
  const daily = usageWindow({ key: "daily", label: "Daily", used_percent: 95 });
  assert.deepEqual(kept([fiveHour, daily]), ["daily"], "without weekly, the lowest remaining window is kept");
  assert.deepEqual(kept([fiveHour]), ["5h"], "a lone 5h window is kept");
  assert.deepEqual(kept([fiveHour, usageWindow({ key: "weekly", label: "Weekly", used_percent: 20 })]), ["weekly"],
    "5h at 10% remaining and weekly at 80% remaining keeps weekly");
});

// #1279: the setting only shapes the top bar strip.
test("the 5-hour setting is on by default and survives a reload, a reorder and hiding a harness", async () => {
  const { DashboardUsageProvider, HeaderUsageReadout } = await ssr.loadModule<typeof import("../src/HeaderUsage.tsx")>("/src/HeaderUsage.tsx");
  const { HeaderUsageSettings } = await ssr.loadModule<typeof import("../src/HeaderUsageSettings.tsx")>("/src/HeaderUsageSettings.tsx");
  const { SessionAccountQuota } = await ssr.loadModule<typeof import("../src/SessionAccountBadge.tsx")>("/src/SessionAccountBadge.tsx");
  const { ProviderCard } = await ssr.loadModule<typeof import("../src/UsagePanel.tsx")>("/src/UsagePanel.tsx");
  const window = new Window({ url: "https://console.example.test" });
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  // Saved before the setting existed.
  window.localStorage.setItem("ac.headerUsage", JSON.stringify({ order: ["codex", "claude"], hidden: [] }));
  const container = window.document.createElement("div");
  const root = createRoot(container);
  const now = 1_784_000_100_000;
  const windows = [usageWindow({ used_percent: 90 }), usageWindow({ key: "weekly", label: "Weekly", used_percent: 20 })];
  const providers = [provider({ account: "blue", updated_at: now / 1000, windows }), provider({ provider: "claude", label: "Claude", updated_at: now / 1000, windows })];
  const session = { id: "quota", machine: "summit", agent: "codex", status: "running",
    codex_account: { supported: true, state: "bound", effective_account: "blue" } } as unknown as Session;
  const render = (key: number) => act(async () => {
    root.render(createElement(DashboardUsageProvider, { key, fetcher: async () => ({ providers, reachable: true }), children: [
      createElement(HeaderUsageReadout, { key: "header", providers, now, onOpen() {} }),
      createElement(SessionAccountQuota, { key: "focused", session, now }),
      createElement(ProviderCard, { key: "card", provider: providers[0]!, now }),
      createElement(HeaderUsageSettings, { key: "settings" }),
    ] }));
  });
  const setting = () => [...container.querySelectorAll<HTMLLabelElement>("label")].find(label => label.textContent === "Show 5-hour usage")!.querySelector("input")!;
  const keys = (scope: string) => [...container.querySelectorAll<HTMLElement>(`${scope} .hu-win`)].map(el => el.dataset.windowKey);
  const click = (target: HTMLElement) => act(async () => { target.click(); });
  try {
    await render(1);
    assert.equal(setting().checked, true, "a preference saved without the setting loads as on");
    assert.deepEqual(keys(".header-usage"), ["5h", "weekly", "5h", "weekly"]);
    const chipTips = (scope: string) => [...container.querySelectorAll<HTMLElement>(`${scope} .hu-win-label`)].map(el => el.dataset.tooltip);
    assert.deepEqual(chipTips(".header-usage"), ["5h window", "Weekly window", "5h window", "Weekly window"]);
    assert.deepEqual(chipTips(".session-quota"), [undefined, undefined], "the quota's own title already covers its windows");
    await click(setting());
    const assertOff = (stripKeys: string[], when: string) => {
      assert.equal(setting().checked, false, `the setting stays off ${when}`);
      assert.deepEqual(keys(".header-usage"), stripKeys, `the strip leaves out 5h ${when}`);
      assert.deepEqual(keys(".session-quota"), ["5h", "weekly"], "the focused session header is unchanged");
      assert.deepEqual([...container.querySelectorAll(".usage-window-label")].map(el => el.textContent), ["5h", "Weekly"], "the Usage page card is unchanged");
    };
    assertOff(["weekly", "weekly"], "after it is unchecked");
    await render(2);
    assertOff(["weekly", "weekly"], "after a reload");
    await click(container.querySelector<HTMLElement>('[aria-label="Move Codex right"]')!);
    assertOff(["weekly", "weekly"], "after a reorder");
    await click(container.querySelector<HTMLElement>('[data-reorder-key="claude"] input')!);
    await render(3);
    assertOff(["weekly"], "after hiding a harness");
    await click(setting());
    assert.deepEqual(keys(".header-usage"), ["5h", "weekly"], "turning it on shows 5h again");
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, previous);
    await window.happyDOM.close();
  }
});

test("with the 5h window off, the strip and its label drop 5h only beside a weekly window", async () => {
  const { HeaderUsageReadout } = await ssr.loadModule<typeof import("../src/HeaderUsage.tsx")>("/src/HeaderUsage.tsx");
  const { HeaderUsagePreferenceContext } = await ssr.loadModule<typeof import("../src/headerUsagePreference.ts")>("/src/headerUsagePreference.ts");
  const now = 1_784_000_100_000;
  const strip = (windows: UsageWindow[]) => {
    const html = renderComponent(HeaderUsagePreferenceContext.Provider, {
      value: { preference: { order: [], hidden: [], showFiveHour: false }, save() {} },
      children: createElement(HeaderUsageReadout, { providers: [provider({ account: "acct-a", updated_at: now / 1000 - 120, windows })], now, onOpen() {} }),
    });
    return { keys: [...html.matchAll(/data-window-key="([^"]*)"/g)].map(match => match[1]), label: /aria-label="(Usage\.[^"]*)"/.exec(html)?.[1] ?? "" };
  };
  const fiveHour = usageWindow({ used_percent: 90 });
  const weekly = usageWindow({ key: "weekly", label: "Weekly", used_percent: 20 });
  const daily = usageWindow({ key: "daily", label: "Daily", used_percent: 50 });
  const both = strip([fiveHour, weekly, daily]);
  assert.deepEqual(both.keys, ["weekly"], "no other window takes the place of 5h");
  assert.match(both.label, /Weekly 80% left/);
  assert.doesNotMatch(both.label, /5h|Daily/);
  const lone = strip([fiveHour]);
  assert.deepEqual(lone.keys, ["5h"], "an account with only a 5h window still shows it");
  assert.match(lone.label, /5h 10% left/);
});

// #1272: the synthetic two-group agy example of sympoies/nils-cli#5207.
const quotaGroup = (group: string, group_label: string, weekly: number, fiveHour: number): UsageWindow[] => [
  usageWindow({ key: "weekly", label: "Weekly", used_percent: weekly, resets_at: 4102963200, group, group_label }),
  usageWindow({ key: "5h", label: "5h", used_percent: fiveHour, resets_at: 4102462800, group, group_label }),
];
const bothGroups = () => [...quotaGroup("gemini", "Gemini", 20, 10), ...quotaGroup("claude_gpt", "Claude and GPT", 40, 30)];

/** Renders the strip, the focused session quota, the pinned account details and the Usage card of one entry. */
async function mountUsage(windows: UsageWindow[], over: Partial<ProviderUsage> = {}) {
  const { DashboardUsageContext, HeaderUsageReadout } = await ssr.loadModule<typeof import("../src/HeaderUsage.tsx")>("/src/HeaderUsage.tsx");
  const { SessionAccountBadge, SessionAccountQuota } = await ssr.loadModule<typeof import("../src/SessionAccountBadge.tsx")>("/src/SessionAccountBadge.tsx");
  const { ProviderCard } = await ssr.loadModule<typeof import("../src/UsagePanel.tsx")>("/src/UsagePanel.tsx");
  const window = new Window({ url: "https://console.example.test" });
  const previous = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  const consoleError = console.error;
  const errors: string[] = [];
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  const now = 1_784_000_100_000;
  const entry = provider({ account: "fern", updated_at: now / 1000 - 120, windows, ...over });
  const session = { id: "quota", machine: "cedar", agent: "codex", status: "running",
    codex_account: { supported: true, state: "bound", effective_account: "fern" } } as unknown as Session;
  try {
    await act(async () => root.render(createElement(DashboardUsageContext.Provider,
      { value: { providers: [entry], reachable: true, loaded: true, error: null } },
      createElement(HeaderUsageReadout, { providers: [entry], now, onOpen() {} }),
      createElement(SessionAccountQuota, { session, now }),
      createElement(SessionAccountBadge, { session, accounts: [], pending: false, onAccount: async () => {}, now }),
      createElement(ProviderCard, { provider: entry, now }))));
    await act(async () => container.querySelector<HTMLElement>("button.account-status")!.click());
    const texts = (selector: string) => [...container.querySelectorAll(selector)].map(node => node.textContent);
    // "label|window percent, ..." for each group, "window percent" for each row outside a group.
    const rows = (list: string, row: string, label: string, percent: string) =>
      [...container.querySelector(list)!.children].map(node => {
        const read = (item: Element) => `${item.querySelector(label)!.textContent} ${item.querySelector(percent)!.textContent}`;
        const items = [...node.querySelectorAll(row)].map(read);
        return items.length ? `${node.getAttribute("aria-label")}|${items.join(", ")}` : read(node);
      });
    return {
      card: rows(".usage-windows", ".usage-window", ".usage-window-label", ".usage-window-pct"),
      details: rows(".account-usage-windows", ".account-usage-window", ".account-usage-window-head > span", ".account-usage-percent"),
      headings: [texts(".usage-window-group-label"), texts(".account-usage-group-label")],
      strip: texts(".header-usage .hu-pct"),
      quota: texts(".session-quota .hu-pct"),
      stripName: container.querySelector(".header-usage")!.getAttribute("aria-label")!,
      quotaName: container.querySelector(".session-quota")!.getAttribute("aria-label")!,
      stripTips: [...container.querySelectorAll<HTMLElement>(".header-usage .hu-win [data-tooltip]")].map(node => node.dataset.tooltip!),
      errors,
    };
  } finally {
    await act(async () => root.unmount());
    console.error = consoleError;
    Object.assign(globalThis, previous);
    await window.happyDOM.close();
  }
}

test("two quota groups show separately, and the compact views name the first group", async () => {
  const view = await mountUsage(bothGroups());
  assert.deepEqual(view.card, ["Gemini|5h 90%, Weekly 80%", "Claude and GPT|5h 70%, Weekly 60%"]);
  assert.deepEqual(view.details, ["Gemini|5h 90% left, Weekly 80% left", "Claude and GPT|5h 70% left, Weekly 60% left"]);
  assert.deepEqual(view.headings, [["Gemini", "Claude and GPT"], ["Gemini", "Claude and GPT"]]);
  assert.deepEqual([view.strip, view.quota], [["90%", "80%"], ["90%", "80%"]]);
  for (const name of [view.stripName, view.quotaName]) {
    assert.match(name, /account fern, Gemini quota: 5h 90% left\. Weekly 80% left\./);
    assert.doesNotMatch(name, /Claude and GPT|70%|60%/);
  }
  assert.equal(view.stripTips.length, 4);
  assert.ok(view.stripTips.every(tip => tip.startsWith("Gemini ")), JSON.stringify(view.stripTips));
  assert.deepEqual(view.errors, []);
});

test("a single quota group and no group keep the layout without headings", async () => {
  const plain = await mountUsage([usageWindow({ key: "weekly", label: "Weekly", used_percent: 20 }), usageWindow({ used_percent: 10 })]);
  assert.deepEqual(plain.card, ["5h 90%", "Weekly 80%"]);
  assert.deepEqual(plain.details, ["Weekly 80% left", "5h 90% left"], "ungrouped details keep the reader order");
  assert.match(plain.stripName, /account fern: 5h 90% left/);
  assert.deepEqual(plain.stripTips.map(tip => tip.split(" ")[0]), ["5h", "5h", "Weekly", "Weekly"]);
  const single = await mountUsage(quotaGroup("gemini", "Gemini", 20, 10));
  assert.deepEqual(single.card, plain.card);
  assert.deepEqual(single.headings, [[], []]);
  assert.match(single.stripName, /account fern, Gemini quota: 5h 90% left/);
});

test("repeated keys in the other group and an unknown group all show", async () => {
  const view = await mountUsage([
    ...quotaGroup("other", "Other", 20, 10), ...quotaGroup("other", "Other", 40, 30),
    ...quotaGroup("future", "Future models", 60, 50), usageWindow({ used_percent: 0 }),
  ]);
  assert.deepEqual(view.card, ["Other|5h 90%, 5h 70%, Weekly 80%, Weekly 60%", "Future models|5h 50%, Weekly 40%", "5h 100%"]);
  assert.deepEqual(view.details.map(row => row.split(", ").length), [4, 2, 1]);
  assert.deepEqual(view.strip, ["90%"], "windows that can belong to different groups are not paired");
  assert.deepEqual(view.errors, [], "every row has a unique React key");
});

test("a quota group keeps its heading after the other group's retained windows expire", async () => {
  const [weekly, fiveHour, ...rest] = bothGroups();
  const view = await mountUsage([{ ...weekly!, resets_at: 1 }, { ...fiveHour!, resets_at: 1 }, ...rest], { retained: true, stale: true });
  assert.deepEqual(view.headings, [["Claude and GPT"], ["Claude and GPT"]]);
  assert.match(view.stripName, /Claude and GPT quota/);
});
