import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "vite";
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
        // Both rows fill a 640px pane with free space on its right: the first is collapsed, the second expanded.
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

test("the hover preview opens under the pointer, flips and clamps inside the pane, and keyboard focus keeps the left placement", { skip: !hasHeadlessChrome(), timeout: 60000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), "mailbox-hover-pointer-"));
  let page: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    // The preceding SSR harness can set NODE_ENV=development; keep React's runtime mode aligned with the JSX mode Vite chooses.
    const bundle = await build({
      root: fileURLToPath(new URL("..", import.meta.url)), resolve: { conditions: ["source"] }, configFile: false, logLevel: "silent",
      define: { "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production") },
      plugins: [react(), {
        name: "mailbox-hover-fixture",
        resolveId(id) { if (id.endsWith("/mailbox-hover-fixture.tsx")) return "\0mailbox-hover-fixture.tsx"; },
        load(id) {
          if (id !== "\0mailbox-hover-fixture.tsx") return;
          return `import React from 'react';
            import { createRoot } from 'react-dom/client';
            import { MailboxEventRow } from '/src/MailboxEventRow.tsx';
            const row = <MailboxEventRow event={${JSON.stringify(event)}} body={${JSON.stringify(body)}} time={<time>12:34</time>} resolveSenderTitle={() => undefined} />;
            createRoot(document.querySelector('#wide')).render(row);
            createRoot(document.querySelector('#narrow')).render(row);`;
        },
      }],
      build: { write: false, minify: false, target: "esnext", lib: { entry: "mailbox-hover-fixture.tsx", name: "Fixture", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0] : bundle;
    assert.ok(output && "output" in output);
    const code = output.output.find(item => item.type === "chunk")?.code;
    assert.ok(code);
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    const file = join(temp, "pointer.html");
    writeFileSync(file, `<!doctype html><html data-theme="dark"><meta charset="utf-8"><style>${css}html,body{margin:0;background:var(--surface-canvas)}
      #wide{width:1000px;margin:40px 0 240px 20px}#narrow{width:500px;margin:0 0 240px 20px}</style>
      <div id="wide"></div><div id="narrow"></div><script>${code.replaceAll("</script", "<\\/script")}</script>`);
    page = await launch(temp);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "hover", value: "hover" }, { name: "pointer", value: "fine" }] });
    await page.navigate(`file://${file}`);
    await page.evaluate<void>(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    const measure = (pane: string) => page!.evaluate<{ shown: boolean; left: number; right: number; width: number; summaryLeft: number; summaryRight: number; paneLeft: number; paneRight: number; y: number }>(`(() => {
      const summary = document.querySelector('#${pane} summary'), hover = summary.querySelector('.mailbox-event-hover');
      const s = summary.getBoundingClientRect(), h = hover.getBoundingClientRect(), p = document.querySelector('#${pane}').getBoundingClientRect();
      return { shown: getComputedStyle(hover).display !== 'none', left: h.left, right: h.right, width: h.width, summaryLeft: s.left, summaryRight: s.right, paneLeft: p.left, paneRight: p.right, y: s.top + s.height / 2 };
    })()`);
    const hoverAt = async (pane: string, offset: (m: Awaited<ReturnType<typeof measure>>) => number) => {
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
      const rest = await measure(pane);
      const x = offset(rest);
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: rest.y });
      await new Promise(resolve => setTimeout(resolve, 100));
      return { x, box: await measure(pane) };
    };

    // Toward the right end of a wide row, with room on the right: the left edge sits at the pointer.
    const right = await hoverAt("wide", m => m.summaryLeft + 450);
    assert.equal(right.box.shown, true, "hover shows the preview");
    assert.ok(right.box.width > 300 && right.box.width < 500, `preview keeps its width: ${right.box.width}`);
    assert.ok(Math.abs(right.box.left - right.x) <= 1, `left edge at the pointer: ${JSON.stringify(right)}`);
    assert.ok(right.box.right <= right.box.paneRight + 1, "stays inside the pane");

    // Near the pane's right edge: it flips so its right edge sits at the pointer, fully visible.
    const flipped = await hoverAt("wide", m => m.summaryRight - 30);
    assert.ok(Math.abs(flipped.box.right - flipped.x) <= 1, `right edge at the pointer: ${JSON.stringify(flipped)}`);
    assert.ok(flipped.box.left >= flipped.box.paneLeft - 1, "flipped preview stays inside the pane");

    // An expanded row hides its preview; collapsing it without moving the pointer flips the preview the same way.
    await page.evaluate<void>(`document.querySelector('#wide details').open = true`);
    const expanded = await hoverAt("wide", m => m.summaryRight - 30);
    assert.equal(expanded.box.shown, false, "expanded row has no preview");
    const click = { x: expanded.x, y: expanded.box.y, button: "left", clickCount: 1 };
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...click, buttons: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...click, buttons: 0 });
    await new Promise(resolve => setTimeout(resolve, 100));
    const collapsed = await measure("wide");
    assert.equal(collapsed.shown, true, "collapsing under the pointer shows the preview");
    assert.ok(collapsed.left >= collapsed.summaryLeft - 1 && collapsed.right <= collapsed.summaryRight + 1, `collapsed under the pointer: stays inside the row: ${JSON.stringify(collapsed)}`);
    assert.ok(Math.abs(collapsed.right - expanded.x) <= 1, `collapsed under the pointer: right edge at the pointer: ${JSON.stringify(collapsed)}`);

    // With no room either way it clamps to the pane instead of overflowing.
    const clamped = await hoverAt("narrow", m => m.summaryLeft + (m.summaryRight - m.summaryLeft) / 2);
    assert.equal(clamped.box.shown, true);
    assert.ok(clamped.box.left >= clamped.box.paneLeft - 1 && clamped.box.right <= clamped.box.paneRight + 1, `clamped inside the pane: ${JSON.stringify(clamped)}`);

    // Keyboard focus has no pointer position: the preview keeps the row's left placement.
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
    await page.evaluate<void>(`document.querySelector('#wide summary').focus()`);
    const focused = await measure("wide");
    assert.equal(focused.shown, true, "keyboard focus shows the preview");
    assert.ok(Math.abs(focused.left - focused.summaryLeft) <= 1, `keyboard focus keeps the left placement: ${JSON.stringify(focused)}`);
  } finally { await page?.close(); rmSync(temp, { recursive: true, force: true }); }
});

