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
  import { AgentBadge } from "/src/AgentBadge.tsx";
  import { SessionConversationPane } from "/src/SessionConversationPane.tsx";
  import { SessionModelBadge } from "/src/SessionModelBadge.tsx";
  import { SessionSlot } from "/src/SessionSlot.tsx";
  import { makeSessionSlotProps } from "/test/support/fixtures.ts";
  import { listSessions } from "/src/api.ts";

  const now = new Date().toISOString();
  const history = {
    id: "agy-history", provider: "agy", provider_session_id: "conversation-1",
    cwd: "/work/example", created_at: now, updated_at: now, resumable: false,
  };
  const session = {
    machine: "fixture", id: "sample", agent: "agy", model: "example-model", status: "running", session_incarnation: "runtime-1",
    terminal: "attachable", terminal_input: "read_only",
    provider_resume: { provider: "agy", session_id: history.provider_session_id },
    turn_state: {
      schema_version: "agent-session.turn-state.v1",
      phase: "working", phase_changed_at: now, revision: 1,
      source: { kind: "runtime", provider: "agy", confidence: "authoritative" },
      current_turn: { started_at: now },
    },
  };
  window.fixtureRequests = [];
  window.fixtureFrames = [];
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
  window.fetch = async (input, init) => {
    const path = new URL(String(input), "https://example.test").pathname;
    if (path === "/api/sessions") return json({ ok: true, data: { sessions: [session] } });
    if (path === "/api/history/sessions") {
      const other = { ...history, provider: "codex", id: "other-history" };
      return json({ ok: true, data: { sessions: [other, history], capabilities: { latest_message_paging: true } } });
    }
    if (path === "/api/history/sessions/fixture/agy-history/messages") return json({
      ok: true, data: { messages: [
        { id: "prompt-1", role: "user", text: "Write a concise greeting." },
        { id: "tools", role: "assistant", text: "", tool_parts: [
          { kind: "tool_call", id: "read", name: "read_file", input_summary: "null" },
          { kind: "tool_call", id: "run", name: "run_command", call_id: "command",
            input_summary: JSON.stringify({ command: "echo hello" }) },
        ] },
        { id: "output", role: "assistant", text: "", tool_parts: [
          { kind: "tool_result", id: "result", call_id: "command", summary: "hello" },
        ] },
        { id: "reply-1", role: "assistant", text: "Hello from the fixture." },
        { id: "wake-1", role: "notice", text: "<!-- agent-notice:v1 kind=mailbox.wake source=fixture -->\\n\\nMailbox: check the inbox." },
      ] },
    });
    if (init?.method === "POST") window.fixtureRequests.push({ path, body: JSON.parse(init.body) });
    if (path === "/api/sessions/fixture/sample/prompt/v2") {
      if (window.replyFailure === "lost") throw new TypeError("Connection lost");
      if (window.replyFailure === "server") return json({ ok: false }, 500);
      if (window.replyFailure === "unacknowledged") return json({ ok: true, data: {} });
      if (window.refuseReply) return json({
        ok: false, error: { code: "session-incarnation-conflict", message: "The session changed. Refresh before sending a reply." },
      }, 409);
      return json({ ok: true, data: { submitted: true, session_incarnation: "runtime-1" } });
    }
    return json({ ok: false }, 404);
  };

  window.WebSocket = class {
    readyState = 0;
    constructor(url) {
      this.url = url;
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.();
        this.onmessage?.({ data: "Attach fixture status" });
      }, 0);
    }
    send(data) { window.fixtureFrames.push({ url: this.url, frame: JSON.parse(data) }); }
    close() { this.readyState = 3; }
  };

  listSessions().then(({ sessions: [selected] }) => {
    const root = createRoot(document.querySelector("#root"));
    window.showConversation = (incarnation = selected.session_incarnation) => root.render(<>
      <AgentBadge agent={selected.agent} />
      <SessionModelBadge session={selected} />
      <SessionConversationPane session={{ ...selected, session_incarnation: incarnation }} machineReachable />
    </>);
    window.showTerminal = mode => {
      const session = mode === "read" ? selected : { ...selected, terminal_input: undefined };
      root.render(<SessionSlot key={mode} {...makeSessionSlotProps({
        session, options: [session], focused: true, viewport: { mobile: true },
      })} />);
    };
    window.showConversation();
  }).catch(error => window.fixtureError = error.message);
