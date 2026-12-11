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

const REASONING = "Root cause found: the board page drops the continuity grant while the session list reconciles. ".repeat(4);
const WIDTHS = [390, 1280] as const;
const MODES = ["collapsed", "expanded"] as const;

// Each assistant message follows a user message, so it opens a turn with the agent
// badge. The last one continues the turn and has no badge.
const FIXTURE = `import React from 'react'; import {createRoot} from 'react-dom/client';
  import {HistoryConversationView} from '/src/HistoryConversation.tsx';
  import {syncPhoneTier} from '/src/phoneTier.ts'; import '/src/styles.css';
  syncPhoneTier();
  const thinking=${JSON.stringify(REASONING)};
  const tool=id=>[{kind:'tool_call',id:id+'-item',call_id:id,name:'exec_command',input_summary:JSON.stringify({cmd:'pnpm --filter @agent-console/ui test -- --reporter spec '+'x'.repeat(120)}),status:'ok'}];
  const user=id=>({id,role:'user',text:'Go on.'});
  const messages=[
    user('u1'),
    {id:'answer',role:'assistant',text:thinking+'\\nAnswer one.',text_parts:[{text:thinking,presentation:'summary'},{text:'Answer one.'}]},
    user('u2'),
    {id:'tools',role:'assistant',text:thinking,text_parts:[{text:thinking,presentation:'summary'}],tool_parts:tool('t1')},
    user('u3'),
    {id:'both',role:'assistant',text:thinking+'\\n'+thinking+'\\nAnswer two.',text_parts:[{text:thinking,presentation:'summary'},{text:thinking,presentation:'summary'},{text:'Answer two.'}],tool_parts:tool('t2')},
    {id:'continued',role:'assistant',text:thinking+'\\nAnswer three.',text_parts:[{text:thinking,presentation:'summary'},{text:'Answer three.'}]},
    user('u4'),
    {id:'only',role:'assistant',text:thinking,text_parts:[{text:thinking,presentation:'summary'}]},
    user('u5'),
    {id:'toolrow',role:'assistant',text:'',tool_parts:tool('t3')},
    user('u6'),
    {id:'output',role:'assistant',text:thinking,text_parts:[{text:thinking,presentation:'summary'}],images:[{id:'a'.repeat(16)+'.0.0.'+'b'.repeat(32),origin:'tool_result'}]},
  ].map(message=>({...message,timestamp:'2026-01-01T12:00:00Z'}));
  const conversation={session:{id:'fixture',machine:'fixture',provider:'codex'},latestMessagePaging:false,loading:false,
    viewportRef:{current:null},messages,messagePage:0,messagePageCursors:[]};
  createRoot(document.querySelector('#root')).render(React.createElement('section',null,
    React.createElement(HistoryConversationView,{conversation,onJumpToLatest(){}})));
  const box=element=>{const rect=element.getBoundingClientRect();return {left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom,width:rect.width};};
  setTimeout(()=>{
    const articles=Object.fromEntries([...document.querySelectorAll('article[data-history-message-id]')]
      .filter(article=>article.classList.contains('is-assistant'))
      .map(article=>{
        const style=getComputedStyle(article);
        const outer=box(article);
        return [article.dataset.historyMessageId,{
          time:article.querySelector(':scope > time')?box(article.querySelector(':scope > time')):null,
          line:(row=>row?{top:row.getBoundingClientRect().top,bottom:row.getBoundingClientRect().bottom}:null)(article.querySelector(':scope > .conversation-tools')||article.querySelector(':scope > .history-summary')),
          badge:article.querySelector(':scope > .agent-badge')?box(article.querySelector(':scope > .agent-badge')):null,
          contentRight:outer.right-parseFloat(style.paddingRight),
          fits:article.scrollWidth<=article.clientWidth+0.5,
          open:[...article.querySelectorAll(':scope > .history-summary')].map(fold=>fold.open),
          rows:[...article.querySelectorAll(':scope > :is(.history-summary, .history-bubble, .conversation-tools)')]
            .map(row=>({kind:row.classList.contains('history-summary')?'thinking':row.classList.contains('history-bubble')?'bubble':'tools',...box(row)})),
        }];
      }));
    window.publish({overflow:document.documentElement.scrollWidth>innerWidth,articles});
  },300);`;

