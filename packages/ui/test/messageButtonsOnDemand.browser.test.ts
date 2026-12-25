import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

const fixture = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { HistoryConversationView } from "/src/HistoryConversation.tsx";
  import { ReadAloudProvider } from "/src/ReadAloud.tsx";
  import { saveMessageButtons } from "/src/messageButtonsPreference.ts";
  import "/src/styles.css";
  window.saveMessageButtons = saveMessageButtons;
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } });
  const synthesis = { formats: ["pcm_s16le"], sample_rates: [8000], channels: 1, max_text_length: 1000,
    max_bytes: 480000, max_duration_seconds: 30, voices: [{id:"bright"}], default_voice: "bright" };
  window.requests = [];
  window.fetch = async (path, init) => {
    if (path === "/api/speech/providers") {
      return Response.json({ok:true, data:{providers:[{id:"first", label:"Speech", max_duration_seconds:30, max_bytes:480000, synthesis}]}});
    }
    return new Promise(resolve => { requests.push(code => resolve(code
      ? Response.json({error:{code}}, {status: 503})
      : new Response(new Int16Array(160000), {headers:{"content-type":"audio/pcm; rate=8000; channels=1"}}))); });
  };
  const messages = [
    {id:"first", role:"assistant", text:"Water early, see [the guide](https://example.com/guide).\\n\\n\`\`\`\\nwater --now\\n\`\`\`"},
    {id:"second", role:"assistant", text:"Keep the soil damp.",
      tool_parts:[{kind:"tool_call", id:"edit-item", call_id:"edit", name:"apply_patch", input_summary:"example.txt", status:"ok"}]},
  ];
  window.quotes = [];
  createRoot(document.querySelector("#root")).render(<ReadAloudProvider><HistoryConversationView conversation={{
    session:{machine:"fixture", id:"sample", provider:"codex"}, messages, latestMessagePaging:true,
    loading:false, viewportRef:{current:null}}} onJumpToLatest={()=>{}} onQuote={quote => { quotes.push(quote.text); }} /></ReadAloudProvider>);
`;

async function open(t: { after(fn: () => unknown): void }) {
  const directory = mkdtempSync(join(tmpdir(), "salon-on-demand-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bundle = await build({
    root: new URL("..", import.meta.url).pathname,
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "on-demand-fixture",
      resolveId(id) { if (id.endsWith("on-demand-fixture")) return "\0on-demand-fixture.jsx"; },
      load(id) { if (id === "\0on-demand-fixture.jsx") return fixture; },
    }],
    build: { write: false, lib: { entry: "on-demand-fixture", formats: ["iife"], name: "OnDemandFixture" } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset").map(item => String(item.source)).join("\n");
  const file = join(directory, "fixture.html");
  writeFileSync(file, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${css} #root { padding: 16px; height: 100vh }</style>
    <div id="root"></div><script type="module">${code.replaceAll("</script", "<\\/script")}</script>`);

  const page = await launchPage();
  t.after(() => page.close());
  await page.addInitScript("window.addEventListener('error', event => { window.fixtureError = event.message; });");
  await page.setViewport(1280, 800, 1);
  await page.navigate(pathToFileURL(file).href);
  await page.evaluate("localStorage.clear()");
  await page.navigate(pathToFileURL(file).href);
  const wait = (expression: string) => page.evaluate(`(async () => {
    const deadline = performance.now() + 5000;
    while (!(${expression})) {
      if (window.fixtureError) throw Error(window.fixtureError);
      if (performance.now() >= deadline) throw Error(${JSON.stringify(expression)});
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  })()`);
  const bubble = (id: string) => `document.querySelector('[data-history-message-id=${id}] .history-bubble')`;
  const rows = () => page.evaluate<string[]>("[...document.querySelectorAll('[data-history-message-id] .message-actions')].map(row => row.closest('[data-history-message-id]').dataset.historyMessageId)");
  const settle = () => new Promise(resolve => setTimeout(resolve, 60));
  const pointerdown = (id: string, type: string, target = bubble(id)) =>
    page.evaluate(`${target}.dispatchEvent(new PointerEvent("pointerdown", {pointerType: ${JSON.stringify(type)}, bubbles: true}))`);
  const rightClick = async (id: string) => {
    await pointerdown(id, "mouse");
    return page.evaluate<boolean>(`${bubble(id)}.dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true}))`).then(notPrevented => !notPrevented);
  };
  const tap = async (id: string, target = bubble(id)) => {
    await pointerdown(id, "touch", target);
    await page.evaluate(`${target}.click()`);
    await settle();
  };
  const select = (id: string, selector = "p") => page.evaluate(`getSelection().selectAllChildren(${bubble(id)}.querySelector(${JSON.stringify(selector)}))`);
  const clearSelection = () => page.evaluate("getSelection().removeAllRanges()");
  return { page, wait, bubble, rows, settle, pointerdown, rightClick, tap, select, clearSelection };
}