test("in a row only slightly wider than the preview, the hover follows the pointer near the right edge and overlaps it when neither side fits, never pinning to the row's left edge", { skip: !hasHeadlessChrome(), timeout: 60000 }, async () => {
  const temp = mkdtempSync(join(tmpdir(), "mailbox-hover-tight-"));
  let page: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    // The preceding tests can set NODE_ENV=development; keep React's runtime mode aligned with the JSX mode Vite chooses.
    const bundle = await build({
      root: fileURLToPath(new URL("..", import.meta.url)), resolve: { conditions: ["source"] }, configFile: false, logLevel: "silent",
      define: { "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production") },
      plugins: [react(), {
        name: "mailbox-hover-tight-fixture",
        resolveId(id) { if (id.endsWith("/mailbox-hover-tight-fixture.tsx")) return "\0mailbox-hover-tight-fixture.tsx"; },
        load(id) {
          if (id !== "\0mailbox-hover-tight-fixture.tsx") return;
          return `import React from 'react';
            import { createRoot } from 'react-dom/client';
            import { MailboxEventRow } from '/src/MailboxEventRow.tsx';
            const row = <MailboxEventRow event={${JSON.stringify(event)}} body={${JSON.stringify(body)}} time={<time>12:34</time>} resolveSenderTitle={() => undefined} />;
            createRoot(document.querySelector('#tight')).render(row);`;
        },
      }],
      build: { write: false, minify: false, target: "esnext", lib: { entry: "mailbox-hover-tight-fixture.tsx", name: "Fixture", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0] : bundle;
    assert.ok(output && "output" in output);
    const code = output.output.find(item => item.type === "chunk")?.code;
    assert.ok(code);
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    const file = join(temp, "tight.html");
    // The row is narrower than the width cap, so a preview capped to the full row leaves no room to shift.
    writeFileSync(file, `<!doctype html><html data-theme="dark"><meta charset="utf-8"><style>${css}html,body{margin:0;background:var(--surface-canvas)}
      #tight{width:400px;margin:40px 0 240px 20px}</style>
      <div id="tight"></div><script>${code.replaceAll("</script", "<\\/script")}</script>`);
    page = await launch(temp);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "hover", value: "hover" }, { name: "pointer", value: "fine" }] });
    await page.navigate(`file://${file}`);
    await page.evaluate<void>(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    const measure = () => page!.evaluate<{ shown: boolean; left: number; right: number; width: number; summaryLeft: number; summaryRight: number; paneLeft: number; paneRight: number; y: number }>(`(() => {
      const summary = document.querySelector('#tight summary'), hover = summary.querySelector('.mailbox-event-hover');
      const s = summary.getBoundingClientRect(), h = hover.getBoundingClientRect(), p = document.querySelector('#tight').getBoundingClientRect();
      return { shown: getComputedStyle(hover).display !== 'none', left: h.left, right: h.right, width: h.width, summaryLeft: s.left, summaryRight: s.right, paneLeft: p.left, paneRight: p.right, y: s.top + s.height / 2 };
    })()`);
    const hoverAt = async (offset: (m: Awaited<ReturnType<typeof measure>>) => number) => {
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
      const rest = await measure();
      const x = offset(rest);
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: rest.y });
      await new Promise(resolve => setTimeout(resolve, 100));
      return { x, box: await measure() };
    };

    // Near the right end: the preview keeps room to shift, and its right side reaches the pointer instead of the
    // preview pinning to the row's left edge.
    const right = await hoverAt(m => m.summaryRight - 10);
    assert.equal(right.box.shown, true, "hover shows the preview");
    assert.ok(right.box.left > right.box.summaryLeft + 1, `not pinned to the row's left edge: ${JSON.stringify(right)}`);
    assert.ok(right.box.right >= right.x - 1, `right side reaches the pointer: ${JSON.stringify(right)}`);
    assert.ok(right.box.width < right.box.summaryRight - right.box.summaryLeft, `preview keeps room to shift in the row: ${JSON.stringify(right)}`);
    assert.ok(right.box.right <= right.box.paneRight + 1, "stays inside the pane");

    // Toward the middle: neither side fits, so the preview overlaps the pointer x and stays inside the row.
    const middle = await hoverAt(m => m.summaryLeft + (m.summaryRight - m.summaryLeft) / 2);
    assert.ok(middle.box.left > middle.box.summaryLeft + 1, `not pinned to the row's left edge: ${JSON.stringify(middle)}`);
    assert.ok(middle.box.left <= middle.x && middle.box.right >= middle.x, `overlaps the pointer x: ${JSON.stringify(middle)}`);
    assert.ok(middle.box.left >= middle.box.paneLeft - 1 && middle.box.right <= middle.box.paneRight + 1, `stays inside the pane: ${JSON.stringify(middle)}`);
  } finally { await page?.close(); rmSync(temp, { recursive: true, force: true }); }
});

