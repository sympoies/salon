import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createEdgeServer } from "../src/server.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

// #1300: while a configured machine is offline, a polled read route must end
// with a gateway error that says the machine cannot be reached, and the server
// log must name the machine and the route once per outage instead of repeating
// the bare abort line on every poll.
//
// The unreachable-machine log state lives per process, so every test here uses
// its own machine name to keep one test's episode from muting another's.

const GATEWAY_ERROR = { ok: false, error: { code: "machine-unreachable", message: "the machine cannot be reached" } };

interface SilentDaemon {
  readonly base: string;
  /** null leaves the daemon silent: it accepts the connection and never answers. */
  answer(handler: ((req: IncomingMessage, res: ServerResponse) => void) | null): void;
  close(): Promise<void>;
}

async function startEdgeWithDaemon(machineName: string, daemonTimeoutMs: number): Promise<{
  readonly base: string;
  readonly daemon: SilentDaemon;
  close(): Promise<void>;
}> {
  let handler: ((req: IncomingMessage, res: ServerResponse) => void) | null = null;
  const daemonServer = createServer((req, res) => { handler?.(req, res); });
  const { base: daemonBase } = await listenOnLoopback(daemonServer);
  const edge = createEdgeServer(makeEdgeConfig({
    openAccess: true,
    machines: [{ name: machineName, url: daemonBase, token: "machine-secret" }],
  }), { daemonTimeoutMs });
  const { base } = await listenOnLoopback(edge);
  const daemon: SilentDaemon = {
    base: daemonBase,
    answer(next) { handler = next; },
    async close() {
      for (const server of [edge, daemonServer]) {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    },
  };
  return { base, daemon, close: () => daemon.close() };
}

const accountsReply = (_req: IncomingMessage, res: ServerResponse): void => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, data: { accounts: [] } }));
};

function captureConsoleErrors(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    lines.push(args.map(arg => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" "));
  });
  return lines;
}

test("the accounts route answers a silent daemon with a gateway error, not an internal error", async (t) => {
  const logged = captureConsoleErrors(t);
  const edge = await startEdgeWithDaemon("maple", 150);
  try {
    const res = await fetch(`${edge.base}/api/machines/maple/codex/accounts`);
    assert.equal(res.status, 504,
      `expected a gateway error for the unreachable machine; the route answered ${res.status} and logged ${JSON.stringify(logged)}`);
    assert.deepEqual(await res.json(), GATEWAY_ERROR);
    assert.equal(logged.length, 1, "the outage is logged once");
    assert.match(logged[0] ?? "", /maple/, "the log names the machine");
    assert.match(logged[0] ?? "", /\/codex\/accounts/, "the log names the route");
    assert.doesNotMatch(logged[0] ?? "", /edge request error/, "the bare anonymous abort line is gone");
  } finally {
    await edge.close();
  }
});

test("a machine that stays offline is logged once and logged again only after it answers", async (t) => {
  const logged = captureConsoleErrors(t);
  const edge = await startEdgeWithDaemon("larch", 150);
  try {
    for (let poll = 0; poll < 3; poll += 1) {
      const res = await fetch(`${edge.base}/api/machines/larch/codex/accounts`);
      assert.equal(res.status, 504, `poll ${poll + 1} must be a gateway error`);
      await res.json();
    }
    assert.equal(logged.length, 1, "the repeated polls while the machine stays offline do not repeat the line");
    edge.daemon.answer(accountsReply);
    const recovered = await fetch(`${edge.base}/api/machines/larch/codex/accounts`);
    assert.equal(recovered.status, 200);
    await recovered.json();
    edge.daemon.answer(null);
    const away = await fetch(`${edge.base}/api/machines/larch/codex/accounts`);
    assert.equal(away.status, 504);
    await away.json();
    assert.equal(logged.length, 2, "an outage after a recovery is a new episode and logs again");
  } finally {
    await edge.close();
  }
});

