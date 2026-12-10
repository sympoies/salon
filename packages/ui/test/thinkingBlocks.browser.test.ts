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

const SHORT_REASONING = "Check the example.";
const LONG_REASONING = "Root cause found: the board page drops the continuity grant while the session list reconciles. ".repeat(6);

// One fresh load per storage seed plus two interaction captures; every capture
// runs at desktop and phone width so the preview truncation is width-driven.
const CAPTURES: ReadonlyArray<{ readonly name: string; readonly seed?: string; readonly action: "measure" | "toggle" | "switch"; readonly theme?: string }> = [
  { name: "default", action: "measure" },
  { name: "expanded", seed: "expanded", action: "measure" },
  { name: "collapsed", seed: "collapsed", action: "measure" },
  { name: "collapsed-paper", seed: "collapsed", action: "measure", theme: "paper" },
  { name: "toggle", seed: "collapsed", action: "toggle" },
  { name: "switch", action: "switch" },
];
const WIDTHS = [390, 1280] as const;

const FIXTURE = `import React from 'react'; import {createRoot} from 'react-dom/client';
  import {MailboxRowSettings} from '/src/MailboxRowSettings.tsx';
  import {HistoryConversationView} from '/src/HistoryConversation.tsx';
  import {syncPhoneTier} from '/src/phoneTier.ts'; import '/src/styles.css';
  syncPhoneTier();
  const short=${JSON.stringify(SHORT_REASONING)};
  const long=${JSON.stringify(LONG_REASONING)};
  const messages=[
    {id:'short',role:'assistant',text:short+'\\nAnswer one.',text_parts:[{text:short,presentation:'summary'},{text:'Answer one.'}]},
    {id:'tool',role:'assistant',text:'',tool_parts:[{kind:'tool_call',id:'tool-item',call_id:'tool',name:'exec_command',input_summary:JSON.stringify({cmd:'pnpm test'}),status:'ok'}]},
    {id:'long',role:'assistant',text:long+'\\nAnswer two.',text_parts:[{text:long,presentation:'summary'},{text:'Answer two.'}]},
  ].map(message=>({...message,timestamp:'2026-01-01T12:00:00Z'}));
  const conversation={session:{id:'fixture',machine:'fixture',provider:'codex'},latestMessagePaging:false,loading:false,
    viewportRef:{current:null},messages,messagePage:0,messagePageCursors:[]};
  createRoot(document.querySelector('#root')).render(React.createElement(React.Fragment,null,
    React.createElement(MailboxRowSettings),
    React.createElement('section',null,React.createElement(HistoryConversationView,{conversation,onJumpToLatest(){}}))));
  const pause=()=>new Promise(resolve=>setTimeout(resolve,100));
  const measure=()=>{
    const select=document.querySelector('select[aria-label="Thinking blocks"]');
    const articles=[...document.querySelectorAll('article')];
    return {
      select:select?select.value:null,
      stored:localStorage.getItem('ac.thinkingBlocks'),
      overflow:document.documentElement.scrollWidth>innerWidth,
      articleFits:articles.every(article=>article.scrollWidth<=article.clientWidth+0.5),
      toolFontSize:getComputedStyle(document.querySelector('.conversation-tools .conversation-tool-toggle')).fontSize,
      rows:[...document.querySelectorAll('details.history-summary')].map(fold=>{
        const summary=fold.querySelector('summary');
        const preview=fold.querySelector('summary > .history-summary-preview');
        const count=fold.querySelector('.conversation-tool-input');
        const label=fold.querySelector('strong');
        const style=preview?getComputedStyle(preview):null;
        const box=summary.getBoundingClientRect();
        return {
          open:fold.open,
          fontSize:getComputedStyle(summary).fontSize,
          preview:preview?{display:style.display,whiteSpace:style.whiteSpace,textOverflow:style.textOverflow,
            truncated:preview.scrollWidth>preview.clientWidth,
            oneLine:preview.getClientRects().length===1,
            text:preview.textContent,
            withinSummary:preview.getBoundingClientRect().right<=box.right+0.5}:null,
          count:count?{text:count.textContent,fits:count.scrollWidth<=count.clientWidth+0.5,
            withinSummary:count.getBoundingClientRect().right<=box.right+0.5}:null,
          labelFits:label?label.scrollWidth<=label.clientWidth+0.5:null,
          labelWithin:label?label.getBoundingClientRect().right<=box.right+0.5:null,
        };
      }),
    };
  };
  const action=parent.captureAction;
  (async()=>{await pause();
    const initial=measure();
    if(action==='measure'){window.publish({initial});return;}
    if(action==='toggle'){
      const folds=[...document.querySelectorAll('details.history-summary')];
      folds[1].querySelector('summary').click();await pause();const opened=measure();
      folds[1].querySelector('summary').click();await pause();const reclosed=measure();
      folds[0].querySelector('summary').click();await pause();const shortOpened=measure();
      window.publish({initial,opened,reclosed,shortOpened});return;
    }
    const select=document.querySelector('select[aria-label="Thinking blocks"]');
    if(!select){window.publish({missingSelect:true,initial});return;}
    select.value='expanded';
    select.dispatchEvent(new Event('change',{bubbles:true}));
    await pause();
    window.publish({initial,after:measure()});
  })().catch(error=>window.publish({error:String(error)}));`;

