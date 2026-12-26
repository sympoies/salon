import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import { PRINCIPAL_PERMISSIONS, parsePrincipals, type PrincipalConfig } from "../src/config.ts";
import type { EdgeExtension } from "../src/extensions.ts";
import { createEdgeServer } from "../src/server.ts";
import { TestCredentialStore } from "../src/testCredentials.ts";
import { closeServers, listenOnLoopback, makeEdgeConfig } from "./support.ts";

// `observer` has the read-only global view; `plain` is an ordinary principal
// with the same machines and no grants. `tester-observer` and `tester-plain`
// are the same pair as managed (revocable) tester credentials, and
// `observer-full` and `plain-full` are the pair with every permission. Every
// write or control request from an observer must be refused exactly as one from
// its plain counterpart. Both daemons also list `extra` rows.
async function fixture(extra: { sessions?: object[]; history?: object[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "console-global-read-"));
  const path = join(dir, "access.sqlite");
  const access = new AccessStore(path);
  for (const machine of ["cedar", "maple"]) {
    access.claimSession({ principalId: "dana", machine, sessionId: "dana-session", incarnation: "dana-inc" });
    access.claimHistory("dana", machine, "dana-history", "codex", "dana-provider");
  }
  access.claimSession({ principalId: "observer", machine: "cedar", sessionId: "observer-session", incarnation: "observer-inc" });
  access.close();
  const requests: string[] = [];
  let daemonUpgrades = 0;
  const servers: Server[] = [];
  const machines = [];
  for (const name of ["cedar", "maple"]) {
    const sessions = [
      { id: "dana-session", session_incarnation: "dana-inc" },
      { id: "unowned-session", session_incarnation: "unknown-inc" },
      { id: "observer-session", session_incarnation: "observer-inc" },
      ...extra.sessions ?? [],
    ].map(session => ({ ...session, agent: "codex", status: "running" }));
    const daemon = createServer((req, res) => {
      requests.push(`${name} ${req.method} ${req.url}`);
      res.setHeader("content-type", "application/json");
      if (req.url === "/sessions") res.end(JSON.stringify({ ok: true, data: { sessions } }));
      else if (req.url === "/history/sessions") res.end(JSON.stringify({ ok: true, data: { sessions: extra.history ?? [] } }));
      else if (req.url?.startsWith("/history/sessions/dana-history/messages")) {
        res.end(JSON.stringify({ ok: true, data: { messages: [
          { id: "m1", role: "user", text: "fixture question" },
          { id: "m2", role: "notice", text: "fixture compaction summary", row_class: "compaction", compaction: { summary_truncated: false } },
          { id: "m3", role: "assistant", text: "fixture answer" },
        ] } }));
      } else res.end(JSON.stringify({ ok: true, data: {} }));
    });
    daemon.on("upgrade", (_req, socket) => { daemonUpgrades += 1; socket.destroy(); });
    servers.push(daemon);
    const { base } = await listenOnLoopback(daemon);
    machines.push({ name, url: base, token: `${name}-operator` });
  }
  const globalFlags = new Map<string, boolean>();
  const extension: EdgeExtension = {
    id: "global-probe",
    permissions: [],
    routes: [],
    decorateSessions(ctx) {
      globalFlags.set(ctx.principal.id, ctx.global);
      return undefined;
    },
  };
  const principals: PrincipalConfig[] = [
    { id: "root", token: "root-token", machines: [], permissions: [] },
    { id: "dana", token: "dana-token", machines: ["cedar", "maple"], permissions: [] },
    { id: "plain", token: "plain-token", machines: ["cedar"], permissions: [] },
    { id: "observer", token: "observer-token", machines: ["cedar"], permissions: [], globalRead: true },
    { id: "plain-full", token: "plain-full-token", machines: ["cedar"], permissions: PRINCIPAL_PERMISSIONS },
    { id: "observer-full", token: "observer-full-token", machines: ["cedar"], permissions: PRINCIPAL_PERMISSIONS, globalRead: true },
    { id: "tester-plain", token: "", managedCredential: true, machines: ["cedar"], permissions: [] },
    { id: "tester-observer", token: "", managedCredential: true, machines: ["cedar"], permissions: [], globalRead: true },
  ];
  const tokens: Record<string, string> = {
    plain: "plain-token", observer: "observer-token", "plain-full": "plain-full-token", "observer-full": "observer-full-token",
  };
  const credentials = new TestCredentialStore(path);
  try {
    for (const id of ["tester-plain", "tester-observer"]) credentials.issue(id, value => { tokens[id] = value; });
  } finally { credentials.close(); }
  const edge = createEdgeServer(makeEdgeConfig({
    openAccess: false, multiUser: true, accessDbPath: path, machines, principals,
  }), { extensions: [extension] });
  const { base, port } = await listenOnLoopback(edge);
  return { base, port, path, requests, globalFlags, tokens, upgrades: () => daemonUpgrades, cleanup: async () => {
    await closeServers(edge, ...servers);
    rmSync(dir, { recursive: true, force: true });
  } };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

function rawUpgrade(port: number, path: string, extraHeaders: string): Promise<string> {
  return new Promise((resolve) => {
    let response = "";
    let done = false;
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n" + extraHeaders + "\r\n");
    });
    const finish = () => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(response.split("\r\n")[0] ?? "");
    };
    socket.setTimeout(1_500);
    socket.on("data", (chunk) => { response += chunk.toString(); if (response.includes("\r\n")) finish(); });
    socket.on("timeout", finish);
    socket.on("close", finish);
    socket.on("error", finish);
  });
}

