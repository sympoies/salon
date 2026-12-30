import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startEdge } from "@agent-console/edge/start";
import type { EdgeExtension, EdgeFirstReplyResult, EdgeOutboxInput, EdgeOutboxResult } from "@agent-console/edge/extensions";
import { normalizeOrder, projectPublicAgentSession } from "@agent-console/shared/api";
import { normalizeConversationAudio, type ConversationAudio } from "@agent-console/shared/conversation-audio";
import { normalizeConversationImages, type ConversationImage } from "@agent-console/shared/conversation-images";
import { normalizeRefusedOutboxAction, type RefusedOutboxAction } from "@agent-console/shared/shared-outbox";
import * as nativeConnectionApi from "@agent-console/ui/native-connection";

assert.deepEqual(Object.keys(nativeConnectionApi), ["nativeConnection", "registerNativeConnectionAdapter"]);
assert.deepEqual(nativeConnectionApi.nativeConnection(), { unavailable: true });
// Exercise the compiled runtime used by the installed host entrypoint.
const runtime = await import(new URL("./runtime.js", import.meta.resolve("@agent-console/ui/native-connection")).href);
const writes: unknown[] = [];
const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { protocol: "tauri:" } } });
for (const [platform, userAgent, mac, android] of [
  ["iPhone", "iPhone", false, false], ["MacIntel", "Macintosh", true, false],
  ["Linux", "Android", false, true],
] as const) {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform, userAgent } });
  assert.equal(runtime.isMacTauri(), mac);
  assert.equal(runtime.isAndroidTauri(), android);
}
if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
else Reflect.deleteProperty(globalThis, "window");
if (previousNavigator) Object.defineProperty(globalThis, "navigator", previousNavigator);
else Reflect.deleteProperty(globalThis, "navigator");
const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const previousSessionStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: () => null, setItem: (...args: unknown[]) => writes.push(args), removeItem: (...args: unknown[]) => writes.push(args),
} });
Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: globalThis.localStorage });
let stored = { serverUrl: "https://old.example.test", token: "fixture-credential" };
let fail = false;
await nativeConnectionApi.registerNativeConnectionAdapter({
  async load() { return stored; },
  async save(value) { if (fail) throw new Error("private adapter detail"); stored = value; },
});
assert.deepEqual(nativeConnectionApi.nativeConnection(), stored);
await runtime.saveServerUrl("https://new.example.test/path");
assert.deepEqual(stored, { serverUrl: "https://new.example.test", token: "" });
await runtime.saveToken(" replacement ");
assert.deepEqual(nativeConnectionApi.nativeConnection(), { serverUrl: "https://new.example.test", token: "replacement" });
await runtime.saveToken("");
assert.deepEqual(stored, { serverUrl: "https://new.example.test", token: "" });
fail = true;
await assert.rejects(runtime.saveToken("not-persisted"), /^Error: Could not save native connection storage\.$/);
assert.deepEqual(stored, { serverUrl: "https://new.example.test", token: "" });
assert.deepEqual(writes, []);
await assert.rejects(nativeConnectionApi.registerNativeConnectionAdapter({
  async load() { throw new Error("private adapter detail"); }, async save() {},
}), /^Error: Could not load native connection storage\.$/);
assert.deepEqual(nativeConnectionApi.nativeConnection(), { unavailable: true });
assert.deepEqual(writes, []);
if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
else Reflect.deleteProperty(globalThis, "localStorage");
if (previousSessionStorage) Object.defineProperty(globalThis, "sessionStorage", previousSessionStorage);
else Reflect.deleteProperty(globalThis, "sessionStorage");
assert.deepEqual(normalizeOrder({ order: ["a", "a", ""] }), ["a"]);
const launch_env = { AGENT_RUNTIME_SUPPRESS_MEMORY: "1", AGENT_RUNTIME_SUPPRESS_HEALTH: "", AGENT_RUNTIME_CUSTOM_SWITCH: "a=b" };
assert.deepEqual(projectPublicAgentSession({ launch_env, env: { PRIVATE_TOKEN: "fixture-only" } }), { launch_env });
const refusedAction: RefusedOutboxAction = {
  operation: "discard_refused", expected_session_incarnation: "fixture-incarnation", base_revision: 1,
};
assert.deepEqual(normalizeRefusedOutboxAction(refusedAction), refusedAction);
assert.equal(normalizeRefusedOutboxAction({ ...refusedAction, base_revision: 0 }), null);
assert.equal(normalizeRefusedOutboxAction({ ...refusedAction, operation: "cancel" }), null);
const image: ConversationImage = { id: `${"a".repeat(16)}.0.u0-0.${"b".repeat(32)}` };
assert.deepEqual(normalizeConversationImages([{ ...image, path: "/workspace/image.png" }, { id: "https://example.invalid/image.png" }]), [image]);
const audio: ConversationAudio = { id: image.id, original_name: "note.ogg", mime: "audio/ogg" };
assert.deepEqual(normalizeConversationAudio([{ ...audio, path: "/workspace/note.ogg" }], "user"), [audio]);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const imageCredentials: Array<string | undefined> = [];
const outboxInput: EdgeOutboxInput = {
  inputId: "packed-input",
  target: { machine: "fixture", sessionId: "packed-session", sessionIncarnation: "packed-incarnation" },
  text: "Example reply",
  source: { channel: "companion", label: "Companion device", prefix: "(companion) " },
};
// A second, running session lets a scoped pane submission dispatch to a durable receipt without
// disturbing the stopped-session fixture the receipt_not_submitted check relies on.
const scopedSession = { id: "scoped-session", incarnation: "scoped-incarnation" };
const scopedReceipts = new Map<string, Record<string, unknown>>();
// Server-side controls for the synthetic upstream daemon. "lost" records a dispatch, stores the
// receipt, then holds the response until the probe arms the drop, leaving the attempt uncertain;
// running=false keeps the scoped session stopped so admitted work stays queued and unattempted
// (delayed) until the session runs again.
const upstreamState = { mode: "normal" as "normal" | "lost", running: true, dropArmed: false };
// Server-side counters for the installed pane's scoped submissions: every admission attempt the
// pane makes through the conversation route, every upstream dispatch the edge performs (by
// request ID and by reply text), and every original-receipt lookup reconciliation performs.
// They let the probe assert a single submit per reply, idempotent intent replay, no dispatch
// while the dynamic scope is lost, and receipt-only recovery of an uncertain attempt.
const promptDispatches: string[] = [];
const promptDispatchTexts: string[] = [];
// Each original-receipt lookup records the request ID it served and whether the dynamic scope
// was still active at lookup time, so reconciliation under a revoked scope is distinguishable
// from reconciliation under an active one.
const receiptLookups: { requestId: string; scopeActive: boolean }[] = [];
const conversationAdmissions: { inputId: string; text: string }[] = [];
const upstream = createServer((request, response) => {
  if (request.url?.includes("/images/")) {
    imageCredentials.push(request.headers.authorization);
    response.writeHead(200, { "content-type": "image/png", "content-disposition": "inline; filename*=UTF-8''original%20plot.png", "set-cookie": "upstream=fixture" });
    response.end(png);
  } else if (request.method === "POST" && request.url === `/sessions/${scopedSession.id}/prompt/v2`) {
    let raw = "";
    request.on("data", chunk => { raw += chunk; });
    request.on("end", () => {
      const body = JSON.parse(raw) as { request_id?: string; expected_session_incarnation?: string; text?: string };
      promptDispatches.push(String(body.request_id));
      promptDispatchTexts.push(String(body.text ?? ""));
      const receipt = { request_id: body.request_id, session_id: scopedSession.id,
        session_incarnation: body.expected_session_incarnation, outcome: "submitted", code: null };
      scopedReceipts.set(String(body.request_id), receipt);
      // An uncertain attempt: the dispatch is recorded and the receipt stored, but the response
      // never arrives. The edge must reconcile against the original receipt, never resubmit.
      // Hold the response until the probe observes the submit and revokes the scope, then drop
      // the connection: a fixed timer would let the receipt lookup race the revocation and
      // complete while the scope is still active. The fallback deadline only exists so a
      // stalled driver cannot hang the probe; the scenario assertions fail first.
      if (upstreamState.mode === "lost") {
        void (async () => {
          const deadline = Date.now() + 20_000;
          while (!upstreamState.dropArmed && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          try { request.socket.destroy(); } catch { /* the socket may already be gone */ }
        })();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, data: { receipt, submitted: true, session_incarnation: body.expected_session_incarnation } }));
    });
  } else if (request.method === "GET" && request.url?.startsWith(`/sessions/${scopedSession.id}/prompt/v2/receipts/`)) {
    const id = request.url.split("/receipts/")[1]!.split("?")[0]!;
    receiptLookups.push({ requestId: id, scopeActive: submissionScopeState.active });
    const receipt = scopedReceipts.get(id);
    response.writeHead(receipt ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(receipt ? { ok: true, data: { receipt } } : { ok: false, error: { code: "prompt-receipt-not-found" } }));
  } else {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, data: { sessions: [
      { id: outboxInput.target.sessionId, agent: "codex", status: "stopped",
        session_incarnation: outboxInput.target.sessionIncarnation },
      { id: scopedSession.id, agent: "codex", status: upstreamState.running ? "running" : "stopped",
        session_incarnation: scopedSession.incarnation,
        provider_resume: { provider: "codex", session_id: "scoped-thread" } },
    ] } }));
  }
});
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const upstreamAddress = upstream.address();
assert.ok(upstreamAddress && typeof upstreamAddress !== "string");
// The opt-in dynamic submission scope. Only a strict true authorizes; the probe flips it to
// demonstrate that a changed or unavailable scope refuses new scoped work server-side.
const submissionScopeState = { active: true };
const extension: EdgeExtension = {
  id: "fixture",
  submissionScope: () => submissionScopeState.active,
  routes: [
    { id: "ping", pattern: "/api/ext/fixture/ping", methods: ["GET"], permission: "debug",
      handle: context => context.sendJson(200, { fixture: true }) },
    { id: "reply", pattern: "/api/ext/fixture/reply/:intent", methods: ["GET"], permission: "debug",
      async handle(context) {
        const result: EdgeFirstReplyResult = await context.conversation.firstReplyAfter({
          target: { ...outboxInput.target, sessionCreatedAt: "2026-01-01T00:00:00Z" },
          outboxIntentId: context.params.intent!,
        });
        context.sendJson(200, result);
      },
    },
    { id: "input", pattern: "/api/ext/fixture/input", methods: ["PUT", "GET"], permission: "debug",
      async handle(context) {
        const result: EdgeOutboxResult<200 | 201> = context.method === "PUT"
          ? await context.outbox.admit(outboxInput)
          : await context.outbox.get({ inputId: outboxInput.inputId, channel: outboxInput.source.channel });
        context.sendJson(result.status, result);
      } },
    // The route a packed consumer registers with the conversation pane. It admits the pane's own
    // scoped intent from the request body; the pane never chooses a target on its own.
    { id: "conversation", pattern: "/api/ext/fixture/conversation", methods: ["PUT", "GET"], permission: "debug",
      async handle(context) {
        if (context.method === "PUT") {
          const body = await context.readJsonBody() as { inputId?: unknown; target?: unknown; text?: unknown } | undefined;
          const target = body?.target as Record<string, unknown> | undefined;
          if (typeof body?.inputId !== "string" || !target || typeof target.machine !== "string"
            || typeof target.sessionId !== "string" || typeof target.sessionIncarnation !== "string"
            || typeof body.text !== "string") {
            context.sendJson(400, { ok: false, status: 400, error: { status: 400, code: "invalid-request" } });
            return;
          }
          conversationAdmissions.push({ inputId: body.inputId, text: body.text });
          const result = await context.outbox.admit({ inputId: body.inputId,
            target: { machine: target.machine, sessionId: target.sessionId, sessionIncarnation: target.sessionIncarnation },
            text: body.text, source: { channel: "pane", label: "Conversation pane", prefix: "" } });
          context.sendJson(result.status, result);
        } else {
          const inputId = context.url.searchParams.get("inputId");
          if (!inputId) { context.sendJson(400, { ok: false, status: 400, error: { status: 400, code: "invalid-request" } }); return; }
          const result = await context.outbox.get({ channel: "pane", inputId });
          context.sendJson(result.status, result);
        }
      } },
  ],
};
const stateDirectory = mkdtempSync(join(tmpdir(), "packed-edge-state-"));
const edgeEnv = {
  AGENT_CONSOLE_EDGE_HOST: "127.0.0.1", AGENT_CONSOLE_EDGE_PORT: "0",
  AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "fixture", url: `http://127.0.0.1:${upstreamAddress.port}`, token: "fixture-daemon-token" }]),
  AGENT_CONSOLE_STATE_DB: join(stateDirectory, "state.sqlite"),
  AGENT_CONSOLE_TOKEN: "fixture-token", AGENT_CONSOLE_UI_DIR: fileURLToPath(new URL("./dist", import.meta.url)),
};
// Reassigned when the installed edge restarts against the same durable store mid-probe.
let server = startEdge(edgeEnv, { extensions: [extension] });

