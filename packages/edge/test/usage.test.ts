import { strict as assert } from "node:assert";
import { test } from "node:test";
import { normalizeProviders } from "../src/usage.ts";

// The usage reader (host-local, summit-infra) is the source of truth for the
// numbers; the edge only normalizes its payload into a stable, defensively-typed
// shape so a malformed/partial reader response can never crash the panel.

test("normalizeProviders maps a well-formed codex provider with two windows", () => {
  const out = normalizeProviders({
    providers: [
      {
        provider: "codex",
        label: "Codex",
        ok: true,
        stale: false,
        plan: "chatgpt",
        reset_credits: { available_count: 2 },
        updated_at: 1783288000,
        windows: [
          { key: "5h", label: "5h", used_percent: 86, window_minutes: 300, resets_at: 1783288112 },
          { key: "weekly", label: "Weekly", used_percent: 78, window_minutes: 10080, resets_at: 1783390857 },
        ],
      },
    ],
  });
  assert.equal(out.length, 1);
  const p = out[0]!;
  assert.equal(p.provider, "codex");
  assert.equal(p.label, "Codex");
  assert.equal(p.ok, true);
  assert.equal(p.stale, false);
  assert.equal(p.plan, "chatgpt");
  assert.deepEqual(p.reset_credits, { available_count: 2 });
  assert.equal(p.updated_at, 1783288000);
  assert.equal(p.windows.length, 2);
  assert.deepEqual(p.windows[0], {
    key: "5h",
    label: "5h",
    used_percent: 86,
    window_minutes: 300,
    resets_at: 1783288112,
  });
});

test("normalizeProviders accepts agent-session reset aliases and ISO timestamps", () => {
  const out = normalizeProviders({
    providers: [
      {
        provider: "claude",
        label: "Claude",
        ok: true,
        windows: [
          { key: "5h", label: "5h", used_percent: 24, window_minutes: 300, reset_at: "2030-01-01T00:00:00.328421+00:00" },
          { key: "weekly", label: "Weekly", used_percent: 3, window_minutes: 10080, reset_at_epoch: 1893542400 },
        ],
      },
    ],
  });

  assert.deepEqual(
    out[0]!.windows.map((w) => w.resets_at),
    [1893456000, 1893542400],
  );
});

test("normalizeProviders unwraps agent-session usage envelopes", () => {
  const out = normalizeProviders({
    schema_version: "cli.agent-session.serve.v1",
    ok: true,
    data: {
      machine: "local",
      usage: {
        schema_version: "agent-session.usage.v1",
        ok: true,
        providers: [
          {
            id: "claude",
            label: "Claude",
            ok: true,
            source: "claude-cli",
            windows: [
              { label: "5h", used_percent: 55, reset_at: "3:20pm(Asia/Taipei)", reset_at_epoch: 1783668000 },
              { label: "Weekly", used_percent: 7, reset_at: "2026-07-12T13:00:00.054659+00:00", reset_at_epoch: 1783861200 },
            ],
          },
        ],
      },
    },
  });

  assert.equal(out.length, 1);
  assert.equal(out[0]!.provider, "claude");
  assert.deepEqual(
    out[0]!.windows.map((w) => [w.key, w.label, w.window_minutes, w.resets_at]),
    [
      ["5h", "5h", 300, 1783668000],
      ["weekly", "Weekly", 10080, 1783861200],
    ],
  );
});

test("normalizeProviders defaults missing fields (label<-provider, ok<-true, nulls)", () => {
  const out = normalizeProviders({ providers: [{ provider: "claude", stale: true }] });
  assert.equal(out.length, 1);
  const p = out[0]!;
  assert.equal(p.label, "claude"); // falls back to provider id
  assert.equal(p.ok, true); // absent ok is treated as ok:true
  assert.equal(p.stale, true);
  assert.equal(p.plan, null);
  assert.equal(p.updated_at, null);
  assert.equal(p.note, null);
  assert.equal(p.reset_credits, null);
  assert.equal(p.error, null);
  assert.deepEqual(p.windows, []);
});

