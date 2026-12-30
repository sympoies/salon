import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "vite";
import { makeSession } from "./support/fixtures.ts";
import { hasHeadlessChrome, measureUiMarkup } from "./support/browserLayout.ts";
import { launchPage } from "./support/browserPage.ts";
import { createUiSsrHarness } from "./support/ssr.ts";
import { fixedDisplayDefaults } from "./support/displayDefaults.ts";

const ssr = createUiSsrHarness();
after(async () => ssr.close());

test("a long model display label shortens in the badge at desktop and phone widths", async (t) => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const { UiExtensionsProvider, createUiExtensionRegistry } = await ssr.loadModule<typeof import("../src/extensions.tsx")>("/src/extensions.tsx");
  const { SessionModelBadge } = await ssr.loadModule<{ SessionModelBadge: ComponentType<{ session: { model?: string | null } }> }>("/src/SessionModelBadge.tsx");
  const label = "A long display name for the example model";
  const registry = createUiExtensionRegistry([{ id: "models", displayDefaults: fixedDisplayDefaults({
    models: { "example-model": { label } },
  }) }]);
  const markup = renderToStaticMarkup(createElement(UiExtensionsProvider, { registry },
    createElement(SessionModelBadge, { session: makeSession({ model: "example-model" }) })));
  for (const width of [1200, 360]) {
    const measurement = measureUiMarkup<{ text: string; clientWidth: number; scrollWidth: number }>(
      `<div style="width:160px;overflow:hidden">${markup}</div>`, width,
      `const name = document.querySelector('.session-model-name');
       const result = { text: name.textContent, clientWidth: name.clientWidth, scrollWidth: name.scrollWidth };`,
    );
    assert.equal(measurement.text, label, `${width}px badge shows the label, not the id`);
    assert.ok(measurement.scrollWidth > measurement.clientWidth, `${width}px label is shortened by the badge's ellipsis: ${JSON.stringify(measurement)}`);
  }
});

test("a live model detail keeps the open badge popover inside the viewport", { timeout: 90_000 }, async (t) => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const page = await launchPage();
  t.after(() => page.close());
  await page.addInitScript("window.__pageErrors=[];addEventListener('error',e=>window.__pageErrors.push(String(e.message)));");
  const bundle = await build({
    root: fileURLToPath(new URL("..", import.meta.url)),
    resolve: { conditions: ["source"] },
    configFile: false,
    logLevel: "silent",
    // This bundle imports the development JSX runtime, so NODE_ENV must not pin production.
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    plugins: [react(), {
      name: "model-badge-fixture",
      resolveId(id) { if (id.endsWith("/model-badge-fixture.tsx")) return "\0model-badge-fixture.tsx"; },
      load(id) {
        if (id !== "\0model-badge-fixture.tsx") return;
        // A live source, so the test can change the display name while the popover is open.
        return `import { createElement } from 'react';
          import { createRoot } from 'react-dom/client';
          import { UiExtensionsProvider, createUiExtensionRegistry } from '/src/extensions.tsx';
          import { SessionModelBadge } from '/src/SessionModelBadge.tsx';
          const listeners = new Set();
          let snapshot = {};
          const registry = createUiExtensionRegistry([{ id: 'models', displayDefaults: {
            subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
            snapshot: () => snapshot,
          } }]);
          window.__setModels = (next) => { snapshot = next; for (const listener of [...listeners]) listener(); };
          createRoot(document.querySelector('#root')).render(createElement(UiExtensionsProvider, { registry },
            createElement('span', { style: { position: 'fixed', right: 8, bottom: 16 } },
              createElement(SessionModelBadge, { session: { model: 'example-model' } }))));`;
      },
    }],
    build: { write: false, minify: false, target: "esnext", lib: { entry: "model-badge-fixture.tsx", name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.find(item => item.type === "chunk")?.code;
  assert.ok(code);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const temp = mkdtempSync(join(tmpdir(), "salon-model-badge-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, "fixture.html");
  writeFileSync(file, `<!doctype html><html data-theme="dark"><meta charset="utf-8"><style>${css}</style>
    <div id="root"></div><script>${code.replaceAll("</script", "<\\/script")}</script>`);

  const label = "An example relay model behind a stable id";
  const detail = "Answers the example model for the relay host, and keeps the stored session identifier as is.";
  const publish = (models: unknown) => page.evaluate(`window.__setModels(${JSON.stringify({ models })})`);
  // The panel is one text node, so measure the detail's own line to tell "present" from "visible".
  const readPanel = () => page.evaluate(`(() => {
    const panel = document.querySelector(".session-model-popover");
    const rect = panel.getBoundingClientRect();
    const node = panel.firstChild;
    const text = node.textContent;
    const start = text.indexOf(${JSON.stringify(detail)});
    let detailTop = null;
    let detailBottom = null;
    if (start >= 0) {
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + ${detail.length});
      const line = range.getBoundingClientRect();
      detailTop = line.top;
      detailBottom = line.bottom;
    }
    return { text, top: rect.top, bottom: rect.bottom, viewport: window.innerHeight, detailTop, detailBottom };
  })()`);
  const frame = () => page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");

  for (const width of [1200, 360]) {
    await page.setViewport(width, 640, 1);
    await page.navigate(pathToFileURL(file).href);
    await frame();
    const point = await page.evaluate<{ x: number; y: number }>(`(() => {
      const rect = document.querySelector('.session-model-badge').getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    await page.click(point.x, point.y);
    await frame();
    const before = await readPanel();
    assert.ok(before.text.includes("example-model") && !before.text.includes(label),
      `${width}px popover opens on the id: ${before.text}`);

    // The source changes while the popover stays open. Nothing scrolls and nothing resizes.
    await publish({ "example-model": { label, detail } });
    await frame();
    const after = await readPanel();
    assert.ok(after.text.includes(label) && after.text.includes(detail),
      `${width}px popover shows the label and its detail: ${after.text}`);
    assert.ok(after.top >= 0 && after.bottom <= after.viewport,
      `${width}px popover stays inside the ${after.viewport}px viewport after it grows: ${JSON.stringify(after)}`);
    assert.ok(after.detailTop >= 0 && after.detailBottom <= after.viewport,
      `${width}px popover keeps its new detail line on screen: ${JSON.stringify(after)}`);
  }
  assert.deepEqual(await page.evaluate("window.__pageErrors"), [], "the fixture raised no page error");
});
