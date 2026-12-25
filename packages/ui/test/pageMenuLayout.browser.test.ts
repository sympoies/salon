import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { launchPage, type Page } from "./support/browserPage.ts";

// #1027: the real pager in Chrome. A page's sessions stand two to a line and wrap, so every session shows.
const ENTRY = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { SessionListNavigator } from "/src/SessionListNavigator.tsx";
  import { watchPhoneTier } from "/src/phoneTier.ts";
  import "/src/styles.css";
  const query = new URLSearchParams(location.search);
  localStorage.setItem("ac.sessionRow", JSON.stringify({ order: ["status", "agent", "role", "repo"], hidden: query.has("repo-off") ? ["repo"] : [] }));
  const at = "2026-01-01T00:00:00.000Z";
  const pages = query.get("sizes").split(",").map((size, index) => ({ page: index + 1, sessions: Array.from({ length: Number(size) }, (_, i) => {
    const title = "Session " + (index + 1) + "." + (i + 1) + (query.has("long") || query.has("uneven") && i % 2 === 0 ? " with a long title that would fill a much wider menu than this one" : "");
    const id = "s" + index + "-" + i, agent = i % 2 ? "claude" : "codex";
    return { key: id, agent, label: title, repo: "a-long-repository-name", session: { id, machine: "fixture-host", agent, title, role: "coordinator", status: "running", session_incarnation: "launch-" + id,
      ...(query.has("done") ? { turn_state: { schema_version: "agent-session.turn-state.v1", phase: "waiting", revision: 1, phase_changed_at: at, source: { kind: "provider_hook", provider: agent, confidence: "authoritative" },
        last_turn: { started_at: at, completed_at: at, outcome: "completed" } } } : {}) } };
  }) }));
  watchPhoneTier();
  const noop = () => {};
  createRoot(document.querySelector("main")).render(React.createElement(SessionListNavigator, {
    filters: { workspaces: null, excludedWorkspaces: null, hosts: null, roles: null, harnesses: null, repo: "", statusGroup: null },
    machines: ["fixture-host"], harnesses: [], machineColors: {}, resultCount: 1, mobile: false, page: Number(query.get("page") ?? 1), pageCount: pages.length, pages, onPageChange: noop, onChange: noop }));
`;

interface Chip { readonly title: string; readonly x: number; readonly y: number; readonly width: number; readonly divider: boolean; readonly badge: boolean; readonly titleWidth: number; readonly titleHidden: number; readonly cut: number }
interface Menu { readonly width: number; readonly top: number; readonly bottom: number; readonly overflow: number; readonly pageOverflow: number; readonly rightGap: number; readonly unfilled: number; readonly groups: readonly { readonly top: number; readonly bottom: number; readonly chips: readonly Chip[] }[] }

let page: Page, url = "", temp = "";
before(async () => {
  if (!hasHeadlessChrome()) return;
  const bundle = await build({ root: fileURLToPath(new URL("..", import.meta.url)), configFile: false, logLevel: "silent",
    resolve: { conditions: ["source"] }, define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), { name: "page-menu-layout", resolveId(id) { if (id.endsWith("page-menu-layout")) return "\0page-menu-layout"; },
      load(id) { if (id === "\0page-menu-layout") return ENTRY; } }],
    build: { write: false, lib: { entry: "page-menu-layout", name: "PageMenuLayout", formats: ["iife"] } } });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => String(item.source)).join("\n");
  temp = mkdtempSync(join(tmpdir(), "salon-page-menu-"));
  const file = join(temp, "fixture.html");
  writeFileSync(file, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style><main></main><script>${code.replaceAll("</script", "<\\/script")}</script>`);
  url = pathToFileURL(file).href;
  page = await launchPage();
  await page.emulateFocus();
});
after(async () => { await page?.close(); if (temp) rmSync(temp, { recursive: true, force: true }); });

const settle = () => page.evaluate("new Promise(resolve => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(resolve)), 20))");
async function open(query: string, width: number, height = 900, coarse = false): Promise<Menu> {
  await page.setViewport(width, height, 1, coarse);
  await page.navigate(`${url}?${query}`);
  await settle();
  await page.evaluate("document.querySelector('.session-list-page-label').click()");
  await settle();
  return page.evaluate<Menu>(`(() => {
    const menu = document.querySelector('.session-list-page-menu'), box = item => item.getBoundingClientRect(), all = [...menu.querySelectorAll('.session-page-index-session')];
    return { width: box(menu).width, top: box(menu).top, bottom: box(menu).bottom, overflow: menu.scrollWidth - menu.clientWidth, pageOverflow: document.documentElement.scrollWidth - innerWidth,
      rightGap: box(menu).right - Math.max(...all.map(chip => box(chip).right)),
      unfilled: Math.max(...[...menu.querySelectorAll('.session-page-index-group')].map(group => box(menu).right - box(group).right)),
      groups: [...menu.querySelectorAll('.session-page-index-group')].map(group => ({ top: box(group).top, bottom: box(group).bottom,
        chips: [...group.querySelectorAll('.session-page-index-session')].map(chip => { const title = chip.querySelector('.session-page-index-title'), b = box(chip);
          return { title: title.textContent, x: Math.round(b.x), y: Math.round(b.y), width: b.width, divider: getComputedStyle(chip).borderLeftWidth !== '0px',
            badge: !!chip.querySelector('.repo-badge')?.getClientRects().length, titleWidth: box(title).width, titleHidden: (range => { range.selectNodeContents(title); return range.getBoundingClientRect().width - box(title).width; })(document.createRange()), cut: box(title).right - b.right }; }) })) };
  })()`);
}
const lines = (chips: readonly Chip[]) => {
  const rows = new Map<number, string[]>();
  for (const chip of chips) rows.set(chip.y, [...rows.get(chip.y) ?? [], chip.title]);
  return [...rows.values()];
};
const readable = (menu: Menu, label: string) => {
  assert.ok(menu.overflow <= 0 && menu.pageOverflow <= 0, `${label}: nothing overflows horizontally (menu ${menu.overflow}px, page ${menu.pageOverflow}px)`);
  for (const chip of menu.groups.flatMap(group => group.chips)) assert.ok(chip.titleWidth >= 32 && chip.cut <= 0, `${label}: ${chip.title} keeps a readable title (${JSON.stringify(chip)})`);
};
const chrome = (name: string, run: () => Promise<void>) => test(name, { timeout: 60_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  await run();
});