test("a globalRead principal lists every machine's sessions without claiming them; an ordinary principal is unchanged", async () => {
  const f = await fixture();
  try {
    for (const id of ["observer", "tester-observer"]) {
      const observer = await fetch(`${f.base}/api/sessions`, { headers: auth(f.tokens[id]!) });
      assert.equal(observer.status, 200, id);
      const data = (await observer.json()).data;
      assert.deepEqual(data.machines.map((m: any) => m.name).sort(), ["cedar", "maple"], id);
      assert.deepEqual(data.sessions.map((s: any) => `${s.machine}/${s.id}`).sort(), [
        "cedar/dana-session", "cedar/observer-session", "cedar/unowned-session",
        "maple/dana-session", "maple/observer-session", "maple/unowned-session",
      ], id);
      assert.equal(f.globalFlags.get(id), true, `${id}: extensions see the global view`);
    }
    for (const id of ["plain", "tester-plain"]) {
      const plain = (await (await fetch(`${f.base}/api/sessions`, { headers: auth(f.tokens[id]!) })).json()).data;
      assert.deepEqual(plain.sessions, [], id);
      assert.deepEqual(plain.machines.map((m: any) => m.name), ["cedar"], id);
      assert.equal(f.globalFlags.get(id), false, id);
    }
    const access = new AccessStore(f.path);
    try {
      assert.equal(access.sessionGrant("maple", "unowned-session"), undefined, "listing never claims a session");
      assert.equal(access.sessionGrant("cedar", "dana-session")?.principalId, "dana");
    } finally { access.close(); }
  } finally { await f.cleanup(); }
});

// One conversation the observer owns on both machines. The daemons report it
// after a restart, which a session list normally records for the owner.
const RESTARTED = {
  id: "restarted-session", session_incarnation: "restarted-inc-2", runtime_started_at: "2030-01-02T00:00:00Z",
  provider_resume: { provider: "codex", session_id: "restarted-provider" },
};
function seedRestarted(path: string) {
  const access = new AccessStore(path);
  try {
    for (const machine of ["cedar", "maple"]) {
      access.claimSession({ principalId: "observer", machine, sessionId: "restarted-session", incarnation: "restarted-inc-1",
        provider: "codex", providerSessionId: "restarted-provider", runtimeStartedAt: "2030-01-01T00:00:00Z" });
      access.claimProvider("observer", machine, "codex", "restarted-provider");
    }
  } finally { access.close(); }
}

test("a globalRead principal's session upkeep runs only on machines in its grant", async () => {
  const f = await fixture({ sessions: [RESTARTED] });
  try {
    seedRestarted(f.path);
    const list = await (await fetch(`${f.base}/api/sessions`, { headers: auth(f.tokens.observer!) })).json();
    const access = new AccessStore(f.path);
    try {
      assert.equal(access.sessionGrant("cedar", "restarted-session")?.incarnation, "restarted-inc-2", "the granted machine keeps its upkeep");
      assert.equal(access.sessionGrant("maple", "restarted-session")?.incarnation, "restarted-inc-1", "the ungranted machine is not touched");
    } finally { access.close(); }
    const readOnly = (machine: string) => list.data.sessions
      .filter((s: any) => s.machine === machine && s.id === "restarted-session").map((s: any) => s.read_only ?? false);
    assert.deepEqual(readOnly("cedar"), [false]);
    assert.deepEqual(readOnly("maple"), [true], "the session stays listed, marked like every row the edge refuses writes to");
  } finally { await f.cleanup(); }
});

