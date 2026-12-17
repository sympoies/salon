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
  import { HistoryConversationView } from "/src/HistoryConversation.tsx";
  import { syncPhoneTier } from "/src/phoneTier.ts";
  import "/src/styles.css";
  syncPhoneTier();
  window.addEventListener("resize", syncPhoneTier);
  const at = "2026-01-01T12:00:00Z";
  const tool = (id, call) => ({id, role:"assistant", text:"", timestamp:at, tool_parts:[
    {kind:"tool_call", id:id+"-call", call_id:call, name:"exec_command", input_summary:"pnpm test", status:"ok"},
    {kind:"tool_result", id:id+"-result", call_id:call, summary:"12 tests passed", status:"ok"}]});
  const mailbox = {schema_version:"agent-session.mailbox-read-event.v1", message_id:"m1",
    sender:{kind:"session", machine:"machine-a", session_id:"sender-1"}, category:"report", state:"read",
    read_at:null, acknowledged_at:null, revision:1, availability:"complete", body_prefix:"none"};
  const messages = [
    {id:"user", role:"user", text:"Check the example.", timestamp:at},
    {id:"assistant", role:"assistant", text:"The example is ready.", timestamp:at},
    tool("tool-a", "a"), tool("tool-b", "b"), tool("tool-c", "c"),
    {id:"mailbox", role:"notice", timestamp:at, mailbox,
      text:"<!-- agent-notice:v1 kind=mailbox.read source=agent-session id=m1 -->\\n\\nBody of the report"},
    {id:"inline", role:"notice", timestamp:at,
      text:"<!-- agent-notice:v1 kind=mailbox source=agent-session -->\\n\\nMailbox: 1 report; read it with the mailbox command\\nSecond line"},
    {id:"compaction", role:"notice", timestamp:at, text:"Context compacted"},
  ];
  createRoot(document.querySelector("#root")).render(<HistoryConversationView conversation={{
    session:{machine:"fixture", id:"sample", provider:"codex"}, messages, latestMessagePaging:true,
    loading:false, viewportRef:{current:null}}} onJumpToLatest={()=>{}} />);
`;

test("every conversation row shows its time at the bubble time size, collapsed and expanded, on desktop and phone", async t => {
  const directory = mkdtempSync(join(tmpdir(), "salon-time-size-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bundle = await build({
    root: new URL("..", import.meta.url).pathname,
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "time-size-fixture",
      resolveId(id) { if (id.endsWith("time-size-fixture")) return "\0time-size-fixture.jsx"; },
      load(id) { if (id === "\0time-size-fixture.jsx") return fixture; },
    }],
    build: { write: false, lib: { entry: "time-size-fixture", formats: ["iife"], name: "TimeSizeFixture" } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset").map(item => String(item.source)).join("\n");
  const file = join(directory, "fixture.html");
  writeFileSync(file, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${css} #root { padding: 16px; height: 100vh }</style>
    <div id="root"></div><script type="module">${code.replaceAll("</script", "<\\/script")}</script>`);

  const page = await launchPage();
  t.after(() => page.close());
  await page.navigate(pathToFileURL(file).href);
  const sizes = () => page.evaluate<{ owner: string; size: string; weight: string }[]>(`[...document.querySelectorAll("time")].map(node => ({
    owner: node.closest("[data-history-message-id]")?.dataset.historyMessageId ?? "?",
    size: getComputedStyle(node).fontSize, weight: getComputedStyle(node).fontWeight }))`);
  const settle = () => new Promise(resolve => setTimeout(resolve, 200));
  for (const [width, mobile] of [[1280, false], [390, true]] as const) {
    await page.setViewport(width, 800, 1, mobile);
    await settle();
    for (const expanded of [false, true]) {
      await page.evaluate(`document.querySelectorAll("details.mailbox-event-disclosure, .session-notice details").forEach(node => { node.open = ${expanded}; })`);
      await settle();
      const found = await sizes();
      const owners = new Set(found.map(item => item.owner));
      for (const id of ["user", "assistant", "tool-a", "mailbox", "inline", "compaction"]) assert.ok(owners.has(id), `${id} shows a time at ${width}px`);
      const reference = found.find(item => item.owner === "assistant")!;
      for (const item of found) {
        assert.deepEqual({ size: item.size, weight: item.weight }, { size: reference.size, weight: reference.weight }, `${item.owner} time at ${width}px, expanded ${expanded}`);
      }
    }
  }
});
