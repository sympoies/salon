import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { IDBFactory } from "fake-indexeddb";
import { act } from "react";
import type { Plugin } from "vite";
import type { SharedOutboxItem } from "@agent-console/shared/shared-outbox";
import { assertNoElement } from "./support/domAssert.ts";
import { replyMenuItems } from "./support/replyMenu.ts";
import { session, fixture, rowText, outboxButton as button } from "./support/sharedOutboxClient.ts";

test("reply normalizes tabs and carriage returns before admission", async () => {
  const h = await fixture();
  try {
    await h.send("first\tsecond\r\nthird\rfourth");
    assert.equal(h.admissions[0]?.text, "first    second\nthird\nfourth");
  } finally { await h.close(); }
});

test("reply with unsupported control characters explains the refusal", async () => {
  const h = await fixture();
  try {
    await h.send("first\u0001second");
    assert.match(h.container.textContent ?? "", /unsupported control characters/i);
    assert.equal(h.admissions.length, 0);
    assert.equal(h.editor().value, "first\u0001second");
  } finally { await h.close(); }
});

test("over-limit reply explains the size refusal", async () => {
  const h = await fixture();
  try {
    await h.send("é".repeat(8193));
    assert.match(h.container.textContent ?? "", /16 KiB/i);
    assert.equal(h.admissions.length, 0);
    assert.equal(h.editor().value, "é".repeat(8193));
  } finally { await h.close(); }
});

test("plain reply is admitted unchanged", async () => {
  const h = await fixture();
  try {
    await h.send("first line\nsecond line");
    assert.equal(h.admissions[0]?.text, "first line\nsecond line");
  } finally { await h.close(); }
});

test("a registered conversation submission route admits the reply through the extension route", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    assert.equal(h.scopedAdmissions.length, 1, "the registered extension route received the admission");
    assert.equal(h.scopedAdmissions[0]?.text, "scoped reply");
    assert.deepEqual(h.scopedAdmissions[0]?.target, { machine: session.machine, sessionId: session.id,
      sessionIncarnation: session.session_incarnation });
    assert.equal(h.scopedAdmissions[0]?.path, "/api/ext/fixture/conversation");
    assert.equal(h.admissions.length, 0, "the core outbox route is unused while a scoped route is registered");
    assert.equal(h.client.state(h.target).admissions.length, 0, "the admitted reply leaves the journal");
    assert.equal(h.client.error(h.target), undefined);
  } finally { await h.close(); }
});

test("a scoped admission keeps the pane's ownership of its reply across the server intent ID", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    const localId = await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    const item = h.client.state(h.target).snapshot.items.find(candidate => candidate.text === "scoped reply");
    assert.ok(item, "the scoped admission queued the reply");
    assert.notEqual(item!.id, localId, "the scoped route returned a server intent ID distinct from the journal ID");
    assert.ok(h.client.state(h.target).localIntentIds?.includes(item!.id),
      "the returned server intent ID is persisted as the local owner");
    await h.showReplies();
    assert.match(h.container.textContent ?? "", /scoped reply/, "the pane still displays the reply it owns after a scoped admission");
  } finally { await h.close(); }
});

test("a refused scoped submission surfaces the refusal and keeps the reply in the journal", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    h.scopedMode("refused");
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    assert.equal(h.scopedAdmissions.length, 1, "the extension route was asked to admit");
    assert.equal(h.admissions.length, 0, "the core outbox route is unused");
    assert.equal(h.client.state(h.target).admissions.length, 1, "the refused reply stays in the journal for a later retry");
    assert.match(h.client.error(h.target) ?? "", /Access changed|text is kept|Sync unconfirmed/);
  } finally { await h.close(); }
});

test("a malformed scoped record is not confirmed and keeps the reply in the journal", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    h.scopedMode("malformed");
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    assert.equal(h.scopedAdmissions.length, 1);
    assert.equal(h.client.state(h.target).admissions.length, 1, "an unparseable record never replaces the local intent");
    assert.match(h.client.error(h.target) ?? "", /Sync unconfirmed|text is kept/);
  } finally { await h.close(); }
});

