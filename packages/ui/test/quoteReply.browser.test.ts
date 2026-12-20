import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

// Quote visibility rules: the button shows on assistant answer rows only in a
// view that passes onQuote (a view with an editable composer), never on user,
// notice or other rows, and follows the Settings choices like the other buttons.
const source = "# Plan\n\nWater **early**.";
const fixture = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { HistoryConversationView } from "/src/HistoryConversation.tsx";
  import { MessageButtonsSettings } from "/src/MessageButtonsSettings.tsx";
  import { saveMessageButtons } from "/src/messageButtonsPreference.ts";
  import "/src/styles.css";
  window.saveMessageButtons = saveMessageButtons;
  window.quotes = [];
  const messages = [
    {id:"question",role:"user",text:"Plan?"},
    {id:"plan",role:"assistant",text:${JSON.stringify(source)},timestamp:"2026-07-06T14:32:00"},
    {id:"note",role:"notice",row_class:"notice",text:"Background task finished."},
  ];
  const view = onQuote => <HistoryConversationView conversation={{
    session:{machine:"fixture",id:"sample",provider:"codex"},messages,latestMessagePaging:true,
    loading:false,viewportRef:{current:null}}} onJumpToLatest={()=>{}} onQuote={onQuote} />;
  createRoot(document.querySelector("#root")).render(<>
    <div className="modal"><section className="settings-section"><MessageButtonsSettings /></section></div>
    <div id="plain-view">{view(undefined)}</div>
    <div id="quote-view">{view(quote => { window.quotes.push(quote); })}</div>
  </>);
`;

test("Quote shows on assistant answers only in a view with a composer and follows the Settings choices", async t => {
  const directory = mkdtempSync(join(tmpdir(), "salon-quote-reply-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bundle = await build({
    root: new URL("..", import.meta.url).pathname,
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "quote-reply-fixture",
      resolveId(id) { if (id === "quote-reply-fixture" || id.endsWith("/quote-reply-fixture")) return "\0quote-reply-fixture.jsx"; },
      load(id) { if (id === "\0quote-reply-fixture.jsx") return fixture; },
    }],
    build: { write: false, lib: { entry: "quote-reply-fixture", formats: ["iife"], name: "QuoteReplyFixture" } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset").map(item => String(item.source)).join("\n");
  const file = join(directory, "fixture.html");
  writeFileSync(file, `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${css} #root { padding: 16px; height: 100vh }</style>
    <div id="root"></div><script type="module">${code.replaceAll("</script", "<\\/script")}</script>`);

  const page = await launchPage();
  t.after(() => page.close());
  await page.addInitScript("window.addEventListener('error', event => { window.fixtureError = event.message; });");
  await page.setViewport(1280, 800, 1);
  const wait = (expression: string) => page.evaluate(`(async () => {
    const deadline = performance.now() + 5000;
    while (!(${expression})) {
      if (window.fixtureError) throw Error(window.fixtureError);
      if (performance.now() >= deadline) throw Error(${JSON.stringify(expression)});
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  })()`);
  const labels = (view: string) => page.evaluate<string[]>(
    `[...document.querySelectorAll('${view} [data-history-message-id=plan] .message-actions > *')].map(item => item.innerText)`);
  const rows = (view: string, id: string) => page.evaluate(
    `document.querySelectorAll('${view} [data-history-message-id=${id}] .message-actions').length`);
  const click = async (selector: string) => {
    // The fixture stacks several views in one page, so the target can start
    // below the fold; a real mouse click needs it inside the viewport first.
    const { x, y } = await page.evaluate<{x:number;y:number}>(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      element.scrollIntoView({ block: "center" });
      const box = element.getBoundingClientRect();
      return {x:box.left+box.width/2,y:box.top+box.height/2};
    })()`);
    await page.click(x, y);
  };
  await page.navigate(pathToFileURL(file).href);
  await page.evaluate("localStorage.clear()");
  await page.navigate(pathToFileURL(file).href);
  await wait("document.querySelector('#quote-view [data-history-message-id=plan]') && document.querySelector('#plain-view [data-history-message-id=plan]')");

  // A fresh profile defaults to Show on demand: no rows anywhere until asked for.
  assert.equal(await page.evaluate("document.querySelectorAll('[data-history-message-id] .message-actions').length"), 0);
  // The Settings editor lists Quote like every other button.
  assert.ok(await page.evaluate("document.querySelector('.modal').innerText.includes('Quote')"));

  await page.evaluate(`saveMessageButtons({enabled:true, mode:"always", order:["copy","copy-plain","quote","read-aloud"], hidden:["read-aloud"]})`);
  await wait("document.querySelector('#quote-view [data-history-message-id=plan] .message-actions')");
  // The composer view shows Quote after the Copy buttons; the History view (no
  // onQuote, like HistoryPanel) shows only the Copy buttons.
  assert.deepEqual(await labels("#quote-view"), ["Copy", "Copy as plain text", "Quote"]);
  assert.deepEqual(await labels("#plain-view"), ["Copy", "Copy as plain text"]);
  // Quote rides the answer bubble only: not on user or notice rows.
  assert.equal(await rows("#quote-view", "question"), 0);
  assert.equal(await rows("#quote-view", "note"), 0);
  assert.equal(await rows("#plain-view", "question"), 0);
  assert.equal(await rows("#plain-view", "note"), 0);

  // The click hands the answer text and its time label to the owner's handler.
  await click("#quote-view [data-message-action=quote]");
  await wait("window.quotes.length === 1");
  assert.deepEqual(await page.evaluate("window.quotes[0]"), { text: source, time: "14:32" });
  // The History view has no Quote to click.
  assert.equal(await page.evaluate("document.querySelector('#plain-view [data-message-action=quote]') === null"), true);

  // Settings hide Quote; the Copy buttons stay.
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"always", order:["copy","copy-plain","quote","read-aloud"], hidden:["read-aloud","quote"]})`);
  await wait("!document.querySelector('#quote-view [data-message-action=quote]')");
  assert.deepEqual(await labels("#quote-view"), ["Copy", "Copy as plain text"]);
  // The master toggle hides the whole row.
  await page.evaluate(`saveMessageButtons({enabled:false, mode:"always", order:["copy","copy-plain","quote","read-aloud"], hidden:[]})`);
  await wait("!document.querySelector('[data-history-message-id] .message-actions')");
});