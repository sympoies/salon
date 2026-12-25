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

test("fourteen picker pages show and describe every session on resize", async t => {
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
    const m = await page.evaluate<{ cards: number; fits: boolean; visible: number; label: string; description: string }>(`
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const menu = document.querySelector('main'), card = menu.firstElementChild;
        const chips = [...card.querySelectorAll('.session-page-index-session')];
        resolve({cards: menu.childElementCount, visible: chips.length, fits: menu.scrollWidth <= menu.clientWidth, label: card.querySelector('.session-page-index-hit').getAttribute('aria-label'),
          description: card.querySelector('.session-page-index-hit').getAttribute('aria-description')});
      })))`);
    assert.equal(m.cards, 14);
    assert.ok(m.fits, `${width}px: nothing overflows horizontally`);
    assert.match(m.label, /Session 6 with a long title/);
    assert.match(m.description, /Session 6 with a long title · workspace/);
    assert.equal(m.visible, 6, `${width}px: the page shows all six sessions`);
  }

  // #1094: hovering a chip shows the shared tooltip, and no native title remains.
  await page.setViewport(320, 900, 1);
  await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  assert.equal(await page.evaluate<number>("document.querySelectorAll('.session-page-index-session[title]').length"), 0);
  const target = await page.evaluate<{ x: number; y: number; text: string }>(`(() => {
    const el = document.querySelector('.session-page-index-session'); el.scrollIntoView({ block: "center" });
    const rect = el.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, text: el.getAttribute('data-tooltip') };
  })()`);
  assert.ok(target.text, "the chip carries the tooltip text");
  await page.hover(0, 0);
  await page.hover(target.x, target.y);
  await page.evaluate("new Promise(resolve => setTimeout(resolve, 600))");
  assert.equal(await page.evaluate<string | null>("document.querySelector('[role=\"tooltip\"].ui-tooltip')?.textContent ?? null"), target.text, "shared tooltip shows the same text");
});

// #1098: the menu rows carry the session badges, which makes each chip wider.
test("picker chips show every session with its session badge at desktop and phone widths", async t => {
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
    const m = await page.evaluate<{ cards: number; fits: boolean; visible: number; badgesShown: boolean; badgeBeforeTitle: boolean }>(`
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const menu = document.querySelector('main'), card = menu.firstElementChild;
        const chips = [...card.querySelectorAll('.session-page-index-session')];
        const badgeOf = chip => chip.querySelector('.fixture-role-badge');
        resolve({cards: menu.childElementCount, visible: chips.length, fits: menu.scrollWidth <= menu.clientWidth,
          badgesShown: chips.every(chip => { const badge = badgeOf(chip); return !!badge && badge.getBoundingClientRect().width > 0; }),
          badgeBeforeTitle: chips.every(chip => { const badge = badgeOf(chip), repo = chip.querySelector('.repo-badge'), title = chip.querySelector('.session-page-index-title'); return !!badge && !!repo && !!title && badge.nextElementSibling === repo && repo.nextElementSibling === title; })});
      })))`);
    assert.equal(m.cards, 14);
    assert.ok(m.fits, `${width}px: nothing overflows horizontally with badges`);
    assert.ok(m.badgesShown, `${width}px: every visible chip shows the session badge`);
    assert.ok(m.badgeBeforeTitle, `${width}px: the role and repo badges sit inline right before the title`);
    assert.equal(m.visible, 6, `${width}px: the page shows all six sessions`);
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
// badge to fit, so the chip keeps its narrow base width.
test("with the repo hidden the menu chips keep the narrow base width", { timeout: 30_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const page = await openRepoSettingFixture(t);
  await page.open("off");
  for (const width of [1280, 360]) {
    await page.setViewport(width, 800, 1);
    await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const m = await page.evaluate<{ badges: number; minWidth: string; visible: number; overflow: number }>(`(() => {
      const menu = document.querySelector('main');
      const chips = [...menu.querySelectorAll('.session-page-index-session')];
      return { badges: menu.querySelectorAll('.repo-badge').length,
        minWidth: chips.length ? getComputedStyle(chips[0]).minWidth : '',
        visible: chips.length,
        overflow: menu.scrollWidth - menu.clientWidth };
    })()`);
    assert.equal(m.badges, 0, `${width}px: a hidden repo leaves no badge element in the menu`);
    assert.equal(m.minWidth, "154px",
      `${width}px: the chip keeps the base 9.625rem floor when there is no badge to fit (min-width ${m.minWidth})`);
    assert.equal(m.visible, 8, `${width}px: the page shows every session`);
    assert.ok(m.overflow <= 0, `${width}px: nothing overflows horizontally (${m.overflow}px)`);
  }
});

// #1027: the menu belongs to the workspace header, so it follows the header's phone rule and not a width of its
// own. In the phone layout Repo on renders the Repo off menu; everywhere else every chip shows its badge.
test("the menu shows the repo badge outside the phone layout only", { timeout: 30_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const page = await openRepoSettingFixture(t);
  const phones = [[390, 800, false], [430, 800, false], [440, 800, false], [448, 800, false], [760, 800, false], [932, 430, true]] as const;
  const desktops = [[761, 800, false], [900, 800, false], [1024, 800, false], [1280, 800, false]] as const;
  interface Menu { readonly width: number; readonly coarse: boolean; readonly badges: number; readonly visible: number; readonly overflow: number; readonly titles: number[]; readonly layout: unknown[] }
  const measure = async (repo: "on" | "off") => {
    const menus: Menu[] = [];
    for (const [width, height, coarse] of [...phones, ...desktops]) {
      await page.open(repo, width, height, coarse);
      menus.push(await page.evaluate<Menu>(`(() => {
        const menu = document.querySelector('main'), chips = [...menu.querySelectorAll('.session-page-index-session')];
        const shown = [...menu.querySelectorAll('.session-page-index-session, .session-page-index-session > *')].filter(item => item.getClientRects().length);
        return { width: innerWidth, coarse: matchMedia('(pointer: coarse)').matches, visible: chips.length,
          badges: shown.filter(item => item.matches('.repo-badge')).length,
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
    assert.deepEqual([menu.visible, menu.badges], [8, 8], `${width}px: every session shows with its repo badge`);
    assert.ok(menu.titles.every(title => title >= 32), `${width}px: every title keeps its 2rem minimum (${menu.titles.join(", ")})`);
    assert.ok(menu.overflow <= 0, `${width}px: nothing overflows horizontally (${menu.overflow}px)`);
  }
});
