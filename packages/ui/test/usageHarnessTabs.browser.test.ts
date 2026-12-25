import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "vite";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { launchPage } from "./support/browserPage.ts";

const fixture = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { AccountDefaultsProvider, EMPTY_ACCOUNT_DEFAULT } from "/src/accountDefaults.tsx";
import { HeaderUsagePreferenceContext } from "/src/headerUsagePreference.ts";
import { DashboardUsageProvider } from "/src/HeaderUsage.tsx";
import { UsagePanel } from "/src/UsagePanel.tsx";
import { installTheme } from "/src/theme.ts";
import { syncPhoneTier } from "/src/phoneTier.ts";

const now = Date.now() / 1000;
const providers = [
  {
    provider: "claude", label: "Claude", account: "cedar@example.com", switch_key: "primary",
    plan: "max", ok: true, stale: false, updated_at: now - 120,
    windows: [
      { key: "5h", label: "5h", window_minutes: 300, resets_at: now + 7200, used_percent: 28 },
      { key: "weekly", label: "Weekly", window_minutes: 10080, resets_at: now + 3 * 86400, used_percent: 44 },
    ],
  },
  {
    provider: "claude", label: "Claude", account: "birch@example.com", switch_key: "spare",
    plan: "pro", ok: true, stale: false, updated_at: now - 180,
    windows: [
      { key: "5h", label: "5h", window_minutes: 300, resets_at: now + 10800, used_percent: 62 },
      { key: "weekly", label: "Weekly", window_minutes: 10080, resets_at: now + 5 * 86400, used_percent: 15 },
    ],
  },
  {
    provider: "codex", label: "Codex", account: "maple", switch_key: "maple",
    plan: "pro", ok: true, stale: false, updated_at: now - 90,
    windows: [
      { key: "weekly", label: "Weekly", window_minutes: 10080, resets_at: now + 2 * 86400, used_percent: 35 },
    ],
  },
  {
    provider: "codex", label: "Codex", account: "alder", switch_key: "alder",
    plan: "plus", ok: true, stale: false, updated_at: now - 240,
    windows: [
      { key: "weekly", label: "Weekly", window_minutes: 10080, resets_at: now + 4 * 86400, used_percent: 72 },
    ],
  },
  {
    provider: "agy", label: "Antigravity", account: "fern", switch_key: "fern", current: true,
    plan: "pro", ok: true, stale: false, updated_at: now - 60,
    windows: [
      { key: "5h", label: "5h", window_minutes: 300, resets_at: now + 5400, used_percent: 18 },
    ],
  },
];
window.fetch = async () => Response.json({ ok: true, data: { providers, reachable: true } });
const theme = installTheme();
theme.setMode(window.__themeMode || "dark");
syncPhoneTier();
const pref = { order: ["claude", "codex", "agy"], hidden: [] };
const defaults = {
  claude: { ...EMPTY_ACCOUNT_DEFAULT, activeAccount: "primary", accounts: ["primary", "spare"], reachable: true, loaded: true },
  codex: { ...EMPTY_ACCOUNT_DEFAULT, activeAccount: "maple", accounts: ["maple", "alder"], reachable: true, loaded: true },
  agy: { ...EMPTY_ACCOUNT_DEFAULT, activeAccount: "fern", accounts: ["fern"], reachable: true, loaded: true },
};
createRoot(document.querySelector("#root")).render(
  h(DashboardUsageProvider, null,
    h(HeaderUsagePreferenceContext.Provider, { value: { preference: pref, setPreference: () => {} } },
      h(AccountDefaultsProvider, { value: defaults },
        h(UsagePanel, { onExit: () => {} })))),
);
`;

test("UsagePanel renders harness filter tabs with underline styling, matching badge frame, and tabpanel linkage", async (t) => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const bundle = await build({
    configFile: false,
    root: new URL("..", import.meta.url).pathname,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    resolve: { conditions: ["source"] },
    plugins: [{
      name: "usage-harness-tabs-fixture",
      resolveId(id) { if (id.endsWith("usage-harness-tabs-fixture")) return "\0usage-harness-tabs-fixture"; },
      load(id) { if (id === "\0usage-harness-tabs-fixture") return fixture; },
    }],
    build: { write: false, lib: { entry: "usage-harness-tabs-fixture", name: "UsageTabsFixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.find(chunk => chunk.type === "chunk")?.code;
  assert.ok(code);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const shotDir = process.env.USAGE_TABS_SCREENSHOT_DIR;
  if (shotDir) mkdirSync(shotDir, { recursive: true });
  const page = await launchPage();
  try {
    const viewports = [
      { name: "desktop", width: 1280, height: 900, mobile: false },
      { name: "phone", width: 390, height: 844, mobile: true },
    ] as const;
    const themes = [
      { name: "dark", mode: "dark" },
      { name: "light", mode: "paper" },
    ] as const;
    for (const theme of themes) {
      for (const vp of viewports) {
        await t.test(`${theme.name}-${vp.name}`, async () => {
          await page.setViewport(vp.width, vp.height, 1, vp.mobile);
          await page.navigate("data:text/html,<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><div id=root></div>");
          await page.evaluate(`document.head.insertAdjacentHTML("beforeend", ${JSON.stringify("<style>" + css + "</style>")})`);
          await page.evaluate(`window.__themeMode = ${JSON.stringify(theme.mode)}; try { localStorage.removeItem("ac.usageHarnessFilter"); } catch {}`);
          await page.evaluate(code);
          const state = await page.evaluate(`(async () => {
            for (let i = 0; i < 120; i++) {
              await new Promise(requestAnimationFrame);
              if (document.querySelector('[role="tablist"]') && document.querySelectorAll('.usage-provider').length === 5) break;
            }
            const tablist = document.querySelector('[role="tablist"]');
            const panel = document.querySelector('.usage-providers');
            const tabs = [...document.querySelectorAll('[role="tab"]')];
            const listStyle = tablist ? getComputedStyle(tablist) : null;
            return {
              hasTablist: Boolean(tablist),
              listBorderBottomWidth: listStyle?.borderBottomWidth ?? null,
              listBorderBottomStyle: listStyle?.borderBottomStyle ?? null,
              panelRole: panel?.getAttribute('role') ?? null,
              panelLabelledBy: panel?.getAttribute('aria-labelledby') ?? null,
              cardCount: document.querySelectorAll('.usage-provider').length,
              tabs: tabs.map(tab => {
                const style = getComputedStyle(tab);
                const badge = tab.querySelector('.agent-badge');
                const badgeRect = badge?.getBoundingClientRect();
                const badgeStyle = badge ? getComputedStyle(badge) : null;
                return {
                  id: tab.id,
                  label: tab.getAttribute('aria-label'),
                  selected: tab.getAttribute('aria-selected'),
                  controls: tab.getAttribute('aria-controls'),
                  count: tab.querySelector('.usage-harness-filter-count')?.textContent?.trim() ?? null,
                  borderTopWidth: style.borderTopWidth,
                  borderLeftWidth: style.borderLeftWidth,
                  borderRightWidth: style.borderRightWidth,
                  borderBottomWidth: style.borderBottomWidth,
                  borderBottomColor: style.borderBottomColor,
                  badgeWidth: badgeRect ? Math.round(badgeRect.width) : null,
                  badgeHeight: badgeRect ? Math.round(badgeRect.height) : null,
                  badgeRadius: badgeStyle?.borderTopLeftRadius ?? null,
                  badgeOpacity: badgeStyle ? Number(badgeStyle.opacity) : null,
                };
              }),
            };
          })()`) as {
            hasTablist: boolean;
            listBorderBottomWidth: string | null;
            listBorderBottomStyle: string | null;
            panelRole: string | null;
            panelLabelledBy: string | null;
            cardCount: number;
            tabs: Array<{
              id: string;
              label: string | null;
              selected: string | null;
              controls: string | null;
              count: string | null;
              borderTopWidth: string;
              borderLeftWidth: string;
              borderRightWidth: string;
              borderBottomWidth: string;
              borderBottomColor: string;
              badgeWidth: number | null;
              badgeHeight: number | null;
              badgeRadius: string | null;
              badgeOpacity: number | null;
            }>;
          };
          assert.equal(state.hasTablist, true);
          assert.equal(state.listBorderBottomWidth, "1px");
          assert.equal(state.listBorderBottomStyle, "solid");
          assert.equal(state.panelRole, "tabpanel");
          assert.equal(state.cardCount, 5);
          assert.equal(state.tabs.length, 4);
          assert.equal(state.panelLabelledBy, state.tabs[0]!.id);
          assert.deepEqual(state.tabs.map(tab => tab.label), ["All providers", "Claude", "Codex", "Antigravity"]);
          assert.deepEqual(state.tabs.map(tab => tab.count), ["5", "2", "2", "1"]);
          // Active tab has 2px underline and full-opacity icon; inactive has no visible border and ~0.6 opacity.
          const [allTab, ...providerTabs] = state.tabs;
          assert.equal(allTab!.borderBottomWidth, "2px");
          assert.equal(allTab!.borderTopWidth, "0px");
          assert.equal(allTab!.borderLeftWidth, "0px");
          assert.equal(allTab!.borderRightWidth, "0px");
          assert.equal(allTab!.badgeOpacity, 1);
          for (const tab of providerTabs) {
            assert.equal(tab.borderTopWidth, "0px");
            assert.equal(tab.borderLeftWidth, "0px");
            assert.equal(tab.borderRightWidth, "0px");
            assert.notEqual(tab.borderBottomColor, allTab!.borderBottomColor);
            assert.equal(tab.badgeOpacity, 0.6);
            // All icon matches provider badge round frame dimensions and border-radius.
            assert.equal(tab.badgeWidth, allTab!.badgeWidth);
            assert.equal(tab.badgeHeight, allTab!.badgeHeight);
            assert.equal(tab.badgeRadius, allTab!.badgeRadius);
          }
          if (shotDir) {
            writeFileSync(join(shotDir, `${theme.name}-${vp.name}.png`), await page.screenshot());
          }
          // Clicking Codex updates aria-selected, tabpanel aria-labelledby, and visible card count.
          await page.evaluate(`document.querySelector('[role="tab"][aria-label="Codex"]').click()`);
          const afterClick = await page.evaluate(`(async () => {
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
            const panel = document.querySelector('.usage-providers');
            const codex = document.querySelector('[role="tab"][aria-label="Codex"]');
            return {
              cardCount: document.querySelectorAll('.usage-provider').length,
              codexSelected: codex?.getAttribute('aria-selected') ?? null,
              codexOpacity: codex?.querySelector('.agent-badge') ? Number(getComputedStyle(codex.querySelector('.agent-badge')).opacity) : null,
              panelLabelledBy: panel?.getAttribute('aria-labelledby') ?? null,
              codexId: codex?.id ?? null,
            };
          })()`) as { cardCount: number; codexSelected: string | null; codexOpacity: number | null; panelLabelledBy: string | null; codexId: string | null };
          assert.equal(afterClick.cardCount, 2);
          assert.equal(afterClick.codexSelected, "true");
          assert.equal(afterClick.codexOpacity, 1);
          assert.equal(afterClick.panelLabelledBy, afterClick.codexId);
        });
      }
    }
  } finally {
    await page.close();
  }
});
