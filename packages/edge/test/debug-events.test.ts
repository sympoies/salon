import { strict as assert } from "node:assert";
import { after } from "node:test";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpServer, request as createHttpRequest } from "node:http";
import { createEdgeServer } from "../src/server.ts";
import { DebugEventBuffer, redactDebugPath } from "../src/debugEvents.ts";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { cookieFrom, listenOnLoopback, makeEdgeConfig } from "./support.ts";

const uiDir = mkdtempSync(join(tmpdir(), "ac-debug-ui-"));
writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>ac</title>");

after(() => {
  rmSync(uiDir, { recursive: true, force: true });
});

test("only the layout revision conflict is recorded as neutral", () => {
  const buffer = new DebugEventBuffer();
  const envelope = { ok: false, error: { message: "layout revision conflict" } };
  const record = (route: string, status: number, errorEnvelope: unknown) => buffer.record({
    source: "edge", method: "PUT", route, status, ok: false, errorEnvelope,
  });
  assert.equal(record("/api/layout", 409, envelope).ok, true);
  assert.equal(record("/api/other", 409, envelope).ok, false);
  assert.equal(record("/api/layout", 500, envelope).ok, false);
  assert.equal(record("/api/layout", 409, { ok: false, error: { message: "other conflict" } }).ok, false);
});

test("redactDebugPath keeps route shape without sensitive path or query values", () => {
  assert.equal(
    redactDebugPath("/api/sessions/summit/hs-codex-1/attachments?filename=secret.png&token=abc"),
    "/api/sessions/:machine/:id/attachments",
  );
  assert.equal(redactDebugPath("/api/machines/mesa/workdirs?q=/private&limit=20"), "/api/machines/:machine/workdirs");
  assert.equal(redactDebugPath("/sessions/hs-codex-1/send"), "/sessions/:id/send");
});

test("debug endpoint returns redacted edge and daemon events correlated by request id", async () => {
  const daemon = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, data: { sessions: [] } }));
  });
  const { base: daemonBase } = await listenOnLoopback(daemon);
  const edge = createEdgeServer(makeEdgeConfig({
    clientToken: "client-secret",
    machines: [{ name: "build host@example", url: daemonBase, token: "machine-secret" }],
    uiDir,
    openAccess: false,
  }));
  const { base: edgeBase } = await listenOnLoopback(edge);

  try {
    const login = await fetch(`${edgeBase}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "client-secret" }),
    });
    const cookie = cookieFrom(login);
    const requestId = "acreq_test_debug";
    const sessions = await fetch(`${edgeBase}/api/sessions`, {
      headers: { cookie, "x-agent-console-request-id": requestId },
    });
    assert.equal(sessions.status, 200);

    const debugRes = await fetch(`${edgeBase}/api/debug/events`, { headers: { cookie } });
    assert.equal(debugRes.status, 200);
    const body = await debugRes.json();
    const events = body.data.events as Array<Record<string, unknown>>;
    assert.ok(events.some((event) => event.source === "edge" && event.route === "/api/sessions"));
    assert.ok(events.some((event) => event.source === "daemon" && event.route === "/sessions"));
    assert.ok(events.some((event) => event.request_id === requestId));
    assert.equal(JSON.stringify(body).includes("client-secret"), false);
    assert.equal(JSON.stringify(body).includes("machine-secret"), false);
    assert.equal(events.some((event) => event.route === "/api/debug/events"), false);
  } finally {
    edge.close();
    daemon.close();
  }
});

test("a failed response keeps its projected envelope and survives routine polling", async () => {
  const daemon = createHttpServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [] } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, data: {} }));
  });
  const { base: daemonBase } = await listenOnLoopback(daemon);
  const edge = createEdgeServer(makeEdgeConfig({
    clientToken: "client-secret",
    machines: [{ name: "maple", url: daemonBase, token: "machine-secret" }],
    uiDir,
    openAccess: false,
  }));
  const { base: edgeBase } = await listenOnLoopback(edge);

  try {
    const login = await fetch(`${edgeBase}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "client-secret" }),
    });
    const cookie = cookieFrom(login);

    // A rejected mutation with a coded error envelope: the transport stayed
    // healthy, so only the projected failure keeps it visible in the debug ring.
    const rejected = await fetch(`${edgeBase}/api/sessions/maple/s1/drafts/draft.v1/discard`, {
      method: "POST",
      headers: { cookie, origin: edgeBase, "content-type": "application/json" },
      body: JSON.stringify({ nonsense: true }),
    });
    assert.equal(rejected.status, 400);

    for (let i = 0; i < 1100; i += 1) {
      await fetch(`${edgeBase}/api/machines`, { headers: { cookie } });
    }

    const debugRes = await fetch(`${edgeBase}/api/debug/events`, { headers: { cookie } });
    const body = await debugRes.json();
    const events = body.data.events as Array<Record<string, unknown>>;
    assert.equal(typeof body.data.max_signal_events, "number");
    const failure = events.find((event) => event.route === "/api/sessions/:machine/:id/drafts/draft.v1/discard");
    assert.ok(failure, "the failed mutation was evicted by routine polling");
    assert.equal(failure?.ok, false);
    assert.equal(failure?.code, "invalid-draft-id");
    assert.equal(
      events.filter((event) => event.route === "/api/machines").length,
      body.data.max_events,
    );
    assert.deepEqual(events.map((event) => event.seq), [...events].sort((a, b) => Number(a.seq) - Number(b.seq)).map((event) => event.seq));
    assert.equal(JSON.stringify(body).includes("Invalid draft identifier."), false);
  } finally {
    edge.close();
    daemon.close();
  }
});

