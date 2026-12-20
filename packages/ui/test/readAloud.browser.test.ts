import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { before, after, test } from "node:test";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

const chinese = Array.from({ length: 20 }, (_, index) => `第${index + 1}天的天气很好，我们可以一起去公园散步，然后在湖边喝一杯热茶。`).join("");
const fixture = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { ReadAloudProvider } from "/src/ReadAloud.tsx";
  import { HistoryConversationView } from "/src/HistoryConversation.tsx";
  import { debugEvents } from "/src/debugLog.ts";
  import { saveSpeechEngine } from "/src/speechEngine.ts";
  import { saveMessageButtons } from "/src/messageButtonsPreference.ts";
  import { syncPhoneTier } from "/src/phoneTier.ts";
  import "/src/styles.css";
  syncPhoneTier();
  window.addEventListener("resize", syncPhoneTier);
  window.unhandled = [];
  window.addEventListener("unhandledrejection", event => { unhandled.push(String(event.reason?.name ?? event.reason)); });
  const synthesis = { formats: ["pcm_s16le"], sample_rates: [8000], channels: 1,
    max_text_length: 1000, max_bytes: 480000, max_duration_seconds: 30,
    voices: [{id:"bright"}], default_voice: "bright" };
  const service = { id:"input", label:"Speech", max_duration_seconds:30, max_bytes:480000 };
  saveSpeechEngine("chosen", "sample");
  saveMessageButtons({ enabled: true, mode: "always", order: ["copy", "copy-plain", "read-aloud"], hidden: [] });
  window.requests = [];
  window.contexts = [];
  // A test can pin the busy retry's jitter draw by seeding the random source.
  const nativeRandom = Math.random;
  window.randomSeed = null;
  Math.random = () => window.randomSeed ?? nativeRandom();
  window.discoveryAttempts = 0;
  window.pendingDiscovery = null;
  window.discoveryEvents = () => debugEvents().filter(event => event.route === "/read-aloud/discovery");
  window.AudioContext = class extends AudioContext {
    constructor() { super(); contexts.push(this); }
  };
  const statuses = { "speech-provider-busy": 429, "speech-provider-unavailable": 503 };
  window.fetch = async (path, init) => {
    if (path === "/api/speech/providers") {
      // A transport-level rejection is what a cold native shell hit during startup looks like.
      window.discoveryAttempts += 1;
      if (location.hash === "#discovery-pending") {
        // The request stays in flight until the test resolves it. Aborting records the
        // cancellation without settling: a response already on the wire can still land
        // after the cancel, and the component must ignore that late success.
        return new Promise(resolve => {
          const entry = { aborted: false };
          window.pendingDiscovery = entry;
          init.signal?.addEventListener("abort", () => { entry.aborted = true; });
          entry.respond = () => resolve(Response.json({ok:true,data:{providers:[service]}}));
        });
      }
      if (location.hash === "#discovery-fails-always") {
        // The rejection text carries a synthetic endpoint: only a safe classification may reach the ring.
        throw new TypeError("Failed to fetch https://internal-edge.example.invalid/api/speech/providers");
      }
      if ((location.hash === "#discovery-fails-once" || location.hash === "#discovery-fails-once-input")
        && window.discoveryAttempts === 1) throw new TypeError("Failed to fetch");
      const providers = location.hash === "#input" || location.hash === "#discovery-fails-once-input" ? [service] : [service,
        {...service, id:"first", synthesis}, {...service, id:"chosen", synthesis}];
      window.discovered = true;
      return Response.json({ok:true,data:{providers}});
    }
    const entry = {path, method:init.method, body:JSON.parse(init.body), at: performance.now(), aborted:false, served:false};
    requests.push(entry);
    return new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => { entry.aborted = true; reject(new DOMException("aborted", "AbortError")); });
      entry.respond = (code, samples = 4000, retryAfter = null) => { entry.served = true; resolve(code
        ? Response.json({error:{code}}, {status: statuses[code] ?? 400, ...(retryAfter === null ? {} : {headers:{"retry-after":String(retryAfter)}})})
        : new Response(new Int16Array(samples), {headers:{"content-type":"audio/pcm; rate=8000; channels=1"}})); };
    });
  };
  // Answer every pending request with short audio until the reply has finished playing.
  window.serveUntilDone = id => new Promise(resolve => {
    const done = () => document.querySelector('[data-history-message-id="' + id + '"] .read-aloud button').innerText === "Read aloud";
    const tick = () => {
      for (const entry of requests) if (!entry.served && !entry.aborted) entry.respond(null);
      if (done() && requests.every(entry => entry.served || entry.aborted)) resolve();
      else setTimeout(tick, 20);
    };
    tick();
  });
  const messages = [
    {id:"question",role:"user",text:"When should I water the seedlings?"},
    {id:"morning",role:"assistant",text:"Notes\\nWater early in the morning.",text_parts:[
      {presentation:"summary",text:"Notes"},{text:"Water early in the **morning**."}]},
    {id:"zh",role:"assistant",text:${JSON.stringify(chinese)}},
    {id:"stop",role:"assistant",text:${JSON.stringify(chinese.replaceAll("天气", "心情"))}},
    {id:"busy",role:"assistant",text:"Check the soil each day."},
  ];
  const root = createRoot(document.querySelector("#root"));
  window.unmount = () => root.unmount();
  root.render(<ReadAloudProvider><HistoryConversationView conversation={{
    session:{machine:"fixture",id:"sample",provider:"codex"},messages,latestMessagePaging:true,
    loading:false,viewportRef:{current:null}}} onJumpToLatest={()=>{}} /></ReadAloudProvider>);
