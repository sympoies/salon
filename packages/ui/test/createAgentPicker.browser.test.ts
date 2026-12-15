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

test("New session lists agy by machine and honors the default harness at phone and desktop widths", { timeout: 60_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const page = await launchPage();
  t.after(() => page.close());

  const bundle = await build({
    root: fileURLToPath(new URL("..", import.meta.url)),
    resolve: { conditions: ["source"] },
    configFile: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "create-agent-picker-fixture",
      resolveId(id) { if (id.endsWith("/create-agent-picker-fixture.tsx")) return "\0create-agent-picker-fixture.tsx"; },
      load(id) {
        if (id !== "\0create-agent-picker-fixture.tsx") return;
        return `import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { CreateDialog } from '/src/CreateDialog.tsx';
          import { saveDefaultHarness } from '/src/defaultHarness.ts';
          window.created = [];
          window.saveDefaultHarness = saveDefaultHarness;
          window.fetch = async () => new Response(JSON.stringify({ ok: true, data: { items: [] } }), { status: 200 });
          createRoot(document.querySelector('#root')).render(
            <CreateDialog machines={['alpha', 'beta']} agyCreateMachines={new Set(['alpha'])} busy={false}
              onClose={() => {}} onCreate={(machine, body) => window.created.push({ machine, body })} />);`;
      },
    }],
    build: { write: false, minify: false, target: "esnext", lib: { entry: "create-agent-picker-fixture.tsx", name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.find(item => item.type === "chunk")?.code;
  assert.ok(code);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const temp = mkdtempSync(join(tmpdir(), "salon-create-agent-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, "fixture.html");
  writeFileSync(file, `<!doctype html><html data-theme="dark"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style>
    <div id="root"></div><script>${code.replaceAll("</script", "<\\/script")}</script>`);

  const frame = () => page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  // A real pointer press at the centre of the element the expression finds.
  const pressElement = async (find: string) => {
    const { x, y } = await page.evaluate<{ x: number; y: number }>(`(() => {
      const rect = (${find}).getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    await page.click(x, y);
    await frame();
  };
  const press = (selector: string) => pressElement(`document.querySelector(${JSON.stringify(selector)})`);
  const agentLabel = () => page.evaluate<string>(`document.querySelector('button[role="combobox"][aria-label^="Agent:"]').getAttribute('aria-label')`);
  const openAgentOptions = async () => {
    await press('button[role="combobox"][aria-label^="Agent:"]');
    return page.evaluate<{ labels: string[]; inside: boolean }>(`(() => {
      const options = [...document.querySelectorAll('button[role="option"]')];
      return {
        labels: options.map(option => option.getAttribute('aria-label')),
        inside: options.every(option => { const r = option.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }),
      };
    })()`);
  };
  const load = async (width: number) => {
    await page.setViewport(width, 900, 1);
    await page.navigate(pathToFileURL(file).href);
    await page.evaluate("new Promise(resolve => { const check = () => document.querySelector('[role=dialog]') ? resolve(true) : setTimeout(check, 10); check(); })");
    await frame();
  };

  for (const width of [390, 1280]) {
    await load(width);
    await page.evaluate("localStorage.clear()");
    await load(width);
    assert.match(await agentLabel(), /^Agent: Claude/, `${width}px: claude is preselected with no setting`);
    const initial = await openAgentOptions();
    assert.deepEqual(initial.labels, ["Claude", "Antigravity", "Codex"], `${width}px: order on an agy machine`);
    assert.equal(initial.inside, true, `${width}px: options stay inside the viewport`);

    await press('button[role="option"][aria-label="Antigravity"]');
    assert.match(await agentLabel(), /^Agent: Antigravity/);
    await press('.modal-actions .btn:not(.ghost)');
    assert.deepEqual(await page.evaluate("window.created"), [{ machine: "alpha", body: { agent: "agy" } }],
      `${width}px: an agy session sends agent agy and no account`);

    await page.evaluate("window.saveDefaultHarness('codex')");
    await load(width);
    assert.match(await agentLabel(), /^Agent: Codex/, `${width}px: the saved default is preselected after a reload`);
    assert.deepEqual((await openAgentOptions()).labels, ["Codex", "Antigravity", "Claude"], `${width}px: the default is listed first`);
    await page.pressEscape();
    await frame();

    await press('button[role="combobox"][aria-label^="Machine:"]');
    await pressElement(`[...document.querySelectorAll('button[role="option"]')].find(option => option.textContent.includes('beta'))`);
    assert.deepEqual((await openAgentOptions()).labels, ["Codex", "Claude"], `${width}px: a machine without agy never lists it`);
    const overflow = await page.evaluate<number>("document.documentElement.scrollWidth - innerWidth");
    assert.equal(overflow, 0, `${width}px: no horizontal overflow`);
  }
});
