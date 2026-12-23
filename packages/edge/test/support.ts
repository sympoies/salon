import { strict as assert } from "node:assert";
import { createServer, type IncomingMessage, type ServerResponse, type Server as HttpServer } from "node:http";
import type { AddressInfo, Server as NetServer } from "node:net";
import type { EdgeConfig } from "../src/config.ts";

export interface JsonResult {
  readonly status: number;
  readonly body: unknown;
}

export function makeEdgeConfig(overrides: Partial<EdgeConfig> = {}): EdgeConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    clientToken: "",
    principals: [],
    multiUser: false,
    accessDbPath: null,
    openAccess: true,
    machines: [],
    speechProviders: [],
    uiDir: "/nonexistent-ui",
    secureCookie: false,
    maxAttachmentBytes: 1024 * 1024 * 1024,
    usage: null,
    codexReset: null,
    claudeReset: null,
    layout: null,
    ...overrides,
  };
}

export async function listenOnLoopback(server: NetServer): Promise<{ base: string; port: number }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, port };
}

// A session cleared `clears` times on one incarnation, then optionally restarted.
// Like the daemon, it keeps only the newest 16 links. Conversation 0 is `first`.
export function clearedSession({ provider, incarnation, first, clears, restartedAs }: {
  provider: string; incarnation: string; first: string; clears: number; restartedAs?: string;
}) {
  const conversation = (index: number) => index === 0 ? first : `${first}-cleared-${index}`;
  const last = conversation(clears);
  const links = Array.from({ length: clears }, (_, index) => ({
    kind: "clear", from_incarnation: incarnation, to_incarnation: incarnation,
    from_conversation: conversation(index), to_conversation: conversation(index + 1), at_epoch: index + 1,
  }));
  if (restartedAs) links.push({
    kind: "restart", from_incarnation: incarnation, to_incarnation: restartedAs,
    from_conversation: last, to_conversation: last, at_epoch: clears + 1,
  });
  return {
    session_incarnation: restartedAs ?? incarnation,
    provider_resume: { provider, session_id: last },
    provider_continuity: { schema_version: "agent-session.provider-continuity.v1", provider, links: links.slice(-16) },
  };
}

export function cookieFrom(res: Response): string {
  const setCookie = res.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0] ?? "";
  assert.ok(cookie, "response did not include a session cookie");
  return cookie;
}

export async function loginCookie(base: string, token = "client-secret"): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  assert.equal(res.status, 200);
  return cookieFrom(res);
}

export function jsonReader(handler: (url: URL) => JsonResult | null): HttpServer {
  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    // Fixture daemons predate the history change stream: edge keeps polling.
    if (/^\/history\/sessions\/[^/]+\/events\/v1$/.test(url.pathname)) {
      res.writeHead(422, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "history-change-unsupported" } }));
      return;
    }
    const result = handler(url);
    if (result) {
      res.writeHead(result.status, { "content-type": "application/json" });
      res.end(JSON.stringify(result.body));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
}

export function closeServers(...servers: NetServer[]): void {
  for (const server of servers) {
    server.close();
  }
}

// Wait for the handler to finish its response, even if the client disconnects first.
export function responseEnded(server: HttpServer, path: string): { settled: Promise<void>; cancelIfUnobserved: () => void } {
  let observed = false;
  let resolve!: () => void;
  const settled = new Promise<void>(done => { resolve = done; });
  function observe(req: IncomingMessage, res: ServerResponse) {
    if (req.url !== path) return;
    observed = true;
    server.removeListener("request", observe);
    const wrap = (next: typeof res.end): typeof res.end => function (...args: Parameters<typeof res.end>) {
      try { return Reflect.apply(next, res, args); }
      finally { resolve(); }
    } as typeof res.end;
    let end = wrap(res.end);
    Object.defineProperty(res, "end", {
      configurable: true,
      get: () => end,
      set(next: typeof res.end) { end = wrap(next); },
    });
  }
  server.prependListener("request", observe);
  return { settled, cancelIfUnobserved() {
    if (observed) return;
    server.removeListener("request", observe);
    resolve();
  } };
}

// Build the environment for a spawned test CLI: the parent environment minus
// every agent-console variable, then the test's own overrides. The config
// loader (../src/config.ts) and the spawned helper scripts read
// AGENT_CONSOLE_-prefixed names, so stripping the whole prefix keeps the
// spawned process independent of any ambient agent-console export, including
// names added later. Tests that spawn config-loading CLIs use this so an
// unrelated ambient configuration export cannot leak into the spawned process.
export function spawnChildEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("AGENT_CONSOLE_")) delete env[name];
  }
  return { ...env, ...overrides };
}