test("Show on demand toggles one message's buttons with right-click, tap or Enter and never fights text selection", async t => {
  const { page, wait, bubble, rows, settle, pointerdown, rightClick, tap, select, clearSelection } = await open(t);
  await wait(`${bubble("second")}`);
  // Fresh profile defaults to Show on demand: no rows shown initially.
  assert.deepEqual(await rows(), []);

  // Mouse: right-click shows the row, right-click again hides it, one message at a time.
  assert.equal(await rightClick("first"), true);
  await settle();
  assert.deepEqual(await rows(), ["first"]);
  assert.equal(await rightClick("first"), true);
  await settle();
  assert.deepEqual(await rows(), []);
  await rightClick("first");
  await settle();
  await rightClick("second");
  await settle();
  assert.deepEqual(await rows(), ["second"], "opening another message closes the first");
  await page.pressEscape();
  await settle();
  assert.deepEqual(await rows(), [], "Escape hides the row");
  await rightClick("first");
  await settle();
  await page.evaluate(`document.body.dispatchEvent(new PointerEvent("pointerdown", {pointerType: "mouse", bubbles: true}))`);
  await settle();
  assert.deepEqual(await rows(), [], "a press outside hides the row");

  // With text selected the native menu appears and the row does not toggle.
  await select("first");
  assert.equal(await rightClick("first"), false);
  await settle();
  assert.deepEqual(await rows(), []);
  await clearSelection();
  // A selection that appears between the press and the context menu (WebKit selects the word under the
  // pointer on a right-click) does not keep the native menu: the row toggles.
  await pointerdown("first", "mouse");
  await select("first");
  assert.equal(await page.evaluate<boolean>(`!${bubble("first")}.dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true}))`), true);
  await settle();
  assert.deepEqual(await rows(), ["first"]);
  await clearSelection();
  await rightClick("first");
  await settle();
  assert.deepEqual(await rows(), []);

  // Touch: a tap toggles; a long press (contextmenu after a touch press) is left to native selection.
  await tap("first");
  assert.deepEqual(await rows(), ["first"]);
  await tap("first");
  assert.deepEqual(await rows(), []);
  await pointerdown("first", "touch");
  assert.equal(await page.evaluate<boolean>(`${bubble("first")}.dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true}))`), true, "the long press keeps its native behavior");
  await settle();
  assert.deepEqual(await rows(), []);
  // A tap on a link or a code block Copy button keeps its own action: check after each, so two toggles cannot cancel out.
  await tap("first", `${bubble("first")}.querySelector("a")`);
  assert.deepEqual(await rows(), [], "a tap on a link does not toggle the row");
  await tap("first", `${bubble("first")}.querySelector(".code-copy")`);
  assert.deepEqual(await rows(), [], "a tap on the code Copy button does not toggle the row");
  // A tap that clears a selection does not toggle: a real tap drops the selection between press and click.
  await select("first");
  await pointerdown("first", "touch");
  await clearSelection();
  await page.evaluate(`${bubble("first")}.click()`);
  await settle();
  assert.deepEqual(await rows(), [], "a tap that clears a selection does not toggle the row");
  // A tap that leaves a selection in place does not toggle either.
  await select("first");
  await tap("first");
  assert.deepEqual(await rows(), []);
  await clearSelection();

  // Keyboard: Enter on the focused bubble.
  await page.evaluate(`${bubble("second")}.focus()`);
  await page.pressEnter();
  await settle();
  assert.deepEqual(await rows(), ["second"]);
  await page.pressEnter();
  await settle();
  assert.deepEqual(await rows(), []);

  // Switching to Always show applies without a reload and keeps the native right-click menu.
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"always", order:["copy","copy-plain","read-aloud"], hidden:["read-aloud"]})`);
  await wait("document.querySelectorAll('.message-actions').length === 2");
  assert.deepEqual(await rows(), ["first", "second"]);
  assert.equal(await rightClick("first"), false);
});

test("Read aloud keeps playing, with Stop reachable, when its row is dismissed in Show on demand", async t => {
  const { page, wait, bubble, rows, settle, rightClick } = await open(t);
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"on-demand", order:["copy","copy-plain","read-aloud"], hidden:[]})`);
  await wait("document.querySelectorAll('.message-actions').length === 0");
  await rightClick("first");
  await wait("document.querySelector('[data-history-message-id=first] .read-aloud button')");
  const readAloud = "document.querySelector('[data-history-message-id=first] .read-aloud button')";
  await page.evaluate(`${readAloud}.click()`);
  await wait("requests.length === 1");
  await page.evaluate("requests[0]()");
  await wait(`${readAloud}.innerText === "Stop"`);
  // Escape and a press outside close the row but not the playback.
  await page.pressEscape();
  await page.evaluate(`document.body.dispatchEvent(new PointerEvent("pointerdown", {pointerType: "touch", bubbles: true}))`);
  await rightClick("second");
  await settle();
  assert.deepEqual(await rows(), ["first", "second"], "the first row stays only for its Read aloud, the second is open");
  assert.equal(await page.evaluate(`${readAloud}.innerText`), "Stop");
  assert.equal(await page.evaluate(`document.querySelectorAll('[data-history-message-id=first] .message-actions button').length`), 1, "only Read aloud remains in the dismissed row");
  assert.equal(await page.evaluate("document.body.innerText.includes('Playing')"), true);
  // Stop ends it and the dismissed row goes away.
  await page.evaluate(`${readAloud}.click()`);
  await wait("!document.querySelector('[data-history-message-id=first] .message-actions')");
  assert.deepEqual(await rows(), ["second"]);
});

