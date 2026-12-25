import { build } from "vite";
import react from "@vitejs/plugin-react";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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
    import { watchPhoneTier } from "/src/phoneTier.ts";
    import "/src/styles.css";
    const sessions = Array.from({length: 6}, (_, i) => ({
      key: String(i), agent: "codex", label: "Session " + (i+1) + " with a long title", repo: "workspace",
      session: {id: String(i), machine: "fixture", agent: "codex"}
    }));
    const pages = Array.from({length: 14}, (_, i) => ({page: i+1, sessions}));
    watchPhoneTier();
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
    import { watchPhoneTier } from "/src/phoneTier.ts";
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
    watchPhoneTier();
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

/** The menu with eight sessions. `open` renders it with Repo on or off in the saved "Session rows" setting. */
async function openRepoSettingFixture(t: { after(fn: () => void | Promise<void>): void }) {
  const entry = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { SessionPageIndex } from "/src/SessionPageIndex.tsx";
    import { watchPhoneTier } from "/src/phoneTier.ts";
    import "/src/styles.css";
    localStorage.setItem("ac.sessionRow", JSON.stringify({ order: ["status", "agent", "role", "repo"], hidden: location.search === "?repo=on" ? [] : ["repo"] }));
    const rows = [
      { title: "A very long session title that keeps going well past any sensible menu width", repo: "a-very-long-repository-name", role: "coordinator" },
      ...Array.from({ length: 7 }, (_, i) => ({ title: "Session " + (i + 2), repo: "widget", role: "coordinator" })),
    ];
    const sessions = rows.map((row, i) => ({ key: "fixture:" + i, agent: i % 2 ? "claude" : "codex", label: row.title, repo: row.repo,
      session: { id: "fixture:" + i, machine: "fixture-host", agent: i % 2 ? "claude" : "codex", title: row.title, role: row.role } }));
    watchPhoneTier();
    createRoot(document.querySelector("main")).render(React.createElement(SessionPageIndex,
      { pages: [{ page: 1, sessions }], currentPage: 1, variant: "menu", machineColors: {}, onSelect() {} }));
  `;
  const bundle = await build({ root: new URL("..", import.meta.url).pathname, configFile: false, logLevel: "silent",
    resolve: { conditions: ["source"] }, define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), { name: "picker-repo-off", resolveId(id) { if (id.endsWith("picker-repo-off")) return "\0picker-repo-off"; },
      load(id) { if (id === "\0picker-repo-off") return entry; } }],
    build: { write: false, lib: { entry: "picker-repo-off", name: "PickerRepoOff", formats: ["iife"] } } });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => String(item.source)).join("\n");
  const page = await launchPage();
  t.after(() => page.close());
  // A file URL gives the page a real origin, so the fixture can set Repo through saved settings.
  const temp = mkdtempSync(join(tmpdir(), "salon-picker-repo-off-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, "fixture.html");
  writeFileSync(file, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style><main class="session-list-page-menu"></main><script>${code.replaceAll("</script", "<\\/script")}</script>`);
  const open = async (repo: "on" | "off", width = 1280, height = 900, coarse = false) => {
    await page.setViewport(width, height, 1, coarse);
    await page.navigate(`${pathToFileURL(file).href}?repo=${repo}`);
    await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  };
  return { ...page, open };
}

