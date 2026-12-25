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
  readonly refusal: string;
  readonly composer: number;
  readonly buttons: { label: string; bottom: number; x: number; y: number; hit: boolean; wide: boolean }[];
}

test("unconfirmed reply blockers expose only authorized queue release in both themes", async t => {
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { PhoneConversationPane } from "/src/PhoneConversationPane.tsx";
    import { SessionSlot } from "/src/SessionSlot.tsx";
    import { LiveConversationPanel } from "/src/LiveConversationPanel.tsx";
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
      const blocker = viewport().querySelector('.queue-blocker');
      return {
        status: row?.querySelector(".history-outgoing-status")?.textContent ?? "",
        note: blocker.querySelector(".history-outgoing-note").textContent,
        refusal: viewport().querySelector('[data-status="refused"] .history-outgoing-note')?.textContent ?? "",
        composer: document.querySelector(".conversation-composer").getBoundingClientRect().top,
        buttons: [...viewport().querySelectorAll(".queue-blocker button, [data-status=unknown] button")].map(button => {
          const box = button.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return { label: button.textContent, bottom: box.bottom, x: box.left + box.width / 2, y: box.top + box.height / 2, hit: hit === button, wide: box.right <= window.innerWidth };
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
        : view === "panel" ? React.createElement(LiveConversationPanel, { session, machineReachable: true, docked: true, onClose() {} })
        : React.createElement(PhoneConversationPane, { session, machineReachable: true, swipeEnabled: false, onSwipe() {},
          refreshRef: { current: null }, onClose() {}, showComposer: true, docked: false });
      createRoot(document.querySelector("#root")).render(content);
      await waitFor(() => viewport()?.querySelector('[data-history-message-id="message-23"]'));
      window.showOutcome = async outcome => {
        setItems(outcome === "blocked" ? [{ id: "expired", text: "Follow-up reply", state: "refused", error_code: "outbox-reply-blocked" }]
          : outcome === "checking" || outcome === "inconclusive" ? [{ id: "unsure", request_id: "sample-request", text: "Please summarize the open tasks", state: "unknown" }] : [], outcome);
        await waitFor(() => viewport().querySelector('.queue-blocker'));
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
            retainedEdits: () => [], blockerError: () => false, retirements: () => ["checking", "inconclusive", "blocked"].includes(outcome) ? [{ id: "a".repeat(64), intent_id: "unsure", since: 1, revision: 1, own: true }] : [], blockers: () => [{ id: "a".repeat(64), kind: outcome === "hold" ? "hold" : "unconfirmed", since: 1, revision: 1, own: ["checking", "inconclusive", "blocked"].includes(outcome), can_release: outcome !== "not_delivered" }], submittedProof: () => ({}), outgoingItems: row => row.items,
            retireAttempt: async (_session, _target, attempt) => { window.blockerReleases = (window.blockerReleases ?? 0) + 1; window.lastBlockerId = attempt.id; },
            releaseBlocker: async (_session, _target, blocker) => { window.blockerReleases = (window.blockerReleases ?? 0) + 1; window.lastBlockerId = blocker.id; },
            isDismissed: () => false, mayResendUnknown: () => true,
            recovery: () => outcome === "inconclusive" ? { running: false, code: "structured-prompt-outcome-unknown", sendAnyway: true } : undefined,
            sendUnconfirmed: async () => { window.confirmedResends = (window.confirmedResends ?? 0) + 1; }, error: () => undefined, confirmSubmitted: async () => {}, canDismiss: () => false, mayCancelQueued: () => false, cancelNote: () => undefined, takenBack: () => [],
          };
          export function usesSharedOutbox() { return true; }
          export function sharedOutboxTarget(session) { return { machine: session.machine, id: session.id, incarnation: session.session_incarnation }; }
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
    await page.setEnvironment("UTC", "en-US");
    for (const [view, width, height] of [["phone", 384, 832], ["phone", 760, 832], ["panel", 761, 832], ["panel", 1099, 832], ["panel", 1100, 832], ["tile", 1440, 900]] as const) for (const theme of ["paper", "dark"]) {
      await t.test(`${view} at ${width}×${height}, ${theme}`, async () => {
        await page.setViewport(width, height, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        await page.evaluate(`window.openUnknownReplyFixture("${view}", "${theme}")`);
        for (const outcome of ["checking", "inconclusive", "not_delivered", "hold", "blocked"] as const) {
          const measured = await page.evaluate<Measurement>(`window.showOutcome("${outcome}")`);
          assert.deepEqual(measured.buttons.map(button => button.label), outcome === "checking" ? ["Continue queue", "Check and resend", "Discard"]
            : outcome === "inconclusive" ? ["Continue queue", "Check and resend", "Send again anyway", "Discard"] : outcome === "blocked" ? ["Continue queue"] : outcome === "hold" ? ["Release hold"] : []);
          assert.ok(measured.buttons.every(button => button.bottom <= measured.composer && button.hit && button.wide),
            `${outcome}: the action is above the composer and hit-testable: ${JSON.stringify(measured)}`);
          assert.match(measured.note, outcome === "hold" ? /edit hold has paused the queue/ : /may already have arrived/);
          const unknown = outcome === "checking" || outcome === "inconclusive";
          assert.equal(measured.status, unknown ? "Unknown" : "");
          assert.ok(await page.evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth"), `${outcome}: no horizontal overflow`);
          if (!unknown) assert.doesNotMatch(await page.evaluate<string>('document.body.textContent'), /Please summarize the open tasks/);
          if (outcome === "blocked") {
            if (evidence) writeFileSync(join(evidence, `${outcome}-${view}-${width}-${theme}.png`), await page.screenshot());
            assert.match(measured.refusal, /earlier reply.*unconfirmed delivery/);
          }
          if (outcome !== "not_delivered") {
            await page.click(measured.buttons[0]!.x, measured.buttons[0]!.y);
            assert.equal(await page.evaluate<number>("window.blockerReleases"), 1, "the button invokes one request");
            await page.evaluate("window.blockerReleases = 0");
          }
          if (outcome === "inconclusive") {
            if (evidence) writeFileSync(join(evidence, `${outcome}-${view}-${width}-${theme}.png`), await page.screenshot());
            const send = measured.buttons.find(button => button.label === "Send again anyway")!;
            await page.click(send.x, send.y);
            const dialog = await page.evaluate<{ text: string; inside: boolean; confirm: { x: number; y: number } }>(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
              const box = document.querySelector('[role="dialog"]'), rect = box.getBoundingClientRect(), button = [...box.querySelectorAll("button")].find(node => node.textContent === "Send again").getBoundingClientRect();
              resolve({ text: box.textContent, inside: rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0 && rect.bottom <= window.innerHeight,
                confirm: { x: button.left + button.width / 2, y: button.top + button.height / 2 } });
            })))`);
            assert.match(dialog.text, /agent will receive it twice/); assert.ok(dialog.inside, "the question fits the viewport");
            if (evidence) writeFileSync(join(evidence, `confirm-${view}-${width}-${theme}.png`), await page.screenshot());
            await page.click(dialog.confirm.x, dialog.confirm.y);
            assert.equal(await page.evaluate<number>("window.confirmedResends"), 1, "one confirmation asks for one resend");
          }
          if (evidence && outcome !== "blocked" && outcome !== "inconclusive") {
            writeFileSync(join(evidence, `${outcome}-${view}-${width}-${theme}.png`), await page.screenshot());
            console.log(`measured ${outcome} ${view} ${width} ${theme}: ${JSON.stringify({ composerTop: measured.composer, releaseBottom: measured.buttons[0]?.bottom ?? null })}`);
          }
        }
      });
    }
  } finally {
    await page.close();
  }
});
