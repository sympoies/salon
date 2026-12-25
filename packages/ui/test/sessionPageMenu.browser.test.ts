import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { launchPage } from "./support/browserPage.ts";
import { makeSession } from "./support/fixtures.ts";
import { test } from "node:test";
import { createElement } from "react";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { closeHeaderMeasurementPage, headerFixture, measureHeaderMarkupWhenReady } from "./support/headerFixture.ts";
import { createUiSsrHarness, renderComponent } from "./support/ssr.ts";

// Real shared-component markup: long titles must truncate instead of widening the menu or rail.
const TITLES = ["Short", "A very long session title that keeps going well past any sensible menu width to prove it truncates"];
async function pageIndexMarkup(variant: "menu" | "rail", pageCount: number): Promise<string> {
  const harness = createUiSsrHarness();
  try {
    const { SessionPageIndex } = await harness.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
    const pages = Array.from({ length: pageCount }, (_, index) => ({ page: index + 1, sessions: TITLES.map((label, i) => ({ key: `fixture:${index}-${i}`, agent: i ? "claude" : "codex", label, repo: "widget-app", session: { id: `fixture:${index}-${i}`, machine: "fixture-host", agent: i ? "claude" : "codex", title: label } })) }));
    return renderComponent(SessionPageIndex, { pages, currentPage: 2, variant, machineColors: {}, onSelect() {} });
  } finally { await harness.close(); }
}

// #937: in the macOS app the brand and counts move to the title bar, so the pager
// sits at the window's left edge; a menu centred on it was cut off ("e 1").
test("page menu labels stay readable when the pager is at the window edge or after the brand", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const fixture = await headerFixture();
  const menuMarkup5 = await pageIndexMarkup("menu", 5);
  try {
    for (const [width, mac] of [[1920, true], [1440, true], [1024, true], [761, true], [1440, false], [761, false], [412, false], [360, true], [320, true], [320, false]] as const) {
      let markup = fixture.markup(width);
      // The macOS shell renders the brand in its title bar and portals the status counts
      // into #mac-titlebar-counts (MacTitleBar), leaving the pager first in the row.
      if (mac) markup = `<script>document.documentElement.dataset.macTitlebar="true"</script>${markup.replace(/<div class="brand-title".*?<\/h1><\/div>/s, "")}`
        + `<div class="mac-titlebar"><div id="mac-titlebar-counts"></div></div><script>document.getElementById("mac-titlebar-counts").append(document.querySelector(".session-status-counts"))</script>`;
      assert.equal(markup.includes("brand-title"), !mac, `${width}px brand placement matches the shell`);
      const m = await measureHeaderMarkupWhenReady<{ unreadable: string[]; clipped: number; titleGap: number; leftInset: number; menuLeft: number; menuRight: number; viewportWidth: number; countsInRow: boolean }>(markup, width, `
        const picker=document.querySelector('.session-list-page-picker'),menu=document.createElement('div');
        menu.className='session-list-page-menu';menu.setAttribute('role','menu');
        menu.innerHTML=${JSON.stringify(menuMarkup5)};
        picker.append(menu);
        // The menu scrolls vertically; only rows inside its visible box can be hit-tested.
        const box0=menu.getBoundingClientRect(),items=[...menu.querySelectorAll('.session-page-index-group')].filter(item=>item.getBoundingClientRect().bottom<=box0.bottom);
        if(items.length<3)throw new Error('too few visible menu rows');
        const unreadable=items.filter(item=>{const r=item.getBoundingClientRect();
          return r.left<0||r.right>innerWidth||![0.02,0.5,0.98].every(f=>item.contains(document.elementFromPoint(r.left+r.width*f,r.top+r.height/2)));}).map(item=>item.textContent);
        const clipped=[...menu.querySelectorAll('.session-page-index-title')].filter(title=>getComputedStyle(title).textOverflow!=='ellipsis'||title.getBoundingClientRect().height>24).length;
        const box=menu.getBoundingClientRect();
        // #1027: the repo badge sits between the harness icon and the title, so the gap measures the item before the title.
        const titleGap=Math.max(...[...menu.querySelectorAll('.session-page-index-session')].map(row=>{const title=row.querySelector('.session-page-index-title');const prev=[...row.children].filter(el=>el!==title&&el.getClientRects().length).at(-1);return title.getBoundingClientRect().left-prev.getBoundingClientRect().right;}));
        const leftInset=Math.max(...[...document.querySelectorAll('.session-page-index-group')].flatMap(g=>[g.querySelector('.session-page-index-page'),g.querySelector('.session-activity-fixed')].map(el=>el.getBoundingClientRect().left-g.getBoundingClientRect().left)));
        const result={unreadable,clipped,titleGap,leftInset,menuLeft:box.left,menuRight:box.right,countsInRow:!!document.querySelector('.workspace-head .session-status-counts')};
      `, "");
      const label = `${mac ? "macOS" : "web"} ${width}px`;
      assert.equal(m.countsInRow, !mac, `${label}: status counts placement matches the shell`);
      assert.deepEqual(m.unreadable, [], `${label}: every page label is fully on screen and hit-testable`);
      assert.equal(m.clipped, 0, `${label}: session titles truncate with an ellipsis on one line`);
      assert.ok(m.leftInset <= 32, `${label}: page heading and activity indicators start at the group's left edge (inset ${m.leftInset}px)`);
      assert.ok(m.titleGap <= 12, `${label}: session titles sit right after the row's badges, not at the row's right edge (gap ${m.titleGap}px)`);
      assert.ok(m.menuLeft >= 0 && m.menuRight <= m.viewportWidth, `${label}: menu inside viewport (${m.menuLeft}..${m.menuRight})`);
    }
  } finally { await closeHeaderMeasurementPage(); await fixture.close(); }
});

