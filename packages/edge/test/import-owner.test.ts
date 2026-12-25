import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { AccessStore } from "../src/accessStore.ts";
import { MachinePreferencesStore } from "../src/machinePreferences.ts";
import { createEdgeServer } from "../src/server.ts";
import { claimSessionOwner, cleanupDeletedOwnership, importErrorMessage, importOwner, importProviderOwner, parseImportArgs, repairUnownedSession, revokeSessionOwner } from "../scripts/import-owner.ts";
import { closeServers, listenOnLoopback, makeEdgeConfig, spawnChildEnv } from "./support.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "agent-console-import-owner-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

test("scoped repair flags require one exact value per identity and support check mode", () => {
  const flags = [
    "--principal", "tess", "--machine", "summit",
    "--repair-session", "session-1", "--expected-old-incarnation", "old",
    "--expected-current-incarnation", "new",
  ];
  assert.deepEqual(parseImportArgs(["--principal", "tess"]), { principalId: "tess" });
  assert.deepEqual(parseImportArgs(flags), {
    principalId: "tess",
    repair: {
      machine: "summit", sessionId: "session-1",
      expectedOldIncarnation: "old", expectedCurrentIncarnation: "new", checkOnly: false,
    },
  });
  assert.equal(parseImportArgs([...flags, "--check"]).repair?.checkOnly, true);
  const conversation = ["--expected-current-provider-session-id", "thread-2"];
  assert.doesNotThrow(() => parseImportArgs([...flags, ...conversation]));
  assert.equal(parseImportArgs([...flags, ...conversation]).repair?.expectedCurrentProviderSessionId, "thread-2");
  for (const invalid of [
    [...flags, ...conversation, ...conversation], [...flags, conversation[0]!],
    ["--principal", "tess", ...conversation],
    ["--principal", "tess", "--machine", "summit", "--claim-session", "session-1", "--expected-incarnation", "new", ...conversation],
  ]) assert.throws(() => parseImportArgs(invalid), /exact scoped repair arguments are required/);
  for (const invalid of [
    flags.slice(0, -2), [...flags, "--principal", "dana"],
    [...flags, "--check", "--check"], [...flags, "--unknown", "value"],
    ["--principal", "tess", "--check"],
  ]) assert.throws(() => parseImportArgs(invalid), /exact scoped repair arguments are required/);
  const invalidCli = spawnSync(process.execPath, [
    new URL("../scripts/import-owner.ts", import.meta.url).pathname,
    "--principal", "tess", "--check",
  ], { encoding: "utf8", env: spawnChildEnv() });
  assert.equal(invalidCli.status, 2);
  assert.deepEqual(JSON.parse(invalidCli.stderr), {
    ok: false, error: "exact scoped repair arguments are required",
  });
});

test("importOwner validates and idempotently assigns exact live and history identities", async () => {
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [{
        id: "existing-1",
        session_incarnation: "existing-inc-1",
        provider_resume: { provider: "codex", session_id: "provider-1" },
      }] } }));
      return;
    }
    if (req.url === "/history/sessions?limit=100") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [{
        id: "history-1",
        provider: "codex",
        provider_session_id: "provider-1",
      }] } }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });
  const address = await listenOnLoopback(daemon);
  const statePath = join(tempRoot, "import.sqlite");
  const config = makeEdgeConfig({
    openAccess: false,
    multiUser: true,
    accessDbPath: statePath,
    machines: [{ name: "summit", url: address.base, token: "upstream" }],
    principals: [{ id: "tess", token: "client", machines: ["summit"], permissions: [] }],
  });
  try {
    const first = await importOwner(config, "tess");
    const second = await importOwner(config, "tess");
    assert.deepEqual(first, { principals: 1, machines: 1, liveSessions: 1, historySessions: 1 });
    assert.deepEqual(second, first);
    const store = new AccessStore(statePath);
    assert.equal(store.ownsSession("tess", "summit", "existing-1", "existing-inc-1"), true);
    assert.equal(store.ownsHistory("tess", "summit", "history-1"), true);
    store.close();
  } finally {
    closeServers(daemon);
  }
});

test("importOwner validates every history page before granting any ownership", async () => {
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [{
        id: "live-before-invalid-page",
        session_incarnation: "live-incarnation",
        provider_resume: { provider: "codex", session_id: "live-provider" },
      }] } }));
      return;
    }
    if (req.url === "/history/sessions?limit=100") {
      res.end(JSON.stringify({ ok: true, data: {
        sessions: [{
          id: "history-before-invalid-page",
          provider: "codex",
          provider_session_id: "history-provider",
        }],
        next_cursor: "next-page",
      } }));
      return;
    }
    if (req.url === "/history/sessions?limit=100&cursor=next-page") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [{ id: "malformed" }] } }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });
  const address = await listenOnLoopback(daemon);
  const statePath = join(tempRoot, "invalid-later-page.sqlite");
  const config = makeEdgeConfig({
    openAccess: false,
    multiUser: true,
    accessDbPath: statePath,
    machines: [{ name: "summit", url: address.base, token: "upstream" }],
    principals: [{ id: "tess", token: "client", machines: ["summit"], permissions: [] }],
  });
  try {
    await assert.rejects(importOwner(config, "tess"), /history inventory lacks an exact identity/);
    const store = new AccessStore(statePath);
    assert.equal(
      store.ownsSession("tess", "summit", "live-before-invalid-page", "live-incarnation"),
      false,
    );
    assert.equal(store.ownsProvider("tess", "summit", "codex", "live-provider"), false);
    assert.equal(store.ownsHistory("tess", "summit", "history-before-invalid-page"), false);
    store.close();
  } finally {
    closeServers(daemon);
  }
});

test("a scoped owner repair advances only an already owned session with the same provider", async () => {
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/history/sessions?limit=100") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [] } }));
      return;
    }
    if (req.url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [
        {
          id: "recover-me", status: "running", session_incarnation: "new-inc",
          provider_resume: { provider: "codex", session_id: "tess-provider" },
        },
        {
          id: "dana-session", status: "running", session_incarnation: "dana-inc",
          provider_resume: { provider: "claude", session_id: "dana-provider" },
        },
        {
          id: "unmatched-provider", status: "running", session_incarnation: "unmatched-new",
          provider_resume: { provider: "codex", session_id: "not-owned-provider" },
        },
        {
          id: "different-owned-provider", status: "running", session_incarnation: "different-new",
          provider_resume: { provider: "codex", session_id: "tess-provider" },
        },
      ] } }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });
  const address = await listenOnLoopback(daemon);
  const statePath = join(tempRoot, "scoped-repair.sqlite");
  const config = makeEdgeConfig({
    openAccess: false,
    multiUser: true,
    accessDbPath: statePath,
    machines: [{ name: "summit", url: address.base, token: "upstream" }],
    principals: [
      { id: "tess", token: "tess-client", machines: ["summit"], permissions: [] },
      { id: "dana", token: "dana-client", machines: ["summit"], permissions: [] },
    ],
  });
  const store = new AccessStore(statePath);
  store.claimSession({ principalId: "tess", machine: "summit", sessionId: "recover-me", incarnation: "old-inc" });
  store.claimProvider("tess", "summit", "codex", "tess-provider");
  store.claimSession({ principalId: "dana", machine: "summit", sessionId: "dana-session", incarnation: "dana-inc" });
  store.claimProvider("dana", "summit", "claude", "dana-provider");
  store.claimSession({ principalId: "tess", machine: "summit", sessionId: "unmatched-provider", incarnation: "unmatched-old" });
  store.claimSession({
    principalId: "tess", machine: "summit", sessionId: "different-owned-provider",
    incarnation: "different-old", provider: "codex", providerSessionId: "original-provider",
  });
  store.claimProvider("tess", "summit", "codex", "original-provider");
  store.close();
  try {
    const checked = await importOwner(config, "tess", {
      machine: "summit", sessionId: "recover-me",
      expectedOldIncarnation: "old-inc", expectedCurrentIncarnation: "new-inc",
      checkOnly: true,
    });
    const change = {
      fromIncarnation: "old-inc", toIncarnation: "new-inc",
      fromProviderSessionId: null, toProviderSessionId: "tess-provider",
    };
    assert.deepEqual(checked, {
      principals: 1, machines: 1, liveSessions: 1, historySessions: 0, repairMode: "check", change,
    });
    const before = new AccessStore(statePath);
    assert.equal(before.ownsSession("tess", "summit", "recover-me", "old-inc"), true);
    before.close();
    await assert.rejects(importOwner(config, "tess", {
      machine: "summit", sessionId: "recover-me",
      expectedOldIncarnation: "old-inc", expectedCurrentIncarnation: "wrong-inc",
    }), /daemon session runtime changed/);
    await assert.rejects(importOwner(config, "tess", {
      machine: "summit", sessionId: "unmatched-provider",
      expectedOldIncarnation: "unmatched-old", expectedCurrentIncarnation: "unmatched-new",
    }), /session and provider ownership do not match/);
    for (const checkOnly of [true, false]) {
      await assert.rejects(importOwner(config, "tess", {
        machine: "summit", sessionId: "different-owned-provider",
        expectedOldIncarnation: "different-old", expectedCurrentIncarnation: "different-new",
        checkOnly,
      }), /changed conversation requires the expected current provider session id/);
    }
    const result = await importOwner(config, "tess", {
      machine: "summit", sessionId: "recover-me",
      expectedOldIncarnation: "old-inc", expectedCurrentIncarnation: "new-inc",
    });
    assert.deepEqual(result, {
      principals: 1, machines: 1, liveSessions: 1, historySessions: 0, repairMode: "apply", change,
    });
    const after = new AccessStore(statePath);
    assert.equal(after.ownsSession("tess", "summit", "recover-me", "new-inc"), true);
    assert.equal(after.ownsSession("dana", "summit", "dana-session", "dana-inc"), true);
    assert.equal(after.ownsSession("tess", "summit", "unmatched-provider", "unmatched-old"), true);
    assert.equal(after.ownsSession("tess", "summit", "different-owned-provider", "different-old"), true);
    after.close();
    await assert.rejects(importOwner(config, "tess", {
      machine: "summit", sessionId: "recover-me",
      expectedOldIncarnation: "old-inc", expectedCurrentIncarnation: "new-inc",
    }), /session and provider ownership do not match/);
  } finally {
    closeServers(daemon);
  }
});