test("the outage log carries the redacted route and no query values or transport text", async (t) => {
  // A loopback port that was bound once and closed again refuses at once.
  const closed = createServer();
  await listenOnLoopback(closed);
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>(resolve => closed.close(() => resolve()));
  const logged = captureConsoleErrors(t);
  // Each call needs its own machine: the outage log fires once per machine.
  const edge = createEdgeServer(makeEdgeConfig({
    openAccess: true,
    machines: [
      { name: "cedar", url: `http://127.0.0.1:${port}`, token: "machine-secret" },
      { name: "dogwood", url: `http://127.0.0.1:${port}`, token: "machine-secret" },
    ],
  }));
  const { base } = await listenOnLoopback(edge);
  try {
    const search = await fetch(`${base}/api/history/sessions?machine=cedar&q=synthetic-search-text-42`);
    assert.equal(search.status, 502);
    await search.json();
    const repo = await fetch(`${base}/api/machines/dogwood/repo-url?cwd=/synthetic/local/path-42`);
    assert.equal(repo.status, 502);
    await repo.json();
    assert.equal(logged.length, 2, "each machine's first failure logs once");
    const [cedar, dogwood] = logged;
    assert.match(cedar ?? "", /cedar/, "the log names the machine");
    assert.match(cedar ?? "", /\/history\/sessions/, "the log names the route path");
    assert.doesNotMatch(cedar ?? "", /synthetic-search-text-42/, "the search text stays out of the log");
    assert.doesNotMatch(cedar ?? "", /\?/, "the log carries no query string");
    assert.match(cedar ?? "", /"error":"ECONNREFUSED"/, "the log carries the short failure code");
    assert.doesNotMatch(cedar ?? "", /ECONNREFUSED 127/, "the raw transport text stays out of the log");
    assert.match(dogwood ?? "", /dogwood/, "the log names the machine");
    assert.match(dogwood ?? "", /\/repos\/remote-url/, "the log names the route path");
    assert.doesNotMatch(dogwood ?? "", /synthetic\/local\/path-42/, "the local path stays out of the log");
    assert.doesNotMatch(dogwood ?? "", /\?/, "the log carries no query string");
    assert.match(dogwood ?? "", /"error":"ECONNREFUSED"/, "the log carries the short failure code");
    assert.doesNotMatch(dogwood ?? "", /ECONNREFUSED 127/, "the raw transport text stays out of the log");
  } finally {
    edge.closeAllConnections();
    await new Promise<void>(resolve => edge.close(() => resolve()));
  }
});

// The outage log belongs where the request ends with the gateway error, not
// where the failure is typed: a route that swallows a daemon failure on its
// own short deadline must not name an online machine.
test("a slow saved-draft board refresh misses its deadline and logs no outage", async (t) => {
  const logged = captureConsoleErrors(t);
  const edge = await startEdgeWithDaemon("ash", 1500);
  edge.daemon.answer((req, res) => {
    const path = new URL(req.url ?? "/", "http://daemon").pathname;
    if (path === "/sessions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, data: { sessions: [{ id: "session-1", created_at: "2026-01-01T00:00:00Z", agent: "codex" }] } }));
      return;
    }
    if (path === "/board/v1") {
      // The board answers later than the 750 ms refresh deadline: the session
      // list still answers and the refresh swallows the deadline failure.
      res.on("error", () => {});
      const timer = setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: {} }));
      }, 1200);
      timer.unref();
    }
  });
  try {
    const res = await fetch(`${edge.base}/api/sessions`);
    assert.equal(res.status, 200, "the session list answers while the board is slow");
    const body = await res.json() as { ok?: boolean };
    assert.equal(body.ok, true);
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(logged.length, 0,
      "a swallowed board-refresh deadline must not name an online machine as unreachable");
  } finally {
    await edge.close();
  }
});

test("a history page that runs out of the shared budget logs no outage", async (t) => {
  const logged = captureConsoleErrors(t);
  const edge = await startEdgeWithDaemon("elm", 1500);
  // The paging budget is a wall-clock window. Moving Date.now forward once the
  // first page has been served spends the budget the way a slow daemon would,
  // so the test does not have to wait out the window itself.
  const realNow = Date.now.bind(Date);
  let budgetSpent = 0;
  t.mock.method(Date, "now", () => realNow() + budgetSpent);
  edge.daemon.answer((req, res) => {
    const url = new URL(req.url ?? "/", "http://daemon");
    if (url.searchParams.get("direction") !== "older") {
      budgetSpent = 24_000;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        data: {
          messages: [{ id: "message-1", role: "user", text: "synthetic hello" }],
          older_cursor: "cursor-2",
        },
      }));
      return;
    }
    // The supplemental page arrives after the remaining budget: it cannot
    // answer in time and the route returns the accepted window.
    res.on("error", () => {});
    const timer = setTimeout(() => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, data: { messages: [] } }));
    }, 2000);
    timer.unref();
  });
  try {
    const res = await fetch(`${edge.base}/api/history/sessions/elm/history-1/messages?direction=latest`);
    assert.equal(res.status, 200, "the accepted window answers when a supplemental page runs out of budget");
    const body = await res.json() as { ok?: boolean; data?: { messages?: unknown[] } };
    assert.equal(body.ok, true);
    assert.equal(body.data?.messages?.length, 1, "the first page's messages are kept");
    assert.equal(logged.length, 0,
      "a swallowed supplemental-page deadline must not name an online machine as unreachable");
  } finally {
    await edge.close();
  }
});

test("a refused connection is a 502 gateway error on every unguarded read route", async () => {
  // A loopback port that was bound once and closed again refuses at once.
  const closed = createServer();
  await listenOnLoopback(closed);
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>(resolve => closed.close(() => resolve()));
  const edge = createEdgeServer(makeEdgeConfig({
    openAccess: true,
    machines: [{ name: "beech", url: `http://127.0.0.1:${port}`, token: "machine-secret" }],
  }));
  const { base } = await listenOnLoopback(edge);
  try {
    for (const path of ["/api/machines/beech/codex/accounts", "/api/machines/beech/workdirs"]) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 502, `${path} must answer a refused connection with a gateway error`);
      assert.deepEqual(await res.json(), GATEWAY_ERROR);
    }
  } finally {
    edge.closeAllConnections();
    await new Promise<void>(resolve => edge.close(() => resolve()));
  }
});