async function checkSubmittedUi(base: string) {
  const profile = mkdtempSync(join(tmpdir(), "packed-ui-chrome-"));
  const chrome = spawn(process.env.CHROME_BIN ?? "google-chrome", ["--headless", "--no-sandbox", "--disable-gpu",
    "--no-first-run", "--password-store=basic", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
  { stdio: ["ignore", "ignore", "pipe"], detached: true });
  let socket: WebSocket | undefined;
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      let output = "";
      const timeout = setTimeout(() => reject(Error(`Chrome endpoint timeout: ${output.slice(-2000)}`)), 10_000);
      chrome.once("error", error => { clearTimeout(timeout); reject(error); });
      chrome.stderr.on("data", bytes => {
        output += bytes;
        const match = output.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) { clearTimeout(timeout); resolve(match[1]!); }
      });
    });
    socket = new WebSocket(endpoint);
    await once(socket, "open");
    let sequence = 0;
    const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
    socket.addEventListener("message", event => {
      const value = JSON.parse(String(event.data)), call = pending.get(value.id);
      if (call) { pending.delete(value.id); value.error ? call.reject(Error(value.error.message)) : call.resolve(value.result); }
    });
    const rpc = (method: string, params = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      socket!.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    const { targetId } = await rpc("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await rpc("Target.attachToTarget", { targetId, flatten: true });
    await rpc("Page.enable", {}, sessionId);
    await rpc("Page.addScriptToEvaluateOnNewDocument", { source: `window.fixtureErrors=[]; window.imageDownload=null;
      const nativeFetch=window.fetch.bind(window), nativeAnchorClick=HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click=function(){ if(!this.download){nativeAnchorClick.call(this);return;}
        const name=this.download; void nativeFetch(this.href).then(response=>response.arrayBuffer())
          .then(buffer=>window.imageDownload={name,bytes:Array.from(new Uint8Array(buffer))}); };
      // Inspect as soon as the fixture is published, before React initializes
      // the journal. An observer must not create a schema-less database.
      let submittedFixture;
      Object.defineProperty(window, 'submittedFixture', { configurable: true,
        get: () => submittedFixture,
        set: value => { submittedFixture = value; void value.inspect(); } });
      addEventListener('error',event=>fixtureErrors.push(event.message));
      addEventListener('unhandledrejection',event=>fixtureErrors.push(String(event.reason)));` }, sessionId);
    const evaluate = async (expression: string) => {
      const result = await rpc("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
      assert.equal(result.exceptionDetails, undefined, "browser fixture evaluation completes");
      return result.result.value;
    };
    let expectedWrites = 0;
    const wait = async (matches: (value: any) => boolean) => {
      const deadline = Date.now() + 15_000;
      let value;
      do {
        value = await evaluate("window.submittedFixture?.inspect()");
        if (value?.ready && value.submittedRows === 1 && matches(value)) {
          assert.equal(value.writes, expectedWrites); assert.deepEqual(value.unexpected, []);
          assert.deepEqual(await evaluate("window.fixtureErrors"), []);
          return value;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      const fixtureErrors = await evaluate("window.fixtureErrors");
      assert.fail(`public UI did not reach expected state: ${JSON.stringify({ value, fixtureErrors })}`);
    };
    const displayReadsBefore = imageCredentials.length;
    await rpc("Page.navigate", { url: `${base}/?submitted-fixture` }, sessionId);
    const before = await wait(value => value.outboxReads > 0);
    assert.equal(before.visibleEchoes, 0, "another client's submitted reply is not a local echo before history arrives");
    expectedWrites = 1;
    const theme = await evaluate("window.themeFixture.inspect()");
    assert.ok(theme.hook === "dark" || theme.hook === "paper", `the packed theme hook resolves a theme: ${JSON.stringify(theme)}`);
    assert.deepEqual(theme, { hook: theme.hook, attribute: theme.hook, meta: theme.hook === "paper" ? "#f4f3ed" : "#011627" },
      "the installed consumer sees the resolved theme on the root element and in theme-color");
    await evaluate("window.submittedFixture.send()");
    const sent = await wait(value => value.writes === 1 && value.visibleEchoes === 1);
    assert.equal(sent.visibleEchoes, 1, "the sender's submitted echo stays visible until matching history");
    await evaluate("window.submittedFixture.handover()");
    const handed = await wait(value => value.historyReads > before.historyReads && value.proofCount === 1);
    assert.equal(handed.visibleEchoes, 0, "matching history takes over the outgoing echo");
    assert.equal(handed.matchingHistoryTurns, 1, "exactly one matching history turn remains visible");
    await evaluate("document.querySelector('[aria-label=\\\"Open image 1\\\"]')?.click()");
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const poll = async () => {
        try {
          const loaded = await evaluate("document.querySelector('[aria-label=\\\"Conversation images\\\"] img')?.naturalWidth > 0");
          if (loaded) { resolve(); return; }
          if (Date.now() >= deadline) { reject(Error("packed UI image did not load")); return; }
          setTimeout(poll, 50);
        } catch (error) { reject(error); }
      };
      void poll();
    });
    assert.ok(imageCredentials.length > displayReadsBefore, "display uses an authenticated image read");
    const downloadReadsBefore = imageCredentials.length;
    await evaluate("document.querySelector('[aria-label=\\\"Download image\\\"]')?.click()");
    const imageDownload = await new Promise<any>((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const poll = async () => {
        try {
          const value = await evaluate("window.imageDownload");
          if (value) { resolve(value); return; }
          if (Date.now() >= deadline) { reject(Error("packed UI did not complete the image save")); return; }
          setTimeout(poll, 50);
        } catch (error) { reject(error); }
      };
      void poll();
    });
    assert.ok(imageCredentials.length > downloadReadsBefore, "download uses an authenticated image read");
    assert.deepEqual(imageDownload, { name: "original plot.png", bytes: [...png] }, "compiled UI saves the authenticated original bytes and filename");
    expectedWrites = 0;
    await rpc("Page.navigate", { url: `${base}/?submitted-fixture&later` }, sessionId);
    const remounted = await wait(value => value.outboxReads > 0 && value.proofCount === 1);
    assert.equal(remounted.visibleEchoes, 0, "fresh document with a later history window preserves durable handover");
    await rpc("Page.navigate", { url: `${base}/?submitted-fixture&association` }, sessionId);
    const associatedBefore = await wait(value => value.outboxReads > 0);
    expectedWrites = 1;
    await evaluate("window.submittedFixture.send()");
    await wait(value => value.writes === 1 && value.visibleEchoes === 1);
    await evaluate("window.submittedFixture.handover()");
    const associated = await wait(value => value.historyReads > associatedBefore.historyReads && value.matchingHistoryTurns === 1);
    if (process.env.SALON_UI_EVIDENCE_DIR) {
      mkdirSync(process.env.SALON_UI_EVIDENCE_DIR, { recursive: true });
      for (const width of [1280, 390]) {
        await rpc("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 }, sessionId);
        const shot = await rpc("Page.captureScreenshot", { format: "png" }, sessionId);
        writeFileSync(join(process.env.SALON_UI_EVIDENCE_DIR, `associated-${width}.png`), Buffer.from(shot.data, "base64"));
      }
      writeFileSync(join(process.env.SALON_UI_EVIDENCE_DIR, "associated.json"), JSON.stringify(associated, null, 2));
    }
    assert.equal(associated.visibleEchoes, 0, "installed UI uses the association despite provider-transformed text");
    assert.equal(associated.proofCount, 1, "installed UI retains exactly one associated proof");
    expectedWrites = 0;
    await rpc("Page.navigate", { url: `${base}/?submitted-fixture&association&later` }, sessionId);
    const associatedRemount = await wait(value => value.outboxReads > 0 && value.proofCount === 1);
    assert.equal(associatedRemount.visibleEchoes, 0, "associated handover survives an installed-consumer remount");
    // The installed pane opts into the packaged scoped conversation submission contract and
    // reconciles against the installed synthetic edge over real HTTP: one submit per reply,
    // receipt-only confirmation, and a refused scoped admission kept locally until the scope
    // returns and the same immutable intent replays to its original receipt.
    const paneText = "Scoped pane reply from the installed consumer";
    const refusedPaneText = "Refused scoped pane reply";
    const dispatchesBefore = promptDispatches.length;
    const scopedOutboxUrl = `/api/sessions/fixture/${scopedSession.id}/outbox?expected_session_incarnation=${scopedSession.incarnation}`;
    const scopedReadHeaders = { authorization: "Bearer fixture-token", "x-console-expected-principal": "legacy" };
    const readScopedItems = async () => ((await (await fetch(`${base}${scopedOutboxUrl}`, { headers: scopedReadHeaders })).json()) as
      { ok: boolean; data?: { items?: Array<{ id: string; text: string; state: string; request_id?: string | null; error_code?: string | null; receipt?: { outcome?: string; request_id?: string } | null }> } }).data?.items ?? [];
    await rpc("Page.navigate", { url: `${base}/?scoped-pane-fixture` }, sessionId);
    const waitScoped = async (matches: (value: any) => boolean) => {
      const deadline = Date.now() + 30_000;
      let value;
      do {
        value = await evaluate("window.scopedPaneFixture?.inspect()");
        if (value?.ready && matches(value)) {
          assert.deepEqual(await evaluate("window.fixtureErrors"), []);
          return value;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      const fixtureErrors = await evaluate("window.fixtureErrors");
      assert.fail(`scoped pane did not reach expected state: ${JSON.stringify({ value, fixtureErrors })}`);
    };
    await waitScoped(value => value.ready);
    await evaluate(`window.scopedPaneFixture.send(${JSON.stringify(paneText)})`);
    const reconciled = await waitScoped(value => {
      const item = value.items.find((candidate: { text: string }) => candidate.text === paneText);
      return value.admissions.length === 0 && item?.state === "submitted" && item.receipt?.outcome === "submitted"
        && value.localIntentIds.includes(item.id) && value.submittedEchoTexts.some((text: string) => text.includes(paneText));
    });
    assert.equal(conversationAdmissions.filter(entry => entry.text === paneText).length, 1,
      "the installed pane submitted its scoped reply exactly once");
    const paneItems = (await readScopedItems()).filter(item => item.text === paneText);
    assert.equal(paneItems.length, 1, "the durable outbox holds exactly one record for the pane's reply");
    assert.equal(paneItems[0]!.state, "submitted");
    assert.equal(paneItems[0]!.receipt?.outcome, "submitted");
    assert.equal(paneItems[0]!.request_id, paneItems[0]!.receipt?.request_id, "the durable record reconciles against its original receipt");
    assert.equal(promptDispatches.length, dispatchesBefore + 1, "exactly one upstream dispatch carried the pane's reply");
    // A changed dynamic scope refuses the pane's next scoped admission server-side; the journal
    // keeps the reply and the refusal surfaces until the scope returns.
    submissionScopeState.active = false;
    await evaluate(`window.scopedPaneFixture.send(${JSON.stringify(refusedPaneText)})`);
    const refused = await waitScoped(value => value.admissions.some((item: { text: string; attempted: boolean }) =>
      item.text === refusedPaneText && item.attempted)
      && value.errorNote?.includes("Access changed")
      && value.uploadingEchoTexts.some((text: string) => text.includes(refusedPaneText)));
    assert.equal(refused.admissions.length, 1, "the refused scoped admission stays the only journal admission");
    assert.equal((await readScopedItems()).some(item => item.text === refusedPaneText), false,
      "a refused scoped admission creates no durable record");
    const refusedAdmissions = conversationAdmissions.filter(entry => entry.text === refusedPaneText);
    assert.ok(refusedAdmissions.length >= 1, "the pane asked the extension route to admit the refused reply");
    assert.equal(new Set(refusedAdmissions.map(entry => entry.inputId)).size, 1,
      "every replayed attempt reuses the pane's original immutable intent ID");
    // The scope returns: the same admission replays to one durable record and its receipt.
    submissionScopeState.active = true;
    const recovered = await waitScoped(value => {
      const item = value.items.find((candidate: { text: string }) => candidate.text === refusedPaneText);
      return value.admissions.length === 0 && item?.state === "submitted" && item.receipt?.outcome === "submitted"
        && value.localIntentIds.includes(item.id) && !value.errorNote?.includes("Access changed")
        && value.submittedEchoTexts.some((text: string) => text.includes(refusedPaneText));
    });
    const recoveredItems = (await readScopedItems()).filter(item => item.text === refusedPaneText);
    assert.equal(recoveredItems.length, 1, "the replayed admission stayed a single durable record");
    assert.equal(recoveredItems[0]!.state, "submitted");
    assert.equal(recoveredItems[0]!.receipt?.outcome, "submitted");
    assert.equal(recoveredItems[0]!.request_id, recoveredItems[0]!.receipt?.request_id);
    assert.equal(promptDispatches.length, dispatchesBefore + 2, "the lost scope dispatched nothing; recovery dispatched once more");
    type ScopedRecord = Awaited<ReturnType<typeof readScopedItems>>[number];
    const waitForRecord = async (text: string, predicate: (item: ScopedRecord) => boolean) => {
      const deadline = Date.now() + 30_000;
      do {
        let items: ScopedRecord[];
        try {
          items = await readScopedItems();
        } catch (error) {
          // The restart window can transiently kill an installed-edge connection while the
          // pooled socket is reaped; only network-level failures are retried so a malformed
          // response still fails the probe. The durable record survives every restart.
          if (!(error instanceof TypeError)) throw error;
          await new Promise(resolve => setTimeout(resolve, 100));
          continue;
        }
        const item = items.find(candidate => candidate.text === text);
        if (item && predicate(item)) return item;
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      return assert.fail(`durable outbox record never reached the expected state: ${JSON.stringify(text)}`);
    };
    // A delayed, unattempted reply survives a restart against the same durable store and is
    // still refused in place once the scope is lost: the session stays stopped so the admitted
    // work is never dispatched, and the refused work never reaches the upstream at all.
    const delayedPaneText = "Delayed scoped pane reply";
    upstreamState.running = false;
    await evaluate(`window.scopedPaneFixture.send(${JSON.stringify(delayedPaneText)})`);
    const delayedQueued = await waitForRecord(delayedPaneText, item => item.state === "queued");
    assert.equal(promptDispatchTexts.filter(text => text === delayedPaneText).length, 0,
      "the delayed reply stays unattempted while the session is stopped");
    await waitScoped(value => value.items.some((item: { text: string }) => item.text === delayedPaneText));
    // Restart the installed edge against the same durable store and the same origin, so the
    // pane keeps its journal, its login and the pane's ownership of the delayed reply.
    const restartAddress = server.address();
    assert.ok(restartAddress && typeof restartAddress !== "string");
    server.closeAllConnections();
    await server.shutdown();
    server = startEdge({ ...edgeEnv, AGENT_CONSOLE_EDGE_PORT: String(restartAddress.port) }, { extensions: [extension] });
    if (!server.listening) await once(server, "listening");
    const survivedRestart = await waitForRecord(delayedPaneText, item => item.state === "queued");
    assert.equal(survivedRestart.id, delayedQueued.id, "the unattempted reply survives the restart as the same durable record");
    submissionScopeState.active = false;
    upstreamState.running = true;
    const delayedRefused = await waitForRecord(delayedPaneText, item => item.state === "refused");
    assert.equal(delayedRefused.error_code, "outbox-authorization-changed",
      "the lost scope refuses the delayed work in place");
    assert.equal(promptDispatchTexts.filter(text => text === delayedPaneText).length, 0,
      "a restart never turns a lost-scope reply into an upstream submit");
    assert.equal((await readScopedItems()).filter(item => item.text === delayedPaneText).length, 1,
      "the in-place refusal kept exactly one durable record");
    assert.equal(conversationAdmissions.filter(entry => entry.text === delayedPaneText).length, 1,
      "the pane admitted the delayed reply exactly once and never re-admitted it");
    await waitScoped(value => value.items.some((item: { text: string; state: string }) =>
      item.text === delayedPaneText && item.state === "refused") && value.ready);
    // An uncertain attempt reconciles against its original receipt: the dispatch response is
    // lost after one submit, and reconciliation reads the receipt without submitting again,
    // even while the scope is lost.
    submissionScopeState.active = true;
    upstreamState.mode = "lost";
    const uncertainPaneText = "Uncertain scoped pane reply";
    const lookupsBefore = receiptLookups.length;
    const dispatchesBeforeUncertain = promptDispatches.length;
    await evaluate(`window.scopedPaneFixture.send(${JSON.stringify(uncertainPaneText)})`);
    // Wait until the upstream actually received the uncertain attempt; the lost-mode response is
    // held, so the scope can be revoked while the outcome is still in flight. Revoking before
    // arming the drop makes the reconciliation lookup observe the revoked scope deterministically,
    // and reconciliation must be unaffected by the scope loss.
    const dispatchDeadline = Date.now() + 10_000;
    while (!promptDispatchTexts.includes(uncertainPaneText)) {
      if (Date.now() >= dispatchDeadline) assert.fail("the uncertain attempt was never dispatched upstream");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const uncertainRequestId = promptDispatches[promptDispatchTexts.indexOf(uncertainPaneText)]!;
    submissionScopeState.active = false;
    upstreamState.dropArmed = true;
    const uncertainSettled = await waitForRecord(uncertainPaneText,
      item => item.state === "submitted" && item.receipt?.outcome === "submitted");
    assert.equal(uncertainSettled.request_id, uncertainSettled.receipt?.request_id,
      "the uncertain attempt reconciles against its original receipt");
    assert.equal(uncertainSettled.request_id, uncertainRequestId,
      "the original POST and the settled receipt share one request ID");
    assert.equal(promptDispatchTexts.filter(text => text === uncertainPaneText).length, 1,
      "reconciliation read the original receipt and never submitted again");
    assert.equal(promptDispatches.length, dispatchesBeforeUncertain + 1,
      "exactly one upstream submit carries the reconciled attempt");
    const uncertainLookups = receiptLookups.slice(lookupsBefore).filter(entry => entry.requestId === uncertainRequestId);
    assert.ok(uncertainLookups.length >= 1, "reconciliation used the original receipt lookup");
    assert.ok(uncertainLookups.every(entry => entry.scopeActive === false),
      "the original receipt lookup observed the revoked scope");
    await waitScoped(value => {
      const item = value.items.find((candidate: { text: string }) => candidate.text === uncertainPaneText);
      return item?.state === "submitted" && item.receipt?.outcome === "submitted"
        && value.localIntentIds.includes(item.id) && value.admissions.length === 0
        && value.submittedEchoTexts.some((text: string) => text.includes(uncertainPaneText));
    });
    upstreamState.mode = "normal";
    upstreamState.dropArmed = false;
    submissionScopeState.active = true;
    await rpc("Page.navigate", { url: `${base}/?reorder-fixture` }, sessionId);
    const reorder = await new Promise<any>((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const poll = async () => {
        try {
          const value = await evaluate(`(async () => { const list = document.querySelector("ul.reorder-list");
            const labels = [...document.querySelectorAll(".reorder-row-label")].map(node => node.textContent);
            if (!list || labels.length < 2) return null;
            document.querySelector('[aria-label="Move build up"]').click();
            await new Promise(done => setTimeout(done, 50));
            return { before: labels, list: getComputedStyle(list).listStyleType, display: getComputedStyle(list).display,
              after: [...document.querySelectorAll(".reorder-row-label")].map(node => node.textContent) }; })()`);
          if (value) { resolve(value); return; }
          if (Date.now() >= deadline) { reject(Error("packed ReorderList did not render")); return; }
          setTimeout(poll, 50);
        } catch (error) { reject(error); }
      };
      void poll();
    });
    assert.deepEqual(reorder, { before: ["Planner", "Builder"], list: "none", display: "grid", after: ["Builder", "Planner"] },
      "the installed ReorderList renders two items with its own styles and reorders them");
    console.log(`packed public UI: PASS ${JSON.stringify({ before, handed, remounted, reorder,
      scopedPane: { submittedEchoes: reconciled.submittedEchoTexts.length, keptRefusal: refused.errorNote !== null,
        recoveredEchoes: recovered.submittedEchoTexts.length } })}`);
  } finally {
    socket?.close();
    if (chrome.exitCode === null && chrome.signalCode === null) {
      const exited = once(chrome, "exit"); chrome.kill("SIGTERM");
      const escalate = setTimeout(() => chrome.kill("SIGKILL"), 5_000);
      await exited; clearTimeout(escalate);
    }
    // Chrome helper processes outlive the main process and can still write into the profile.
    if (chrome.pid !== undefined) try { process.kill(-chrome.pid, "SIGKILL"); } catch { /* group already gone */ }
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
try {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { authorization: "Bearer fixture-token" };
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/api/sessions`)).status, 401);
  assert.equal((await fetch(`${base}/api/sessions`, { headers })).status, 200);
  assert.equal((await fetch(`${base}/api/ext/fixture/ping`)).status, 401);
  const ping = await fetch(`${base}/api/ext/fixture/ping`, { headers });
  assert.equal(ping.status, 200);
  assert.deepEqual(await ping.json(), { fixture: true });
  const inputUrl = `${base}/api/ext/fixture/input`;
  const admitted = await fetch(inputUrl, { method: "PUT", headers });
  assert.equal(admitted.status, 201);
  const admission = await admitted.json() as EdgeOutboxResult<200 | 201>;
  assert.ok(admission.ok);
  assert.deepEqual(admission.record.source, outboxInput.source);
  assert.equal(admission.record.state, "queued");
  const read = await fetch(inputUrl, { headers });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { ok: true, status: 200, record: admission.record });
  const reply = await fetch(`${base}/api/ext/fixture/reply/${admission.record.outboxIntentId}`, { headers });
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), { status: "unavailable", reason: "receipt_not_submitted" });
  // A packed consumer's scoped pane submission dispatches to a durable receipt on a running
  // session, and a changed dynamic scope refuses new scoped work server-side without dispatch.
  const conversationUrl = `${base}/api/ext/fixture/conversation`;
  const scopedTarget = { machine: "fixture", sessionId: scopedSession.id, sessionIncarnation: scopedSession.incarnation };
  const scopedAdmitted = await fetch(conversationUrl, { method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ inputId: "scoped-pane-input", target: scopedTarget, text: "Scoped pane reply" }) });
  assert.equal(scopedAdmitted.status, 201);
  const scopedAdmission = await scopedAdmitted.json() as EdgeOutboxResult<200 | 201>;
  assert.ok(scopedAdmission.ok);
  assert.equal(scopedAdmission.record.state, "queued");
  const scopedOutbox = `/api/sessions/fixture/${scopedSession.id}/outbox?expected_session_incarnation=${scopedSession.incarnation}`;
  const scopedHeaders = { ...headers, "x-console-expected-principal": "legacy" };
  const scopedDeadline = Date.now() + 20_000;
  let scopedItem: { state: string; receipt?: { outcome?: string } | null } | undefined;
  do {
    const snapshot = await (await fetch(`${base}${scopedOutbox}`, { headers: scopedHeaders })).json() as
      { ok: boolean; data?: { items?: Array<{ id: string; state: string; receipt?: { outcome?: string } | null }> } };
    scopedItem = snapshot.data?.items?.find(item => item.id === scopedAdmission.record.outboxIntentId);
    if (scopedItem?.state === "submitted" && scopedItem.receipt?.outcome === "submitted") break;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < scopedDeadline);
  assert.equal(scopedItem?.state, "submitted", "the scoped submission dispatches to a durable receipt");
  assert.equal(scopedItem?.receipt?.outcome, "submitted");
  // A changed dynamic scope refuses a new scoped admission without creating durable work.
  submissionScopeState.active = false;
  const refused = await fetch(conversationUrl, { method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ inputId: "scoped-pane-refused", target: scopedTarget, text: "Refused scoped reply" }) });
  assert.equal(refused.status, 403);
  const refusedBody = await refused.json() as { ok: boolean; error?: { code?: string } };
  assert.equal(refusedBody.ok, false);
  assert.equal(refusedBody.error?.code, "forbidden");
  const refusedRead = await fetch(`${conversationUrl}?inputId=scoped-pane-refused`, { headers });
  assert.equal(refusedRead.status, 404, "a refused scoped admission creates no durable record");
  submissionScopeState.active = true;
  const imageUrl = `${base}/api/history/sessions/fixture/history/images/${image.id}`;
  assert.equal((await fetch(imageUrl)).status, 401);
  assert.equal(imageCredentials.length, 0, "unauthenticated image reads never contact upstream");
  const imageResponse = await fetch(imageUrl, { headers });
  assert.equal(imageResponse.status, 200);
  assert.equal(imageResponse.headers.get("content-type"), "image/png");
  assert.equal(imageResponse.headers.get("content-disposition"), "inline; filename*=UTF-8''original%20plot.png");
  assert.equal(imageResponse.headers.get("cache-control"), "private, no-store");
  assert.equal(imageResponse.headers.get("set-cookie"), null);
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), png);
  assert.deepEqual(imageCredentials, ["Bearer fixture-daemon-token"]);
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /^text\/html\b/);
  const html = await page.text();
  assert.match(html, /<title>Package consumer<\/title>/);
  assert.equal(page.headers.get("cache-control"), "no-cache");
  for (const path of ["/guide", "/guide/"]) {
    const guide = await fetch(base + path, { redirect: "error" });
    assert.equal(guide.status, 200);
    assert.equal(guide.headers.get("content-type"), page.headers.get("content-type"));
    assert.equal(guide.headers.get("cache-control"), page.headers.get("cache-control"));
    assert.match(await guide.text(), /<title>Guide<\/title>/);
  }

  const assets = [...html.matchAll(/(?:src|href)="\.\/([^"?]+\.(?:js|css|png|svg))"/g)].map(match => match[1]!);
  assert.ok(assets.some(path => path.endsWith(".js")));
  assert.ok(assets.some(path => path.endsWith(".css")));
  let fontsFetched = 0;
  for (const path of assets) {
    const response = await fetch(`${base}/${path}`);
    assert.equal(response.status, 200, path);
    const mime = path.endsWith(".js") ? /^text\/javascript\b/
      : path.endsWith(".css") ? /^text\/css\b/ : path.endsWith(".png") ? /^image\/png\b/ : /^image\/svg\+xml\b/;
    assert.match(response.headers.get("content-type") ?? "", mime,
      `${path} must be an asset, not the SPA fallback`);
    if (path.endsWith(".css")) {
      const css = await response.text();
      const fonts = [...css.matchAll(/url\(["']?([^)'" ]+\.woff2)["']?\)/g)].map(match => match[1]!);
      for (const font of fonts) {
        const response = await fetch(new URL(font, `${base}/${path}`));
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type") ?? "", /^font\/woff2\b/);
        assert.ok((await response.arrayBuffer()).byteLength > 0);
        fontsFetched += 1;
      }
    }
  }
  assert.ok(fontsFetched >= 2, "both font assets survive packing and composition");
  await checkSubmittedUi(base);
  assert.ok(imageCredentials.every(credential => credential === "Bearer fixture-daemon-token"), "all image reads use the daemon credential");
  console.log("packed edge and generic UI: PASS (auth, extension route and outbox, shared runtime/refused action, authenticated image bytes, page, JS, CSS, fonts)");
} catch (error) {
  // The server deliberately catches uncaught errors; the probe must still fail.
  process.exitCode = 1;
  throw error;
} finally {
  server.closeAllConnections();
  upstream.closeAllConnections();
  await Promise.all([server, upstream].map(server => new Promise<void>((resolve, reject) =>
    server.close(error => error ? reject(error) : resolve()))));
  rmSync(stateDirectory, { recursive: true, force: true });
}