test("in a scrolling pane, a row near the bottom opens the preview above itself and a row with room below opens it below", { skip: !hasHeadlessChrome(), timeout: 60000 }, async t => {
  const temp = mkdtempSync(join(tmpdir(), "mailbox-hover-bottom-"));
  let page: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    // The preceding tests can set NODE_ENV=development; keep React's runtime mode aligned with the JSX mode Vite chooses.
    const bundle = await build({
      root: fileURLToPath(new URL("..", import.meta.url)), resolve: { conditions: ["source"] }, configFile: false, logLevel: "silent",
      define: { "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production") },
      plugins: [react(), {
        name: "mailbox-hover-bottom-fixture",
        resolveId(id) { if (id.endsWith("/mailbox-hover-bottom-fixture.tsx")) return "\0mailbox-hover-bottom-fixture.tsx"; },
        load(id) {
          if (id !== "\0mailbox-hover-bottom-fixture.tsx") return;
          return `import React from 'react';
            import { createRoot } from 'react-dom/client';
            import { MailboxEventRow } from '/src/MailboxEventRow.tsx';
            const row = <MailboxEventRow event={${JSON.stringify(event)}} body={${JSON.stringify(body)}} time={<time>12:34</time>} resolveSenderTitle={() => undefined} />;
            createRoot(document.querySelector('#middle')).render(row);
            createRoot(document.querySelector('#last')).render(row);`;
        },
      }],
      build: { write: false, minify: false, target: "esnext", lib: { entry: "mailbox-hover-bottom-fixture.tsx", name: "Fixture", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0] : bundle;
    assert.ok(output && "output" in output);
    const code = output.output.find(item => item.type === "chunk")?.code;
    assert.ok(code);
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    const file = join(temp, "bottom.html");
    // The conversation pane scrolls and ends above other content, as it does above the composer.
    writeFileSync(file, `<!doctype html><html data-theme="dark"><meta charset="utf-8"><style>${css}html,body{margin:0;background:var(--surface-canvas)}
      #pane{box-sizing:border-box;width:800px;height:420px;margin:40px 0 0 20px}#pane>.filler{height:500px}</style>
      <div id="pane" class="history-messages"><div class="filler"></div><article id="middle" class="history-message is-notice"></article>
      <div class="filler"></div><article id="last" class="history-message is-notice"></article></div><script>${code.replaceAll("</script", "<\\/script")}</script>`);
    page = await launch(temp);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "hover", value: "hover" }, { name: "pointer", value: "fine" }] });
    await page.navigate(`file://${file}`);
    await page.evaluate<void>(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    const measure = (row: string) => page!.evaluate<{ shown: boolean; top: number; bottom: number; left: number; summaryTop: number; summaryBottom: number; summaryLeft: number; paneTop: number; paneBottom: number }>(`(() => {
      const summary = document.querySelector('#${row} summary'), hover = summary.querySelector('.mailbox-event-hover');
      const s = summary.getBoundingClientRect(), h = hover.getBoundingClientRect(), p = document.querySelector('#pane').getBoundingClientRect();
      return { shown: getComputedStyle(hover).display !== 'none', top: h.top, bottom: h.bottom, left: h.left, summaryTop: s.top, summaryBottom: s.bottom, summaryLeft: s.left, paneTop: p.top, paneBottom: p.bottom };
    })()`);
    // Move the pointer away and scroll so the row's top is `offset` pixels below the pane's top, or as far as the pane scrolls.
    const scrollTo = async (row: string, offset: number) => {
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
      await page!.evaluate<void>(`(() => { const pane = document.querySelector('#pane'); pane.scrollTop += document.querySelector('#${row} summary').getBoundingClientRect().top - pane.getBoundingClientRect().top - ${offset}; })()`);
      return measure(row);
    };
    const hoverAt = async (row: string, offset: number) => {
      const rest = await scrollTo(row, offset);
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rest.summaryLeft + 200, y: (rest.summaryTop + rest.summaryBottom) / 2 });
      await new Promise(resolve => setTimeout(resolve, 100));
      return measure(row);
    };
    const assertAbove = (box: Awaited<ReturnType<typeof measure>>, label: string) => {
      assert.equal(box.shown, true, `${label}: shows the preview`);
      assert.ok(box.bottom <= box.summaryTop, `${label}: opens above the row: ${JSON.stringify(box)}`);
      assert.ok(box.top >= box.paneTop && box.bottom <= box.paneBottom, `${label}: stays inside the pane viewport: ${JSON.stringify(box)}`);
    };
    const assertBelow = (box: Awaited<ReturnType<typeof measure>>, label: string) => {
      assert.equal(box.shown, true, `${label}: shows the preview`);
      assert.ok(box.top >= box.summaryBottom, `${label}: opens below the row: ${JSON.stringify(box)}`);
      assert.ok(box.top >= box.paneTop && box.bottom <= box.paneBottom, `${label}: stays inside the pane viewport: ${JSON.stringify(box)}`);
    };

    assertBelow(await hoverAt("middle", 60), "row with room below");
    const last = await hoverAt("last", 0);
    assertAbove(last, "last row");
    // The side is chosen each time the preview opens, so one row follows its position in the pane.
    assertAbove(await hoverAt("middle", 360), "same row scrolled to the bottom");
    assertBelow(await hoverAt("middle", 60), "same row scrolled back up");

    // Collapsing an expanded row shows the preview again without a new pointer entry.
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
    await page.evaluate<void>(`document.querySelector('#last details').open = true`);
    const expanded = await hoverAt("last", last.summaryTop - last.paneTop);
    assert.equal(expanded.shown, false, "expanded row has no preview");
    const click = { x: expanded.summaryLeft + 200, y: (expanded.summaryTop + expanded.summaryBottom) / 2, button: "left", clickCount: 1 };
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...click, buttons: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...click, buttons: 0 });
    await new Promise(resolve => setTimeout(resolve, 100));
    assertAbove(await measure("last"), "row collapsed under the pointer");

    // Keyboard focus opens above too, and keeps the row's left placement. This row last opened its preview below.
    await scrollTo("middle", 360);
    await page.evaluate<void>(`document.activeElement.blur()`);
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
    await page.evaluate<void>(`document.querySelector('#middle summary').focus({ preventScroll: true })`);
    const focused = await measure("middle");
    assertAbove(focused, "keyboard focus near the bottom");
    assert.ok(Math.abs(focused.left - focused.summaryLeft) <= 1, `keyboard focus keeps the left placement: ${JSON.stringify(focused)}`);

    await t.test("in a short pane where the preview fits on neither side, it stays inside the pane with its header visible", async () => {
      const full = await hoverAt("middle", 60);
      const setPaneHeight = (height: number) => page!.evaluate<void>(`document.querySelector('#pane').style.height = '${height}px'`);
      const head = () => page!.evaluate<{ top: number; bottom: number }>(`(() => { const h = document.querySelector('#middle .mailbox-event-hover-head').getBoundingClientRect(); return { top: h.top, bottom: h.bottom }; })()`);
      const assertHeader = async (box: Awaited<ReturnType<typeof measure>>, label: string) => {
        const line = await head();
        assert.ok(line.bottom - line.top > 10 && line.top >= box.top && line.bottom <= box.bottom, `${label}: header line is visible: ${JSON.stringify({ line, box })}`);
      };
      const height = 200, rowHeight = full.summaryBottom - full.summaryTop, centered = (height - rowHeight) / 2;
      assert.ok(full.bottom - full.top > centered + 10, `the full preview fits on neither side: ${JSON.stringify(full)}`);
      await setPaneHeight(height);
      const above = await hoverAt("middle", Math.round(centered) + 5);
      assertAbove(above, "more room above");
      await assertHeader(above, "more room above");
      const below = await hoverAt("middle", Math.round(centered) - 5);
      assertBelow(below, "more room below");
      await assertHeader(below, "more room below");

      // The limit ends when the pane has room again.
      await setPaneHeight(420);
      const again = await hoverAt("middle", 60);
      assertBelow(again, "room below again");
      assert.equal(again.bottom - again.top, full.bottom - full.top, "keeps its full size when one side has room");
    });
  } finally { await page?.close(); rmSync(temp, { recursive: true, force: true }); }
});