// #952: opening the page menu must not change the header layout. The open menu
// overflows the pager, and compaction read that as a pager that does not fit.
test("opening the page menu keeps the header's compaction, logo and centered quotas", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const fixture = await headerFixture();
  const menuMarkup3 = await pageIndexMarkup("menu", 3);
  try {
    for (const [width, mac] of [[1500, false], [1024, false], [1500, true], [1024, true]] as const) {
      let markup = fixture.markup(width);
      if (mac) markup = `<script>document.documentElement.dataset.macTitlebar="true"</script>${markup.replace(/<div class="brand-title".*?<\/h1><\/div>/s, "")}`
        + `<div class="mac-titlebar"><div id="mac-titlebar-counts"></div></div><script>document.getElementById("mac-titlebar-counts").append(document.querySelector(".session-status-counts"))</script>`;
      const m = await measureHeaderMarkupWhenReady<{ closed: string[]; open: string[] }>(markup, width, `
        const head=document.querySelector('.workspace-head');
        const shown=selector=>{const el=head.querySelector(selector);if(!el)return 'absent';const r=el.getBoundingClientRect();return r.width>0&&r.height>0?'shown':'hidden';};
        const snapshot=()=>[head.dataset.headerCompact,shown('.brand-title'),shown('.header-usage'),shown('.session-list-pagination')];
        {${fixture.compact}}
        const closed=snapshot();
        const picker=document.querySelector('.session-list-page-picker'),menu=document.createElement('div');
        menu.className='session-list-page-menu';menu.setAttribute('role','menu');
        menu.innerHTML=${JSON.stringify(menuMarkup3)};
        picker.append(menu);
        {${fixture.compact}}
        const result={closed,open:snapshot()};
      `, "");
      const label = `${mac ? "macOS" : "web"} ${width}px`;
      assert.equal(m.closed[3], "shown", `${label}: the pager is in the row`);
      assert.deepEqual(m.open, m.closed, `${label}: [stage, logo, quotas, pager] stay the same with the menu open`);
    }
  } finally { await closeHeaderMeasurementPage(); await fixture.close(); }
});