test("normalizeProviders omits the retention fields without a literal opt-in", () => {
  for (const retained of [undefined, false, "true", 1]) {
    const [entry] = normalizeProviders({
      providers: [{ provider: "claude", retained, backoff_until: 1_800_000_900 }],
    });
    assert.equal(Object.hasOwn(entry!, "retained"), false);
    assert.equal(Object.hasOwn(entry!, "backoff_until"), false);
  }
});

test("normalizeProviders retains the marker when the optional backoff is absent or invalid", () => {
  for (const backoffUntil of [undefined, null, "1800000900", Number.NaN, -1, Infinity, 1_800_000_900_000]) {
    const [entry] = normalizeProviders({ providers: [{ provider: "claude", retained: true, backoff_until: backoffUntil }] });
    assert.equal(entry?.retained, true);
    assert.equal(Object.hasOwn(entry!, "backoff_until"), false);
  }
});

test("normalizeProviders accepts only nonnegative integer reset credits", () => {
  const out = normalizeProviders({
    providers: [
      { provider: "codex", account: "zero", reset_credits: { available_count: 0 } },
      { provider: "codex", account: "negative", reset_credits: { available_count: -1 } },
      { provider: "codex", account: "fraction", reset_credits: { available_count: 1.5 } },
      { provider: "codex", account: "string", reset_credits: { available_count: "2" } },
    ],
  });
  assert.deepEqual(out.map((provider) => provider.reset_credits), [
    { available_count: 0 },
    null,
    null,
    null,
  ]);
});

test("normalizeProviders coerces non-finite numbers to null and drops keyless windows", () => {
  const out = normalizeProviders({
    providers: [
      {
        provider: "codex",
        windows: [
          { used_percent: 1 }, // dropped: no stable key
          { key: "5h", used_percent: "oops", window_minutes: null, resets_at: 1783288112 },
        ],
      },
    ],
  });
  const p = out[0]!;
  assert.equal(p.windows.length, 1);
  assert.equal(p.windows[0]!.key, "5h");
  assert.equal(p.windows[0]!.label, "5h"); // label falls back to key
  assert.equal(p.windows[0]!.used_percent, null); // non-number coerced to null
  assert.equal(p.windows[0]!.window_minutes, 300); // inferred from the stable key
  assert.equal(p.windows[0]!.resets_at, 1783288112);
});

test("normalizeProviders skips non-object / provider-less entries and non-array payloads", () => {
  assert.deepEqual(normalizeProviders({ providers: [null, 3, {}, { label: "x" }] }), []);
  assert.deepEqual(normalizeProviders({}), []);
  assert.deepEqual(normalizeProviders(null), []);
  assert.deepEqual(normalizeProviders({ providers: "nope" }), []);
});

test("normalizeProviders preserves an ok:false provider with its error string", () => {
  const out = normalizeProviders({
    providers: [{ provider: "codex", ok: false, error: "no rollout files found" }],
  });
  assert.equal(out[0]!.ok, false);
  assert.equal(out[0]!.error, "no rollout files found");
});

test("normalizeProviders accepts allowlisted reason codes and nested agent-session errors", () => {
  const out = normalizeProviders({
    providers: [
      {
        id: "claude",
        label: "Claude",
        ok: false,
        reason_code: "organization_disabled",
        error: { code: "request-failed", message: "provider access disabled" },
      },
      {
        id: "codex",
        label: "Codex",
        ok: false,
        reason_code: "future_secret_reason",
        error: { code: "request-failed", message: "generic failure" },
      },
    ],
  });

  assert.equal(out[0]!.reason_code, "organization_disabled");
  assert.equal(out[0]!.error, "provider access disabled");
  assert.equal(out[1]!.reason_code, null);
  assert.equal(out[1]!.error, "generic failure");
});

test("normalizeProviders clamps used_percent into [0, 100]", () => {
  const out = normalizeProviders({
    providers: [
      {
        provider: "codex",
        windows: [
          { key: "over", used_percent: 150 },
          { key: "under", used_percent: -5 },
          { key: "ok", used_percent: 42 },
        ],
      },
    ],
  });
  const byKey = Object.fromEntries(out[0]!.windows.map((w) => [w.key, w.used_percent]));
  assert.equal(byKey.over, 100);
  assert.equal(byKey.under, 0);
  assert.equal(byKey.ok, 42);
});

