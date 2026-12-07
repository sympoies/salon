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
    titleSummarizer: null,
    ...overrides,
  };
}

export async function listenOnLoopback(server: NetServer): Promise<{ base: string; port: number }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, port };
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
    const result = handler(new URL(req.url ?? "/", "http://x"));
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

// The agent-console configuration variables that the config loader reads:
// the direct reads and positive-integer reads in loadConfig (../src/config.ts)
// plus the host-reader family it builds through ../src/hostReader.ts
// (AGENT_CONSOLE_<prefix>_URL/_TOKEN/_PATH for the USAGE, CODEX_RESET,
// CLAUDE_RESET and LAYOUT prefixes). Keep this list in sync with the loader.
const CONFIG_ENV_NAMES: readonly string[] = [
  "AGENT_CONSOLE_ATTESTED_CREATE",
  "AGENT_CONSOLE_ATTESTED_CREATE_CREDENTIALS",
  "AGENT_CONSOLE_ATTESTED_CREATE_GRANTS",
  "AGENT_CONSOLE_BOARD_DB",
  "AGENT_CONSOLE_BOARD_RETENTION",
  "AGENT_CONSOLE_CLAUDE_RESET_PATH",
  "AGENT_CONSOLE_CLAUDE_RESET_TOKEN",
  "AGENT_CONSOLE_CLAUDE_RESET_URL",
  "AGENT_CONSOLE_CODEX_RESET_PATH",
  "AGENT_CONSOLE_CODEX_RESET_TOKEN",
  "AGENT_CONSOLE_CODEX_RESET_URL",
  "AGENT_CONSOLE_CONSOLE_START_SERVICES",
  "AGENT_CONSOLE_COORDINATION_RELAYS",
  "AGENT_CONSOLE_CROSS_OWNER_MESSAGING",
  "AGENT_CONSOLE_CROSS_OWNER_SESSION_ACCESS",
  "AGENT_CONSOLE_EDGE_HOST",
  "AGENT_CONSOLE_EDGE_PORT",
  "AGENT_CONSOLE_INSECURE_COOKIE",
  "AGENT_CONSOLE_LAYOUT_TOKEN",
  "AGENT_CONSOLE_LAYOUT_URL",
  "AGENT_CONSOLE_MACHINES",
  "AGENT_CONSOLE_MAX_ATTACHMENT_BYTES",
  "AGENT_CONSOLE_NO_AUTH",
  "AGENT_CONSOLE_PAIRING_TTL_SECONDS",
  "AGENT_CONSOLE_PAIRING_TRUSTED_PROXY_PEERS",
  "AGENT_CONSOLE_PRINCIPALS",
  "AGENT_CONSOLE_REMOTE_IMAGE_ALLOW_LIST",
  "AGENT_CONSOLE_REMOTE_IMAGE_CACHE_BYTES",
  "AGENT_CONSOLE_REMOTE_IMAGE_CACHE_TTL_MS",
  "AGENT_CONSOLE_REMOTE_IMAGE_GLOBAL_CONCURRENCY",
  "AGENT_CONSOLE_REMOTE_IMAGE_MAX_BYTES",
  "AGENT_CONSOLE_REMOTE_IMAGE_PRINCIPAL_CONCURRENCY",
  "AGENT_CONSOLE_REMOTE_IMAGE_TIMEOUT_MS",
  "AGENT_CONSOLE_RESUME_MOVE",
  "AGENT_CONSOLE_SERVER_BUILD",
  "AGENT_CONSOLE_SERVER_VERSION",
  "AGENT_CONSOLE_SPEECH_PROVIDERS",
  "AGENT_CONSOLE_STATE_DB",
  "AGENT_CONSOLE_SUCCESSION_STOP",
  "AGENT_CONSOLE_SUCCESSION_STOP_DESTINATIONS",
  "AGENT_CONSOLE_SUCCESSION_STOP_ISSUER_TOKEN",
  "AGENT_CONSOLE_TITLE_SUMMARIZER",
  "AGENT_CONSOLE_TITLE_SUMMARIZER_TIMEOUT_MS",
  "AGENT_CONSOLE_TOKEN",
  "AGENT_CONSOLE_UI_DIR",
  "AGENT_CONSOLE_USAGE_PATH",
  "AGENT_CONSOLE_USAGE_TOKEN",
  "AGENT_CONSOLE_USAGE_URL",
];

// Build the environment for a spawned test CLI: the parent environment minus
// the agent-console configuration variables the config loader reads, then the
// test's own overrides. Tests that spawn config-loading CLIs use this so an
// unrelated ambient configuration export cannot leak into the spawned process.
export function spawnChildEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of CONFIG_ENV_NAMES) delete env[name];
  return { ...env, ...overrides };
}