const moveScope = {
  machine: "summit", sessionId: "moved", expectedOldIncarnation: "old-inc",
  expectedCurrentIncarnation: "new-inc", expectedCurrentProviderSessionId: "new-thread",
};
const movedLive = {
  id: "moved", status: "running", session_incarnation: "new-inc",
  runtime_started_at: "2026-02-01T00:00:00.000Z",
  provider_resume: { provider: "claude", session_id: "new-thread" },
};
const movePlan = {
  fromIncarnation: "old-inc", toIncarnation: "new-inc",
  fromProviderSessionId: "old-thread", toProviderSessionId: "new-thread",
};

// A grant left on an earlier incarnation and conversation, with every metadata
// column set, beside rows that a repair must never touch.
async function conversationMoveFixture(name: string, live: (read: number, store: AccessStore) => object = () => movedLive) {
  const statePath = join(tempRoot, `move-${name}.sqlite`);
  const store = new AccessStore(statePath);
  let reads = 0;
  const daemon = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data: { sessions: [live(++reads, store)] } }));
  });
  const address = await listenOnLoopback(daemon);
  const config = makeEdgeConfig({
    openAccess: false, multiUser: true, accessDbPath: statePath,
    machines: [{ name: "summit", url: address.base, token: "upstream" }],
    principals: [
      { id: "tess", token: "tess-client", machines: ["summit"], permissions: [] },
      { id: "dana", token: "dana-client", machines: ["summit"], permissions: [] },
    ],
  });
  store.claimSession({
    principalId: "tess", machine: "summit", sessionId: "moved", incarnation: "old-inc",
    provider: "claude", providerSessionId: "old-thread", runtimeStartedAt: "2026-01-01T00:00:00.000Z",
    dispatcher: { machine: "summit", sessionId: "dispatcher", repoName: "example" },
    launcher: { machine: "summit", sessionId: "launcher", repoName: "example" },
    consoleRole: "coordinator",
  });
  store.claimProvider("tess", "summit", "claude", "old-thread");
  store.claimHistory("tess", "summit", "history", "claude", "old-thread");
  store.claimSession({
    principalId: "tess", machine: "summit", sessionId: "sibling", incarnation: "old-inc",
    provider: "claude", providerSessionId: "old-thread",
  });
  const db = new DatabaseSync(statePath);
  const rows = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2, 3`).all().map((row) => ({ ...row }));
  return {
    config, store, db,
    snapshot: () => ({
      sessions: rows("session_ownership"), providers: rows("provider_ownership"), histories: rows("history_ownership"),
    }),
    close: () => { db.close(); store.close(); closeServers(daemon); },
  };
}

test("a scoped repair moves a same-owner grant to a changed conversation and nothing else", async () => {
  for (const alreadyOwned of [false, true]) {
    const fixture = await conversationMoveFixture(`success-${alreadyOwned}`);
    try {
      if (alreadyOwned) fixture.store.claimProvider("tess", "summit", "claude", "new-thread");
      const before = fixture.snapshot();
      const checked = await importOwner(fixture.config, "tess", { ...moveScope, checkOnly: true })
        .catch((error: Error) => assert.fail(error.message));
      assert.deepEqual(checked, {
        principals: 1, machines: 1, liveSessions: 1, historySessions: 0, repairMode: "check", change: movePlan,
      });
      assert.deepEqual(fixture.snapshot(), before);
      const applied = await importOwner(fixture.config, "tess", moveScope);
      assert.deepEqual(applied, {
        principals: 1, machines: 1, liveSessions: 1, historySessions: 0, repairMode: "apply", change: movePlan,
      });
      const after = fixture.snapshot();
      assert.deepEqual(after.providers, before.providers);
      assert.deepEqual(after.histories, before.histories);
      assert.deepEqual(after.sessions, before.sessions.map((row) => row.session_id === "moved" ? {
        ...row, incarnation: "new-inc", provider_session_id: "new-thread",
        runtime_started_at: "2026-02-01T00:00:00.000Z",
        updated_at: after.sessions.find((candidate) => candidate.session_id === "moved")?.updated_at,
      } : row));
      await assert.rejects(importOwner(fixture.config, "tess", moveScope), /session and provider ownership do not match/);
    } finally { fixture.close(); }
  }
});

test("a changed-conversation repair refuses every unproven case without writing", async () => {
  type Fixture = Awaited<ReturnType<typeof conversationMoveFixture>>;
  const cases: Array<{
    name: string; message: string; principal?: string; scope?: object;
    setup?: (fixture: Fixture) => void; live?: (read: number, store: AccessStore) => object;
  }> = [
    { name: "no expected conversation", message: "changed conversation requires the expected current provider session id",
      scope: { expectedCurrentProviderSessionId: undefined } },
    { name: "other expected conversation", message: "daemon session conversation does not match the expected value",
      scope: { expectedCurrentProviderSessionId: "guessed-thread" } },
    { name: "grant of another principal", message: "session and provider ownership do not match", principal: "dana" },
    { name: "other old incarnation", message: "session and provider ownership do not match",
      scope: { expectedOldIncarnation: "older-inc" } },
    { name: "new conversation owned by another", message: "provider is already owned by another principal",
      setup: ({ store }) => store.claimProvider("dana", "summit", "claude", "new-thread") },
    { name: "new conversation on another principal's grant", message: "provider is already owned by another principal",
      setup: ({ store }) => store.claimSession({
        principalId: "dana", machine: "summit", sessionId: "dana-session", incarnation: "dana-inc",
        provider: "claude", providerSessionId: "new-thread",
      }) },
    { name: "earlier conversation owned by another", message: "earlier provider conversation is not owned by principal",
      setup: ({ db }) => { db.exec("UPDATE provider_ownership SET principal_id = 'dana'"); } },
    { name: "earlier conversation unowned", message: "earlier provider conversation is not owned by principal",
      setup: ({ db }) => { db.exec("DELETE FROM history_ownership; DELETE FROM provider_ownership"); } },
    { name: "other provider", message: "session provider changed",
      live: () => ({ ...movedLive, provider_resume: { provider: "codex", session_id: "new-thread" } }) },
    { name: "unbound grant", message: "session and provider ownership do not match",
      setup: ({ db }) => { db.exec("UPDATE session_ownership SET provider = NULL, provider_session_id = NULL WHERE session_id = 'moved'"); } },
    { name: "runtime replaced between reads", message: "daemon session runtime changed",
      live: (read) => read === 1 ? movedLive : { ...movedLive, session_incarnation: "newer-inc" } },
    { name: "runtime stopped between reads", message: "daemon session runtime changed",
      live: (read) => read === 1 ? movedLive : { ...movedLive, status: "stopped" } },
    { name: "conversation changed between reads", message: "daemon session conversation does not match the expected value",
      live: (read) => read === 1 ? movedLive : { ...movedLive, provider_resume: { provider: "claude", session_id: "newer-thread" } } },
    { name: "provider changed between reads", message: "daemon session runtime changed",
      live: (read) => read === 1 ? movedLive : { ...movedLive, provider_resume: { provider: "codex", session_id: "new-thread" } } },
  ];
  for (const [index, entry] of cases.entries()) {
    for (const checkOnly of [true, false]) {
      // A fresh fixture restarts the daemon read count for each attempt.
      const fixture = await conversationMoveFixture(`refusal-${index}-${checkOnly}`, entry.live);
      try {
        entry.setup?.(fixture);
        const before = fixture.snapshot();
        await assert.rejects(
          importOwner(fixture.config, entry.principal ?? "tess", { ...moveScope, ...entry.scope, checkOnly }),
          (error: Error) => {
            assert.equal(importErrorMessage(error, "repair"), entry.message, entry.name);
            return true;
          },
          entry.name,
        );
        assert.deepEqual(fixture.snapshot(), before, entry.name);
      } finally { fixture.close(); }
    }
  }
});

test("a changed-conversation repair re-checks ownership inside its write", async () => {
  // Another writer commits after the CLI has read the grant, during the second
  // daemon read.
  const races: Array<{ name: string; message: string; write: (store: AccessStore) => void }> = [
    { name: "grant advanced", message: "session ownership changed during repair",
      write: (store) => { store.advanceSessionIncarnation("tess", "summit", "moved", "old-inc", "raced-inc"); } },
    { name: "grant conversation advanced", message: "session ownership changed during repair",
      write: (store) => { store.advanceSessionContinuity("tess", "summit", "moved", "old-inc", "old-thread", "old-inc", "raced-thread"); } },
    { name: "new conversation claimed", message: "provider is already owned by another principal",
      write: (store) => store.claimProvider("dana", "summit", "claude", "new-thread") },
  ];
  for (const [index, race] of races.entries()) {
    let raced: object | undefined;
    let snapshot: (() => object) | undefined;
    const fixture = await conversationMoveFixture(`race-${index}`, (read, store) => {
      if (read === 2) { race.write(store); raced = snapshot!(); }
      return movedLive;
    });
    snapshot = fixture.snapshot;
    try {
      await assert.rejects(importOwner(fixture.config, "tess", moveScope), (error: Error) => {
        assert.equal(importErrorMessage(error, "repair"), race.message, race.name);
        return true;
      });
      assert.deepEqual(fixture.snapshot(), raced, race.name);
    } finally { fixture.close(); }
  }
});

test("scoped provider import flags require the exact machine, provider and thread", () => {
  assert.deepEqual(parseImportArgs([
    "--principal", "tess", "--machine", "cedar", "--import-provider", "codex",
    "--provider-session-id", "thread-1", "--check",
  ]), {
    principalId: "tess",
    providerImport: { machine: "cedar", provider: "codex", providerSessionId: "thread-1", checkOnly: true },
  });
  assert.throws(() => parseImportArgs([
    "--principal", "tess", "--import-provider", "codex",
  ]));
});

test("provider import keeps safe operator diagnostics without exposing unknown errors", () => {
  assert.equal(importErrorMessage(new Error("machine is not allowed for principal"), "provider"),
    "machine is not allowed for principal");
  assert.equal(importErrorMessage(new Error("exact provider history was not found"), "provider"),
    "exact provider history was not found");
  assert.equal(importErrorMessage(new Error("secret-bearing unexpected failure"), "provider"),
    "ownership import failed");
});

test("exact provider import checks without writes and grants only the verified thread", async () => {
  let liveRequests = 0;
  let filteredHistoryRequests = 0;
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      liveRequests += 1;
      res.writeHead(503);
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    const url = new URL(req.url ?? "", "http://daemon.test");
    assert.equal(url.pathname, "/history/sessions");
    assert.equal(url.searchParams.get("provider"), "codex");
    filteredHistoryRequests += 1;
    if (url.searchParams.get("q") === "missing") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [] } }));
      return;
    }
    assert.equal(url.searchParams.get("q"), "thread-target");
    res.end(JSON.stringify({ ok: true, data: { sessions: [
        { id: "history-target", provider: "codex", provider_session_id: "thread-target" },
        { id: "history-unrelated", provider: "codex", provider_session_id: "thread-unrelated" },
      ] } }));
  });
  const address = await listenOnLoopback(daemon);
  const statePath = join(tempRoot, "scoped-provider.sqlite");
  const config = makeEdgeConfig({
    multiUser: true, openAccess: false, accessDbPath: statePath,
    machines: [{ name: "cedar", url: address.base, token: "upstream" }],
    principals: [
      { id: "tess", token: "client", machines: ["cedar"], permissions: [] },
      { id: "dana", token: "other", machines: ["cedar"], permissions: [] },
      { id: "denied", token: "denied", machines: [], permissions: [] },
    ],
  });
  const scope = { machine: "cedar", provider: "codex", providerSessionId: "thread-target" };
  const store = new AccessStore(statePath);
  try {
    await importProviderOwner(config, "tess", { ...scope, checkOnly: true });
    assert.equal(store.ownsProvider("tess", "cedar", "codex", "thread-target"), false);
    assert.equal(store.ownsHistory("tess", "cedar", "history-target"), false);
    await assert.rejects(importProviderOwner(config, "denied", scope), /machine is not allowed/);
    await assert.rejects(importProviderOwner(config, "tess", { ...scope, providerSessionId: "missing" }), /exact provider history/);
    await importProviderOwner(config, "tess", scope);
    await importProviderOwner(config, "tess", scope);
    assert.equal(store.ownsProvider("tess", "cedar", "codex", "thread-target"), true);
    assert.equal(store.ownsHistory("tess", "cedar", "history-target"), true);
    assert.equal(store.ownsProvider("tess", "cedar", "codex", "thread-unrelated"), false);
    assert.equal(store.ownsHistory("tess", "cedar", "history-unrelated"), false);
    await assert.rejects(importProviderOwner(config, "dana", { ...scope, checkOnly: true }));
    await assert.rejects(importProviderOwner(config, "dana", scope));
    assert.equal(store.ownsProvider("tess", "cedar", "codex", "thread-target"), true);
    assert.equal(store.ownsHistory("dana", "cedar", "history-target"), false);
    assert.equal(liveRequests, 0);
    assert.ok(filteredHistoryRequests > 0);
  } finally {
    store.close();
    closeServers(daemon);
  }
});

test("scoped session claim flags require the exact machine, session and incarnation", () => {
  const flags = [
    "--principal", "tess", "--machine", "summit",
    "--claim-session", "dispatched", "--expected-incarnation", "inc-1",
  ];
  assert.deepEqual(parseImportArgs([...flags, "--check"]), {
    principalId: "tess",
    sessionClaim: { machine: "summit", sessionId: "dispatched", expectedIncarnation: "inc-1", checkOnly: true },
  });
  for (const invalid of [
    flags.slice(0, -2), [...flags, "--expected-old-incarnation", "old"],
    ["--principal", "tess", "--machine", "summit", "--claim-session", "dispatched"],
  ]) assert.throws(() => parseImportArgs(invalid), /exact scoped repair arguments are required/);
  assert.equal(importErrorMessage(new Error("session is already owned by another principal"), "claim"),
    "session is already owned by another principal");
  assert.equal(importErrorMessage(new Error("secret-bearing unexpected failure"), "claim"),
    "ownership claim failed");
});

test("a scoped session claim grants one running unowned session and never takes another owner's", async () => {
  let historyRequests = 0;
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [
        {
          id: "dispatched", status: "running", session_incarnation: "inc-1",
          provider_resume: { provider: "claude", session_id: "dispatched-provider" },
        },
        { id: "neighbour", status: "running", session_incarnation: "neighbour-inc" },
        { id: "dana-session", status: "running", session_incarnation: "dana-inc" },
        { id: "stopped", status: "stopped", session_incarnation: "stopped-inc" },
      ] } }));
      return;
    }
    historyRequests += 1;
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });
  const address = await listenOnLoopback(daemon);
  const statePath = join(tempRoot, "scoped-claim.sqlite");
  const config = makeEdgeConfig({
    openAccess: false, multiUser: true, accessDbPath: statePath,
    machines: [{ name: "summit", url: address.base, token: "upstream" }],
    principals: [
      { id: "tess", token: "tess-client", machines: ["summit"], permissions: [] },
      { id: "dana", token: "dana-client", machines: ["summit"], permissions: [] },
      { id: "denied", token: "denied", machines: [], permissions: [] },
    ],
  });
  const store = new AccessStore(statePath);
  store.claimSession({ principalId: "dana", machine: "summit", sessionId: "dana-session", incarnation: "dana-inc" });
  const scope = { machine: "summit", sessionId: "dispatched", expectedIncarnation: "inc-1" };
  try {
    assert.deepEqual(await claimSessionOwner(config, "tess", { ...scope, checkOnly: true }), {
      principals: 1, machines: 1, liveSessions: 1, historySessions: 0, repairMode: "check",
    });
    assert.equal(store.sessionGrant("summit", "dispatched"), undefined);
    await assert.rejects(claimSessionOwner(config, "denied", scope), /machine is not allowed for principal/);
    await assert.rejects(claimSessionOwner(config, "tess", { ...scope, expectedIncarnation: "inc-0" }),
      /daemon session runtime changed/);
    await assert.rejects(claimSessionOwner(config, "tess", {
      machine: "summit", sessionId: "stopped", expectedIncarnation: "stopped-inc",
    }), /daemon session runtime changed/);
    await assert.rejects(claimSessionOwner(config, "tess", { ...scope, sessionId: "missing" }),
      /exact daemon session was not found/);
    await assert.rejects(claimSessionOwner(config, "tess", {
      machine: "summit", sessionId: "dana-session", expectedIncarnation: "dana-inc",
    }), /session is already owned by another principal/);
    assert.deepEqual(await claimSessionOwner(config, "tess", scope), {
      principals: 1, machines: 1, liveSessions: 1, historySessions: 0, repairMode: "apply",
    });
    await claimSessionOwner(config, "tess", scope);
    assert.equal(store.ownsSession("tess", "summit", "dispatched", "inc-1"), true);
    assert.equal(store.ownsProvider("tess", "summit", "claude", "dispatched-provider"), true);
    assert.equal(store.sessionGrant("summit", "neighbour"), undefined);
    assert.equal(store.ownsSession("dana", "summit", "dana-session", "dana-inc"), true);
    await assert.rejects(claimSessionOwner(config, "dana", scope), /session is already owned by another principal/);
    assert.equal(historyRequests, 0);
  } finally {
    store.close();
    closeServers(daemon);
  }
});

test("a scoped claim refuses a conversation another principal's session grant names and the bulk import keeps binding it", async () => {
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [
        {
          id: "guard", status: "running", session_incarnation: "inc-1",
          provider_resume: { provider: "claude", session_id: "guarded-thread" },
        },
      ] } }));
      return;
    }
    if (req.url === "/history/sessions?limit=100") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [] } }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });
  const address = await listenOnLoopback(daemon);
  const statePath = join(tempRoot, "claim-foreign-grant.sqlite");
  const config = makeEdgeConfig({
    openAccess: false, multiUser: true, accessDbPath: statePath,
    machines: [{ name: "summit", url: address.base, token: "upstream" }],
    principals: [
      { id: "tess", token: "tess-client", machines: ["summit"], permissions: [] },
      { id: "dana", token: "dana-client", machines: ["summit"], permissions: [] },
    ],
  });
  const store = new AccessStore(statePath);
  // Dana's earlier session grant still names the conversation tess wants to
  // claim, and no provider ownership exists for it yet.
  store.claimSession({
    principalId: "dana", machine: "summit", sessionId: "dana-earlier", incarnation: "dana-inc",
    provider: "claude", providerSessionId: "guarded-thread",
  });
  const db = new DatabaseSync(statePath);
  const ownershipRows = () => (["session_ownership", "provider_ownership", "history_ownership"] as const)
    .map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2, 3`).all().map((row) => ({ ...row })));
  const scope = { machine: "summit", sessionId: "guard", expectedIncarnation: "inc-1" };
  try {
    const before = ownershipRows();
    await assert.rejects(claimSessionOwner(config, "tess", { ...scope, checkOnly: true }),
      (error: Error) => {
        assert.equal(importErrorMessage(error, "claim"), "provider is already owned by another principal");
        return true;
      });
    assert.deepEqual(ownershipRows(), before);
    await assert.rejects(claimSessionOwner(config, "tess", scope),
      /provider is already owned by another principal/);
    assert.deepEqual(ownershipRows(), before);
    await assert.rejects(repairUnownedSession(config, "tess", { ...scope, operator: "operator-1" }),
      /provider is already owned by another principal/);
    assert.deepEqual(ownershipRows(), before);
    assert.equal(db.prepare("SELECT count(*) AS n FROM ownership_repair_audit").get()?.n, 0);
    // The scoped rule must not leak into the bulk import: the same state still
    // binds for its owner.
    assert.deepEqual(await importOwner(config, "tess"), {
      principals: 1, machines: 1, liveSessions: 1, historySessions: 0,
    });
    assert.equal(store.ownsSession("tess", "summit", "guard", "inc-1"), true);
    assert.equal(store.ownsProvider("tess", "summit", "claude", "guarded-thread"), true);
    assert.equal(store.ownsSession("dana", "summit", "dana-earlier", "dana-inc"), true);
  } finally {
    db.close();
    store.close();
    closeServers(daemon);
  }
});