test("normalizeProviders dedupes providers by id (keeps the first)", () => {
  const out = normalizeProviders({
    providers: [
      { provider: "codex", label: "First" },
      { provider: "codex", label: "Second" },
      { provider: "claude", label: "Claude" },
    ],
  });
  assert.deepEqual(
    out.map((p) => `${p.provider}:${p.label}`),
    ["codex:First", "claude:Claude"],
  );
});

test("normalizeProviders keeps multiple same-provider entries distinguished by account", () => {
  // codex reports one entry per configured account (all provider:"codex"); they
  // must survive as distinct cards, deduped only on the (provider, account) pair.
  const out = normalizeProviders({
    providers: [
      { provider: "codex", account: "galaxy", label: "Codex", plan: "pro" },
      { provider: "codex", account: "poies", label: "Codex", plan: "team" },
      { provider: "codex", account: "galaxy", label: "dup" }, // (codex,galaxy) dupe -> dropped
      { provider: "claude", label: "Claude" },
    ],
  });
  assert.deepEqual(
    out.map((p) => `${p.provider}:${p.account}`),
    ["codex:galaxy", "codex:poies", "claude:null"],
  );
});

test("normalizeProviders defaults a missing/empty account to null", () => {
  const out = normalizeProviders({ providers: [{ provider: "codex" }, { provider: "claude", account: "" }] });
  assert.equal(out[0]!.account, null);
  assert.equal(out[1]!.account, null); // empty string is not a usable nickname
});

test("normalizeProviders dedupes windows by key (keeps the first)", () => {
  const out = normalizeProviders({
    providers: [
      {
        provider: "codex",
        windows: [
          { key: "5h", label: "first 5h" },
          { key: "5h", label: "dup 5h" },
          { key: "weekly", label: "Weekly" },
        ],
      },
    ],
  });
  assert.deepEqual(
    out[0]!.windows.map((w) => `${w.key}:${w.label}`),
    ["5h:first 5h", "weekly:Weekly"],
  );
});

test("normalizeProviders keeps a bounded, deduped host list and keys entries by it", () => {
  const out = normalizeProviders({
    providers: [
      { provider: "claude", account: "a@example.com", hosts: ["cedar", "mesa", "cedar", "", 7, "x".repeat(65)] },
      { provider: "claude", account: null, ok: false, hosts: ["maple"] },
      { provider: "claude", account: null, ok: false, hosts: ["m5"] },
      { provider: "claude", account: null, ok: false, hosts: ["m5"] },
      { provider: "claude", account: "x@example.com", hosts: [] },
      { provider: "claude", account: "y@example.com", hosts: ["x".repeat(65), 3] },
      { provider: "claude", account: "z@example.com", hosts: "m2" },
      { provider: "claude" },
    ],
  });
  // An entry that claims hosts but names no valid one is dropped, never sent unscoped.
  assert.deepEqual(out.map((p) => p.hosts), [["cedar", "mesa"], ["maple"], ["m5"], undefined]);
});

test("normalizeProviders passes an optional scoped weekly window through and omits it otherwise", () => {
  const [entry] = normalizeProviders({
    providers: [
      {
        provider: "claude",
        windows: [
          { key: "weekly", label: "Weekly", used_percent: 20, resets_at: 1783390857 },
          {
            key: "weekly_scoped",
            kind: "weekly_scoped",
            model: "Synthetic Model",
            label: "Weekly",
            used_percent: 30,
            allowance_percent_of_weekly: 40,
            resets_at: 1783390857,
          },
        ],
      },
    ],
  });
  const [weekly, scoped] = entry!.windows;
  assert.equal(Object.hasOwn(weekly!, "scope"), false);
  assert.equal(scoped!.used_percent, 30);
  assert.deepEqual(scoped!.scope, { model: "Synthetic Model", allowance_percent_of_weekly: 40 });
  const [bare] = normalizeProviders({
    providers: [{ provider: "claude", windows: [{ key: "weekly_scoped", kind: "weekly_scoped", used_percent: 10 }] }],
  });
  assert.equal(Object.hasOwn(bare!.windows[0]!, "scope"), false, "a scoped window without a model name carries no scope");
});

