import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

interface Measurement {
  readonly composer: number;
  readonly rowTop: number;
  readonly viewportTop: number;
  readonly buttons: { label: string; bottom: number; hit: boolean; wide: boolean; coveredByComposer: boolean }[];
}

test("the newest refused reply stays above the composer while following the conversation", async t => {
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { PhoneConversationPane } from "/src/PhoneConversationPane.tsx";
    import { SessionSlot } from "/src/SessionSlot.tsx";
    import { LiveConversationPanel } from "/src/LiveConversationPanel.tsx";
    import { makeSession, makeSessionSlotProps } from "/test/support/fixtures.ts";
    import { syncPhoneTier } from "/src/phoneTier.ts";
    import { setCopies, setItems } from "fixture-outbox";

    const session = makeSession({ id: "sample", machine: "fixture", cwd: "/workspace", repo_name: "sample",
      session_incarnation: "sample-incarnation",
      title: "Sample conversation", provider_resume: { provider: "codex", session_id: "sample-thread" } });
    const editor = () => document.querySelector(".conversation-composer textarea");
    const viewport = () => document.querySelector(".history-messages");
    const afterLayout = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const changeDraft = text => {
      const input = editor();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const waitFor = async condition => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error("Conversation fixture did not settle");
    };
    const measure = () => {
      const row = [...viewport().querySelectorAll(".history-outgoing-reply")].at(-1);
      return {
        composer: document.querySelector(".conversation-composer").getBoundingClientRect().top,
        rowTop: row.getBoundingClientRect().top,
        viewportTop: viewport().getBoundingClientRect().top,
        buttons: [...row.querySelectorAll(".history-outgoing-actions button")].map(button => {
          const box = button.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return { label: button.textContent, bottom: box.bottom, hit: hit === button, wide: box.right <= window.innerWidth,
            coveredByComposer: Boolean(hit?.closest(".conversation-composer")) };
        }),
      };
    };
    window.runRefusedReplyFixture = async (view, theme) => {
      document.documentElement.setAttribute("data-theme", theme);
      syncPhoneTier();
      const component = view === "phone" ? PhoneConversationPane : LiveConversationPanel;
      const props = { session, machineReachable: true, swipeEnabled: false, onSwipe() {},
        refreshRef: { current: null }, onClose() {}, showComposer: true, docked: view === "dock" };
      const tile = makeSessionSlotProps({ session, slot: "fixture/sample", options: [session] });
      const content = view === "tile"
        ? React.createElement("ol", { className: "session-workspace desktop mode-2 slots-2" },
          React.createElement(SessionSlot, { ...tile, view: { ...tile.view, sessionListDisplay: "conversation" } }),
          React.createElement(SessionSlot, makeSessionSlotProps({ index: 1, slot: null })))
        : React.createElement(component, props);
      const root = createRoot(document.querySelector("#root"));
      root.render(content);
      await waitFor(() => viewport()?.querySelector('[data-history-message-id="message-23"]'));
      const initial = viewport().scrollTop;
      const items = [{ id: "first", text: "Earlier reply", state: "queued" }];
      setItems(items);
      await waitFor(() => viewport().querySelector('[data-status="queued"]'));
      const reply = { id: "newest", text: "Newest reply", state: "queued" };
      setItems([...items, reply]);
      await waitFor(() => viewport().querySelectorAll('[data-status="queued"]').length === 2);
      await afterLayout();
      const ordinary = {
        advanced: viewport().scrollTop > initial,
        bottom: viewport().scrollHeight - viewport().scrollTop - viewport().clientHeight <= 1,
      };

      const queued = measure();
      changeDraft("First line\\nSecond line\\nThird line");
      await afterLayout();
      const queuedGrown = measure();
      changeDraft("");
      await afterLayout();
      setItems([...items, { ...reply, state: "sending", request_id: "claimed", cancelNote: "This reply was already being sent, so it was not cancelled." }]);
      await waitFor(() => viewport().querySelector('[data-status="sending"] .history-outgoing-note'));
      await afterLayout();
      const claimed = { ...measure(), noteBottom: viewport().querySelector('[data-status="sending"] .history-outgoing-note').getBoundingClientRect().bottom };

      setItems([...items, { ...reply, state: "refused", error_code: "busy" }]);
      await waitFor(() => viewport().querySelector('[data-status="refused"] .history-outgoing-actions'));
      await afterLayout();
      const refused = measure();

      editor().focus();
      changeDraft("First line\\nSecond line\\nThird line");
      await afterLayout();
      const grown = measure();
      setItems([]);
      setCopies([{ target: {}, copy: { id: "copy", text: "Taken back reply", attachments: [], status: "ready" } }]);
      await waitFor(() => viewport().querySelector('[data-status="taken-back"]'));
      await afterLayout();
      const takenBack = measure();
      // A drawer can hide its composer; Edit must open it.
      if (view === "drawer") {
        root.render(React.createElement(component, { ...props, showComposer: false }));
        await waitFor(() => document.querySelector(".conversation-reply-toggle") && !editor()?.offsetParent);
      }
      [...viewport().querySelectorAll('[data-status="taken-back"] button')].find(button => button.textContent === "Edit").click();
      await waitFor(() => editor()?.offsetParent && document.activeElement === editor());
      const edited = { text: editor().value, bubbles: viewport().querySelectorAll('[data-status="taken-back"]').length };
      root.render(content);
      setCopies([]);
      setItems([...items, { ...reply, state: "refused", error_code: "busy" }]);
      await waitFor(() => viewport().querySelector('[data-status="refused"]'));
      await afterLayout();
      return { ordinary, edited, takenBack, queued, queuedGrown, claimed, refused, grown, viewportWidth: viewport().getBoundingClientRect().width };
    };
    window.resizeWhileReadingOlder = async () => {
      viewport().scrollTop = 0;
      await afterLayout();
      changeDraft("");
      await afterLayout();
      return viewport().scrollTop;
    };
  `;
  const bundled = await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "refused-reply-fixture",
      enforce: "pre",
      resolveId(id) {
        if (id.endsWith("refused-reply-fixture")) return "\0refused-reply-fixture";
        if (id === "fixture-outbox") return "\0fixture-outbox";
        if (id === "./sharedOutboxClient.ts") return "\0fixture-outbox";
        if (id === "./api.ts") return "\0fixture-history";
        if (id === "./resourceEvents.ts") return "\0fixture-resources";
        if (id === "./TerminalPane.tsx") return "\0fixture-terminal";
      },
      load(id) {
        if (id === "\0refused-reply-fixture") return fixture;
        if (id === "\0fixture-outbox") return `
          import { useSyncExternalStore } from "react";
          const listeners = new Set();
          let items = [], copies = [];
          export function setCopies(next) { copies = next; setItems([...items]); }
          export function setItems(next) {
            items = next;
            for (const listener of listeners) listener();
          }
          const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
          const snapshot = () => items;
          const client = {
            targets: session => [{ key: "sample", target: { incarnation: session.session_incarnation }, admissions: [], items }],
            retainedEdits: () => [], blockerError: () => false, retirements: () => [], blockers: () => [], submittedProof: () => ({}), outgoingItems: row => row.items,
            isDismissed: () => false, error: () => undefined, confirmSubmitted: async () => {}, canDismiss: () => false,
            recovery: () => undefined, mayCancelQueued: (_session, _row, item) => item.state === "queued", cancelRunning: () => false, takenBack: () => copies, cancelNote: (_target, item) => item.cancelNote,
          };
          export function usesSharedOutbox() { return true; }
          export function sharedOutboxTarget(session) { return { machine: session.machine, id: session.id, incarnation: session.session_incarnation }; }
          export function useSentAttachmentName() { return () => undefined; }
          export function useSharedOutbox() { useSyncExternalStore(subscribe, snapshot); return client; }
          export function sharedOutboxClient() { return client; }
        `;
        if (id === "\0fixture-history") return `
          export * from "/src/api.ts?original";
          export const listHistorySessions = async machine => ({
            ok: true, latestMessagePaging: true,
            sessions: [{ id: "sample-history", machine, provider: "codex", provider_session_id: "sample-thread" }],
          });
          export const listHistoryMessages = async () => ({
            ok: true, messages: Array.from({ length: 24 }, (_, index) => ({
              id: "message-" + index, role: index % 2 ? "assistant" : "user", text: "Sample history message " + (index + 1),
            })),
          });
        `;
        if (id === "\0fixture-resources") return `
          export const RESOURCE_RECONCILE_MS = 30000;
          export const resourceEvents = { subscribe() { return () => {}; } };
        `;
        if (id === "\0fixture-terminal") return 'export function TerminalPane() { throw Error("Fixture opened a terminal"); }';
      },
    }],
    build: { write: false, minify: false, lib: { entry: "refused-reply-fixture", name: "RefusedReplyFixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundled) ? bundled[0] : bundled;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const markup = `<style>${css} html,body{margin:0}#root{display:flex;height:100vh}</style><div id="root"></div>`;
  const evidence = process.env.AGENT_CONSOLE_UI_SCREENSHOT_DIR;
  const page = await launchPage();
  try {
    for (const [view, width] of [
      ["phone", 384], ["phone", 760], ["drawer", 761], ["drawer", 1099], ["dock", 1100], ["tile", 1440],
    ] as const) for (const theme of ["paper", "dark"]) {
      const height = view === "tile" ? 900 : 832;
      await t.test(`${view} at ${width}×${height}, ${theme}`, async () => {
        await page.setViewport(width, height, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        const result = await page.evaluate<{ ordinary: { advanced: boolean; bottom: boolean }; edited: { text: string; bubbles: number }; takenBack: Measurement; queued: Measurement; queuedGrown: Measurement; claimed: Measurement & { noteBottom: number }; refused: Measurement; grown: Measurement; viewportWidth: number }>(
          `window.runRefusedReplyFixture("${view}", "${theme}")`);
        if (evidence) writeFileSync(join(evidence, `${view}-${width}-${theme}.png`), await page.screenshot());
        if (view === "tile") assert.ok(result.viewportWidth <= width / 2, "the conversation occupies one grid column");
        assert.deepEqual(result.ordinary, { advanced: true, bottom: true }, "ordinary replies still follow the bottom");
        for (const [stage, measured] of [["queued", result.queued], ["queued, composer growth", result.queuedGrown]] as const) {
          assert.deepEqual(measured.buttons.map(button => button.label), ["Cancel", "Edit"]);
          assert.ok(measured.buttons.every(button => button.bottom <= measured.composer && button.hit && button.wide),
            `${stage}: both actions are above the composer and hit-testable: ${JSON.stringify(measured)}`);
        }
        assert.deepEqual(result.takenBack.buttons.map(button => button.label), ["Discard", "Edit"]);
        assert.ok(result.takenBack.buttons.every(button => button.bottom <= result.takenBack.composer && button.hit && button.wide),
          `a taken-back reply keeps its actions above the composer: ${JSON.stringify(result.takenBack)}`);
        assert.deepEqual(result.edited, { text: "First line\nSecond line\nThird line\n\nTaken back reply", bubbles: 0 }, "Edit opens and focuses the composer and keeps the draft");
        assert.deepEqual(result.claimed.buttons, [], "a claimed reply has no Cancel");
        assert.ok(result.claimed.noteBottom <= result.claimed.composer, "the note about the claim is visible");
        assert.ok(result.grown.composer < result.refused.composer, "multiline draft expands the composer");
        for (const [stage, measured] of [["refusal", result.refused], ["composer growth", result.grown]] as const) {
          assert.deepEqual(measured.buttons.map(button => button.label).sort(), ["Discard", "Resend"]);
          assert.ok(measured.rowTop >= measured.viewportTop, `${stage}: the top of the refused row is visible`);
          assert.ok(measured.buttons.every(button => button.bottom <= measured.composer && button.hit),
            `${stage}: both actions are above the composer and hit-testable: ${JSON.stringify(measured)}`);
        }
        assert.equal(await page.evaluate("window.resizeWhileReadingOlder()"), 0, "resizing preserves the reader's position in older messages");
      });
    }
  } finally {
    await page.close();
  }
});
