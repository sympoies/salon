import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { CAPABILITIES, CHART_IMAGE_ID, MACHINE, RELEASE_OUTPUT, SESSIONS, daemonSession, historySession } from "./fixture.ts";

/** A stand-in for the agent-session daemon that serves only the synthetic scenario. */
export interface FakeDaemon {
  readonly url: string;
  readonly unhandled: string[];
  close(): Promise<void>;
}

export async function startFakeDaemon(chart: Buffer): Promise<FakeDaemon> {
  const unhandled: string[] = [];
  const json = (res: import("node:http").ServerResponse, data: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ schema_version: "cli.agent-session.serve.v1", ok: status < 400, data }));
  };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://daemon");
    const path = url.pathname;
    if (req.method === "GET" && path === "/sessions") return json(res, { machine: MACHINE, capabilities: CAPABILITIES, sessions: SESSIONS.map(daemonSession) });
    if (req.method === "GET" && path === "/history/sessions") {
      const wanted = url.searchParams.get("q");
      const sessions = SESSIONS.filter(session => !wanted || `thread-${session.id}` === wanted).map(historySession);
      return json(res, { machine: MACHINE, sessions, next_cursor: null, truncated: false });
    }
    const messages = /^\/history\/sessions\/([^/]+)\/messages$/.exec(path);
    if (req.method === "GET" && messages) {
      const session = SESSIONS.find(candidate => candidate.history === decodeURIComponent(messages[1]!));
      return session ? json(res, { machine: MACHINE, messages: session.messages, next_cursor: null, older_cursor: null }) : json(res, {}, 404);
    }
    const image = /^\/history\/sessions\/([^/]+)\/images\/([^/]+)$/.exec(path);
    if (req.method === "GET" && image && decodeURIComponent(image[2]!) === CHART_IMAGE_ID) {
      res.writeHead(200, { "content-type": "image/png", "content-length": chart.byteLength, "content-disposition": "inline; filename=\"broker-connections.png\"" });
      return void res.end(chart);
    }
    unhandled.push(`${req.method} ${req.url}`);
    json(res, { code: "not-found" }, 404);
  });
  // Reply to the release tile's WebSocket upgrade with one unmasked binary frame.
  let terminal: import("node:stream").Duplex | undefined;
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (req.url !== "/sessions/fl-rel/attach" || !key) return socket.destroy();
    terminal = socket;
    const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const output = Buffer.from(RELEASE_OUTPUT);
    const header = Buffer.from([0x82, 126, 0, 0]);
    header.writeUInt16BE(output.length, 2);
    socket.write(Buffer.concat([header, output]));
    socket.resume();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`, unhandled,
    close: () => new Promise<void>(resolve => { terminal?.destroy(); server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