`;

let directory: string;
let url: string;
before(async () => {
  directory = mkdtempSync(join(tmpdir(), "salon-read-aloud-fixture-"));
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
  writeFileSync(file, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${css} #root { padding: 16px; height: 100vh }</style>
    <div id="root"></div><script type="module">${code.replaceAll("</script", "<\\/script")}</script>`);
  url = pathToFileURL(file).href;
});
after(() => rmSync(directory, { recursive: true, force: true }));

async function openPage(t: { after(fn: () => unknown): void }, hash = "",
  ready = "window.discovered && document.querySelector('[data-history-message-id=busy]')") {
  const page = await launchPage();
  t.after(() => page.close());
  await page.addInitScript("window.addEventListener('error', event => { window.fixtureError = event.message; });");
  await page.setViewport(1280, 800, 1);
  const wait = (expression: string) => page.evaluate(`(async () => {
    const deadline = performance.now() + 8000;
    while (!(${expression})) {
      if (window.fixtureError) throw Error(window.fixtureError);
      if (performance.now() >= deadline) throw Error(${JSON.stringify(expression)});
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  })()`);
  await page.navigate(url + hash);
  await wait(ready);
  if (!hash) await wait("document.querySelectorAll('.read-aloud button').length === 4");
  const button = (id: string) => `document.querySelector('[data-history-message-id="${id}"] .read-aloud button')`;
  const message = (id: string) => `document.querySelector('[data-history-message-id="${id}"] .read-aloud')`;
  const click = async (id: string) => {
    const { x, y } = await page.evaluate<{x:number;y:number}>(`(() => {
      ${button(id)}.scrollIntoView({block: "center"});
      const box = ${button(id)}.getBoundingClientRect();
      return {x:box.left+box.width/2,y:box.top+box.height/2};
    })()`);
    await page.click(x, y);
  };
  const status = (id: string) => page.evaluate<string>(`${message(id)}.querySelector('[role=status]').innerText`);
  return { page, wait, button, click, status };
}