test("a scoped claim succeeds when only the claimant's own grants name the conversation", async () => {
  const daemon = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [
        {
          id: "guard", status: "running", session_incarnation: "inc-1",
          provider_resume: { provider: "claude", session_id: "guarded-thread" },
        },
      ] } }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });
  const address = await listenOnLoopback(daemon);
  const statePath = join(tempRoot, "claim-own-grant.sqlite");
  const config = makeEdgeConfig({
    openAccess: false, multiUser: true, accessDbPath: statePath,
    machines: [{ name: "summit", url: address.base, token: "upstream" }],
    principals: [{ id: "tess", token: "tess-client", machines: ["summit"], permissions: [] }],
  });
  const store = new AccessStore(statePath);
  store.claimSession({
    principalId: "tess", machine: "summit", sessionId: "tess-earlier", incarnation: "inc-0",
    provider: "claude", providerSessionId: "guarded-thread",
  });
  const scope = { machine: "summit", sessionId: "guard", expectedIncarnation: "inc-1" };
  try {
    assert.deepEqual(await claimSessionOwner(config, "tess", { ...scope, checkOnly: true }), {
      principals: 1, machines: 1, liveSessions: 1, historySessions: 0, repairMode: "check",
    });
    assert.equal(store.sessionGrant("summit", "guard"), undefined);
    assert.deepEqual(await claimSessionOwner(config, "tess", scope), {
      principals: 1, machines: 1, liveSessions: 1, historySessions: 0, repairMode: "apply",
    });
    assert.equal(store.ownsSession("tess", "summit", "guard", "inc-1"), true);
    assert.equal(store.ownsProvider("tess", "summit", "claude", "guarded-thread"), true);
    assert.equal(store.ownsSession("tess", "summit", "tess-earlier", "inc-0"), true);
  } finally {
    store.close();
    closeServers(daemon);
  }
});

