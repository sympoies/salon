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
import { AccountIdentitiesProvider } from "/src/accountIdentities.tsx";
import { DashboardUsageProvider } from "/src/HeaderUsage.tsx";
import { Modal } from "/src/Modal.tsx";
import { UsagePanel } from "/src/UsagePanel.tsx";
import { installTheme } from "/src/theme.ts";
import { syncPhoneTier } from "/src/phoneTier.ts";

const now = Date.now() / 1000;
const windows = [
  { key: "5h", label: "5h", window_minutes: 300, resets_at: now + 7200, used_percent: 28 },
  { key: "weekly", label: "Weekly", window_minutes: 10080, resets_at: now + 3 * 86400, used_percent: 44 },
];
const entry = { ok: true, stale: false, updated_at: now - 60, windows };
const names = {
  claude: ["claude-long-synthetic-account", "birch-long-synthetic-account"],
  codex: ["codex-long-synthetic-account", "alder"],
  agy: ["antigravity-long-synthetic-account", "fern"],
};
const providers = [
  { ...entry, provider: "claude", label: "Claude", account: "a@example.com", switch_key: names.claude[0], plan: null },
  { ...entry, provider: "claude", label: "Claude", account: names.claude[1], switch_key: names.claude[1], plan: "max" },
  { ...entry, provider: "codex", label: "Codex", account: names.codex[0], switch_key: names.codex[0], plan: null, reset_credits: { available_count: 2 } },
  { ...entry, provider: "codex", label: "Codex", account: names.codex[1], switch_key: names.codex[1], plan: "plus" },
  { ...entry, provider: "agy", label: "Agy", account: names.agy[0], switch_key: names.agy[0], plan: null },
  { ...entry, provider: "agy", label: "Agy", account: names.agy[1], switch_key: names.agy[1], plan: null },
];
window.fetch = async () => Response.json({ ok: true, data: { providers, reachable: true } });
window.switched = [];
const control = provider => ({ ...EMPTY_ACCOUNT_DEFAULT, activeAccount: names[provider][0], accounts: names[provider],
  reachable: true, loaded: true, switchAccount: async name => { window.switched.push(name); } });
installTheme().setMode("dark");
syncPhoneTier();
const anchor = innerWidth > 760;
createRoot(document.querySelector("#root")).render(
  h(DashboardUsageProvider, null,
    h(AccountDefaultsProvider, { value: { claude: control("claude"), codex: control("codex"), agy: control("agy") } },
      h(AccountIdentitiesProvider, { lookup: (provider, account) => account === names.claude[0] ? "a@example.com" : null },
        h(Modal, { className: "page-overlay" + (anchor ? " usage-anchored" : ""), backdropClassName: anchor ? "usage-anchored-backdrop" : "app-overlay",
          style: anchor ? { "--usage-anchor-center": "600px", "--usage-anchor-bottom": "48px" } : undefined,
          onClose: () => {}, ariaLabel: "Usage" },
          h(UsagePanel, { onExit: () => {}, canResetRateLimits: true }))))));
