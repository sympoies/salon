import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { AccessStore } from "../src/accessStore.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "agent-console-access-store-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

test("AccessStore persists exact session ownership without token coupling", () => {
  const path = join(tempRoot, "persist.sqlite");
  const first = new AccessStore(path);
  first.claimSession({
    principalId: "tess",
    machine: "summit",
    sessionId: "session-1",
    incarnation: "incarnation-1",
  });
  assert.equal(first.ownsSession("tess", "summit", "session-1", "incarnation-1"), true);
  assert.equal(first.sessionIncarnation("tess", "summit", "session-1"), "incarnation-1");
  assert.equal(first.sessionIncarnation("dana", "summit", "session-1"), undefined);
  assert.equal(first.ownsSession("dana", "summit", "session-1", "incarnation-1"), false);
  assert.equal(first.ownsSession("tess", "summit", "session-1", "replacement"), false);
  first.close();

  const reopened = new AccessStore(path);
  assert.equal(reopened.ownsSession("tess", "summit", "session-1", "incarnation-1"), true);
  assert.throws(() => reopened.claimSession({
    principalId: "dana",
    machine: "summit",
    sessionId: "session-1",
    incarnation: "incarnation-2",
  }));
  reopened.close();
});

test("legacy ownership rows migrate without silently acquiring a provider binding", () => {
  const path = join(tempRoot, "legacy.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE session_ownership (
      machine TEXT NOT NULL, session_id TEXT NOT NULL, incarnation TEXT NOT NULL,
      principal_id TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (machine, session_id)
    ) STRICT;
    INSERT INTO session_ownership (machine, session_id, incarnation, principal_id)
    VALUES ('summit', 'legacy-session', 'old-inc', 'tess');
  `);
  legacy.close();
  const store = new AccessStore(path);
  assert.equal(store.sessionGrant("summit", "legacy-session")?.launcher, null);
  store.claimProvider("tess", "summit", "codex", "provider-1");
  assert.equal(store.repairSessionIncarnation(
    "tess", "summit", "legacy-session", "old-inc", "new-inc", "codex", "provider-1",
  ), false);
  assert.equal(store.bindSessionProvider(
    "tess", "summit", "legacy-session", "old-inc", "codex", "provider-1",
    "2026-09-21T00:00:00Z",
  ), true);
  assert.equal(store.repairSessionIncarnation(
    "tess", "summit", "legacy-session", "old-inc", "new-inc", "codex", "provider-1",
    false, false, "2026-09-22T00:00:00Z",
  ), true);
  store.close();
  const reopened = new AccessStore(path);
  assert.equal(reopened.ownsSession("tess", "summit", "legacy-session", "new-inc"), true);
  reopened.close();
});

test("an existing store finds a confirmed service root by session, not by reading every confirmed start", t => {
  const path = join(tempRoot, "confirmed-starts.sqlite");
  const existing = new DatabaseSync(path);
  existing.exec(`
    CREATE TABLE service_start_confirmation (
      relay_machine TEXT NOT NULL, service_id TEXT NOT NULL, operation_id TEXT NOT NULL,
      machine TEXT NOT NULL, session_id TEXT NOT NULL, principal_id TEXT NOT NULL, incarnation TEXT NOT NULL,
      PRIMARY KEY (relay_machine, service_id, operation_id)
    ) STRICT;
    INSERT INTO service_start_confirmation VALUES
      ('summit', 'integration', 'op-1', 'cedar', 'root', 'tess', 'inc'),
      ('summit', 'integration', 'op-2', 'cedar', 'replaced', 'tess', 'old-inc');
  `);
  existing.close();

  const store = new AccessStore(path);
  t.after(() => store.close());
  for (const sessionId of ["root", "replaced", "unconfirmed"]) {
    store.claimSession({ principalId: "tess", machine: "cedar", sessionId, incarnation: "inc" });
  }
  const prepare = DatabaseSync.prototype.prepare;
  const plans: string[][] = [];
  const hook = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const plan = prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all("summit", "integration", "cedar", "root", "tess");
    plans.push(plan.map(row => String(row.detail)));
    return prepare.call(this, sql);
  });
  assert.equal(store.isConfirmedServiceRoot("summit", "integration", "cedar", "root", "tess"), true);
  hook.mock.restore();
  assert.equal(store.isConfirmedServiceRoot("summit", "integration", "cedar", "replaced", "tess"), false);
  assert.equal(store.isConfirmedServiceRoot("summit", "integration", "cedar", "unconfirmed", "tess"), false);

  assert.equal(plans.length, 1);
  assert.match(plans[0]!.join("\n"), /SEARCH c USING INDEX \S+ \(machine=\? AND session_id=\?\)/);
});

test("AccessStore maps provider and history identities to one principal", () => {
  const store = new AccessStore(join(tempRoot, "history.sqlite"));
  store.claimProvider("tess", "summit", "codex", "provider-1");
  assert.equal(store.ownsProvider("tess", "summit", "codex", "provider-1"), true);
  assert.equal(store.ownsProvider("dana", "summit", "codex", "provider-1"), false);
  assert.throws(() => store.claimProvider("dana", "summit", "codex", "provider-1"));

  store.claimHistory("tess", "summit", "history-1", "codex", "provider-1");
  assert.equal(store.ownsHistory("tess", "summit", "history-1"), true);
  assert.equal(store.ownsHistory("dana", "summit", "history-1"), false);
  store.close();
});

test("AccessStore advances only the exact owned session incarnation", () => {
  const store = new AccessStore(join(tempRoot, "advance.sqlite"));
  store.claimSession({
    principalId: "tess", machine: "summit", sessionId: "session-1", incarnation: "before",
  });
  assert.equal(store.advanceSessionIncarnation("dana", "summit", "session-1", "before", "after"), false);
  assert.equal(store.advanceSessionIncarnation("tess", "summit", "session-1", "wrong", "after"), false);
  assert.equal(store.advanceSessionIncarnation("tess", "summit", "session-1", "before", "after"), true);
  assert.equal(store.ownsSession("tess", "summit", "session-1", "before"), false);
  assert.equal(store.ownsSession("tess", "summit", "session-1", "after"), true);
  store.close();
});

test("AccessStore atomically advances the exact continuity binding", () => {
  const store = new AccessStore(join(tempRoot, "continuity-advance.sqlite"));
  store.claimSession({ principalId: "tess", machine: "summit", sessionId: "session-1", incarnation: "before", provider: "codex", providerSessionId: "old" });
  for (const args of [["dana", "summit", "session-1", "before", "old"], ["tess", "other", "session-1", "before", "old"],
    ["tess", "summit", "other", "before", "old"], ["tess", "summit", "session-1", "wrong", "old"],
    ["tess", "summit", "session-1", "before", "wrong"]]) {
    assert.equal(store.advanceSessionContinuity(args[0]!, args[1]!, args[2]!, args[3]!, args[4]!, "after", "new"), false);
  }
  assert.equal(store.advanceSessionContinuity("tess", "summit", "session-1", "before", "old", "after", "new"), true);
  assert.equal(store.advanceSessionContinuity("tess", "summit", "session-1", "before", "old", "raced", "other"), false);
  const grant = store.sessionGrant("summit", "session-1")!;
  assert.equal(grant.principalId, "tess");
  assert.equal(grant.incarnation, "after");
  assert.equal(grant.providerSessionId, "new");
  store.close();
});

/** `session-1` owned by tess on `previous`, after an older session whose managed reader has its history. */
function continuityStore(name: string, previous: string) {
  const path = join(tempRoot, `${name}.sqlite`);
  const store = new AccessStore(path);
  const claim = (principalId: string, sessionId: string, providerSessionId: string, machine = "summit", provider = "codex") =>
    store.claimSession({ principalId, machine, sessionId, incarnation: "before", provider, providerSessionId });
  claim("tess", "older", previous);
  store.addManagedGrant("reader", "summit", "older", true);
  claim("tess", "session-1", previous);
  const advance = (next: string) =>
    store.advanceSessionContinuity("tess", "summit", "session-1", "before", previous, "after", next);
  const rows = () => {
    const db = new DatabaseSync(path);
    try {
      return ["session_ownership", "provider_ownership", "service_start_confirmation", "read_grant"]
        .map(table => db.prepare(`SELECT * FROM ${table}`).all());
    } finally { db.close(); }
  };
  return { store, claim, advance, rows };
}

for (const held of ["provider ownership", "session grant"] as const) {
  test(`AccessStore changes no row when another principal holds the new conversation by ${held}`, () => {
    const f = continuityStore(`held-${held.replace(" ", "-")}`, "old");
    if (held === "provider ownership") f.store.claimProvider("dana", "summit", "codex", "new");
    else f.claim("dana", "other", "new");
    const before = f.rows();
    assert.equal(f.advance("new"), false);
    assert.deepEqual(f.rows(), before);
    f.store.close();
  });

  test(`AccessStore advances an unchanged conversation under another principal's ${held}`, () => {
    const f = continuityStore(`unchanged-${held.replace(" ", "-")}`, "old");
    if (held === "provider ownership") f.store.claimProvider("dana", "summit", "codex", "old");
    else f.claim("dana", "other", "old");
    assert.equal(f.advance("old"), true);
    assert.equal(f.store.sessionGrant("summit", "session-1")?.incarnation, "after");
    assert.equal(f.store.ownsProvider("tess", "summit", "codex", "old"), false);
    f.store.close();
  });
}