test("exact session revocation checks identity and preserves unrelated grants and history", async () => {
  const flags = ["--principal", "tess", "--machine", "summit", "--revoke-session", "target", "--expected-incarnation", "inc-1"];
  let parsed: ReturnType<typeof parseImportArgs> | undefined;
  assert.doesNotThrow(() => { parsed = parseImportArgs([...flags, "--check"]); });
  assert.deepEqual(parsed, { principalId: "tess", sessionRevoke: {
    machine: "summit", sessionId: "target", expectedIncarnation: "inc-1", checkOnly: true,
  } });
  for (const invalid of [flags.slice(0, -2), [...flags, "--claim-session", "other"]]) {
    assert.throws(() => parseImportArgs(invalid));
  }
  const statePath = join(tempRoot, "scoped-revoke.sqlite");
  const config = makeEdgeConfig({ openAccess: false, multiUser: true, accessDbPath: statePath,
    machines: [{ name: "summit", url: "http://localhost", token: "upstream" }],
    principals: [
      { id: "tess", token: "client", machines: ["summit"], permissions: [] },
      { id: "dana", token: "other", machines: ["summit"], permissions: [] },
    ],
  });
  const store = new AccessStore(statePath);
  store.claimSession({ principalId: "tess", machine: "summit", sessionId: "target", incarnation: "inc-1" });
  store.claimSession({ principalId: "dana", machine: "summit", sessionId: "other", incarnation: "inc-2" });
  store.claimProvider("tess", "summit", "codex", "provider-1");
  store.claimHistory("tess", "summit", "history", "codex", "provider-1");
  try {
    const { revokeSessionOwner } = await import("../scripts/import-owner.ts");
    const scope = { machine: "summit", sessionId: "target", expectedIncarnation: "inc-1" };
    await revokeSessionOwner(config, "tess", { ...scope, checkOnly: true });
    assert.equal(store.ownsSession("tess", "summit", "target", "inc-1"), true);
    await assert.rejects(revokeSessionOwner(config, "dana", scope), /session ownership does not match/);
    await assert.rejects(revokeSessionOwner(config, "tess", { ...scope, expectedIncarnation: "old" }), /session ownership does not match/);
    await assert.rejects(revokeSessionOwner(config, "tess", { ...scope, machine: "other" }), /session ownership does not match/);
    await assert.rejects(revokeSessionOwner(config, "tess", { ...scope, sessionId: "missing" }), /session ownership does not match/);
    const cli = spawnSync(process.execPath, [new URL("../scripts/import-owner.ts", import.meta.url).pathname, ...flags], {
      encoding: "utf8", env: spawnChildEnv({
        AGENT_CONSOLE_STATE_DB: statePath,
        AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "summit", url: "http://localhost", token: "upstream" }]),
        AGENT_CONSOLE_PRINCIPALS: JSON.stringify([{ id: "tess", token: "client", machines: ["summit"], permissions: [] }]),
      }),
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).data.repairMode, "apply");
    assert.equal(store.sessionGrant("summit", "target"), undefined);
    assert.equal(store.ownsSession("dana", "summit", "other", "inc-2"), true);
    assert.equal(store.ownsProvider("tess", "summit", "codex", "provider-1"), true);
    assert.equal(store.ownsHistory("tess", "summit", "history"), true);
    await assert.rejects(revokeSessionOwner(config, "tess", scope), /session ownership does not match/);
  } finally { store.close(); }
});

