import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { hasBrowserExited, stopBrowser } from "./browserProfile.ts";

/** Headless Chrome driven over the DevTools protocol for previews and UI fixtures. */
export interface Page {
  /** Dispatch a real primary-button press and release through DevTools. */
  click(x: number, y: number): Promise<void>;
  drag(fromX: number, toX: number, y: number): Promise<void>;
  /** Move the real mouse pointer to a point without pressing. */
  hover(x: number, y: number): Promise<void>;
  tap(x: number, y: number): Promise<void>;
  pressEnter(): Promise<void>;
  pressSpace(): Promise<void>;
  pressTab(shift?: boolean): Promise<void>;
  accessibilityTextCount(value: string): Promise<number>;
  pressEscape(): Promise<void>;
  navigate(url: string): Promise<void>;
  /** Give pages focus from the start. Without this, it depends on the platform. */
  emulateFocus(): Promise<void>;
  evaluate<T>(expression: string): Promise<T>;
  setViewport(width: number, height: number, scale: number, mobile?: boolean): Promise<void>;
  /** Run a script in every document before the page's own scripts. */
  addInitScript(source: string): Promise<void>;
  /** Fix the time zone and the language the page sees, so the images do not depend on the machine. */
  setEnvironment(timezoneId: string, locale: string): Promise<void>;
  throttleNetwork(urlPattern: string, latency: number, bytesPerSecond: number): Promise<void>;
  screenshot(): Promise<Buffer>;
  close(): Promise<void>;
  closeWithStatus(): Promise<number | null>;
}

export interface LaunchOptions {
  /** How long to wait for Chrome to expose its DevTools port. */
  readonly portWaitMs?: number;
  /** Maximum time for a DevTools command or page load. */
  readonly protocolWaitMs?: number;
}

export function chromeBinary(): string {
  return process.env.CHROME_BIN || "google-chrome";
}

/** The port in Chrome's port file, or undefined while the file is missing or not completely written. */
function readDevToolsPort(profile: string): number | undefined {
  let content: string;
  try { content = readFileSync(`${profile}/DevToolsActivePort`, "utf8"); }
  catch { return undefined; }
  const [port = "", browserPath] = content.split("\n");
  return /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535 && browserPath ? Number(port) : undefined;
}

