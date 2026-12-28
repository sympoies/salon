import { strict as assert } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { launchPage } from "./support/browserPage.ts";

const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { ConversationImages } from "/src/ConversationImages.tsx";
  import "/src/styles.css";
  const canvas = document.createElement("canvas"); canvas.width = 1200; canvas.height = 600;
  const ctx = canvas.getContext("2d"); ctx.fillStyle = "#164e63"; ctx.fillRect(0, 0, 1200, 600);
  ctx.fillStyle = "white"; ctx.font = "40px sans-serif"; ctx.fillText("Synthetic attachment", 80, 120);
  const blob = new Blob([Uint8Array.from(atob(canvas.toDataURL("image/png").split(",")[1]), c => c.charCodeAt(0))], { type: "image/png" });
  window.fetch = async () => new Response(blob, { headers: { "content-type": "image/png" } });
  createRoot(document.querySelector("main")).render(React.createElement(ConversationImages, { machine: "fixture", history: "sample",
    images: [{ id: "a".repeat(16) + ".0.0." + "b".repeat(32) }] }));
`;

async function openFixture(t: { after(fn: () => Promise<void>): void }) {
  const bundle = await build({ root: new URL("..", import.meta.url).pathname, configFile: false, logLevel: "silent",
    resolve: { conditions: ["source"] }, define: { "process.env.NODE_ENV": JSON.stringify("production") },
    plugins: [react(), { name: "image-layers", resolveId(id) { if (id.endsWith("image-layers")) return "\0image-layers"; },
      load(id) { if (id === "\0image-layers") return entry; } }],
    build: { write: false, lib: { entry: "image-layers", name: "ImageLayers", formats: ["iife"] } } });
  const output = Array.isArray(bundle) ? bundle[0] : bundle;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const css = output.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css")).map(item => String(item.source)).join("\n");
  const page = await launchPage();
  t.after(() => page.close());
  await page.emulateFocus();
  await page.setViewport(1000, 700, 1);
  const html = `<!doctype html><html data-theme="dark"><meta charset="utf-8"><style>${css}</style><main></main><script>${code.replaceAll("</script", "<\\/script")}</script></html>`;
  await page.evaluate(`document.open();document.write(${JSON.stringify(html)});document.close();`);
  const waitFor = (condition: string) => page.evaluate(`new Promise((resolve, reject) => {
    const end = Date.now() + 5000;
    (function check() { if (${condition}) resolve(); else if (Date.now() > end) reject(Error(${JSON.stringify(`not reached: ${condition}`)})); else setTimeout(check, 20); })();
  })`);
  await waitFor("document.querySelector('.conversation-image-thumbnail img')?.naturalWidth");
  return { page, waitFor };
}

// #1535: the viewer's backdrop covered the tooltips of its own toolbar.
test("viewer toolbar tooltips are painted above the viewer", { timeout: 60_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const { page, waitFor } = await openFixture(t);
  await page.evaluate("document.querySelector('.conversation-image-thumbnail').click()");
  await waitFor("document.querySelector('.conversation-image-canvas img')?.naturalWidth");
  const evidence = process.env.AGENT_CONSOLE_UI_SCREENSHOT_DIR;
  for (const theme of ["dark", "paper"]) {
    await page.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    for (const label of ["Zoom out", "Zoom in", "Download image", "Close image viewer"]) {
      const point = await page.evaluate<{ x: number; y: number }>(`(() => {
        const box = document.querySelector('.conversation-image-toolbar [aria-label=${JSON.stringify(label)}]').getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      })()`);
      await page.hover(500, 400);
      await page.hover(point.x, point.y);
      await waitFor(`(tip => tip?.textContent === ${JSON.stringify(label)} && tip.style.visibility !== "hidden")(document.querySelector(".ui-tooltip"))`);
      if (evidence && label === "Zoom in") {
        mkdirSync(evidence, { recursive: true });
        writeFileSync(join(evidence, `viewer-tooltip-${theme}.png`), await page.screenshot());
      }
      // Hit testing follows paint order, but skips pointer-events: none. Let the tooltip take part for this read only.
      const top = await page.evaluate<string>(`(() => {
        const tip = document.querySelector(".ui-tooltip"), box = tip.getBoundingClientRect();
        tip.style.pointerEvents = "auto";
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        tip.style.pointerEvents = "";
        return hit.className;
      })()`);
      assert.equal(top, "ui-tooltip", `${theme}: the "${label}" tooltip is the topmost layer`);
    }
  }
});

// #1535: keyboard focus could leave the open menu, open the viewer and strand the menu behind its backdrop.
test("the macOS image menu is not left behind the viewer's backdrop", { timeout: 60_000 }, async t => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const { page, waitFor } = await openFixture(t);
  await page.evaluate(`(() => {
    window.__TAURI_INTERNALS__ = {};
    document.querySelector(".conversation-image-thumbnail").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 60 }));
  })()`);
  await waitFor(`document.activeElement?.closest(".conversation-image-menu")`);
  // The menu is last in the document, so Shift+Tab from its first item goes back to the thumbnail.
  await page.pressTab(true);
  assert.equal(await page.evaluate<string>("document.activeElement.className"), "conversation-image-thumbnail", "Shift+Tab reaches the thumbnail");
  await page.pressEnter();
  await waitFor(`document.querySelector(".conversation-image-viewer")`);
  assert.equal(await page.evaluate<number>(`document.querySelectorAll(".conversation-image-menu").length`), 0, "the menu closed when focus left it");
});
