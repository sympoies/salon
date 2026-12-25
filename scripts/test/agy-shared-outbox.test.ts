import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createEdgeServer } from "../../packages/edge/src/server.ts";
import { listenOnLoopback, loginCookie, makeEdgeConfig } from "../../packages/edge/test/support.ts";
import { makeSession } from "../../packages/ui/test/support/fixtures.ts";
import { createUiSsrHarness } from "../../packages/ui/test/support/ssr.ts";

const uiRequire = createRequire(new URL("../../packages/ui/package.json", import.meta.url));
const { IDBFactory } = uiRequire("fake-indexeddb");
const { Window } = uiRequire("happy-dom");
const { act, createElement } = uiRequire("react");
const { createRoot } = uiRequire("react-dom/client");

test("the agy composer delivers one keyed reply and shows Unknown with Check and resend only", async t => {
  const directory = mkdtempSync(join(tmpdir(), "agy-outbox-"));
  const session = makeSession({ machine: "fixture", id: "session-a", agent: "agy", terminal_input: "read_only",
    session_incarnation: "inc-a", turn_state: { schema_version: "agent-session.turn-state.v1", phase: "idle",
      phase_changed_at: new Date().toISOString(), revision: 1, source: { kind: "runtime", confidence: "authoritative" } } });
  const transcript: string[] = [];
  const posts: { text: string; request_id?: string; expected_session_incarnation: string; require_idle: boolean }[] = [];
  const daemon = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") return void res.end(JSON.stringify({ ok: true, data: { sessions: [session] } }));
    if (req.method === "POST" && req.url === "/sessions/session-a/prompt/v2") {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw);
      posts.push(body);
      if (!body.request_id) {
        res.writeHead(409);
        return void res.end(JSON.stringify({ ok: false, error: { code: "structured-prompt-unsupported" } }));
      }
      transcript.push(body.text);
      const receipt = { request_id: body.request_id, session_id: session.id, session_incarnation: session.session_incarnation,
        outcome: "unknown", code: "structured-prompt-outcome-unknown" };
      res.writeHead(409);
      return void res.end(JSON.stringify({ ok: false, error: { code: receipt.code, details: { receipt } } }));
    }
    res.writeHead(404); res.end("{}");
  });
  const upstream = await listenOnLoopback(daemon);
  const edge = createEdgeServer(makeEdgeConfig({ openAccess: false, clientToken: "synthetic-client",
    accessDbPath: join(directory, "state.sqlite"), machines: [{ name: session.machine, url: upstream.base, token: "synthetic-provider" }] }),
    { outboxPollIntervalMs: 20 });
  const { base } = await listenOnLoopback(edge);
  const cookie = await loginCookie(base, "synthetic-client");
  const window = new Window({ url: base });
  const nativeFetch = globalThis.fetch;
  const admissions: unknown[] = [];
  const globals = { window, navigator: window.navigator, document: window.document, HTMLElement: window.HTMLElement,
    indexedDB: new IDBFactory(), IS_REACT_ACT_ENVIRONMENT: true,
    fetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
      const url = new URL(String(input), base);
      if (url.origin !== base) return nativeFetch(input, init);
      if (init?.method === "PUT" && url.pathname.includes("/outbox/")) admissions.push(JSON.parse(String(init.body)));
      const headers = new Headers(init?.headers); headers.set("cookie", cookie); headers.set("origin", base);
      return nativeFetch(url, { ...init, headers });
    } };
  const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container), ssr = createUiSsrHarness();
  t.after(async () => {
    await act(async () => root.unmount());
    await ssr.close();
    for (const [key, descriptor] of saved) descriptor ? Object.defineProperty(globalThis, key, descriptor) : Reflect.deleteProperty(globalThis, key);
    await window.happyDOM.close();
    for (const server of [edge, daemon]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const storage = await ssr.loadModule<typeof import("../../packages/ui/src/storage.ts")>("/src/storage.ts");
  storage.setPrincipalStorageNamespace("legacy");
  const outbox = await ssr.loadModule<typeof import("../../packages/ui/src/sharedOutboxClient.ts")>("/src/sharedOutboxClient.ts");
  const client = outbox.sharedOutboxClient(), target = outbox.sharedOutboxTarget(session);
  client.observe([session]);
  const { ConversationComposer } = await ssr.loadModule<typeof import("../../packages/ui/src/ConversationComposer.tsx")>("/src/ConversationComposer.tsx");
  const { SharedOutgoingReplies } = await ssr.loadModule<typeof import("../../packages/ui/src/SharedOutgoingReplies.tsx")>("/src/SharedOutgoingReplies.tsx");
  await act(async () => root.render(createElement("div", null,
    createElement(ConversationComposer, { session, machineReachable: true, onBusyChange() {}, onVoiceOpenChange() {} }),
    createElement(SharedOutgoingReplies, { session, messages: [] }))));
  const editor = container.querySelector('[aria-label="Reply to session"]');
  const props = Object.keys(editor).find(key => key.startsWith("__reactProps$"))!;
  const text = "Summarize the fixture.";
  await act(async () => editor[props].onChange({ target: { value: text } }));
  await act(async () => container.querySelector('[aria-label="Send reply"]').click());
  for (let n = 0; n < 100 && !posts.length; n++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.deepEqual(admissions, [{ text, expected_session_incarnation: "inc-a" }]);
  assert.equal(typeof posts[0]?.request_id, "string");
  assert.equal(posts[0]?.expected_session_incarnation, "inc-a");
  assert.equal(posts[0]?.require_idle, true);
  await act(async () => { window.dispatchEvent(new window.Event("online")); });
  for (let n = 0; n < 20 && !container.textContent.includes("Unknown"); n++) {
    await act(async () => { await client.sync(target); });
  }
  await act(async () => { await client.sync(target); });
  assert.equal(editor.value, "");
  assert.match(container.textContent, /Unknown/);
  assert.ok(container.textContent.includes(text));
  const actions = [...container.querySelectorAll("button")].map(button => button.textContent);
  assert.ok(actions.includes("Check and resend") && !actions.includes("Resend") && !actions.includes("Send again anyway"));
  assert.equal(posts.length, 1);
  assert.deepEqual(transcript, [text]);
});