export async function launchPage(options: LaunchOptions = {}): Promise<Page> {
  // Chrome's profile directory must have a short path: it holds a unix socket.
  // The child inherits TMPDIR, so the profile and the browser's own temp files
  // stay under the test run's temp root when the runner provides one.
  const profile = mkdtempSync(join(tmpdir(), "salon-preview-"));
  const child: ChildProcess = spawn(chromeBinary(), [
    "--headless", "--password-store=basic", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", "--mute-audio",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--force-color-profile=srgb", "--lang=en-US", "about:blank",
  ], { stdio: "ignore", detached: process.platform !== "win32" });
  let spawnError: Error | undefined;
  child.once("error", error => { spawnError = error; });
  let socket: WebSocket | undefined;
  try {
    const attempts = Math.max(1, Math.ceil((options.portWaitMs ?? 10_000) / 100));
    let port: number | undefined;
    for (let attempt = 0; attempt < attempts && port === undefined; attempt++) {
      if (spawnError) throw spawnError;
      if (hasBrowserExited(child)) throw new Error("Chrome exited before it exposed a DevTools port");
      port = readDevToolsPort(profile);
      if (port === undefined) await sleep(100);
    }
    if (port === undefined) throw new Error("Chrome did not expose a DevTools port");
    const listUrl = `http://127.0.0.1:${port}/json/list`;
    let target: { webSocketDebuggerUrl: string } | undefined;
    for (let attempt = 0; attempt < 50 && !target; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.protocolWaitMs ?? 10_000);
      let list: { type: string; webSocketDebuggerUrl: string }[];
      try { list = await (await fetch(listUrl, { signal: controller.signal })).json() as typeof list; }
      catch (error) {
        if (controller.signal.aborted) throw new Error("DevTools target discovery timed out");
        // fetch reports only "fetch failed"; the address and the reason are in its cause.
        const { message, cause } = error as Error;
        throw new Error(`DevTools target discovery failed at ${listUrl}: ${cause instanceof Error ? cause.message : message}`, { cause: error });
      }
      finally { clearTimeout(timer); }
      target = list.find(entry => entry.type === "page");
      if (!target) await sleep(100);
    }
    if (!target) throw new Error("Chrome has no page target");
    const connection = new WebSocket(target.webSocketDebuggerUrl);
    socket = connection;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("DevTools connection timed out")), options.protocolWaitMs ?? 10_000);
      connection.onopen = () => { clearTimeout(timer); resolve(); };
      connection.onerror = () => { clearTimeout(timer); reject(new Error("DevTools connection failed")); };
    });
    let nextId = 1;
    const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
    const loaded: { resolve(): void; reject(error: Error): void }[] = [];
    // Once the connection has closed nothing can answer, so later requests must fail instead of waiting.
    let closedReason: string | undefined;
    const lost = (reason: string) => {
      closedReason = reason;
      for (const entry of [...pending.values(), ...loaded.splice(0)]) entry.reject(new Error(reason));
      pending.clear();
    };
    connection.onclose = () => lost("The DevTools connection closed");
    connection.onmessage = event => {
      const message = JSON.parse(String(event.data));
      if (message.id && pending.has(message.id)) {
        const entry = pending.get(message.id)!; pending.delete(message.id);
        message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result);
      } else if (message.method === "Page.loadEventFired") for (const waiter of loaded.splice(0)) waiter.resolve();
    };
    const send = <T>(method: string, params: object = {}) => new Promise<T>((resolve, reject) => {
      if (closedReason) return reject(new Error(closedReason));
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`DevTools ${method} timed out`)); }, options.protocolWaitMs ?? 10_000);
      pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      try { connection.send(JSON.stringify({ id, method, params })); }
      catch (error) { pending.get(id)?.reject(error as Error); pending.delete(id); }
    });
    await send("Page.enable");
    await send("Runtime.enable");
    return {
      async accessibilityTextCount(value) {
        const { nodes } = await send<{ nodes: { ignored: boolean; role?: { value: string }; name?: { value: string } }[] }>("Accessibility.getFullAXTree");
        return nodes.filter(node => !node.ignored && node.role?.value === "StaticText" && node.name?.value === value).length;
      },
      async pressTab(shift = false) {
        const key = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 };
        await send("Input.dispatchKeyEvent", { type: "keyDown", ...key });
        await send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
      },
      async pressSpace() {
        const key = { key: " ", code: "Space", windowsVirtualKeyCode: 32 };
        await send("Input.dispatchKeyEvent", { type: "keyDown", ...key, text: " " });
        await send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
      },
      async pressEnter() {
        const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
        await send("Input.dispatchKeyEvent", { type: "keyDown", ...key, text: "\r" });
        await send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
      },
      async pressEscape() {
        const key = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
        await send("Input.dispatchKeyEvent", { type: "keyDown", ...key });
        await send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
      },
      async tap(x, y) {
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      },
      async drag(fromX, toX, y) {
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x: fromX, y, button: "left", clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: toX, y, button: "left", buttons: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: toX, y, button: "left", clickCount: 1 });
      },
      async hover(x, y) {
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      },
      async click(x, y) {
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      },
      async navigate(url) {
        if (closedReason) throw new Error(closedReason);
        let waiter: { resolve(): void; reject(error: Error): void };
        const done = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { loaded.splice(loaded.indexOf(waiter), 1); reject(new Error("DevTools page load timed out")); }, options.protocolWaitMs ?? 10_000);
          waiter = { resolve: () => { clearTimeout(timer); resolve(); }, reject: error => { clearTimeout(timer); reject(error); } };
          loaded.push(waiter);
        });
        done.catch(() => {}); // a rejection is reported through the send below or by the caller's await
        try { await send("Page.navigate", { url }); await done; }
        catch (error) { const index = loaded.indexOf(waiter!); if (index >= 0) loaded.splice(index, 1); waiter!.reject(error as Error); throw error; }
      },
      async evaluate<T>(expression: string) {
        const result = await send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
          "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        return result.result.value;
      },
      async setViewport(width, height, scale, mobile = false) {
        await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile });
        await send("Emulation.setTouchEmulationEnabled", { enabled: mobile });
      },
      async emulateFocus() { await send("Emulation.setFocusEmulationEnabled", { enabled: true }); },
      async addInitScript(source) { await send("Page.addScriptToEvaluateOnNewDocument", { source }); },
      async setEnvironment(timezoneId, locale) {
        await send("Emulation.setTimezoneOverride", { timezoneId });
        await send("Emulation.setLocaleOverride", { locale });
      },
      async throttleNetwork(urlPattern, latency, bytesPerSecond) {
        await send("Network.enable");
        await send("Network.emulateNetworkConditionsByRule", { offline: false, matchedNetworkConditions: [
          { urlPattern, latency, downloadThroughput: bytesPerSecond, uploadThroughput: bytesPerSecond },
        ] });
      },
      async screenshot() {
        const { data } = await send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
        return Buffer.from(data, "base64");
      },
      async close() {
        connection.onclose = null; connection.close();
        await stopBrowser(child, profile, true);
      },
      async closeWithStatus() {
        const exited = once(child, "exit", { signal: AbortSignal.timeout(options.protocolWaitMs ?? 10_000) });
        connection.send(JSON.stringify({ id: nextId++, method: "Browser.close" }));
        try { await exited; return child.exitCode; }
        finally { connection.onclose = null; connection.close(); await stopBrowser(child, profile, true); }
      },
    };
  } catch (error) {
    // Setup failed before the caller got a handle, so nobody else can clean up.
    if (socket) { socket.onclose = null; socket.close(); }
    await stopBrowser(child, profile, true);
    throw error;
  }
}
