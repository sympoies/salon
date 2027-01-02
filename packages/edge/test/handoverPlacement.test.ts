import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { chmodSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { AccessStore } from "../src/accessStore.ts";
import { loadConfig, type EdgeConfig, type PrincipalConfig } from "../src/config.ts";
import { HandoverAuthority } from "../src/handover/authority.ts";
import type { HandoverEvent } from "../src/handover/events.ts";
import { initializeHandoverEvidence, readHandoverStatus, type HandoverDirectories } from "../src/handover/evidence.ts";
import { insertEvent, journalHead } from "../src/handover/journal.ts";
import { ProtectedRecords } from "../src/handover/protectedRecord.ts";
import { createEdgeServer } from "../src/server.ts";
import { bound, HANDOVER, pairDirectories, predecessor, protectedTree } from "./support/handoverFixture.ts";
import { listenOnLoopback, makeEdgeConfig } from "./support.ts";

const uid = process.getuid!();
const DESIGNATION = "current-coordinator.json";
const PLACEMENT = "handover-placement.json";
const designation = { schema_version: "agent-session.current-coordinator.v1", coordinator: predecessor.identity };
const entry = { owner: "owner-1", participants: ["host-a", "host-b", "host-c"], excluded: ["host-z"] };
const placement = (revision: number, owners: unknown[] = [entry]) => ({ schema_version: "salon.handover-placement.v1", revision, owners });

const principal = (value: string, machines: string[], dispatchMachines: string[] = []): PrincipalConfig =>
  ({ id: value, token: `${value}-token`, machines, dispatchMachines, permissions: [] });
/** `host-c` is only a dispatch machine, and no daemon runs on any of these addresses. */
const config = (): EdgeConfig => makeEdgeConfig({
  multiUser: true, openAccess: false,
  machines: ["host-a", "host-b", "host-c", "host-d"].map(name => ({ name, url: "http://127.0.0.1:1", token: "machine-token" })),
  principals: [principal("owner-1", ["host-a", "host-b"], ["host-c"]), principal("owner-2", ["host-d"])],
});

function authorityFixture(t: TestContext) {
  const directories = pairDirectories(t);
  initializeHandoverEvidence(directories);
  const tree = protectedTree(t);
  const retained: string[] = [];
  const authority = new HandoverAuthority(directories, config(), { ownershipMachines: owner => owner === "owner-1" ? retained : [] }, tree.records);
  t.after(() => authority.close());
  return { directories, tree, retained, authority };
}
const gap = (failure: string) => (error: unknown) => {
  const { code, cause, failure: actual } = error as { code?: string; cause?: string; failure?: string };
  assert.deepEqual([code, cause, actual], ["handover-evidence-unavailable", "coverage-gap", failure]);
  return true;
};
const code = (expected: string) => (error: unknown) => {
  assert.equal((error as { code?: string }).code, expected);
  return true;
};

test("the designation is read again on every check", t => {
  const { directory, install, records } = protectedTree(t);
  assert.throws(() => records.currentCoordinator(), code("coordinator-record-missing"));
  install(DESIGNATION, designation);
  assert.deepEqual(records.currentCoordinator(), predecessor.identity);
  const resumed = { ...predecessor.identity, session_incarnation: "another-launch" };
  install(DESIGNATION, { ...designation, coordinator: resumed });
  assert.deepEqual(records.currentCoordinator(), resumed);
  rmSync(join(directory, DESIGNATION));
  assert.throws(() => records.currentCoordinator(), code("coordinator-record-missing"));
});

test("an unsafe or malformed protected file is refused by both readers", t => {
  const { authority, tree } = authorityFixture(t);
  const { root, parent, directory, install, records } = tree;
  const files = { [DESIGNATION]: designation, [PLACEMENT]: placement(1) };
  const assertBothRefused = (name: string): void => {
    assert.throws(() => records.currentCoordinator(), code("coordinator-record-invalid"), name);
    assert.throws(() => authority.participants("owner-1"), gap("placement-invalid"), name);
  };
  const restore = (): void => { for (const [name, content] of Object.entries(files)) install(name, content); };
  restore();

  for (const path of [root, parent, directory, join(directory, DESIGNATION), join(directory, PLACEMENT)]) {
    for (const mode of [0o775, 0o757]) {
      chmodSync(path, mode);
      if (path.endsWith(DESIGNATION)) assert.throws(() => records.currentCoordinator(), code("coordinator-record-invalid"));
      else if (path.endsWith(PLACEMENT)) assert.throws(() => authority.participants("owner-1"), gap("placement-invalid"));
      else assertBothRefused(`${path} ${mode}`);
    }
    chmodSync(path, path.endsWith(".json") ? 0o644 : 0o755);
  }

  const foreign = new ProtectedRecords(root, uid + 1);
  assert.throws(() => foreign.currentCoordinator(), code("coordinator-record-invalid"));

  renameSync(directory, join(parent, "real"));
  symlinkSync(join(parent, "real"), directory);
  assertBothRefused("linked directory");
  rmSync(directory);
  renameSync(join(parent, "real"), directory);

  const contents: Record<string, (content: object) => string | Buffer> = {
    "oversized file": content => JSON.stringify(content) + " ".repeat(256 * 1024),
    "malformed JSON": content => JSON.stringify(content).slice(0, -1),
    "unknown member": content => JSON.stringify({ ...content, note: "x" }),
    "duplicate member": content => '{"schema_version":"other",' + JSON.stringify(content).slice(1),
    "another schema": content => JSON.stringify({ ...content, schema_version: "other" }),
    "byte order mark": content => `\ufeff${JSON.stringify(content)}`,
    "invalid UTF-8": content => Buffer.from(JSON.stringify(content).replace("host-a", "host-\u00ff"), "latin1"),
  };
  for (const [name, encode] of Object.entries(contents)) {
    for (const [file, content] of Object.entries(files)) install(file, encode(content));
    assertBothRefused(name);
  }
  for (const file of Object.keys(files)) {
    install("target", files[file]);
    rmSync(join(directory, file));
    symlinkSync(join(directory, "target"), join(directory, file));
  }
  assertBothRefused("linked file");
  for (const file of Object.keys(files)) { rmSync(join(directory, file)); execFileSync("mkfifo", ["-m", "644", join(directory, file)]); }
  assertBothRefused("named pipe");

  for (const file of Object.keys(files)) rmSync(join(directory, file));
  restore();
  assert.deepEqual(records.currentCoordinator(), predecessor.identity);
  assert.deepEqual(authority.participants("owner-1").participants, entry.participants);
});

test("the designation limit is 4096 bytes", t => {
  const { install, records } = protectedTree(t);
  const text = JSON.stringify(designation);
  install(DESIGNATION, text.padEnd(4096));
  assert.deepEqual(records.currentCoordinator(), predecessor.identity);
  install(DESIGNATION, text.padEnd(4097));
  assert.throws(() => records.currentCoordinator(), code("coordinator-record-invalid"));
});

test("a placement must cover every machine that can hold a session of the owner", t => {
  const { authority, tree, retained } = authorityFixture(t);
  assert.throws(() => authority.participants("owner-1"), gap("placement-missing"));
  const refused: [string, object, string][] = [
    ["duplicate participant", { ...entry, participants: ["host-a", "host-b", "host-c", "host-a"] }, "placement-invalid"],
    ["machine in both lists", { ...entry, excluded: ["host-a"] }, "placement-invalid"],
    ["no participant", { ...entry, participants: [] }, "placement-invalid"],
    ["uncovered machine", { ...entry, participants: ["host-a", "host-c"] }, "machine-uncovered"],
    ["uncovered dispatch machine", { ...entry, participants: ["host-a", "host-b"] }, "machine-uncovered"],
    ["excluded usable machine", { ...entry, participants: ["host-a", "host-b"], excluded: ["host-c"] }, "machine-excluded"],
    ["unknown participant", { ...entry, participants: [...entry.participants, "host-typo"] }, "machine-unknown"],
  ];
  for (const [name, owner, failure] of refused) {
    tree.install(PLACEMENT, placement(1, [owner]));
    assert.throws(() => authority.participants("owner-1"), gap(failure), name);
  }
  tree.install(PLACEMENT, placement(1, [entry, entry]));
  assert.throws(() => authority.participants("owner-1"), gap("placement-invalid"), "duplicate owner");

  // None of the refused files was recorded, so the first accepted one can still have revision 1.
  tree.install(PLACEMENT, placement(1));
  assert.deepEqual(authority.participants("owner-1"), { placement_revision: 1, participants: entry.participants });

  // A former host has no configuration left, only a record. It cannot be left out or excluded.
  retained.push("host-old");
  assert.throws(() => authority.participants("owner-1"), gap("machine-uncovered"));
  tree.install(PLACEMENT, placement(2, [{ ...entry, excluded: ["host-old"] }]));
  assert.throws(() => authority.participants("owner-1"), gap("machine-excluded"));
  tree.install(PLACEMENT, placement(2, [{ ...entry, participants: [...entry.participants, "host-old"] }]));
  assert.equal(authority.participants("owner-1").placement_revision, 2);
});

test("only a listed owner can be handed over, and an unlisted owner does not block it", t => {
  const { authority, tree } = authorityFixture(t);
  tree.install(PLACEMENT, placement(1));
  assert.throws(() => authority.participants("owner-2"), gap("owner-not-listed"));
  assert.deepEqual(authority.participants("owner-1").participants, entry.participants);
  tree.install(PLACEMENT, placement(2, [entry, { ...entry, owner: "owner-unknown" }]));
  assert.throws(() => authority.participants("owner-unknown"), gap("owner-not-listed"));
});

test("changed content needs a higher revision, also after a restart", t => {
  const { authority, tree, directories } = authorityFixture(t);
  tree.install(PLACEMENT, placement(5));
  authority.participants("owner-1");
  authority.close();
  const sequence = () => { const db = new DatabaseSync(join(directories.journal, "handover-journal.sqlite"), { readOnly: true });
    try { return db.prepare("SELECT count(*) AS count FROM handover_events").get()!.count; } finally { db.close(); } };
  const before = sequence();

  tree.install(PLACEMENT, JSON.stringify(placement(5), null, 2));
  assert.equal(authority.participants("owner-1").placement_revision, 5, "another layout is the same content");
  tree.install(PLACEMENT, placement(5, [{ ...entry, excluded: [] }]));
  assert.throws(() => authority.participants("owner-1"), gap("revision-reused"));
  for (const content of [placement(4), placement(4, [{ ...entry, excluded: [] }])]) {
    tree.install(PLACEMENT, content);
    assert.throws(() => authority.participants("owner-1"), gap("revision-lower"));
  }
  assert.equal(sequence(), before);
  tree.install(PLACEMENT, placement(6, [{ ...entry, excluded: [] }]));
  assert.equal(authority.participants("owner-1").placement_revision, 6);
});

test("an open handover keeps its participants and accepts new ones", t => {
  const { authority, tree, directories } = authorityFixture(t);
  const wide = { ...entry, participants: [...entry.participants, "host-d"] };
  tree.install(PLACEMENT, placement(1, [wide]));
  const { participants } = authority.participants("owner-1");
  authority.evidence.append({ ...bound, payload: { ...bound.payload, participants: [...participants] } });
  authority.close();

  tree.install(PLACEMENT, placement(2));
  assert.throws(() => authority.participants("owner-1"), gap("participant-removed"));
  tree.install(PLACEMENT, placement(2, [{ ...entry, owner: "owner-2", participants: ["host-d"], excluded: [] }]));
  assert.throws(() => authority.participants("owner-2"), gap("participant-removed"), "the owner of an open handover is gone");

  // The witness fails while the handover gets its new set. The next use of the same revision completes it.
  const wider = { ...wide, excluded: [], participants: [...wide.participants, "host-z"] };
  tree.install(PLACEMENT, placement(2, [wide, { owner: "owner-2", participants: ["host-d"], excluded: [] }]));
  authority.participants("owner-1");
  const machines = [...config().machines, { name: "host-z", url: "http://127.0.0.1:1", token: "machine-token" }];
  const withZ = new HandoverAuthority(directories, { ...config(), machines }, { ownershipMachines: () => [] }, tree.records);
  t.after(() => withZ.close());
  authority.close();
  tree.install(PLACEMENT, placement(3, [wider]));
  const exec = DatabaseSync.prototype.exec;
  let commits = 0;
  DatabaseSync.prototype.exec = function (sql: string) {
    if (sql === "COMMIT" && ++commits === 3) throw new Error("synthetic disk failure");
    exec.call(this, sql);
  };
  try { assert.throws(() => withZ.participants("owner-1"), code("handover-evidence-unavailable")); }
  finally { DatabaseSync.prototype.exec = exec; }
  const recorded = () => withZ.evidence.events(HANDOVER).filter(event => event.kind === "participants-expanded").map(event => event.payload);
  assert.deepEqual(recorded(), []);
  withZ.participants("owner-1");
  withZ.participants("owner-1");
  assert.deepEqual(recorded(), [{ participants: wider.participants, placement_revision: 3 }]);

  tree.install(PLACEMENT, placement(4, [wide]));
  assert.throws(() => withZ.participants("owner-1"), gap("participant-removed"), "a participant added later is held too");
  withZ.evidence.append({ kind: "handover-closed", handover_id: HANDOVER, effect_id: null, payload: { reason: "predecessor-deleted" } });
  tree.install(PLACEMENT, placement(4));
  assert.equal(withZ.participants("owner-1").placement_revision, 4, "a closed handover no longer holds its participants");
});

test("a placement is refused for every owner while it would expand an open handover with an unchecked machine", t => {
  const { authority, tree, directories } = authorityFixture(t);
  const second = { owner: "owner-2", participants: ["host-d"], excluded: [] };
  const first = (...machines: string[]) => ({ ...entry, participants: [...entry.participants, ...machines] });
  tree.install(PLACEMENT, placement(1, [entry, second]));
  authority.participants("owner-1");
  authority.evidence.append({ ...bound, payload: { ...bound.payload, participants: entry.participants } });
  const sequence = () => readHandoverStatus(directories).last_sequence;
  const expansions = () => authority.evidence.events(HANDOVER).filter(event => event.kind === "participants-expanded").map(event => event.payload.placement_revision);

  // The owner with the correct entry asks first.
  const before = sequence();
  tree.install(PLACEMENT, placement(2, [first("host-typo"), second]));
  for (const owner of ["owner-2", "owner-1"]) assert.throws(() => authority.participants(owner), gap("machine-unknown"), owner);
  assert.equal(sequence(), before);
  tree.install(PLACEMENT, placement(3, [first("host-d"), second]));
  for (const owner of ["owner-2", "owner-1"]) assert.equal(authority.participants(owner).placement_revision, 3);
  assert.deepEqual(expansions(), [3]);

  // An edge that knows host-e stops between the two events. The next edge has no such machine.
  const machines = [...config().machines, { name: "host-e", url: "http://127.0.0.1:1", token: "machine-token" }];
  const wider = new HandoverAuthority(directories, { ...config(), machines }, { ownershipMachines: () => [] }, tree.records);
  t.after(() => wider.close());
  tree.install(PLACEMENT, placement(4, [first("host-d", "host-e"), second]));
  const exec = DatabaseSync.prototype.exec;
  let commits = 0;
  DatabaseSync.prototype.exec = function (sql: string) {
    if (sql === "COMMIT" && ++commits === 3) throw new Error("synthetic disk failure");
    exec.call(this, sql);
  };
  try { assert.throws(() => wider.participants("owner-2"), code("handover-evidence-unavailable")); }
  finally { DatabaseSync.prototype.exec = exec; }
  const interrupted = sequence();
  assert.throws(() => authority.participants("owner-2"), gap("machine-unknown"), "the recorded revision is checked too");
  assert.equal(sequence(), interrupted);
  assert.equal(wider.participants("owner-2").placement_revision, 4);
  assert.deepEqual(expansions(), [3, 4]);

  // A handover that needs no expansion is not checked, so a problem of its owner does not block the other one.
  assert.equal(authority.participants("owner-2").placement_revision, 4);
  // The handover holds host-e now, so the edge that does not know the machine accepts it too.
  assert.equal(authority.participants("owner-1").placement_revision, 4);
});

test("an open handover keeps a participant valid after its configuration and last record are gone", t => {
  const { authority, tree, retained } = authorityFixture(t);
  const second = { owner: "owner-2", participants: ["host-d"], excluded: [] };
  const old = { ...entry, participants: [...entry.participants, "host-old"] };
  retained.push("host-old");
  tree.install(PLACEMENT, placement(1, [old, second]));
  authority.participants("owner-1");
  retained.length = 0;
  assert.throws(() => authority.participants("owner-1"), gap("machine-unknown"), "no handover holds it");
  authority.evidence.append({ ...bound, payload: { ...bound.payload, participants: old.participants } });
  assert.deepEqual(authority.participants("owner-1"), { placement_revision: 1, participants: old.participants });
  tree.install(PLACEMENT, placement(2, [{ ...old, excluded: [] }, second]));
  assert.equal(authority.participants("owner-1").placement_revision, 2, "a new revision keeps it too");

  tree.install(PLACEMENT, placement(3, [entry, second]));
  assert.throws(() => authority.participants("owner-1"), gap("participant-removed"));
  tree.install(PLACEMENT, placement(3, [old, { ...second, participants: ["host-d", "host-old"] }]));
  assert.throws(() => authority.participants("owner-2"), gap("machine-unknown"), "the handover of another owner does not count");
  tree.install(PLACEMENT, placement(3, [old, second]));
  authority.evidence.append({ kind: "handover-closed", handover_id: HANDOVER, effect_id: null, payload: { reason: "predecessor-deleted" } });
  assert.throws(() => authority.participants("owner-1"), gap("machine-unknown"), "a closed handover holds nothing");
});

test("a late writer of an older placement cannot shrink an open handover", t => {
  const { authority, tree, directories } = authorityFixture(t);
  const wide = (...machines: string[]) => [{ ...entry, excluded: [], participants: [...entry.participants, ...machines] }];
  tree.install(PLACEMENT, placement(1));
  authority.participants("owner-1");
  authority.evidence.append({ ...bound, payload: { ...bound.payload, participants: entry.participants } });
  const machines = [...config().machines, { name: "host-e", url: "http://127.0.0.1:1", token: "machine-token" }];
  const other = new HandoverAuthority(directories, { ...config(), machines }, { ownershipMachines: () => [] }, tree.records);
  t.after(() => other.close());

  // A second edge accepts revision 3 right after this one has recorded revision 2.
  tree.install(PLACEMENT, placement(2, wide("host-d")));
  const exec = DatabaseSync.prototype.exec;
  let commits = 0;
  DatabaseSync.prototype.exec = function (sql: string) {
    exec.call(this, sql);
    if (sql !== "COMMIT" || ++commits !== 2) return;
    tree.install(PLACEMENT, placement(3, wide("host-d", "host-e")));
    other.participants("owner-1");
  };
  try { assert.throws(() => authority.participants("owner-1"), gap("revision-lower")); }
  finally { DatabaseSync.prototype.exec = exec; }
  const expansions = () => other.evidence.events(HANDOVER).filter(event => event.kind === "participants-expanded").map(event => event.payload.placement_revision);
  assert.deepEqual(expansions(), [3]);
  tree.install(PLACEMENT, placement(4, wide("host-d")));
  assert.throws(() => other.participants("owner-1"), gap("participant-removed"));

  const shrunk: HandoverEvent<"participants-expanded"> = { kind: "participants-expanded", handover_id: HANDOVER, effect_id: null,
    payload: { participants: wide("host-d")[0]!.participants, placement_revision: 4 } };
  assert.throws(() => other.evidence.append(shrunk), code("handover-record-invalid"));
  assert.equal(readHandoverStatus(directories).continuity, "proved");
  const journal = new DatabaseSync(join(directories.journal, "handover-journal.sqlite"));
  try { insertEvent(journal, journalHead(journal), shrunk); } finally { journal.close(); }
  assert.equal(readHandoverStatus(directories).continuity, "unavailable", "a replay refuses it too");
});

test("without continuity no placement is accepted", t => {
  const { authority, tree, directories } = authorityFixture(t);
  tree.install(PLACEMENT, placement(1));
  rmSync(join(directories.witness, "handover-witness.sqlite"));
  assert.throws(() => authority.participants("owner-1"), (error: { code?: string; cause?: string }) =>
    error.code === "handover-evidence-unavailable" && error.cause === "missing-evidence");
});

test("retained ownership names every machine of the owner, and no other owner's", t => {
  const store = new AccessStore(":memory:");
  t.after(() => store.close());
  assert.deepEqual(store.ownershipMachines("owner-1"), []);
  store.claimSession({ principalId: "owner-1", machine: "host-old", sessionId: "session-1", incarnation: "launch-1" });
  store.claimSession({ principalId: "owner-1", machine: "host-old", sessionId: "session-2", incarnation: "launch-2" });
  store.claimSession({ principalId: "owner-2", machine: "host-d", sessionId: "session-3", incarnation: "launch-3" });
  assert.deepEqual(store.ownershipMachines("owner-1"), ["host-old"]);
});

test("the switch is off by default, and its directories are ignored while it is off", () => {
  const env = {
    AGENT_CONSOLE_MACHINES: JSON.stringify([{ name: "host-a", url: "https://daemon.example.test", token: "operator" }]),
    AGENT_CONSOLE_PRINCIPALS: JSON.stringify([{ id: "owner-1", token: "browser", machines: ["host-a"], permissions: [] }]),
    AGENT_CONSOLE_STATE_DB: "/tmp/handover-config-test.sqlite",
  };
  const directories = { AGENT_CONSOLE_HANDOVER_JOURNAL_DIR: "/srv/journal", AGENT_CONSOLE_HANDOVER_WITNESS_DIR: "/srv/witness", AGENT_CONSOLE_HANDOVER_AUTHORITY_KEY: "relay-authority", AGENT_CONSOLE_HANDOVER_STAGE: "forward" };
  assert.equal(loadConfig(env).handover, null);
  assert.equal(loadConfig({ ...env, AGENT_CONSOLE_HANDOVER_JOURNAL_DIR: "relative" }).handover, null);
  assert.deepEqual(loadConfig({ ...env, ...directories, AGENT_CONSOLE_HANDOVER: "1" }).handover, { journal: "/srv/journal", witness: "/srv/witness", authorityKey: "relay-authority", stage: "forward" });
  for (const stage of [undefined, "", "backward", "reversible"]) {
    assert.throws(() => loadConfig({ ...env, ...directories, AGENT_CONSOLE_HANDOVER: "1", AGENT_CONSOLE_HANDOVER_STAGE: stage }), /AGENT_CONSOLE_HANDOVER_STAGE/);
  }
  assert.throws(() => loadConfig({ ...env, ...directories, AGENT_CONSOLE_HANDOVER: "1", AGENT_CONSOLE_HANDOVER_STAGE: "reversible" }), /cannot close a handover/);
  for (const key of ["", " ", "a".repeat(129), "line\nbreak"]) {
    assert.throws(() => loadConfig({ ...env, ...directories, AGENT_CONSOLE_HANDOVER: "1", AGENT_CONSOLE_HANDOVER_AUTHORITY_KEY: key }), /AGENT_CONSOLE_HANDOVER_AUTHORITY_KEY/);
    assert.equal(loadConfig({ ...env, AGENT_CONSOLE_HANDOVER_AUTHORITY_KEY: key }).handover, null);
  }
  assert.throws(() => loadConfig({ ...env, AGENT_CONSOLE_HANDOVER: "1" }), /must be absolute paths/);
  assert.throws(() => loadConfig({ ...env, ...directories, AGENT_CONSOLE_HANDOVER: "1", AGENT_CONSOLE_HANDOVER_WITNESS_DIR: "witness" }), /must be absolute paths/);
  assert.throws(() => loadConfig({ AGENT_CONSOLE_MACHINES: env.AGENT_CONSOLE_MACHINES, AGENT_CONSOLE_TOKEN: "token", ...directories, AGENT_CONSOLE_HANDOVER: "1" }),
    /requires AGENT_CONSOLE_PRINCIPALS/);
});

test("the edge opens the pair only when it is switched on, and serves without continuity", async t => {
  const directories = pairDirectories(t);
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  const start = async (handover: HandoverDirectories | null, name: string) => {
    const server = createEdgeServer({ ...config(), accessDbPath: join(directories.root, `${name}.sqlite`),
      handover: handover && { ...handover, authorityKey: "relay-authority", stage: "forward" } });
    try {
      const { base } = await listenOnLoopback(server);
      assert.equal((await fetch(`${base}/api/auth/status`)).ok, true);
      return readdirSync(directories.journal).sort();
    } finally { await server.shutdown(); }
  };
  const evidenceWarnings = () => warnings.splice(0).filter(line => line.includes("handover"));

  assert.deepEqual(await start(directories, "missing"), []);
  assert.deepEqual(evidenceWarnings(), ['{"code":"handover-evidence-unavailable","cause":"missing-evidence","failure":"missing"}']);

  initializeHandoverEvidence(directories);
  assert.deepEqual(await start(null, "off"), ["handover-journal.sqlite"], "nothing opened the journal");
  assert.deepEqual(await start(directories, "on"), ["handover-journal.sqlite", "handover-journal.sqlite-shm", "handover-journal.sqlite-wal"]);
  assert.deepEqual(readdirSync(directories.journal), ["handover-journal.sqlite"], "shutdown closed the journal");
  assert.deepEqual(evidenceWarnings(), []);

  const alias = join(directories.root, "alias");
  symlinkSync(directories.journal, alias);
  for (const witness of [directories.journal, alias]) {
    assert.throws(() => createEdgeServer({ ...config(), handover: { journal: directories.journal, witness, authorityKey: "relay-authority", stage: "forward" } }), /must be different directories/);
  }
});
