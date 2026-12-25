import { strict as assert } from "node:assert";
import { test, before, after } from "node:test";
import { Agent, createServer, request } from "node:http";
import net from "node:net";
import { createEdgeServer } from "../src/server.ts";
import { MachineHealth } from "../src/machineHealth.ts";
import { listenOnLoopback, loginCookie, makeEdgeConfig } from "./support.ts";

// A fake daemon: records the upstream handshake and replies 101 WITHOUT a
// subprotocol (like agent-session serve, which never sees the client token). The
// edge must inject the echoed subprotocol for the device path.
let daemonReceived = "";
const daemon = net.createServer((sock) => {
  let buf = "";
  sock.on("data", (d) => {
    buf += d.toString();
    if (buf.includes("\r\n\r\n") && daemonReceived === "") {
      daemonReceived = buf;
      sock.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: testaccept=\r\n\r\n",
      );
    }
  });
  sock.on("error", () => {});
});

let server: ReturnType<typeof createEdgeServer>;
let edgePort = 0;
let daemonPort = 0;

before(async () => {
  daemonPort = (await listenOnLoopback(daemon)).port;
  const config = makeEdgeConfig({
    clientToken: "client-secret",
    machines: [{ name: "wsm", url: `http://127.0.0.1:${daemonPort}`, token: "machine-secret" }],
    uiDir: "/tmp",
    openAccess: false,
  });
  server = createEdgeServer(config);
  edgePort = (await listenOnLoopback(server)).port;
});
after(() => {
  server.close();
  daemon.close();
});

// Send a raw upgrade to the edge and return the full response head it writes back.
function upgrade(path: string, extraHeaders: string, port = edgePort, timeoutMs = 1500): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1", () => {
      s.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
          `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n` +
          extraHeaders +
          `\r\n`,
      );
    });
    let buf = "";
    let done = false;
    const fin = () => {
      if (done) return;
      done = true;
      s.destroy();
      resolve(buf);
    };
    s.setTimeout(timeoutMs);
    s.on("data", (d) => {
      buf += d.toString();
      if (buf.includes("\r\n\r\n")) fin();
    });
    s.on("timeout", fin);
    s.on("close", fin);
    s.on("error", fin);
  });
}

async function login(): Promise<string> {
  return loginCookie(`http://127.0.0.1:${edgePort}`);
}

test("device upgrade (subprotocol auth, foreign Origin) -> 101 with the subprotocol echoed", async () => {
  daemonReceived = "";
  const head = await upgrade(
    "/api/sessions/wsm/x/attach",
    "Origin: http://tauri.localhost\r\nSec-WebSocket-Protocol: ac-token.client-secret\r\n",
  );
  assert.match(head, /HTTP\/1\.1 101/); // Origin exemption + subprotocol auth both pass
  assert.match(head, /Sec-WebSocket-Protocol: ac-token\.client-secret/); // echoed for the WebView
  // the daemon received the machine bearer, never the client token subprotocol
  assert.match(daemonReceived, /Authorization: Bearer machine-secret/);
  assert.doesNotMatch(daemonReceived, /ac-token/);
});

test("device upgrade with base64url token subprotocol supports separator characters", async () => {
  const encoded = Buffer.from("client:secret", "utf8").toString("base64url");
  const colonTokenServer = createEdgeServer(makeEdgeConfig({
    clientToken: "client:secret",
    machines: [{ name: "wsm", url: `http://127.0.0.1:${daemonPort}`, token: "machine-secret" }],
    uiDir: "/tmp",
    openAccess: false,
  }));
  const { port } = await listenOnLoopback(colonTokenServer);
  try {
    daemonReceived = "";
    const head = await upgrade(
      "/api/sessions/wsm/x/attach",
      `Origin: http://tauri.localhost\r\nSec-WebSocket-Protocol: ac-token-b64.${encoded}\r\n`,
      port,
    );
    assert.match(head, /HTTP\/1\.1 101/);
    assert.match(head, new RegExp(`\\r\\nSec-WebSocket-Protocol: ac-token-b64\\.${encoded}\\r\\n`));
    assert.match(daemonReceived, /Authorization: Bearer machine-secret/);
    assert.doesNotMatch(daemonReceived, /client:secret/);
    assert.doesNotMatch(daemonReceived, /ac-token-b64/);
  } finally {
    colonTokenServer.close();
  }
});

test("browser upgrade (cookie) -> 101 with NO injected subprotocol (byte-transparent relay)", async () => {
  daemonReceived = "";
  const cookie = await login();
  const head = await upgrade("/api/sessions/wsm/x/attach", `Cookie: ${cookie}\r\n`);
  assert.match(head, /HTTP\/1\.1 101/);
  assert.doesNotMatch(head, /Sec-WebSocket-Protocol/); // browser path injects nothing
});

test("an attach to a machine whose attach breaker is open is refused before any upstream connect", async () => {
  const attachHealth = new MachineHealth();
  attachHealth.recordFailure("wsm", 3000); // an earlier attach connect stalled
  const gatedServer = createEdgeServer(makeEdgeConfig({
    clientToken: "client-secret",
    machines: [{ name: "wsm", url: `http://127.0.0.1:${daemonPort}`, token: "machine-secret" }],
    uiDir: "/tmp",
    openAccess: false,
  }), { attachHealth });
  const { port } = await listenOnLoopback(gatedServer);
  try {
    daemonReceived = "";
    const head = await upgrade(
      "/api/sessions/wsm/x/attach",
      "Origin: http://tauri.localhost\r\nSec-WebSocket-Protocol: ac-token.client-secret\r\n",
      port,
    );
    assert.match(head, /HTTP\/1\.1 503/);
    assert.equal(daemonReceived, "", "a refused attach must not reach the daemon");
  } finally {
    gatedServer.close();
  }
});