test("a globalRead principal's history list claims entries only on machines in its grant", async () => {
  const f = await fixture({ history: [{ id: "restarted-history", provider: "codex", provider_session_id: "restarted-provider",
    cwd: "/fixture", created_at: "2030-01-01T00:00:00Z", updated_at: "2030-01-01T00:00:00Z" }] });
  try {
    seedRestarted(f.path);
    for (const machine of ["cedar", "maple"]) {
      const list = await (await fetch(`${f.base}/api/history/sessions?machine=${machine}`, { headers: auth(f.tokens.observer!) })).json();
      assert.deepEqual(list.data.sessions.map((s: any) => s.id), ["restarted-history"], `${machine}: the entry is listed`);
    }
    const access = new AccessStore(f.path);
    try {
      assert.equal(access.historyGrant("cedar", "restarted-history")?.principalId, "observer", "the granted machine keeps its upkeep");
      assert.equal(access.historyGrant("maple", "restarted-history"), undefined, "the ungranted machine is not touched");
    } finally { access.close(); }
  } finally { await f.cleanup(); }
});

test("a globalRead principal reads any session's conversation, including compaction summaries, without owner-only fields", async () => {
  const f = await fixture();
  try {
    for (const id of ["observer", "tester-observer"]) {
      for (const machine of ["cedar", "maple"]) {
        const route = `${f.base}/api/history/sessions/${machine}/dana-history/messages?direction=latest`;
        const before = f.requests.length;
        const read = await fetch(route, { headers: auth(f.tokens[id]!) });
        assert.equal(read.status, 200, `${id} ${route}`);
        const messages = (await read.json()).data.messages;
        assert.deepEqual(messages.map((m: any) => [m.id, m.text, m.row_class ?? null]), [
          ["m1", "fixture question", null],
          ["m2", "fixture compaction summary", "compaction"],
          ["m3", "fixture answer", null],
        ], `${id} ${route}`);
        assert.ok(!JSON.stringify(messages).includes("owner_"), "owner-only fields stay stripped");
        assert.ok(f.requests.slice(before).some(request => request.startsWith(`${machine} GET /history/sessions/dana-history/messages`)), route);
      }
    }
    for (const id of ["plain", "tester-plain"]) {
      const before = f.requests.length;
      const denied = await fetch(`${f.base}/api/history/sessions/cedar/dana-history/messages`, { headers: auth(f.tokens[id]!) });
      assert.equal(denied.status, 404, id);
      assert.ok(f.requests.slice(before).every(request => !request.includes("/history/")), "a denied read is never forwarded");
    }
  } finally { await f.cleanup(); }
});

test("a globalRead principal reads the info of a session it does not own, on any machine", async () => {
  const createdAt = "2030-01-01T00:00:00Z";
  const ref = (id: string) => ({ machine: "cedar", session_id: id, session_created_at: createdAt, session_incarnation: `${id}-inc` });
  const f = await fixture({ sessions: [{
    id: "child-session", session_incarnation: "child-inc", created_at: createdAt, role: "reviewer",
    lineage: { schema_version: "agent-session.session-lineage.v2", parent: ref("lead-session"), parent_revision: 1, opener: ref("dana-session"),
      starter: { kind: "session", via: "console" } },
  }] });
  try {
    const info = async (id: string, path: string) => {
      const response = await fetch(`${f.base}/api/sessions/${path}`, { headers: auth(f.tokens[id]!) });
      return { status: response.status, data: (await response.json() as any).data };
    };
    for (const machine of ["cedar", "maple"]) {
      const { status, data } = await info("observer", `${machine}/child-session/info?created_at=${createdAt}`);
      assert.equal(status, 200, machine);
      assert.equal(data.machine, machine);
      assert.equal(data.parent.session_id, "lead-session", machine);
      assert.equal(data.opener.session_id, "dana-session", machine);
      assert.deepEqual(data.badge_source, { kind: "role", role: "reviewer" }, machine);
      assert.equal((await info("observer", `${machine}/absent-session/info`)).status, 404, `${machine}: unknown session`);
      assert.equal((await info("observer", `${machine}/child-session/info?created_at=2030-01-02T00:00:00Z`)).status, 404,
        `${machine}: another creation of the same id`);
      assert.equal((await info("plain", `${machine}/child-session/info`)).status, 404, `${machine}: an ordinary principal`);
    }
    assert.equal((await info("tester-observer", "cedar/child-session/info")).status, 403, "a managed credential gains no route");
  } finally { await f.cleanup(); }
});

