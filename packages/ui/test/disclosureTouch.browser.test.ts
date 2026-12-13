import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { launchPage } from "./support/browserPage.ts";

const FIXTURE = "disclosure-touch-fixture";

async function bundleFixture() {
  const bundled = await build({
    root: fileURLToPath(new URL("..", import.meta.url)), resolve: { conditions: ["source"] }, configFile: false, logLevel: "silent",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: FIXTURE,
      resolveId(id) { if (id.endsWith(FIXTURE)) return `\0${FIXTURE}`; },
      load(id) {
        if (id !== `\0${FIXTURE}`) return;
        return `import React from 'react'; import {createRoot} from 'react-dom/client';
          import {HistoryConversationView} from '/src/HistoryConversation.tsx';
          const mailbox=(id,revision)=>({schema_version:'agent-session.mailbox-read-event.v1',message_id:id,sender:{kind:'session',machine:'machine-a',session_id:'sender-1'},category:'handoff',state:'read',read_at:null,acknowledged_at:null,revision,availability:'complete',body_prefix:'none'});
          const event=(id,revision)=>({id,role:'notice',timestamp:'2026-01-01T12:00:00Z',text:'<!-- agent-notice:v1 kind=mailbox.read source=agent-session id='+id+' -->\\n\\nBody of '+id,mailbox:mailbox(id,revision)});
          const root=createRoot(document.querySelector('#root'));
          // Each call renders a fresh conversation object, like a live update does.
          window.renderRows=(count,revision)=>{
            const messages=Array.from({length:count},(_,i)=>event('e'+i,revision));
            const conversation={session:{id:'history',machine:'fixture',provider:'codex'},latestMessagePaging:true,loading:false,viewportRef:{current:null},messages};
            root.render(React.createElement(HistoryConversationView,{conversation,onJumpToLatest(){}}));
          };
          window.renderRows(1,1);`;
      },
    }],
    build: { write: false, minify: false, target: "esnext", lib: { entry: FIXTURE, name: "Fixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundled) ? bundled[0] : bundled;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8") + output.output
    .filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => item.source).join("\n");
  return { code, css };
}

test("a touch tap on a mailbox row's triangle toggles it and the state survives re-renders and new rows", { timeout: 60000 }, async () => {
  assert.equal(hasHeadlessChrome(), true, "headless Chrome is required");
  const { code, css } = await bundleFixture();
  const temp = mkdtempSync(join(tmpdir(), "disclosure-touch-"));
  const page = await launchPage();
  const open = () => page.evaluate<boolean>("document.querySelector('.mailbox-event-disclosure').open");
  const settle = () => new Promise(resolve => setTimeout(resolve, 100));
  // The triangle is the summary's ::before at its left edge. Return its center and what a touch 10px left of that center,
  // still inside its 24px target but outside the summary's own box, would hit.
  const trianglePoint = () => page.evaluate<{ x: number; y: number; outside: string }>(`(() => {
    const summary = document.querySelector('.mailbox-event-disclosure > summary'), box = summary.getBoundingClientRect();
    const x = box.left + parseFloat(getComputedStyle(summary).fontSize) * 0.225, y = box.top + box.height / 2;
    return { x, y, outside: document.elementFromPoint(x - 10, y)?.tagName ?? 'none' };
  })()`);
  try {
    const file = join(temp, "fixture.html");
    writeFileSync(file, `<!doctype html><html data-theme="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,minimum-scale=1,maximum-scale=1">
      <style>${css}html,body{margin:0}#root{padding:12px}.history-messages{height:auto;overflow:visible}</style><div id="root"></div><script>${code.replaceAll("</script", "<\\/script")}</script>`);
    await page.setViewport(390, 844, 2, true);
    await page.navigate(`file://${file}`);
    // A new row animates in; measure and tap only once it is at rest.
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(await open(), false, "the row starts collapsed");
    const { x, y } = await trianglePoint();
    await page.tap(x, y);
    await settle();
    assert.equal(await open(), true, "a tap on the triangle expands the row");
    await page.evaluate("window.renderRows(1, 2)");
    await settle();
    assert.equal(await open(), true, "the row stays expanded after a re-render");
    await page.evaluate("window.renderRows(2, 2)");
    await settle();
    assert.equal(await open(), true, "the row stays expanded when a new row arrives");
    const again = await trianglePoint();
    await page.tap(again.x, again.y);
    await settle();
    assert.equal(await open(), false, "a second tap collapses the row");
    await page.evaluate("window.renderRows(3, 3)");
    await settle();
    assert.equal(await open(), false, "the row stays collapsed after a re-render");
    assert.equal((await trianglePoint()).outside, "SUMMARY", "the triangle's touch target reaches 10px beyond the row's edge");
  } finally { await page.close(); rmSync(temp, { recursive: true, force: true }); }
});
