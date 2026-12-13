import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

interface Measure { text: string; role: string | null; placement: string | null; pointerEvents: string; background: string;
  surface: string; rect: { left: number; right: number; top: number; bottom: number }; viewport: { width: number; height: number } }

test("the themed tooltip shows on real hover inside the viewport without moving its trigger", { timeout: 60_000 }, async t => {
  const bundle = await build({
    root: fileURLToPath(new URL("..", import.meta.url)),
    resolve: { conditions: ["source"] },
    configFile: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "tooltip-fixture",
      resolveId(id) { if (id.endsWith("/tooltip-fixture.tsx")) return "\0tooltip-fixture.tsx"; },
      load(id) {
        if (id !== "\0tooltip-fixture.tsx") return;
        return `import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { IconButton } from '/src/IconButton.tsx';
          import { SessionTitleMenu } from '/src/SessionTitleMenu.tsx';
          const session = { id: 'example-1', machine: 'example', agent: 'codex', status: 'running', title: 'Example session' };
          const noop = () => {};
          createRoot(document.querySelector('#root')).render(<>
            <div className="fixture-bar">
              <SessionTitleMenu session={session} options={[]} machineColors={{}} accounts={[]} accountPendingKey={null}
                currentKey={null} open={false} onOpenChange={noop} beginTitleEdit={noop} onAccount={async () => {}}
                onSelect={noop} onNewSession={noop} />
              <IconButton preset="compact" id="refresh" aria-label="Refresh Example session" tooltip="Refresh conversation">R</IconButton>
              <IconButton preset="compact" id="copy" aria-label="Copy session command for Example session" tooltip="Copy session command">C</IconButton>
              <IconButton preset="compact" id="off" aria-label="Disabled action" tooltip="Disabled action" disabled>D</IconButton>
            </div>
            <IconButton preset="compact" id="corner" aria-label="Corner action" tooltip="Corner action with a longer description">K</IconButton>
          </>);`;
      },
    }],
    build: { write: false, minify: false, target: "esnext", lib: { entry: "tooltip-fixture.tsx", name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.find(item => item.type === "chunk")?.code;
  assert.ok(code);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const temp = mkdtempSync(join(tmpdir(), "salon-tooltip-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, "fixture.html");
  const page = await launchPage();
  t.after(() => page.close());
  const evidence = process.env.SALON_UI_EVIDENCE_DIR;
  if (evidence) mkdirSync(evidence, { recursive: true });

  const frame = () => page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const centre = (selector: string) => page.evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  const rectOf = (selector: string) => page.evaluate<string>(`JSON.stringify(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`);
  const measure = () => page.evaluate<Measure | null>(`(() => {
    const tip = document.querySelector('[role="tooltip"]');
    if (!tip) return null;
    const style = getComputedStyle(tip), rect = tip.getBoundingClientRect();
    const probe = document.createElement('i'); probe.style.background = 'var(--surface-floating)'; document.body.append(probe);
    const surface = getComputedStyle(probe).backgroundColor; probe.remove();
    return { text: tip.textContent, role: tip.parentElement.tagName, placement: tip.getAttribute('data-placement'),
      pointerEvents: style.pointerEvents, background: style.backgroundColor, surface,
      rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
      viewport: { width: innerWidth, height: innerHeight } };
  })()`);
  const hoverShows = async (selector: string) => {
    const point = await centre(selector);
    await page.hover(0, 0);
    await page.hover(point.x, point.y);
    await page.evaluate("new Promise(resolve => setTimeout(resolve, 600))");
    return measure();
  };

  for (const theme of ["light", "dark"] as const) {
    await page.setViewport(1440, 900, 1);
    writeFileSync(file, `<!doctype html><html data-theme="${theme === "light" ? "paper" : "dark"}"><meta charset="utf-8">
      <style>${css}body{margin:0;padding:48px 64px;min-height:100vh;background:var(--surface-0,#fff)}
      .fixture-bar{display:flex;gap:12px;align-items:center}
      #corner{position:fixed;right:4px;bottom:4px}</style>
      <div id="root"></div><script>${code.replaceAll("</script", "<\\/script")}</script>`);
    await page.navigate(pathToFileURL(file).href);
    await frame();

    const before = await rectOf(".slot-title, .mobile-session-card-open");
    const title = await hoverShows(".slot-title, .mobile-session-card-open");
    assert.ok(title, "title trigger shows a tooltip on real hover");
    assert.equal(title.text, "Open session menu");
    assert.equal(title.role, "BODY");
    assert.equal(title.pointerEvents, "none");
    assert.equal(title.background, title.surface, "uses the themed floating surface");
    assert.ok(title.rect.left >= 8 && title.rect.right <= title.viewport.width - 8 && title.rect.top >= 8 && title.rect.bottom <= title.viewport.height - 8);
    assert.equal(await rectOf(".slot-title, .mobile-session-card-open"), before, "the trigger does not move while the tooltip shows");
    if (evidence) writeFileSync(join(evidence, `tooltip-title-${theme}.png`), await page.screenshot());

    const refresh = await hoverShows("#refresh");
    assert.equal(refresh?.text, "Refresh conversation");
    assert.equal((await measure())?.text, "Refresh conversation");
    if (evidence) writeFileSync(join(evidence, `tooltip-refresh-${theme}.png`), await page.screenshot());
    assert.equal(await page.evaluate<number>("document.querySelectorAll('[role=\"tooltip\"]').length"), 1);

    const copy = await hoverShows("#copy");
    assert.equal(copy?.text, "Copy session command");
    if (evidence) writeFileSync(join(evidence, `tooltip-copy-${theme}.png`), await page.screenshot());

    const corner = await hoverShows("#corner");
    assert.equal(corner?.placement, "above", "a bottom-right trigger flips above");
    assert.ok(corner.rect.right <= corner.viewport.width - 8, "and stays inside the right margin " + JSON.stringify(corner));

    await page.pressEscape();
    await frame();
    assert.equal(await page.evaluate<number>("document.querySelectorAll('[role=\"tooltip\"]').length"), 0, "Escape hides it");

    // Recorded for the follow-up: browsers may not deliver pointer events to a disabled button.
    const disabled = await hoverShows("#off");
    t.diagnostic(`disabled button tooltip on hover (${theme}): ${disabled ? "shown" : "not shown"}`);
  }
});
