import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

const source = "# Plan\n\nWater **early** in the morning, see [the guide](https://example.com/guide).\n\n```\nwater --now\n```";
const fixture = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { ReadAloudProvider } from "/src/ReadAloud.tsx";
  import { HistoryConversationView } from "/src/HistoryConversation.tsx";
  import { MessageButtonsSettings } from "/src/MessageButtonsSettings.tsx";
  import { saveMessageButtons } from "/src/messageButtonsPreference.ts";
  import "/src/styles.css";
  window.saveMessageButtons = saveMessageButtons;
  window.copied = [];
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { copied.push(text); } } });
  const synthesis = { formats: ["pcm_s16le"], sample_rates: [8000], channels: 1,
    max_text_length: 1000, max_bytes: 480000, max_duration_seconds: 30,
    voices: [{id:"bright"}], default_voice: "bright" };
  window.fetch = async () => Response.json({ok:true,data:{providers:[
    {id:"first", label:"Speech", max_duration_seconds:30, max_bytes:480000, synthesis}]}});
  const messages = [
    {id:"question",role:"user",text:"Plan?"},
    {id:"plan",role:"assistant",text:${JSON.stringify(source)}},
    {id:"next",role:"assistant",text:"Next reply."},
  ];
  createRoot(document.querySelector("#root")).render(<><div className="modal"><section className="settings-section"><MessageButtonsSettings /></section></div><ReadAloudProvider><HistoryConversationView conversation={{
    session:{machine:"fixture",id:"sample",provider:"codex"},messages,latestMessagePaging:true,
    loading:false,viewportRef:{current:null}}} onJumpToLatest={()=>{}} /></ReadAloudProvider></>);
`;

test("message buttons default to Copy actions at the bottom right and follow the Settings choices", async t => {
  const directory = mkdtempSync(join(tmpdir(), "salon-message-actions-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bundle = await build({
    root: new URL("..", import.meta.url).pathname,
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "message-actions-fixture",
      resolveId(id) { if (id === "message-actions-fixture" || id.endsWith("/message-actions-fixture")) return "\0message-actions-fixture.jsx"; },
      load(id) { if (id === "\0message-actions-fixture.jsx") return fixture; },
    }],
    build: { write: false, lib: { entry: "message-actions-fixture", formats: ["iife"], name: "MessageActionsFixture" } },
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
  const labels = () => page.evaluate<string[]>(
    "[...document.querySelectorAll('[data-history-message-id=plan] .message-actions > *')].map(item => item.innerText)");
  const click = async (selector: string) => {
    // The Quote settings row can push a button row below the fold; a real
    // mouse click needs the target inside the viewport first.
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
  await wait("document.querySelector('[data-history-message-id=plan]')");
  // A fresh profile defaults to Show on demand: rows stay hidden until asked or switched to Always show.
  assert.equal(await page.evaluate("document.querySelectorAll('[data-history-message-id] .message-actions').length"), 0);
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"always", order:["copy","copy-plain","read-aloud"], hidden:["read-aloud"]})`);
  await wait("document.querySelector('[data-history-message-id=plan] .message-actions')");
  // Default button selection: Copy and Copy as plain text, no Read aloud, even with a speech provider.
  assert.deepEqual(await labels(), ["Copy", "Copy as plain text"]);
  assert.equal(await page.evaluate("document.querySelectorAll('[data-history-message-id=question] .message-actions').length"), 0);
  // The row ends the bubble at its right edge, in normal flow.
  assert.equal(await page.evaluate(`(() => {
    const bubble = document.querySelector('[data-history-message-id=plan] .history-bubble').getBoundingClientRect();
    const last = [...document.querySelectorAll('[data-history-message-id=plan] .message-actions > *')].at(-1).getBoundingClientRect();
    return bubble.right - last.right <= 16 && bubble.bottom - last.bottom <= 16;
  })()`), true);
  // Inside a modal the editor's checkboxes sit beside their labels.
  assert.deepEqual(await page.evaluate(`[".settings-editor-master", ".session-row-settings label"].map(
    selector => getComputedStyle(document.querySelector(".modal " + selector)).flexDirection)`), ["row", "row"]);
  // Three buttons on a phone width wrap without overlapping the next message.
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"always", order:["copy","copy-plain","read-aloud"], hidden:[]})`);
  await page.setViewport(360, 700, 1, true);
  await wait("innerWidth === 360 && document.querySelector('[data-history-message-id=plan] .read-aloud')");
  assert.equal(await page.evaluate(`(() => {
    const row = document.querySelector('[data-history-message-id=plan] .message-actions').getBoundingClientRect();
    const next = document.querySelector('[data-history-message-id=next]').getBoundingClientRect();
    return row.bottom <= next.top && document.documentElement.scrollWidth <= innerWidth;
  })()`), true);
  await page.setViewport(1280, 800, 1);
  await wait("innerWidth === 1280");
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"always", order:["copy","copy-plain","read-aloud"], hidden:["read-aloud"]})`);

  await click("[data-message-action=copy]");
  await click("[data-message-action=copy-plain]");
  await wait("copied.length === 2");
  assert.equal(await page.evaluate("copied[0]"), source);
  assert.equal(await page.evaluate("copied[1]"), "Plan\n\nWater early in the morning, see the guide.\n\nwater --now");

  // Settings changes apply without a reload.
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"always", order:["read-aloud","copy","copy-plain"], hidden:[]})`);
  await wait("document.querySelector('[data-history-message-id=plan] .read-aloud')");
  await wait("!document.body.innerText.includes('Copied')");
  assert.deepEqual(await labels(), ["Read aloud", "Copy", "Copy as plain text"]);
  await page.evaluate(`saveMessageButtons({enabled:true, mode:"always", order:["copy-plain","copy","read-aloud"], hidden:["copy","read-aloud"]})`);
  await wait("!document.querySelector('[data-history-message-id=plan] .read-aloud')");
  assert.deepEqual(await labels(), ["Copy as plain text"]);
  await page.evaluate(`saveMessageButtons({enabled:false, mode:"always", order:["copy","copy-plain","read-aloud"], hidden:[]})`);
  await wait("!document.querySelector('[data-history-message-id] .message-actions')");
});