test("a scoped record claiming submission without a receipt is not confirmed", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    h.scopedMode("submitted-no-receipt");
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    assert.equal(h.scopedAdmissions.length, 1);
    assert.equal(h.client.state(h.target).admissions.length, 1, "a submitted record without a receipt never replaces the local intent");
    assert.match(h.client.error(h.target) ?? "", /Sync unconfirmed|text is kept/);
  } finally { await h.close(); }
});

test("a scoped record with a mismatched receipt outcome is not confirmed", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    h.scopedMode("receipt-mismatch");
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    assert.equal(h.scopedAdmissions.length, 1);
    assert.equal(h.client.state(h.target).admissions.length, 1, "a receipt whose outcome contradicts the state never confirms the reply");
    assert.match(h.client.error(h.target) ?? "", /Sync unconfirmed|text is kept/);
  } finally { await h.close(); }
});

test("without a registered route the pane admits through the core outbox route", async () => {
  const h = await fixture(new IDBFactory(), false, session, []);
  try {
    await h.client.enqueue(session, "core reply");
    await h.client.sync(h.target);
    assert.equal(h.admissions.length, 1, "the core outbox route admitted the reply");
    assert.equal(h.scopedAdmissions.length, 0, "no scoped route is registered");
    assert.equal(h.client.error(h.target), undefined);
  } finally { await h.close(); }
});

test("conversation submission route registration guards invalid and conflicting routes", async () => {
  // A fresh harness gives a fresh module registry, so the guard state starts unset.
  const h = await fixture(new IDBFactory(), false, session, []);
  try {
    const api = await h.ssr.loadModule<typeof import("../src/api.ts")>("/src/api.ts");
    assert.equal(api.conversationSubmissionRoute(), undefined, "no route is registered before opt-in");
    assert.throws(() => api.registerConversationSubmissionRoute("/api/other/route"),
      /must be an \/api\/ext/);
    assert.throws(() => api.registerConversationSubmissionRoute("api/ext/fixture/conversation"),
      /must be an \/api\/ext/);
    api.registerConversationSubmissionRoute("/api/ext/fixture/conversation");
    assert.throws(() => api.registerConversationSubmissionRoute("/api/ext/other/route"),
      /already registered/);
    api.registerConversationSubmissionRoute("/api/ext/fixture/conversation");
    assert.equal(api.conversationSubmissionRoute(), "/api/ext/fixture/conversation", "re-registering the same route is idempotent");
  } finally { await h.close(); }
});

test("a scoped submission reconciles to a durable submitted receipt", async () => {
  const h = await fixture(new IDBFactory(), false, session, [], "/api/ext/fixture/conversation");
  try {
    await h.client.enqueue(session, "scoped reply");
    await h.client.sync(h.target);
    const item = h.client.state(h.target).snapshot.items.find(candidate => candidate.text === "scoped reply");
    assert.ok(item, "the scoped admission queued an echo");
    assert.equal(item.state, "queued");
    // The synthetic dispatcher delivered it; the next core read reports the durable receipt.
    h.server({ revision: 2, compose_holds: [], items: [{ ...item, state: "submitted", revision: 2,
      request_id: "scoped-request", receipt: { request_id: "scoped-request", session_id: session.id,
        session_incarnation: session.session_incarnation!, outcome: "submitted", code: null } }] });
    await h.client.sync(h.target);
    const reconciled = h.client.state(h.target).snapshot.items.find(candidate => candidate.id === item.id);
    assert.equal(reconciled?.state, "submitted");
    assert.equal(reconciled?.receipt?.outcome, "submitted");
  } finally { await h.close(); }
});

test("fixture setup failure releases resources", async () => {
  if (process.env.OUTBOX_SETUP_FAILURE_CHILD === "1") {
    const failure: Plugin = { name: "fixture-setup-failure", enforce: "pre", resolveId(id) {
      if (id === "/src/ConversationComposer.tsx") throw new Error("fixture setup failure");
    } };
    await assert.rejects(fixture(new IDBFactory(), false, session, [failure]), /fixture setup failure/);
    return;
  }
  const child = spawnSync(process.execPath, ["--conditions=source", "--test", "--test-name-pattern=^fixture setup failure releases resources$", fileURLToPath(import.meta.url)], {
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, OUTBOX_SETUP_FAILURE_CHILD: "1" }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(child.error, undefined, `fixture subprocess did not exit: ${child.error?.message}`);
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.match(child.stdout, /fixture setup failure releases resources/);
});

test("failed background reads without admissions do not claim text is kept", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.failRead(); await h.client.sync(h.target);
    assert.equal(h.client.error(h.target), undefined);
    await h.client.sync(h.target);
    assert.equal(h.client.error(h.target), undefined);
  } finally { await h.close(); }
});

