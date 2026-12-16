import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

async function settingsFixture() {
  const bundle = await build({
    root: fileURLToPath(new URL("..", import.meta.url)),
    resolve: { conditions: ["source"] },
    configFile: false, logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "settings-fixture",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "./deviceSignIn.ts" && importer?.endsWith("/DeviceSettings.tsx")) return "\0devices";
        if (id.endsWith("/settings-fixture.tsx")) return "\0settings-fixture.tsx";
      },
      load(id) {
        if (id === "\0devices") return `export async function deviceRequest() { return { devices: [], can_manage: true }; }
          export class DeviceSignInError extends Error {} export function pairingOrigin() {}`;
        if (id !== "\0settings-fixture.tsx") return;
        return `import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { Settings } from '/src/Settings.tsx';
          import { DashboardUsageContext } from '/src/HeaderUsage.tsx';
          import { syncPhoneTier } from '/src/phoneTier.ts';
          import '/src/styles.css';
          syncPhoneTier();
          if (location.search) window.__TAURI__ = {};
          window.fetch = async () => Response.json({ ok: true, data: {
            providers: [{ id: 'sample', label: 'Sample', max_duration_seconds: 60, max_bytes: 1000 }],
            engines: [], default: 'sample', machines: [], sessions: [], version: '1.0.0'
          } });
          createRoot(document.querySelector('#root')).render(
            <DashboardUsageContext.Provider value={{providers: [{provider:'codex'}, {provider:'claude'}]}}>
              <Settings machines={['Sample']} machineColors={{}} terminalRenderMode="realtime" onCancel={() => {}} />
            </DashboardUsageContext.Provider>);`;
      },
    }],
    build: { write: false, target: "esnext", lib: { entry: "settings-fixture.tsx", name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const script = output.output.find(item => item.type === "chunk")?.code;
  assert.ok(script);
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => item.source).join("");
  return `<!doctype html><html data-theme="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${css}</style><div id="root" class="modal page-overlay"></div><script>${script.replaceAll("</script", "<\\/script")}</script>`;
}

// Headings from the single-page Settings fixture, including native-only Connection.
const originalSections = [
  "Version", "Devices", "Connection", "Machines", "Account hosts", "Terminal",
  "Conversation", "Appearance", "Sessions", "Speech engine", "Session rows", "Top bar usage", "Message buttons", "Account",
];

test("Settings keeps every section reachable and remembers the category on desktop and phone", async t => {
  const temp = mkdtempSync(join(tmpdir(), "settings-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, "settings.html");
  writeFileSync(file, await settingsFixture());
  const url = pathToFileURL(file).href;
  for (const width of [1280, 390]) {
    const page = await launchPage();
    try {
      const phone = width === 390;
      await page.setViewport(width, 844, 1, phone);
      const settle = () => page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      const visible = () => page.evaluate<string[]>("[...document.querySelectorAll('h2')].filter(h => h.offsetHeight).map(h => h.textContent)");
      const select = async (name: string) => {
        const { x, y } = await page.evaluate<{ x: number; y: number }>(`(() => {
          const button = [...document.querySelectorAll('nav button')].find(b => b.textContent === '${name}');
          const rect = button.getBoundingClientRect();
          return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        })()`);
        if (phone) await page.tap(x, y);
        else await page.click(x, y);
        await settle();
        assert.equal(await page.evaluate("document.querySelector('nav [aria-pressed=true]')?.textContent"), name);
        assert.equal(await page.evaluate("document.querySelector('.page-overlay').scrollTop"), 0);
      };

      await page.navigate(url);
      await settle();
      const display = await visible();
      assert.deepEqual(display, ["Session rows", "Top bar usage", "Message buttons", "Appearance"]);
      assert.equal(await page.evaluate("document.querySelector('nav').scrollWidth <= document.querySelector('nav').clientWidth"), true);
      await select("Sessions");
      const sessions = await visible();
      assert.deepEqual(sessions, ["Sessions", "Speech engine", "Conversation", "Terminal"]);
      await page.evaluate("document.querySelector('.page-overlay').scrollTop = 500");
      await select("System");
      const system = await visible();
      assert.deepEqual(system, ["Machines", "Account hosts", "Version", "Devices", "Account"]);

      await page.navigate(url);
      await settle();
      assert.deepEqual(await visible(), system);
      await page.navigate(url + "?native");
      await settle();
      const nativeSystem = await visible();
      assert.deepEqual([...display, ...sessions, ...nativeSystem].sort(), [...originalSections].sort());
      await select("Display");
      assert.deepEqual(await visible(), display);
    } finally { await page.close(); }
  }
});
