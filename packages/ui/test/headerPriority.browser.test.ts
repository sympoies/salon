import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { hasHeadlessChrome, noticeFixtureFontScript } from "./support/browserLayout.ts";
import { closeHeaderMeasurementPage, headerFixture, measureHeaderMarkupWhenReady } from "./support/headerFixture.ts";

after(() => closeHeaderMeasurementPage());

// #957: the top bar degrades in one documented order (see the priority comment
// above the desktop row in styles.css). Kept longest: pager, New and More; then
// status counts; then the filter field; then Usage, which keeps one window per account first; the brand shows its mark only.
// The layout picker collapses to its menu before anything else.
const desktopTier = noticeFixtureFontScript + 'document.documentElement.dataset.phoneTier="false";document.documentElement.dataset.phoneHeader="false";';
const macTier = noticeFixtureFontScript + 'document.documentElement.dataset.phoneTier="true";document.documentElement.dataset.phoneHeader="true";document.documentElement.dataset.macTitlebar="true";';

interface Row {
  readonly stage: number;
  readonly picker: boolean;
  readonly brandText: boolean;
  readonly usageDetail: boolean;
  readonly fiveHour: boolean;
  readonly usage: boolean;
  readonly usageWindows: string[];
  readonly filterFull: boolean;
  readonly countsFull: boolean;
  readonly always: string[];
  readonly overlap: boolean;
  readonly overflow: number;
}
const measureRow = `
  const header=document.querySelector('.workspace-head');
  const visible=e=>!!e&&e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0;
  const shown=s=>[...header.querySelectorAll(s)].some(visible);
  const count=header.querySelector('.session-status-count');
  const always=[['.session-list-page-button','arrows',2],['.session-list-page-label','page',1],['.dashboard-new-session','new',1],['.header-menu-trigger','more',1],['.session-filter-search-open','filter',1],['.layout-picker-inline button,.layout-picker-trigger','layout',1]]
    .filter(([s,,n])=>[...header.querySelectorAll(s)].filter(visible).length<n).map(([,name])=>name);
  const controls=[...header.querySelectorAll('.brand-title,.session-status-count,.session-list-pagination,.session-filter-searchbar,.header-usage,.layout-picker,.header-menu-trigger,.dashboard-new-session')].filter(visible).map(e=>e.getBoundingClientRect());
  const result={stage:Number(header.dataset.headerCompact),picker:shown('.layout-picker-inline button'),
    brandText:visible(header.querySelector('.brand-title h1'))&&header.querySelector('.brand-title h1').getBoundingClientRect().width>1,
    usageDetail:shown('.hu-reset'),fiveHour:shown('.hu-win[data-window-key="5h"]'),usage:shown('.header-usage'),usageWindows:[...header.querySelectorAll('.hu-win')].filter(visible).map(e=>e.dataset.windowKey),filterFull:shown('.session-filter-placeholder')||[...header.querySelectorAll('.session-filter-chip-label')].some(visible)&&[...header.querySelectorAll('.session-filter-chip-label')].every(l=>l.scrollWidth<=l.clientWidth+1),
    countsFull:!!count&&visible(count)&&parseFloat(getComputedStyle(count).paddingLeft)>0,always,
    overlap:controls.some((a,i)=>controls.some((b,j)=>i<j&&Math.min(a.right,b.right)-Math.max(a.left,b.left)>1)),
    overflow:document.documentElement.scrollWidth-innerWidth};
`;

/** The widest width at which a feature is already degraded (0 when it never is). */
function offWidth(rows: ReadonlyArray<readonly [number, Row]>, key: keyof Row): number {
  return rows.find(([, row]) => !row[key])?.[0] ?? 0;
}

for (const [label, tier, from, to, chips] of [
  ["desktop row, empty filter", desktopTier, 1728, 768, false],
  ["desktop row, one filter", desktopTier, 1728, 768, true],
  ["narrow macOS row", macTier, 760, 392, false],
] as const) {
  test(`the top bar degrades in the documented order: ${label}`, async t => {
    if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
    const fixture = await headerFixture();
    try {
      const rows: Array<readonly [number, Row]> = [];
      for (let width = from; width >= to; width -= 8) {
        rows.push([width, await measureHeaderMarkupWhenReady<Row>(fixture.markup(width, false, false, chips), width, measureRow, tier)]);
      }
      for (const [width, row] of rows) {
        const detail = `${width}px ${JSON.stringify(row)}`;
        assert.deepEqual(row.always, [], `pager, New, More, the filter trigger and the layout picker stay reachable: ${detail}`);
        assert.equal(row.overlap, false, `controls never overlap: ${detail}`);
        assert.ok(row.overflow <= 1, `no horizontal overflow: ${detail}`);
      }
      // Each feature degrades once and stays degraded as the width shrinks.
      for (const key of ["picker", "brandText", "usageDetail", "fiveHour", "usage", "filterFull", "countsFull"] as const) {
        const off = offWidth(rows, key);
        assert.ok(rows.every(([width, row]) => width > off || !row[key]), `${key} stays degraded below ${off}px`);
      }
      const order = (["picker", "usageDetail", "fiveHour", "usage", "filterFull", "countsFull"] as const).map(key => [key, offWidth(rows, key)] as const);
      const detail = JSON.stringify(order);
      for (let i = 1; i < order.length; i++) {
        assert.ok(order[i - 1]![1] >= order[i]![1], `${order[i - 1]![0]} degrades before ${order[i]![0]}: ${detail}`);
      }
      // #1279: where both windows no longer fit, the desktop strip first keeps the weekly one per
      // account. The narrow macOS row starts below the width where Usage left the row.
      if (tier === desktopTier) {
        const weeklyOnly = rows.filter(([, row]) => row.usage && !row.fiveHour);
        assert.ok(weeklyOnly.length > 0, `the strip keeps one window before it leaves the row: ${detail}`);
        for (const [width, row] of weeklyOnly) assert.deepEqual(row.usageWindows, ["weekly", "weekly"], `each account keeps weekly at ${width}px`);
        assert.ok(offWidth(rows, "usage") > 0, `Usage still leaves the row at a narrower width: ${detail}`);
      }
      assert.ok(offWidth(rows, "brandText") >= offWidth(rows, "usageDetail"), `the brand shows its mark only before Usage compacts: ${detail}`);
    } finally { await fixture.close(); }
  });
}

