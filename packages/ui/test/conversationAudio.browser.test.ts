import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { opusFile } from "./support/opus.ts";

const fixture = readFileSync(new URL("../../shared/test/fixtures/history-audio-v1.json", import.meta.url), "utf8");
const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { HistoryConversationView } from "/src/HistoryConversation.tsx";
  import { listHistoryMessages } from "/src/api.ts";
  const root = createRoot(document.querySelector("#root"));
  const data = window.rows = ${fixture};
  data.messages.push({id:"plain", role:"user", text:"A message without attachments"});
  window.requests = [];
  window.revoked = [];
  window.created = [];
  const create = URL.createObjectURL;
  URL.createObjectURL = blob => { const url = create(blob); created.push(url); return url; };
  const schedule = window.setTimeout;
  window.setTimeout = (fn, ms, ...args) => {
    if (window.shortenDeadline && ms === 30000) { window.deadline = ms; return schedule(fn, 10); }
    return schedule(fn, ms, ...args);
  };
  const revoke = URL.revokeObjectURL;
  URL.revokeObjectURL = url => { revoked.push(url); revoke(url); };
  window.sound = () => new Response(Uint8Array.from(atob("${opusFile().toString("base64")}"), c => c.charCodeAt(0)),
    {headers:{"content-type":"audio/ogg"}});
  window.fetch = async (path, init) => {
    if (path.includes("/messages?")) return Response.json({ok:true,data});
    if (path.includes("/images/")) {
      const canvas = document.createElement("canvas");
      canvas.width = 160; canvas.height = 64;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#28425b"; ctx.fillRect(0,0,160,64);
      ctx.fillStyle = "#8ddbc5";
      [12,30,24,48,32,8,22,40,20,14,26,16].forEach((h,i) => ctx.fillRect(10+i*12,32-h/2,7,h));
      return new Response(await new Promise(done => canvas.toBlob(done)), {headers:{"content-type":"image/png"}});
    }
    requests.push(path);
    window.signal = init.signal;
    return window.answer();
  };
  window.renderRows = async (omit = false) => {
    const {messages} = await listHistoryMessages("fixture","sample");
    root.render(React.createElement(HistoryConversationView, {conversation:{
      session:{id:"sample",machine:"fixture",provider:"codex"},messages:omit ? messages.slice(1) : messages,
      latestMessagePaging:true,loading:false,viewportRef:{current:null}},onJumpToLatest(){}}));
  };
  window.players = () => [...document.querySelectorAll(".conversation-audio")];
  window.button = (i=0) => players()[i].querySelector("button");
  window.media = (i=0) => players()[i].querySelector("audio");
  window.seek = () => players()[0].querySelector("input");
  renderRows();