test("a speech service is required, and Markdown is removed before the chosen service speaks", async t => {
  const { page, wait, button, click, status } = await openPage(t, "#input");
  await wait("document.querySelector('[data-history-message-id=morning]')");
  assert.equal(await page.evaluate("document.body.innerText.includes('Read aloud')"), false);
  // A hidden action must say why: no synthesis service is distinguishable from a discovery failure.
  assert.deepEqual(await page.evaluate("discoveryEvents().map(event => ({outcome: event.outcome, attempt: event.attempt}))"),
    [{outcome: "no_synthesis_providers", attempt: 1}]);
  await page.navigate(url);
  await wait(`${button("morning")}?.innerText === "Read aloud"`);
  assert.equal(await page.evaluate("document.querySelectorAll('.read-aloud button').length"), 4);
  await click("morning");
  await wait("requests.length === 1 && document.body.innerText.includes('Loading')");
  assert.deepEqual(await page.evaluate("({path: requests[0].path, method: requests[0].method, body: requests[0].body})"), {
    path: "/api/speech/v1/chosen/syntheses", method: "POST",
    body: {text:"Water early in the morning.",format:"pcm_s16le",sample_rate:8000,channels:1},
  });
  await page.evaluate("requests[0].respond(null, 160000)");
  await wait(`${button("morning")}.innerText === "Stop" && document.body.innerText.includes("Playing") && contexts[0].state === "running"`);
  for (const width of [1280, 390]) {
    await page.setViewport(width, 680, 1, width === 390);
    await wait(`innerWidth === ${width} && document.documentElement.dataset.phoneTier === "${width === 390}"`);
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
  }
  await page.setViewport(1280, 800, 1);
  await click("busy");
  await wait(`contexts[0].state === "closed" && requests.length === 2 && ${button("morning")}.innerText === "Read aloud"`);

  // Each failure names its cause, and a non-busy failure is never retried.
  await page.evaluate("requests[1].respond('speech-provider-unavailable')");
  await wait(`${button("busy")}.innerText === "Read aloud"`);
  assert.equal(await status("busy"), "The speech service is unavailable");
  assert.equal(await page.evaluate("requests.length"), 2, "an unavailable answer fails without a retry");
  await click("busy");
  await wait("requests.length === 3");
  await page.evaluate("requests[2].respond('invalid-provider-audio')");
  await wait(`${button("busy")}.innerText === "Read aloud"`);
  assert.equal(await status("busy"), "The speech service returned unusable audio");
  assert.equal(await page.evaluate("requests.length"), 3, "an unusable-audio answer fails without a retry");
});

test("a busy answer is retried with growing waits and is not a failure", async t => {
  const { page, wait, button, click, status } = await openPage(t);
  // Pin the jitter draw so the growing waits are exact: 375ms then 750ms.
  await page.evaluate("randomSeed = 0.5");
  await click("busy");
  await wait("requests.length === 1");
  await page.evaluate("requests[0].respond('speech-provider-busy')");
  // The busy answer keeps the loading state instead of surfacing a failure.
  assert.notEqual(await status("busy"), "The speech service is busy, try again shortly");
  assert.equal(await page.evaluate("document.body.innerText.includes('Loading')"), true);
  await wait("requests.length === 2");
  await page.evaluate("requests[1].respond('speech-provider-busy')");
  await wait("requests.length === 3");
  assert.deepEqual(await page.evaluate("requests.map(item => item.body.text)"),
    ["Check the soil each day.", "Check the soil each day.", "Check the soil each day."]);
  const [gapOne, gapTwo] = await page.evaluate<number[]>(
    "(() => { const [first, second, third] = requests; return [second.at - first.at, third.at - second.at]; })()");
  assert.ok(gapOne >= 300 && gapOne <= 600, `the first busy wait sits near its 375ms jittered backoff (got ${gapOne}ms)`);
  assert.ok(gapTwo >= 650 && gapTwo <= 1100, `the second busy wait grows to its 750ms jittered backoff (got ${gapTwo}ms)`);
  await page.evaluate("requests[2].respond(null)");
  await wait(`${button("busy")}.innerText === "Read aloud"`);
  assert.equal(await status("busy"), "");
});

