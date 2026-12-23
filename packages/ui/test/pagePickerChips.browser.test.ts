import { build } from "vite";
import react from "@vitejs/plugin-react";
import { launchPage } from "./support/browserPage.ts";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { hasHeadlessChrome } from "./support/browserLayout.ts";

test("fourteen picker pages keep one line of chips and count overflow on resize", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const entry = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { SessionPageIndex } from "/src/SessionPageIndex.tsx";
    import "/src/styles.css";
    const sessions = Array.from({length: 6}, (_, i) => ({
      key: String(i), agent: "codex", label: "Session " + (i+1) + " with a long title", repo: "workspace",
      session: {id: String(i), machine: "fixture", agent: "codex"}
    }));
    const pages = Array.from({length: 14}, (_, i) => ({page: i+1, sessions}));
    createRoot(document.querySelector("main")).render(React.createElement(SessionPageIndex,
      {variant: "menu", pages, currentPage: 2, machineColors: {}, onSelect() {}}));
  `;
  const bundle = await build({ root: new URL("..", import.meta.url).pathname, configFile: false, logLevel: "silent",
    resolve: { conditions: ["source"] }, define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), { name: "picker", resolveId(id) { if (id.endsWith("picker")) return "\0picker"; },
      load(id) { if (id === "\0picker") return entry; } }],
    build: { write: false, lib: { entry: "picker", name: "Picker", formats: ["iife"] } } });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => String(item.source)).join("\n");
  const page = await launchPage();
  t.after(() => page.close());
  const html = `<!doctype html><meta charset="utf-8"><style>${css}</style><main class="session-list-page-menu"></main><script>${code}</script>`;
  await page.evaluate(`document.open();document.write(${JSON.stringify(html)});document.close();`);
  for (const width of [1440, 360, 320, 1440]) {
    await page.setViewport(width, 900, 1);
    const m = await page.evaluate<{ cards: number; height: number; fits: boolean; visible: number; more: string; label: string; description: string }>(`
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const menu = document.querySelector('main'), card = menu.firstElementChild;
        const chips = [...card.querySelectorAll('.session-page-index-session')];
        resolve({cards: menu.childElementCount, height: menu.scrollHeight, visible: chips.length,
          fits: menu.scrollWidth <= menu.clientWidth && chips.every(chip => chip.offsetTop === chips[0].offsetTop),
          more: card.querySelector('.session-page-index-more')?.textContent ?? '', label: card.querySelector('.session-page-index-hit').getAttribute('aria-label'),
          description: card.querySelector('.session-page-index-hit').getAttribute('aria-description')});
      })))`);
    assert.equal(m.cards, 14);
    assert.ok(m.fits && m.height < 14 * 90, `${width}px: one compact chip line per card`);
    assert.match(m.label, /Session 6 with a long title/);
    assert.match(m.description, /Session 6 with a long title · workspace/);
    // The #1027 menu chips are wide enough for a readable repo badge, so a page fits four per line
    // at desktop width and one per line at phone widths; "+N" counts the rest. Pinning the exact
    // counts keeps a chip-width or capacity regression from passing unnoticed.
    const expected = { 1440: { visible: 4, more: "+2" }, 360: { visible: 1, more: "+5" }, 320: { visible: 1, more: "+5" } }[width];
    assert.ok(expected, `${width}px has an expected capacity`);
    assert.equal(m.visible, expected.visible, `${width}px: the page shows exactly ${expected.visible} of the six chips`);
    assert.equal(m.more, expected.more, `${width}px: the "+N" count lists the other sessions`);
  }

  // #1094: hovering a chip or the "+N" count shows the shared tooltip, and no native title remains.
  await page.setViewport(320, 900, 1);
  await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  assert.equal(await page.evaluate<number>("document.querySelectorAll('.session-page-index-session[title], .session-page-index-more[title]').length"), 0);
  for (const selector of [".session-page-index-session", ".session-page-index-more"]) {
    const target = await page.evaluate<{ x: number; y: number; text: string }>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({ block: "center" });
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, text: el.getAttribute('data-tooltip') };
    })()`);
    assert.ok(target.text, `${selector} carries the tooltip text`);
    await page.hover(0, 0);
    await page.hover(target.x, target.y);
    await page.evaluate("new Promise(resolve => setTimeout(resolve, 600))");
    assert.equal(await page.evaluate<string | null>("document.querySelector('[role=\"tooltip\"].ui-tooltip')?.textContent ?? null"), target.text, `${selector}: shared tooltip shows the same text`);
  }
});