test("a hidden page rail leaves the workspace bounds unchanged", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const harness = createUiSsrHarness();
  try {
    const { SessionPageRailFrame } = await harness.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
    for (const [width, layout] of [[1100, "desktop mode-2"], [390, "mobile"]] as const) {
      const children = createElement("ol", { className: `session-workspace ${layout} slots-2` },
        createElement("li", null, "one"), createElement("li", null, "two"));
      const frame = renderComponent(SessionPageRailFrame, { rail: null, children });
      const markup = `<main class="dash workspace-shell">${frame}</main>`;
      const bounds = await measureHeaderMarkupWhenReady<{ hidden: DOMRect; bare: DOMRect }>(markup, width, `
        const workspace = document.querySelector(".session-workspace");
        const hidden = workspace.getBoundingClientRect();
        document.querySelector("main").replaceChildren(workspace);
        const result = { hidden, bare: workspace.getBoundingClientRect() };
      `, "");
      assert.deepEqual(bounds.hidden, bounds.bare, `${width}px: hiding the rail preserves workspace bounds`);
    }
  } finally {
    await harness.close();
    await closeHeaderMeasurementPage();
  }
});

// #1010: the optional rail sits left of the workspace, keeps its width and truncates titles.
test("the page rail sits left of the workspace without overflowing the page", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const railMarkup = await pageIndexMarkup("rail", 12);
  try {
    for (const width of [1920, 1100]) {
      const markup = `<main class="dash workspace-shell"><div class="session-page-rail-frame"><nav class="session-page-rail" aria-label="Session pages">${railMarkup}</nav>`
        + `<ol class="session-workspace desktop mode-2 slots-2"><li>one</li><li>two</li></ol></div></main>`;
      const m = await measureHeaderMarkupWhenReady<{ railRight: number; workspaceLeft: number; workspaceRight: number; overflow: number; railScrolls: boolean; titlesClipped: number; frameBottom: number; viewportHeight: number; currentBg: string; altBg: string; leftInset: number }>(markup, width, `
        const rail=document.querySelector('.session-page-rail').getBoundingClientRect(),space=document.querySelector('.session-workspace').getBoundingClientRect();
        const result={leftInset:Math.max(...[...document.querySelectorAll('.session-page-index-group')].flatMap(g=>[g.querySelector('.session-page-index-page'),g.querySelector('.session-activity-fixed')].map(el=>el.getBoundingClientRect().left-g.getBoundingClientRect().left))),railRight:rail.right,workspaceLeft:space.left,workspaceRight:space.right,overflow:document.documentElement.scrollWidth-innerWidth,
          railScrolls:document.querySelector('.session-page-rail').scrollHeight>document.querySelector('.session-page-rail').clientHeight,
          titlesClipped:[...document.querySelectorAll('.session-page-index-title')].filter(title=>title.scrollWidth>title.clientWidth).length,
          currentBg:getComputedStyle(document.querySelector('.session-page-rail .is-current.is-alt')).backgroundColor,altBg:getComputedStyle([...document.querySelectorAll('.session-page-rail .is-alt:not(.is-current)')][0]).backgroundColor,
          frameBottom:document.querySelector('.session-page-rail-frame').getBoundingClientRect().bottom,viewportHeight:innerHeight};
      `, "");
      assert.ok(m.leftInset <= 32, `${width}px: rail headings and activity indicators start at the group's left edge (inset ${m.leftInset}px)`);
      assert.notEqual(m.altBg, "rgba(0, 0, 0, 0)", `${width}px: alternate rail groups are tinted`);
      assert.equal(m.currentBg, m.altBg, `${width}px: selection leaves the alternate group tint intact`);
      assert.ok(m.railRight <= m.workspaceLeft, `${width}px: the rail does not overlap the workspace`);
      assert.ok(m.workspaceRight <= width, `${width}px: the workspace stays inside the viewport`);
      assert.equal(m.overflow, 0, `${width}px: no horizontal page overflow`);
      assert.ok(m.railScrolls, `${width}px: a long page list scrolls inside the rail`);
      assert.ok(m.frameBottom <= m.viewportHeight, `${width}px: the rail frame stays inside the viewport height`);
      assert.equal(m.titlesClipped, 12, `${width}px: only the long titles are truncated (${m.titlesClipped})`);
    }
  } finally { await closeHeaderMeasurementPage(); }
});

