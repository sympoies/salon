import { strict as assert } from "node:assert";
import childProcess, { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { Duplex } from "node:stream";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, mock, test } from "node:test";
import { stopBrowser } from "../../packages/ui/test/support/browserProfile.ts";
import * as chrome from "../../packages/ui/test/support/browserPage.ts";

// The preview capture owns a headless Chrome and its profile directory. These
// tests use a stand-in executable and short-lived children, so no browser runs.
let directory = "";
let fake = "";
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (check: () => boolean, ms = 3000) => {
  for (const deadline = Date.now() + ms; Date.now() < deadline;) { if (check()) return true; await new Promise(resolve => setTimeout(resolve, 25)); }
  return check();
};

before(() => {
  directory = mkdtempSync(join(tmpdir(), "readme-chrome-test-"));
  fake = join(directory, "fake-chrome.mjs");
  // FAKE_MODE=hang stays alive without ever exposing a DevTools port; exit leaves at once.
  // late creates the port file empty and fills it in afterwards; incomplete never finishes it.
  writeFileSync(fake, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const profile = process.argv.find(argument => argument.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length) ?? "";
writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ pid: process.pid, profile, args: process.argv.slice(2) }));
if (process.env.FAKE_MODE === "exit") process.exit(3);
const portFile = profile + "/DevToolsActivePort";
const writePort = () => writeFileSync(portFile, process.env.FAKE_PORT + "\\n/devtools/browser/fake\\n");
if (process.env.FAKE_MODE === "devtools") writePort();
if (process.env.FAKE_MODE === "late") { writeFileSync(portFile, ""); setTimeout(writePort, 400); }
if (process.env.FAKE_MODE === "incomplete") writeFileSync(portFile, process.env.FAKE_CONTENT);
setTimeout(() => {}, 60_000);
`);
  chmodSync(fake, 0o755);
});
after(() => { rmSync(directory, { recursive: true, force: true }); });

async function launchFailure(mode: "hang" | "exit", portWaitMs: number) {
  Object.assign(process.env, { CHROME_BIN: fake, FAKE_MODE: mode, FAKE_RECORD: join(directory, `${mode}.json`) });
  // Read the process and its arguments from the spawn call: a slow stand-in can be stopped before it runs any code.
  const spawned = mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  try {
    const started = Date.now();
    const error = await chrome.launchPage({ portWaitMs }).then(() => undefined, (cause: unknown) => cause as Error);
    const elapsed = Date.now() - started;
    const { arguments: [, args], result } = spawned.mock.calls[0]!;
    const profile = args.find(argument => argument.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
    return { error, pid: result!.pid!, profile, args, elapsed };
  } finally {
    spawned.mock.restore();
    syncBuiltinESMExports();
  }
}

test("a launch that cannot reach the DevTools port reaps Chrome and removes its profile", async () => {
  const { error, pid, profile } = await launchFailure("hang", 400);
  assert.match(error?.message ?? "", /DevTools port/);
  assert.equal(await until(() => !alive(pid)), true, "the Chrome child is gone");
  assert.equal(existsSync(profile), false, "the generated profile directory is removed");
});

test("the launcher uses a noninteractive password store", async () => {
  const { args } = await launchFailure("hang", 400);
  assert.ok(args.includes("--password-store=basic"));
});

test("a Chrome that exits before exposing DevTools fails at once and leaves no profile", async () => {
  const { error, profile, elapsed } = await launchFailure("exit", 5000);
  assert.match(error?.message ?? "", /exited/);
  assert.ok(elapsed < 2500, `failed fast, not after the port wait (${elapsed} ms)`);
  assert.equal(existsSync(profile), false);
});

test("stopping a browser that has already exited finishes, and stopping twice is harmless", async () => {
  const profile = mkdtempSync(join(directory, "profile-"));
  mkdirSync(join(profile, "Default"));
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise(resolve => child.once("exit", resolve));
  const finished = (promise: Promise<void>) => Promise.race([promise.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2000))]);
  assert.equal(await finished(stopBrowser(child, profile)), true, "does not wait for an exit event that already happened");
  assert.equal(existsSync(profile), false);
  assert.equal(await finished(stopBrowser(child, profile)), true);
});

test("stopping a live browser kills and reaps it before removing the profile", async () => {
  const profile = mkdtempSync(join(directory, "profile-"));
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  await stopBrowser(child, profile);
  assert.equal(child.signalCode, "SIGKILL");
  assert.equal(alive(child.pid!), false);
  assert.equal(existsSync(profile), false);
});

test("profile cleanup retries after a late write during removal", async t => {
  const profile = mkdtempSync(join(directory, "profile-"));
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const remove = fs.rmSync;
  let lateWrite = false;
  const removal = t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
    if (path === profile && !lateWrite) {
      assert.equal(alive(child.pid!), false, "the browser is reaped before profile removal");
      lateWrite = true;
      // A writer creates a file after the directory has been scanned.
      writeFileSync(join(profile, "late"), "");
      fs.rmdirSync(profile);
    }
    return remove(path, options);
  });
  syncBuiltinESMExports();
  try {
    await stopBrowser(child, profile);
    assert.equal(lateWrite, true);
    assert.equal(existsSync(profile), false);
  } finally {
    removal.mock.restore();
    syncBuiltinESMExports();
  }
});

/** The smallest DevTools stand-in: one page target and a WebSocket that answers every command with an undefined result. */
async function startFakeDevTools(ignore = "", stall: "" | "body" | "upgrade" = ""): Promise<{ port: number; sockets: Set<Duplex>; close(): Promise<void> }> {
  const sockets = new Set<Duplex>();
  let port = 0;
  const server: Server = createServer((request, response) => {
    if (request.url === "/json/list") {
      response.setHeader("content-type", "application/json");
      if (stall === "body") { response.write("["); return; }
      response.end(JSON.stringify([{ type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/fake` }]));
    } else { response.statusCode = 404; response.end(); }
  });
  server.on("upgrade", (request, socket) => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    if (stall === "upgrade") return;
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("data", (chunk: Buffer) => {
      // Client frames are masked text frames shorter than 126 bytes in this test.
      if ((chunk[0]! & 0x0f) !== 1) return;
      const length = chunk[1]! & 0x7f, mask = chunk.subarray(2, 6);
      const text = Buffer.from(chunk.subarray(6, 6 + length).map((byte, index) => byte ^ mask[index % 4]!)).toString();
      const command = JSON.parse(text) as { id: number; method: string };
      if (command.method === ignore) return;
      const reply = Buffer.from(JSON.stringify({ id: command.id, result: { result: { type: "undefined" } } }));
      socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
  return { port, sockets, close: () => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }) };
}