test("AccessStore advances past holders that do not conflict", () => {
  const f = continuityStore("unconflicted", "old");
  f.claim("tess", "sibling", "new");
  f.store.claimProvider("tess", "summit", "codex", "new");
  f.claim("dana", "elsewhere", "new", "cedar");
  f.claim("dana", "other-agent", "new", "summit", "claude");
  f.store.claimProvider("dana", "cedar", "codex", "new");
  f.store.claimProvider("dana", "summit", "claude", "new");
  assert.equal(f.advance("new"), true);
  assert.equal(f.store.sessionGrant("summit", "session-1")?.providerSessionId, "new");
  f.store.close();
});

test("AccessStore rolls back an ownership import when any identity conflicts", () => {
  const store = new AccessStore(join(tempRoot, "atomic-import.sqlite"));
  store.claimProvider("dana", "summit", "codex", "provider-1");
  assert.throws(() => store.claimImport({
    principalId: "tess",
    sessions: [{
      principalId: "tess",
      machine: "summit",
      sessionId: "session-1",
      incarnation: "incarnation-1",
    }],
    providers: [{ machine: "summit", provider: "codex", providerSessionId: "provider-1" }],
    histories: [],
  }));
  assert.equal(store.ownsSession("tess", "summit", "session-1", "incarnation-1"), false);
  store.close();
});