async function retryReconcilesAdmission(text: string) {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.online(false);
    const id = await h.client.enqueue(session, text);
    await h.showReplies(); await h.settle();
    h.online(true); h.failRead(); await act(async () => { await h.client.sync(h.target); });
    assert.match(h.container.textContent ?? "", /text is kept/);
    const retry = [...h.container.querySelectorAll("button")].find(button => button.textContent === "Retry now");
    assert.ok(retry);
    await act(async () => retry.click()); await h.settle();
    assert.equal(h.admissions[0]?.id, id);
    assert.equal(h.client.error(h.target), undefined);
  } finally { await h.close(); }
}

test("retry reconciles a pending admission with its original intent", () => retryReconcilesAdmission("pending reply"));

test("retry reconciles a hidden slash admission with its original intent", () => retryReconcilesAdmission("/status"));

for (const recovery of ["online", "focus", "visibilitychange"] as const) test(`${recovery} reconciles a pending warning`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.online(false);
    const id = await h.client.enqueue(session, "pending reply");
    await h.showReplies(); await h.settle();
    h.online(true); h.failRead(); await act(async () => { await h.client.sync(h.target); });
    assert.match(h.client.error(h.target) ?? "", /text is kept/);
    h.server({ revision: 1, compose_holds: [], items: [{ id, text: "pending reply", state: "queued", revision: 1,
      session_incarnation: "inc-1", created_at: 1, updated_at: 1, request_id: null, edit_hold: null, receipt: null, error_code: null }] });
    const view = h.container.ownerDocument.defaultView!;
    if (recovery === "online") h.online(false);
    if (recovery === "visibilitychange") Object.defineProperty(view.document, "visibilityState", { configurable: true, value: "hidden" });
    await h.settle();
    if (recovery === "online") h.online(true);
    if (recovery === "visibilitychange") Object.defineProperty(view.document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => { (recovery === "visibilitychange" ? view.document : view).dispatchEvent(new view.Event(recovery)); });
    await h.settle();
    assert.equal(h.client.error(h.target), undefined);
    assert.equal(h.client.state(h.target).admissions.length, 0);
    assert.equal(h.admissions.length, 0);
  } finally { await h.close(); }
});

for (const [code, reason] of [["structured-prompt-unsupported", /cannot receive queued replies/],
  ["outbox-shell-unavailable", /cannot run a shell command.*terminal view/],
  ["invalid-shell-command", /not a valid shell command/]] as const) test(`a reply refused with ${code} can be edited back into the composer`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.ownServer({ revision: 2, compose_holds: [], items: [{ id: "unsupported", text: "First line\nsecond line", session_incarnation: "inc-1",
      state: "refused", revision: 2, created_at: Date.now(), updated_at: Date.now(), request_id: null, receipt: null, edit_hold: null,
      error_code: code }] });
    await h.client.sync(h.target);
    const drafts = new Map<string, { text: string }>();
    await h.showReplies(session, [], undefined, drafts);
    assert.match([...h.container.querySelectorAll("[role=alert]")].map(node => node.textContent).join(" "), reason);
    const edit = [...h.container.querySelectorAll("button")].find(button => button.textContent === "Edit")!;
    assert.ok(edit, "the refusal offers Edit");
    await act(async () => edit.click()); await h.settle();
    assert.deepEqual([...drafts.values()].map(draft => draft.text), ["First line\nsecond line"]);
    assert.equal((h.patches[0] as { operation?: string }).operation, "discard_refused");
  } finally { await h.close(); }
});

const cachedReply = (id: string, state: "queued" | "sending"): SharedOutboxItem => ({ id, text: `lost ${state} reply`, state,
  session_incarnation: "inc-1", revision: 4, created_at: Date.now(), updated_at: Date.now(), request_id: state === "sending" ? `request-${id}` : null, receipt: null, edit_hold: null, error_code: null });

