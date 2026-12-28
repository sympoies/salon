import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { runHeadlessChrome } from "./support/browserProfile.ts";

// A real conversation view, with a synthetic daemon refusal and no file access.
test("image refusals and external links fit phone and desktop conversations",async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const bundled = await build({configFile:false,logLevel:"silent",resolve:{conditions:["source"]},
    define:{"process.env.NODE_ENV":JSON.stringify("production")},plugins:[react(),{
      name:"image-refusal-fixture",
      resolveId(id) { if (id.endsWith("image-refusal-fixture")) return "\0image-refusal-fixture"; },
      load(id) {
        if (id !== "\0image-refusal-fixture") return;
        return `import React from 'react';import {createRoot} from 'react-dom/client';
          import {HistoryConversationView} from '/src/HistoryConversation.tsx';
          const requests=[];const scenario=window.scenario;const external=scenario ? scenario.source : window.externalImages;const count=scenario?1:external?6:1;
          window.fetch=async path=>{requests.push(path);const remote=path.includes('/remote-image/');return new Response(JSON.stringify({ok:false,error:{
            code:remote?'remote-image-unavailable':'history-image-unavailable',...(scenario?{reason:remote?scenario.reason:'remote-url-not-fetched'}:external?{}:{reason:'outside-allowed-roots'})}}),{status:422})};
          window.IntersectionObserver=class{constructor(cb){this.cb=cb}observe(){this.cb([{isIntersecting:true}])}disconnect(){}};
          createRoot(document.querySelector('#root')).render(React.createElement(HistoryConversationView,{
            conversation:{session:{id:'sample',machine:'fixture',provider:'codex'},
              messages:[{id:'reply',role:'assistant',text:external?Array.from({length:count},(_,i)=>'![](https://images.example.invalid/chart-'+i+'.png)').join(' '):'![](/restricted/mock.png)',
                images:Array.from({length:count},(_,i)=>({id:'a'.repeat(16)+'.0.'+i+'.'+'b'.repeat(32),origin:external?'tool_result':undefined}))}],
              latestMessagePaging:true,loading:false,viewportRef:{current:null}},onJumpToLatest(){}}));
          const inspect=()=>{
            const statuses=[...document.querySelectorAll('.conversation-image-thumbnail [role=status]')];
            if(statuses.length!==count || statuses.some(s=>s.textContent==='Loading image…')){setTimeout(inspect,10);return}
            const status=statuses[0],button=status.closest('.conversation-image-thumbnail'),s=status.getBoundingClientRect(),b=button.getBoundingClientRect();
            const links=[...document.querySelectorAll('.conversation-image-thumbnail a')];
            parent.document.querySelector('#result').textContent=JSON.stringify({external,text:status.textContent,statuses:statuses.map(s=>s.textContent),links:links.map(a=>a.href),
              linksFit:links.every(a=>{const r=a.getBoundingClientRect(),b=a.closest('.conversation-image-thumbnail').getBoundingClientRect();return r.left>=b.left && r.right<=b.right && r.top>=b.top && r.bottom<=b.bottom}),
              privatePathVisible:document.querySelector('#root').innerHTML.includes('/restricted/'),requests,width:innerWidth,height:b.height,
              fits:s.left>=b.left && s.right<=b.right && s.top>=b.top && s.bottom<=b.bottom,
              overflow:document.documentElement.scrollWidth>innerWidth});
          };inspect();`;
      },
    }],build:{write:false,minify:false,target:"esnext",lib:{entry:"image-refusal-fixture",name:"ImageRefusalFixture",formats:["iife"]}}});
  const output = Array.isArray(bundled) ? bundled[0] : bundled;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = ["styles.css","ConversationImages.css"].map(name => readFileSync(new URL(`../src/${name}`,import.meta.url),"utf8")).join("\n");
  const temp = mkdtempSync(join(tmpdir(),"image-refusal-"));
  const evidence = process.env.AGENT_CONSOLE_UI_SCREENSHOT_DIR;
  const measurements: Array<{external:boolean;statuses:string[];links:string[];linksFit:boolean;text:string;privatePathVisible:boolean;requests:string[];width:number;height:number;fits:boolean;overflow:boolean}> = [];
  try {
    for (const external of [false,true]) for (const width of [390,600,601,1280]) {
      const frame = `<!doctype html><html data-theme="dark"><style>${css}html,body{margin:0}#root{height:800px}</style><div id="root"></div><script>window.externalImages=${external};${code}</script></html>`;
      const file = join(temp,`refusal-${external ? "remote" : "local"}-${width}.html`);
      writeFileSync(file,`<!doctype html><style>body{margin:0}iframe{border:0;display:block}</style><pre id="result" style="display:none"></pre>
        <iframe width="${width}" height="800"></iframe><script>document.querySelector('iframe').srcdoc=${JSON.stringify(frame).replaceAll("<","\\u003c")}</script>`);
      if (evidence) mkdirSync(evidence,{recursive:true});
      const browser = runHeadlessChrome(["--hide-scrollbars","--allow-file-access-from-files",
        `--window-size=${Math.max(800,width)},900`,"--virtual-time-budget=5000",...(evidence ? [`--screenshot=${join(evidence,`refusal-${external ? "remote" : "local"}-${width}.png`)}`] : []),"--dump-dom",`file://${file}`],
      {timeout:20000});
      assert.equal(browser.status,0,browser.error?.message ?? browser.stderr);
      const json = browser.stdout.match(/<pre id="result"[^>]*>(.+?)<\/pre>/s)?.[1];
      assert.ok(json,"conversation publishes its loaded fallback");
      const measured = JSON.parse(json.replaceAll("&quot;",'"').replaceAll("&amp;","&").replaceAll("&lt;","<").replaceAll("&gt;",">"));
      assert.equal(measured.width,width);
      if (evidence) writeFileSync(join(evidence,`refusal-${external ? "remote" : "local"}-${width}.json`),JSON.stringify(measured,null,2));
      measurements.push(measured);
    }
    // The longest text, and the tallest tile: a transient reason also has a Retry button.
    // conversationImages.test.ts checks every reason.
    for (const [reason,expected,source,width] of [
      ["access-denied","Access denied or authentication required",false,390], ["access-denied","Access denied or authentication required",false,1280],
      ["access-denied","Access denied or authentication required",true,390], ["access-denied","Access denied or authentication required",true,1280],
      ["upstream-status","Image server refused the request",true,390],
    ] as const) {
      const scenario = {reason,source};
      const frame = `<!doctype html><html data-theme="dark"><style>${css}html,body{margin:0}#root{height:800px}</style><div id="root"></div><script>window.scenario=${JSON.stringify(scenario)};${code}</script></html>`;
      const file = join(temp,`case-${reason}-${source}-${width}.html`);
      writeFileSync(file,`<!doctype html><style>body{margin:0}iframe{border:0;display:block}</style><pre id="result" style="display:none"></pre>
        <iframe width="${width}" height="800"></iframe><script>document.querySelector('iframe').srcdoc=${JSON.stringify(frame).replaceAll("<","\\u003c")}</script>`);
      const browser = runHeadlessChrome(["--hide-scrollbars","--allow-file-access-from-files",
        `--window-size=${Math.max(800,width)},900`,"--virtual-time-budget=5000","--dump-dom",`file://${file}`],{timeout:20000});
      assert.equal(browser.status,0,browser.error?.message ?? browser.stderr);
      const json = browser.stdout.match(/<pre id="result"[^>]*>(.+?)<\/pre>/s)?.[1];
      assert.ok(json,`${reason} publishes its fallback`);
      const result = JSON.parse(json.replaceAll("&quot;",'"').replaceAll("&amp;","&").replaceAll("&lt;","<").replaceAll("&gt;",">"));
      assert.ok(result.text.includes(expected),`${reason}, source ${source}, ${width}px: ${result.text}`);
      assert.ok(result.height < 96 && result.linksFit && !result.overflow,`${reason}, source ${source}, ${width}px fits: height=${result.height} linksFit=${result.linksFit} overflow=${result.overflow}`);
      assert.equal(result.links.length,source ? 1 : 0);
      assert.ok(result.requests.every((path: string) => path.startsWith("/api/history/")),"no browser request to external source");
    }
    for (const measured of measurements) {
      assert.equal(measured.text,measured.external ? "Image unavailable" : "Not shared: outside the session folder · mock.png",`${measured.width}px fallback`);
      assert.ok(measured.height < 96, `${measured.width}px compact placeholder`);
      assert.equal(measured.linksFit,true);
      assert.equal(measured.statuses.length,measured.external ? 6 : 1);
      assert.deepEqual(measured.links,measured.external ? Array.from({length:6},(_,i) => `https://images.example.invalid/chart-${i}.png`) : []);
      assert.equal(measured.privatePathVisible,false);
      assert.equal(measured.fits,true,`${measured.width}px fallback fits the thumbnail`);
      assert.equal(measured.overflow,false);
      assert.deepEqual([...measured.requests].sort(),Array.from({length:measured.external ? 6 : 1},(_,i) => `/api/history/sessions/fixture/sample/images/${"a".repeat(16)}.0.${i}.${"b".repeat(32)}`).sort());
    }
  } finally { rmSync(temp,{recursive:true,force:true}); }
});
