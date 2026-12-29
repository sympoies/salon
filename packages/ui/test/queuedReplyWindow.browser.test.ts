import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

interface Measurement {
  readonly bubble: string | null;
  readonly reads: number;
  readonly status: string | null;
  readonly composer: number;
}

test("a reply consumed before the newest history page is retired, and an unread one stays queued", async t => {
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { PhoneConversationPane } from "/src/PhoneConversationPane.tsx";
    import { SessionConversationPane } from "/src/SessionConversationPane.tsx";
    import { SessionSlot } from "/src/SessionSlot.tsx";
    import { makeSession, makeSessionSlotProps } from "/test/support/fixtures.ts";
    import { syncPhoneTier } from "/src/phoneTier.ts";
    import { setItems } from "fixture-outbox";

    const session = makeSession({ id: "sample", machine: "fixture", agent: "claude", cwd: "/workspace", repo_name: "sample",
      session_incarnation: "sample-incarnation", title: "Sample conversation",
      provider_resume: { provider: "claude", session_id: "sample-thread" } });
    const viewport = () => document.querySelector(".history-messages");
    const waitFor = async condition => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error("Conversation fixture did not settle");
    };
    const afterLayout = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    window.openQueuedReplyFixture = async (view, theme) => {
      document.documentElement.setAttribute("data-theme", theme);
      syncPhoneTier();
      const tile = makeSessionSlotProps({ session, slot: "fixture/sample", options: [session] });
      const content = view === "tile"
        ? React.createElement("ol", { className: "session-workspace desktop mode-2 slots-2" },
          React.createElement(SessionSlot, { ...tile, view: { ...tile.view, sessionListDisplay: "conversation" } }),
          React.createElement(SessionSlot, makeSessionSlotProps({ index: 1, slot: null })))
        : React.createElement(PhoneConversationPane, { session, machineReachable: true, swipeEnabled: false, onSwipe() {},
          refreshRef: { current: null } });
      createRoot(document.querySelector("#root")).render(content);
      await waitFor(() => viewport()?.querySelector('[data-history-message-id="recent-2"]'));
    };
    window.openRefreshFixture = async view => {
      syncPhoneTier();
      window.freshHistory = false;
      setItems([
        { id: "sent", text: "Delivered example", state: "submitted", created_at: Date.now() - 10000 },
        { id: "pending", text: "Pending example", state: "queued", created_at: Date.now() - 10000 },
      ]);
      const props = makeSessionSlotProps({ session, slot: "fixture/sample", options: [session], focused: true, viewport: { mobile: true }, phoneConversation: true });
      const paneRefresh = { current: null };
      const content = view === "phone"
        ? React.createElement(SessionSlot, { ...props, view: { ...props.view, phoneConversation: true, sessionListDisplay: "conversation" } })
        : React.createElement(SessionConversationPane, { session, machineReachable: true, refreshRef: paneRefresh });
      createRoot(document.querySelector("#root")).render(content);
      await waitFor(() => viewport()?.querySelector('[data-history-message-id="recent-2"]'));
      window.freshHistory = true;
      if (view === "phone") {
        const button = document.querySelector(".slot-refresh");
        if (!button || button.getAttribute("aria-label") !== "Refresh conversation") throw Error("Refresh button missing");
        button.click();
      } else {
        if (!paneRefresh.current) throw Error("Pane refresh action missing");
        await paneRefresh.current();
      }
      await waitFor(() => viewport()?.querySelector('[data-history-message-id="fresh"]'));
      await afterLayout();
      return [...viewport().querySelectorAll(".history-outgoing-reply")].map(node => node.textContent);
    };
    window.showReply = async text => {
      setItems([{ id: "reply", text, state: "submitted", created_at: Date.now() - 1_800_000 }]);
      await waitFor(() => window.olderReads.length > 0);
      await new Promise(resolve => setTimeout(resolve, 100));
      await afterLayout();
      const bubble = viewport().querySelector(".history-outgoing-reply");
      return { bubble: bubble ? bubble.textContent : null, reads: window.olderReads.length,
        status: bubble?.querySelector(".history-outgoing-status")?.textContent ?? null,
        composer: document.querySelector(".conversation-composer").getBoundingClientRect().top };
    };
  `;
  const bundled = await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "unknown-reply-fixture",
      enforce: "pre",
      resolveId(id) {
        if (id.endsWith("unknown-reply-fixture")) return "\0unknown-reply-fixture";
        if (id === "fixture-outbox") return "\0fixture-outbox";
        if (id === "./sharedOutboxClient.ts") return "\0fixture-outbox";
        if (id === "./api.ts") return "\0fixture-history";
        if (id === "./resourceEvents.ts") return "\0fixture-resources";
        if (id === "./TerminalPane.tsx") return "\0fixture-terminal";
      },
      load(id) {
        if (id === "\0unknown-reply-fixture") return fixture;
        if (id === "\0fixture-outbox") return `
          import { useSyncExternalStore } from "react";
          const listeners = new Set();
          let items = [];
          let outcome = "checking";
          export function setItems(next, nextOutcome = "checking") {
            items = next; outcome = nextOutcome;
            for (const listener of listeners) listener();
          }
          const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
          const snapshot = () => items;
          const client = {
            refreshConversation: async () => {},
            targets: session => [{ key: "sample", target: { incarnation: session.session_incarnation }, admissions: [], items }],
            retainedEdits: () => [], blockerError: () => false, retirements: () => [], blockers: () => [], outgoingItems: row => row.items, isDismissed: () => false, error: () => undefined,
            submittedProof: (_session, row, messages) => Object.fromEntries(row.items.filter(item => messages.some(message => message.role === "user" && message.text === item.text)).map(item => [item.id, "turn"])),
            unknownOutcome: () => "checking", resend: async () => {}, confirmSubmitted: async () => {}, canDismiss: () => false, mayCancelQueued: () => false, cancelNote: () => undefined, takenBack: () => [],
          };
          export function useSentAttachmentName() { return () => undefined; }
          export function usesSharedOutbox() { return true; }
          export function sharedOutboxTarget(session) { return { machine: session.machine, id: session.id, incarnation: session.session_incarnation }; }
          export function useSharedOutbox() { useSyncExternalStore(subscribe, snapshot); return client; }
          export function sharedOutboxClient() { return client; }
        `;
        if (id === "\0fixture-history") return `
          export * from "/src/api.ts?original";
          export const listHistorySessions = async machine => ({
            ok: true, latestMessagePaging: true,
            sessions: [{ id: "sample-history", machine, provider: "claude", provider_session_id: "sample-thread" }],
          });
          window.olderReads = [];
          const now = Date.now();
          const at = offset => new Date(now + offset).toISOString();
          export const listHistoryMessages = async (machine, id, options) => {
            if (window.freshHistory && options?.direction !== "older") return { ok: true, messages: [
              { id: "fresh", role: "user", text: "Delivered example", timestamp: new Date().toISOString() },
            ] };
            if (options?.direction === "older") {
              window.olderReads.push(options.cursor);
              return { ok: true, messages: [
                { id: "before", role: "assistant", text: "Sample progress before the reply", timestamp: at(-1_900_000) },
                { id: "consumed", role: "user", text: "Sample reply consumed mid-turn", timestamp: at(-1_799_500) },
              ] };
            }
            return { ok: true, olderCursor: "older-1", messages: Array.from({ length: 3 }, (_, index) => ({
              id: "recent-" + index, role: "assistant", text: "Sample recent progress " + (index + 1), timestamp: at(-1_000 + index) })) };
          };
        `;
        if (id === "\0fixture-resources") return `
          export const RESOURCE_RECONCILE_MS = 30000;
          export const resourceEvents = { subscribe() { return () => {}; } };
        `;
        if (id === "\0fixture-terminal") return 'export function TerminalPane() { throw Error("Fixture opened a terminal"); }';
      },
    }],
    build: { write: false, minify: false, lib: { entry: "unknown-reply-fixture", name: "UnknownReplyFixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundled) ? bundled[0] : bundled;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const markup = `<style>${css} html,body{margin:0}#root{display:flex;height:100vh}</style><div id="root"></div>`;
  const evidence = process.env.AGENT_CONSOLE_UI_SCREENSHOT_DIR;
  const page = await launchPage();
  try {
    for (const [view, width, height] of [["phone", 384, 832], ["desktop", 1440, 900]] as const) {
      await t.test(`${view} refresh proves a reply and retains an unconfirmed reply`, async () => {
        await page.setViewport(width, height, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        const rows = await page.evaluate<string[]>(`window.openRefreshFixture("${view}")`);
        assert.equal(rows.some(row => row.includes("Delivered example")), false);
        assert.equal(rows.some(row => row.includes("Pending example")), true);
      });
    }
    for (const [view, width, height] of [["phone", 384, 832], ["tile", 1440, 900]] as const) for (const consumed of [true, false]) {
      await t.test(`${view} at ${width}×${height}, reply ${consumed ? "consumed" : "not yet read"}`, async () => {
        await page.setViewport(width, height, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        await page.evaluate(`window.openQueuedReplyFixture("${view}", "paper")`);
        const text = consumed ? "Sample reply consumed mid-turn" : "Sample reply not yet read";
        const measured = await page.evaluate<Measurement>(`window.showReply(${JSON.stringify(text)})`);
        assert.equal(measured.reads, 1, "one older page proves or rules out the reply");
        if (consumed) assert.equal(measured.bubble, null, "the consumed reply leaves no queued bubble");
        else {
          assert.equal(measured.status, null);
          assert.match(measured.bubble ?? "", /Sample reply not yet read/);
        }
        if (evidence) writeFileSync(join(evidence, `queued-${consumed ? "consumed" : "unread"}-${view}-${width}.png`), await page.screenshot());
      });
    }
  } finally {
    await page.close();
  }
});
