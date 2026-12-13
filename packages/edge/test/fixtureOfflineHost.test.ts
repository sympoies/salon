import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { openBoardService } from "../src/board/service.ts";
import { daemonFetch, daemonFetchBytes } from "../src/upstream.ts";
import { createEdgeServer } from "../src/server.ts";
import { closeServers, listenOnLoopback } from "./support.ts";

const FIXTURE_HOST = "fixture-offline-host";
const OFFLINE_ERROR = "offline (cooling down after a failed probe)";

async function listMachines(testSwitch: string | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "fixture-offline-host-"));
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data: { sessions: [] } }));
  });
  const { base: daemonBase } = await listenOnLoopback(daemon);
  const env: Record<string, string> = {
    AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "cedar", url: daemonBase, token: "cedar-operator" }]),
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([
      { id: "tess", token: "tess-token", machines: ["cedar"], permissions: [] },
      { id: "dana", token: "dana-token", machines: ["cedar"], permissions: [] },
    ]),
    AGENT_CONSOLE_STATE_DB: join(dir, "access.sqlite"),
    AGENT_CONSOLE_UI_DIR: "/nonexistent-ui",
    AGENT_CONSOLE_INSECURE_COOKIE: "1",
    AGENT_CONSOLE_EDGE_PORT: "0",
    ...(testSwitch === undefined ? {} : { AGENT_CONSOLE_TEST_OFFLINE_HOST: testSwitch }),
  };
  const edge = createEdgeServer(loadConfig(env));
  const { base } = await listenOnLoopback(edge);
  const read = async (token: string) => {
    const res = await fetch(`${base}/api/sessions`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    return (await res.json()).data.machines as Array<{ name: string; ok: boolean; error?: string }>;
  };
  return { base, read, cleanup: async () => { await closeServers(edge, daemon); rmSync(dir, { recursive: true, force: true }); } };
}

test("the test switch adds one always-offline fixture host for the named principal only, through the real status path", async () => {
  const f = await listMachines("tess");
  try {
    const tess = await f.read("tess-token");
    assert.deepEqual(tess.map(machine => machine.name), ["cedar", FIXTURE_HOST]);
    assert.deepEqual(tess.find(machine => machine.name === FIXTURE_HOST), { name: FIXTURE_HOST, ok: false, error: OFFLINE_ERROR });
    assert.equal(tess.find(machine => machine.name === "cedar")?.ok, true, "the real host is untouched");
    assert.deepEqual((await f.read("dana-token")).map(machine => machine.name), ["cedar"], "other principals do not see it");
  } finally { await f.cleanup(); }
});

test("the fixture host is never contacted, including by the activity stream", async () => {
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    urls.push(String(input instanceof Request ? input.url : input));
    return realFetch(input, init);
  }) as typeof fetch;
  const f = await listMachines("tess");
  try {
    await f.read("tess-token");
    const control = new AbortController();
    const res = await fetch(`${f.base}/api/activity/events`, { headers: { authorization: "Bearer tess-token" }, signal: control.signal });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    let streamed = "";
    const stop = setTimeout(() => control.abort(), 2_500);
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; streamed += new TextDecoder().decode(value); } } catch { /* aborted */ }
    clearTimeout(stop);
    assert.ok(!streamed.includes(FIXTURE_HOST), "no activity frames are produced for the fixture host over several reconcile ticks");
    assert.ok(urls.some(url => url.endsWith("/activity/events") && !url.startsWith(f.base)), "the real host stream was opened");
    assert.deepEqual(urls.filter(url => url.startsWith("http://127.0.0.1:0")), [], "no request reaches the fixture host");
  } finally { globalThis.fetch = realFetch; await f.cleanup(); }
});

test("direct daemon requests to the fixture host are refused without a network call", async () => {
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = ((input: Parameters<typeof fetch>[0]) => { urls.push(String(input)); return Promise.reject(new Error("unexpected network call")); }) as typeof fetch;
  try {
    const fixture = loadConfig({
      AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "cedar", url: "http://127.0.0.1:1", token: "t" }]),
      AGENT_CONSOLE_PRINCIPALS: JSON.stringify([{ id: "tess", token: "tess-token", machines: ["cedar"], permissions: [] }]),
      AGENT_CONSOLE_STATE_DB: "/tmp/fixture-offline-host-direct.sqlite",
      AGENT_CONSOLE_TEST_OFFLINE_HOST: "tess",
    }).machines.find(machine => machine.name === FIXTURE_HOST)!;
    await assert.rejects(daemonFetch(fixture, "/sessions"), /offline/);
    await assert.rejects(daemonFetchBytes(fixture, "/x"), /offline/);
    assert.deepEqual(urls, []);
  } finally { globalThis.fetch = realFetch; }
});

test("the board aggregator never polls the fixture host", async () => {
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = ((input: Parameters<typeof fetch>[0]) => { urls.push(String(input)); return Promise.reject(new Error("unexpected network call")); }) as typeof fetch;
  const dir = mkdtempSync(join(tmpdir(), "fixture-offline-board-"));
  const config = loadConfig({
    AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "cedar", url: "http://127.0.0.1:1", token: "t" }]),
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([{ id: "tess", token: "tess-token", machines: ["cedar"], permissions: [] }]),
    AGENT_CONSOLE_STATE_DB: join(dir, "access.sqlite"),
    AGENT_CONSOLE_BOARD_DB: join(dir, "board.sqlite"),
    AGENT_CONSOLE_TEST_OFFLINE_HOST: "tess",
  });
  const board = openBoardService(config);
  try {
    assert.ok(board, "the board is enabled");
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.ok(urls.some(url => url.startsWith("http://127.0.0.1:1")), "the real host is polled");
    assert.deepEqual(urls.filter(url => url.startsWith("http://127.0.0.1:0")), []);
  } finally { await board?.close(); globalThis.fetch = realFetch; rmSync(dir, { recursive: true, force: true }); }
});

test("without the test switch there is no fixture host and no offline status", async () => {
  const f = await listMachines(undefined);
  try {
    const tess = await f.read("tess-token");
    assert.deepEqual(tess.map(machine => machine.name), ["cedar"]);
    assert.ok(tess.every(machine => machine.ok));
  } finally { await f.cleanup(); }
});

test("the test switch must name a configured non-root principal", () => {
  const base = { AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "cedar", url: "http://127.0.0.1:1", token: "t" }]),
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([{ id: "tess", token: "tess-token", machines: ["cedar"], permissions: [] }]),
    AGENT_CONSOLE_STATE_DB: "/tmp/fixture-offline-host-config.sqlite" };
  assert.throws(() => loadConfig({ ...base, AGENT_CONSOLE_TEST_OFFLINE_HOST: "nobody" }), /AGENT_CONSOLE_TEST_OFFLINE_HOST/);
  assert.throws(() => loadConfig({ AGENT_CONSOLE_TOKEN: "t", AGENT_CONSOLE_TEST_OFFLINE_HOST: "tess" }), /AGENT_CONSOLE_TEST_OFFLINE_HOST/);
});