test("a request made after the DevTools connection closed is rejected at once instead of waiting forever", async () => {
  const devtools = await startFakeDevTools();
  const record = join(directory, "devtools.json");
  Object.assign(process.env, { CHROME_BIN: fake, FAKE_MODE: "devtools", FAKE_RECORD: record, FAKE_PORT: String(devtools.port) });
  let page: chrome.Page | undefined;
  try {
    page = await chrome.launchPage({ portWaitMs: 3000 });
    assert.equal(await page.evaluate("1"), undefined, "the stand-in answers while the connection is open");
    for (const socket of devtools.sockets) socket.destroy();
    // Let the client observe the close, as the capture's retry loop does between attempts.
    await new Promise(resolve => setTimeout(resolve, 150));
    const outcome = await Promise.race([
      page.evaluate("2").then(() => "answered", (error: Error) => `rejected: ${error.message}`),
      new Promise<string>(resolve => setTimeout(() => resolve("still waiting after 2 s"), 2000)),
    ]);
    assert.match(outcome, /^rejected: .*closed/);
    const navigation = await Promise.race([
      page.navigate("http://127.0.0.1:1/").then(() => "answered", (error: Error) => `rejected: ${error.message}`),
      new Promise<string>(resolve => setTimeout(() => resolve("still waiting after 2 s"), 2000)),
    ]);
    assert.match(navigation, /^rejected: .*closed/);
  } finally {
    await page?.close(); await devtools.close();
  }
});

