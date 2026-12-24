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
import { DashboardUsageProvider, HeaderUsage } from "/src/HeaderUsage.tsx";
import { SessionAccountBadge } from "/src/SessionAccountBadge.tsx";
import { UsagePanel } from "/src/UsagePanel.tsx";
import { installTheme } from "/src/theme.ts";
import { syncPhoneTier } from "/src/phoneTier.ts";

const now = Date.now() / 1000;
const group = (group, group_label, weekly, fiveHour) => [
  { key: "weekly", label: "Weekly", window_minutes: 10080, resets_at: now + 5 * 86400, used_percent: weekly, group, group_label },
  { key: "5h", label: "5h", window_minutes: 300, resets_at: now + 7200, used_percent: fiveHour, group, group_label },
];
const windows = [...group("gemini", "Gemini", 20, 10), ...group("claude_gpt", "Claude and GPT", 40, 30)];
const entry = { ok: true, stale: false, updated_at: now, windows };
const providers = [
  { ...entry, provider: "agy", label: "Agy", account: "fern", current: true, plan: "pro" },
  { ...entry, provider: "codex", label: "Codex", account: "maple", switch_key: "maple", plan: "pro" },
];
window.fetch = async () => Response.json({ ok: true, data: { providers, reachable: true } });
const session = { id: "quota", machine: "cedar", agent: "codex", status: "running",
  codex_account: { supported: true, state: "bound", effective_account: "maple" } };
installTheme().setMode("dark");
syncPhoneTier();
createRoot(document.querySelector("#root")).render(h(DashboardUsageProvider, null,
  h("header", null, h(HeaderUsage, { onOpen: () => {} }),
    h(SessionAccountBadge, { session, accounts: [], pending: false, onAccount: async () => {} })),
  h(UsagePanel, { onExit: () => {} })));
`;

test("both quota groups fit the Usage card and the session account details", async (t) => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const bundle = await build({
    configFile: false,
    root: new URL("..", import.meta.url).pathname,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    resolve: { conditions: ["source"] },
    plugins: [{
      name: "usage-groups-fixture",
      resolveId(id) { if (id.endsWith("usage-groups-fixture")) return "\0usage-groups-fixture"; },
      load(id) { if (id === "\0usage-groups-fixture") return fixture; },
    }],
    build: { write: false, lib: { entry: "usage-groups-fixture", name: "UsageGroupsFixture", formats: ["iife"] } },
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
    for (const [width, height] of [[1280, 900], [390, 844]] as const) {
      await t.test(String(width), async () => {
        await page.setViewport(width, height, 1, width === 390);
        await page.navigate("data:text/html,<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><div id=root></div>");
        await page.evaluate(`document.head.insertAdjacentHTML("beforeend", ${JSON.stringify("<style>" + css + "</style>")})`);
        await page.evaluate(code);
        // Each group's heading and rows, checked to stack inside the list without overlap.
        const read = (list: string, row: string) => page.evaluate(`(async () => {
          const root = () => document.querySelector(${JSON.stringify(list)});
          for (let i = 0; i < 100 && !root(); i++) await new Promise(requestAnimationFrame);
          const box = root().getBoundingClientRect();
          let bottom = box.top;
          return [...root().children].map(node => {
            const lines = [node.firstElementChild, ...node.querySelectorAll(${JSON.stringify(row)})];
            const stacked = lines.map(line => {
              const rect = line.getBoundingClientRect();
              const ok = rect.height > 0 && rect.top >= bottom - 0.5 && rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5;
              bottom = rect.bottom;
              return ok;
            }).every(Boolean);
            return { label: node.firstElementChild.textContent, rows: lines.length - 1, stacked };
          });
        })()`);
        const groups = ["Gemini", "Claude and GPT"].map(label => ({ label, rows: 2, stacked: true }));
        assert.deepEqual(await read(".usage-provider:not(.usage-skeleton) .usage-windows", ".usage-window"), groups);
        if (evidence) writeFileSync(join(evidence, `usage-groups-card-${width}.png`), await page.screenshot());
        await page.evaluate('document.querySelector(".account-status").click()');
        assert.deepEqual(await read(".account-usage-windows", ".account-usage-window"), groups);
        if (evidence) writeFileSync(join(evidence, `usage-groups-details-${width}.png`), await page.screenshot());
        assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true, "no sideways scroll");
      });
    }
  } finally {
    await page.close();
  }
});
