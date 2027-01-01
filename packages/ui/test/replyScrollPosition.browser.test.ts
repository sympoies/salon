import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { launchPage } from "./support/browserPage.ts";

const MULTI_LINE = "First line\nSecond line\nThird line\nFourth line";

const LONG = "A longer sample reply that wraps onto more lines. ".repeat(8).trim();

// Narrowing must add well over 48 px of text on every browser version.
const NARROWING = "A longer sample reply that wraps onto more lines. ".repeat(24).trim();

interface Place {
  readonly scrollTop: number;
  readonly contentHeight: number;
  readonly below: number;
  readonly openedBlockVisible: boolean;
}

interface Sent {
  readonly rowTop: number;
  readonly rowBottom: number;
  readonly viewportTop: number;
  readonly viewportBottom: number;
}

test("adding a reply or older messages respects the reader's place in the conversation", async t => {
  const fixture = `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { PhoneConversationPane } from "/src/PhoneConversationPane.tsx";
    import { SessionSlot } from "/src/SessionSlot.tsx";
    import { SessionConversationPane } from "/src/SessionConversationPane.tsx";
    import { makeSession, makeSessionSlotProps } from "/test/support/fixtures.ts";
    import { syncPhoneTier } from "/src/phoneTier.ts";
    import { saveMessageButtons } from "/src/messageButtonsPreference.ts";
    import { addReplies } from "fixture-outbox";

    const loadedImages = new WeakSet();
    const session = makeSession({ id: "sample", machine: "fixture", cwd: "/workspace", repo_name: "sample",
      session_incarnation: "sample-incarnation",
      title: "Sample conversation", provider_resume: { provider: "codex", session_id: "sample-thread" } });
    const viewport = () => document.querySelector(".history-messages");
    const message = id => viewport().querySelector('[data-history-message-id="' + id + '"]');
    const afterLayout = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const waitFor = async condition => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error("Conversation fixture did not settle");
    };
    window.refreshHistory = async fail => {
      window.failHistory = fail;
      window.dispatchEvent(new Event("focus"));
      await waitFor(() => Boolean(document.querySelector(".slot-conversation-history .history-error")) === fail);
      await afterLayout();
      return {
        error: document.querySelector(".slot-conversation-history [role=alert]")?.textContent,
        messages: viewport()?.querySelectorAll(".history-message").length,
        scrollTop: viewport()?.scrollTop,
      };
    };
    window.showQuote = async () => {
      document.querySelector(".phone-conversation-pane").style.maxWidth = "100%";
      saveMessageButtons({ enabled: true, mode: "always", order: ["quote"], hidden: [] });
      await waitFor(() => message("message-23").querySelector("[data-message-action=quote]"));
      await afterLayout();
    };
    window.composerPosition = async () => {
      const input = document.querySelector(".conversation-composer textarea");
      await waitFor(() => document.activeElement === input);
      await afterLayout();
      // A keyboard can shrink the visual viewport after focus without resizing the layout viewport.
      Object.defineProperty(visualViewport, "height", { value: 480, configurable: true });
      visualViewport.dispatchEvent(new Event("resize"));
      await afterLayout();
      const box = input.getBoundingClientRect();
      return { text: input.value, top: box.top, bottom: box.bottom, visibleBottom: visualViewport.offsetTop + visualViewport.height };
    };
    const draft = async text => {
      const input = document.querySelector(".conversation-composer textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await afterLayout();
    };
    const send = async (text, whileDrafted = () => {}) => {
      const shown = viewport().querySelectorAll(".history-outgoing-reply").length;
      await draft(text);
      whileDrafted();
      await afterLayout();
      [...document.querySelectorAll(".conversation-composer button")]
        .find(button => /^send/i.test(button.getAttribute("aria-label") ?? button.textContent)).click();
      await waitFor(() => viewport().querySelectorAll(".history-outgoing-reply").length > shown);
      await waitFor(() => !viewport().querySelector('[data-status="uploading"]'));
      await afterLayout();
    };
    window.openConversation = async (view, earlier, state) => {
      addReplies(earlier, state);
      syncPhoneTier();
      const tile = makeSessionSlotProps({ session, slot: "fixture/sample", options: [session] });
      const single = view === "single tile";
      const content = single || view === "tile"
        ? React.createElement("ol", { className: "session-workspace desktop " + (single ? "mode-1 slots-1" : "mode-2 slots-2") },
          React.createElement(SessionSlot, { ...tile, view: { ...tile.view, sessionListDisplay: "conversation" } }),
          single ? null : React.createElement(SessionSlot, makeSessionSlotProps({ index: 1, slot: null })))
        : React.createElement(view === "phone" ? PhoneConversationPane : SessionConversationPane, { session,
          machineReachable: true, swipeEnabled: false, onSwipe() {}, refreshRef: { current: null } });
      createRoot(document.querySelector("#root")).render(content);
      await waitFor(() => viewport() && message("message-23"));
      viewport().addEventListener("load", event => {
        if (event.target instanceof HTMLImageElement) loadedImages.add(event.target);
      }, true);
      await afterLayout();
    };
    window.attachImage = async () => {
      await window.toBottom();
      const canvas = document.createElement("canvas");
      canvas.width = 200;
      canvas.height = 350;
      canvas.getContext("2d").fillRect(0, 0, 200, 350);
      const png = await new Promise(resolve => canvas.toBlob(resolve));
      const files = new DataTransfer();
      files.items.add(new File([png], "sample.png", { type: "image/png" }));
      const input = document.querySelector(".conversation-file-input");
      input.files = files.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await waitFor(() => document.querySelector(".composer-attachment"));
      await draft("Sample reply");
      // Hold the history image until its placeholder has been laid out.
      window.fetch = async () => new Promise(resolve => {
        window.loadImage = () => resolve(new Response(png));
      });
    };
    window.previewPlace = async () => {
      await waitFor(() => {
        const image = viewport().querySelector('[data-status="sending"] .outgoing-attachment-preview');
        return image && loadedImages.has(image);
      });
      return window.place();
    };
    window.showHistory = async () => {
      window.delivered = true;
      window.dispatchEvent(new Event("focus"));
      await waitFor(() => message("sent") && !viewport().querySelector(".history-outgoing-reply"));
      await waitFor(() => window.loadImage);
      return window.place();
    };
    window.finishImage = async () => {
      window.loadImage();
      await waitFor(() => {
        const image = message("sent").querySelector("img");
        return image && loadedImages.has(image);
      });
      return window.place();
    };
    window.sendAtBottom = async text => {
      viewport().scrollTop = viewport().scrollHeight;
      await afterLayout();
      // The composer has grown for a wrapped draft; a small scroll must not count as leaving the bottom.
      await send(text, () => { viewport().scrollTop -= 1; });
      const row = [...viewport().querySelectorAll(".history-outgoing-reply")].at(-1).getBoundingClientRect();
      const box = viewport().getBoundingClientRect();
      return { rowTop: row.top, rowBottom: row.bottom, viewportTop: box.top, viewportBottom: box.bottom };
    };
    window.sendWhileReadingOlder = async () => {
      viewport().scrollTop = viewport().scrollHeight - viewport().clientHeight - 300;
      await afterLayout();
      const before = viewport().scrollTop;
      await send("Sample reply");
      return viewport().scrollTop - before;
    };
    window.sendReply = () => send("Sample reply");
    window.toBottom = async () => {
      viewport().scrollTop = viewport().scrollHeight;
      await afterLayout();
    };
    window.openBlock = async () => {
      await window.toBottom();
      const block = message("message-23").querySelector("details");
      block.querySelector("summary").click();
      await afterLayout();
      if (!block.open) throw new Error("The block did not open");
    };
    // As when someone drags the window edge: one step between frames, so before the scroll event of the last step.
    window.narrowInSteps = async (ratio, steps) => {
      const width = viewport().offsetWidth;
      for (let step = 1; step <= steps; step++) {
        viewport().style.width = width * (1 - (1 - ratio) * step / steps) + "px";
        await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)));
      }
    };
    // With stopAbove, the reader scrolls down just before the third step and stops that far above the bottom.
    window.shrinkHeightInSteps = async (stepPx, steps, stopAbove) => {
      const list = viewport();
      const height = list.clientHeight;
      list.style.flex = "none";
      for (let step = 1; step <= steps; step++) {
        if (step === 3 && stopAbove !== undefined) list.scrollTop = list.scrollHeight - list.clientHeight - stopAbove;
        list.style.height = (height - stepPx * step) + "px";
        await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)));
      }
    };
    window.resizeInSteps = async (widthDelta, heightDelta, steps) => {
      const list = viewport();
      const width = list.offsetWidth;
      const height = list.clientHeight;
      list.style.flex = "none";
      for (let step = 1; step <= steps; step++) {
        list.style.width = (width + widthDelta * step / steps) + "px";
        list.style.height = (height + heightDelta * step / steps) + "px";
        await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)));
      }
    };
    window.scrollUp = async delta => {
      const list = viewport();
      list.scrollTop = Math.max(0, list.scrollTop - delta);
      await afterLayout();
      return list.scrollTop;
    };
    window.scrollUpWithWidthChange = async (delta, ratio) => {
      const list = viewport();
      const width = list.offsetWidth;
      list.scrollTop = Math.max(0, list.scrollTop - delta);
      list.style.width = width * ratio + "px";
      await afterLayout();
    };
    // Two sizes before the next frame, so the list handles only the second one. The first one is laid out.
    window.widenTallerThenShorter = async () => {
      const list = viewport();
      const height = list.clientHeight;
      list.style.flex = "none";
      list.style.width = list.offsetWidth + 100 + "px";
      list.style.height = height + 200 + "px";
      if (list.clientHeight !== height + 200) throw new Error("The list did not get taller");
      list.style.height = height + 100 + "px";
      await afterLayout();
    };
    window.place = async () => {
      await afterLayout();
      const list = viewport().getBoundingClientRect();
      const summary = message("message-23").querySelector("summary").getBoundingClientRect();
      return { scrollTop: viewport().scrollTop, contentHeight: viewport().scrollHeight, below: viewport().scrollHeight - viewport().scrollTop - viewport().clientHeight,
        openedBlockVisible: summary.top >= list.top && summary.bottom <= list.bottom };
    };
    window.draftAfterOpeningBlock = async text => {
      await window.openBlock();
      const block = message("message-23").querySelector("details");
      const before = block.getBoundingClientRect().top;
      const height = viewport().clientHeight;
      await draft(text);
      if (viewport().clientHeight >= height) throw new Error("The draft did not grow the composer");
      return block.getBoundingClientRect().top - before;
    };
    window.loadOlderAbove = async () => {
      viewport().scrollTop = 40;
      await afterLayout();
      const before = message("message-2").getBoundingClientRect().top;
      viewport().querySelector(".history-load-older").click();
      await waitFor(() => message("older-0"));
      await afterLayout();
      return message("message-2").getBoundingClientRect().top - before;
    };
  `;
  const bundled = await build({
    configFile: false,
    logLevel: "silent",
    resolve: { conditions: ["source"] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), {
      name: "reply-scroll-fixture",
      enforce: "pre",
      resolveId(id) {
        if (id.endsWith("reply-scroll-fixture")) return "\0reply-scroll-fixture";
        if (id === "fixture-outbox" || id === "./sharedOutboxClient.ts") return "\0fixture-outbox";
        if (id === "./api.ts") return "\0fixture-history";
        if (id === "./resourceEvents.ts") return "\0fixture-resources";
        if (id === "./TerminalPane.tsx") return "\0fixture-terminal";
      },
      load(id) {
        if (id === "\0reply-scroll-fixture") return fixture;
        if (id === "\0fixture-outbox") return `
          import { useSyncExternalStore } from "react";
          const listeners = new Set();
          let state = { admissions: [], items: [] };
          const change = next => { state = { ...state, ...next }; for (const listener of listeners) listener(); };
          export function addReplies(texts, replyState = "submitted") {
            change({ items: texts.map((text, index) => ({ id: "earlier-" + index, text, state: replyState, request_id: null, created_at: Date.now() })) });
          }
          const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
          const client = {
            targets: session => [{ key: "sample", target: { incarnation: session.session_incarnation }, ...state }],
            enqueue: async (_session, text, attachments) => {
              // As in the real client: a local upload row first, then the server's row for the same reply.
              const reply = { id: "reply", text, created_at: Date.now() };
              change({ admissions: [reply], attachments: { reply: attachments } });
              setTimeout(() => change({ admissions: [], items: [...state.items, { ...reply, state: "sending" }] }), 50);
              return reply.id;
            },
            refreshConversation: async () => {}, transferAdmissions: async () => {}, confirmSubmitted: async () => {},
            retainedEdits: () => [], blockerError: () => false, retirements: () => [], blockers: () => [], submittedProof: (_session, _row, messages) => messages.some(message => message.id === "sent") ? { reply: "sent" } : {},
            outgoingItems: row => row.items, isDismissed: () => false, error: () => undefined, canDismiss: () => false,
            recovery: () => undefined, moveRunning: () => false, cancelRunning: () => false,
            mayCancelQueued: (_session, _row, item) => item.state === "queued", takenBack: () => [], cancelNote: () => undefined,
          };
          export function usesSharedOutbox() { return true; }
          export function sharedOutboxTarget(session) { return { machine: session.machine, id: session.id, incarnation: session.session_incarnation }; }
          export function useSentAttachmentName() { return () => undefined; }
          export function useSharedOutbox() { useSyncExternalStore(subscribe, () => state); return client; }
          export function sharedOutboxClient() { return client; }
        `;
        if (id === "\0fixture-history") return `
          export * from "/src/api.ts?original";
          export const uploadAttachment = async () => ({ ok: true, path: "/sessions/sample/attachments/sample.png", original_name: "sample.png" });
          const sent = { id: "sent", role: "user", text: "Sample reply",
            images: [{ id: "a".repeat(16) + ".0.0." + "b".repeat(32), origin: "user_attachment" }] };
          export const listHistorySessions = async machine => ({
            ok: true, latestMessagePaging: true,
            sessions: [{ id: "sample-history", machine, provider: "codex", provider_session_id: "sample-thread" }],
          });
          const page = (prefix, label) => Array.from({ length: 24 }, (_, index) => ({
            id: prefix + "-" + index, role: index % 2 ? "assistant" : "user", text: label + " " + (index + 1),
          }));
          // Long enough to start collapsed and to fill more than the view once it is open.
          const thinking = Array.from({ length: 60 }, (_, index) => "Sample thinking step " + (index + 1)).join("\\n\\n");
          const newest = page("message", "Sample history message");
          newest.push({ ...newest.pop(), text_parts: [{ text: thinking, presentation: "summary" }, { text: "Sample history message 24" }] });
          export const listHistoryMessages = async (_machine, _id, options) => {
            if (window.failHistory) return { ok: false, messages: [], error: "History unavailable" };
            return options?.direction === "older"
              ? { ok: true, messages: page("older", "Older sample message") }
              : { ok: true, olderCursor: "older-1", messages: window.delivered ? [...newest, sent] : newest };
          };
        `;
        if (id === "\0fixture-resources") return `
          export const RESOURCE_RECONCILE_MS = 30000;
          export const resourceEvents = { subscribe() { return () => {}; } };
        `;
        if (id === "\0fixture-terminal") return 'export function TerminalPane() { throw Error("Fixture opened a terminal"); }';
      },
    }],
    build: { write: false, minify: false, lib: { entry: "reply-scroll-fixture", name: "ReplyScrollFixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundled) ? bundled[0] : bundled;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = ["styles.css", "ConversationImages.css"].map(name => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8")).join("\n");
  const markup = `<style>${css} html,body{margin:0}#root{display:flex;height:100vh}</style><div id="root"></div>`;
  const page = await launchPage();
  try {
    for (const [view, width, height] of [["single tile", 1440, 800], ["phone", 384, 832], ["pane", 384, 832]] as const) {
      const sendImage = async () => {
        await page.setViewport(width, height, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        await page.evaluate(`window.openConversation("${view}", [])`);
        await page.evaluate('document.querySelector("#root").firstElementChild.style.maxWidth = "100%"');
        await page.evaluate("window.attachImage()");
        if (view === "single tile") await page.pressEnter();
        else await page.evaluate('document.querySelector(".conversation-send").click()');
        return page.evaluate<Place>("window.previewPlace()");
      };
      await t.test(`${view} at ${width}: an image reply stays at the bottom through delivery`, async () => {
        const preview = await sendImage();
        const pending = await page.evaluate<Place>("window.showHistory()");
        const history = await page.evaluate<Place>("window.finishImage()");
        assert.ok(history.contentHeight > pending.contentHeight, "the loaded image grows beyond its placeholder");
        for (const [stage, place] of Object.entries({ preview, pending, history })) {
          assert.ok(place.below <= 1, `${stage} leaves ${place.below}px below the reader`);
        }
      });
      if (view !== "single tile") continue;
      await t.test("loading the sent image keeps a scrolled-up reader in place", async () => {
        await sendImage();
        await page.evaluate("window.showHistory()");
        const before = await page.evaluate<number>("window.scrollUp(300)");
        const after = await page.evaluate<Place>("window.finishImage()");
        assert.equal(after.scrollTop, before);
      });
      await t.test("loading the sent image keeps a just-opened block in view", async () => {
        await sendImage();
        await page.evaluate("window.showHistory()");
        await page.evaluate("window.openBlock()");
        const after = await page.evaluate<Place>("window.finishImage()");
        assert.ok(after.openedBlockVisible);
      });
    }
    for (const [view, width, height] of [
      ["pane", 320, 832], ["pane", 384, 832], ["pane", 600, 832], ["pane", 761, 832], ["phone", 384, 832], ["tile", 1440, 900],
    ] as const) {
      const open = async (earlier: readonly string[] = [], state = "submitted") => {
        await page.setViewport(width, height, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        await page.evaluate(`window.openConversation("${view}", ${JSON.stringify(earlier)}, "${state}")`);
      };
      if (view === "tile") await t.test("a failed refresh keeps the conversation and reading position until recovery", async () => {
        await open();
        const scrollTop = await page.evaluate<number>("window.scrollUp(300)");
        assert.ok(scrollTop > 0);
        const failed = await page.evaluate("window.refreshHistory(true)");
        assert.deepEqual(failed, { error: "History unavailable", messages: 24, scrollTop });
        assert.deepEqual(await page.evaluate("window.refreshHistory(false)"), { messages: 24, scrollTop });
      });
      if (view === "phone") for (const action of ["Quote", "a direct tap"]) {
        await t.test(`phone composer stays visible when the keyboard opens after ${action}`, async () => {
          await open();
          await page.evaluate("window.showQuote()");
          const selector = action === "Quote" ? "[data-history-message-id=message-23] [data-message-action=quote]" : ".conversation-composer textarea";
          const { x, y } = await page.evaluate<{ x: number; y: number }>(`(() => {
            const target = document.querySelector("${selector}");
            target.scrollIntoView({ block: "center" });
            const box = target.getBoundingClientRect();
            return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
          })()`);
          await page.tap(x, y);
          const result = await page.evaluate<{ text: string; top: number; bottom: number; visibleBottom: number }>("window.composerPosition()");
          if (action === "Quote") assert.ok(result.text.includes("> Sample history message 24"));
          else assert.equal(result.text, "");
          assert.ok(result.top >= 0 && result.bottom > result.top && result.bottom <= result.visibleBottom,
            `composer at ${result.top}–${result.bottom} must be above keyboard at ${result.visibleBottom}`);
          if (action === "Quote") {
            // With resizes-content the layout can catch up without another visual viewport event.
            const layout = await page.evaluate<{ padding: number; bottom: number }>(`(() => {
              document.querySelector("#root").style.height = "480px";
              window.dispatchEvent(new Event("resize"));
              const pane = document.querySelector(".phone-conversation-pane");
              return { padding: parseFloat(getComputedStyle(pane).paddingBottom),
                bottom: pane.querySelector(".conversation-composer textarea").getBoundingClientRect().bottom };
            })()`);
            assert.equal(layout.padding, 0, "layout resize must clear the keyboard inset");
            assert.ok(layout.bottom >= 470 && layout.bottom <= 480, `reply ends just above the keyboard at ${layout.bottom}`);
          }
        });
      }
      for (const [label, text, earlier] of [
        ["a sent reply", "Sample reply", []],
        ["a reply sent from a multi-line draft", MULTI_LINE, []],
        ["a reply sent from a multi-line draft after an earlier reply", MULTI_LINE, ["Earlier reply"]],
        ["a reply sent after earlier replies that fill the view", "Sample reply", Array.from({ length: 24 }, (_, index) => `Earlier reply ${index + 1}`)],
      ] as const) await t.test(`${view} at ${width}×${height}: a reader at the bottom sees ${label}`, async () => {
        await open(earlier);
        const sent = await page.evaluate<Sent>(`window.sendAtBottom(${JSON.stringify(text)})`);
        assert.ok(sent.rowTop >= sent.viewportTop && sent.rowBottom <= sent.viewportBottom, `the whole row is visible: ${JSON.stringify(sent)}`);
      });
      await t.test(`${view} at ${width}×${height}: a reader who scrolled up stays there`, async () => {
        await open();
        assert.equal(await page.evaluate<number>("window.sendWhileReadingOlder()"), 0, "adding a reply does not move the reader");
      });
      await t.test(`${view} at ${width}×${height}: a multi-line draft keeps a block that the reader just opened`, async () => {
        await open();
        const moved = await page.evaluate<number>(`window.draftAfterOpeningBlock(${JSON.stringify(MULTI_LINE)})`);
        assert.ok(Math.abs(moved) <= 1, `the opened block stays in place, moved ${moved}px`);
      });
      await t.test(`${view} at ${width}×${height}: older messages load above the reader`, async () => {
        await open();
        const moved = await page.evaluate<number>("window.loadOlderAbove()");
        assert.ok(Math.abs(moved) <= 1, `the message being read stays in place, moved ${moved}px`);
      });
    }
    // The reply has actions and wraps by more than the follow limit in one step.
    // The pane views are tall so that a just opened block above the long reply is in view before the narrowing.
    for (const [view, width, narrow, height] of [["pane", 384, 320, 1200], ["pane", 600, 384, 1200], ["tile", 1440, 800, 900]] as const) {
      const narrowAfter = async (action: "toBottom" | "openBlock", replies = 1, steps = 1) => {
        await page.setViewport(width, height, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        await page.evaluate(`window.openConversation("${view}", ${JSON.stringify(Array<string>(replies).fill(NARROWING))}, "queued")`);
        await page.evaluate(`window.${action}()`);
        const before = await page.evaluate<Place>("window.place()");
        if (steps > 1) await page.evaluate(`window.narrowInSteps(${narrow / width}, ${steps})`);
        else await page.setViewport(narrow, height, 1);
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.contentHeight - before.contentHeight >= 48, `the text wraps by more than the limit: ${JSON.stringify([before, after])}`);
        return after;
      };
      await t.test(`${view} from ${width} to ${narrow}: a reader at the bottom stays there`, async () => {
        const after = await narrowAfter("toBottom");
        assert.ok(after.below <= 1, `the reader is still at the bottom: ${JSON.stringify(after)}`);
      });
      await t.test(`${view} from ${width} to ${narrow}: a block that the reader just opened stays in view`, async () => {
        const after = await narrowAfter("openBlock");
        assert.ok(after.openedBlockVisible, `the opened block is still in view: ${JSON.stringify(after)}`);
      });
      await t.test(`${view} from ${width} to ${narrow} in steps: a reader at the bottom stays there`, async () => {
        const after = await narrowAfter("toBottom", 8, 5);
        assert.ok(after.below <= 1, `the reader is still at the bottom: ${JSON.stringify(after)}`);
      });
      await t.test(`${view} from ${width} to ${narrow} in steps: a block that the reader just opened stays in view`, async () => {
        const after = await narrowAfter("openBlock", 1, 5);
        assert.ok(after.openedBlockVisible, `the opened block is still in view: ${JSON.stringify(after)}`);
      });
      await t.test(`${view} from ${width} to ${narrow}: scrolling up in the same frame as a width change is not pulled back`, async () => {
        await page.setViewport(width, height, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        await page.evaluate(`window.openConversation("${view}", ${JSON.stringify([LONG])}, "queued")`);
        await page.evaluate("window.toBottom()");
        await page.evaluate(`window.scrollUpWithWidthChange(200, ${narrow / width})`);
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.below >= 200, `the reader stays scrolled up: ${JSON.stringify(after)}`);
      });
    }
    // Shrinking only the height by more than the follow limit per frame over several frames.
    for (const [view, width, height] of [["pane", 384, 832], ["pane", 600, 832], ["tile", 1440, 900]] as const) {
      const openForHeightShrink = async () => {
        await page.setViewport(width, height, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        await page.evaluate(`window.openConversation("${view}", ${JSON.stringify([LONG])}, "queued")`);
      };
      await t.test(`${view} at ${width}×${height}: height shrink in steps keeps a reader at the bottom`, async () => {
        await openForHeightShrink();
        await page.evaluate("window.toBottom()");
        await page.evaluate("window.shrinkHeightInSteps(60, 5)");
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.below <= 1, `the reader is still at the bottom: ${JSON.stringify(after)}`);
      });
      await t.test(`${view} at ${width}×${height}: height shrink in steps leaves a scrolled-up reader in place`, async () => {
        await openForHeightShrink();
        await page.evaluate("window.toBottom()");
        const before = await page.evaluate<number>("window.scrollUp(300)");
        await page.evaluate("window.shrinkHeightInSteps(60, 5)");
        const after = await page.evaluate<number>("document.querySelector('.history-messages').scrollTop");
        assert.equal(after, before, `the scrolled-up reader stayed at ${before}, moved to ${after}`);
      });
      await t.test(`${view} at ${width}×${height}: height shrink in steps keeps an opened block in place`, async () => {
        await openForHeightShrink();
        await page.evaluate("window.openBlock()");
        const before = await page.evaluate<number>("document.querySelector('.history-messages').scrollTop");
        await page.evaluate("window.shrinkHeightInSteps(60, 5)");
        const after = await page.evaluate<number>("document.querySelector('.history-messages').scrollTop");
        assert.equal(after, before, `the opened block stayed at ${before}, moved to ${after}`);
      });
    }
    // Scrolling down while the height shrinks: back to the bottom, or to a place above it.
    for (const [view, width, height] of [["pane", 384, 832], ["phone", 384, 832], ["tile", 1440, 900]] as const) {
      const scrollDownWhileShrinking = async (stopAbove: number) => {
        await page.setViewport(width, height, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        await page.evaluate(`window.openConversation("${view}", ${JSON.stringify([LONG])}, "queued")`);
        await page.evaluate("window.toBottom()");
        await page.evaluate("window.scrollUp(300)");
        await page.evaluate(`window.shrinkHeightInSteps(20, 8, ${stopAbove})`);
      };
      await t.test(`${view} at ${width}×${height}: a reader who returns to the bottom while the height shrinks is followed again`, async () => {
        await scrollDownWhileShrinking(0);
        const resized = await page.evaluate<Place>("window.place()");
        await page.evaluate("window.sendReply()");
        const sent = await page.evaluate<Place>("window.place()");
        assert.ok(resized.below <= 1 && sent.below <= 1,
          `the reader is at the bottom after the resize and after the next reply: ${JSON.stringify({ resized, sent })}`);
      });
      await t.test(`${view} at ${width}×${height}: a reader who scrolls down but stops above the bottom while the height shrinks stays there`, async () => {
        await scrollDownWhileShrinking(100);
        const resized = await page.evaluate<Place>("window.place()");
        await page.evaluate("window.sendReply()");
        const sent = await page.evaluate<Place>("window.place()");
        // 100 px above the bottom before the third step, then six steps of 20 px.
        assert.ok(Math.abs(resized.below - 220) <= 1, `the resize does not move the reader: ${JSON.stringify(resized)}`);
        assert.ok(sent.below > resized.below, `the next reply is added below the reader: ${JSON.stringify({ resized, sent })}`);
      });
    }
    // Only the width grows, by one pixel and by a large step.
    for (const [view, width, wide, height] of [["pane", 384, 761, 832], ["pane", 600, 1400, 832], ["tile", 1440, 2400, 900]] as const) {
      for (const [step, ratio] of [["by 1 px", undefined], [`to ${wide}`, wide / width]] as const) {
        const widenAfterScrollingUp = async (delta: number) => {
          await page.setViewport(width, height, 1);
          await page.navigate("about:blank");
          await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
          await page.evaluate(code);
          await page.evaluate(`window.openConversation("${view}", ${JSON.stringify([LONG])}, "queued")`);
          await page.evaluate("window.toBottom()");
          const listWidth = "document.querySelector('.history-messages').offsetWidth";
          const before = await page.evaluate<number>(listWidth);
          await page.evaluate(`window.scrollUpWithWidthChange(${delta}, ${ratio ?? (before + 1) / before})`);
          const widened = await page.evaluate<number>(listWidth) - before;
          assert.ok(ratio === undefined ? widened === 1 : widened > 100, `the view got wider by ${widened}px`);
        };
        await t.test(`${view} at ${width}×${height} wider ${step}: scrolling up in the same frame is not pulled back`, async () => {
          await widenAfterScrollingUp(400);
          const after = await page.evaluate<Place>("window.place()");
          assert.ok(after.below >= 100, `the reader stays scrolled up: ${JSON.stringify(after)}`);
        });
        await t.test(`${view} at ${width}×${height} wider ${step}: a reader at the bottom still follows afterward`, async () => {
          await widenAfterScrollingUp(0);
          const widened = await page.evaluate<Place>("window.place()");
          await page.evaluate("window.sendReply()");
          const sent = await page.evaluate<Place>("window.place()");
          assert.ok(widened.below <= 1 && sent.below <= 1,
            `the reader is at the bottom after the resize and after the next reply: ${JSON.stringify({ widened, sent })}`);
        });
      }
    }
    // Getting wider and shorter at the same time (rotation or corner drag) with long wrapping messages above.
    for (const view of ["pane", "phone"] as const) {
      const openWideShort = async () => {
        await page.setViewport(384, 832, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        await page.evaluate(`window.openConversation("${view}", ${JSON.stringify(Array<string>(8).fill(LONG))}, "queued")`);
      };
      await t.test(`${view} from 384×832 to 832×384: a reader at the bottom stays there`, async () => {
        await openWideShort();
        await page.evaluate("window.toBottom()");
        await page.setViewport(832, 384, 1);
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.below <= 1, `the reader is still at the bottom: ${JSON.stringify(after)}`);
      });
      await t.test(`${view} from 384×832 to 832×384: a reader who scrolled up is not pulled to the bottom`, async () => {
        await openWideShort();
        await page.evaluate("window.toBottom()");
        await page.evaluate("window.scrollUp(1500)");
        await page.setViewport(832, 384, 1);
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.below >= 100, `the reader stays scrolled up: ${JSON.stringify(after)}`);
      });
      await t.test(`${view} from 384×832 wider and shorter in steps: a reader at the bottom stays there`, async () => {
        await openWideShort();
        await page.evaluate("window.toBottom()");
        await page.evaluate("window.resizeInSteps(448, -300, 5)");
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.below <= 1, `the reader is still at the bottom: ${JSON.stringify(after)}`);
      });
      await t.test(`${view} from 384×832 wider and shorter in steps: a reader who scrolled up is not pulled to the bottom`, async () => {
        await openWideShort();
        await page.evaluate("window.toBottom()");
        await page.evaluate("window.scrollUp(1500)");
        await page.evaluate("window.resizeInSteps(448, -300, 5)");
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.below >= 100, `the reader stays scrolled up: ${JSON.stringify(after)}`);
      });
    }
    // Getting wider and taller at the same time (maximizing or dragging a corner outward).
    {
      const openWideTall = async () => {
        await page.setViewport(600, 700, 1);
        await page.navigate("about:blank");
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(markup)}`);
        await page.evaluate(code);
        await page.evaluate(`window.openConversation("pane", ${JSON.stringify(Array<string>(8).fill(LONG))}, "queued")`);
      };
      await t.test("pane from 600×700 to 1400×1000: a reader at the bottom still follows afterward", async () => {
        await openWideTall();
        await page.evaluate("window.toBottom()");
        await page.setViewport(1400, 1000, 1);
        await page.evaluate("window.shrinkHeightInSteps(60, 2)");
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.below <= 1, `the reader still follows the bottom after wider+taller: ${JSON.stringify(after)}`);
      });
      await t.test("pane at 600×700 wider and taller, then shorter before the next frame: a reader at the bottom stays there", async () => {
        await openWideTall();
        await page.evaluate("window.toBottom()");
        await page.evaluate("window.widenTallerThenShorter()");
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.below <= 1, `the reader is still at the bottom: ${JSON.stringify(after)}`);
      });
      await t.test("pane from 600×700 to 1400×1000: a reader who scrolled up is not pulled to the bottom", async () => {
        await openWideTall();
        await page.evaluate("window.toBottom()");
        await page.evaluate("window.scrollUp(1500)");
        await page.setViewport(1400, 1000, 1);
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.below >= 100, `the reader stays scrolled up: ${JSON.stringify(after)}`);
      });
      await t.test("pane from 600×700 wider and taller in steps: a reader at the bottom still follows afterward", async () => {
        await openWideTall();
        await page.evaluate("window.toBottom()");
        await page.evaluate("window.resizeInSteps(800, 300, 5)");
        await page.evaluate("window.shrinkHeightInSteps(60, 2)");
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.below <= 1, `the reader still follows the bottom after wider+taller in steps: ${JSON.stringify(after)}`);
      });
      await t.test("pane from 600×700 wider and taller in steps: a reader who scrolled up is not pulled to the bottom", async () => {
        await openWideTall();
        await page.evaluate("window.toBottom()");
        await page.evaluate("window.scrollUp(1500)");
        await page.evaluate("window.resizeInSteps(800, 300, 5)");
        const after = await page.evaluate<Place>("window.place()");
        assert.ok(after.below >= 100, `the reader stays scrolled up: ${JSON.stringify(after)}`);
      });
    }
  } finally {
    await page.close();
  }
});