// #1027 review: the widened menu chip exists to fit the repo badge. With Repo hidden there is no
// badge to fit, so the chip keeps its narrow base width and the base capacity instead of giving
// up a chip per line for nothing.
test("with the repo hidden the menu chips keep the narrow base width and capacity", { timeout: 30_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const page = await openRepoSettingFixture(t);
  await page.open("off");
  for (const width of [1280, 360]) {
    await page.setViewport(width, 800, 1);
    await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const m = await page.evaluate<{ badges: number; minWidth: string; visible: number; more: number; overflow: number }>(`(() => {
      const menu = document.querySelector('main');
      const chips = [...menu.querySelectorAll('.session-page-index-session')];
      const more = menu.querySelector('.session-page-index-more');
      return { badges: menu.querySelectorAll('.repo-badge').length,
        minWidth: chips.length ? getComputedStyle(chips[0]).minWidth : '',
        visible: chips.length, more: more ? Number(more.textContent.replace('+', '')) : 0,
        overflow: menu.scrollWidth - menu.clientWidth };
    })()`);
    assert.equal(m.badges, 0, `${width}px: a hidden repo leaves no badge element in the menu`);
    assert.equal(m.minWidth, "154px",
      `${width}px: the chip keeps the base 9.625rem floor when there is no badge to fit (min-width ${m.minWidth})`);
    assert.equal(m.visible + m.more, 8, `${width}px: every session is a chip or inside the +N count`);
    if (width === 1280) {
      assert.equal(m.visible, 5, "desktop: Repo off restores the base capacity of five chips per line");
      assert.equal(m.more, 3, "desktop: the +N count lists the other three sessions");
    }
    assert.ok(m.overflow <= 0, `${width}px: nothing overflows horizontally (${m.overflow}px)`);
  }
});

// #1027: the menu belongs to the workspace header, so it follows the header's phone rule and not a width of its
// own. In the phone layout Repo on renders the Repo off menu; everywhere else every visible chip shows its badge.
test("the menu shows the repo badge outside the phone layout only", { timeout: 30_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const page = await openRepoSettingFixture(t);
  const phones = [[390, 800, false], [430, 800, false], [440, 800, false], [448, 800, false], [760, 800, false], [932, 430, true]] as const;
  const desktops = [[761, 800, false], [900, 800, false], [1024, 800, false], [1280, 800, false]] as const;
  interface Menu { readonly width: number; readonly coarse: boolean; readonly badges: number; readonly visible: number; readonly more: number; readonly overflow: number; readonly titles: number[]; readonly layout: unknown[] }
  const measure = async (repo: "on" | "off") => {
    const menus: Menu[] = [];
    for (const [width, height, coarse] of [...phones, ...desktops]) {
      await page.open(repo, width, height, coarse);
      menus.push(await page.evaluate<Menu>(`(() => {
        const menu = document.querySelector('main'), chips = [...menu.querySelectorAll('.session-page-index-session')];
        const shown = [...menu.querySelectorAll('.session-page-index-session, .session-page-index-session > *, .session-page-index-more')].filter(item => item.getClientRects().length);
        return { width: innerWidth, coarse: matchMedia('(pointer: coarse)').matches, visible: chips.length,
          badges: shown.filter(item => item.matches('.repo-badge')).length,
          more: Number(menu.querySelector('.session-page-index-more')?.textContent.replace('+', '') ?? 0),
          overflow: menu.scrollWidth - menu.clientWidth,
          titles: chips.map(chip => chip.querySelector('.session-page-index-title').getBoundingClientRect().width),
          layout: [menu, ...shown].map(item => { const box = item.getBoundingClientRect(); return [item.className, item.matches('main, .session-page-index-session') ? '' : item.textContent, box.x, box.y, box.width, box.height]; }) };
      })()`));
    }
    return menus;
  };
  const off = await measure("off"), on = await measure("on");
  for (const [i, [width, height, coarse]] of phones.entries()) {
    assert.deepEqual([on[i].width, on[i].coarse], [width, coarse], `${width}x${height}: the width and pointer type are emulated`);
    assert.deepEqual(on[i].layout, off[i].layout, `${width}x${height} phone: Repo on renders exactly the Repo off menu`);
  }
  for (const [i, [width]] of desktops.entries()) {
    const menu = on[phones.length + i];
    assert.equal(menu.badges, menu.visible, `${width}px: every visible chip shows its repo badge`);
    assert.equal(menu.visible + menu.more, 8, `${width}px: every session is a chip or inside the +N count`);
    assert.ok(menu.titles.every(title => title >= 32), `${width}px: every title keeps its 2rem minimum (${menu.titles.join(", ")})`);
    assert.ok(menu.overflow <= 0, `${width}px: nothing overflows horizontally (${menu.overflow}px)`);
  }
});