test("a Retry-After answer is waited out before the next attempt", async t => {
  const { page, wait, button, click } = await openPage(t);
  await click("busy");
  await wait("requests.length === 1");
  await page.evaluate("requests[0].respond('speech-provider-busy', 4000, 2)");
  await wait("requests.length === 2");
  // The wait starts when the answer lands, so the gap between requests covers it in full.
  const gap = await page.evaluate<number>("requests[1].at - requests[0].at");
  assert.ok(gap >= 1990, `the client waits at least the two-second Retry-After before retrying (got ${gap}ms)`);
  await page.evaluate("requests[1].respond(null)");
  await wait(`${button("busy")}.innerText === "Read aloud"`);
});

test("Stop during a busy wait cancels the retry and requests nothing more", async t => {
  const { page, wait, button, click, status } = await openPage(t);
  await click("busy");
  await wait("requests.length === 1");
  // A two-second Retry-After keeps the wait open long enough to press Stop inside it.
  await page.evaluate("requests[0].respond('speech-provider-busy', 4000, 2)");
  assert.equal(await page.evaluate("document.body.innerText.includes('Loading')"), true);
  await click("busy");
  await wait(`${button("busy")}.innerText === "Read aloud"`);
  assert.equal(await status("busy"), "");
  // Past the point an uncancelled retry would have fired, no request follows.
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(await page.evaluate("requests.length"), 1);
  assert.deepEqual(await page.evaluate("unhandled"), [], "the cancelled wait leaves no unhandled rejection");
});

test("a failed first discovery attempt is retried and Read aloud still appears", async t => {
  const { page } = await openPage(t, "#discovery-fails-once",
    "document.querySelector('[data-history-message-id=busy]')");
  // Poll from Node: a single in-page wait would outrun the DevTools protocol timeout.
  const deadline = Date.now() + 8000;
  let appeared = false;
  while (Date.now() < deadline && !appeared) {
    appeared = await page.evaluate("document.querySelectorAll('.read-aloud button').length === 4");
    if (!appeared) await new Promise(resolve => setTimeout(resolve, 100));
  }
  const attempts = await page.evaluate<number>("window.discoveryAttempts");
  assert.ok(appeared, `Read aloud appears after the failed first attempt (discovery attempts: ${attempts})`);
  assert.deepEqual(await page.evaluate("discoveryEvents().map(event => ({outcome: event.outcome, attempt: event.attempt}))"),
    [{outcome: "recovered", attempt: 2}]);
});

