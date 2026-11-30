import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

interface Measurement {
  readonly status: string;
  readonly note: string;
  readonly composer: number;
  readonly buttons: { label: string; bottom: number; hit: boolean; wide: boolean }[];
}

test("unresolved and Not delivered replies keep Resend reachable in both themes", async t => {
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { PhoneConversationPane } from "/src/PhoneConversationPane.tsx";
    import { SessionSlot } from "/src/SessionSlot.tsx";
    import { makeSession, makeSessionSlotProps } from "/test/support/fixtures.ts";
    import { syncPhoneTier } from "/src/phoneTier.ts";
    import { setItems } from "fixture-outbox";

    const session = makeSession({ id: "sample", machine: "fixture", cwd: "/workspace", repo_name: "sample",
      session_incarnation: "sample-incarnation",
      title: "Sample conversation", provider_resume: { provider: "codex", session_id: "sample-thread" } });
    const viewport = () => document.querySelector(".history-messages");
    const afterLayout = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const waitFor = async condition => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error("Conversation fixture did not settle");
    };
    const measure = () => {
      const row = viewport().querySelector('[data-status="unknown"]');
      return {
        status: row.querySelector(".history-outgoing-status").textContent,
        note: row.querySelector(".history-outgoing-note").textContent,
        composer: document.querySelector(".conversation-composer").getBoundingClientRect().top,
        buttons: [...row.querySelectorAll(".history-outgoing-actions button")].map(button => {
          const box = button.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return { label: button.textContent, bottom: box.bottom, hit: hit === button, wide: box.right <= window.innerWidth };
        }),
      };
    };
    window.openUnknownReplyFixture = async (view, theme) => {
      document.documentElement.setAttribute("data-theme", theme);
      syncPhoneTier();
      const tile = makeSessionSlotProps({ session, slot: "fixture/sample", options: [session] });
      const content = view === "tile"
        ? React.createElement("ol", { className: "session-workspace desktop mode-2 slots-2" },
          React.createElement(SessionSlot, { ...tile, view: { ...tile.view, sessionListDisplay: "conversation" } }),
          React.createElement(SessionSlot, makeSessionSlotProps({ index: 1, slot: null })))
        : React.createElement(PhoneConversationPane, { session, machineReachable: true, swipeEnabled: false, onSwipe() {},
          refreshRef: { current: null }, onClose() {}, showComposer: true, docked: false });
      createRoot(document.querySelector("#root")).render(content);
      await waitFor(() => viewport()?.querySelector('[data-history-message-id="message-23"]'));
      window.showOutcome = async outcome => {
        setItems([{ id: "unsure", text: "Please summarize the open tasks", state: "unknown" }], outcome);
        await waitFor(() => viewport().querySelector('[data-status="unknown"] .history-outgoing-actions') && measure().status.startsWith(outcome === "checking" ? "Checking" : "Not delivered"));
        await afterLayout();
        return measure();
      };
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
            targets: session => [{ key: "sample", target: { incarnation: session.session_incarnation }, admissions: [], items }],
            retainedEdits: () => [], submittedProof: () => ({}), outgoingItems: row => row.items,
            isDismissed: () => false, unknownOutcome: () => outcome, resend: async () => {}, error: () => undefined, confirmSubmitted: async () => {}, canDismiss: () => false,
          };
          export function usesSharedOutbox() { return true; }
          export function useSharedOutbox() { useSyncExternalStore(subscribe, snapshot); return client; }
          export function sharedOutboxClient() { return client; }
          export function useSentAttachmentName() { return () => undefined; }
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
    for (const [view, width, height] of [["phone", 384, 832], ["tile", 1440, 900]] as const) for (const theme of ["paper", "dark"]) {
      await t.test(`${view} at ${width}×${height}, ${theme}`, async () => {
        await page.setViewport(width, height, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        await page.evaluate(`window.openUnknownReplyFixture("${view}", "${theme}")`);
        for (const outcome of ["checking", "not_delivered"] as const) {
          const measured = await page.evaluate<Measurement>(`window.showOutcome("${outcome}")`);
          assert.deepEqual(measured.buttons.map(button => button.label), ["Resend"]);
          assert.ok(measured.buttons.every(button => button.bottom <= measured.composer && button.hit && button.wide),
            `${outcome}: the action is above the composer and hit-testable: ${JSON.stringify(measured)}`);
          if (outcome === "checking") assert.match(measured.note, /twice/);
          else assert.equal(measured.status, "Not delivered");
          if (evidence) {
            writeFileSync(join(evidence, `${outcome}-${view}-${width}-${theme}.png`), await page.screenshot());
            console.log(`measured ${outcome} ${view} ${width} ${theme}: ${JSON.stringify({ composerTop: measured.composer, resendBottom: measured.buttons[0]!.bottom })}`);
          }
        }
      });
    }
  } finally {
    await page.close();
  }
});