// #1027 review: the capacity count reads the first chip's min-width only, so a widened chip must not be
// decided per chip. On a line where only some chips carry a repo badge, every chip keeps one width and
// "+N" still counts the hidden sessions correctly.
test("a line whose first session has no repo still widens every chip and counts +N correctly", { timeout: 30_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const entry = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { SessionPageIndex } from "/src/SessionPageIndex.tsx";
    import { watchPhoneTier } from "/src/phoneTier.ts";
    import "/src/styles.css";
    localStorage.setItem("ac.sessionRow", JSON.stringify({ order: ["status", "agent", "role", "repo"], hidden: [] }));
    const rows = [
      { title: "A very long session title that keeps going well past any sensible menu width", repo: "a-very-long-repository-name" },
      ...Array.from({ length: 7 }, (_, i) => ({ title: "Session " + (i + 2), repo: "widget" })),
    ];
    const sessions = rows.map((row, i) => ({ key: "fixture:" + i, agent: i % 2 ? "claude" : "codex", label: row.title, repo: row.repo,
      session: { id: "fixture:" + i, machine: "fixture-host", agent: i % 2 ? "claude" : "codex", title: row.title, role: "coordinator" } }));
    watchPhoneTier();
    createRoot(document.querySelector("main")).render(React.createElement(SessionPageIndex,
      { pages: [{ page: 1, sessions }], currentPage: 1, variant: "menu", machineColors: {}, onSelect() {} }));
  `;
  const bundle = await build({ root: new URL("..", import.meta.url).pathname, configFile: false, logLevel: "silent",
    resolve: { conditions: ["source"] }, define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), { name: "picker-mixed", resolveId(id) { if (id.endsWith("picker-mixed")) return "\0picker-mixed"; },
      load(id) { if (id === "\0picker-mixed") return entry; } }],
    build: { write: false, lib: { entry: "picker-mixed", name: "PickerMixed", formats: ["iife"] } } });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => String(item.source)).join("\n");
  const page = await launchPage();
  t.after(() => page.close());
  const temp = mkdtempSync(join(tmpdir(), "salon-picker-mixed-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, "fixture.html");
  writeFileSync(file, `<!doctype html><meta charset="utf-8"><style>${css}</style><main class="session-list-page-menu"></main><script>${code.replaceAll("</script", "<\\/script")}</script>`);
  await page.setViewport(1280, 900, 1);
  await page.navigate(pathToFileURL(file).href);
  await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  // A session entry always carries a repo label, so a chip without a badge is expressed at the DOM
  // level: drop the first chip's badge to stand for a line whose first session has no repo.
  await page.evaluate("(() => { document.querySelector('.session-page-index-session')?.querySelector('.repo-badge')?.remove(); })()");
  for (const width of [1280, 360]) {
    // The extra viewport step makes the capacity count recompute after the badge removal.
    await page.setViewport(width - 1, 800, 1);
    await page.setViewport(width, 800, 1);
    await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const m = await page.evaluate<{ firstBadge: boolean; widths: string[]; visible: number; more: number; overflow: number }>(`(() => {
      const menu = document.querySelector('main');
      const chips = [...menu.querySelectorAll('.session-page-index-session')];
      const more = menu.querySelector('.session-page-index-more');
      return { firstBadge: !!chips[0].querySelector('.repo-badge'),
        widths: chips.map(chip => getComputedStyle(chip).minWidth),
        visible: chips.length, more: more ? Number(more.textContent.replace('+', '')) : 0,
        overflow: menu.scrollWidth - menu.clientWidth };
    })()`);
    assert.ok(!m.firstBadge, `${width}px: the first session has no repo, so its chip carries no badge`);
    const floor = width === 1280 ? "224px" : "154px";
    assert.ok(m.widths.every(value => value === floor),
      `${width}px: one line keeps one chip width of ${floor} for the capacity count (got ${m.widths.join(', ')})`);
    assert.equal(m.visible + m.more, 8, `${width}px: every session is a chip or inside the +N count`);
    if (width === 1280) {
      assert.equal(m.visible, 4, "desktop: a mixed line counts like the uniform repo-on line");
      assert.equal(m.more, 4, "desktop: the +N count lists the other four sessions");
    }
    assert.ok(m.overflow <= 0, `${width}px: nothing overflows horizontally (${m.overflow}px)`);
  }
});
