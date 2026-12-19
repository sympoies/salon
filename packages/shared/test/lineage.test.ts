import { strict as assert } from "node:assert";
import { test } from "node:test";
import { projectPublicAgentSession } from "../src/api.ts";

// What an agent-session 1.47.11+ daemon reports for a session a coordinator
// started through Agent Console (nils-cli session-lineage-work-v2).
const parent = {
  machine: "moss", session_id: "boss-1", session_created_at: "2026-10-02T09:00:00Z", session_incarnation: "boss-inc",
};
const opener = { machine: "moss", session_id: "boss-0", session_created_at: "2026-10-01T09:00:00Z" };
const daemonSession = {
  id: "child-1",
  agent: "claude",
  status: "running",
  lineage: {
    schema_version: "agent-session.session-lineage.v2",
    machine: "cedar",
    opener,
    parent,
    parent_revision: 2,
    starter: { kind: "session", via: "console" },
    budget: null,
    host_only: "dropped",
  },
  work: {
    program: { provider: "github", repository: "example-org/agent-console", number: 2 },
    issues: [{ provider: "github", repository: "example-org/agent-console", number: 665 }],
    inherited: true,
    revision: 3,
  },
  lineage_adoption: { adopted_by: { ...opener, session_id: "boss-2" }, revision: 1, updated_at: "2026-10-02T12:00:00Z" },
  role: "coordinator",
};

for (const role of ["coordinator", "domain-coordinator", "custom.worker", "a".repeat(128)] as const) {
  test(`public session preserves the explicit ${role} resident role`, () => {
    assert.equal(projectPublicAgentSession({ ...daemonSession, role }).role, role);
  });
}

test("the public session keeps lineage, work, and role in their documented shape", () => {
  const session = projectPublicAgentSession(daemonSession);
  assert.deepEqual(session.lineage, {
    schema_version: "agent-session.session-lineage.v2",
    opener,
    parent,
    parent_revision: 2,
    starter: { kind: "session", via: "console" },
  });
  assert.deepEqual(session.work, daemonSession.work);
  assert.equal(Object.hasOwn(session, "lineage_adoption"), false, "adoption no longer exists");
  assert.equal(session.role, "coordinator");
  const rootSession = projectPublicAgentSession({
    ...daemonSession,
    lineage: { ...daemonSession.lineage, parent: null, opener: null, starter: { kind: "operator", via: "http" } },
    work: null,
    role: null,
  });
  assert.equal((rootSession.lineage as { parent: unknown }).parent, null);
  assert.equal(rootSession.work, null);
  assert.equal((rootSession.lineage as { opener: unknown }).opener, null);
  assert.equal(Object.hasOwn(rootSession, "role"), false, "no role is no field");
});

test("malformed lineage, work, or role is dropped, not half-projected", () => {
  const v1 = { schema_version: "agent-session.session-lineage.v1", parent, root: parent, depth: 1, starter: { kind: "session", via: "console" } };
  for (const lineage of [
    "root",
    v1,
    { ...daemonSession.lineage, parent_revision: -1 },
    { ...daemonSession.lineage, parent_revision: 1.5 },
    { ...daemonSession.lineage, opener: undefined },
    { ...daemonSession.lineage, parent: { machine: "moss" } },
    { ...daemonSession.lineage, opener: { machine: "moss" } },
    { ...daemonSession.lineage, starter: { kind: "session" } },
    { ...daemonSession.lineage, schema_version: 7 },
    { ...daemonSession.lineage, schema_version: "agent-session.session-lineage.v1" },
  ]) {
    assert.equal(Object.hasOwn(projectPublicAgentSession({ ...daemonSession, lineage }), "lineage"), false, JSON.stringify(lineage));
  }
  for (const work of [
    "a/b#1",
    { ...daemonSession.work, issues: "a/b#1" },
    { ...daemonSession.work, program: { provider: "github", repository: "a/b", number: "1" } },
  ]) {
    assert.equal(Object.hasOwn(projectPublicAgentSession({ ...daemonSession, work }), "work"), false, JSON.stringify(work));
  }
  for (const role of ["", "a".repeat(129), "bad role", "../escape", "a\nb", 7, {}, "worker/role"]) {
    assert.equal(Object.hasOwn(projectPublicAgentSession({ ...daemonSession, role }), "role"), false);
  }
  const legacy = projectPublicAgentSession({ id: "old", agent: "codex", status: "running" });
  for (const key of ["lineage", "work", "role"]) {
    assert.equal(Object.hasOwn(legacy, key), false, `a pre-lineage daemon reports no ${key}`);
  }
});
