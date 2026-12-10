import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { stopBrowser } from "./support/browserProfile.ts";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { createUiSsrHarness } from "./support/ssr.ts";

const body = Array.from({ length: 40 }, (_, i) => `Synthetic review note ${i + 1} about the sample change.`).join(" ");
const event = { schema_version: "agent-session.mailbox-read-event.v1", message_id: "m-1", sender: { kind: "session", machine: "machine-a", session_id: "sender-123456" },
  category: "handoff", state: "read", read_at: "2026-11-02T01:02:03.456Z", acknowledged_at: null, revision: 1, availability: "complete", body_prefix: "none" };

async function launch(profile: string) {
  const browser = spawn(process.env.CHROME_BIN ?? "google-chrome", ["--headless", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", "--mute-audio",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--force-color-profile=srgb", "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4", "--lang=en-US", "about:blank"],
  { stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32" });
  let socket: WebSocket | undefined;
  const close = async () => { socket?.close(); await stopBrowser(browser, profile, true); };
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      let stderr = ""; const timeout = setTimeout(() => reject(new Error("Chrome debugging endpoint timed out")), 10000);
      browser.stderr.on("data", data => { stderr += data.toString(); const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) { clearTimeout(timeout); resolve(m[1]!); } });
      browser.once("exit", () => { clearTimeout(timeout); reject(new Error(`Chrome exited early: ${stderr}`)); });
    });
    const pages = await (await fetch(new URL("/json/list", endpoint.replace("ws:", "http:")))).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
    const page = pages.find(item => item.type === "page"); assert.ok(page);
    const connection = new WebSocket(page.webSocketDebuggerUrl); socket = connection;
    await new Promise<void>((resolve, reject) => { connection.onopen = () => resolve(); connection.onerror = () => reject(new Error("Chrome connection failed")); });
    let id = 0; let loaded: (() => void) | undefined;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    connection.onmessage = message => {
      const reply = JSON.parse(String(message.data)); const waiter = pending.get(reply.id);
      if (waiter) { pending.delete(reply.id); reply.error ? waiter.reject(new Error(reply.error.message)) : waiter.resolve(reply.result); }
      if (reply.method === "Page.loadEventFired") { loaded?.(); loaded = undefined; }
    };
    const send = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => { const request = ++id; pending.set(request, { resolve, reject }); connection.send(JSON.stringify({ id: request, method, params })); });
    await send("Page.enable");
    return {
      send, close,
      navigate: async (url: string) => { const done = new Promise<void>(resolve => { loaded = resolve; }); await send("Page.navigate", { url }); await done; },
      evaluate: async <T,>(expression: string): Promise<T> => { const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); assert.equal(r.exceptionDetails, undefined); return r.result.value; },
      screenshot: async () => Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"),
    };
  } catch (error) { await close(); throw error; }
}

