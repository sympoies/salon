import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { launchPage } from "./support/browserPage.ts";

test("the mode choice fits and shows the disabled reason at phone and desktop widths in both themes", { timeout: 60_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const page = await launchPage();
  t.after(() => page.close());
  const entry = "create-session-mode-fixture.tsx";
  const bundle = await build({
    root: fileURLToPath(new URL("..", import.meta.url)),
    resolve: { conditions: ["source"] },
    configFile: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "create-session-mode-fixture",
      resolveId(id) { if (id.endsWith(`/${entry}`)) return `\0${entry}`; },
      load(id) {
        if (id !== `\0${entry}`) return;
        return `import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { CreateDialog } from '/src/CreateDialog.tsx';
          window.fetch = async () => new Response(JSON.stringify({ ok: true, data: { items: [] } }), { status: 200 });
          const modes = { claude: { default: 'terminal', modes: [{ id: 'terminal', supported: true },
            { id: 'structured', supported: false, reason_code: 'provider-cli-unsupported-version' }] } };
          createRoot(document.querySelector('#root')).render(
            <CreateDialog machines={['alpha']} sessionModesByMachine={{ alpha: modes }} busy={false} onClose={() => {}} onCreate={() => {}} />);`;
      },
    }],
    build: { write: false, minify: false, target: "esnext", lib: { entry, name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.find(item => item.type === "chunk")?.code;
  assert.ok(code);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const temp = mkdtempSync(join(tmpdir(), "salon-create-mode-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  for (const theme of ["dark", "paper"]) {
    const file = join(temp, `${theme}.html`);
    writeFileSync(file, `<!doctype html><html data-theme="${theme}"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style>
      <div id="root"></div><script>${code.replaceAll("</script", "<\\/script")}</script>`);
    for (const width of [390, 1280]) {
      await page.setViewport(width, 900, 1);
      await page.navigate(pathToFileURL(file).href);
      const layout = await page.evaluate<{ overflow: number; inside: boolean; reason: string; reasonHeight: number }>(`new Promise(resolve => {
        const check = () => {
          const group = document.querySelector('[aria-label="Runs as"]');
          if (!group) return setTimeout(check, 10);
          const disabled = group.querySelector('button:disabled');
          const reason = document.getElementById(disabled.getAttribute('aria-describedby'));
          const dialog = document.querySelector('[role=dialog]').getBoundingClientRect();
          resolve({
            overflow: document.documentElement.scrollWidth - innerWidth,
            inside: [group, disabled, reason].every(item => { const r = item.getBoundingClientRect(); return r.left >= dialog.left && r.right <= dialog.right; }),
            reason: reason.textContent, reasonHeight: reason.getBoundingClientRect().height,
          });
        };
        check();
      })`);
      const label = `${theme} ${width}px`;
      assert.equal(layout.overflow, 0, `${label}: no horizontal overflow`);
      assert.equal(layout.inside, true, `${label}: the choice and its reason stay inside the dialog`);
      assert.match(layout.reason, /too old\.$/, label);
      assert.ok(layout.reasonHeight > 0, `${label}: the reason is visible without hover`);
    }
  }
});