test("normalizeProviders passes the reset-data stale marker through and omits it otherwise", () => {
  const read = (extra: Record<string, unknown>) =>
    normalizeProviders({ providers: [{ provider: "claude", windows: [], limit_resets: {}, ...extra }] })[0]!;
  const stale = read({ limit_resets_stale: true, limit_resets_checked_at: 1790812800 });
  assert.equal(stale.limit_resets_stale, true);
  assert.equal(stale.limit_resets_checked_at, 1790812800);
  const staleNoTime = read({ limit_resets_stale: true });
  assert.equal(staleNoTime.limit_resets_stale, true);
  assert.equal(staleNoTime.limit_resets_checked_at, null);
  const fresh = read({});
  assert.equal(Object.hasOwn(fresh, "limit_resets_stale"), false);
  assert.equal(Object.hasOwn(fresh, "limit_resets_checked_at"), false);
});

test("normalizeProviders emits the reset-data stale marker only for a Claude entry with a limit_resets block and a literal true", () => {
  const read = (provider: string, extra: Record<string, unknown>) =>
    normalizeProviders({ providers: [{ provider, windows: [], ...extra }] })[0]!;
  const noMarker = (entry: ReturnType<typeof read>) => {
    assert.equal(Object.hasOwn(entry, "limit_resets_stale"), false);
    assert.equal(Object.hasOwn(entry, "limit_resets_checked_at"), false);
  };
  noMarker(read("claude", { limit_resets: {}, limit_resets_stale: "true", limit_resets_checked_at: 1790812800 }));
  noMarker(read("codex", { limit_resets: {}, limit_resets_stale: true, limit_resets_checked_at: 1790812800 }));
  noMarker(read("claude", { limit_resets_stale: true, limit_resets_checked_at: 1790812800 }));
});

test("normalizeProviders emits scope only for a weekly_scoped window that names a model", () => {
  const [entry] = normalizeProviders({
    providers: [
      {
        provider: "claude",
        windows: [{ key: "weekly", kind: "weekly", model: "Synthetic Model", allowance_percent_of_weekly: 40, used_percent: 10 }],
      },
    ],
  });
  assert.equal(Object.hasOwn(entry!.windows[0]!, "scope"), false, "a model name on another kind carries no scope");
});

test("normalizeProviders keeps one window per model when scoped windows carry no key", () => {
  const [entry] = normalizeProviders({
    providers: [
      {
        provider: "claude",
        windows: [
          { kind: "weekly_scoped", label: "weekly_scoped:Synthetic Alpha", model: "Synthetic Alpha", used_percent: 10, allowance_percent_of_weekly: 30 },
          { kind: "weekly_scoped", label: "weekly_scoped:Synthetic Beta", model: "Synthetic Beta", used_percent: 20, allowance_percent_of_weekly: 50 },
        ],
      },
    ],
  });
  assert.equal(entry!.windows.length, 2);
  assert.deepEqual(entry!.windows.map((w) => w.scope?.model), ["Synthetic Alpha", "Synthetic Beta"]);
  assert.notEqual(entry!.windows[0]!.key, entry!.windows[1]!.key);
});

test("usage excludes unsupported providers", () => {
  const providers = normalizeProviders({ providers: [{ provider: "gemini" }, { provider: "codex" }] });
  assert.deepEqual(providers.map(provider => provider.provider), ["codex"]);
});

// nils-cli v1.47.4 edge-usage-agy fixtures, with a fixed success timestamp.
test("normalizeProviders preserves the active Agy windows and unknown states", () => {
  const active = {
    provider: "agy", account: "active", label: "Agy", ok: true, stale: false, plan: null,
    windows: [
      { key: "5h", label: "5h", used_percent: 25, window_minutes: 300, resets_at: 4102462800 },
      { key: "weekly", label: "Weekly", used_percent: 40, window_minutes: 10080, resets_at: 4102963200 },
    ],
    updated_at: 1790000000, note: null, error: null, reason_code: null, reset_credits: null,
  };
  assert.deepEqual(normalizeProviders({ providers: [active] }), [active]);
  for (const [account, reason_code, error] of [
    ["active", "auth_required", "Sign in to Agy to view usage."],
    ["active", "service_unavailable", "Agy is not installed."],
    [null, "service_unavailable", "Agy usage is unavailable right now."],
  ]) {
    const unknown = {
      ...active, account, ok: false, stale: true, windows: [], updated_at: null, note: error, error, reason_code,
    };
    assert.deepEqual(normalizeProviders({ providers: [unknown] }), [unknown]);
  }
});