`;

test("agy conversation and the advertised read-only pane use the normal session routes", async t => {
  const directory = mkdtempSync(join(tmpdir(), "salon-agy-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bundle = await build({
    root: new URL("..", import.meta.url).pathname,
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "agy-conversation-fixture",
      resolveId(id) { if (id === "agy-fixture" || id.endsWith("/agy-fixture")) return "\0agy-fixture.jsx"; },
      load(id) { if (id === "\0agy-fixture.jsx") return fixture; },
    }],
    build: { write: false, lib: { entry: "agy-fixture", formats: ["iife"], name: "AgyFixture" } },
  });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset").map(item => String(item.source)).join("\n");
  const file = join(directory, "fixture.html");
  writeFileSync(file, `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${css} .terminal-pane,.term-host { height: 320px }</style>
    <div id="root"></div><script type="module">${code.replaceAll("</script", "<\\/script")}</script>`);

  const page = await launchPage();
  t.after(() => page.close());
  await page.addInitScript("window.addEventListener('error', event => { window.fixtureError = event.message; });");
  await page.setViewport(1280, 800, 1);
  await page.navigate(pathToFileURL(file).href);
  const wait = (expression: string) => page.evaluate(`(async () => {
    const deadline = performance.now() + 5000;
    while (!(${expression})) {
      if (window.fixtureError) throw Error(window.fixtureError);
      if (performance.now() >= deadline) throw Error(${JSON.stringify(expression)});
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  })()`);
  const textOf = (selector: string) => page.evaluate<string>(`document.querySelector(${JSON.stringify(selector)}).textContent`);
  await wait('document.querySelector(\'[data-history-message-id="wake-1"]\')');
  assert.equal(await page.evaluate('!!document.querySelector(\'[role="img"][aria-label="Antigravity"]\')'), true);
  assert.match(await textOf('[data-history-message-id="prompt-1"]'), /Write a concise greeting/);
  assert.match(await textOf('[data-history-message-id="reply-1"]'), /Hello from the fixture/);
  assert.match(await textOf('[data-history-message-id="wake-1"]'), /Mailbox/);
  await page.evaluate('document.querySelector(".conversation-tool-group-toggle")?.click()');
  await wait('document.querySelector(".conversation-tool-toggle")');
  assert.deepEqual(await page.evaluate(`[...document.querySelectorAll(".conversation-tool-toggle")].map(
    row => [row.ariaLabel, row.querySelector(".conversation-tool-input")?.textContent ?? null]
  )`), [["read_file", null], ["run_command", "echo hello"]]);
  await page.evaluate(`document.querySelector('[aria-label="run_command"]').click()`);
  await wait('document.querySelector(".conversation-tool-result")');
  assert.equal(await textOf(".conversation-tool-result"), "hello");
  assert.equal(await textOf(".session-model-badge"), "example-model");
  assert.match(await textOf(".history-working"), /Working/);
  assert.equal(await page.evaluate('!!document.querySelector(\'button[aria-label="Approve"],button[aria-label="Deny"]\')'), false);

  assert.equal(await page.evaluate('!!document.querySelector(\'[aria-label="Attach files"], .conversation-file-input\')'), false);
  const writeReply = async (reply: string) => {
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="Reply to session"]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, ${JSON.stringify(reply)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
    })()`);
    await wait('document.querySelector(\'[aria-label="Send reply"]\')');
  };
  await writeReply("! echo hello");
  await page.pressEnter();
  await wait('document.querySelector(".conversation-composer [role=alert]")');
  assert.match(await textOf(".conversation-composer [role=alert]"), /cannot run shell commands/i);
  assert.equal(await page.evaluate('document.querySelector(\'[aria-label="Reply to session"]\').value'), "! echo hello");
  assert.deepEqual(await page.evaluate("window.fixtureRequests"), [], "a shell reply must not start an ACP turn");

  await page.evaluate("window.refuseReply = true");
  await writeReply("A follow-up");
  await page.pressEnter();
  await wait('document.querySelector(".conversation-composer [role=alert]")');
  assert.match(await textOf(".conversation-composer [role=alert]"), /session changed/i);
  assert.equal(await page.evaluate('document.querySelector(\'[aria-label="Reply to session"]\').value'), "A follow-up");
  const guardedRequest = {
    path: "/api/sessions/fixture/sample/prompt/v2",
    body: { text: "A follow-up", expected_session_incarnation: "runtime-1", require_idle: true },
  };
  assert.deepEqual(await page.evaluate("window.fixtureRequests"), [guardedRequest]);

  await page.evaluate("window.refuseReply = false");
  await page.pressEnter();
  await wait('document.querySelector(\'[aria-label="Reply to session"]\').value === ""');
  assert.deepEqual(await page.evaluate("window.fixtureRequests"), [guardedRequest, guardedRequest]);

  await writeReply("Draft for the original incarnation");
  await page.evaluate('window.showConversation("runtime-2")');
  await wait('document.querySelector(".conversation-hint")?.textContent.includes("This session restarted")');
  assert.equal(await page.evaluate('document.querySelector(\'[aria-label="Send reply"]\').disabled'), true);
  await page.pressEnter();
  assert.deepEqual(await page.evaluate("window.fixtureRequests"), [guardedRequest, guardedRequest]);
  await page.evaluate('[...document.querySelectorAll("button")].find(button => button.textContent === "Discard draft").click()');
  await wait('document.querySelector(\'[aria-label="Reply to session"]\').value === ""');

  const expectedRequests = [guardedRequest, guardedRequest];
  for (const failure of ["lost", "server", "unacknowledged"]) {
    const reply = `Reply with a ${failure} response`;
    await page.evaluate(`window.replyFailure = ${JSON.stringify(failure)}`);
    await writeReply(reply);
    await page.pressEnter();
    await wait('document.querySelector(".conversation-composer [role=alert]")?.textContent.includes("may have been sent")');
    assert.equal(await page.evaluate('document.querySelector(\'[aria-label="Reply to session"]\').value'), reply);
    assert.equal(await page.evaluate('document.querySelector(\'[aria-label="Send reply"]\').disabled'), true);
    expectedRequests.push({
      path: guardedRequest.path,
      body: { text: reply, expected_session_incarnation: "runtime-2", require_idle: true },
    });
    await page.evaluate('window.replyFailure = null; window.showConversation("runtime-2")');
    await page.pressEnter();
    assert.deepEqual(await page.evaluate("window.fixtureRequests"), expectedRequests);
    await page.evaluate('[...document.querySelectorAll("button")].find(button => button.textContent === "I checked the session").click()');
    await wait('!document.querySelector(\'[aria-label="Send reply"]\').disabled');
  }

  await page.setViewport(390, 800, 1, true);
  await page.evaluate('window.showTerminal("read")');
  await wait('document.querySelector(".xterm-rows")?.textContent.includes("Attach fixture status")');
  assert.equal(await page.evaluate('!!document.querySelector(".with-key-bar,.terminal-file-input")'), false);
  assert.equal(await page.evaluate('document.querySelector(".xterm-helper-textarea").readOnly'), true);
  await page.evaluate(`(() => {
    const terminal = document.querySelector(".xterm-helper-textarea");
    terminal.focus();
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "Pasted text");
    terminal.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  })()`);
  await page.pressEnter();
  assert.deepEqual(await page.evaluate("window.fixtureFrames.filter(({frame}) => frame.text || frame.key)"), []);
  assert.deepEqual(await page.evaluate("window.fixtureRequests"), expectedRequests);

  await page.evaluate('window.showTerminal("write")');
  await wait('document.querySelector(".with-key-bar .xterm-helper-textarea")');
  await page.evaluate('document.querySelector(".xterm-helper-textarea").focus()');
  await page.pressEnter();
  await wait('window.fixtureFrames.some(({frame}) => frame.key === "enter")');
  assert.deepEqual(await page.evaluate("window.fixtureFrames.filter(({frame}) => frame.text || frame.key).map(({frame}) => frame)"), [{ key: "enter" }]);
});
