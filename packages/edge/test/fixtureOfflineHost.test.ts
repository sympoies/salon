import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import type { BoardRecord } from "../src/board/record.ts";
import { openBoardService } from "../src/board/service.ts";
import { BoardStore } from "../src/board/store.ts";
import { loadConfig } from "../src/config.ts";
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

const BOARD_NOW = Date.parse("2030-01-10T00:00:00Z");
const RELAY_TOKEN = "cedar-relay-token-0123456789abcdef";
const INGRESS_TOKEN = "cedar-ingress-token-0123456789abcd";

function boardRow(machine: string, id: string): BoardRecord {
  return {
    machine,
    session_id: id,
    session_incarnation: `${id}-inc`,
    messaging_supported: true,
    repo_name: "example-repo",
    cwd: "~/workspace/example-repo",
    provider: "claude",
    agent_profile: null,
    title: `session-${id}`,
    title_state: null,
    turn_state: null,
    state: "live",
    runtime_status: "running",
    created_at: "2030-01-01T00:00:00Z",
    updated_at: new Date(BOARD_NOW - 3600_000).toISOString(),
    closed_at: null,
    close_reason: null,
    summary: null,
  } as BoardRecord;
}

async function readServiceBoard(testSwitch: string | undefined, grantMachines: readonly string[]) {
  const dir = mkdtempSync(join(tmpdir(), "fixture-offline-service-board-"));
  const accessDb = join(dir, "access.sqlite");
  const boardDb = join(dir, "board.sqlite");
  const access = new AccessStore(accessDb);
  access.claimSession({ principalId: "tess", machine: "cedar", sessionId: "cedar-live", incarnation: "cedar-live-inc" });
  access.claimSession({ principalId: "dana", machine: "birch", sessionId: "birch-live", incarnation: "birch-live-inc" });
  access.close();
  const store = new BoardStore(boardDb);
  store.applySnapshot("cedar", [boardRow("cedar", "cedar-live")], true, BOARD_NOW - 10_000);
  store.applySnapshot("birch", [boardRow("birch", "birch-live")], true, BOARD_NOW - 20_000);
  store.close();
  const env: Record<string, string> = {
    AGENT_CONSOLE_MACHINES: JSON.stringify([
      { name: "cedar", url: "http://127.0.0.1:1", token: "cedar-operator" },
      { name: "birch", url: "http://127.0.0.1:2", token: "birch-operator" },
    ]),
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([
      {
        id: "tess",
        token: "tess-token",
        machines: ["cedar", "birch"],
        permissions: [],
        boardServiceGrants: [{
          service_id: "reader",
          service_generation: "1",
          source_machines: ["cedar"],
          owners: ["tess", "dana"],
          machines: grantMachines,
        }],
      },
      { id: "dana", token: "dana-token", machines: ["birch"], permissions: [] },
    ]),
    AGENT_CONSOLE_COORDINATION_RELAYS: JSON.stringify([
      { machine: "cedar", token: RELAY_TOKEN, ingress_token: INGRESS_TOKEN },
    ]),
    AGENT_CONSOLE_STATE_DB: accessDb,
    AGENT_CONSOLE_BOARD_DB: boardDb,
    AGENT_CONSOLE_UI_DIR: "/nonexistent-ui",
    AGENT_CONSOLE_INSECURE_COOKIE: "1",
    AGENT_CONSOLE_EDGE_PORT: "0",
    ...(testSwitch === undefined ? {} : { AGENT_CONSOLE_TEST_OFFLINE_HOST: testSwitch }),
  };
  const edge = createEdgeServer(loadConfig(env), { board: { autoStart: false, now: () => BOARD_NOW } });
  const { base } = await listenOnLoopback(edge);
  try {
    const res = await fetch(`${base}/api/coordination/board/service/v1?source_service_id=reader&source_service_generation=1`, {
      headers: { authorization: `Bearer ${RELAY_TOKEN}` },
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  } finally {
    await closeServers(edge);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("with the test switch on, a complete service board grant returns the same response as with the switch off", async () => {
  const withoutSwitch = await readServiceBoard(undefined, ["cedar", "birch"]);
  const withSwitch = await readServiceBoard("tess", ["cedar", "birch"]);
  assert.equal(withoutSwitch.status, 200);
  assert.equal(withSwitch.status, 200);
  assert.equal(withSwitch.body.grant_complete, true);
  assert.deepEqual(withSwitch.body, withoutSwitch.body);
});

test("with the test switch on, a service board grant missing a real active machine reports grant_complete false", async () => {
  const partial = await readServiceBoard("tess", ["cedar"]);
  assert.equal(partial.status, 200);
  assert.equal(partial.body.grant_complete, false);
  assert.equal(partial.body.excluded_owner_count, 0);
});