test("a DevTools port file that is still empty is read again until Chrome has written it", async () => {
  const devtools = await startFakeDevTools();
  const record = join(directory, "late.json");
  Object.assign(process.env, { CHROME_BIN: fake, FAKE_MODE: "late", FAKE_RECORD: record, FAKE_PORT: String(devtools.port) });
  let page: chrome.Page | undefined;
  try {
    const outcome = await chrome.launchPage().then(launched => { page = launched; return "connected"; }, (error: Error) => error.message);
    assert.equal(outcome, "connected");
    assert.equal(devtools.sockets.size, 1, "the page is connected to the port Chrome wrote");
  } finally { await page?.close(); await devtools.close(); }
});

for (const missing of ["port", "browser path"] as const) {
  test(`a DevTools port file that never gets its ${missing} fails within the port wait`, async () => {
    const devtools = await startFakeDevTools();
    Object.assign(process.env, { CHROME_BIN: fake, FAKE_MODE: "incomplete", FAKE_RECORD: join(directory, "incomplete.json"), FAKE_CONTENT: missing === "port" ? "" : `${devtools.port}\n` });
    try {
      const started = Date.now();
      await assert.rejects(chrome.launchPage({ portWaitMs: 400 }), { message: "Chrome did not expose a DevTools port" });
      assert.ok(Date.now() - started < 2500, "ended with the port wait");
    } finally { await devtools.close(); }
  });
}

test("a refused DevTools request names the address and the cause", async () => {
  const devtools = await startFakeDevTools();
  await devtools.close();
  Object.assign(process.env, { CHROME_BIN: fake, FAKE_MODE: "devtools", FAKE_RECORD: join(directory, "refused.json"), FAKE_PORT: String(devtools.port) });
  const message = await chrome.launchPage().then(() => "connected", (error: Error) => error.message);
  assert.equal(message, `DevTools target discovery failed at http://127.0.0.1:${devtools.port}/json/list: connect ECONNREFUSED 127.0.0.1:${devtools.port}`);
});

for (const method of ["Page.navigate", "Runtime.evaluate", "Page.loadEventFired"]) {
  test(`a stalled ${method} fails within the protocol deadline`, async () => {
    const devtools = await startFakeDevTools(method);
    const record = join(directory, "stalled.json");
    Object.assign(process.env, { CHROME_BIN: fake, FAKE_MODE: "devtools", FAKE_RECORD: record, FAKE_PORT: String(devtools.port) });
    let page: chrome.Page | undefined;
    try {
      // The page reads the limit on every call, so only the stalled call gets the short one.
      const options = { portWaitMs: 3000, protocolWaitMs: 10_000 };
      page = await chrome.launchPage(options);
      options.protocolWaitMs = 150;
      const operation = method === "Runtime.evaluate" ? page.evaluate("1") : page.navigate("http://example.test/");
      const waiting = new Promise<string>(resolve => { setTimeout(() => resolve("still waiting after 5 s"), 5000).unref(); });
      await assert.rejects(Promise.race([operation, waiting]), /timed out/);
    } finally { await page?.close(); await devtools.close(); }
  });
}

for (const stall of ["body", "upgrade"] as const) {
  test(`a stalled DevTools ${stall} is bounded and reaps Chrome`, async () => {
    const devtools = await startFakeDevTools("", stall);
    const record = join(directory, `startup-${stall}.json`);
    Object.assign(process.env, { CHROME_BIN: fake, FAKE_MODE: "devtools", FAKE_RECORD: record, FAKE_PORT: String(devtools.port) });
    try {
      const started = Date.now();
      await assert.rejects(chrome.launchPage({ portWaitMs: 3000, protocolWaitMs: 150 }), /timed out/);
      assert.ok(Date.now() - started < 2000, "startup fails promptly");
      const { pid, profile } = JSON.parse(readFileSync(record, "utf8")) as { pid: number; profile: string };
      assert.equal(alive(pid), false);
      assert.equal(existsSync(profile), false);
    } finally { await devtools.close(); }
  });
}