test("Thinking blocks setting decides row states and collapsed rows preview within the width", async t => {
  assert.equal(hasHeadlessChrome(), true, "headless Chrome is required");
  const built = await build({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false, logLevel: "silent", resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "thinking-blocks-fixture",
      resolveId(id) { if (id.endsWith("thinking-blocks-fixture")) return "\0thinking-blocks-fixture"; },
      load(id) { if (id !== "\0thinking-blocks-fixture") return; return FIXTURE; },
    }],
    build: { write: false, minify: false, target: "esnext", lib: { entry: "thinking-blocks-fixture", name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(built) ? built[0] : built;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => String(item.source)).join("\n");
  const temp = mkdtempSync(join(tmpdir(), "thinking-blocks-"));
  const evidence = process.env.SALON_UI_EVIDENCE_DIR;
  if (evidence) mkdirSync(evidence, { recursive: true });
  try {
    for (const width of WIDTHS) for (const capture of CAPTURES) {
      const height = 1400;
      const name = `thinking-blocks-${width}-${capture.name}`;
      const file = join(temp, `${name}.html`);
      const seedScript = capture.seed === undefined
        ? "localStorage.removeItem('ac.thinkingBlocks');"
        : `localStorage.setItem('ac.thinkingBlocks',${JSON.stringify(capture.seed)});`;
      const frame = `<!doctype html><html data-theme="${capture.theme ?? "dark"}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}html,body{margin:0}#root{padding:12px}.history-messages{height:auto;overflow:visible}</style><div id="root"></div><script>window.publish=value=>parent.document.querySelector('#result').textContent=JSON.stringify(value);window.onerror=error=>window.publish({error:String(error)});try{${seedScript}}catch(seedError){window.publish({error:'seed:'+String(seedError)});}${code.replaceAll("</script", "<\\/script")}</script>`;
      writeFileSync(file, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0}iframe{border:0;display:block}</style><iframe width="${width}" height="${height}"></iframe><pre id="result" hidden></pre><script>window.captureAction=${JSON.stringify(capture.action)};document.querySelector('iframe').srcdoc=${JSON.stringify(frame).replaceAll("<", "\\u003c")}</script>`);
      const browser = spawnSync(process.env.CHROME_BIN ?? "google-chrome", [
        "--headless", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", "--allow-file-access-from-files",
        `--window-size=${Math.max(width, 800)},${height}`, "--virtual-time-budget=5000",
        ...(evidence ? [`--screenshot=${join(evidence, `${name}.png`)}`] : []), "--dump-dom", `file://${file}`,
      ], { encoding: "utf8", timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
      assert.equal(browser.status, 0, browser.error?.message ?? browser.stderr);
      const json = browser.stdout.match(/<pre id="result"[^>]*>(.+?)<\/pre>/s)?.[1];
      assert.ok(json, "browser publishes acceptance measurements");
      const entities: Record<string, string> = { quot: '"', lt: "<", gt: ">", amp: "&" };
      const result = JSON.parse(json.replace(/&(quot|lt|gt|amp);/g, (match, entity: string) => entities[entity] ?? match));
      if (evidence) writeFileSync(join(evidence, `${name}.json`), JSON.stringify(result, null, 2));
      await t.test(name, () => {
        assert.equal(result.error, undefined);
        assert.equal(result.missingSelect, undefined, "the Conversation section exposes the Thinking blocks select");
        const states = capture.action === "measure" ? [result.initial]
          : capture.action === "toggle" ? [result.initial, result.opened, result.reclosed, result.shortOpened]
          : [result.initial, result.after];
        for (const state of states) {
          assert.equal(state.rows.length, 2, "one row per reasoning part");
          assert.equal(state.overflow, false, "no horizontal page overflow");
          assert.equal(state.articleFits, true, "no horizontal overflow inside the message row");
          for (const row of state.rows) {
            assert.equal(row.count?.fits, true, "the character count is never truncated");
            assert.equal(row.count?.withinSummary, true, "the count stays inside the summary row");
            assert.equal(row.labelFits, true, "the label is never truncated");
            assert.equal(row.labelWithin, true, "the label stays inside the summary row");
            assert.equal(row.fontSize, state.toolFontSize, "the Thinking row uses the tool row font size");
            // A hidden preview (open row) has no client rects; single-line only applies while visible.
            if (row.preview && row.preview.display !== "none") {
              assert.equal(row.preview.withinSummary, true, "the preview stays inside the summary row");
              assert.equal(row.preview.oneLine, true, "the preview is a single line");
            }
          }
        }
        if (capture.action === "measure") {
          const expected = capture.seed === undefined ? [true, false] : capture.seed === "expanded" ? [true, true] : [false, false];
          assert.equal(result.initial.select, capture.seed ?? "collapse-long", "the select reflects the stored mode and default");
          assert.equal(result.initial.stored, capture.seed ?? null, "the loaded mode came from device storage");
          assert.deepEqual(result.initial.rows.map(row => row.open), expected, `initial states for ${capture.name}`);
          const long = result.initial.rows[1];
          assert.equal(long.count?.text, "570 chars", "the count reports the full part length");
          assert.equal(long.preview?.text, LONG_REASONING, "the preview carries the reasoning start");
          if (capture.seed !== "expanded") {
            assert.equal(long.open, false);
            assert.equal(long.preview?.display !== "none", true, "the collapsed row shows its preview");
            assert.equal(long.preview?.truncated, true, "the long preview truncates at this width");
            assert.equal(long.preview?.textOverflow, "ellipsis", "truncation is the CSS ellipsis");
            assert.equal(long.preview?.whiteSpace, "nowrap", "the preview never wraps");
          } else {
            for (const row of result.initial.rows) assert.equal(row.preview?.display, "none", "open rows hide the preview");
          }
          assert.equal(result.initial.rows[0].count?.text, "18 chars", "the short count stays on the row");
        }
        if (capture.action === "toggle") {
          assert.equal(result.initial.stored, "collapsed", "toggling rows never rewrites the setting");
          assert.deepEqual(result.initial.rows.map(row => row.open), [false, false], "the capture starts folded");
          assert.equal(result.opened.rows[1].open, true, "a reader can open a folded row");
          assert.equal(result.opened.rows[1].preview?.display, "none", "the preview hides while the row is open");
          assert.equal(result.reclosed.rows[1].open, false, "and fold it again");
          assert.equal(result.reclosed.rows[1].preview?.display !== "none", true, "the preview returns when folded");
          assert.equal(result.shortOpened.rows[0].open, true, "the short row also toggles");
        }
        if (capture.action === "switch") {
          assert.deepEqual(result.initial.rows.map(row => row.open), [true, false], "the default starts Collapse long");
          assert.equal(result.after.select, "expanded", "the select keeps the new choice");
          assert.equal(result.after.stored, "expanded", "the choice persists on the device");
          assert.deepEqual(result.after.rows.map(row => row.open), [true, true], "the conversation follows the setting without a reload");
        }
      });
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});