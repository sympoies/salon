import { strict as assert } from "node:assert";
import { test } from "node:test";
import { hasHeadlessChrome, measureUiMarkup } from "./support/browserLayout.ts";
import { headerFixture, headerMeasure } from "./support/headerFixture.ts";

// #957: the pager arrows stay at every stage; the layout group collapses to its icon first,
// then Usage compacts, keeps one window per account at stage 3 (#1279) and, from stage 4, moves into More.
test("explicit compaction preserves layout access and the pager arrows, then shortens quota", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const fixture = await headerFixture();
  try {
    for (const stage of [0,1,2,3,4,5,6]) await t.test(`stage ${stage}`, () => {
      const m = measureUiMarkup<Record<string, number | boolean>>(fixture.markup(3008), 3008,
        `document.querySelector('.workspace-head').dataset.headerCompact='${stage}';` + headerMeasure);
      assert.equal(m.inline, stage === 0 ? 6 : 0); assert.equal(m.picker, stage > 0);
      assert.equal(m.usageText, stage < 2 ? 4 : 0); assert.equal(m.arrows, 2);
      assert.equal(m.counts, 4); assert.ok(m.chip && m.newVisible);
      assert.equal(m.usage, stage < 4);
      assert.equal(m.usageWindows, stage < 3 ? 4 : stage === 3 ? 2 : 0);
    });
  } finally { await fixture.close(); }
});
