import { strict as assert } from "node:assert";
import { test } from "node:test";
import { hasHeadlessChrome, measureUiMarkup } from "./support/browserLayout.ts";

test("mailbox sender truncates before other row details at 390px", { skip: !hasHeadlessChrome() }, () => {
  const markup = `<div class="session-notice mailbox-event"><details class="mailbox-event-disclosure"><summary><span class="session-notice-label">Mailbox</span><span class="mailbox-event-from">A very long sender title that must be truncated</span><span class="mailbox-event-category is-blocker">blocker</span><span class="mailbox-event-state">✓</span><time>12:34</time></summary></details></div>`;
  const result = measureUiMarkup<{ oneLine: boolean; truncated: boolean; within: boolean }>(markup, 390, `
    const summary = document.querySelector('summary'); const sender = document.querySelector('.mailbox-event-from');
    const children = [...summary.children];
    const result = { oneLine: children.every(el => Math.abs(el.getBoundingClientRect().top - children[0].getBoundingClientRect().top) < 5),
      truncated: sender.scrollWidth > sender.clientWidth, within: summary.scrollWidth <= summary.clientWidth };`);
  assert.deepEqual({ oneLine: result.oneLine, truncated: result.truncated, within: result.within }, { oneLine: true, truncated: true, within: true });
});


test("mailbox preview yields space to identity and time on phone and desktop", { skip: !hasHeadlessChrome() }, () => {
  const markup = `<div class="session-notice mailbox-event"><details class="mailbox-event-disclosure"><summary><span class="session-notice-label">Mailbox</span><span class="mailbox-event-from">lead · alpha</span><span class="mailbox-event-preview">A long message preview that should shrink before the sender identity and must not push the time out of the row ${"more words ".repeat(30)}</span><span class="mailbox-event-category">handoff</span><span class="mailbox-event-state">✓</span><time>12:34</time></summary></details></div>`;
  for (const width of [320, 390, 1280]) {
    const result = measureUiMarkup<{ oneLine: boolean; truncated: boolean; timeWithin: boolean; identityVisible: boolean; overflow: boolean }>(markup, width, `
      const summary=document.querySelector('summary'), sender=document.querySelector('.mailbox-event-from'), preview=document.querySelector('.mailbox-event-preview'), time=document.querySelector('time');
      const sr=summary.getBoundingClientRect(), pr=preview.getBoundingClientRect(), tr=time.getBoundingClientRect();
      const result={oneLine:[...summary.children].every(el=>Math.abs(el.getBoundingClientRect().top-tr.top)<5),truncated:preview.scrollWidth>preview.clientWidth,
        timeWithin:tr.right<=sr.right+1,identityVisible:sender.scrollWidth<=sender.clientWidth+1,overflow:summary.scrollWidth>summary.clientWidth+1};`);
    assert.deepEqual({ oneLine: result.oneLine, truncated: result.truncated, timeWithin: result.timeWithin, identityVisible: result.identityVisible, overflow: result.overflow },
      { oneLine: true, truncated: true, timeWithin: true, identityVisible: true, overflow: false }, `${width}px`);
  }
});