test("a collapsed mailbox row shows a themed, clamped preview on hover and focus, never when expanded", { skip: !hasHeadlessChrome(), timeout: 60000 }, async () => {
  const ssr = createUiSsrHarness();
  const temp = mkdtempSync(join(tmpdir(), "mailbox-hover-"));
  let page: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    const { MailboxEventRow } = await ssr.loadModule<typeof import("../src/MailboxEventRow.tsx")>("/src/MailboxEventRow.tsx");
    const row = (id: string, open: boolean) => renderToStaticMarkup(createElement(MailboxEventRow, { event: event as never, body: open ? "Short synthetic note." : body, time: createElement("time", null, "12:34"), resolveSenderTitle: () => undefined }))
      .replace("<details", `<details id="${id}"${open ? " open" : ""}`);
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    const evidenceDir = process.env.SALON_UI_EVIDENCE_DIR;
    page = await launch(temp);
    for (const theme of ["dark", "paper"]) {
      for (const touch of [false, true]) {
        const file = join(temp, `${theme}-${touch}.html`);
        // The lower row is far from the right edge; the first sits at the pane's right edge via a narrow container.
        writeFileSync(file, `<!doctype html><html data-theme="${theme}"><meta charset="utf-8"><style>${css}html,body{margin:0;background:var(--surface-canvas)}#pane{width:640px;margin:40px 0 240px 20px}</style>
          <div id="pane">${row("closed", false)}${row("open", true)}</div>`);
        await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 600, deviceScaleFactor: 1, mobile: false });
        await page.send("Emulation.setTouchEmulationEnabled", { enabled: touch, maxTouchPoints: 1 });
        // A touch-only device reports no hover and a coarse pointer; override the fine-pointer default for it.
        await page.send("Emulation.setEmulatedMedia", { features: [{ name: "hover", value: touch ? "none" : "hover" }, { name: "pointer", value: touch ? "coarse" : "fine" }] });
        await page.navigate(`file://${file}`);
        const label = `${theme} ${touch ? "touch" : "mouse"}`;
        const state = async () => { await new Promise(resolve => setTimeout(resolve, 100)); return page!.evaluate<{ shown: boolean; lines: number; clamped: boolean; inPane: boolean; background: string; noPointer: boolean; hasTitle: boolean; aria: string; text: string; media: boolean; hovered: boolean }>(`(() => {
          const summary = document.querySelector('#closed summary'), hover = document.querySelector('#closed .mailbox-event-hover'), bodyEl = hover.querySelector('.mailbox-event-hover-body');
          const shown = getComputedStyle(hover).display !== 'none', box = hover.getBoundingClientRect(), pane = document.querySelector('#pane').getBoundingClientRect();
          const line = parseFloat(getComputedStyle(bodyEl).lineHeight);
          return { shown, lines: shown ? Math.round(bodyEl.getBoundingClientRect().height / line) : 0, clamped: bodyEl.scrollHeight > bodyEl.clientHeight,
            inPane: box.left >= pane.left - 1 && box.right <= pane.right + 1, background: getComputedStyle(hover).backgroundColor, noPointer: getComputedStyle(hover).pointerEvents === 'none',
            hasTitle: summary.hasAttribute('title'), aria: summary.getAttribute('aria-label'), text: hover.textContent, media: matchMedia('(hover: hover)').matches, hovered: summary.matches(':hover') };
        })()`); };
        const before = await state();
        assert.equal(before.shown, false, `${label}: hidden at rest`);
        assert.equal(before.hasTitle, false, `${label}: no native title`);
        assert.equal(before.noPointer, true);
        const center = await page.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector('#closed summary').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        const layoutBefore = await page.evaluate<number>(`document.querySelector('#closed').getBoundingClientRect().height + document.querySelector('#open').getBoundingClientRect().top`);
        await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...center });
        const hovered = await state();
        if (touch) assert.equal(hovered.shown, false, `${label}: no preview for a touch pointer`);
        else {
          assert.equal(hovered.shown, true, `${label}: hover shows the preview ${JSON.stringify({ m: hovered.media, h: hovered.hovered, center })}`);
          assert.equal(hovered.lines, 6, `${label}: body clamps to six lines`);
          assert.equal(hovered.clamped, true);
          assert.equal(hovered.inPane, true, `${label}: stays inside the pane`);
          assert.notEqual(hovered.background, "rgba(0, 0, 0, 0)", `${label}: themed surface`);
          assert.match(hovered.text, /sender-1 · handoff · Read/);
          assert.equal(await page.evaluate<number>(`document.querySelector('#closed').getBoundingClientRect().height + document.querySelector('#open').getBoundingClientRect().top`), layoutBefore, `${label}: no layout shift`);
          assert.equal(await page.evaluate<boolean>(`document.querySelector('#closed summary').getAttribute('aria-label') === ${JSON.stringify(hovered.aria)} && document.querySelector('#closed .mailbox-event-hover').getAttribute('aria-hidden') === 'true'`), true);
          assert.equal(await page.evaluate<boolean>(`document.querySelector('#open .mailbox-event-hover') && getComputedStyle(document.querySelector('#open .mailbox-event-hover')).display === 'none'`), true, `${label}: expanded row has no preview`);
          if (evidenceDir) { mkdirSync(evidenceDir, { recursive: true }); writeFileSync(join(evidenceDir, `after-${theme}.png`), await page.screenshot()); }
          // The preview does not capture the click; the row expands, and the preview hides.
          await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...center, button: "left", buttons: 1, clickCount: 1 });
          await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...center, button: "left", buttons: 0, clickCount: 1 });
          assert.equal(await page.evaluate<boolean>(`document.querySelector('#closed').open`), true, `${label}: click expands`);
          assert.equal((await state()).shown, false, `${label}: preview hides once expanded`);
          await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...center, button: "left", buttons: 1, clickCount: 1 });
          await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...center, button: "left", buttons: 0, clickCount: 1 });
          assert.equal(await page.evaluate<boolean>(`document.querySelector('#closed').open`), false, `${label}: click collapses`);
          await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
          assert.equal((await state()).shown, false, `${label}: leaving hides the preview`);
          // Keyboard focus shows it too: focus after a key press is focus-visible.
          await page.evaluate<void>(`document.activeElement.blur()`);
          await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
          await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
          await page.evaluate<void>(`document.querySelector('#closed summary').focus()`);
          assert.equal((await state()).shown, true, `${label}: keyboard focus shows the preview`);
        }
      }
    }
  } finally { await page?.close(); await ssr.close(); }
});
