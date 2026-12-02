import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { hasHeadlessChrome } from "./support/browserLayout.ts";

// Real component and CSS; raster bytes are generated locally, with no live data.
test("image thumbnails retain their sizing and outgoing metadata stays beside the bubble", async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const bundled = await build({
    resolve:{conditions:["source"]}, configFile:false, logLevel:"silent", define:{"process.env.NODE_ENV":JSON.stringify("production")},
    plugins:[react(),{
      name:"image-bubble-fixture",
      resolveId(id) { if (id.endsWith("image-bubble-fixture")) return "\0image-bubble-fixture"; },
      load(id) {
        if (id !== "\0image-bubble-fixture") return;
        return `import React from 'react';
          import {createRoot} from 'react-dom/client';
          import {HistoryConversationView} from '/src/HistoryConversation.tsx';
          import {sharedOutboxClient} from '/src/sharedOutboxClient.ts';
          import '/src/styles.css';
          const sizes=[[1600,600],[240,400],[32,24]];
          const blobs=sizes.map(([w,h],i)=>{
            const canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
            const c=canvas.getContext('2d');c.fillStyle=['#f8fafc','#172554','#166534'][i];c.fillRect(0,0,w,h);
            c.fillStyle=i===0?'#172554':'white';c.font='40px sans-serif';c.fillText('Synthetic screenshot — full width',24,60);
            for(let x=24;x<w;x+=180)c.fillRect(x,100,120,12);
            return new Blob([Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]),c=>c.charCodeAt(0))],{type:'image/png'});
          });
          window.IntersectionObserver=class {constructor(callback){this.callback=callback}
            observe(){this.callback([{isIntersecting:true}])}disconnect(){}};
          window.fetch=async path=>{
            const index=Number(path.split('/').pop().split('.')[2]);
            const headers={'content-type':'image/png'};
            if(index===0)headers['content-disposition']="inline; filename*=UTF-8''Review%20chart.png";
            return new Response(blobs[index],{headers});
          };
          const image=i=>({id:'a'.repeat(16)+'.0.'+i+'.'+'b'.repeat(32)});
          const messages=[
            {id:'landscape',role:'user',text:'',images:[image(0)]},
            {id:'portrait',role:'user',text:'',images:[image(1)]},
            {id:'labels',role:'user',text:'[Image #1]',images:[{...image(0),original_name:'Design draft.png'}]},
            {id:'source',role:'user',text:'[Image #1]\\n[Image: source: /fixtures/sample.png]',images:[image(1)]},
            {id:'mixed',role:'user',text:'[Image #1] [Image: source: /fixtures/sample.png] Synthetic caption',images:[image(0)]},
            {id:'plain',role:'user',text:'[Image #1]',images:[]},
            {id:'mixed-portrait',role:'user',text:'Synthetic caption',images:[image(1)]},
            {id:'sent',role:'user',text:"'/state/sessions/sample/attachments/stored.png'",images:[{...image(1),origin:'user_attachment'}]},
            {id:'sent-over-response',role:'user',text:"'/state/sessions/sample/attachments/second.png'",images:[{...image(0),origin:'user_attachment'}]},
            {id:'sent-document-image',role:'user',text:"[Image #1]'/state/sessions/sample/attachments/notes.txt'",
              images:[{...image(1),origin:'user_attachment'}]},
          ].map(m=>({...m,timestamp:'2026-01-01T12:00:00'}));
          // A Claude transcript carries no filename; the sending browser's outbox row does (#784).
          // The journal's own reload replaces its rows, so seed again once it has finished.
          const outbox=sharedOutboxClient();
          const seed=()=>outbox.rows.set('sent',{key:'sent',target:{machine:'fixture',id:'sample',incarnation:'inc'},
            attachmentNames:{'/state/sessions/sample/attachments/stored.png':{name:'Sent draft.png',createdAt:Date.now(),intentId:'first'},
              '/state/sessions/sample/attachments/second.png':{name:'Sent over response.png',createdAt:Date.now(),intentId:'second'},
              '/state/sessions/sample/attachments/chart.png':{name:'Review figure.png',createdAt:Date.now(),intentId:'document-image'}},
            snapshot:{items:[{id:'document-image',text:"'/state/sessions/sample/attachments/notes.txt'\\n'/state/sessions/sample/attachments/chart.png'"}]},
            submittedProofs:{'document-image':'sent-document-image'}});
          seed();outbox.ready.then(()=>{seed();outbox.changed()});
          createRoot(document.querySelector('#root')).render(React.createElement(HistoryConversationView,{
            conversation:{session:{machine:'fixture',id:'sample-history'},messages,latestMessagePaging:true,
              loading:false,viewportRef:{current:null}},uploadSessionId:'sample',onJumpToLatest(){}}));
          const wait=(condition,message='fixture did not settle')=>new Promise((resolve,reject)=>{let attempts=200;function check(){if(condition())resolve();
            else if(--attempts)setTimeout(check,10);else reject(Error(message));}check()});
          const rect=node=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height}};
          void (async()=>{try {
            await wait(()=>document.querySelectorAll('.conversation-image-thumbnail img').length===9 &&
              [...document.images].every(img=>img.complete && img.naturalWidth));
            await wait(()=>document.querySelector('article .history-image-label')?.textContent==='Review chart.png',
              'authenticated image filename did not appear');
            const boxes=[...document.querySelectorAll('article')].map(article=>{
              const bubble=article.querySelector('.history-bubble');
              const image=bubble.querySelector('img');const time=article.querySelector('time');
              const style=getComputedStyle(bubble),metadata=getComputedStyle(time);
              return {article:rect(article),bubble:rect(bubble),image:image ? rect(image) : null,time:rect(time), timeCount:article.querySelectorAll('time').length,
                text:rect(bubble.querySelector('.message-markdown')),
                textBackground:getComputedStyle(bubble.querySelector('.message-markdown')).backgroundColor,
                background:style.backgroundColor,border:style.borderWidth,radius:style.borderRadius,
                imageRadius:image ? getComputedStyle(image.parentElement).borderRadius : null,
                caption:bubble.querySelector('.message-markdown').textContent,
                filename:bubble.querySelector('.history-image-label')?.textContent,
                metadataColor:metadata.color,metadataBackground:metadata.backgroundColor};
            });
            window.publishFixtureResult({boxes,
              overflow:document.documentElement.scrollWidth>innerWidth,viewportWidth:innerWidth});
          } catch(error){window.publishFixtureResult({error:String(error)})}})();
        `;
      },
    }],
    build:{write:false,minify:false,target:"esnext",lib:{entry:"image-bubble-fixture",name:"ImageBubbleFixture",formats:["iife"]}},
  });
  const output = Array.isArray(bundled) ? bundled[0] : bundled;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item=>item.type === "chunk").map(item=>item.code).join("\n");
  // Use Vite's emitted CSS order, matching the application entrypoint.
  const css = output.output.filter(item=>item.type === "asset" && item.fileName.endsWith(".css")).map(item=>String(item.source)).join("\n");
  const temp = mkdtempSync(join(tmpdir(),"conversation-image-sizing-"));
  const evidence = process.env.AGENT_CONSOLE_UI_SCREENSHOT_DIR;
  try {
    for (const [width,theme] of [[1440,"dark"],[1440,"paper"],[384,"dark"],[384,"paper"]] as const) {
      const frame = `<!doctype html><html data-theme="${theme}"><style>${css}html,body{margin:0}#measurement{display:none}</style>
        <div id="root"></div><pre id="measurement"></pre><script>
        window.publishFixtureResult=value=>{const json=JSON.stringify(value);document.querySelector('#measurement').textContent=json;parent.postMessage({type:'agent-console-fixture-result',json},'*')};
        window.onerror=message=>window.publishFixtureResult({error:String(message)});${code.replaceAll("</script", "<\\/script")}</script>`;
      const file = join(temp,`fixture-${width}.html`);
      // An iframe gives narrow tests the exact width (Chrome clamps its window).
      writeFileSync(file,`<!doctype html><style>body{margin:0}iframe{border:0}</style><iframe width="${width}" height="3500"></iframe>
        <pre id="result" style="display:none"></pre><script>const frame=document.querySelector('iframe'),result=document.querySelector('#result');
        window.addEventListener('message',event=>{if(event.source===frame.contentWindow&&event.data?.type==='agent-console-fixture-result'&&typeof event.data.json==='string')result.textContent=event.data.json});
        frame.srcdoc=${JSON.stringify(frame).replaceAll("<","\\u003c")}</script>`);
      if (evidence) mkdirSync(evidence,{recursive:true});
      const browser = spawnSync(process.env.CHROME_BIN ?? "google-chrome",[
        "--headless","--disable-gpu","--no-sandbox","--hide-scrollbars","--allow-file-access-from-files",
        `--window-size=${Math.max(width,800)},3600`,"--virtual-time-budget=5000",
        ...(evidence ? [`--screenshot=${join(evidence,`conversation-bubbles-${width}-${theme}.png`)}`] : []),
        "--dump-dom",`file://${file}`,
      ],{encoding:"utf8",timeout:20000,maxBuffer:16*1024*1024});
      assert.equal(browser.status,0,`Chrome did not finish the image fixture: ${browser.error?.message ?? browser.stderr}`);
      const json=browser.stdout.match(/<pre id="result"[^>]*>(.+?)<\/pre>/s)?.[1];
      assert.ok(json,"Chrome dumped the DOM before the image fixture published its result marker");
      const measured=JSON.parse(json.replaceAll("&quot;",'"').replaceAll("&amp;","&").replaceAll("&lt;","<").replaceAll("&gt;",">"));
      if (evidence) writeFileSync(join(evidence,`conversation-bubbles-${width}-${theme}.json`),JSON.stringify(measured,null,2));
      await t.test(`${width}px ${theme} column`,()=>{
        assert.equal(measured.error,undefined);
        assert.equal(measured.viewportWidth,width);
        assert.equal(measured.overflow,false,"attachments never overflow the column");
        for (const box of measured.boxes.slice(0,4)) {
          assert.ok(box.image.x > box.article.x + 10, "user image leaves a left gutter");
          assert.ok(Math.abs(box.image.x + box.image.w - (box.article.x + box.article.w)) < 2, "user image aligns right");
          assert.ok(box.time.x + box.time.w <= box.bubble.x + 1, "image time sits to the left");
          assert.equal(box.timeCount, 1);
          assert.ok(Math.abs(box.bubble.w-box.image.w)<1,"image-only bubble width equals image");
          assert.ok(box.bubble.h>box.image.h,"image label stays in the bubble");
          assert.equal(box.background,"rgba(0, 0, 0, 0)","no colored bubble frame");
          assert.equal(box.border,"0px");
          assert.equal(box.radius,box.imageRadius,"corners match the preview");

        }
        for (const box of measured.boxes.slice(0,4)) assert.equal(box.caption,"","provider labels do not render as captions");
        assert.equal(measured.boxes[1].filename,"Image","a response without name metadata keeps the neutral caption");
        assert.equal(measured.boxes[2].filename,"Design draft.png","the history descriptor name takes precedence");
        assert.equal(measured.boxes[0].filename,"Review chart.png","an image-only row displays the authenticated response filename");
        assert.equal(measured.boxes[9].filename,"Review figure.png","the delivered opaque image keeps its sent filename beside a document");
        assert.equal(measured.boxes[7].filename,"Sent draft.png","a delivered row keeps the name its sender attached");
        assert.equal(measured.boxes[7].caption,"");
        assert.equal(measured.boxes[8].filename,"Sent over response.png","a sent name outranks the authenticated response name");
        assert.equal(measured.boxes[5].caption,"[Image #1]","text without images is unchanged");
        for (const mixed of [measured.boxes[4], measured.boxes[6]]) {
        assert.equal(mixed.timeCount,1);
        assert.ok(mixed.time.x + mixed.time.w <= mixed.bubble.x + 1, "caption time sits to the left of the bubble");
        assert.ok(mixed.image.x > mixed.article.x + 10, "captioned image leaves a left gutter");
        assert.ok(Math.abs(mixed.image.x + mixed.image.w - (mixed.article.x + mixed.article.w)) < 2, "captioned image aligns right");
        assert.equal(mixed.caption,"Synthetic caption","only user words remain in the caption");
        assert.equal(mixed.background,"rgba(0, 0, 0, 0)","mixed image has no colored surrounding frame");
        assert.equal(mixed.border,"0px");
        assert.equal(mixed.textBackground,theme==="dark"?"rgb(42, 84, 140)":"rgb(207, 226, 255)","caption keeps its normal user bubble color");
        assert.ok(mixed.text.w<mixed.image.w,"caption bubble fits text independently of wider image");
        assert.ok(mixed.text.y+mixed.text.h<=mixed.image.y,"image is below the colored text bubble");
        }

      });
    }
  } finally {rmSync(temp,{recursive:true,force:true});}
});
