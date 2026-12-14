import { strict as assert } from "node:assert";
import { test } from "node:test";
import { computeTooltipPosition } from "../src/useAnchoredFloating.ts";

const viewport = { width: 400, height: 800 };
const anchorAt = (over: Partial<{ top: number; bottom: number; left: number; right: number }> = {}) =>
  ({ top: 100, bottom: 130, left: 180, right: 220, ...over });

test("places the tooltip below and centred on the trigger", () => {
  const pos = computeTooltipPosition(anchorAt(), { width: 100, height: 30 }, viewport);
  assert.deepEqual(pos, { top: 136, left: 150, placement: "below" });
});

test("flips above when the space below is smaller than the tooltip", () => {
  const pos = computeTooltipPosition(anchorAt({ top: 760, bottom: 790 }), { width: 100, height: 30 }, viewport);
  assert.equal(pos.placement, "above");
  assert.equal(pos.top, 760 - 6 - 30);
});

test("keeps below when neither side fits but below has more room", () => {
  const pos = computeTooltipPosition(anchorAt({ top: 10, bottom: 40 }), { width: 100, height: 900 }, viewport);
  assert.equal(pos.placement, "below");
});

test("clamps horizontally to the viewport margin", () => {
  assert.equal(computeTooltipPosition(anchorAt({ left: 0, right: 20 }), { width: 200, height: 30 }, viewport).left, 8);
  const right = computeTooltipPosition(anchorAt({ left: 380, right: 400 }), { width: 200, height: 30 }, viewport);
  assert.equal(right.left, 400 - 8 - 200);
  assert.equal(computeTooltipPosition(anchorAt(), { width: 500, height: 30 }, viewport).left, 8);
});

test("clamps vertically inside the viewport", () => {
  for (const anchor of [anchorAt({ top: -50, bottom: -20 }), anchorAt({ top: 900, bottom: 930 }), anchorAt({ top: 2, bottom: 790 })]) {
    const pos = computeTooltipPosition(anchor, { width: 100, height: 40 }, viewport);
    assert.ok(pos.top >= 8, `top ${pos.top} >= 8`);
    assert.ok(pos.top <= 800 - 8 - 40, `top ${pos.top} fits`);
  }
});