for (const { failure, expected } of [
  { failure: "refused connection", expected: "ECONNREFUSED" },
  { failure: "daemon timeout", expected: "timeout" },
]) {
  test(`an attachment upload that ends in a ${failure} is recorded as ${expected} without the machine address`, async (t) => {
    const logged = t.mock.method(console, "error", () => {});
    const attachmentUploadTimeoutMs = 60_000;
    // The same limit covers the session lookup, so it only expires once the upload has arrived.
    if (failure === "daemon timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
    const daemon = createHttpServer((req, res) => {
      if (req.url !== "/sessions") { // Leaves the upload unanswered.
        t.mock.timers.tick(attachmentUploadTimeoutMs);
        return;
      }
      if (failure === "refused connection") daemon.close();
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ ok: true, data: { sessions: [{ id: "s1", agent: "codex", status: "running" }] } }));
    });
    const { base: daemonBase, port } = await listenOnLoopback(daemon);
    const edge = createEdgeServer(makeEdgeConfig({
      machines: [{ name: "maple", url: daemonBase, token: "machine-secret" }],
      uiDir,
    }), { attachmentUploadTimeoutMs });
    const { base: edgeBase } = await listenOnLoopback(edge);

    try {
      const upload = await fetch(`${edgeBase}/api/sessions/maple/s1/attachments?filename=note.txt`, {
        method: "POST",
        headers: { origin: edgeBase, "content-type": "text/plain" },
        body: "hello",
        signal: AbortSignal.timeout(30_000),
      });
      assert.equal(upload.status, 500);
      assert.deepEqual(await upload.json(), { ok: false, error: { message: "internal error" } });
      assert.deepEqual(logged.mock.calls.map((call) => call.arguments), [["edge request error:", expected]]);

      const body = await (await fetch(`${edgeBase}/api/debug/events`)).json();
      const failed = (body.data.events as Array<Record<string, unknown>>).filter((event) => event.ok === false);
      assert.deepEqual(
        failed.map(({ source, route, status, machine, error }) => ({ source, route, status, machine, error })),
        [
          { source: "daemon", route: "/sessions/:id/attachments", status: null, machine: "maple", error: expected },
          { source: "edge", route: "/api/sessions/:machine/:id/attachments", status: 500, machine: "maple", error: expected },
        ],
      );
      assert.ok(failed.every((event) => typeof event.duration_ms === "number"));
      assert.doesNotMatch(JSON.stringify(body), new RegExp(`127\\.0\\.0\\.1|:${port}|http://`));
    } finally {
      edge.close();
      daemon.closeAllConnections();
      daemon.close();
    }
  });
}

for (const { failure, expected, status } of [
  { failure: "refused connection", expected: "ECONNREFUSED", status: 502 },
  { failure: "daemon timeout", expected: "timeout", status: 504 },
]) {
  test(`a gateway error for a ${failure} keeps ${status} and ${expected} in the edge event without the transport text`, async () => {
    const daemon = createHttpServer(() => {}); // Never answers.
    const { base: daemonBase, port } = await listenOnLoopback(daemon);
    if (failure === "refused connection") await new Promise<void>((resolve) => daemon.close(() => resolve()));
    const edge = createEdgeServer(makeEdgeConfig({
      machines: [{ name: "maple", url: daemonBase, token: "machine-secret" }],
      uiDir,
    }), { daemonTimeoutMs: 50 });
    const { base: edgeBase } = await listenOnLoopback(edge);
    try {
      assert.equal((await fetch(`${edgeBase}/api/sessions/maple/s1/glance`)).status, status);
      const body = await (await fetch(`${edgeBase}/api/debug/events`)).json();
      assert.deepEqual(
        body.data.events.map(({ source, status, error }: Record<string, unknown>) => ({ source, status, error })),
        [{ source: "daemon", status: null, error: expected }, { source: "edge", status, error: expected }],
      );
      assert.doesNotMatch(JSON.stringify(body), new RegExp(`127\\.0\\.0\\.1|:${port}|http://|fetch failed|operation was aborted`));
    } finally {
      edge.close();
      daemon.closeAllConnections();
      daemon.close();
    }
  });
}