test("cached replies a restored server lacks become discardable local rows after two lower reads, and nothing is sent", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.ownServer({ revision: 198, compose_holds: [], items: [cachedReply("a", "queued"), cachedReply("b", "sending")] });
    await h.client.sync(h.target);
    assert.equal(h.client.state(h.target).snapshot.revision, 198);
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.sync(h.target); await h.client.sync(h.target);
    await h.showReplies();
    assert.deepEqual(rowText(h.container).map(text => /Not on the server; it may have been sent/.test(text)), [true, true]);
    const buttons = [...h.container.querySelectorAll(".history-outgoing-reply button")].map(button => button.textContent);
    assert.deepEqual(buttons.filter(label => label === "Resend" || label === "Edit"), []);
    for (let left = 2; left > 0; left--) {
      const discard = [...h.container.querySelectorAll("button")].find(button => button.textContent === "Discard")!;
      await act(async () => discard.click()); await h.settle();
    }
    await h.client.sync(h.target); await h.settle();
    assert.deepEqual(rowText(h.container), []);
    assert.equal(h.admissions.length, 0, "a lost reply is never uploaded again");
    assert.equal(h.patches.length, 0, "discarding is local");
  } finally { await h.close(); }
});

test("a new reply after the server revision moved back shows its real server state", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.ownServer({ revision: 198, compose_holds: [], items: [cachedReply("a", "sending")] });
    await h.client.sync(h.target);
    assert.equal(h.client.state(h.target).snapshot.revision, 198);
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.enqueue(session, "fresh reply");
    await h.client.sync(h.target);
    const fresh = h.admissions[0]!.id;
    h.server({ revision: 6, compose_holds: [], items: [{ ...cachedReply(fresh, "queued"), text: "fresh reply", state: "refused", error_code: "agent-blocked" }] });
    await h.client.sync(h.target); await h.client.sync(h.target);
    await h.showReplies();
    const rows = rowText(h.container);
    assert.ok(rows.some(text => text.includes("fresh reply") && text.includes("Not delivered")), rows.join(" | "));
    assert.equal(h.admissions.length, 1);
  } finally { await h.close(); }
});

test("a single lower read changes nothing", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const cached = { revision: 198, compose_holds: [], items: [cachedReply("a", "queued")] };
    await h.ownServer(cached);
    await h.client.sync(h.target);
    assert.equal(h.client.state(h.target).snapshot.revision, 198);
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.sync(h.target);
    h.server(cached);
    await h.client.sync(h.target);
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.sync(h.target);
    const state = h.client.state(h.target);
    assert.equal(state.snapshot.revision, 198);
    assert.deepEqual(state.snapshot.items.map(item => item.id), ["a"]);
  } finally { await h.close(); }
});

test("a reply the recovering read missed is shown again when the server has it", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    // Another tab cached its upload after this tab's lower read was issued.
    await h.ownServer({ revision: 198, compose_holds: [], items: [cachedReply("other", "queued")] });
    await h.client.sync(h.target);
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.sync(h.target); await h.client.sync(h.target);
    h.server({ revision: 4, compose_holds: [], items: [{ ...cachedReply("other", "queued"), state: "refused", error_code: "agent-blocked" }] });
    await h.client.sync(h.target);
    await h.showReplies();
    const rows = rowText(h.container);
    assert.equal(rows.length, 1, rows.join(" | "));
    assert.ok(rows[0]!.includes("Not delivered") && rows[0]!.includes("Resend"), rows[0]);
  } finally { await h.close(); }
});

test("a waiting reply already proven by the transcript is not restored as lost", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.ownServer({ revision: 198, compose_holds: [], items: [cachedReply("a", "queued")] });
    await h.client.sync(h.target);
    await h.cacheJournal({ ...h.client.state(h.target), submittedProofs: { a: "delivered-turn" } });
    h.server({ revision: 3, compose_holds: [], items: [] });
    await h.client.sync(h.target); await h.client.sync(h.target);
    assert.equal(h.client.state(h.target).snapshot.revision, 3);
    assert.deepEqual(h.client.state(h.target).missing ?? [], []);
  } finally { await h.close(); }
});