`;

interface Card {
  readonly name: string;
  readonly inside: boolean;
  readonly nameLines: number;
  readonly cut: boolean;
  readonly ellipsis: boolean;
  readonly nameWidth: number;
  readonly rowFull: boolean;
  readonly tooltip: string | null;
  readonly badges: readonly string[];
  readonly badgeLines: number;
}

test("Usage cards keep long account names and badges on one line inside the screen", async (t) => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const bundle = await build({
    configFile: false,
    root: new URL("..", import.meta.url).pathname,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    resolve: { conditions: ["source"] },
    plugins: [{
      name: "usage-card-width-fixture",
      resolveId(id) { if (id.endsWith("usage-card-width-fixture")) return "\0usage-card-width-fixture"; },
      load(id) { if (id === "\0usage-card-width-fixture") return fixture; },
    }],
    build: { write: false, lib: { entry: "usage-card-width-fixture", name: "UsageCardWidthFixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.find(chunk => chunk.type === "chunk")?.code;
  assert.ok(code);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const evidence = process.env.AGENT_CONSOLE_UI_SCREENSHOT_DIR;
  if (evidence) mkdirSync(evidence, { recursive: true });
  const page = await launchPage();
  try {
    for (const [width, height] of [[360, 780], [1200, 820]] as const) {
      await t.test(String(width), async () => {
        await page.setViewport(width, height, 1, width < 760);
        await page.navigate("data:text/html,<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><div id=root></div>");
        await page.evaluate(`document.head.insertAdjacentHTML("beforeend", ${JSON.stringify("<style>" + css + "</style>")})`);
        await page.evaluate(code);
        const state = await page.evaluate<{ sideways: number; cards: Card[] }>(`(async () => {
          const cards = () => [...document.querySelectorAll(".usage-provider:not(.usage-skeleton)")];
          for (let i = 0; i < 120 && cards().length !== 6; i++) await new Promise(requestAnimationFrame);
          const lines = node => {
            const range = document.createRange();
            range.selectNodeContents(node);
            return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size;
          };
          const panel = document.querySelector(".page-overlay");
          const edge = panel.getBoundingClientRect();
          return {
            sideways: Math.max(panel.scrollWidth - panel.clientWidth, document.documentElement.scrollWidth - innerWidth),
            cards: cards().map(card => {
              const box = card.getBoundingClientRect();
              const chip = card.querySelector(".usage-provider-account");
              const name = chip.querySelector("span") ?? chip;
              const end = chip.getBoundingClientRect();
              return {
                name: name.textContent,
                inside: box.left >= edge.left && box.right <= edge.left + panel.clientWidth && card.scrollWidth <= card.clientWidth,
                nameLines: lines(name),
                cut: name.scrollWidth > name.clientWidth,
                ellipsis: getComputedStyle(name).textOverflow === "ellipsis",
                nameWidth: Math.round(name.getBoundingClientRect().width),
                rowFull: card.querySelector(".usage-provider-head").getBoundingClientRect().right - end.right < 1
                  && [...card.querySelectorAll(".badge")].every(badge => badge.getBoundingClientRect().top >= end.bottom),
                tooltip: chip.dataset.tooltip ?? null,
                badges: [...card.querySelectorAll(".badge")].map(badge => badge.textContent),
                badgeLines: Math.max(1, ...[...card.querySelectorAll(".badge")].map(lines)),
              };
            }),
          };
        })()`);
        if (evidence) writeFileSync(join(evidence, `usage-cards-${width}.png`), await page.screenshot());
        assert.deepEqual(state.cards.map(card => [card.name, card.badges]), [
          ["claude-long-synthetic-account", ["Default", "Plan unavailable"]],
          ["birch-long-synthetic-account", ["max"]],
          ["codex-long-synthetic-account", ["Default", "Plan unavailable"]],
          ["alder", ["plus"]],
          ["antigravity-long-synthetic-account", ["Default"]],
          ["fern", []],
        ]);
        for (const card of state.cards) {
          assert.equal(card.nameLines, 1, `${card.name} stays on one line`);
          assert.equal(card.badgeLines, 1, `${card.name} badges stay on one line`);
          assert.equal(card.inside, true, `${card.name} card stays inside the panel`);
          assert.equal(card.tooltip, card.name, `${card.name} has its full name as a tooltip`);
          // Whether a long name fits depends on the host's font. It may be cut only when it already has the whole row.
          if (card.cut) {
            assert.equal(card.rowFull, true, `${card.name} is cut only when its row is full`);
            assert.ok(card.ellipsis && card.nameWidth >= 100, `${card.name} stays readable: ${card.nameWidth}px`);
          }
        }
        assert.equal(state.sideways, 0, "no sideways scroll");
        // The name takes the pointer for its tooltip, so a press on it still has to select the card.
        const target = await page.evaluate<{ x: number; y: number }>(`(() => {
          const chip = [...document.querySelectorAll(".usage-provider-account")].find(node => node.textContent === "alder");
          chip.scrollIntoView({ block: "center" });
          const box = chip.getBoundingClientRect();
          return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
        })()`);
        if (width === 1200) {
          await page.hover(target.x, target.y);
          assert.equal(await page.evaluate(`(async () => {
            for (let i = 0; i < 120 && !document.querySelector(".ui-tooltip"); i++) await new Promise(requestAnimationFrame);
            return document.querySelector(".ui-tooltip")?.textContent ?? null;
          })()`), "alder", "hovering the name shows its tooltip");
        }
        await page.click(target.x, target.y);
        assert.deepEqual(await page.evaluate("window.switched"), ["alder"]);
      });
    }
  } finally {
    await page.close();
  }
});