test("a Read aloud error that arrives after the row was dismissed stays visible until the next dismiss", async t => {
  const { page, wait, rows, settle, rightClick } = await open(t);
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"on-demand", order:["copy","copy-plain","read-aloud"], hidden:[]})`);
  await wait("document.querySelectorAll('.message-actions').length === 0");
  await rightClick("first");
  await wait("document.querySelector('[data-history-message-id=first] .read-aloud button')");
  await page.evaluate("document.querySelector('[data-history-message-id=first] .read-aloud button').click()");
  await wait("requests.length === 1");
  await page.pressEscape();
  await settle();
  assert.deepEqual(await rows(), ["first"], "the row stays for the loading Read aloud");
  await page.evaluate("requests[0]('speech-provider-unavailable')");
  const status = "document.querySelector('[data-history-message-id=first] .read-aloud [role=status]')?.innerText";
  await wait(`${status} === "The speech service is unavailable"`);
  await settle();
  assert.deepEqual(await rows(), ["first"], "the error stays visible after the row was dismissed");
  assert.equal(await page.evaluate("document.querySelectorAll('[data-history-message-id=first] .message-actions button').length"), 1, "only the Read aloud control remains");
  await page.pressEscape();
  await wait("!document.querySelector('[data-history-message-id=first] .message-actions')");
  assert.deepEqual(await rows(), [], "the next dismiss clears the error and hides the row");
});

test("only assistant bubbles that can show a button are focusable in Show on demand", async t => {
  const { page, wait, bubble, rightClick } = await open(t);
  const focusable = (id: string) => page.evaluate<boolean>(`${bubble(id)}.tabIndex === 0`);
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"on-demand", order:["copy","copy-plain","read-aloud"], hidden:[]})`);
  await wait("document.querySelectorAll('.message-actions').length === 0");
  assert.equal(await focusable("first"), true, "a bubble with a button to show is focusable");
  // With every button hidden there is nothing to show: the bubble is not a focus stop and keeps its native menu.
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"on-demand", order:["copy","copy-plain","quote","read-aloud"], hidden:["copy","copy-plain","quote","read-aloud"]})`);
  await wait(`${bubble("first")}.tabIndex !== 0`);
  assert.equal(await focusable("second"), false);
  assert.equal(await rightClick("first"), false, "the right-click keeps the native menu");
});

test("in Always show a Read aloud error is not cleared by Escape or a press outside", async t => {
  const { page, wait, settle } = await open(t);
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"always", order:["copy","copy-plain","read-aloud"], hidden:[]})`);
  await wait("document.querySelector('[data-history-message-id=first] .read-aloud button')");
  await page.evaluate("document.querySelector('[data-history-message-id=first] .read-aloud button').click()");
  await wait("requests.length === 1");
  await page.evaluate("requests[0]('speech-provider-unavailable')");
  const status = "document.querySelector('[data-history-message-id=first] .read-aloud [role=status]')?.innerText";
  await wait(`${status} === "The speech service is unavailable"`);
  await page.pressEscape();
  await page.evaluate(`document.body.dispatchEvent(new PointerEvent("pointerdown", {pointerType: "mouse", bubbles: true}))`);
  await settle();
  assert.equal(await page.evaluate(status), "The speech service is unavailable", "Always show keeps the error until the next Read aloud");
  assert.equal(await page.evaluate("document.querySelectorAll('.message-actions').length"), 2, "both rows stay");
});