`;

test("conversation audio loads on demand and follows the lifetime of its user row", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const built = await build({configFile:false, logLevel:"silent", resolve:{conditions:["source"]},
    define:{"process.env.NODE_ENV":JSON.stringify("production")}, plugins:[react(), {
      name:"audio-fixture",
      resolveId(id) { if (id.endsWith("audio-fixture")) return "\0audio-fixture"; },
      load(id) { if (id === "\0audio-fixture") return entry; },
    }], build:{write:false,target:"esnext",lib:{entry:"audio-fixture", name:"AudioFixture", formats:["iife"]}}});
  const output = Array.isArray(built) ? built[0] : built;
  assert.ok(output && "output" in output);
  const script = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const dir = mkdtempSync(join(tmpdir(),"conversation-audio-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const css = ["styles.css","ConversationImages.css"].map(name =>
    readFileSync(new URL(`../src/${name}`,import.meta.url),"utf8")).join("\n");
  const file = join(dir,"audio.html");
  writeFileSync(file,`<!doctype html><style>${css}#root{height:100vh}</style><div id="root"></div><script>${script}</script>`);
  const page = await launchPage();
  t.after(() => page.close());
  const evaluate = page.evaluate;
  async function waitFor(condition: string) {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(`Boolean(${condition})`)) return;
      await sleep(50);
    }
    assert.fail(`${condition} failed. Page text: ${await evaluate("document.body.innerText")}`);
  }
  await page.navigate(pathToFileURL(file).href);
  await waitFor('document.querySelector("[data-history-message-id=plain]")');
  async function layouts() {
    for (const theme of ["paper","dark"]) for (const width of [384,1280]) {
      await page.setViewport(width,480,1);
      await evaluate(`document.documentElement.dataset.theme="${theme}"`);
      await evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))");
      assert.equal(await evaluate(`innerWidth === ${width} && document.documentElement.scrollWidth <= innerWidth &&
        players().every(p => p.scrollWidth <= p.clientWidth && p.getBoundingClientRect().right <= innerWidth)`),true);
      assert.equal(await evaluate(`{ const probe = document.createElement("span");
        probe.style.color = "var(--accent)"; document.body.append(probe);
        const matches = getComputedStyle(seek()).accentColor === getComputedStyle(probe).color;
        probe.remove(); matches }`),true);
      if (process.env.AUDIO_EVIDENCE) writeFileSync(join(process.env.AUDIO_EVIDENCE,`${theme}-${width}.png`),await page.screenshot());
    }
  }

  assert.deepEqual(await evaluate("players().map(p => p.closest('article').dataset.historyMessageId)"),["user-row","user-row"]);
  assert.match(await evaluate<string>("players()[0].innerText"),/voice-0001.ogg.*12.1 KB/s);
  assert.match(await evaluate<string>("players()[1].innerText"),/voice-0002.wav/);
  assert.deepEqual(await evaluate("requests"),[]);
  await evaluate("window.answer = () => new Promise(resolve => window.finish = resolve); button().focus()");
  await page.pressEnter();
  await waitFor("requests.length");
  await evaluate("button().click(); finish(sound())");
  await waitFor("seek() && media().currentTime > 1 && players()[0].innerText.includes('0:01')");
  assert.deepEqual(await evaluate("requests"),[`/api/history/sessions/fixture/sample/audio/${JSON.parse(fixture).messages[0].audio[0].id}`]);
  assert.equal(await evaluate("button().ariaLabel"),"Pause voice-0001.ogg");
  assert.equal(await evaluate("seek().ariaLabel"),"Seek voice-0001.ogg");
  await evaluate("window.first = media(); window.position = first.currentTime; renderRows()");
  await waitFor("first.currentTime > position + 0.3");
  assert.equal(await evaluate("media() === first && !first.paused && first.src.startsWith('blob:')"),true);
  await evaluate("button().focus()");
  await page.pressSpace();
  await waitFor("first.paused");
  await evaluate("seek().value = 4; seek().dispatchEvent(new Event('input',{bubbles:true}))");
  await waitFor("first.currentTime === 4 && players()[0].innerText.includes('0:04 / 0:08')");
  await layouts();
  for (const [reported, seekable] of [[7.5,false],[9,false],[Infinity,false],[8.49,true]] as const) {
    await evaluate(`Object.defineProperty(first,"duration",{configurable:true,value:${reported}});
      first.dispatchEvent(new Event("durationchange"))`);
    await waitFor(`!!seek() === ${seekable} && players()[0].innerText.includes("0:08")`);
  }
  await evaluate("button().click()");
  await waitFor("!first.paused");
  await evaluate("window.answer = sound; button(1).click()");
  await waitFor("!media(1).paused && first.paused");
  assert.equal(await evaluate("requests.length"),2);
  await evaluate("window.second = media(1); window.urls = [first.src,second.src]; renderRows(true)");
  await waitFor("second.paused && urls.every(url => revoked.includes(url))");
  async function reset() {
    await evaluate("renderRows(true)");
    await waitFor("players().length === 0");
    await evaluate("renderRows()");
    await waitFor("players().length === 2");
  }
  await reset();
  await evaluate("window.answer = () => new Promise(() => {}); button().click()");
  await waitFor("button().innerText === 'Loading'");
  await evaluate("renderRows(true)");
  await waitFor("signal.aborted");

  for (const [status, error, message] of [
    [404,{code:"history-audio-deleted"},"The file was deleted"],
    [404,{code:"history-audio-not-found"},"The audio is not available"],
    [404,{message:"history session not found"},"The audio is not available"],
    [422,{reason:"outside-allowed-roots"},"The file is outside the folders this session may play from"],
    [422,{reason:"unsupported-type"},"The file type is not supported"],
    [422,{reason:"too-large"},"The file is too large"],
    [422,{reason:"source-changed"},"The file changed after it was sent"],
    [422,{reason:"unknown"},"The audio is not available"],
  ] as const) {
    await reset();
    await evaluate(`window.answer = () => Response.json(${JSON.stringify({error})},{status:${status}}); button().click()`);
    await waitFor(`!button() && players()[0].innerText.includes(${JSON.stringify(message)})`);
  }
  await reset();
  await evaluate("window.answer = () => new Response(null,{status:502}); button().click()");
  await waitFor("button().innerText === 'Retry' && players()[0].innerText.includes('Temporary failure')");
  await evaluate("window.beforeRetry = requests.length; window.answer = () => Promise.reject(new TypeError('offline')); button().click()");
  await waitFor("requests.length === beforeRetry + 1 && button().innerText === 'Retry'");
  await evaluate(`window.shortenDeadline = true;
    window.answer = () => new Promise((resolve,reject) => signal.addEventListener("abort",() => reject(signal.reason)));
    button().click()`);
  await waitFor("signal.aborted && button().innerText === 'Retry'");
  assert.equal(await evaluate("deadline"),30000);
  await evaluate("window.shortenDeadline = false; window.answer = sound; button().click()");
  await waitFor("!media().paused");
  await evaluate("media().dispatchEvent(new Event('error'))");
  const unsupported = `!button() && players()[0].innerText.includes("Can't play this audio on this device")`;
  await waitFor(unsupported);
  await reset();
  await evaluate("window.answer = () => new Response('data',{headers:{'content-type':'audio/unknown'}}); button().click()");
  await waitFor(unsupported);

  await t.test("a native read ignoring abort cannot hold the player or publish late bytes", async () => {
    await reset();
    await evaluate(`window.count = created.length; window.deadline = 0; window.shortenDeadline = true;
      window.answer = () => new Promise(resolve => window.late = resolve); button().click()`);
    await waitFor("signal.aborted && button().innerText === 'Retry'");
    assert.equal(await evaluate("deadline"),30000);
    await evaluate("late(sound()); new Promise(done => setTimeout(done, 50))");
    assert.equal(await evaluate("button().innerText === 'Retry' && created.length === count"),true);
    await evaluate("window.shortenDeadline = false; button().click(); renderRows(true)");
    await waitFor("players().length === 0 && signal.aborted");
    await evaluate("late(sound()); new Promise(done => setTimeout(done, 50))");
    assert.equal(await evaluate("created.length === count"),true);
  });

  await t.test("a blocked play can be retried from the loaded file", async () => {
    await reset();
    await evaluate(`window.count = requests.length; window.answer = sound;
      media().play = async function() { delete this.play; throw new DOMException("gesture","NotAllowedError"); };
      button().click()`);
    await waitFor("media().src && !Object.hasOwn(media(),'play') && (seek() || !button())");
    assert.equal(await evaluate("button()?.innerText"),"Play");
    await evaluate("button().click()");
    await waitFor("!media().paused");
    assert.equal(await evaluate("requests.length === count + 1"),true);
  });

  for (const first of [0,1]) await t.test(`last press wins when file ${first} loads first`, async () => {
    await reset();
    await evaluate(`window.complete = []; window.answer = () => new Promise(resolve => complete.push(resolve));
      button().click(); button(1).click(); complete[${first}](sound())`);
    await waitFor(`media(${first}).readyState >= 1 && button(${first}).innerText !== "Loading"`);
    assert.equal(await evaluate("media().paused"),true);
    await evaluate(`complete[${1-first}](sound())`);
    await waitFor("media().readyState >= 1 && media(1).readyState >= 1");
    assert.equal(await evaluate("media().paused && !media(1).paused"),true);
    await waitFor("button().innerText === 'Play' && button(1).innerText === 'Pause'");
  });

  await t.test("command-like user text keeps both audio players idle until Play", async () => {
    const text = "/compact summarize voice-0001.ogg";
    const before = await evaluate("requests.length");
    await evaluate(`rows.messages = [{...rows.messages[0], id:"command-audio", text:${JSON.stringify(text)}}]; renderRows()`);
    const row = 'document.querySelector("[data-history-message-id=command-audio]")';
    await waitFor(row);
    assert.equal(await evaluate(`${row}.querySelectorAll(".conversation-audio").length`),2);
    assert.ok((await evaluate<string>(`${row}.innerText`)).includes(text));
    assert.equal(await evaluate("requests.length"),before);
  });

  await t.test("audio-only and mixed user messages keep their visible bubble on phones", async () => {
    await page.setViewport(384,832,1);
    await evaluate(`const file = rows.messages[0].audio[0];
      rows.messages = ["","", "Audio with a preview"].map((text,i) => ({
        id:"mixed-"+i, role:"user", text, audio:[file],
        images:i ? [{id:file.id.replace(".0.0.",".0."+i+".")}]:[]
      })); renderRows()`);
    await waitFor("players().length === 3 && [...document.querySelectorAll('article img')].filter(img => img.naturalWidth === 160).length === 2");
    for (const theme of ["paper","dark"]) {
      await evaluate(`document.documentElement.dataset.theme="${theme}"`);
      await evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))");
      assert.equal(await evaluate(`players().every(p => {
        const bubble = p.closest(".history-bubble"), r = p.getBoundingClientRect();
        const label = bubble.querySelector(".history-image-label");
        if (label && getComputedStyle(label).color !== getComputedStyle(p).color) return false;
        return !bubble.classList.contains("is-image-only") && getComputedStyle(bubble).backgroundColor !== "rgba(0, 0, 0, 0)"
          && r.left >= 0 && r.right <= innerWidth && p.scrollWidth <= p.clientWidth && p.querySelector("button").offsetHeight > 0;
      }) && document.body.innerText.includes("Audio with a preview")`),true);
      if (process.env.AUDIO_EVIDENCE) writeFileSync(join(process.env.AUDIO_EVIDENCE,`mixed-${theme}-384.png`),await page.screenshot());
    }
  });
});