// Every write or control route that `isRootPrincipal` (or an ownership check
// root bypasses) guards today. Read routes of a single live session (glance,
// buffer, drafts, outbox) stay owner-only as well.
const WRITE_ROUTES: ReadonlyArray<{ method: string; path: string; body?: unknown }> = [
  { method: "POST", path: "/api/sessions/:m/dana-session/send", body: { text: "test prompt" } },
  { method: "GET", path: "/api/sessions/:m/dana-session/glance" },
  { method: "GET", path: "/api/sessions/:m/dana-session/buffer" },
  { method: "POST", path: "/api/sessions/:m/dana-session/attach-ticket" },
  { method: "GET", path: "/api/sessions/:m/dana-session/outbox" },
  { method: "PATCH", path: "/api/sessions/:m/dana-session/outbox", body: {} },
  { method: "GET", path: "/api/sessions/:m/dana-session/outbox/intent-1" },
  { method: "PUT", path: "/api/sessions/:m/dana-session/outbox/intent-1", body: {} },
  { method: "PATCH", path: "/api/sessions/:m/dana-session/outbox/intent-1", body: {} },
  { method: "GET", path: "/api/sessions/:m/dana-session/outbox-blockers?expected_session_incarnation=dana-inc" },
  { method: "POST", path: "/api/sessions/:m/dana-session/outbox-blockers/blocker-1", body: { expected_session_incarnation: "dana-inc", base_revision: 1 } },
  { method: "PUT", path: "/api/sessions/:m/dana-session/outbox-blockers/blocker-1", body: { expected_session_incarnation: "dana-inc", base_revision: 1 } },
  { method: "DELETE", path: "/api/sessions/:m/dana-session/outbox-blockers/blocker-1", body: { expected_session_incarnation: "dana-inc", base_revision: 1 } },
  { method: "POST", path: "/api/sessions/:m/dana-session/outbox-transfer", body: {} },
  { method: "GET", path: "/api/sessions/:m/dana-session/prompt/v2/receipts/request-1" },
  { method: "POST", path: "/api/sessions/:m/dana-session/prompt/v2", body: { text: "test prompt" } },
  { method: "POST", path: "/api/sessions/:m/dana-session/prompt", body: { text: "test prompt" } },
  { method: "GET", path: "/api/sessions/:m/dana-session/drafts" },
  { method: "GET", path: "/api/sessions/:m/dana-session/drafts/draft-1" },
  { method: "POST", path: "/api/sessions/:m/dana-session/drafts/draft-1/discard", body: {} },
  { method: "POST", path: "/api/sessions/:m/dana-session/resume", body: {} },
  { method: "POST", path: "/api/sessions/:m/dana-session/archive", body: {} },
  { method: "GET", path: "/api/sessions/:m/dana-session/maintenance" },
  { method: "POST", path: "/api/sessions/:m/dana-session/maintenance/actions", body: {} },
  { method: "GET", path: "/api/sessions/:m/dana-session/auto-resume" },
  { method: "PUT", path: "/api/sessions/:m/dana-session/auto-resume", body: {} },
  { method: "DELETE", path: "/api/sessions/:m/dana-session/auto-resume" },
  { method: "PUT", path: "/api/sessions/:m/dana-session/account", body: {} },
  { method: "POST", path: "/api/sessions/:m/dana-session/attachments", body: {} },
  { method: "POST", path: "/api/sessions/:m/dana-session/refresh", body: {} },
  { method: "POST", path: "/api/sessions/:m/dana-session/display-metadata", body: {} },
  { method: "PATCH", path: "/api/sessions/:m/dana-session", body: {} },
  { method: "DELETE", path: "/api/sessions/:m/dana-session" },
  { method: "POST", path: "/api/history/sessions/:m/dana-history/star", body: {} },
  { method: "POST", path: "/api/history/sessions/:m/dana-history/resume", body: {} },
  { method: "POST", path: "/api/sessions/:m", body: { agent: "codex" } },
  { method: "GET", path: "/api/shells/:m" },
  { method: "POST", path: "/api/shells/:m", body: {} },
  { method: "DELETE", path: "/api/shells/:m" },
  { method: "POST", path: "/api/shells/:m/shell-inc/attach-ticket", body: {} },
  { method: "PUT", path: "/api/machine-preferences/:m", body: { enabled: false, reason: "fixture denial check" } },
];