test("lower reads separated by a current read do not count as consecutive", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    const cached = { revision: 198, compose_holds: [], items: [cachedReply("a", "queued")] };
    const lower = { revision: 3, compose_holds: [], items: [] };
    await h.ownServer(cached);
    await h.client.sync(h.target);
    h.readOnce(lower);
    await h.client.sync(h.target); // a lower read, then a current closing read
    h.server(lower);
    await h.client.sync(h.target); // one lower read after the current one
    assert.equal(h.client.state(h.target).snapshot.revision, 198);
    assert.deepEqual(h.client.state(h.target).missing ?? [], []);
  } finally { await h.close(); }
});

test("an admitted reply shows Sending… with only Cancel", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    await h.client.enqueue(session, "immutable sent message");
    await h.client.sync(h.target); await h.client.sync(h.target);
    await h.showReplies();
    const bubble = h.container.querySelector<HTMLElement>(".history-outgoing-bubble")!;
    assert.ok(bubble);
    await act(async () => bubble.click()); await h.settle();
    assertNoElement(h.container, "textarea", "sent messages have no post-send editor");
    assert.equal(replyMenuItems().length, 0, "a normal tap leaves the menu closed");
    assert.equal(h.container.querySelector('[role="status"]')?.textContent, "Sending…");
    assert.deepEqual([...h.container.querySelectorAll("button")].map(node => node.textContent), ["Cancel"], "an admitted reply has no Resend");
    assert.equal(h.patches.length, 0);
  } finally { await h.close(); }
});

test("a stored edit from an older client is preserved without replaying its mutation or hold", async () => {
  const factory = new IDBFactory(), h = await fixture(factory, false);
  let restored: InstanceType<typeof h.module.SharedOutboxClient> | undefined;
  try {
    const original = h.client.state(h.target);
    const legacy = { ...original, mutation: { id: "earlier-reply", body: {
      operation: "save_edit", text: "preserved unsent correction", hold_id: "earlier-hold",
      expected_session_incarnation: "inc-1", base_revision: 1,
    } }, holds: [{ id: "earlier-compose-hold", owner: "old-tab", wanted: true }], release_holds: [] };
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = factory.open("agent-console-shared-admissions", 1);
      open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("targets", "readwrite"); tx.objectStore("targets").put(legacy);
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
    });
    db.close();
    restored = new h.module.SharedOutboxClient(h.client.namespace, factory);
    await restored.ready; await restored.sync(h.target);
    assert.deepEqual(restored.retainedEdits(session).map(draft => draft.text), ["preserved unsent correction"]);
    assert.deepEqual(h.requests.filter(method => method !== "GET"), []);
    assert.equal(typeof (restored as unknown as { mutate?: unknown }).mutate, "undefined");
    assert.equal(typeof (restored as unknown as { compose?: unknown }).compose, "undefined");
  } finally { restored?.close(); await h.close(); }
});

for (const provider of ["codex", "claude"] as const) test(`new busy ${provider} reply is admitted to the shared edge collection before the composer clears`, async () => {
  const h = await fixture(new IDBFactory(), true, { ...session, agent: provider,
    provider_resume: { provider, session_id: "fixture-thread" } });
  try {
    await h.send("shared next turn");
    assert.equal(h.admissions.length, 1, "the production composer admits the new intent at the edge");
    assert.equal(h.snapshot().items[0]?.text, "shared next turn");
    assert.equal(h.editor().value, "");
  } finally { await h.close(); }
});

test("new input remains keyed without Web Locks or a client-side turn-state eligibility check", async () => {
  const h = await fixture(new IDBFactory(), true, { ...session, turn_state: undefined });
  try {
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
    await h.send("Let the native provider accept this input");
    assert.equal(h.admissions.length, 1);
    assert.ok(h.admissions[0]!.id);
    assert.equal(h.editor().value, "");
  } finally { await h.close(); }
});