// #1027: a row shows harness, role, repo and title on one line; the title stays visible even at the minimum rail width.
test("page rail rows keep harness, role, repo and title on one line at the default and minimum rail width", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const harness = createUiSsrHarness();
  let railMarkup: string;
  try {
    const { SessionPageIndex } = await harness.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
    const title = "A very long session title that keeps going well past any sensible rail width";
    const pages = [{ page: 1, sessions: [{ key: "fixture:0", agent: "codex", label: title, repo: "a-very-long-repository-name", session: { id: "fixture:0", machine: "fixture-host", agent: "codex", title, role: "domain-coordinator" } }] }];
    railMarkup = renderComponent(SessionPageIndex, { pages, currentPage: 1, variant: "rail", machineColors: {}, onSelect() {} });
  } finally { await harness.close(); }
  try {
    for (const [width, style] of [[1920, ""], [1280, ` style="width:128px"`]] as const) {
      const markup = `<main class="dash workspace-shell"><div class="session-page-rail-frame"><nav class="session-page-rail" aria-label="Session pages"${style}>${railMarkup}</nav>`
        + `<ol class="session-workspace desktop mode-2 slots-2"><li>one</li></ol></div></main>`;
      const m = await measureHeaderMarkupWhenReady<{ oneLine: boolean; titleWidth: number; titleInside: boolean; repoTruncated: boolean; railOverflow: number; pageOverflow: number }>(markup, width, `
        const rail=document.querySelector('.session-page-rail'),row=document.querySelector('.session-page-index-session');
        const rowBox=row.getBoundingClientRect();
        const titleBox=row.querySelector('.session-page-index-title').getBoundingClientRect();
        const repoLine=row.querySelector('.repo-badge-line');
        const result={oneLine:[...row.children].every(child=>{if(!child.getClientRects().length)return true;const box=child.getBoundingClientRect();return box.top>=rowBox.top-1&&box.bottom<=rowBox.bottom+1;})&&rowBox.height<=34,
          titleWidth:titleBox.width,titleInside:titleBox.right<=rowBox.right+1,
          repoTruncated:rail.clientWidth===128?!repoLine.getClientRects().length&&row.dataset.tooltip.includes("a-very-long-repository-name"):repoLine.scrollWidth>repoLine.clientWidth,
          railOverflow:rail.scrollWidth-rail.clientWidth,pageOverflow:document.documentElement.scrollWidth-innerWidth};
      `, "");
      const label = width === 1920 ? "default rail width" : "128px rail width";
      assert.ok(m.oneLine, `${label}: the session row stays on one line`);
      assert.ok(m.titleWidth >= 16, `${label}: the title stays visible (${m.titleWidth}px)`);
      assert.ok(m.titleInside, `${label}: the title stays inside the row`);
      assert.ok(m.repoTruncated, `${label}: the long repo label truncates or moves to the narrow row tooltip`);
      assert.ok(m.railOverflow <= 0 && m.pageOverflow <= 0, `${label}: nothing overflows horizontally (rail ${m.railOverflow}px, page ${m.pageOverflow}px)`);
    }
  } finally { await closeHeaderMeasurementPage(); }
});