test("AccessStore keeps revisioned layouts isolated by principal", () => {
  const store = new AccessStore(join(tempRoot, "layout.sqlite"));
  assert.deepEqual(store.readLayout("tess"), { order: [], revision: 0 });
  assert.deepEqual(store.writeLayout("tess", ["summit:s1"], 0), {
    ok: true,
    order: ["summit:s1"],
    revision: 1,
  });
  assert.deepEqual(store.readLayout("dana"), { order: [], revision: 0 });
  assert.deepEqual(store.writeLayout("tess", ["summit:s2"], 0), {
    ok: false,
    order: ["summit:s1"],
    revision: 1,
  });
  store.close();
});

test("AccessStore keeps a recorded dispatcher through later claims of the same session", () => {
  const store = new AccessStore(join(tempRoot, "dispatcher.sqlite"));
  const dispatcher = { machine: "summit", sessionId: "legacy-root-session", repoName: "legacy-root" };
  store.claimSession({ principalId: "tess", machine: "cedar", sessionId: "child", incarnation: "inc-1", dispatcher });
  assert.deepEqual(store.sessionGrant("cedar", "child")?.dispatcher, dispatcher);
  store.claimSession({ principalId: "tess", machine: "cedar", sessionId: "child", incarnation: "inc-2" });
  assert.deepEqual(store.sessionGrant("cedar", "child")?.dispatcher, dispatcher);
  store.claimSession({ principalId: "tess", machine: "cedar", sessionId: "plain", incarnation: "inc-1" });
  assert.equal(store.sessionGrant("cedar", "plain")?.dispatcher, null);
  store.claimSession({
    principalId: "tess", machine: "cedar", sessionId: "no-repo", incarnation: "inc-1",
    dispatcher: { machine: "summit", sessionId: "other" },
  });
  assert.deepEqual(store.sessionGrant("cedar", "no-repo")?.dispatcher, { machine: "summit", sessionId: "other" });
  store.close();
});

test("history matches the latest owned session independently of grant tree marks", () => {
  const path = join(tempRoot, "provider-session.sqlite");
  const store = new AccessStore(path);
  try {
    const claim = (sessionId: string, extra = {}) => store.claimImport({
      principalId: "tess",
      sessions: [{ principalId: "tess", machine: "maple", sessionId, incarnation: `${sessionId}-inc`, provider: "claude", providerSessionId: `p-${sessionId.split("-")[0]}`, ...extra }],
      providers: [{ machine: "maple", provider: "claude", providerSessionId: `p-${sessionId.split("-")[0]}` }],
      histories: [],
    });
    claim("boss", { consoleRole: "coordinator" });
    claim("kid", { dispatcher: { machine: "maple", sessionId: "boss", repoName: "legacy-root" } });
    claim("boss-resumed");
    claim("kid-resumed");
    // CURRENT_TIMESTAMP has one-second resolution: make the resumes strictly newer.
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE session_ownership SET updated_at = '2999-01-01 00:00:00' WHERE session_id LIKE '%-resumed'").run();
    raw.close();
    assert.deepEqual({ ...store.providerSession("tess", "maple", "claude", "p-boss") },
      { session_id: "boss-resumed", incarnation: "boss-resumed-inc" });
    assert.equal(store.providerSession("tess", "maple", "claude", "p-kid")?.session_id, "kid-resumed");
    assert.equal(store.providerSession("dana", "maple", "claude", "p-kid"), undefined, "another principal finds nothing");
  } finally {
    store.close();
  }
});

test("AccessStore atomically preserves the original launcher across claims and reopen", () => {
  const path = join(tempRoot, "launcher.sqlite");
  const store = new AccessStore(path);
  const launcher = { machine: "hub", sessionId: "caller", repoName: "coordinator" };
  store.claimImport({ principalId: "tess", sessions: [{
    principalId: "tess", machine: "spoke", sessionId: "root", incarnation: "inc", launcher,
  }], providers: [], histories: [] });
  assert.deepEqual(store.sessionGrant("spoke", "root")?.launcher, launcher);
  store.claimSession({ principalId: "tess", machine: "spoke", sessionId: "root", incarnation: "inc-2", launcher: { machine: "other", sessionId: "later" } });
  assert.deepEqual(store.sessionGrant("spoke", "root")?.launcher, launcher);
  store.close();
  const reopened = new AccessStore(path);
  assert.deepEqual(reopened.sessionGrant("spoke", "root")?.launcher, launcher);
  reopened.close();
});