test("offline new intent survives local restart and uploads its original ID exactly once", async () => {
  const factory = new IDBFactory(), h = await fixture(factory, false);
  const clients: { close(): void }[] = [];
  try {
    h.online(false);
    const id = await h.client.enqueue(session, "offline original");
    assert.equal(h.client.state(h.target).admissions[0]?.attempted, false);
    assert.equal(h.admissions.length, 0);
    await h.showReplies();
    assert.equal(h.container.querySelector('[role="status"]')?.textContent, "Sending…");
    assertNoElement(h.container, "button", "a journaled reply has no Resend");
    const restored = new h.module.SharedOutboxClient(h.client.namespace, factory); clients.push(restored); await restored.ready;
    assert.equal(restored.state(h.target).admissions[0]?.id, id);
    h.online(true);
    await act(async () => { await restored.sync(h.target); await h.client.sync(h.target); });
    assert.deepEqual(h.admissions, [{ id, text: "offline original" }]);
    assert.equal(restored.state(h.target).admissions.length, 0);
  } finally { for (const client of clients) client.close(); await h.close(); }
});

for (const mode of ["lost-put", "malformed-put"] as const) test(`${mode}: ambiguous admission reconciles the same intent without a second submission`, async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.mode(mode); await h.client.enqueue(session, "uncertain admission"); await h.client.sync(h.target); await h.settle();
    // The server accepted the intention even though its ACK was unusable.
    h.mode("normal"); await h.client.sync(h.target);
    assert.equal(h.admissions.length, 1);
    assert.equal(h.client.state(h.target).snapshot.items[0]?.id, h.admissions[0]?.id);
    assert.equal(h.client.state(h.target).admissions.length, 0);
  } finally { await h.close(); }
});

test("actual incarnation replacement preserves local text without uploading it", async () => {
  const h = await fixture(new IDBFactory(), false);
  try {
    h.online(false); await h.client.enqueue(session, "old target only");
    h.client.observe([{ ...session, session_incarnation: "replacement" }]);
    h.online(true); await h.client.sync(h.target);
    assert.equal(h.admissions.length, 0);
    assert.equal(h.client.state(h.target).admissions[0]?.text, "old target only");
    assert.match(h.client.error(h.target) ?? "", /restarted/);
  } finally { await h.close(); }
});

test("unavailable durable storage preserves the composer draft and makes no queue request", async () => {
  const h = await fixture(null);
  try {
    await h.send("keep this unsaved draft");
    assert.equal(h.editor().value, "keep this unsaved draft");
    assert.equal(h.client.state(h.target).admissions.length, 0);
    assert.deepEqual(h.requests, [], "the write-capable client must establish storage before synchronizing");
    assert.match(h.container.textContent, /storage.*unavailable/i);
  } finally { await h.close(); }
});

test("account replacement during a collection read cannot upload or import the old principal's text", async () => {
  const factory = new IDBFactory(), h = await fixture(factory, false);
  const storage = await h.ssr.loadModule<typeof import("../src/storage.ts")>("/src/storage.ts");
  let replacement: InstanceType<typeof h.module.SharedOutboxClient> | undefined;
  const gate = h.blockRead();
  try {
    h.online(false); const id = await h.client.enqueue(session, "original account only");
    h.online(true); const sync = h.client.sync(h.target); await gate.entered;
    storage.setPrincipalStorageNamespace("replacement-account"); gate.release(); await sync;
    assert.equal(h.admissions.length, 0);
    assert.equal(h.client.state(h.target).admissions[0]?.id, id);
    replacement = new h.module.SharedOutboxClient(h.module.sharedOutboxNamespace(), factory); await replacement.ready;
    assert.equal(replacement.state(h.target).admissions.length, 0);
    await assert.rejects(h.client.enqueue(session, "stale composer"), /account changed/i);
    storage.setPrincipalStorageNamespace("alice");
    await h.client.sync(h.target);
    assert.deepEqual(h.admissions, [{ id, text: "original account only" }]);
  } finally { gate.release(); replacement?.close(); storage.setPrincipalStorageNamespace("alice"); await h.close(); }
});

test("enqueue during an in-flight refresh is retained and admitted without waiting for the poll timer", async () => {
  const h = await fixture(new IDBFactory(), false), gate = h.blockRead();
  try {
    const sync = h.client.sync(h.target); await gate.entered;
    const id = await h.client.enqueue(session, "arrived during refresh");
    gate.release(); await sync; await h.settle();
    assert.deepEqual(h.admissions, [{ id, text: "arrived during refresh" }]);
  } finally { gate.release(); await h.close(); }
});