chrome("a page's sessions stand two to a line, wrap, and line up across pages", async () => {
  for (const query of ["sizes=6,5,1", "sizes=6,5,1&repo-off", "sizes=6,5,1&long"]) for (const width of [1280, 761]) {
    const label = `${query} at ${width}px`, menu = await open(query, width);
    assert.deepEqual(menu.groups.map(group => lines(group.chips).map(row => row.length)), [[2, 2, 2], [2, 2, 1], [1]], `${label}: every session shows, two to a line`);
    const [left, right, ...others] = [...new Set(menu.groups.flatMap(group => group.chips.map(chip => chip.x)))];
    assert.ok(left < right && others.length === 0, `${label}: two columns line up across pages`);
    for (const chip of menu.groups.flatMap(group => group.chips)) {
      assert.equal(chip.divider, chip.x === right, `${label}: only the second session of a line has a divider (${chip.title})`);
      assert.equal(chip.badge, !query.includes("repo-off"), `${label}: the repo badge follows the setting (${chip.title})`);
    }
    readable(menu, label);
  }
});

chrome("a menu with one session on every page has one column and no empty area", async () => {
  const one = await open("sizes=1,1,1", 1280), two = await open("sizes=2,2,1", 1280);
  assert.ok(one.rightGap <= 16, `the session reaches the menu's right edge (${one.rightGap}px left)`);
  assert.ok(one.width < two.width * 0.75, `one column is narrower than two (${one.width}px and ${two.width}px)`);
  readable(one, "one per page");
});

chrome("the phone layout wraps without horizontal overflow and keeps the badge hidden", async () => {
  for (const [width, height, coarse, columns] of [[320, 800, false, 1], [360, 800, false, 1], [390, 800, false, 1], [448, 800, false, 1],
    [489, 800, false, 1], [490, 800, false, 2], [760, 800, false, 2], [932, 430, true, 2]] as const) {
    const label = `${width}x${height}`, menu = await open("sizes=6,5,1", width, height, coarse), all = menu.groups.flatMap(group => group.chips);
    assert.deepEqual(menu.groups.map(group => group.chips.length), [6, 5, 1], `${label}: every session shows`);
    assert.deepEqual(menu.groups.map(group => Math.max(...lines(group.chips).map(row => row.length))), [columns, columns, 1], `${label}: ${columns} to a line`);
    assert.ok(all.every(chip => !chip.badge), `${label}: the phone layout hides the repo badge`);
    if (columns === 1) assert.ok(all.every(chip => !chip.divider), `${label}: one column needs no divider`);
    readable(menu, label);
    for (const query of ["sizes=6,5,1", "sizes=1,1,1"]) {
      const { unfilled } = await open(query, width, height, coarse);
      assert.ok(unfilled <= 4, `${query} at ${label}: the page groups fill the menu (${unfilled}px left)`);
    }
  }
});

chrome("in the phone layout a long title takes the room a short neighbour leaves", async () => {
  const [long, short] = (await open("sizes=2,2&uneven", 760)).groups[0].chips;
  assert.ok(short.titleHidden < 0.02, `the short title is whole (${short.titleHidden}px hidden)`);
  assert.ok(long.width > short.width + 40, `the long title's column is wider (${long.width}px and ${short.width}px)`);
});

chrome("a short title stays whole while the badges beside it still have room to shrink", async () => {
  const menu = await open("sizes=6,5,1", 900);
  for (const chip of menu.groups.flatMap(group => group.chips)) assert.ok(chip.titleHidden < 0.02, `${chip.title} is not cut (${chip.titleHidden}px hidden)`);
});

chrome("opening the menu on a late page shows and focuses that page", async () => {
  const menu = await open(`sizes=${Array(29).fill(6).join(",")}&page=25`, 1280, 800), current = menu.groups[24];
  assert.ok(current.top >= menu.top && current.bottom <= menu.bottom, `page 25 is in view (${current.top}..${current.bottom} in ${menu.top}..${menu.bottom})`);
  assert.match(await page.evaluate<string>("document.activeElement.getAttribute('aria-label') ?? ''"), /^Page 25:/);
});

chrome("the keyboard goes through a page left to right, then down", async () => {
  const menu = await open("sizes=5,2&done", 1280), focused = () => page.evaluate<string>("document.activeElement.getAttribute('aria-label') ?? ''");
  const reached: string[] = [];
  for (let i = 0; i < 5; i++) { await page.pressTab(); reached.push(await focused()); }
  const reading = [...menu.groups[0].chips].sort((a, b) => a.y - b.y || a.x - b.x).map(chip => `Mark ${chip.title} as seen`);
  assert.deepEqual(reached, reading);
  await page.pressTab();
  assert.match(await focused(), /^Page 2:/, "the next page follows the last session");
});
