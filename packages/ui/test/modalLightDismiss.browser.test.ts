import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { hasHeadlessChrome } from "./support/browserLayout.ts";
import { stopBrowser } from "./support/browserProfile.ts";

test("light-dismiss requires a backdrop press and release and respects busy state", async (t) => {
  if (!hasHeadlessChrome()) { t.skip("headless Chrome unavailable"); return; }
  const fixture = `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { Modal } from '/src/Modal.tsx';
    function App() {
      const [open, setOpen] = useState(false);
      const [busy, setBusy] = useState(false);
      window.setBusy = setBusy;
      return <><button id="opener" onClick={() => setOpen(true)}>Open</button>
        {open && <Modal lightDismiss busy={busy} onClose={() => setOpen(false)}><button id="inside">Inside</button></Modal>}</>;
    }
    createRoot(document.querySelector('#root')).render(<App />);
  `;
  const bundled = await build({ configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": JSON.stringify("production") }, plugins: [react(), {
    name: "modal-fixture.tsx", resolveId(id) { if (id.endsWith("modal-fixture.tsx")) return "\0modal-fixture.tsx"; },
    load(id) { if (id === "\0modal-fixture.tsx") return fixture; },
  }], build: { write: false, minify: false, lib: { entry: "modal-fixture.tsx", name: "ModalFixture", formats: ["iife"] } } });
  const output = Array.isArray(bundled) ? bundled[0] : bundled;
  assert.ok(output && "output" in output);
  const code = output.output.filter(item => item.type === "chunk").map(item => item.code).join("\n");
  const temp = mkdtempSync(join(tmpdir(), "salon-modal-"));
  const browser = spawn(process.env.CHROME_BIN ?? "google-chrome", ["--headless", "--disable-gpu", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${temp}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32" });
  let socket: WebSocket | undefined;
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      let stderr = "";
      const timeout = setTimeout(() => reject(new Error("Chrome debugging endpoint timed out")), 10_000);
      browser.stderr.on("data", data => { stderr += data.toString(); const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (match) { clearTimeout(timeout); resolve(match[1]!); } });
      browser.once("error", error => { clearTimeout(timeout); reject(error); });
      browser.once("exit", () => { clearTimeout(timeout); reject(new Error("Chrome exited before debugging was ready")); });
    });
    const pages = await (await fetch(new URL("/json/list", endpoint.replace("ws:", "http:")))).json() as Array<{type:string;webSocketDebuggerUrl:string}>;
    const page = pages.find(item => item.type === "page"); assert.ok(page);
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => { socket!.addEventListener("open", () => resolve(), { once:true }); socket!.addEventListener("error", reject, { once:true }); });
    let id = 0;
    const pending = new Map<number, {resolve:(result:any)=>void;reject:(error:Error)=>void}>();
    socket.addEventListener("message", event => { const reply = JSON.parse(String(event.data)), waiter = pending.get(reply.id); if (waiter) { pending.delete(reply.id); reply.error ? waiter.reject(new Error(JSON.stringify(reply.error))) : waiter.resolve(reply.result); } });
    const send = (method:string, params:object = {}) => new Promise<any>((resolve,reject) => { const request = ++id; pending.set(request,{resolve,reject}); socket!.send(JSON.stringify({id:request,method,params})); });
    const evaluate = async (expression:string) => { const result = await send("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true}); assert.equal(result.exceptionDetails,undefined,"browser fixture executes successfully"); return result.result.value; };
    const waitFor = async (condition:string) => evaluate(`new Promise((resolve,reject)=>{let n=200;function check(){if(${condition})resolve(true);else if(--n)setTimeout(check,10);else reject(new Error('fixture timed out'));}check();})`);
    const mouse = async (type:string, x:number, y:number, buttons:number) => send("Input.dispatchMouseEvent", {type,x,y,button:"left",buttons,clickCount:1});
    for (const width of [360, 1440]) {
      await send("Emulation.setDeviceMetricsOverride", {width,height:800,deviceScaleFactor:1,mobile:false});
      const {frameTree} = await send("Page.getFrameTree");
      await send("Page.setDocumentContent", {frameId:frameTree.frame.id,html:`<!doctype html><style>.modal-backdrop{position:fixed;inset:0;display:grid;place-items:center}.modal{width:200px;height:200px;background:white}</style><div id="root"></div>`});
      await evaluate(code);
      await waitFor("document.querySelector('#opener')");
      await evaluate("document.querySelector('#opener').focus(); document.querySelector('#opener').click()");
      await waitFor("document.querySelector('.modal') && document.activeElement === document.querySelector('.modal')");
      await mouse("mousePressed", width / 2, 400, 1);
      await mouse("mouseMoved", 10, 10, 1);
      await mouse("mouseReleased", 10, 10, 0);
      assert.equal(await evaluate("!!document.querySelector('.modal')"), true, `${width}px drag from dialog to backdrop keeps modal open`);
      await mouse("mousePressed", 10, 10, 1);
      await mouse("mouseMoved", width / 2, 400, 1);
      await mouse("mouseReleased", width / 2, 400, 0);
      assert.equal(await evaluate("!!document.querySelector('.modal')"), true, "drag from backdrop into dialog keeps modal open");
      await mouse("mousePressed", width / 2, 400, 1);
      await mouse("mouseMoved", 10, 10, 1);
      await mouse("mouseReleased", 10, 10, 0);
      assert.equal(await evaluate("!!document.querySelector('.modal')"), true, "a later drag out still keeps the modal open");
      await evaluate(`(() => { window.pointerEvents = []; const backdrop = document.querySelector('.modal-backdrop');
        backdrop.style.touchAction = 'none';
        for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'click']) backdrop.addEventListener(type, event => {
          if (event.target === backdrop) window.pointerEvents.push(type);
        }); })()`);
      await send("Emulation.setTouchEmulationEnabled", {enabled:true});
      await send("Input.dispatchTouchEvent", {type:"touchStart",touchPoints:[{x:10,y:10}]});
      await send("Input.dispatchTouchEvent", {type:"touchMove",touchPoints:[{x:width / 2,y:400}]});
      await send("Input.dispatchTouchEvent", {type:"touchEnd",touchPoints:[]});
      assert.deepEqual(await evaluate("window.pointerEvents"), ["pointerdown", "pointerup"], "captured touch release reaches backdrop without a click");
      assert.equal(await evaluate("!!document.querySelector('.modal')"), true, "touch drag from backdrop into dialog keeps modal open");
      await evaluate("window.pointerEvents = []");
      await send("Input.dispatchTouchEvent", {type:"touchStart",touchPoints:[{x:10,y:10}]});
      await send("Input.dispatchTouchEvent", {type:"touchCancel",touchPoints:[]});
      await waitFor("window.pointerEvents.includes('pointercancel')");
      await send("Emulation.setTouchEmulationEnabled", {enabled:false});
      assert.deepEqual(await evaluate("window.pointerEvents"), ["pointerdown", "pointercancel"], "touch cancellation reaches backdrop");
      await evaluate("document.querySelector('.modal-backdrop').dispatchEvent(new PointerEvent('pointerup', {bubbles:true})); document.querySelector('.modal-backdrop').click()");
      assert.equal(await evaluate("!!document.querySelector('.modal')"), true, "cancelled pointer cannot dismiss on a later synthetic click");
      await evaluate("window.setBusy(true)");
      await waitFor("document.querySelector('.modal').getAttribute('aria-busy') === 'true'");
      await mouse("mousePressed", 10, 10, 1); await mouse("mouseReleased", 10, 10, 0);
      assert.equal(await evaluate("!!document.querySelector('.modal')"), true, "busy modal stays open on backdrop click");
      await evaluate("window.setBusy(false)");
      await waitFor("document.querySelector('.modal').getAttribute('aria-busy') === 'false'");
      await evaluate("document.querySelector('.modal-backdrop').click()");
      assert.equal(await evaluate("!!document.querySelector('.modal')"), true, "busy click cannot dismiss after busy state clears");
      await mouse("mousePressed", 10, 10, 1); await mouse("mouseReleased", 10, 10, 0);
      await waitFor("!document.querySelector('.modal')");
      assert.equal(await evaluate("document.activeElement === document.querySelector('#opener')"), true, "backdrop dismissal restores focus");
      await evaluate("document.querySelector('#opener').click()");
      await waitFor("document.activeElement === document.querySelector('.modal')");
      await send("Input.dispatchKeyEvent", {type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      await send("Input.dispatchKeyEvent", {type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      await waitFor("!document.querySelector('.modal')");
      assert.equal(await evaluate("document.activeElement === document.querySelector('#opener')"), true, "Escape restores focus");
    }
  } finally {
    socket?.close();
    await stopBrowser(browser, temp, true);
  }
});