test("Thinking rows start in the message content column", async t => {
  assert.equal(hasHeadlessChrome(), true, "headless Chrome is required");
  const built = await build({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false, logLevel: "silent", resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "thinking-row-column-fixture",
      resolveId(id) { if (id.endsWith("thinking-row-column-fixture")) return "\0thinking-row-column-fixture"; },
      load(id) { if (id !== "\0thinking-row-column-fixture") return; return FIXTURE; },
    }],
    build: { write: false, minify: false, target: "esnext", lib: { entry: "thinking-row-column-fixture", name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(built) ? built[0] : built;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => String(item.source)).join("\n");
  const temp = mkdtempSync(join(tmpdir(), "thinking-row-column-"));
  const evidence = process.env.SALON_UI_EVIDENCE_DIR;
  if (evidence) mkdirSync(evidence, { recursive: true });
  try {
    for (const width of WIDTHS) for (const mode of MODES) {
      const height = 1600;
      const name = `thinking-row-column-${width}-${mode}`;
      const file = join(temp, `${name}.html`);
      const frame = `<!doctype html><html data-theme="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}html,body{margin:0}#root{padding:12px}.history-messages{height:auto;overflow:visible}</style><div id="root"></div><script>window.publish=value=>parent.document.querySelector('#result').textContent=JSON.stringify(value);window.onerror=error=>window.publish({error:String(error)});localStorage.setItem('ac.thinkingBlocks',${JSON.stringify(mode)});${code.replaceAll("</script", "<\\/script")}</script>`;
      writeFileSync(file, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0}iframe{border:0;display:block}</style><iframe width="${width}" height="${height}"></iframe><pre id="result" hidden></pre><script>document.querySelector('iframe').srcdoc=${JSON.stringify(frame).replaceAll("<", "\\u003c")}</script>`);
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
        const expectedKinds: Record<string, string[]> = {
          answer: ["thinking", "bubble"],
          tools: ["thinking", "tools"],
          both: ["thinking", "thinking", "bubble", "tools"],
          continued: ["thinking", "bubble"],
          only: ["thinking"],
          toolrow: ["tools"],
          output: ["thinking"],
        };
        // Collect every layout failure so one run shows all affected cases.
        const failures: string[] = [];
        const check = (ok: boolean, message: string) => { if (!ok) failures.push(message); };
        // A continuation message has no badge; its rows mark the content column.
        const contentLeft: number = result.articles.continued?.rows.at(-1)?.left;
        for (const [id, kinds] of Object.entries(expectedKinds)) {
          const article = result.articles[id];
          assert.ok(article, `${id} renders`);
          assert.deepEqual(article.rows.map((row: { kind: string }) => row.kind), kinds, `${id} renders its rows`);
          assert.deepEqual(article.open, article.open.map(() => mode === "expanded"), `${id} Thinking rows follow the ${mode} setting`);
          assert.equal(Boolean(article.badge), id !== "continued", `${id} badge`);
          check(article.fits, `${id}: horizontal overflow inside the message`);
          const lefts = article.rows.map((row: { kind: string; left: number }) => `${row.kind}@${Math.round(row.left)}`).join(", ");
          const left = article.rows.at(-1).left;
          check(article.rows.every((row: { left: number }) => Math.abs(row.left - left) < 0.5), `${id}: rows start at different offsets (${lefts})`);
          if (article.badge) check(article.rows.every((row: { left: number }) => row.left >= article.badge.right), `${id}: a row starts in the badge column (${lefts}; badge right ${Math.round(article.badge.right)})`);
          check(Math.abs(left - contentLeft) < 0.5, `${id}: content column ${Math.round(left)} differs from ${Math.round(contentLeft)}`);
          const widest = Math.max(...article.rows.filter((row: { kind: string }) => row.kind !== "bubble").map((row: { right: number }) => row.right));
          for (const row of article.rows) {
            check(row.right <= article.contentRight + 0.5, `${id}: ${row.kind} ends past the message`);
            if (row.kind === "thinking") check(Math.abs(row.right - widest) < 0.5, `${id}: Thinking is narrower than the content column (width ${Math.round(row.width)})`);
          }
        }
        // A Thinking-only row keeps its timestamp on the content line, in the same time
        // column as a tool row and a Thinking + tools row.
        const times = ["only", "tools", "toolrow"].map(id => ({ id, ...result.articles[id] }));
        for (const { id, time, line, rows } of times) {
          check(Boolean(time), `${id}: has a timestamp`);
          if (!time) continue;
          check(time.top < line.bottom && time.bottom > line.top, `${id}: timestamp wraps below its row (time top ${Math.round(time.top)}, row bottom ${Math.round(line.bottom)})`);
          check(Math.abs(time.right - times[2].time.right) < 0.5, `${id}: timestamp right edge ${Math.round(time.right)} differs from tool row ${Math.round(times[2].time.right)}`);
          check(Math.abs(time.left - times[2].time.left) < 0.5, `${id}: timestamp column ${Math.round(time.left)} differs from tool row ${Math.round(times[2].time.left)}`);
          check(rows.at(-1).right <= time.left, `${id}: content runs under the timestamp column`);
        }
        assert.deepEqual(failures, [], "Thinking rows share the content column");
      });
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