// #1027 review F1: badges and title must not shrink proportionally. A short title keeps
// its minimum visible width at both rail widths; the role chip and repo badge give way.
test("page rail rows keep a short title visible while role and repo give way at both rail widths", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const harness = createUiSsrHarness();
  let railMarkup: string;
  try {
    const { SessionPageIndex } = await harness.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
    // Exercise the minimum even when the title glyphs occupy less than 1rem.
    const title = "Hi";
    const pages = [{ page: 1, sessions: [{ key: "fixture:0", agent: "codex", label: title, repo: "a-very-long-repository-name", session: { id: "fixture:0", machine: "fixture-host", agent: "codex", title, role: "domain-coordinator" } }] }];
    railMarkup = renderComponent(SessionPageIndex, { pages, currentPage: 1, variant: "rail", machineColors: {}, onSelect() {} });
  } finally { await harness.close(); }
  try {
    for (const [width, style] of [[1920, ""], [1280, ` style="width:128px"`]] as const) {
      const markup = `<main class="dash workspace-shell"><div class="session-page-rail-frame"><nav class="session-page-rail" aria-label="Session pages"${style}>${railMarkup}</nav>`
        + `<ol class="session-workspace desktop mode-2 slots-2"><li>one</li></ol></div></main>`;
      const m = await measureHeaderMarkupWhenReady<{ oneLine: boolean; titleWidth: number; titleFull: boolean; roleTruncated: boolean; repoTruncated: boolean; railOverflow: number; pageOverflow: number }>(markup, width, `
        const rail=document.querySelector('.session-page-rail'),row=document.querySelector('.session-page-index-session');
        const rowBox=row.getBoundingClientRect();
        const title=row.querySelector('.session-page-index-title'),titleBox=title.getBoundingClientRect();
        const role=row.querySelector('.session-role-chip'),repoLine=row.querySelector('.repo-badge-line');
        const result={oneLine:[...row.children].every(child=>{if(!child.getClientRects().length)return true;const box=child.getBoundingClientRect();return box.top>=rowBox.top-1&&box.bottom<=rowBox.bottom+1;})&&rowBox.height<=34,
          titleWidth:titleBox.width,titleFull:title.scrollWidth<=title.clientWidth,
          roleTruncated:rail.clientWidth===128?!role.getClientRects().length&&row.dataset.tooltip.includes("domain-coordinator"):role.scrollWidth>role.clientWidth,repoTruncated:rail.clientWidth===128?!repoLine.getClientRects().length&&row.dataset.tooltip.includes("a-very-long-repository-name"):repoLine.scrollWidth>repoLine.clientWidth,
          railOverflow:rail.scrollWidth-rail.clientWidth,pageOverflow:document.documentElement.scrollWidth-innerWidth};
      `, "");
      const label = width === 1920 ? "default rail width" : "128px rail width";
      assert.ok(m.titleWidth >= 16, `${label}: a short title keeps its minimum visible width (${m.titleWidth}px)`);
      assert.ok(m.titleFull, `${label}: a short title is not squeezed into truncation`);
      assert.ok(m.roleTruncated, `${label}: the role chip gives way before the title`);
      assert.ok(m.repoTruncated, `${label}: the repo badge gives way before the title`);
      assert.ok(m.oneLine, `${label}: the session row stays on one line`);
      assert.ok(m.railOverflow <= 0 && m.pageOverflow <= 0, `${label}: nothing overflows horizontally (rail ${m.railOverflow}px, page ${m.pageOverflow}px)`);
    }
  } finally { await closeHeaderMeasurementPage(); }
});

test("page cards separate the header and rows inside one target in both the rail and picker", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  try {
    for (const variant of ["rail", "menu"] as const) {
      const container = variant === "rail" ? "session-page-rail" : "session-list-page-menu";
      const markup = `<div class="${container}">${await pageIndexMarkup(variant, 4)}</div>`;
      const m = await measureHeaderMarkupWhenReady<{ headerGap: number; rowGap: number; cardGap: number; headerTint: string; currentTint: string; currentShadow: string; sameGroupTint: boolean; currentColor: string; color: string }>(markup, 1280, `
        const [card,current]=document.querySelectorAll('div.session-page-index-group');
        const header=card.querySelector('.session-page-index-page');
        const selected=getComputedStyle(current.querySelector(".session-page-index-page"));
        const [first,last]=card.querySelectorAll('.session-page-index-session');
        const gap=(a,b)=>b.getBoundingClientRect().top-a.getBoundingClientRect().bottom;
        const result={headerGap:gap(header,first),rowGap:card.querySelector('.session-page-index-chips')?last.getBoundingClientRect().left-first.getBoundingClientRect().right:gap(first,last),cardGap:gap(card,current),
          headerTint:getComputedStyle(header).backgroundColor,color:getComputedStyle(header).color,
          sameGroupTint:getComputedStyle(current).backgroundColor===getComputedStyle(current.parentElement.children[3]).backgroundColor,
          currentColor:selected.color,currentTint:selected.backgroundColor,currentShadow:selected.boxShadow};
      `, "");
      assert.ok(m.headerGap > 0, `${variant}: space below the header`);
      assert.ok(m.rowGap > 0, `${variant}: space between sessions`);
      assert.ok(m.cardGap >= m.rowGap, `${variant}: cards are at least as far apart as rows`);
      assert.notEqual(m.headerTint, "rgba(0, 0, 0, 0)", `${variant}: tinted header`);
      assert.ok(m.sameGroupTint, `${variant}: only the header marks selection`);
      assert.notEqual(m.currentTint, m.headerTint, `${variant}: selection tints the header`);
      assert.match(m.currentShadow, /inset/, `${variant}: selection marks the inside edge`);
      assert.notEqual(m.currentColor, m.color, `${variant}: current header has an accent`);
    }
  } finally { await closeHeaderMeasurementPage(); }
});

