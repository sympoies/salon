import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage, type Page } from "./support/browserPage.ts";
import { hasHeadlessChrome } from "./support/browserLayout.ts";

// #1061: the real SessionPageIndex, rendered by React in Chrome, because the repo badge
// visibility is decided from the laid-out row and cannot be checked on static markup.
interface Row { readonly title: string; readonly repo: string; readonly role?: string }

async function bundleFixture(): Promise<string> {
  const bundle = await build({
    root: fileURLToPath(new URL("..", import.meta.url)),
    resolve: { conditions: ["source"] },
    configFile: false,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "page-rail-fixture",
      resolveId(id) { if (id.endsWith("/page-rail-fixture.tsx")) return "\0page-rail-fixture.tsx"; },
      load(id) {
        if (id !== "\0page-rail-fixture.tsx") return;
        return `import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { SessionPageIndex } from '/src/SessionPageIndex.tsx';
          import { watchPhoneTier } from '/src/phoneTier.ts';
          import { SessionRowSettings } from '/src/SessionRowSettings.tsx';
          import { HeaderUsageSettings } from '/src/HeaderUsageSettings.tsx';
          import { DashboardUsageProvider } from '/src/HeaderUsage.tsx';
          const params = new URLSearchParams(location.search);
          const variant = params.get('variant');
          if (variant === 'menu') watchPhoneTier();
          const rows = JSON.parse(params.get('rows'));
          const sessions = rows.map((row, i) => ({ key: 'fixture:' + i, agent: i % 2 ? 'claude' : 'codex', label: row.title, repo: row.repo,
            session: { id: 'fixture:' + i, machine: 'fixture-host', agent: i % 2 ? 'claude' : 'codex', title: row.title, role: row.role } }));
          const index = React.createElement(SessionPageIndex, { pages: [{ page: 1, sessions }], currentPage: 1, variant, machineColors: {}, onSelect() {} });
          const container = variant === 'rail' ? 'session-page-rail' : 'session-list-page-menu';
          const settings = params.has('settings') && React.createElement('div', { className: params.has('modal') ? 'modal' : 'settings-page' }, React.createElement(DashboardUsageProvider, { fetcher: async () => ({ reachable: true, providers: ['agy', 'codex', 'claude'].map(provider => ({
            provider, account: null, label: provider, ok: true, stale: false, plan: null, windows: [], updated_at: null, note: null, error: null, reason_code: null })) }) },
            React.createElement(SessionRowSettings), React.createElement(HeaderUsageSettings)));
          const nav = React.createElement('nav', { className: container, style: Number(params.get('width')) ? { width: params.get('width') + 'px' } : undefined }, index);
          createRoot(document.querySelector('#root')).render(React.createElement(React.Fragment, null, settings, nav));`;
      },
    }],
    build: { write: false, minify: false, target: "esnext", lib: { entry: "page-rail-fixture.tsx", name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.find(item => item.type === "chunk")?.code;
  assert.ok(code);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8")
    + output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => item.source).join("");
  return `<!doctype html><html data-theme="dark"><meta charset="utf-8"><style>${css}</style>
    <div id="root"></div><script>${code.replaceAll("</script", "<\\/script")}</script>`;
}

async function open(t: { after(fn: () => void | Promise<void>): void }, settings: boolean | "modal" = false): Promise<(variant: "rail" | "menu", width: number, rows: readonly Row[]) => Promise<Page>> {
  const page = await launchPage();
  t.after(() => page.close());
  const temp = mkdtempSync(join(tmpdir(), "salon-page-rail-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, "fixture.html");
  writeFileSync(file, await bundleFixture());
  return async (variant, width, rows) => {
    await page.setViewport(1280, 900, 1);
    await page.navigate(`${pathToFileURL(file).href}?${settings ? "settings&" : ""}${settings === "modal" ? "modal&" : ""}variant=${variant}&width=${width}&rows=${encodeURIComponent(JSON.stringify(rows))}`);
    await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    return page;
  };
}

const MEASURE_ROWS = `[...document.querySelectorAll('.session-page-index-session')].map(row => {
  const badge = row.querySelector('.repo-badge'), title = row.querySelector('.session-page-index-title');
  const shown = el => { const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && el.getBoundingClientRect().width > 0; };
  const prev = [...row.children].filter(child => child !== title && shown(child)).at(-1);
  return { badgeShown: shown(badge), badgeLeft: Math.round(badge.getBoundingClientRect().left), titleLeft: Math.round(title.getBoundingClientRect().left),
    titleGap: title.getBoundingClientRect().left - prev.getBoundingClientRect().right };
})`;

test("a narrow page rail keeps the repo badge on every row with room and lines up the columns", { timeout: 30_000 }, async t => {
  const render = await open(t);
  const page = await render("rail", 300, [
    { title: "Fix", repo: "widget" }, { title: "Ship it", repo: "frontend" }, { title: "Docs", repo: "api-x" }, { title: "Review", repo: "core" },
  ]);
  const rows = await page.evaluate<{ badgeShown: boolean; badgeLeft: number; titleLeft: number }[]>(MEASURE_ROWS);
  assert.deepEqual(rows.map(row => row.badgeShown), [true, true, true, true], `every row with room keeps its badge (${JSON.stringify(rows)})`);
  assert.equal(new Set(rows.map(row => row.badgeLeft)).size, 1, "badges start at one x position");
});

test("a repo badge that cannot show four characters is hidden without leaving a gap", { timeout: 30_000 }, async t => {
  const render = await open(t);
  const page = await render("rail", 200, [{ title: "A long session title that needs the whole row", repo: "widget-application", role: "coordinator" }]);
  const [row] = await page.evaluate<{ badgeShown: boolean; titleGap: number }[]>(MEASURE_ROWS);
  assert.equal(row?.badgeShown, false, "the badge is hidden when four characters do not fit");
  assert.ok(row!.titleGap <= 8, `the title starts right after the previous item (gap ${row!.titleGap}px)`);
});

test("the rail and page menu elapsed-time chip has one width and titles are left-aligned", { timeout: 60_000 }, async t => {
  const render = await open(t);
  for (const variant of ["rail", "menu"] as const) {
    const page = await render(variant, 400, [{ title: "Fix", repo: "widget" }]);
    const m = await page.evaluate<{ widths: number[]; next: number[]; clipped: number; textAlign: string; titleAlign: string }>(`(() => {
      const chip = document.querySelector('.session-page-index-session .session-activity-trigger'), text = chip.querySelector('.session-activity-text');
      const next = chip.nextElementSibling, widths = [], positions = []; let clipped = 0;
      for (const value of ['1m', '59m', '1h', '23h', '99d', '0m']) { text.textContent = value; widths.push(chip.getBoundingClientRect().width); positions.push(next.getBoundingClientRect().left); if (text.scrollWidth > text.clientWidth) clipped++; }
      return { widths, next: positions, clipped, textAlign: getComputedStyle(text).textAlign,
        titleAlign: getComputedStyle(document.querySelector('.session-page-index-title')).textAlign };
    })()`);
    assert.equal(new Set(m.widths).size, 1, `${variant}: chip width is constant (${m.widths})`);
    assert.equal(new Set(m.next).size, 1, `${variant}: the next column does not move`);
    assert.equal(m.clipped, 0, `${variant}: every value fits the chip without clipping`);
    assert.equal(m.textAlign, "center", `${variant}: chip text is centered`);
    assert.ok(m.titleAlign === "left" || m.titleAlign === "start", `${variant}: title text-align is ${m.titleAlign}`);
  }
});

test("the page menu is as wide as its widest page group and separates neighbouring sessions", { timeout: 60_000 }, async t => {
  const render = await open(t);
  const row = (n: number): Row => ({ title: `Session ${n}`, repo: "widget" });
  const measure = `(() => { const menu = document.querySelector('.session-list-page-menu'), chips = [...menu.querySelectorAll('.session-page-index-session')];
    const strip = chips.at(-1).parentElement;
    const last = (strip.lastElementChild ?? chips.at(-1)).getBoundingClientRect(), box = menu.getBoundingClientRect();
    return { menu: box.width, trailing: box.right - last.right,
      first: getComputedStyle(chips[0]).borderLeftWidth, second: chips[1] ? getComputedStyle(chips[1]).borderLeftWidth : null,
      secondColor: chips[1] ? getComputedStyle(chips[1]).borderLeftColor : null }; })()`;
  type Sizes = { menu: number; trailing: number; first: string; second: string | null; secondColor: string | null };
  const few = await (await render("menu", 0, [row(1), row(2)])).evaluate<Sizes>(measure);
  const many = await (await render("menu", 0, [1, 2, 3, 4, 5, 6].map(row))).evaluate<Sizes>(measure);
  assert.ok(few.menu < many.menu, `two sessions (${few.menu}px) are narrower than six (${many.menu}px)`);
  assert.ok(few.trailing <= 24, `no empty trailing slots (${few.trailing}px)`);
  assert.equal(few.first, "0px", "the first session has no divider");
  assert.equal(few.second, "1px", "a divider sits between neighbouring sessions");
  assert.notEqual(few.secondColor, "rgba(0, 0, 0, 0)", "the divider is visible");
});

// #1027: the picker menu shows the repo badge like the rail. The long repo name truncates before
// the title, the +N count stays correct with the wider chips, and the phone
// layout hides it whole without horizontal overflow.
test("the page menu shows the repo badge with title priority, a correct +N count and no phone overflow", { timeout: 30_000 }, async t => {
  const render = await open(t);
  const longTitle = "A very long session title that keeps going well past any sensible menu width";
  const rows: Row[] = [
    { title: longTitle, repo: "a-very-long-repository-name", role: "domain-coordinator" },
    ...Array.from({ length: 7 }, (_, i) => ({ title: `Session ${i + 2}`, repo: "widget", role: "coordinator" })),
  ];
  const page = await render("menu", 0, rows);
  const measure = `(() => {
    const menu = document.querySelector('.session-list-page-menu');
    const selectors = ['.session-activity-fixed', '.agent-badge', '.session-role-chip', '.repo-badge', '.session-page-index-title'];
    const identify = el => selectors.find(selector => el.matches(selector));
    const chips = [...menu.querySelectorAll('.session-page-index-session')];
    const more = menu.querySelector('.session-page-index-more');
    const measureCtx = document.createElement('canvas').getContext('2d');
    // Count the label characters a reader can still make out before the ellipsis takes over.
    const readable = line => {
      const text = line.textContent || '';
      const style = getComputedStyle(line);
      measureCtx.font = style.font || (style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily);
      if (line.scrollWidth <= line.clientWidth + 0.5) return text.length;
      const room = line.clientWidth - measureCtx.measureText('\\u2026').width;
      let count = 0;
      for (let k = 1; k <= text.length; k++) { if (measureCtx.measureText(text.slice(0, k)).width <= room) count = k; else break; }
      return count;
    };
    return {
      rows: chips.map(chip => {
        const box = chip.getBoundingClientRect();
        const title = chip.querySelector('.session-page-index-title');
        const repo = chip.querySelector('.repo-badge'), repoLine = repo.querySelector('.repo-badge-line');
        const role = chip.querySelector('.session-role-chip');
        const titleBox = title.getBoundingClientRect();
        const repoShown = repo.getClientRects().length > 0 && repo.getBoundingClientRect().width > 0;
        return {
          roleShown: role.getClientRects().length > 0 && role.getBoundingClientRect().width > 0,
          roleWidth: Math.round(role.getBoundingClientRect().width),
          order: [...chip.children].map(identify).filter(Boolean),
          oneLine: [...chip.children].every(child => !child.getClientRects().length
            || (child.getBoundingClientRect().top >= box.top - 1 && child.getBoundingClientRect().bottom <= box.bottom + 1)) && box.height <= 34,
          titleWidth: titleBox.width, titleInside: titleBox.right <= box.right + 1,
          repoShown,
          repoTruncated: repoLine.scrollWidth > repoLine.clientWidth,
          repoReadable: repoShown ? readable(repoLine) : 0,
        };
      }),
      visible: chips.length, more: more ? Number(more.textContent.replace("+", "")) : 0,
      menuOverflow: menu.scrollWidth - menu.clientWidth, pageOverflow: document.documentElement.scrollWidth - innerWidth,
    };
  })()`;
  interface MeasuredRow { readonly order: string[]; readonly oneLine: boolean; readonly titleWidth: number; readonly titleInside: boolean; readonly roleShown: boolean; readonly roleWidth: number; readonly repoShown: boolean; readonly repoTruncated: boolean; readonly repoReadable: number }
  interface Measured { readonly rows: MeasuredRow[]; readonly visible: number; readonly more: number; readonly menuOverflow: number; readonly pageOverflow: number }
  const ORDER = [".session-activity-fixed", ".agent-badge", ".session-role-chip", ".repo-badge", ".session-page-index-title"];
  // Desktop: eight sessions overflow the menu into +N, and every visible chip keeps the badge order on one line.
  const desktop = await page.evaluate<Measured>(measure);
  assert.equal(desktop.visible + desktop.more, rows.length, "desktop: every session is a chip or inside the +N count");
  assert.equal(desktop.visible, 4, "desktop: the widened chips keep exactly four per line at 1280px");
  assert.equal(desktop.more, 4, "desktop: the +N count lists the other four sessions");
  for (const [i, row] of desktop.rows.entries()) {
    assert.deepEqual(row.order, ORDER, `desktop row ${i}: harness, role, repo, title in DOM order`);
    assert.ok(row.oneLine, `desktop row ${i}: the chip stays on one line`);
    assert.ok(row.repoShown, `desktop row ${i}: the repo badge shows`);
    assert.ok(row.titleInside && row.titleWidth >= 32, `desktop row ${i}: the title keeps its 2rem minimum (${row.titleWidth}px)`);
    const label = rows[i].repo;
    assert.ok(row.repoReadable >= Math.min(4, label.length),
      `desktop row ${i}: the repo badge keeps at least four characters of "${label}" (readable ${row.repoReadable})`);
  }
  assert.ok(desktop.rows[0].repoTruncated, "desktop: the long repo name truncates before the title gives way");
  assert.ok(desktop.menuOverflow <= 0 && desktop.pageOverflow <= 0,
    `desktop: nothing overflows horizontally (menu ${desktop.menuOverflow}px, page ${desktop.pageOverflow}px)`);
  // Phone: the menu narrows to the viewport, keeps one readable line per chip, keeps the role hint
  // visible as it was before the menu badges grew, and never scrolls sideways.
  for (const width of [390, 360, 320]) {
    await page.setViewport(width, 800, 1);
    await page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const phone = await page.evaluate<Measured>(measure);
    assert.equal(phone.visible + phone.more, rows.length, `${width}px: every session is a chip or inside the +N count`);
    for (const [i, row] of phone.rows.entries()) {
      assert.ok(row.oneLine, `${width}px row ${i}: the chip stays on one line`);
      assert.ok(row.titleInside && row.titleWidth >= 32, `${width}px row ${i}: the title keeps its 2rem minimum (${row.titleWidth}px)`);
      assert.ok(row.roleShown && row.roleWidth >= 12,
        `${width}px row ${i}: the role hint stays visible on a phone as before (${row.roleWidth}px)`);
      const label = rows[i].repo;
      assert.ok(!row.repoShown || row.repoReadable >= Math.min(4, label.length),
        `${width}px row ${i}: the repo badge hides whole or keeps four characters of "${label}" (shown ${row.repoShown}, readable ${row.repoReadable})`);
    }
    assert.ok(phone.menuOverflow <= 0 && phone.pageOverflow <= 0,
      `${width}px: nothing overflows horizontally (menu ${phone.menuOverflow}px, page ${phone.pageOverflow}px)`);
  }
});

// #1027: the installed client registers its own role badge — an icon with flex: none that is not a
// .session-role-chip — so the menu badge floors and shrink rules never apply to it. The menu still
// keeps four readable repo characters and a title with room beside the fixed icon at desktop width.
test("the page menu keeps a readable repo badge beside a registered icon role badge", { timeout: 30_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const entry = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { SessionPageIndex } from "/src/SessionPageIndex.tsx";
    import { UiExtensionsProvider, createUiExtensionRegistry } from "/src/extensions.tsx";
    import "/src/styles.css";
    const registry = createUiExtensionRegistry([{ id: "fixture-client", sessionBadges: [{ id: "role-icon", render() {
      return React.createElement("span", { className: "fixture-role-icon", "aria-hidden": "true" }, "◆");
    } }] }]);
    const longTitle = "A very long session title that keeps going well past any sensible menu width";
    const rows = [{ title: longTitle, repo: "a-very-long-repository-name", role: "domain-coordinator" },
      ...Array.from({ length: 7 }, (_, i) => ({ title: "Session " + (i + 2), repo: "widget", role: "coordinator" }))];
    const sessions = rows.map((row, i) => ({ key: "fixture:" + i, agent: i % 2 ? "claude" : "codex", label: row.title, repo: row.repo,
      session: { id: "fixture:" + i, machine: "fixture-host", agent: i % 2 ? "claude" : "codex", title: row.title, role: row.role } }));
    createRoot(document.querySelector("main")).render(React.createElement(UiExtensionsProvider, { registry },
      React.createElement(SessionPageIndex,
        { pages: [{ page: 1, sessions }], currentPage: 1, variant: "menu", machineColors: {}, onSelect() {} })));
  `;
  const bundle = await build({ root: fileURLToPath(new URL("..", import.meta.url)), configFile: false, logLevel: "silent",
    resolve: { conditions: ["source"] }, define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), { name: "menu-icon-badge", resolveId(id) { if (id.endsWith("menu-icon-badge")) return "\0menu-icon-badge"; },
      load(id) { if (id === "\0menu-icon-badge") return entry; } }],
    build: { write: false, lib: { entry: "menu-icon-badge", name: "MenuIconBadge", formats: ["iife"] } } });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => String(item.source)).join("\n");
  const page = await launchPage();
  t.after(() => page.close());
  const html = `<!doctype html><meta charset="utf-8"><style>${css}
    .fixture-role-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; inline-size: 20px; block-size: 20px; }</style>
    <main class="session-list-page-menu"></main><script>${code}</script>`;
  await page.evaluate(`document.open();document.write(${JSON.stringify(html)});document.close();`);
  await page.setViewport(1280, 900, 1);
  const m = await page.evaluate<{ iconWidth: number; repoShown: boolean; repoReadable: number; titleWidth: number; titleInside: boolean; menuOverflow: number; pageOverflow: number }>(`
    new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
      const menu = document.querySelector('main'), chip = menu.querySelector('.session-page-index-session');
      const icon = chip.querySelector('.fixture-role-icon');
      const repo = chip.querySelector('.repo-badge'), line = repo.querySelector('.repo-badge-line');
      const title = chip.querySelector('.session-page-index-title');
      const ctx = document.createElement('canvas').getContext('2d');
      const text = line.textContent || '', style = getComputedStyle(line);
      ctx.font = style.font || (style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily);
      let readable = text.length;
      if (line.scrollWidth > line.clientWidth + 0.5) {
        const room = line.clientWidth - ctx.measureText('\\u2026').width;
        readable = 0;
        for (let k = 1; k <= text.length; k++) { if (ctx.measureText(text.slice(0, k)).width <= room) readable = k; else break; }
      }
      const shown = repo.getClientRects().length > 0 && repo.getBoundingClientRect().width > 0;
      const titleBox = title.getBoundingClientRect(), chipBox = chip.getBoundingClientRect();
      resolve({ iconWidth: icon ? icon.getBoundingClientRect().width : 0, repoShown: shown, repoReadable: shown ? readable : 0,
        titleWidth: titleBox.width, titleInside: titleBox.right <= chipBox.right + 1,
        menuOverflow: menu.scrollWidth - menu.clientWidth, pageOverflow: document.documentElement.scrollWidth - innerWidth });
    })))`);
  assert.equal(m.iconWidth, 20, "the registered icon role badge keeps its fixed 20px (flex: none)");
  assert.ok(m.repoShown, "the repo badge shows beside the icon role badge");
  assert.ok(m.repoReadable >= 4,
    `the repo badge keeps at least four readable characters of "a-very-long-repository-name" (readable ${m.repoReadable})`);
  assert.ok(m.titleInside && m.titleWidth >= 48,
    `the title keeps at least 48px beside the fixed icon role badge (${m.titleWidth}px)`);
  assert.ok(m.menuOverflow <= 0 && m.pageOverflow <= 0,
    `nothing overflows horizontally (menu ${m.menuOverflow}px, page ${m.pageOverflow}px)`);
});

test("the rail badge decision is the same on every row at one rail width", { timeout: 60_000 }, async t => {
  const render = await open(t);
  // #1085: rows whose titles differ in length, over the same and different repos, must not split the badge decision.
  const rows: Row[] = [
    { title: "Alpha Lead", repo: "widget" },
    { title: "Beta", repo: "widget" },
    { title: "Gamma Coordinator", repo: "widget" },
    { title: "Delta Review Pipeline", repo: "frontend" },
    { title: "Epsilon", repo: "frontend" },
  ];
  const measure = `(() => {
    const context = document.createElement("canvas").getContext("2d");
    return [...document.querySelectorAll(".session-page-index-session")].map(row => {
      const badge = row.querySelector(".repo-badge");
      const style = getComputedStyle(badge);
      context.font = style.font;
      const label = (badge.textContent ?? "").trim();
      const chrome = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"].reduce((sum, key) => sum + parseFloat(style[key]), 0);
      // Some fonts render the full label narrower than its abbreviated form.
      const abbreviated = label.length > 4 ? label.slice(0, 4) + "…" : label;
      const minimum = Math.min(context.measureText(label).width, context.measureText(abbreviated).width) + chrome;
      return { shown: style.display !== "none" && badge.getBoundingClientRect().width > 0, width: badge.getBoundingClientRect().width, minimum };
    });
  })()`;
  type Measured = { shown: boolean; width: number; minimum: number };
  for (const width of [270, 224, 400]) {
    const page = await render("rail", width, rows);
    const result = await page.evaluate<Measured[]>(measure);
    assert.equal(result.length, rows.length, `all ${rows.length} rows rendered at ${width}px`);
    assert.ok(new Set(result.map(row => row.shown)).size <= 1,
      `rail at ${width}px: every row agrees on the badge decision (${JSON.stringify(result)})`);
    if (result.every(row => row.shown)) for (const [index, row] of result.entries())
      assert.ok(row.width >= row.minimum - 0.5,
        `row ${index} fits the full badge or four characters plus an ellipsis at ${width}px (${row.width.toFixed(1)} < ${row.minimum.toFixed(1)})`);
  }
});

test("a hidden repo badge returns when the rail widens and titles no longer change the decision", { timeout: 30_000 }, async t => {
  const render = await open(t);
  const page = await render("rail", 300, [{ title: "Short", repo: "widget", role: "coordinator" }]);
  const settle = () => page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const shown = () => page.evaluate<boolean>(`(() => { const badge = document.querySelector('.repo-badge'); return getComputedStyle(badge).display !== 'none' && badge.getBoundingClientRect().width > 0; })()`);
  const widthTo = async (px: number) => { await page.evaluate(`document.querySelector('.session-page-rail').style.width = '${px}px'`); await settle(); };
  const titleTo = async (text: string) => { await page.evaluate(`document.querySelector('.session-page-index-title').textContent = ${JSON.stringify(text)}`); await settle(); };
  assert.equal(await shown(), true, "shown with room");
  await widthTo(200);
  assert.equal(await shown(), false, "hidden when the rail narrows");
  await widthTo(300);
  assert.equal(await shown(), true, "returns when the rail widens");
  await titleTo("A very long session title that takes the whole row for itself and more");
  assert.equal(await shown(), true, "a long title no longer hides the badge (#1085)");
  await titleTo("Short");
  assert.equal(await shown(), true, "still shown after the title shortens");
});

test("settings show the rail components and keep hidden cards blank when the order changes", async t => {
  const render = await open(t, true);
  const page = await render("rail", 360, [{ title: "Review", repo: "widget", role: "reviewer" }]);
  const order = () => page.evaluate(`(() => {
    const selectors = ['.session-activity-fixed', '.agent-badge', '.session-role-chip', '.repo-badge', '.session-page-index-title'];
    const identify = el => el ? selectors.find(selector => el.matches(selector)) : null;
    return {
      cards: [...document.querySelectorAll('.session-row-preview')].map(cell => identify(cell.firstElementChild)),
      rail: [...document.querySelector('nav .session-page-index-session').children].map(identify),
    };
  })()`);
  const full = [".session-activity-fixed", ".agent-badge", ".session-role-chip", ".repo-badge", ".session-page-index-title"];
  assert.deepEqual(await order(), { cards: full, rail: full });
  assert.equal(await page.evaluate(`document.querySelector('.session-row-preview .card-state-working .session-activity-text').textContent`), "14m");
  assert.equal(await page.evaluate(`!!document.querySelector('.session-row-preview .agent-badge svg')`), true);
  await page.evaluate(`document.querySelector('[data-reorder-key="agent"] input').click()`);
  assert.equal(await page.evaluate(`document.querySelector('[data-reorder-key="agent"] .session-row-preview').childNodes.length`), 0);
  for (let step = 0; step < 3; step++) {
    await page.evaluate(`document.querySelector('[aria-label="Move Repo left"]').click()`);
  }
  assert.deepEqual(await order(), {
    cards: [".repo-badge", ".session-activity-fixed", null, ".session-role-chip", ".session-page-index-title"],
    rail: [".repo-badge", ".session-activity-fixed", ".session-role-chip", ".session-page-index-title"],
  });
});

test("session row settings fit, reorder horizontally and persist across reloads", { timeout: 30_000 }, async t => {
  const render = await open(t, true);
  const rows = [{ title: "Review", repo: "widget", role: "editor" }];
  const page = await render("rail", 360, rows);
  for (const width of [1280, 441, 440, 390, 320]) {
    await page.setViewport(width, 800, 1);
    await page.evaluate("new Promise(resolve => setTimeout(resolve, 150))");
    const layout = await page.evaluate(`(() => {
      const controls = document.querySelector('.session-row-settings');
      const cells = [...controls.querySelectorAll('.session-row-preview')].map(el => el.getBoundingClientRect());
      const repo = controls.querySelector('.repo-badge-line');
      const stacked = controls.hasAttribute('data-stacked');
      return {
        fits: controls.scrollWidth === controls.clientWidth,
        // Side by side while the columns fit; stacked top to bottom (one item per line) when they do not.
        continuous: stacked || (cells.length === 5 && cells.every((box, i) => box.top === cells[0].top && (!i || box.left === cells[i-1].right))),
        above: stacked || [...controls.querySelectorAll('button, label')].every(el => el.getBoundingClientRect().bottom <= cells[0].top),
        readable: repo.clientWidth >= repo.scrollWidth,
      };
    })()`);
    assert.deepEqual(layout, { fits: true, continuous: true, above: true, readable: true }, `${width}px`);
  }
  await page.setViewport(1280, 800, 1);
  await page.evaluate("new Promise(resolve => setTimeout(resolve, 150))");
  const grip = (id: string) => page.evaluate<{ x: number; y: number }>(`(() => {
    const box = document.querySelector('[data-reorder-key="${id}"] .reorder-handle').getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  })()`);
  const agent = await grip("agent"), status = await grip("status");
  assert.ok(agent.x > status.x && agent.y === status.y, "the controls form one horizontal row");
  await page.drag(agent.x, status.x, agent.y);
  await page.evaluate(`document.querySelector('[data-reorder-key="role"] input').click()`);
  const check = async () => {
    const result = await page.evaluate(`(() => {
      const row = document.querySelector('nav .session-page-index-session');
      const left = selector => row.querySelector(selector).getBoundingClientRect().left;
      return {
        ordered: left('.agent-badge') < left('.session-activity-fixed') && left('.session-activity-fixed') < left('.session-page-index-title'),
        role: !!row.querySelector('.session-role-chip'),
        title: row.lastElementChild.textContent,
        fixed: !!document.querySelector('.session-row-title label input:checked:disabled'),
      };
    })()`);
    assert.deepEqual(result, { ordered: true, role: false, title: "Review", fixed: true });
  };
  await check();
  await render("rail", 360, rows);
  await check();
  await page.evaluate(`document.querySelector('[aria-label="Move Agent right"]').focus()`);
  await page.pressEnter();
  assert.equal(await page.evaluate(`document.querySelector('nav .session-page-index-session').firstElementChild.matches('.session-activity-fixed')`), true);
});

// #1157: a column's checkbox and label share one line, the label clears the divider and the
// harness mark sits between the checkbox and the name.
test("settings editors keep checkbox, mark and label on one line clear of the divider", { timeout: 30_000 }, async t => {
  const render = await open(t, true);
  const page = await render("rail", 360, [{ title: "Review", repo: "widget" }]);
  for (const width of [1280, 360]) {
    await page.setViewport(width, 800, 1);
    await page.evaluate("new Promise(resolve => setTimeout(resolve, 100))");
    const layout = await page.evaluate(`(() => [...document.querySelectorAll('.session-row-settings')].map(editor => {
      return [...editor.querySelectorAll('.reorder-row label')].map(label => {
        const box = label.getBoundingClientRect(), input = label.querySelector('input').getBoundingClientRect();
        const mark = label.querySelector('.agent-badge')?.getBoundingClientRect();
        const text = document.createRange(); text.selectNodeContents([...label.childNodes].filter(n => n.nodeType === 3 || n.matches?.('.settings-editor-name')).at(-1));
        const name = text.getBoundingClientRect();
        const row = label.closest('.reorder-row'), divider = editor.hasAttribute('data-stacked') ? row.getBoundingClientRect().bottom + 8
          : row.querySelector('.session-row-preview')?.getBoundingClientRect().top ?? row.getBoundingClientRect().bottom;
        return {
          text: label.textContent,
          oneLine: Math.abs((input.top + input.height / 2) - (name.top + name.height / 2)) < 2 && input.right <= name.left
            && (!mark || (input.right <= mark.left && mark.right <= name.left)),
          clear: name.bottom <= divider - 8 && name.bottom <= box.bottom && name.top >= box.top,
          unclipped: label.scrollHeight <= label.clientHeight && label.scrollWidth <= label.clientWidth + 1,
          mark: !!mark,
        };
      });
    }))()`);
    const [rows, usage] = layout as { text: string; oneLine: boolean; clear: boolean; unclipped: boolean; mark: boolean }[][];
    assert.equal(rows.length, 4, `${width}px session rows`);
    assert.equal(usage.length, 3, `${width}px usage columns`);
    for (const cell of [...rows, ...usage]) assert.deepEqual({ oneLine: cell.oneLine, clear: cell.clear, unclipped: cell.unclipped }, { oneLine: true, clear: true, unclipped: true }, `${width}px ${cell.text}`);
    assert.deepEqual(usage.map(cell => cell.mark), [true, true, true]);
  }
});

// #1168: the `.modal label` column rule must not stack the session-row checkboxes above their labels.
test("session row and top bar usage checkboxes stay beside their labels inside the modal", { timeout: 30_000 }, async t => {
  const render = await open(t, "modal");
  const page = await render("rail", 360, [{ title: "Review", repo: "widget" }]);
  for (const width of [1280, 360]) {
    await page.setViewport(width, 800, 1);
    const cells = await page.evaluate<{ direction: string; beside: boolean }[]>(`[...document.querySelectorAll('.modal .session-row-settings')].flatMap(editor => [...editor.querySelectorAll('.reorder-row label')].map(label => {
      const input = label.querySelector('input').getBoundingClientRect(), name = label.getBoundingClientRect();
      return { direction: getComputedStyle(label).flexDirection, beside: input.right <= name.right && Math.abs((input.top + input.height / 2) - (name.top + name.height / 2)) < name.height / 2 };
    }))`);
    assert.ok(cells.length > 4, `${width}px has labels`);
    for (const cell of cells) assert.deepEqual(cell, { direction: "row", beside: true }, `${width}px`);
  }
});

// #1168: at phone widths the editors stack their items instead of clipping or scrolling sideways.
test("session row, top bar usage and message button editors show everything at phone widths inside the modal", { timeout: 30_000 }, async t => {
  const render = await open(t, "modal");
  const page = await render("rail", 360, [{ title: "Review", repo: "widget" }]);
  // The modal's editor box is about 280 px wide at a 390 px phone and 250 px at 360 px.
  for (const [width, box] of [[1280, null], [390, 280], [360, 250]] as const) {
    await page.setViewport(width, 800, 1);
    await page.evaluate(`document.querySelector('.modal').style.cssText = ${JSON.stringify(box ? `width:${box + 70}px;box-sizing:border-box` : "")}`);
    await page.evaluate("new Promise(resolve => setTimeout(resolve, 150))");
    const editors = await page.evaluate<{ stacked: boolean; overflow: boolean; clipped: string[]; labels: number }[]>(`[...document.querySelectorAll('.modal .session-row-settings')].map(editor => {
      const box = editor.getBoundingClientRect();
      const labels = [...editor.querySelectorAll('label')];
      return {
        stacked: editor.hasAttribute('data-stacked'),
        overflow: editor.scrollWidth > editor.clientWidth,
        clipped: labels.filter(label => { const at = label.getBoundingClientRect(); return at.left < box.left - 1 || at.right > box.right + 1 || label.scrollWidth > label.clientWidth + 1; }).map(label => label.textContent),
        labels: labels.length,
      };
    })`);
    assert.ok(editors.length >= 2, `${width}px renders the session row and top bar usage editors`);
    assert.equal(editors[0]!.stacked, box !== null, `${width}px the session rows stack only when the five columns do not fit`);
    for (const editor of editors) assert.deepEqual({ overflow: editor.overflow, clipped: editor.clipped }, { overflow: false, clipped: [] }, `${width}px`);
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true, `${width}px page`);
  }
});