// Real presses through DevTools, so the browser itself picks the click target.
async function openForPresses(t: { after(fn: () => unknown): void }, mode: "always" | "on-demand" = "on-demand") {
  const fixture = await open(t);
  const { page, wait, bubble } = fixture;
  await page.evaluate(`saveMessageButtons({enabled:true, mode:${JSON.stringify(mode)}, order:["copy","copy-plain","quote","read-aloud"], hidden:[]})`);
  await wait(`${bubble("second")} && document.querySelectorAll('.message-actions').length === ${mode === "always" ? 2 : 0}`);
  const box = (target: string) => page.evaluate<{ left: number; right: number; top: number; bottom: number }>(
    `(() => { const { left, right, top, bottom } = ${target}.getBoundingClientRect(); return { left, right, top, bottom }; })()`);
  const centre = async (target: string) => {
    const { left, right, top, bottom } = await box(target);
    return [(left + right) / 2, (top + bottom) / 2] as const;
  };
  const action = (id: string, name: string) => `document.querySelector('[data-history-message-id=${id}] [data-message-action=${name}]')`;
  const show = async (id: string) => {
    await fixture.rightClick(id);
    await wait(action(id, "quote"));
  };
  const quotes = () => page.evaluate<string[]>("quotes");
  return { ...fixture, box, centre, action, show, quotes };
}

test("a touch on the empty part of the button row keeps the row", async t => {
  const { page, rows, settle, box, show, quotes } = await openForPresses(t);
  // On a phone width the buttons wrap. Chrome moves a tap in the narrow gap between two buttons to the
  // nearest button, so press the wide empty part of the last line.
  await page.setViewport(390, 800, 1, true);
  await show("first");
  const row = await box("document.querySelector('.message-actions')");
  const [x, y] = [row.left + 20, row.bottom - 8];
  assert.equal(await page.evaluate(`document.elementFromPoint(${x}, ${y}).className`), "message-actions", "the point is on the row and not on a button");
  await page.tap(x, y);
  await settle();
  assert.deepEqual(await rows(), ["first"]);
  assert.deepEqual(await quotes(), []);
});

