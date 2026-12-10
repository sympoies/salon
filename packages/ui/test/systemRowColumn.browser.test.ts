import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { hasHeadlessChrome } from "./support/browserLayout.ts";

const WIDTHS = [390, 1280] as const;
const STATES = ["collapsed", "expanded"] as const;
const BODY = `Synthetic report body. ${"The fixture keeps this line long enough to truncate. ".repeat(4)}\n\nA second paragraph.`;
const NOTICE = `<!-- agent-notice:v1 kind=mailbox source=fixture id=sample-1 -->\n\n${BODY}`;

// System rows sit between ordinary turns: a mailbox read event, a session notice,
// a context compaction and a runtime command.
const FIXTURE = `import React from 'react'; import {createRoot} from 'react-dom/client';
  import {HistoryConversationView} from '/src/HistoryConversation.tsx';
  import {syncPhoneTier} from '/src/phoneTier.ts'; import '/src/styles.css';
  syncPhoneTier();
  const notice=${JSON.stringify(NOTICE)};
  const mailbox={schema_version:'agent-session.mailbox-read-event.v1',message_id:'m-1',sender:{kind:'session',machine:'fixture',session_id:'sender'},
    category:'report',state:'read',read_at:null,acknowledged_at:null,revision:1,availability:'complete',body_prefix:'none'};
  const messages=[
    {id:'user',role:'user',text:'Go on.'},
    {id:'answer',role:'assistant',text:'Synthetic agent reply.'},
    {id:'mailbox',role:'user',row_class:'notice',text:notice,mailbox},
    {id:'notice',role:'user',row_class:'notice',text:notice},
    {id:'compaction',role:'user',row_class:'compaction',text:'Synthetic compaction summary.'},
    {id:'command',role:'user',row_class:'runtime_command',text:'/compact keep focus'},
    {id:'next',role:'assistant',text:'Conversation continues.'},
  ].map(message=>({...message,timestamp:'2026-01-01T12:00:00Z'}));
  createRoot(document.querySelector('#root')).render(React.createElement(HistoryConversationView,{conversation:{
    session:{machine:'fixture',id:'sample',provider:'codex'},messages,latestMessagePaging:true,loading:false,viewportRef:{current:null}},onJumpToLatest(){}}));
  const pause=()=>new Promise(resolve=>setTimeout(resolve,150));
  const box=element=>{const rect=element.getBoundingClientRect();return {left:rect.left,right:rect.right};};
  (async()=>{await pause();
    if(parent.captureState==='expanded'){
      for(const fold of document.querySelectorAll('article.is-notice details:not([open])'))fold.querySelector('summary').click();
      for(const toggle of document.querySelectorAll('article.is-notice .session-notice-toggle[aria-expanded="false"]'))toggle.click();
      await pause();
    }
    const article=id=>document.querySelector('article[data-history-message-id="'+id+'"]');
    const bubble=article('answer').querySelector(':scope > .history-bubble');
    const answer=article('answer');
    window.publish({
      overflow:document.documentElement.scrollWidth>innerWidth,
      bubble:box(bubble),
      contentRight:box(answer).right-parseFloat(getComputedStyle(answer).paddingRight),
      rows:['mailbox','notice','compaction','command'].map(id=>{
        const row=article(id); const first=row?.firstElementChild;
        return {id,found:Boolean(first),open:Boolean(row?.querySelector('details[open], [aria-expanded="true"]')),
          fits:row?row.scrollWidth<=row.clientWidth+0.5:false,...(first?box(first):{})};
      }),
    });
  })().catch(error=>window.publish({error:String(error)}));`;

test("system rows start in the bubble column", async t => {
  assert.equal(hasHeadlessChrome(), true, "headless Chrome is required");
  const built = await build({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false, logLevel: "silent", resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "system-row-column-fixture",
      resolveId(id) { if (id.endsWith("system-row-column-fixture")) return "\0system-row-column-fixture"; },
      load(id) { if (id !== "\0system-row-column-fixture") return; return FIXTURE; },
    }],
    build: { write: false, minify: false, target: "esnext", lib: { entry: "system-row-column-fixture", name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(built) ? built[0] : built;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => String(item.source)).join("\n");
  const temp = mkdtempSync(join(tmpdir(), "system-row-column-"));
  const evidence = process.env.SALON_UI_EVIDENCE_DIR;
  if (evidence) mkdirSync(evidence, { recursive: true });
  try {
    for (const width of WIDTHS) for (const state of STATES) {
      const height = 1400;
      const name = `system-row-column-${width}-${state}`;
      const file = join(temp, `${name}.html`);
      const frame = `<!doctype html><html data-theme="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}html,body{margin:0}#root{padding:12px}.history-messages{height:auto;overflow:visible}</style><div id="root"></div><script>window.publish=value=>parent.document.querySelector('#result').textContent=JSON.stringify(value);window.onerror=error=>window.publish({error:String(error)});${code.replaceAll("</script", "<\\/script")}</script>`;
      writeFileSync(file, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0}iframe{border:0;display:block}</style><iframe width="${width}" height="${height}"></iframe><pre id="result" hidden></pre><script>window.captureState=${JSON.stringify(state)};document.querySelector('iframe').srcdoc=${JSON.stringify(frame).replaceAll("<", "\\u003c")}</script>`);
      const browser = spawnSync(process.env.CHROME_BIN ?? "google-chrome", [
        "--headless", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", "--allow-file-access-from-files",
        `--window-size=${Math.max(width, 800)},${height}`, "--virtual-time-budget=5000",
        ...(evidence ? [`--screenshot=${join(evidence, `${name}.png`)}`] : []), "--dump-dom", `file://${file}`,
      ], { encoding: "utf8", timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
      assert.equal(browser.status, 0, browser.error?.message ?? browser.stderr);
      const json = browser.stdout.match(/<pre id="result"[^>]*>(.+?)<\/pre>/s)?.[1];
      assert.ok(json, "browser publishes layout measurements");
      const entities: Record<string, string> = { quot: '"', lt: "<", gt: ">", amp: "&" };
      const result = JSON.parse(json.replace(/&(quot|lt|gt|amp);/g, (match, entity: string) => entities[entity] ?? match));
      if (evidence) writeFileSync(join(evidence, `${name}.json`), JSON.stringify(result, null, 2));
      await t.test(name, () => {
        assert.equal(result.error, undefined);
        assert.equal(result.overflow, false, "no horizontal page overflow");
        const failures: string[] = [];
        for (const row of result.rows) {
          assert.equal(row.found, true, `${row.id} renders`);
          if (state === "expanded" && row.id !== "command") assert.equal(row.open, true, `${row.id} expands`);
          if (Math.abs(row.left - result.bubble.left) >= 0.5) failures.push(`${row.id}@${Math.round(row.left)} vs bubble@${Math.round(result.bubble.left)}`);
          if (Math.abs(row.right - result.contentRight) >= 0.5) failures.push(`${row.id} right ${Math.round(row.right)} vs ${Math.round(result.contentRight)}`);
          if (!row.fits) failures.push(`${row.id} overflows its row`);
        }
        assert.deepEqual(failures, [], "system rows share the bubble column and keep their right edge");
      });
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
