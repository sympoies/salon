import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "vite";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { launchPage } from "./support/browserPage.ts";

const fixture = `
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { AccountDefaultsProvider, EMPTY_ACCOUNT_DEFAULT } from "/src/accountDefaults.tsx";
import { DashboardUsageProvider, HeaderUsage } from "/src/HeaderUsage.tsx";
import { UsagePanel } from "/src/UsagePanel.tsx";
import { installTheme } from "/src/theme.ts";
import { syncPhoneTier } from "/src/phoneTier.ts";

const accounts = ["fern", "pine"];
const providers = [...accounts, "active-login-2"].map((account, index) => ({
  provider: "agy", label: "Agy", account, plan: "pro", ok: true, stale: false, updated_at: Date.now() / 1000,
  ...(index === 1 ? { current: true } : {}),
  windows: [{ key: "5h", label: "5h", window_minutes: 300, resets_at: null, used_percent: 20 + index * 10 }],
}));
window.fetch = async () => Response.json({ ok: true, data: { providers, reachable: true } });
function Fixture() {
  const [activeAccount, setActive] = useState(null);
  const agy = { ...EMPTY_ACCOUNT_DEFAULT, activeAccount, accounts, reachable: true, loaded: true,
    switchAccount: async name => setActive(name) };
  return h(AccountDefaultsProvider, { value: { codex: EMPTY_ACCOUNT_DEFAULT, claude: EMPTY_ACCOUNT_DEFAULT, ...(window.readOnly ? {} : { agy }) } },
    h(DashboardUsageProvider, null, h(HeaderUsage, { onOpen: () => {} }), h(UsagePanel, { onExit: () => {} })));
}
installTheme().setMode("dark");
syncPhoneTier();
createRoot(document.querySelector("#root")).render(h(Fixture));
`;

test("Antigravity cards switch the default and header by saved nickname", async (t) => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const bundle = await build({
    configFile: false,
    root: new URL("..", import.meta.url).pathname,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    resolve: { conditions: ["source"] },
    plugins: [{
      name: "agy-usage-fixture",
      resolveId(id) { if (id.endsWith("agy-usage-fixture")) return "\0agy-usage-fixture"; },
      load(id) { if (id === "\0agy-usage-fixture") return fixture; },
    }],
    build: { write: false, lib: { entry: "agy-usage-fixture", name: "UsageFixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.find(chunk => chunk.type === "chunk")?.code;
  assert.ok(code);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const evidence = process.env.AGENT_CONSOLE_UI_SCREENSHOT_DIR;
  const page = await launchPage();
  try {
    for (const [width, height, readOnly] of [[390, 844, false], [1280, 900, false], [1280, 900, true]] as const) {
      await t.test(readOnly ? "without an Antigravity controller" : String(width), async () => {
        await page.setViewport(width, height, 1, width === 390);
        await page.navigate("data:text/html,<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><div id=root></div>");
        await page.evaluate(`document.head.insertAdjacentHTML("beforeend", ${JSON.stringify("<style>" + css + "</style>")})`);
        await page.evaluate(`window.readOnly = ${readOnly}`);
        await page.evaluate(code);
        const snapshot = (expected: string) => page.evaluate(`(async () => {
          for (let i = 0; i < 100; i++) {
            await new Promise(requestAnimationFrame);
            if (document.querySelectorAll(".usage-provider").length === 3 &&
                document.querySelector(".hu-name")?.textContent === "${expected}") break;
          }
          return {
            header: document.querySelector(".hu-name")?.textContent,
            names: [...document.querySelectorAll(".usage-provider-account")].map(node => node.textContent),
            controls: [...document.querySelectorAll(".usage-provider-switch-control")].map(node => node.getAttribute("aria-pressed")),
            badges: [...document.querySelectorAll(".usage-default-badge")].map(node =>
              node.closest(".usage-provider").querySelector(".usage-provider-account").textContent),
          };
        })()`);
        const initial = await snapshot("pine");
        if (evidence && !readOnly) writeFileSync(join(evidence, `agy-${width}.png`), await page.screenshot());
        const names = ["fern", "pine"];
        if (readOnly) {
          assert.deepEqual(initial, { header: "pine", names, controls: [], badges: ["pine"] });
          assert.equal(await page.evaluate('document.querySelectorAll(".banner.warn").length'), 0);
          return;
        }
        assert.deepEqual(initial, { header: "pine", names, controls: ["false", "true"], badges: ["pine"] });
        await page.evaluate('document.querySelector(".usage-provider-switch-control").click()');
        assert.deepEqual(await snapshot("fern"), { header: "fern", names, controls: ["true", "false"], badges: ["fern"] });
      });
    }
  } finally {
    await page.close();
  }
});
