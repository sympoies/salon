import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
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

  import { setPrincipalStorageNamespace } from "/src/storage.ts";
  setPrincipalStorageNamespace("owner");
  const outboxes = {};
  const outbox = path => outboxes[path.split("/")[4]] ??= { revision: 0, items: [] };
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function(value, ...args) {
    if (window.failStorage && value.admissions?.length) return this.transaction.abort();
    return put.call(this, value, ...args);
  };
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
  // Its rows arrive only through the periodic read: nothing else about the session changes.
  const shellHistory = { ...history, id: "shell-history", provider_session_id: "conversation-2" };
  const shellSession = { ...session, id: "shell", capabilities: ["agy_shell_v1"],
    provider_resume: { provider: "agy", session_id: shellHistory.provider_session_id } };
  window.shellRows = [];
  window.runShellReply = (rows, outcome = "command_dispatched") => {
    const box = outboxes.shell, item = box.items.at(-1), request_id = "request-" + box.items.length;
    box.revision++;
    Object.assign(item, { state: outcome, revision: item.revision + 1, updated_at: Date.now(), request_id,
      receipt: { request_id, session_id: "shell", session_incarnation: "runtime-1", outcome,
        code: outcome === "unknown" ? "structured-prompt-outcome-unknown" : null } });
    window.shellRows = [...window.shellRows, ...rows.map(row => ({ timestamp: new Date().toISOString(), ...row }))];
  };
  window.fixtureRequests = [];
  window.fixtureFrames = [];
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
  window.fetch = async (input, init) => {
    const path = new URL(String(input), "https://example.test").pathname;
    if (path === "/api/sessions") return json({ ok: true, data: { sessions: [session] } });
    if (path === "/api/history/sessions") {
      const other = { ...history, provider: "codex", id: "other-history" };
      return json({ ok: true, data: { sessions: [other, history, shellHistory], capabilities: { latest_message_paging: true } } });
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
    if (path === "/api/history/sessions/fixture/shell-history/messages") return json({ ok: true, data: { messages: window.shellRows } });
    if (path.endsWith("/settle")) {
      window.shellChecks = [...window.shellChecks ?? [], path];
      window.runShellReply(window.shellCheckRows);
      return json({ ok: true, data: { submitted: false, command_dispatched: true } });
    }
    if (init?.method === "POST" || init?.method === "PUT") {
      window.fixtureRequests.push({ path, body: JSON.parse(init.body) });
    }
    if (path.endsWith("/outbox-blockers")) return json({ ok: true, data: { blockers: [], retirements: [] } });
    if (path.endsWith("/outbox")) return json({ ok: true, data: { ...outbox(path), compose_holds: [] } });
    if (path.includes("/outbox/") && init?.method === "PUT") {
      const body = JSON.parse(init.body);
      const item = { id: path.split("/").at(-1), text: body.text, session_incarnation: body.expected_session_incarnation,
        state: "queued", revision: 1, created_at: Date.now(), updated_at: Date.now(),
        receipt: null, request_id: null, edit_hold: null, error_code: null };
      const box = outbox(path);
      box.revision++;
      box.items.push(item);
      return json({ ok: true, data: { item } }, 201);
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
    window.showShell = phase => root.render(<SessionConversationPane machineReachable session={{ ...shellSession,
      turn_state: { ...session.turn_state, phase, current_turn: phase === "working" ? { started_at: now } : null } }} />);
    window.showTerminal = mode => {
      const session = mode === "read" ? selected : { ...selected, terminal_input: undefined };
      root.render(<SessionSlot key={mode} {...makeSessionSlotProps({
        session, options: [session], focused: true, viewport: { mobile: true },
      })} />);
    };
    window.showConversation();
  }).catch(error => window.fixtureError = error.message);
`;

async function openFixture(t: TestContext) {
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
  writeFileSync(file, `<!doctype html><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${css} .terminal-pane,.term-host { height: 320px }</style>
    <div id="root"></div><script type="module">${code.replaceAll("</script", "<\\/script")}</script>`);

  const page = await launchPage();
  t.after(() => page.close());
  await page.addInitScript("window.addEventListener('error', event => { window.fixtureError = event.message; });");
  await page.setViewport(1280, 800, 1);
  await page.navigate(pathToFileURL(file).href);
  const wait = (expression: string) => page.evaluate(`(async () => {
    const deadline = performance.now() + 8_000;
    while (!(${expression})) {
      if (window.fixtureError) throw Error(window.fixtureError);
      if (performance.now() >= deadline) throw Error(${JSON.stringify(expression)});
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  })()`);
  const textOf = (selector: string) => page.evaluate<string>(`document.querySelector(${JSON.stringify(selector)}).textContent`);
  const writeReply = async (reply: string) => {
    await page.evaluate(`(() => {
      const input = document.querySelector('[aria-label="Reply to session"]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, ${JSON.stringify(reply)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
    })()`);
    await wait('document.querySelector(\'[aria-label="Send reply"]\')');
  };
  await wait('document.querySelector(\'[data-history-message-id="wake-1"]\')');
  return { page, wait, textOf, writeReply };
}

test("agy conversation and the advertised read-only pane use the normal session routes", async t => {
  const { page, wait, textOf, writeReply } = await openFixture(t);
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
  await writeReply("! echo hello");
  await page.pressEnter();
  await wait('document.querySelector(".conversation-composer [role=alert]")');
  assert.match(await textOf(".conversation-composer [role=alert]"), /cannot run shell commands/i);
  assert.equal(await page.evaluate('document.querySelector(\'[aria-label="Reply to session"]\').value'), "! echo hello");
  assert.deepEqual(await page.evaluate("window.fixtureRequests"), [], "a shell reply must not start an ACP turn");

  await page.evaluate("window.failStorage = true");
  await writeReply("A follow-up");
  await page.pressEnter();
  await wait('document.querySelector(".conversation-composer [role=alert]")');
  assert.match(await textOf(".conversation-composer [role=alert]"), /could not save/i);
  assert.equal(await page.evaluate('document.querySelector(\'[aria-label="Reply to session"]\').value'), "A follow-up");
  assert.deepEqual(await page.evaluate("window.fixtureRequests"), []);

  await page.evaluate(`window.failStorage = false; document.querySelector('[aria-label="Send reply"]').click()`);
  await wait('document.querySelector(\'[aria-label="Reply to session"]\').value === "" && window.fixtureRequests.length');
  const expectedRequests = await page.evaluate<{ path: string; body: unknown }[]>("window.fixtureRequests");
  assert.equal(expectedRequests.length, 1);
  assert.match(expectedRequests[0]!.path, /^\/api\/sessions\/fixture\/sample\/outbox\/[a-z0-9-]+$/);
  assert.deepEqual(expectedRequests[0]!.body, { text: "A follow-up", expected_session_incarnation: "runtime-1" });

  await writeReply("Draft for the original incarnation");
  await page.evaluate('window.showConversation("runtime-2")');
  await wait('document.querySelector(".conversation-hint")?.textContent.includes("This session restarted")');
  assert.equal(await page.evaluate('document.querySelector(\'[aria-label="Send reply"]\').disabled'), true);
  await page.pressEnter();
  assert.deepEqual(await page.evaluate("window.fixtureRequests"), expectedRequests);
  await page.evaluate('[...document.querySelectorAll("button")].find(button => button.textContent === "Discard draft").click()');
  await wait('document.querySelector(\'[aria-label="Reply to session"]\').value === ""');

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

test("an agy session that can run shell commands shows each shell reply as one command block", async t => {
  const { page, wait, textOf, writeReply } = await openFixture(t);
  const blocks = () => page.evaluate(`[...document.querySelectorAll('article[aria-label="Shell command"]')].map(
    block => [block.querySelector(".shell-command-input")?.textContent, block.querySelector(".shell-command-stdout")?.textContent])`);
  const send = async () => {
    await writeReply("!echo hello");
    await page.pressEnter();
    await wait(`document.querySelector('[aria-label="Reply to session"]').value === "" && document.querySelector('.history-outgoing-reply[data-status="queued"]')`);
    assert.equal(await textOf(".history-outgoing-status"), "Sending…");
  };
  const input = { role: "user", text: "echo hello", row_class: "shell_command", shell_command: { phase: "input", command: "echo hello" } };
  const output = { role: "user", text: "", row_class: "shell_command", shell_command: { phase: "output", stdout: "hello\n", stderr: "", truncated: false } };
  const run = (rows: readonly object[]) => page.evaluate(`window.runShellReply(${JSON.stringify(rows)})`);

  await page.evaluate('window.showShell("idle")');
  await wait(`document.querySelector('[aria-label="Reply to session"]')`);
  await send();
  await run([{ ...input, id: "input-1" }, { ...output, id: "output-1" }]);
  await wait(`!document.querySelector(".history-outgoing-reply") && document.querySelector(".shell-command-stdout")`);
  assert.deepEqual(await blocks(), [["echo hello", "hello\n"]]);

  await page.evaluate('window.showShell("working")');
  await send();
  await run([{ ...input, id: "input-2" }, { id: "turn", role: "assistant", text: "The turn finished." }, { ...output, id: "output-2" }]);
  await wait(`!document.querySelector(".history-outgoing-reply") && document.querySelectorAll(".shell-command-stdout").length === 2`);
  assert.deepEqual(await blocks(), [["echo hello", "hello\n"], ["echo hello", "hello\n"]]);

  // The command row is written before the command runs, so it proves nothing about an unconfirmed reply.
  await send();
  await page.evaluate(`window.shellCheckRows = ${JSON.stringify([{ ...output, id: "output-3" }])}`);
  await page.evaluate(`window.runShellReply(${JSON.stringify([{ ...input, id: "input-3" }])}, "unknown")`);
  await wait(`document.querySelector('.history-outgoing-reply[data-status="unknown"]') && document.querySelectorAll(".shell-command-input").length === 3`);
  assert.match(await textOf(".history-outgoing-reply"), /! echo hello.*Unknown.*The command may have run/);
  const actions = () => page.evaluate<string[]>('[...document.querySelectorAll(".history-outgoing-reply button")].map(button => button.textContent)');
  assert.ok((await actions()).includes("Check") && !(await actions()).includes("Resend"));
  await page.evaluate('[...document.querySelectorAll(".history-outgoing-reply button")].find(button => button.textContent === "Check").click()');
  await wait(`!document.querySelector(".history-outgoing-reply") && document.querySelectorAll(".shell-command-stdout").length === 3`);
  assert.deepEqual(await blocks(), Array(3).fill(["echo hello", "hello\n"]));
  assert.deepEqual(await page.evaluate("window.shellChecks"), ["/api/sessions/fixture/shell/prompt/v2/request-3/settle"]);
  assert.deepEqual((await page.evaluate<{ body: { text: string } }[]>("window.fixtureRequests")).map(request => request.body.text),
    Array(3).fill("! echo hello"), "each reply is sent once, in the form the daemon accepts");
});