// #1098: the menu rows carry the session badges, which makes each chip wider; the chip capacity
// and the "+N" overflow must still keep one compact line at desktop and phone widths.
test("picker chips keep one line and count overflow with session badges at desktop and phone widths", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const entry = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { SessionPageIndex } from "/src/SessionPageIndex.tsx";
    import { UiExtensionsProvider, createUiExtensionRegistry } from "/src/extensions.tsx";
    import "/src/styles.css";
    const registry = createUiExtensionRegistry([{ id: "fixture-ext", sessionBadges: [{ id: "role-icon", render() {
      return React.createElement("span", { className: "fixture-role-badge", "aria-hidden": "true" }, "◆");
    } }] }]);
    const sessions = Array.from({length: 6}, (_, i) => ({
      key: String(i), agent: "codex", label: "Session " + (i+1) + " with a long title", repo: "workspace",
      session: {id: String(i), machine: "fixture", agent: "codex", role: "coordinator"}
    }));
    const pages = Array.from({length: 14}, (_, i) => ({page: i+1, sessions}));
    createRoot(document.querySelector("main")).render(React.createElement(UiExtensionsProvider, { registry },
      React.createElement(SessionPageIndex,
        {variant: "menu", pages, currentPage: 2, machineColors: {}, onSelect() {}})));
  `;
  const bundle = await build({ root: new URL("..", import.meta.url).pathname, configFile: false, logLevel: "silent",
    resolve: { conditions: ["source"] }, define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), { name: "picker-badged", resolveId(id) { if (id.endsWith("picker-badged")) return "\0picker-badged"; },
      load(id) { if (id === "\0picker-badged") return entry; } }],
    build: { write: false, lib: { entry: "picker-badged", name: "PickerBadged", formats: ["iife"] } } });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => String(item.source)).join("\n");
  const page = await launchPage();
  t.after(() => page.close());
  const html = `<!doctype html><meta charset="utf-8"><style>${css}</style><main class="session-list-page-menu"></main><script>${code}</script>`;
  await page.evaluate(`document.open();document.write(${JSON.stringify(html)});document.close();`);
  for (const width of [1440, 360, 320]) {
    await page.setViewport(width, 900, 1);
    const m = await page.evaluate<{ cards: number; height: number; fits: boolean; visible: number; more: string; badgesShown: boolean; badgeBeforeTitle: boolean }>(`
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const menu = document.querySelector('main'), card = menu.firstElementChild;
        const chips = [...card.querySelectorAll('.session-page-index-session')];
        const badgeOf = chip => chip.querySelector('.fixture-role-badge');
        resolve({cards: menu.childElementCount, height: menu.scrollHeight, visible: chips.length,
          fits: menu.scrollWidth <= menu.clientWidth && chips.every(chip => chip.offsetTop === chips[0].offsetTop),
          badgesShown: chips.every(chip => { const badge = badgeOf(chip); return !!badge && badge.getBoundingClientRect().width > 0; }),
          badgeBeforeTitle: chips.every(chip => { const badge = badgeOf(chip), repo = chip.querySelector('.repo-badge'), title = chip.querySelector('.session-page-index-title'); return !!badge && !!repo && !!title && badge.nextElementSibling === repo && repo.nextElementSibling === title; }),
          more: card.querySelector('.session-page-index-more')?.textContent ?? ''});
      })))`);
    assert.equal(m.cards, 14);
    assert.ok(m.fits && m.height < 14 * 90, `${width}px: one compact chip line per card with badges`);
    assert.ok(m.badgesShown, `${width}px: every visible chip shows the session badge`);
    assert.ok(m.badgeBeforeTitle, `${width}px: the role and repo badges sit inline right before the title`);
    // The #1027 menu chips are wide enough for a readable repo badge, so a page fits four per line
    // at desktop width and one per line at phone widths; "+N" counts the rest. Pinning the exact
    // counts keeps a chip-width or capacity regression from passing unnoticed.
    const expected = { 1440: { visible: 4, more: "+2" }, 360: { visible: 1, more: "+5" }, 320: { visible: 1, more: "+5" } }[width];
    assert.ok(expected, `${width}px has an expected capacity`);
    assert.equal(m.visible, expected.visible, `${width}px: the page shows exactly ${expected.visible} of the six chips`);
    assert.equal(m.more, expected.more, `${width}px: the "+N" count lists the other sessions`);
  }
});