test("a touch that starts on Quote keeps the row when the layout moves before the release", async t => {
  const { page, rows, settle, centre, action, show } = await openForPresses(t);
  await show("first");
  const [x, y] = await centre(action("first", "quote"));
  // The row moves down under the finger, so the release lands on the message text.
  await page.evaluate(`addEventListener("pointerdown", () => { document.querySelector("#root").style.paddingTop = "56px"; }, { capture: true, once: true });
    addEventListener("click", event => { window.clickedRow = Boolean(event.target.closest(".message-actions")); }, { capture: true, once: true })`);
  await page.tap(x, y);
  await settle();
  assert.equal(await page.evaluate("window.clickedRow"), false, "the browser sends the click outside the row");
  assert.deepEqual(await rows(), ["first"]);
});

test("a right-click on the button row keeps the row", async t => {
  const { page, rows, settle, action, pointerdown, show } = await openForPresses(t);
  await show("first");
  await pointerdown("first", "mouse", action("first", "quote"));
  await page.evaluate(`${action("first", "quote")}.dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true}))`);
  await settle();
  assert.deepEqual(await rows(), ["first"]);
});

for (const press of ["click", "tap"] as const) {
  test(`a ${press} on Quote quotes once while another message keeps its Read aloud`, async t => {
    const { page, wait, rows, settle, centre, action, show, quotes } = await openForPresses(t);
    await show("first");
    await page.evaluate("document.querySelector('[data-history-message-id=first] .read-aloud button').click()");
    await wait("requests.length === 1");
    await show("second");
    assert.deepEqual(await rows(), ["first", "second"]);
    await page[press](...await centre(action("second", "quote")));
    await settle();
    assert.deepEqual(await quotes(), ["Keep the soil damp."]);
    assert.deepEqual(await rows(), ["first", "second"]);
  });

  test(`a ${press} on Quote quotes once while a Read aloud error shows on the message above`, async t => {
    const { page, wait, rows, settle, centre, action, show, quotes } = await openForPresses(t);
    const readAloud = (id: string) => `document.querySelector('[data-history-message-id=${id}] .read-aloud button')`;
    await show("first");
    await page.evaluate(`${readAloud("first")}.click()`);
    await wait("requests.length === 1");
    await show("second");
    await page.evaluate("requests[0]('speech-provider-unavailable')");
    await wait("document.querySelector('[data-history-message-id=first] .read-aloud [role=status]')?.innerText === 'The speech service is unavailable'");
    const [x, y] = await centre(action("second", "quote"));
    // A drag without distance is a mouse press with one step before the release.
    await (press === "click" ? page.drag(x, x, y) : page.tap(x, y));
    await settle();
    // Clearing the error would move Quote between the press and the release, and its click would be lost.
    assert.deepEqual(await rows(), ["first", "second"], "the press on Quote keeps the error above it");
    assert.deepEqual(await quotes(), ["Keep the soil damp."]);
  });

  test(`a ${press} on Quote quotes once in both modes`, async t => {
    for (const mode of ["always", "on-demand"] as const) {
      const { page, settle, centre, action, show, quotes } = await openForPresses(t, mode);
      if (mode === "on-demand") await show("second");
      await page[press](...await centre(action("second", "quote")));
      await settle();
      assert.deepEqual(await quotes(), ["Keep the soil damp."], mode);
    }
  });

  test(`a ${press} on blank space beside the bubble hides the row, and a tool row there keeps its action`, async t => {
    const { page, rows, settle, bubble, box, centre, show } = await openForPresses(t);
    await show("second");
    const toggle = "document.querySelector('[data-history-message-id=second] .conversation-tool-toggle')";
    await page[press](...await centre(toggle));
    await settle();
    assert.equal(await page.evaluate(`${toggle}.getAttribute("aria-expanded")`), "true", "the press opens the tool row");
    assert.deepEqual(await rows(), ["second"]);
    const { right, top, bottom } = await box(bubble("second"));
    const [x, y] = [right + 40, (top + bottom) / 2];
    assert.equal(await page.evaluate(`document.elementFromPoint(${x}, ${y}).matches('article[data-history-message-id=second]')`), true, "the point is blank space in the message");
    await page[press](x, y);
    await settle();
    assert.deepEqual(await rows(), []);
  });
}