test("session revocation keeps safe operator diagnostics without exposing unknown errors", () => {
  for (const message of [
    "multi-user state is not configured",
    "unknown principal",
    "exact session identity is required",
    "session ownership does not match",
  ]) {
    assert.equal(importErrorMessage(new Error(message), "revoke"), message);
  }
  assert.equal(
    importErrorMessage(new Error("secret-bearing unexpected failure"), "revoke"),
    "ownership revocation failed",
  );
  assert.equal(importErrorMessage("secret-bearing non-error", "revoke"), "ownership revocation failed");

  const statePath = join(tempRoot, "revoke-refusal-cli.sqlite");
  const cli = spawnSync(process.execPath, [
    new URL("../scripts/import-owner.ts", import.meta.url).pathname,
    "--principal", "tess", "--machine", "summit",
    "--revoke-session", "missing", "--expected-incarnation", "inc-1",
  ], {
    encoding: "utf8",
    env: spawnChildEnv({
      AGENT_CONSOLE_STATE_DB: statePath,
      AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "summit", url: "http://localhost", token: "upstream" }]),
      AGENT_CONSOLE_PRINCIPALS: JSON.stringify([{ id: "tess", token: "client", machines: ["summit"], permissions: [] }]),
    }),
  });
  assert.equal(cli.status, 1);
  assert.deepEqual(JSON.parse(cli.stderr), { ok: false, error: "session ownership does not match" });
});

