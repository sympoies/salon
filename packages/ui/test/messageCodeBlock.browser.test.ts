import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { hasHeadlessChrome, measureUiMarkup } from "./support/browserLayout.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

interface Measured {
  readonly overflowing: boolean;
  readonly preHeight: number;
  readonly lineHeight: number;
  readonly bubbleScroll: number;
  readonly bubbleClient: number;
}

// Synthetic command: 100 characters on one line, with a space-free tail that cannot break at a word.
const command = `! ${"cmd --flag value ".repeat(3)}/${"segment/".repeat(5)}tail-without-spaces-${"x".repeat(5)}`.slice(0, 100);

test("a long command in a message code block wraps inside the bubble at phone width", async (t) => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  assert.equal(command.length, 100);
  const ssr = createUiSsrHarness();
  try {
    const { MessageMarkdown } = await ssr.loadModule<typeof import("../src/MessageMarkdown.tsx")>("/src/MessageMarkdown.tsx");
    const markup = renderToStaticMarkup(createElement(MessageMarkdown, { text: `\`\`\`\n${command}\n\`\`\`` }));
    const measured = measureUiMarkup<Measured>(`<div id="bubble" style="padding:8px 12px">${markup}</div>`, 360, `
      const pre=document.querySelector('.message-markdown pre'),bubble=document.querySelector('#bubble');
      const result={overflowing:pre.scrollWidth>pre.clientWidth,preHeight:pre.getBoundingClientRect().height,
        lineHeight:parseFloat(getComputedStyle(pre).lineHeight)||20,bubbleScroll:bubble.scrollWidth,bubbleClient:bubble.clientWidth};`, false, 800, [], false);
    assert.equal(measured.overflowing, false, "the block does not scroll horizontally");
    assert.ok(measured.bubbleScroll <= measured.bubbleClient, "the block stays inside the bubble");
    assert.ok(measured.preHeight > measured.lineHeight * 2, "the command wraps onto several lines");
  } finally { await ssr.close(); }
});
