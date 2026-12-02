import { strict as assert } from "node:assert";
import { test } from "node:test";
import { hasHeadlessChrome, measureUiMarkup } from "./support/browserLayout.ts";

test("mailbox sender truncates before other row details at 390px", { skip: !hasHeadlessChrome() }, () => {
  const markup = `<div class="session-notice mailbox-event"><details class="mailbox-event-disclosure"><summary><span class="session-notice-label">Mailbox</span><span class="mailbox-event-from">A very long sender title that must be truncated · machine-a</span><span class="mailbox-event-category is-blocker">blocker</span><span class="mailbox-event-state">✓</span><time>12:34</time></summary></details></div>`;
  const result = measureUiMarkup<{ oneLine: boolean; truncated: boolean; within: boolean }>(markup, 390, `
    const summary = document.querySelector('summary'); const sender = document.querySelector('.mailbox-event-from');
    const children = [...summary.children];
    const result = { oneLine: children.every(el => Math.abs(el.getBoundingClientRect().top - children[0].getBoundingClientRect().top) < 5),
      truncated: sender.scrollWidth > sender.clientWidth, within: summary.scrollWidth <= summary.clientWidth };`);
  assert.deepEqual({ oneLine: result.oneLine, truncated: result.truncated, within: result.within }, { oneLine: true, truncated: true, within: true });
});
