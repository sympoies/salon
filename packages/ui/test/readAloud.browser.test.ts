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
  import { ReadAloudProvider } from "/src/ReadAloud.tsx";
  import { HistoryConversationView } from "/src/HistoryConversation.tsx";
  import { saveSpeechEngine } from "/src/speechEngine.ts";
  import { saveMessageButtons } from "/src/messageButtonsPreference.ts";
  import { syncPhoneTier } from "/src/phoneTier.ts";
  import "/src/styles.css";
  syncPhoneTier();
  window.addEventListener("resize", syncPhoneTier);
  const synthesis = { formats: ["pcm_s16le"], sample_rates: [8000], channels: 1,
    max_text_length: 48, max_bytes: 480000, max_duration_seconds: 30,
    voices: [{id:"bright"}], default_voice: "bright" };
  const service = { id:"input", label:"Speech", max_duration_seconds:30, max_bytes:480000 };
  saveSpeechEngine("chosen", "sample");
  saveMessageButtons({ enabled: true, order: ["copy", "copy-plain", "read-aloud"], hidden: [] });
  window.requests = [];
  window.contexts = [];
  window.AudioContext = class extends AudioContext {
    constructor() { super(); contexts.push(this); }
  };
  window.fetch = async (path, init) => {
    if (path === "/api/speech/providers") {
      const providers = location.hash === "#input" ? [service] : [service,
        {...service, id:"first", synthesis}, {...service, id:"chosen", synthesis}];
      window.discovered = true;
      return Response.json({ok:true,data:{providers}});
    }
    requests.push({path, method:init.method, body:JSON.parse(init.body)});
    return new Promise(resolve => {
      window.respond = code => resolve(code
        ? Response.json({error:{code}}, {status: 400})
        : new Response(new Int16Array(160000), {headers:{"content-type":"audio/pcm; rate=8000; channels=1"}}));
    });
  };
  const messages = [
    {id:"question",role:"user",text:"When should I water the seedlings?"},
    {id:"morning",role:"assistant",text:"Notes\\nWater early in the morning.",text_parts:[
      {presentation:"summary",text:"Notes"},{text:"Water early in the morning."}]},
    {id:"follow",role:"user",text:"How much water?"},
    {id:"soil",role:"assistant",text:"Keep the soil damp, but avoid puddles."},
    {id:"long",role:"assistant",text:"Check the soil each day and adjust for the weather."},
  ];
  createRoot(document.querySelector("#root")).render(<ReadAloudProvider><HistoryConversationView conversation={{
    session:{machine:"fixture",id:"sample",provider:"codex"},messages,latestMessagePaging:true,
    loading:false,viewportRef:{current:null}}} onJumpToLatest={()=>{}} /></ReadAloudProvider>);
`;

test("assistant replies use the selected synthesis service and share one playback", async t => {
  const directory = mkdtempSync(join(tmpdir(), "salon-read-aloud-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bundle = await build({
    root: new URL("..", import.meta.url).pathname,
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "read-aloud-conversation-fixture",
      resolveId(id) { if (id === "read-aloud-fixture" || id.endsWith("/read-aloud-fixture")) return "\0read-aloud-fixture.jsx"; },
      load(id) { if (id === "\0read-aloud-fixture.jsx") return fixture; },
    }],
    build: { write: false, lib: { entry: "read-aloud-fixture", formats: ["iife"], name: "ReadAloudFixture" } },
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
  const url = pathToFileURL(file).href;
  await page.navigate(url + "?mode=single#input");
  await wait("window.discovered && document.querySelector('[data-history-message-id=long]')");
  assert.equal(await page.evaluate("document.body.innerText.includes('Read aloud')"), false);
  await page.navigate(url);
  const button = (id: string) => `document.querySelector('[data-history-message-id="${id}"] .read-aloud button')`;
  const click = async (id: string) => {
    const { x, y } = await page.evaluate<{x:number;y:number}>(`(() => {
      const box = ${button(id)}.getBoundingClientRect();
      return {x:box.left+box.width/2,y:box.top+box.height/2};
    })()`);
    await page.click(x,y);
  };
  await wait(`${button("morning")}?.innerText === "Read aloud"`);
  assert.equal(await page.evaluate("document.querySelectorAll('.read-aloud button').length"), 3);
  await click("morning");
  await wait("window.requests.length === 1 && document.body.innerText.includes('Loading')");
  assert.deepEqual(await page.evaluate("requests[0]"), {
    path: "/api/speech/v1/chosen/syntheses", method: "POST",
    body: {text:"Water early in the morning.",format:"pcm_s16le",sample_rate:8000,channels:1},
  });
  await page.evaluate("respond()");
  await wait(`${button("morning")}.innerText === "Stop" && document.body.innerText.includes("Playing") && contexts[0].state === "running"`);
  for (const width of [1280, 390]) {
    await page.setViewport(width, 680, 1, width === 390);
    await wait(`innerWidth === ${width} && document.documentElement.dataset.phoneTier === "${width === 390}"`);
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
  }
  await page.setViewport(1280, 800, 1);
  await click("soil");
  await wait(`contexts[0].state === "closed" && requests.length === 2 && ${button("morning")}.innerText === "Read aloud"`);
  await page.evaluate("respond()");
  await wait(`${button("soil")}.innerText === "Stop" && document.body.innerText.includes("Playing")`);
  await click("soil");
  await wait(`contexts[1].state === "closed" && ${button("soil")}.innerText === "Read aloud"`);
  await click("long");
  await wait("document.body.innerText.includes('Reply too long')");
  assert.equal(await page.evaluate("requests.length"), 2);
  for (const [index, [code, message]] of [
    ["synthesis-not-offered", "No speech provider"],
    ["synthesis-input-too-large", "Reply too long"],
    ["speech-provider-unavailable", "Read aloud failed"],
  ].entries()) {
    await click("morning");
    await wait(`requests.length === ${index+3}`);
    await page.evaluate(`respond('${code}')`);
    await wait(`document.querySelector('[data-history-message-id=morning]').innerText.includes('${message}')`);
  }
  await page.evaluate("localStorage.removeItem('ac.speechEngine.chosen')");
  await click("soil");
  await wait("requests.length === 6");
  assert.equal(await page.evaluate("requests.at(-1).path"), "/api/speech/v1/first/syntheses");
  await click("soil");
  await page.evaluate("respond()");
  await wait(`contexts.at(-1).state === "closed" && ${button("soil")}.innerText === "Read aloud"`);
});