test("Antigravity usage keys saved profiles by nickname and keeps only a valid current marker", () => {
  const entries = normalizeProviders({ providers: [
    { provider: "agy", account: "fern", current: "true" },
    { provider: "agy", account: "pine", current: true },
    ...["active", "active-login", "active-login-2", "invalid name"].map(account =>
      ({ provider: "agy", account, current: true, switch_key: "ignored" })),
  ] });
  assert.deepEqual(entries.map(entry => entry.switch_key), ["fern", "pine", undefined, undefined, undefined, undefined]);
  assert.deepEqual(entries.filter(entry => entry.current).map(entry => entry.account), ["pine"]);
});

// The synthetic two-group agy example of sympoies/nils-cli#5207.
const agyGroupWindows = [
  { key: "weekly", label: "Weekly", used_percent: 20, window_minutes: 10080, resets_at: 4102963200, group: "gemini", group_label: "Gemini" },
  { key: "5h", label: "5h", used_percent: 10, window_minutes: 300, resets_at: 4102462800, group: "gemini", group_label: "Gemini" },
  { key: "weekly", label: "Weekly", used_percent: 40, window_minutes: 10080, resets_at: 4102966800, group: "claude_gpt", group_label: "Claude and GPT" },
  { key: "5h", label: "5h", used_percent: 30, window_minutes: 300, resets_at: 4102466400, group: "claude_gpt", group_label: "Claude and GPT" },
];
const agyWindows = (windows: unknown[]) =>
  normalizeProviders({ providers: [{ provider: "agy", account: "fern", windows }] })[0]!.windows;

test("normalizeProviders keeps the windows of both agy quota groups", () => {
  assert.deepEqual(agyWindows(agyGroupWindows), agyGroupWindows);
});

test("normalizeProviders drops a repeated window only inside a known quota group", () => {
  const repeat = (group: string, group_label: string) => [10, 20].map(used_percent =>
    ({ key: "5h", label: "5h", used_percent, window_minutes: 300, resets_at: 4102462800, group, group_label }));
  assert.deepEqual(agyWindows(repeat("gemini", "Gemini")), repeat("gemini", "Gemini").slice(0, 1));
  // These can stand for more than one group, so a repeated key is not a duplicate.
  assert.deepEqual(agyWindows(repeat("other", "Other")), repeat("other", "Other"));
  assert.deepEqual(agyWindows(repeat("future", "Future models")), repeat("future", "Future models"));
});

test("normalizeProviders treats a window without both group fields as ungrouped", () => {
  const plain = { key: "5h", label: "5h", used_percent: 10, window_minutes: 300, resets_at: 4102462800 };
  for (const partial of [{ group: "gemini" }, { group_label: "Gemini" }, { group: "gemini", group_label: 3 }, { group: "", group_label: "Gemini" }]) {
    assert.deepEqual(agyWindows([{ ...plain, ...partial }, { ...plain, used_percent: 90 }]), [plain], JSON.stringify(partial));
  }
});

test("normalizeProviders copies the paused marker only from an exact true", () => {
  const out = normalizeProviders({ providers: [
    { provider: "claude", account: "claude-marked", paused: true },
    { provider: "codex", account: "codex-marked", paused: true },
    { provider: "agy", account: "agy-marked", paused: true },
    { provider: "codex", account: "string", paused: "true" },
    { provider: "codex", account: "numeric", paused: 1 },
    { provider: "codex", account: "false", paused: false },
    { provider: "codex", account: "absent" },
  ] });
  assert.equal(out.length, 7);
  for (const entry of out.slice(0, 3)) {
    assert.equal(entry.paused, true, entry.account ?? "unknown");
  }
  for (const entry of out.slice(3)) {
    assert.equal("paused" in entry, false, entry.account ?? "unknown");
  }
});