test("an upload that the client cancels is recorded as aborted in both events", async () => {
  let uploadStarted = (): void => {};
  const started = new Promise<void>((resolve) => { uploadStarted = resolve; });
  const daemon = createHttpServer((req, res) => {
    if (req.url !== "/sessions") { req.once("data", uploadStarted); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, data: { sessions: [{ id: "s1", agent: "codex", status: "running" }] } }));
  });
  const { base: daemonBase } = await listenOnLoopback(daemon);
  const edge = createEdgeServer(makeEdgeConfig({
    machines: [{ name: "maple", url: daemonBase, token: "machine-secret" }],
    uiDir,
  }));
  const { base: edgeBase } = await listenOnLoopback(edge);
  try {
    const upload = createHttpRequest(`${edgeBase}/api/sessions/maple/s1/attachments?filename=note.txt`, {
      method: "POST", headers: { origin: edgeBase },
    });
    upload.on("error", () => {});
    upload.write("first chunk");
    await started;
    upload.destroy();
    let failed: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 100 && failed.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const body = await (await fetch(`${edgeBase}/api/debug/events`)).json();
      failed = body.data.events.filter((event: Record<string, unknown>) => event.ok === false);
    }
    assert.deepEqual(
      failed.map(({ source, error }) => ({ source, error })),
      [{ source: "daemon", error: "aborted" }, { source: "edge", error: "aborted" }],
    );
  } finally {
    edge.close();
    daemon.closeAllConnections();
    daemon.close();
  }
});

test("an edge failure that is not a transport failure is recorded with a fixed value", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const edge = createEdgeServer(makeEdgeConfig({
    machines: [{ name: "maple", url: "http://127.0.0.1:1", token: "machine-secret", fixtureOffline: true }],
    uiDir,
  }));
  const { base: edgeBase } = await listenOnLoopback(edge);
  try {
    assert.equal((await fetch(`${edgeBase}/api/sessions/maple/s1/glance`)).status, 500);
    const body = await (await fetch(`${edgeBase}/api/debug/events`)).json();
    assert.deepEqual(
      body.data.events.map(({ status, error }: Record<string, unknown>) => ({ status, error })),
      [{ status: 500, error: "internal" }],
    );
    assert.deepEqual(
      logged.mock.calls.map((call) => call.arguments),
      [["edge request error:", "offline (test fixture host is never contacted)"]],
      "the server log keeps the text of an error that is not a daemon transport failure",
    );
  } finally {
    edge.close();
  }
});

test("a reply queue refusal is recorded with the status of its response", async () => {
  const edge = createEdgeServer(makeEdgeConfig({
    machines: [{ name: "maple", url: "http://127.0.0.1:1", token: "machine-secret" }],
    uiDir,
  }));
  const { base: edgeBase } = await listenOnLoopback(edge);
  try {
    const refused = await fetch(`${edgeBase}/api/sessions/maple/s1/outbox`);
    assert.equal(refused.status, 503);
    const code = "outbox-durability-unavailable";
    assert.deepEqual(await refused.json(), { ok: false, error: { code, message: code } });
    const body = await (await fetch(`${edgeBase}/api/debug/events`)).json();
    assert.deepEqual(
      body.data.events.map(({ source, status, error }: Record<string, unknown>) => ({ source, status, error })),
      [{ source: "edge", status: 503, error: code }],
    );
  } finally {
    edge.close();
  }
});

test("a credential that ends during the request is recorded with the status of its response", async (t) => {
  // The edge also polls for ended credentials; without that poll only the request itself can notice.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const accessDbPath = join(uiDir, "ended-credential.sqlite");
  const credentials = new TestCredentialStore(accessDbPath);
  let token = "";
  credentials.issue("tester-fixture", (value) => { token = value; });
  const daemon = createHttpServer((_req, res) => {
    credentials.revoke("tester-fixture");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, data: { sessions: [] } }));
  });
  const { base: daemonBase } = await listenOnLoopback(daemon);
  const edge = createEdgeServer(makeEdgeConfig({
    machines: [{ name: "maple", url: daemonBase, token: "machine-secret" }],
    principals: [
      { id: "tester-fixture", token: "", managedCredential: true, machines: ["maple"], permissions: [] },
      { id: "owner", token: "owner-secret", machines: ["maple"], permissions: ["debug"] },
    ],
    multiUser: true,
    openAccess: false,
    accessDbPath,
    uiDir,
  }));
  let sentStatus = (): number => 0;
  edge.on("request", (req, res) => { if (req.url === "/api/sessions") sentStatus = () => res.statusCode; });
  const { base: edgeBase } = await listenOnLoopback(edge);
  try {
    // The edge answers 401, but it closes the connection of an ended credential before the answer leaves.
    await assert.rejects(fetch(`${edgeBase}/api/sessions`, { headers: { authorization: `Bearer ${token}` } }), /fetch failed/);
    const debug = await fetch(`${edgeBase}/api/debug/events`, { headers: { authorization: "Bearer owner-secret" } });
    const events = (await debug.json()).data.events as Array<Record<string, unknown>>;
    assert.equal(sentStatus(), 401);
    assert.deepEqual(
      events.filter((event) => event.source === "edge").map(({ status, error }) => ({ status, error })),
      [{ status: 401, error: "internal" }],
    );
  } finally {
    edge.close();
    daemon.close();
    credentials.close();
  }
});
