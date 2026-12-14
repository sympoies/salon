import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ComponentType } from "react";
import type { SessionActivityPopoverProps } from "../src/SessionActivityPopover.tsx";
import { hasHeadlessChrome, measureUiMarkup } from "./support/browserLayout.ts";
import { makeSession } from "./support/fixtures.ts";
import { createUiSsrHarness, renderComponent } from "./support/ssr.ts";

// #1061: rows map one-to-one to the title bar count colours; completed keeps its check glyph, not a colour or chip.
test("completed and waiting indicators use the title bar Waiting colour without an outlined chip", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const ssr = createUiSsrHarness();
  try {
    const module = await ssr.loadModule<{ SessionActivityIndicator: ComponentType<Pick<SessionActivityPopoverProps, "session" | "machineReachable" | "activityDeliveryState" | "clockActive">> }>("/src/SessionActivityPopover.tsx");
    const turn = (last_turn?: object) => ({ schema_version: "agent-session.turn-state.v1", phase: "waiting", phase_changed_at: "2026-10-08T06:00:00Z", revision: 1,
      source: { kind: "provider_hook", provider: "claude", confidence: "observed" }, ...(last_turn ? { last_turn } : {}) });
    const indicator = (turn_state: object) => renderComponent(module.SessionActivityIndicator, {
      session: makeSession({ agent: "claude", session_incarnation: "inc-1", turn_state } as never), machineReachable: true, activityDeliveryState: "stream", clockActive: false });
    const markup = `<div id="count"><button class="control-counter session-status-count card-state-waiting" data-status-group="waiting"><span>1</span></button></div>`
      + `<div id="done">${indicator(turn({ outcome: "completed", completed_at: "2026-10-08T05:50:00Z" }))}</div><div id="wait">${indicator(turn())}</div>`;
    const m = measureUiMarkup<Record<string, { color: string; border: string; background: string; paths: number; filled: boolean }>>(markup, 1280, `
      const read = id => { const el = document.querySelector('#' + id + ' .session-activity-trigger, #' + id + ' button'); const s = getComputedStyle(el), icon = el.querySelector('.card-status-icon');
        return { color: icon ? getComputedStyle(icon).color : s.color, border: s.borderTopColor + '/' + s.borderTopWidth, background: s.backgroundColor,
          paths: icon ? icon.querySelectorAll('path').length : 0, filled: icon ? getComputedStyle(icon.querySelector('circle, path')).fill !== 'none' : false }; };
      const result = { count: read('count'), done: read('done'), wait: read('wait') };
    `);
    const count = m.count.color;
    assert.equal(m.done.color, count, "completed uses the Waiting colour");
    assert.equal(m.wait.color, count, "waiting uses the Waiting colour");
    for (const key of ["done", "wait"] as const) {
      assert.match(m[key].border, /^rgba\(0, 0, 0, 0\)|\/0px$/, `${key}: no outlined chip`);
      assert.equal(m[key].background, "rgba(0, 0, 0, 0)", `${key}: no chip background`);
    }
    assert.equal(m.done.paths, 1, "completed keeps the check glyph");
    assert.equal(m.wait.paths, 0, "acknowledged waiting is a ring, not a check");
    assert.ok(!m.wait.filled, "the waiting ring is hollow");
  } finally { await ssr.close(); }
});