test("page menu shares rail status colours and sizes each column across pages", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const harness = createUiSsrHarness();
  t.after(() => harness.close());
  const { SessionPageIndex } = await harness.loadModule<typeof import("../src/SessionPageIndex.tsx")>("/src/SessionPageIndex.tsx");
  const at = new Date(Date.now() - 125 * 60_000).toISOString();
  const started = new Date(Date.now() - 30_000).toISOString();
  const pages = [
    ["Draft", "Layout", "Review"],
    ["Prepare the monthly progress summary", "Build", "Publish"],
    ["Notes", "Check the navigation and keyboard shortcuts"],
  ].map((titles, index) => ({
    page: index + 1,
    sessions: titles.map((label, slot) => {
      const key = `sample-${index}-${slot}`;
      const session = makeSession({ id: key, title: label, turn_state: index === 2 ? undefined : {
        schema_version: "agent-session.turn-state.v1", phase: slot === 1 ? "working" : "waiting",
        phase_changed_at: slot === 1 ? started : at, revision: 1,
        current_turn: slot === 1 ? { started_at: started } : undefined,
        source: { kind: "provider_hook", provider: "codex", confidence: "authoritative" },
        last_turn: slot === 0 ? { completed_at: at, outcome: index ? "failed" : "completed" } : undefined,
      } });
      return { key, label, session, agent: session.agent, repo: "sample" };
    }),
  }));
  const render = (variant: "menu" | "rail") => renderComponent(SessionPageIndex, { pages, variant, currentPage: 2, machineColors: {}, onSelect() {} });
  const page = await launchPage();
  t.after(() => page.close());
  await page.setViewport(1280, 300, 1);
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const html = `<!doctype html><meta charset="utf-8"><style>${css}</style>
    <nav class="session-page-rail">${render("rail")}</nav>
    <div class="session-list-page-menu" style="top:8px;left:240px">${render("menu")}</div>`;
  await page.evaluate(`document.open();document.write(${JSON.stringify(html)});document.close();`);
  const result = await page.evaluate<{ rail: string[][]; menu: string[][]; columns: number[][] }>(`(() => {
    const statuses = root => [...document.querySelectorAll(root + ' .session-activity-fixed')].map(item =>
      [item.className, item.textContent, getComputedStyle(item.querySelector('.card-status-icon')).color,
        getComputedStyle(item.querySelector('.session-activity-text')).color]);
    const columns = [...document.querySelectorAll('.session-page-index-chips')].map(strip =>
      [...strip.querySelectorAll('.session-page-index-session')].map(chip => chip.getBoundingClientRect().left));
    return { rail: statuses('.session-page-rail'), menu: statuses('.session-list-page-menu'), columns };
  })()`);
  for (const state of ["completed", "working", "waiting", "blocked", "unknown"]) {
    assert.ok(result.rail.some(([classes]) => classes.includes("card-state-" + state)), state);
  }
  assert.deepEqual(result.menu, result.rail, "assertion failed: menu and rail must show the same activity colours and elapsed time");
  assert.equal(result.columns[0].length, 3);
  assert.equal(result.columns[0][2], result.columns[0][0], "the third session wraps under the first");
  assert.deepEqual(result.columns[1], result.columns[0]);
  assert.deepEqual(result.columns[2], result.columns[0].slice(0, 2));
});