interface FilterSize {
  readonly row: number;
  readonly bar: number;
  readonly open: number;
  readonly panel: number;
  readonly placeholderClipped: boolean;
  readonly chips: number;
  readonly truncated: number;
  readonly ellipsis: boolean;
  readonly barOverflow: boolean;
}
const measureFilter = `
  const header=document.querySelector('.workspace-head');
  const row=header.querySelector('.session-filter-trigger-row'),bar=header.querySelector('.session-filter-searchbar'),open=header.querySelector('.session-filter-search-open');
  const ph=header.querySelector('.session-filter-placeholder');
  const probe=document.createElement('div');probe.style.width='var(--session-filter-panel-width)';document.body.append(probe);
  const labels=[...header.querySelectorAll('.session-filter-chip-label')];
  const result={row:row.getBoundingClientRect().width,bar:bar.getBoundingClientRect().width,open:open.getBoundingClientRect().width,panel:probe.getBoundingClientRect().width,
    placeholderClipped:!!ph&&ph.scrollWidth>ph.clientWidth+1,chips:labels.length,truncated:labels.filter(l=>l.scrollWidth>l.clientWidth+1).length,
    ellipsis:labels.every(l=>getComputedStyle(l).textOverflow==='ellipsis'),barOverflow:bar.scrollWidth>bar.clientWidth+1};
`;

test("the filter field sizes to its content up to the panel width", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const fixture = await headerFixture();
  try {
    for (const width of [1728, 1512]) {
      const sizes: FilterSize[] = [];
      for (const chips of [false, true, "many"] as const) sizes.push(await measureHeaderMarkupWhenReady<FilterSize>(fixture.markup(width, false, false, chips), width, measureFilter, desktopTier));
      const [empty, one, many] = sizes;
      const detail = JSON.stringify({ width, empty, one, many });
      assert.equal(empty!.placeholderClipped, false, `the placeholder is not clipped: ${detail}`);
      assert.ok(empty!.bar <= empty!.open + 20, `with no filter the field is about the placeholder, icon and padding: ${detail}`);
      assert.equal(one!.chips, 1, `one filter chip: ${detail}`);
      assert.equal(one!.truncated, 0, `one filter shows in full: ${detail}`);
      assert.ok(one!.bar > empty!.bar && one!.row < one!.panel - 1, `one filter grows the field below its maximum: ${detail}`);
      assert.ok(many!.chips >= 3, `several filter chips: ${detail}`);
      assert.ok(Math.abs(many!.row - many!.panel) <= 1, `many filters grow the field to the panel width: ${detail}`);
      assert.ok(many!.truncated > 0 && many!.ellipsis, `beyond the maximum, chips truncate with an ellipsis: ${detail}`);
      assert.equal(many!.barOverflow, false, `chips stay inside the field: ${detail}`);
    }
  } finally { await fixture.close(); }
});

for (const width of [2560, 1440]) {
  test(`desktop offline notice uses free space beside one filter at ${width}px`, async t => {
    if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
    const fixture = await headerFixture();
    try {
      const message = "fixture-a: offline";
      const markup = fixture.markup(width, false, false, true, undefined, message);
      const notice = await measureHeaderMarkupWhenReady<{
        width: number; gap: number; text: string; visible: number; required: number; compact: string;
      }>(markup, width, `
        const layer = document.querySelector('.session-filter-trigger-row > .connection-notice-layer');
        const label = layer.querySelector('.connection-notice-message-full');
        const rect = layer.getBoundingClientRect();
        const usage = document.querySelector('.header-usage').getBoundingClientRect();
        const result = {width: rect.width, gap: (usage.width ? usage.left : document.querySelector('.dash-actions').getBoundingClientRect().left) - rect.right,
          text: label.innerText, visible: label.clientWidth, required: label.scrollWidth,
          compact: layer.querySelector('.connection-notice-message-compact').textContent};
      `, desktopTier);
      const detail = JSON.stringify(notice);
      assert.ok(notice.width > 96, `notice grows beyond its minimum: ${detail}`);
      assert.equal(notice.text, message);
      assert.ok(notice.visible >= notice.required, `full offline message fits: ${detail}`);
      assert.equal(notice.compact, "fixture-a", "compact label leaves the warning to the icon");
    } finally { await fixture.close(); }
  });
}