async function refusal(f: Awaited<ReturnType<typeof fixture>>, token: string, method: string, path: string, body?: unknown) {
  const before = f.requests.length;
  const response = await fetch(`${f.base}${path}`, {
    method,
    headers: { ...auth(token), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  await response.arrayBuffer();
  return { status: response.status, forwarded: f.requests.slice(before).filter(request => !request.endsWith(" GET /sessions")) };
}

const PAIRS = [["plain", "observer"], ["plain-full", "observer-full"], ["tester-plain", "tester-observer"]] as const;

test("a globalRead principal is refused every write or control route exactly as its plain counterpart", async () => {
  const f = await fixture();
  try {
    for (const [plainId, observerId] of PAIRS) {
      for (const machine of ["cedar", "maple"]) {
        for (const route of WRITE_ROUTES) {
          // Creating a session, using one's own shell or setting one's own
          // machine preference on a granted machine is an ordinary principal's
          // right, not a root power.
          if (machine === "cedar" && plainId !== "tester-plain" && /^\/api\/(sessions\/:m$|shells\/:m|machine-preferences)/.test(route.path)) continue;
          const path = route.path.replace(":m", machine);
          const label = `${observerId} ${route.method} ${path}`;
          const plain = await refusal(f, f.tokens[plainId]!, route.method, path, route.body);
          const observer = await refusal(f, f.tokens[observerId]!, route.method, path, route.body);
          assert.ok(plain.status >= 400, `${label}: the plain principal is refused (${plain.status})`);
          assert.equal(observer.status, plain.status, label);
          assert.deepEqual(observer.forwarded, [], `${label}: nothing is forwarded to the daemon`);
        }
      }
    }
  } finally { await f.cleanup(); }
});

test("a globalRead principal lists a foreign session but cannot write to it, open a terminal on it, or attach to it", async () => {
  const f = await fixture();
  try {
    for (const [plainId, observerId] of PAIRS) {
      const list = (await (await fetch(`${f.base}/api/sessions`, { headers: auth(f.tokens[observerId]!) })).json()).data;
      assert.ok(list.sessions.some((s: any) => s.machine === "cedar" && s.id === "dana-session"), `${observerId} lists the foreign session`);
      for (const [method, suffix, body] of [["POST", "send", { text: "test prompt" }], ["POST", "attach-ticket", undefined],
        ["POST", "prompt/v2", { text: "test prompt" }], ["POST", "archive", {}], ["DELETE", "", undefined]] as const) {
        const path = `/api/sessions/cedar/dana-session${suffix ? `/${suffix}` : ""}`;
        const plain = await refusal(f, f.tokens[plainId]!, method, path, body);
        const observer = await refusal(f, f.tokens[observerId]!, method, path, body);
        assert.ok(observer.status >= 400, `${observerId} ${method} ${path}`);
        assert.equal(observer.status, plain.status, `${observerId} ${method} ${path}`);
        assert.deepEqual(observer.forwarded, []);
      }
      const shellTicket = await refusal(f, f.tokens[observerId]!, "POST", "/api/shells/maple/shell-inc/attach-ticket", {});
      assert.ok(shellTicket.status >= 400, `${observerId} shell ticket on an ungranted machine`);
      assert.equal(shellTicket.status, (await refusal(f, f.tokens[plainId]!, "POST", "/api/shells/maple/shell-inc/attach-ticket", {})).status);
      for (const path of ["/api/sessions/cedar/dana-session/attach", "/api/sessions/maple/dana-session/attach", "/api/shells/maple/shell-inc/attach"]) {
        const before = f.upgrades();
        const headers = (id: string) => `Origin: http://tauri.localhost\r\nSec-WebSocket-Protocol: ac-token.${f.tokens[id]}\r\n`;
        const plain = await rawUpgrade(f.port, path, headers(plainId));
        const observer = await rawUpgrade(f.port, path, headers(observerId));
        assert.match(observer, /^HTTP\/1\.1 4\d\d/, `${observerId} ${path}`);
        assert.equal(observer, plain, `${observerId} ${path}`);
        assert.equal(f.upgrades(), before, `${path}: no attach reaches the daemon`);
      }
    }
  } finally { await f.cleanup(); }
});

test("globalRead config accepts only boolean values, works on managed testers, and is rejected on root", () => {
  const machines = [{ name: "cedar", url: "http://127.0.0.1:9", token: "cedar-operator" }];
  const parse = (principal: Record<string, unknown>) => parsePrincipals(JSON.stringify([
    { id: "dana", token: "dana-token", machines: ["cedar"], permissions: [] }, principal,
  ]), machines as never);
  assert.equal(parse({ id: "observer", token: "observer-token", machines: [], permissions: [], globalRead: true })[1]!.globalRead, true);
  assert.equal(parse({ id: "tester-observer", managedCredential: true, machines: [], permissions: [], globalRead: true })[1]!.globalRead, true);
  assert.equal(parse({ id: "plain", token: "plain-token", machines: [], permissions: [] })[1]!.globalRead, undefined);
  const plain = { id: "plain", token: "plain-token", machines: ["cedar"], permissions: [] };
  assert.deepEqual(parse({ ...plain, globalRead: false }), parse(plain), "false is the same as leaving the field out");
  for (const value of ["true", 1, null, {}]) {
    assert.throws(() => parse({ id: "observer", token: "observer-token", machines: [], permissions: [], globalRead: value }), /globalRead/, String(value));
  }
  assert.throws(() => parse({ id: "root", token: "root-token", machines: [], permissions: [], globalRead: true }), /globalRead/);
});

test("a globalRead principal's auth status says so, and its rows mark only the sessions it does not own with read_only", async () => {
  const f = await fixture();
  try {
    const status = async (token: string) => (await (await fetch(`${f.base}/api/auth/status`, { headers: auth(token) })).json()).principal;
    assert.equal((await status(f.tokens.observer!)).globalRead, true);
    assert.equal((await status(f.tokens["tester-observer"]!)).globalRead, true);
    assert.equal("globalRead" in (await status(f.tokens.plain!)), false, "an ordinary principal carries no globalRead field");
    assert.equal("globalRead" in (await status("dana-token")), false);
    assert.equal("globalRead" in (await status("root-token")), false, "root can write everywhere, so it is never shown as read-only");

    const rows = async (token: string) => (await (await fetch(`${f.base}/api/sessions`, { headers: auth(token) })).json()).data.sessions as any[];
    const observed = await rows(f.tokens.observer!);
    const readOnly = observed.filter(s => s.read_only === true).map(s => `${s.machine}/${s.id}`).sort();
    assert.deepEqual(readOnly, [
      "cedar/dana-session", "cedar/unowned-session", "maple/dana-session", "maple/observer-session", "maple/unowned-session",
    ], "every session except the observer's own is read-only");
    assert.equal(observed.find(s => s.machine === "cedar" && s.id === "observer-session")?.read_only, undefined);
    for (const row of await rows("dana-token")) assert.equal("read_only" in row, false, "an ordinary principal's rows are unmarked");
    for (const row of await rows("root-token")) assert.equal("read_only" in row, false, "root's rows are unmarked");
  } finally { await f.cleanup(); }
});

test("a write to a session the globalRead principal does not own is refused whatever the row or request claims", async () => {
  const f = await fixture();
  try {
    const forged = { text: "test prompt", read_only: false, globalRead: true, viewer: "owner" };
    for (const id of ["observer", "tester-observer"]) {
      const rows = (await (await fetch(`${f.base}/api/sessions`, { headers: auth(f.tokens[id]!) })).json()).data.sessions as any[];
      assert.equal(rows.find(s => s.machine === "cedar" && s.id === "dana-session")?.read_only, true);
      for (const [method, suffix, body] of [["POST", "send", forged], ["POST", "prompt/v2", forged], ["DELETE", "", undefined]] as const) {
        const path = `/api/sessions/cedar/dana-session${suffix ? `/${suffix}` : ""}?read_only=false&globalRead=true`;
        const result = await refusal(f, f.tokens[id]!, method, path, body);
        assert.ok(result.status >= 400, `${id} ${method} ${suffix}`);
        assert.deepEqual(result.forwarded, [], `${id} ${method} ${suffix}: nothing reaches the daemon`);
      }
    }
  } finally { await f.cleanup(); }
});