test("revoking a session grant refuses live reads, sends and new attaches while keeping history, provider access and an open terminal", async (t) => {
  const daemonCalls: string[] = [];
  const upstreamSockets = new Set<Socket>();
  let upstreamClosed = false;

  const daemon = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://daemon.test");
    daemonCalls.push(`${req.method} ${url.pathname}`);
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && url.pathname === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [{
        id: "target", agent: "codex", status: "running", session_incarnation: "inc-1",
        provider_resume: { provider: "codex", session_id: "provider-1" },
      }] } }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/sessions/target/glance") {
      res.end(JSON.stringify({ ok: true, data: { text: "synthetic glance" } }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/sessions/target/buffer") {
      res.end(JSON.stringify({ ok: true, data: { text: "synthetic buffer" } }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/sessions/target/send") {
      res.end(JSON.stringify({ ok: true, data: { sent: true } }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/history/sessions") {
      res.end(JSON.stringify({ ok: true, data: { sessions: [{
        id: "history-1", provider: "codex", provider_session_id: "provider-1",
        cwd: "/workspace", created_at: "2030-01-01T00:00:00Z", updated_at: "2030-01-01T00:00:00Z",
        resumable: true,
      }] } }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/history/sessions/history-1/messages") {
      res.end(JSON.stringify({ ok: true, data: { messages: [
        { id: "m1", role: "assistant", text: "retained transcript" },
      ] } }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/history/sessions/history-1/resume") {
      res.end(JSON.stringify({ ok: true, data: { session: {
        id: "resumed-from-history", agent: "codex", status: "running", session_incarnation: "resumed-inc",
        provider_resume: { provider: "codex", session_id: "provider-1" },
      } } }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/sessions") {
      const body = raw ? JSON.parse(raw) as { id?: string } : {};
      res.writeHead(201);
      res.end(JSON.stringify({ ok: true, data: { session: {
        id: body.id ?? "created-on-provider", agent: "codex", status: "running", session_incarnation: "created-inc",
        provider_resume: { provider: "codex", session_id: "provider-1" },
      } } }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });
  daemon.on("upgrade", (req, socket) => {
    daemonCalls.push(`UPGRADE ${req.url}`);
    upstreamSockets.add(socket as Socket);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (chunk) => {
      if (!socket.destroyed) socket.write(Buffer.concat([Buffer.from("echo:"), chunk]));
    });
    socket.once("end", () => socket.end());
    socket.once("close", () => {
      upstreamSockets.delete(socket as Socket);
      upstreamClosed = true;
    });
  });

  const daemonAddress = await listenOnLoopback(daemon);
  const statePath = join(tempRoot, "revoke-http-boundary.sqlite");
  const config = makeEdgeConfig({
    openAccess: false, multiUser: true, accessDbPath: statePath,
    machines: [{ name: "summit", url: daemonAddress.base, token: "upstream" }],
    principals: [{ id: "tess", token: "tess-token", machines: ["summit"], permissions: [] }],
  });
  const store = new AccessStore(statePath);
  store.claimSession({
    principalId: "tess", machine: "summit", sessionId: "target", incarnation: "inc-1",
    provider: "codex", providerSessionId: "provider-1",
  });
  store.claimProvider("tess", "summit", "codex", "provider-1");
  store.claimHistory("tess", "summit", "history-1", "codex", "provider-1");

  const edge = createEdgeServer(config, { board: { autoStart: false } });
  const edgeAddress = await listenOnLoopback(edge);
  const clientSockets = new Set<Socket>();
  t.after(async () => {
    for (const socket of clientSockets) socket.destroy();
    for (const socket of upstreamSockets) socket.destroy();
    for (const server of [edge, daemon]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    store.close();
  });

  const call = (path: string, init: RequestInit = {}) => fetch(`${edgeAddress.base}${path}`, {
    ...init,
    signal: AbortSignal.timeout(3000),
    headers: { authorization: "Bearer tess-token", ...(init.headers as Record<string, string> | undefined) },
  });

  const upgrade = (path: string, extraHeaders = "") => new Promise<{ status: number; socket: Socket; read: () => string }>((resolve, reject) => {
    const socket = connect(edgeAddress.port, "127.0.0.1");
    clientSockets.add(socket);
    socket.once("close", () => clientSockets.delete(socket));
    let head = "";
    let body = "";
    let upgraded = false;
    socket.setTimeout(3000, () => { if (!upgraded) { socket.destroy(); reject(new Error(`upgrade timed out for ${path}`)); } });
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${edgeAddress.port}\r\n` +
        `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n` +
        `${extraHeaders}\r\n`,
      );
    });
    socket.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (!upgraded) {
        head += text;
        const end = head.indexOf("\r\n\r\n");
        if (end !== -1) {
          upgraded = true;
          body += head.slice(end + 4);
          resolve({ status: Number(head.split(" ")[1]), socket, read: () => body });
        }
      } else {
        body += text;
      }
    });
    socket.once("close", () => { if (!upgraded) reject(new Error("upgrade closed without response")); });
  });

  const waitFor = async (condition: () => boolean, label: string) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(label);
  };

  // Before revocation: live reads, sends, attach-ticket and terminal attach succeed.
  const beforeList = await call("/api/sessions");
  assert.equal(beforeList.status, 200);
  assert.deepEqual((await beforeList.json() as { data: { sessions: Array<{ id: string }> } }).data.sessions.map((s) => s.id), ["target"]);
  assert.equal((await call("/api/sessions/summit/target/glance")).status, 200);
  assert.equal((await call("/api/sessions/summit/target/buffer")).status, 200);
  assert.equal((await call("/api/sessions/summit/target/send", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hello" }),
  })).status, 200);
  const ticketRes = await call("/api/sessions/summit/target/attach-ticket", { method: "POST" });
  assert.equal(ticketRes.status, 200);
  const ticket = (await ticketRes.json() as { data: { ticket: string } }).data.ticket;

  const openAttach = await upgrade(`/api/sessions/summit/target/attach?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(openAttach.status, 101);
  openAttach.socket.write("before-revoke");
  await waitFor(() => openAttach.read().includes("echo:before-revoke"), "open attach relays before revocation");

  // Revoke the exact live session grant.
  await revokeSessionOwner(config, "tess", { machine: "summit", sessionId: "target", expectedIncarnation: "inc-1" });
  assert.equal(store.ownsProvider("tess", "summit", "codex", "provider-1"), true);
  assert.equal(store.ownsHistory("tess", "summit", "history-1"), true);
  daemonCalls.length = 0;

  // After revocation: live reads, sends, attach tickets and new terminal attaches are refused.
  const afterList = await call("/api/sessions");
  assert.equal(afterList.status, 200);
  assert.deepEqual((await afterList.json() as { data: { sessions: Array<{ id: string }> } }).data.sessions, []);
  assert.equal((await call("/api/sessions/summit/target/glance")).status, 404);
  assert.equal((await call("/api/sessions/summit/target/buffer")).status, 404);
  assert.equal((await call("/api/sessions/summit/target/send", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "blocked" }),
  })).status, 404);
  assert.equal((await call("/api/sessions/summit/target/attach-ticket", { method: "POST" })).status, 404);
  const refusedAttach = await upgrade("/api/sessions/summit/target/attach", "Authorization: Bearer tess-token\r\n");
  assert.equal(refusedAttach.status, 404);
  refusedAttach.socket.destroy();
  assert.deepEqual(
    daemonCalls.filter((entry) => entry !== "GET /sessions"),
    [],
    "refused live reads, sends and new attaches never reach the daemon",
  );

  // The already-open terminal attachment remains usable until disconnected.
  openAttach.socket.write("after-revoke");
  await waitFor(() => openAttach.read().includes("echo:after-revoke"), "open attach keeps relaying after revocation");
  assert.equal(upstreamClosed, false);
  openAttach.socket.destroy();
  await waitFor(() => upstreamClosed, "upstream socket closes after client disconnects");
  assert.equal(upstreamClosed, true);

  // Retained history and provider grants still allow transcript read, history resume and creating a new session on the same provider conversation.
  const historyList = await call("/api/history/sessions?machine=summit");
  assert.equal(historyList.status, 200);
  assert.deepEqual((await historyList.json() as { data: { sessions: Array<{ id: string }> } }).data.sessions.map((s) => s.id), ["history-1"]);

  const transcript = await call("/api/history/sessions/summit/history-1/messages");
  assert.equal(transcript.status, 200);
  assert.deepEqual((await transcript.json() as { data: { messages: Array<{ text: string }> } }).data.messages.map((m) => m.text), ["retained transcript"]);

  const resumed = await call("/api/history/sessions/summit/history-1/resume", { method: "POST" });
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json() as { data: { session: { id: string } } }).data.session.id, "resumed-from-history");

  const recreated = await call("/api/sessions/summit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: "codex", cwd: "/workspace", provider_resume_id: "provider-1" }),
  });
  assert.equal(recreated.status, 201);
  assert.equal(store.ownsProvider("tess", "summit", "codex", "provider-1"), true);
});

test("spawned ownership CLI ignores ambient agent-console configuration env", () => {
  // An ambient configuration variable that the config loader rejects when
  // combined with the principals this test configures: a client token cannot
  // be combined with principals. The spawn helper must strip it so the
  // spawned CLI does not depend on unrelated ambient environment.
  const previous = process.env.AGENT_CONSOLE_TOKEN;
  process.env.AGENT_CONSOLE_TOKEN = "ambient-conflict";
  const dir = mkdtempSync(join(tempRoot, "ambient-env-"));
  const statePath = join(dir, "state.sqlite");
  const store = new AccessStore(statePath);
  store.claimSession({ principalId: "tess", machine: "summit", sessionId: "target", incarnation: "inc-1" });
  try {
    const cli = spawnSync(process.execPath, [
      new URL("../scripts/import-owner.ts", import.meta.url).pathname,
      "--principal", "tess", "--machine", "summit",
      "--revoke-session", "target", "--expected-incarnation", "inc-1", "--check",
    ], {
      encoding: "utf8",
      env: spawnChildEnv({
        AGENT_CONSOLE_STATE_DB: statePath,
        AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "summit", url: "http://localhost", token: "upstream" }]),
        AGENT_CONSOLE_PRINCIPALS: JSON.stringify([{ id: "tess", token: "client", machines: ["summit"], permissions: [] }]),
      }),
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).ok, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.AGENT_CONSOLE_TOKEN;
    else process.env.AGENT_CONSOLE_TOKEN = previous;
  }
});

interface CleanupSession {
  readonly id: string;
  readonly incarnation: string;
  readonly status?: string;
  // Leaves the session out of one of the two daemon reads.
  readonly only?: "sessions" | "board";
}

function cleanupBoardRecord(machine: string, session: CleanupSession): Record<string, unknown> {
  const status = session.status ?? "running";
  return {
    machine, session_id: session.id, session_incarnation: session.incarnation, messaging_supported: true,
    repo_name: "example", cwd: "~/private-path", provider: "codex", agent_profile: null,
    title: "private-title", title_state: null, turn_state: null,
    state: status === "running" ? "live" : "stopped", runtime_status: status,
    created_at: "2030-01-01T00:00:00Z", updated_at: "2030-01-01T00:00:00Z",
    closed_at: null, close_reason: null, summary: null,
  };
}

// A daemon that serves the session list and the board separately, and an access
// store where "tess" holds one grant for a deleted session and one for a live one.
async function cleanupFixture(t: TestContext) {
  const dir = mkdtempSync(join(tempRoot, "deleted-cleanup-"));
  const daemon = {
    sessions: [{ id: "live", incarnation: "inc-live" }] as CleanupSession[],
    sessionsMachine: "summit", boardMachine: "summit", boardStatus: 200, skipped: 0,
    extraRecords: [] as unknown[], sessionsBody: undefined as unknown,
    hits: [] as string[], onBoard: () => {},
  };
  const server = createServer((req, res) => {
    daemon.hits.push(req.url!);
    res.setHeader("content-type", "application/json");
    if (req.url === "/sessions") {
      res.end(JSON.stringify({ ok: true, data: { machine: daemon.sessionsMachine,
        sessions: daemon.sessionsBody ?? daemon.sessions.filter((session) => session.only !== "board")
          .map((session) => ({ id: session.id, status: session.status ?? "running", session_incarnation: session.incarnation })) } }));
      return;
    }
    daemon.onBoard();
    if (req.url !== "/board/v1" || daemon.boardStatus !== 200) {
      res.writeHead(daemon.boardStatus === 200 ? 404 : daemon.boardStatus);
      res.end(JSON.stringify({ ok: false, error: { code: "board-disabled" } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, data: { machine: daemon.boardMachine, board: {
      schema_version: "agent-session.board.v1", record_schema: "agent-session.board-record.v1",
      machine: daemon.boardMachine, skipped_count: daemon.skipped,
      records: [...daemon.sessions.filter((session) => session.only !== "sessions")
        .map((session) => cleanupBoardRecord(daemon.boardMachine, session)), ...daemon.extraRecords],
    } } }));
  });
  const { base } = await listenOnLoopback(server);
  const statePath = join(dir, "state.sqlite");
  const config = makeEdgeConfig({ openAccess: false, multiUser: true, accessDbPath: statePath,
    machines: [{ name: "summit", url: base, token: "upstream" }],
    principals: [
      { id: "tess", token: "client", machines: ["summit"], permissions: [] },
      { id: "dana", token: "client-dana", machines: ["summit"], permissions: [] },
    ],
  });
  const store = new AccessStore(statePath);
  t.after(() => { store.close(); closeServers(server); });
  const claim = (sessionId: string, incarnation = `inc-${sessionId}`, conversation = `thread-${sessionId}`, principalId = "tess", machine = "summit") =>
    store.claimSession({ principalId, machine, sessionId, incarnation, provider: "codex", providerSessionId: conversation });
  claim("deleted");
  claim("live");
  const planFile = join(dir, "private-plan.json");
  return {
    daemon, server, config, store, statePath, planFile, claim,
    held: (sessionId: string) => store.sessionGrant("summit", sessionId) !== undefined,
    dryRun: (withPlan = false) => cleanupDeletedOwnership(config, "tess", { machine: "summit", ...(withPlan ? { planFile } : {}) }),
    apply: () => cleanupDeletedOwnership(config, "tess", { machine: "summit", planFile, apply: true }),
  };
}

test("deleted-grant cleanup flags default to a dry run and applying needs a plan", () => {
  const flags = ["--principal", "tess", "--cleanup-deleted", "summit"];
  const plan = ["--plan-file", "plan.json"];
  assert.deepEqual(parseImportArgs(flags), { principalId: "tess", deletedCleanup: { machine: "summit", apply: false } });
  assert.deepEqual(parseImportArgs([...flags, ...plan]).deletedCleanup, { machine: "summit", planFile: "plan.json", apply: false });
  assert.deepEqual(parseImportArgs([...flags, ...plan, "--apply"]).deletedCleanup, { machine: "summit", planFile: "plan.json", apply: true });
  for (const invalid of [
    [...flags, "--apply"], [...flags, "--check"], [...flags, ...plan, "--apply", "--check"],
    [...flags, ...plan, "--apply", "--apply"], [...flags, "--machine", "summit"],
    ["--principal", "tess", "--apply"], ["--principal", "tess", ...plan],
    ["--principal", "tess", "--machine", "summit", "--revoke-session", "s", "--expected-incarnation", "i", "--apply"],
    ["--principal", "tess", "--machine", "summit", "--revoke-session", "s", "--expected-incarnation", "i", ...plan],
  ]) assert.throws(() => parseImportArgs(invalid), /exact scoped repair arguments are required/, invalid.join(" "));
});

test("deleted-grant cleanup without an apply request changes no grant", async (t) => {
  const f = await cleanupFixture(t);
  assert.deepEqual(await f.dryRun(), { checked: 2, eligible: 1, revoked: 0, skipped: 0 });
  assert.equal(f.held("deleted"), true);
  await assert.rejects(cleanupDeletedOwnership(f.config, "tess", { machine: "summit", apply: true }), /a cleanup plan file is required to apply/);
  assert.equal(f.held("deleted"), true);
});

test("applying a cleanup plan removes only the deleted session's grant", async (t) => {
  const f = await cleanupFixture(t);
  f.store.claimProvider("tess", "summit", "codex", "thread-deleted");
  f.store.claimHistory("tess", "summit", "history-deleted", "codex", "thread-deleted");
  f.claim("other-principal", undefined, undefined, "dana");
  f.claim("other-machine", undefined, undefined, "tess", "valley");
  for (const id of ["stopped", "missing", "unknown", "board-only", "list-only"]) f.claim(id);
  f.claim("replaced", "inc-old");
  f.daemon.sessions.push(
    { id: "stopped", incarnation: "inc-stopped", status: "stopped" },
    { id: "missing", incarnation: "inc-missing", status: "missing" },
    { id: "unknown", incarnation: "inc-unknown", status: "unknown" },
    { id: "replaced", incarnation: "inc-new" },
    { id: "board-only", incarnation: "inc-board-only", only: "board" },
    { id: "list-only", incarnation: "inc-list-only", only: "sessions" },
  );
  assert.deepEqual(await f.dryRun(true), { checked: 8, eligible: 1, revoked: 0, skipped: 0 });
  assert.deepEqual(await f.apply(), { checked: 8, eligible: 1, revoked: 1, skipped: 0 });
  assert.equal(f.held("deleted"), false);
  for (const id of ["live", "stopped", "missing", "unknown", "replaced", "board-only", "list-only", "other-principal"]) {
    assert.equal(f.held(id), true, id);
  }
  assert.notEqual(f.store.sessionGrant("valley", "other-machine"), undefined);
  assert.equal(f.store.ownsProvider("tess", "summit", "codex", "thread-deleted"), true);
  assert.equal(f.store.ownsHistory("tess", "summit", "history-deleted"), true);
});

test("applying a cleanup plan keeps a grant that changed or became eligible after the dry run", async (t) => {
  const f = await cleanupFixture(t);
  for (const id of ["new-incarnation", "new-conversation", "racing", "returned"]) f.claim(id);
  assert.equal((await f.dryRun(true)).eligible, 5);
  f.claim("new-incarnation", "inc-2");
  f.claim("new-conversation", "inc-new-conversation", "thread-2");
  f.claim("later");
  f.daemon.sessions.push({ id: "returned", incarnation: "inc-returned" });
  // This grant changes while the apply run reads the daemon.
  f.daemon.onBoard = () => f.claim("racing", "inc-2");
  assert.deepEqual(await f.apply(), { checked: 7, eligible: 5, revoked: 1, skipped: 4 });
  assert.equal(f.held("deleted"), false);
  for (const id of ["new-incarnation", "new-conversation", "racing", "returned", "later"]) assert.equal(f.held(id), true, id);
});

for (const [name, message, arrange] of [
  ["a skipped record", "daemon session inventory is incomplete", (f) => { f.daemon.skipped = 1; }],
  ["a record outside the contract", "daemon session inventory is incomplete", (f) => { f.daemon.extraRecords = [{ machine: "summit", session_id: "deleted" }]; }],
  ["a disabled board", "daemon session board is unavailable or invalid", (f) => { f.daemon.boardStatus = 404; }],
  ["a board that names another machine", "daemon session board is unavailable or invalid", (f) => { f.daemon.boardMachine = "valley"; }],
  ["a session list that names another machine", "daemon session inventory names another machine", (f) => { f.daemon.sessionsMachine = "valley"; }],
  ["a malformed session list", "daemon session inventory is invalid", (f) => { f.daemon.sessionsBody = [{}]; }],
  ["an empty inventory", "daemon session inventory is empty", (f) => { f.daemon.sessions = []; }],
  ["an unreachable machine", "daemon inventory request failed", (f) => { closeServers(f.server); }],
] as Array<[string, string, (f: Awaited<ReturnType<typeof cleanupFixture>>) => void]>) {
  test(`deleted-grant cleanup removes nothing and reports ${name}`, async (t) => {
    const f = await cleanupFixture(t);
    await f.dryRun(true);
    arrange(f);
    const refused = (error: unknown) => {
      assert.equal(importErrorMessage(error, "cleanup"), message);
      return true;
    };
    await assert.rejects(f.apply(), refused);
    assert.equal(f.held("deleted"), true);
    rmSync(f.planFile, { force: true });
    await assert.rejects(f.dryRun(true), refused);
    assert.equal(existsSync(f.planFile), false, "a refused dry run writes no plan");
  });
}

test("deleted-grant cleanup refuses a disabled machine before any daemon request", async (t) => {
  const f = await cleanupFixture(t);
  await f.dryRun(true);
  f.daemon.hits.length = 0;
  const inactive = { ...f.config, machines: f.config.machines.map((machine) => ({ ...machine, active: false })) };
  await assert.rejects(cleanupDeletedOwnership(inactive, "tess", { machine: "summit", planFile: f.planFile, apply: true }), /^Error: machine is disabled$/);
  const preferences = new MachinePreferencesStore(f.statePath);
  try { preferences.write("tess", "summit", false, "maintenance", "test"); } finally { preferences.close(); }
  await assert.rejects(f.dryRun(), /^Error: machine is disabled$/);
  await assert.rejects(f.apply(), /^Error: machine is disabled$/);
  assert.equal(importErrorMessage(new Error("machine is disabled"), "cleanup"), "machine is disabled");
  assert.deepEqual(f.daemon.hits, []);
  assert.equal(f.held("deleted"), true);
});

test("a cleanup plan is private and applies only to its own principal and machine", async (t) => {
  const f = await cleanupFixture(t);
  await f.dryRun(true);
  assert.equal(statSync(f.planFile).mode & 0o777, 0o600);
  const original = readFileSync(f.planFile, "utf8");
  await assert.rejects(f.dryRun(true), /cleanup plan file could not be created/);
  assert.equal(readFileSync(f.planFile, "utf8"), original);

  const unusable = async (label: string) => {
    await assert.rejects(f.apply(), /^Error: cleanup plan is not usable$/, label);
    assert.equal(f.held("deleted"), true, label);
  };
  await assert.rejects(cleanupDeletedOwnership(f.config, "dana", { machine: "summit", planFile: f.planFile, apply: true }), /cleanup plan is not usable/);
  chmodSync(f.planFile, 0o640);
  await unusable("group-readable");
  chmodSync(f.planFile, 0o600);
  for (const change of [{ machine: "valley" }, { schema_version: "other" }, { rows: [{ session_id: "deleted" }] }, { rows: null }]) {
    writeFileSync(f.planFile, JSON.stringify({ ...JSON.parse(original), ...change }));
    await unusable(JSON.stringify(change));
  }
  writeFileSync(f.planFile, "not json");
  await unusable("not json");
  const target = `${f.planFile}.target`;
  writeFileSync(target, original, { mode: 0o600 });
  rmSync(f.planFile);
  symlinkSync(target, f.planFile);
  await unusable("symlink");
  rmSync(f.planFile);
  await unusable("missing");
});

test("a failed cleanup keeps every grant and a removal ends replaced read history", async (t) => {
  const f = await cleanupFixture(t);
  f.claim("second-deleted");
  // "live" is the older session of the conversation that "newer" replaced it on.
  f.claim("newer", "inc-newer", "thread-live");
  f.store.addManagedGrant("tester-reader", "summit", "live", true);
  await f.dryRun(true);
  const db = new DatabaseSync(f.statePath);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON session_ownership WHEN OLD.session_id = 'second-deleted' BEGIN SELECT RAISE(ABORT, 'delete failed'); END");
  await assert.rejects(f.apply(), /delete failed/);
  for (const id of ["deleted", "second-deleted", "newer"]) assert.equal(f.held(id), true, id);
  assert.equal(f.store.managedGrants("tester-reader")[0]?.history, true);
  db.exec("DROP TRIGGER fail_delete");
  assert.deepEqual(await f.apply(), { checked: 4, eligible: 3, revoked: 3, skipped: 0 });
  assert.equal(f.store.managedGrants("tester-reader")[0]?.history, false);
});

test("the cleanup command prints counts and fixed messages only", async (t) => {
  const f = await cleanupFixture(t);
  const run = async (...args: string[]) => {
    const child = spawn(process.execPath, ["--conditions=source", new URL("../scripts/import-owner.ts", import.meta.url).pathname,
      "--principal", "tess", "--cleanup-deleted", "summit", ...args], {
      env: spawnChildEnv({
        AGENT_CONSOLE_STATE_DB: f.statePath,
        AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "summit", url: f.config.machines[0]!.url, token: "upstream" }]),
        AGENT_CONSOLE_PRINCIPALS: JSON.stringify([{ id: "tess", token: "client", machines: ["summit"], permissions: [] }]),
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const [code] = await once(child, "close");
    for (const secret of ["inc-", "thread-", "private-", "\"deleted\"", "\"live\"", f.planFile]) {
      assert.equal(`${stdout}${stderr}`.includes(secret), false, secret);
    }
    return { code, stdout, stderr };
  };
  const counts = (checked: number, eligible: number, revoked: number, skipped: number) =>
    `${JSON.stringify({ ok: true, data: { checked, eligible, revoked, skipped } })}\n`;
  const refusal = (error: string) => `${JSON.stringify({ ok: false, error })}\n`;
  assert.deepEqual(await run("--plan-file", f.planFile), { code: 0, stdout: counts(2, 1, 0, 0), stderr: "" });
  assert.deepEqual(await run("--plan-file", f.planFile), { code: 1, stdout: "", stderr: refusal("cleanup plan file could not be created") });
  f.daemon.skipped = 1;
  assert.deepEqual(await run("--plan-file", f.planFile, "--apply"), { code: 1, stdout: "", stderr: refusal("daemon session inventory is incomplete") });
  f.daemon.skipped = 0;
  assert.deepEqual(await run("--plan-file", f.planFile, "--apply"), { code: 0, stdout: counts(2, 1, 1, 0), stderr: "" });
  closeServers(f.server);
  assert.deepEqual(await run(), { code: 1, stdout: "", stderr: refusal("daemon inventory request failed") });
  assert.equal(importErrorMessage(new Error("private detail"), "cleanup"), "ownership cleanup failed");
});

test("operator repair claims one unowned running session and audits only successful apply", async () => {
  const flags = ["--principal", "tess", "--machine", "summit", "--repair-unowned", "orphan", "--expected-incarnation", "inc-1", "--operator", "operator-1"];
  let parsed: ReturnType<typeof parseImportArgs> | undefined;
  assert.doesNotThrow(() => { parsed = parseImportArgs([...flags, "--check"]); });
  assert.deepEqual(parsed, { principalId: "tess", unownedRepair: { machine: "summit", sessionId: "orphan", expectedIncarnation: "inc-1", operator: "operator-1", checkOnly: true } });
  for (const operator of ["", " ", "bad\nvalue", "x".repeat(65)]) {
    assert.throws(() => parseImportArgs([...flags.slice(0, -1), operator]));
  }
  assert.throws(() => parseImportArgs(flags.slice(0, -2)));
  const daemon = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, data: { sessions: [
      { id: "orphan", status: "running", session_incarnation: "inc-1" },
      { id: "owned", status: "running", session_incarnation: "inc-owned" },
      { id: "pending", status: "running", session_incarnation: "inc-pending" },
      { id: "stopped", status: "stopped", session_incarnation: "inc-stopped" },
      { id: "conflict", status: "running", session_incarnation: "inc-conflict", provider_resume: { provider: "codex", session_id: "provider-owned" } },
      { id: "attested", status: "running", session_incarnation: "inc-attested" },
      { id: "move-example", status: "running", session_incarnation: "inc-move" },
      { id: "audit-fail", status: "running", session_incarnation: "inc-audit" },
      { id: "same-attested", status: "running", session_incarnation: "inc-same" },
      { id: "move-same", status: "running", session_incarnation: "inc-same-move" },
    ] } }));
  });
  const address = await listenOnLoopback(daemon);
  const statePath = join(tempRoot, "operator-repair.sqlite");
  const config = makeEdgeConfig({ openAccess: false, multiUser: true, accessDbPath: statePath,
    machines: [{ name: "summit", url: address.base, token: "upstream" }],
    principals: [{ id: "tess", token: "client", machines: ["summit"], permissions: [] }],
  });
  const store = new AccessStore(statePath);
  store.claimSession({ principalId: "tess", machine: "summit", sessionId: "owned", incarnation: "inc-owned" });
  store.claimProvider("dana", "summit", "codex", "provider-owned");
  store.savePendingSessionClaim({ machine: "summit", sessionId: "pending", principalId: "tess", parentMachine: "summit", parentId: "parent", parentIncarnation: "parent-inc", operationId: "operation", startMark: {}, expiresAt: Date.now() + 60_000 });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(statePath);
  try {
    db.prepare(`INSERT INTO attested_create_fence (machine, session_id, operation_id, origin_machine, caller_id, caller_incarnation, owner, digest, created_epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("summit", "attested", "attested-op", "summit", "caller", "caller-inc", "dana", "digest", Math.floor(Date.now() / 1000) - 90000);
    db.prepare(`INSERT INTO attested_create_fence (machine, session_id, operation_id, origin_machine, caller_id, caller_incarnation, owner, digest, created_epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("summit", "same-attested", "same-op", "summit", "caller", "caller-inc", "tess", "digest", Math.floor(Date.now() / 1000));
    db.prepare(`INSERT INTO resume_move_receipt (machine, move_id, signer, owner, digest, proof_expires_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run("summit", "example", "signer", "dana", "digest", null);
    db.prepare(`INSERT INTO resume_move_receipt (machine, move_id, signer, owner, digest, proof_expires_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run("summit", "same", "signer", "tess", "digest", Math.floor(Date.now() / 1000) + 60);
    const { repairUnownedSession } = await import("../scripts/import-owner.ts");
    const scope = { machine: "summit", sessionId: "orphan", expectedIncarnation: "inc-1", operator: "operator-1" };
    await repairUnownedSession(config, "tess", { ...scope, checkOnly: true });
    assert.equal(store.sessionGrant("summit", "orphan"), undefined);
    assert.equal(db.prepare("SELECT count(*) AS n FROM ownership_repair_audit").get()?.n, 0);
    await repairUnownedSession(config, "tess", { ...scope, sessionId: "same-attested", expectedIncarnation: "inc-same", checkOnly: true });
    await repairUnownedSession(config, "tess", { ...scope, sessionId: "move-same", expectedIncarnation: "inc-same-move", checkOnly: true });
    for (const invalid of [
      { ...scope, sessionId: "owned", expectedIncarnation: "inc-owned" },
      { ...scope, sessionId: "pending", expectedIncarnation: "inc-pending" },
      { ...scope, sessionId: "conflict", expectedIncarnation: "inc-conflict" },
      { ...scope, sessionId: "attested", expectedIncarnation: "inc-attested" },
      { ...scope, sessionId: "move-example", expectedIncarnation: "inc-move" },
      { ...scope, sessionId: "stopped", expectedIncarnation: "inc-stopped" },
      { ...scope, expectedIncarnation: "stale" }, { ...scope, sessionId: "missing" },
      { ...scope, machine: "missing" }, { ...scope, operator: "bad\noperator" },
    ]) await assert.rejects(repairUnownedSession(config, "tess", invalid));
    assert.equal(db.prepare("SELECT count(*) AS n FROM ownership_repair_audit").get()?.n, 0);
    assert.equal(store.sessionGrant("summit", "conflict"), undefined);
    assert.equal(store.sessionGrant("summit", "attested"), undefined);
    assert.equal(store.sessionGrant("summit", "move-example"), undefined);
    db.exec("CREATE TRIGGER fail_repair_audit BEFORE INSERT ON ownership_repair_audit BEGIN SELECT RAISE(ABORT, 'audit refused'); END");
    await assert.rejects(repairUnownedSession(config, "tess", { ...scope, sessionId: "audit-fail", expectedIncarnation: "inc-audit" }));
    assert.equal(store.sessionGrant("summit", "audit-fail"), undefined);
    assert.equal(db.prepare("SELECT count(*) AS n FROM ownership_repair_audit").get()?.n, 0);
    db.exec("DROP TRIGGER fail_repair_audit");
    await repairUnownedSession(config, "tess", scope);
    assert.equal(store.ownsSession("tess", "summit", "orphan", "inc-1"), true);
    const rows = db.prepare("SELECT operator_id, principal_id, machine, session_id, old_incarnation, new_incarnation, result FROM ownership_repair_audit").all();
    assert.equal(rows.length, 1);
    assert.deepEqual({ ...rows[0] }, { operator_id: "operator-1", principal_id: "tess", machine: "summit", session_id: "orphan", old_incarnation: null, new_incarnation: "inc-1", result: "claimed" });
  } finally { db.close(); store.close(); closeServers(daemon); }
});