test("discovery that keeps failing leaves an observable record instead of hiding silently", async t => {
  const { page } = await openPage(t, "#discovery-fails-always",
    "document.querySelector('[data-history-message-id=busy]')");
  // Bounded retries with linear backoff (1s, 2s, 3s) run out well inside this window.
  // Poll from Node: a single in-page wait would outrun the DevTools protocol timeout.
  const deadline = Date.now() + 12000;
  let recorded = false;
  while (Date.now() < deadline && !recorded) {
    recorded = await page.evaluate("discoveryEvents().length > 0");
    if (!recorded) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(recorded, "a discovery debug event records the outcome when every attempt fails");
  const events = await page.evaluate<Array<{ok: boolean; attempt: number | null; outcome: string | null; error: string | null}>>(
    "discoveryEvents().map(event => ({ok: event.ok, attempt: event.attempt, outcome: event.outcome, error: event.error}))");
  assert.equal(events.length, 1);
  assert.equal(events[0].ok, false);
  assert.equal(events[0].outcome, "exhausted");
  assert.equal(events[0].attempt, 4);
  // The rejection carries a synthetic endpoint; only the safe classification is recorded.
  assert.equal(events[0].error, "transport_error");
  assert.doesNotMatch(events[0].error ?? "", /internal-edge\.example\.invalid/);
  assert.equal(await page.evaluate("document.querySelectorAll('.read-aloud button').length"), 0,
    "the action stays hidden while discovery keeps failing");
});

test("unmounting during a pending discovery cancels the request and a late response leaves no record", async t => {
  const { page } = await openPage(t, "#discovery-pending", "window.pendingDiscovery !== null");
  await page.evaluate("unmount()");
  assert.equal(await page.evaluate("pendingDiscovery.aborted"), true,
    "unmount cancels the in-flight discovery request");
  await page.evaluate("pendingDiscovery.respond()");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(await page.evaluate("discoveryEvents()"), [],
    "a response that lands after unmount records no discovery event");
});

test("a failed attempt followed by a response without synthesis providers is not reported as recovered", async t => {
  const { page } = await openPage(t, "#discovery-fails-once-input",
    "document.querySelector('[data-history-message-id=busy]')");
  // The retry waits one second before the second attempt; poll from Node.
  const deadline = Date.now() + 8000;
  let recorded = false;
  while (Date.now() < deadline && !recorded) {
    recorded = await page.evaluate("discoveryEvents().length > 0");
    if (!recorded) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(recorded, "the terminal outcome is recorded after the retry");
  assert.deepEqual(await page.evaluate("discoveryEvents().map(event => ({outcome: event.outcome, attempt: event.attempt}))"),
    [{outcome: "no_synthesis_providers", attempt: 2}]);
  assert.equal(await page.evaluate("document.querySelectorAll('.read-aloud button').length"), 0,
    "the action stays hidden without a synthesis provider");
});

test("a long Chinese reply plays chunk by chunk, replays from the device cache and refetches after 24 hours", async t => {
  const { page, wait, button, click, status } = await openPage(t);
  await click("zh");
  await wait("requests.length === 1");
  assert.ok(await page.evaluate<number>("requests[0].body.text.length") <= 60, "the first chunk is short");
  await page.evaluate("requests[0].respond(null, 8000)");
  await wait("requests.length === 2");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(await page.evaluate("requests.length"), 2, "only the current chunk and one prefetch are requested");
  assert.equal(await page.evaluate("requests[1].served"), false);
  await page.evaluate("serveUntilDone('zh')");
  const texts = await page.evaluate<string[]>("requests.map(item => item.body.text)");
  assert.ok(texts.length >= 4, `chunks requested: ${texts.length}, status: ${await status("zh")}`);
  assert.ok(texts.every((text, index) => text.length <= (index === 0 ? 60 : 120)));
  assert.equal(texts.join(""), chinese);
  assert.equal(await status("zh"), "");

  // Replaying a fully played reply sends no synthesis request.
  const count = texts.length;
  await click("zh");
  await wait(`contexts.length > 1 && ${button("zh")}.innerText === "Stop"`);
  await wait(`${button("zh")}.innerText === "Read aloud"`);
  assert.equal(await page.evaluate("requests.length"), count);

  // Cached audio older than 24 hours is synthesized again.
  await page.evaluate(`(async () => {
    const open = indexedDB.open("salon-read-aloud");
    const db = await new Promise(resolve => { open.onsuccess = () => resolve(open.result); });
    const transaction = db.transaction("meta", "readwrite");
    const meta = transaction.objectStore("meta");
    const all = await new Promise(resolve => { const request = meta.getAll(); request.onsuccess = () => resolve(request.result); });
    for (const entry of all) meta.put({...entry, storedAt: entry.storedAt - 25 * 3600 * 1000});
    await new Promise(resolve => { transaction.oncomplete = resolve; });
    db.close();
  })()`);
  await click("zh");
  await wait(`requests.length === ${count + 1}`);
  assert.equal(await page.evaluate(`requests[${count}].body.text`), texts[0]);
});

test("Stop after the first chunk cancels the prefetch and requests nothing more", async t => {
  const { page, wait, button, click } = await openPage(t);
  await click("stop");
  await wait("requests.length === 1");
  await page.evaluate("requests[0].respond(null, 160000)");
  await wait("requests.length === 2");
  await wait(`${button("stop")}.innerText === "Stop" && document.body.innerText.includes("Playing")`);
  await click("stop");
  await wait(`${button("stop")}.innerText === "Read aloud" && requests[1].aborted`);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(await page.evaluate("requests.length"), 2);
  assert.deepEqual(await page.evaluate("unhandled"), [], "the cancelled prefetch does not leave an unhandled rejection");
});
