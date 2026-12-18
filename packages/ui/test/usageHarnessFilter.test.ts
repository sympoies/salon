import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ProviderUsage } from "../src/api.ts";
import {
  loadUsageHarnessFilter,
  saveUsageHarnessFilter,
  usageHarnessCards,
  usageHarnessCounts,
  usageHarnessOptions,
} from "../src/usageHarnessFilter.ts";

function card(provider: string, account: string, weeklyReset: number | null): ProviderUsage {
  return {
    provider, account, label: provider, ok: true, stale: false, plan: null,
    windows: [{ key: "weekly", label: "Weekly", used_percent: 10, window_minutes: 10080, resets_at: weeklyReset }],
    updated_at: null, note: null, error: null, reason_code: null, reset_credits: null,
  } as ProviderUsage;
}

const cards = [
  card("claude", "c-late", 300), card("codex", "x-late", 400), card("agy", "a-1", 500),
  card("claude", "c-soon", 100), card("codex", "x-soon", 200),
];
const names = (list: readonly ProviderUsage[]) => list.map(entry => entry.account);
const defaults = { order: [], hidden: [] };

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

test("All shows every card grouped by harness, soonest weekly reset first within a harness", () => {
  assert.equal(usageHarnessCards(cards, defaults, "all").length, cards.length);
  const claudeFirst = { order: ["claude", "codex", "agy"], hidden: [] };
  assert.deepEqual(names(usageHarnessCards(cards, claudeFirst, "all")), ["c-soon", "c-late", "x-soon", "x-late", "a-1"]);
});

test("a selected harness shows only its own cards, in the existing account order", () => {
  assert.deepEqual(names(usageHarnessCards(cards, defaults, "codex")), ["x-soon", "x-late"]);
  assert.deepEqual(names(usageHarnessCards(cards, defaults, "claude")), ["c-soon", "c-late"]);
});

test("harness order follows the Header usage order, e.g. Codex first", () => {
  const codexFirst = { order: ["codex", "claude", "agy"], hidden: [] };
  assert.deepEqual(usageHarnessOptions(cards, codexFirst), ["codex", "claude", "agy"]);
  assert.deepEqual(names(usageHarnessCards(cards, codexFirst, "all")), ["x-soon", "x-late", "c-soon", "c-late", "a-1"]);
});

test("harnesses unchecked in the Header usage setting still show, after the checked ones", () => {
  const pref = { order: ["codex", "claude", "agy"], hidden: ["codex"] };
  assert.deepEqual(usageHarnessOptions(cards, pref), ["claude", "agy", "codex"]);
  assert.deepEqual(names(usageHarnessCards(cards, pref, "all")), ["c-soon", "c-late", "a-1", "x-soon", "x-late"]);
});

test("a selected harness with no cards falls back to All", () => {
  const withoutAgy = cards.filter(entry => entry.provider !== "agy");
  assert.equal(usageHarnessCards(withoutAgy, defaults, "agy").length, withoutAgy.length);
});

test("the selected filter is remembered on the device and restored", () => {
  const storage = memoryStorage();
  assert.equal(loadUsageHarnessFilter(storage), "all");
  saveUsageHarnessFilter("codex", storage);
  assert.equal(loadUsageHarnessFilter(storage), "codex");
  assert.equal(loadUsageHarnessFilter(memoryStorage({ "ac.usageHarnessFilter": "other" })), "all");
});

test("counts match the cards shown for All and each provider", () => {
  assert.deepEqual(usageHarnessCounts(cards, defaults), { all: 5, claude: 2, codex: 2, agy: 1 });
  const withoutAgy = cards.filter(entry => entry.provider !== "agy");
  assert.deepEqual(usageHarnessCounts(withoutAgy, defaults), { all: 4, claude: 2, codex: 2 });
  assert.equal(usageHarnessCounts(withoutAgy, defaults).all, usageHarnessCards(withoutAgy, defaults, "all").length);
  assert.deepEqual(usageHarnessCounts([], defaults), { all: 0 });
});