test("a stalled attach connect opens the server's attach breaker, so the next attach is refused at once", async () => {
  // An https machine whose port accepts and never answers: the TLS handshake
  // never completes, so the upstream connect stalls on loopback.
  let stalledConnections = 0;
  const stalled = net.createServer((sock) => {
    stalledConnections += 1;
    sock.on("error", () => {});
  });
  const stalledPort = (await listenOnLoopback(stalled)).port;
  const stalledServer = createEdgeServer(makeEdgeConfig({
    clientToken: "client-secret",
    machines: [{ name: "wsm", url: `https://127.0.0.1:${stalledPort}`, token: "machine-secret" }],
    uiDir: "/tmp",
    openAccess: false,
  }));
  const { port } = await listenOnLoopback(stalledServer);
  const headers = "Origin: http://tauri.localhost\r\nSec-WebSocket-Protocol: ac-token.client-secret\r\n";
  try {
    const started = Date.now();
    const first = await upgrade("/api/sessions/wsm/x/attach", headers, port, 8000);
    const firstAttachMs = Date.now() - started;
    assert.equal(first, "", "a stalled attach ends without a response head");
    assert.ok(firstAttachMs >= 2500 && firstAttachMs < 5000, `connect deadline took ${firstAttachMs} ms`);

    const second = await upgrade("/api/sessions/wsm/x/attach", headers, port);
    assert.match(second, /HTTP\/1\.1 503/);
    assert.equal(stalledConnections, 1, "the refused attach must not open a second upstream connection");
  } finally {
    stalledServer.close();
    stalled.close();
  }
});

for (const status of [401, 502]) test(`an attach the daemon refuses with ${status} does not leave its connection open to the daemon`, async () => {
  const daemonSaw: string[] = [];
  const answer = "daemon answered";
  const refusing = createServer((req, res) => {
    daemonSaw.push(req.url ?? "");
    res.writeHead(status, { "content-type": "text/plain", "content-length": answer.length });
    res.end(answer);
  });
  const { port: refusingPort } = await listenOnLoopback(refusing);
  const edge = createEdgeServer(makeEdgeConfig({
    clientToken: "client-secret",
    machines: [{ name: "wsm", url: `http://127.0.0.1:${refusingPort}`, token: "machine-secret" }],
    uiDir: "/tmp",
    openAccess: false,
  }));
  const { base, port } = await listenOnLoopback(edge);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const get = (path: string, headers: Record<string, string>) => new Promise<{ status?: number }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers, agent, timeout: 2000 }, (res) => {
      res.resume().once("end", () => resolve({ status: res.statusCode })).once("error", reject);
    });
    req.once("timeout", () => req.destroy(new Error("no response"))).once("error", reject).end();
  });
  try {
    const cookie = await loginCookie(base);
    const refused = await get("/api/sessions/wsm/x/attach", {
      cookie, connection: "Upgrade", upgrade: "websocket",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13",
    });
    assert.equal(refused.status, status, "the client still learns the daemon's status");
    const next = await get("/healthz", { cookie });
    assert.deepEqual(daemonSaw.filter((path) => path === "/healthz"), [], "the next request must not reach the daemon");
    assert.equal(next.status, 200);
  } finally {
    agent.destroy();
    edge.close();
    refusing.close();
  }
});

for (const answer of ["101 Switching Protocols", "401 Unauthorized"]) test(`bytes sent with an attach request wait for the daemon's answer (${answer})`, async () => {
  const accepted = answer.startsWith("101");
  let received = "";
  let beforeAnswer: string | undefined;
  const slow = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.on("data", (chunk) => { received += chunk.toString("latin1"); });
    // Answer late and record which client bytes have arrived by then.
    sock.once("data", () => setTimeout(() => {
      beforeAnswer = received.slice(received.indexOf("\r\n\r\n") + 4);
      sock.write(`HTTP/1.1 ${answer}\r\n${accepted ? "Upgrade: websocket\r\nConnection: Upgrade\r\n" : "Content-Length: 0\r\n"}\r\n`);
    }, 100));
  });
  const { port: slowPort } = await listenOnLoopback(slow);
  const edge = createEdgeServer(makeEdgeConfig({
    clientToken: "client-secret",
    machines: [{ name: "wsm", url: `http://127.0.0.1:${slowPort}`, token: "machine-secret" }],
    uiDir: "/tmp",
    openAccess: false,
  }));
  const { port } = await listenOnLoopback(edge);
  const client = net.connect(port, "127.0.0.1");
  let reply = "";
  client.on("error", () => {}).on("data", (chunk) => { reply += chunk.toString("latin1"); });
  const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
  const allArrived = async () => {
    for (let i = 0; i < 100 && !received.endsWith("first-second"); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  try {
    client.write(
      "GET /api/sessions/wsm/x/attach HTTP/1.1\r\nHost: edge\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n" +
      "Origin: http://tauri.localhost\r\nSec-WebSocket-Protocol: ac-token.client-secret\r\n\r\nfirst-",
    );
    if (accepted) {
      client.write("second");
      await allArrived();
    } else await closed;
    assert.equal(beforeAnswer, "", "the daemon must not get client bytes before it answers");
    assert.ok(reply.startsWith(`HTTP/1.1 ${answer}\r\n`));
    assert.equal(received.slice(received.indexOf("\r\n\r\n") + 4), accepted ? "first-second" : "");
  } finally {
    client.destroy();
    edge.close();
    slow.close();
  }
});
