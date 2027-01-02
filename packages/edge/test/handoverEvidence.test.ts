import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { HandoverEvent } from "../src/handover/events.ts";
import { HandoverEvidence, initializeHandoverEvidence, readHandoverStatus, type HandoverDirectories } from "../src/handover/evidence.ts";
import { bound, HANDOVER, id, opened, pairDirectories, predecessor, preparedPair, REQUEST, requested, successor } from "./support/handoverFixture.ts";

const cli = fileURLToPath(new URL("../scripts/handover.ts", import.meta.url));
const writer = fileURLToPath(new URL("./support/handoverWriter.ts", import.meta.url));
const node = ["--conditions=source"];
const EFFECT = id(100);
const LATER = [id(101), id(102), id(103)];

const journalFile = (directories: HandoverDirectories) => join(directories.journal, "handover-journal.sqlite");
const witnessFile = (directories: HandoverDirectories) => join(directories.witness, "handover-witness.sqlite");
const runCli = (...args: string[]) => spawnSync(process.execPath, [...node, cli, ...args], { encoding: "utf8" });
const pairArgs = (directories: HandoverDirectories) => ["--journal-dir", directories.journal, "--witness-dir", directories.witness];

function using<T>(directories: HandoverDirectories, run: (evidence: HandoverEvidence) => T): T {
  const evidence = new HandoverEvidence(directories);
  try { return run(evidence); } finally { evidence.close(); }
}
function edit(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try { db.exec(sql); } finally { db.close(); }
}
const refusal = (code: string) => (error: unknown) => {
  assert.equal((error as { code?: string }).code, code);
  return true;
};
function unavailable(error: unknown): boolean {
  assert.equal((error as { code?: string }).code, "handover-evidence-unavailable");
  assert.equal((error as { cause?: string }).cause, "missing-evidence");
  return true;
}
/** Commits one decision in a process that is killed right after the commit of the named database. */
function crash(directories: HandoverDirectories, database: "journal" | "witness", effect: string): void {
  const child = spawnSync(process.execPath, [...node, writer, directories.journal, directories.witness, "crash", database, effect], { encoding: "utf8" });
  assert.equal(child.signal, "SIGKILL", child.stderr);
}
/** Every new effect, commit and abort is refused, and the reason is the expected one. */
function assertRefused(directories: HandoverDirectories, failure: string): void {
  assert.equal(readHandoverStatus(directories).failure, failure);
  using(directories, evidence => {
    assert.throws(() => evidence.verify(), unavailable);
    assert.throws(() => evidence.append(opened(id(500))), unavailable);
    assert.throws(() => evidence.decide(HANDOVER, EFFECT, "commit"), unavailable);
    assert.throws(() => evidence.decide(HANDOVER, EFFECT, "abort"), unavailable);
  });
}

test("init creates one private pair and refuses when either file exists", t => {
  const directories = pairDirectories(t);
  const created = runCli("init", ...pairArgs(directories));
  assert.equal(created.status, 0, created.stderr);
  const { journal_id } = JSON.parse(created.stdout) as { journal_id: string };
  for (const file of [journalFile(directories), witnessFile(directories)]) assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual({ ...readHandoverStatus(directories), last_digest: null },
    { journal_id, last_sequence: 1, last_digest: null, continuity: "proved", failure: null });

  for (const kept of [journalFile(directories), witnessFile(directories)]) {
    const other = kept === journalFile(directories) ? witnessFile(directories) : journalFile(directories);
    renameSync(other, join(directories.root, "moved"));
    const before = readFileSync(kept);
    const again = runCli("init", ...pairArgs(directories));
    assert.deepEqual([again.status, again.stderr], [1, '{"code":"handover-evidence-exists"}\n']);
    assert.deepEqual(readFileSync(kept), before);
    assert.equal(existsSync(other), false);
    renameSync(join(directories.root, "moved"), other);
  }
});

test("init refuses one directory for both files, and a directory that others can write", t => {
  const directories = pairDirectories(t);
  const alias = join(directories.root, "alias");
  symlinkSync(directories.journal, alias);
  assert.throws(() => initializeHandoverEvidence({ journal: directories.journal, witness: alias }), refusal("handover-directories-not-separate"));
  chmodSync(directories.witness, 0o770);
  assert.throws(() => initializeHandoverEvidence(directories), refusal("handover-directory-unsafe"));
  assert.deepEqual([readdirSync(directories.journal), readdirSync(directories.witness)], [[], []]);
});

test("opening a pair never creates it", t => {
  const directories = pairDirectories(t);
  assertRefused(directories, "missing");
  assert.deepEqual([readdirSync(directories.journal), readdirSync(directories.witness)], [[], []]);
  assertRefused({ journal: join(directories.root, "unmounted"), witness: directories.witness }, "missing");
});

test("a file that others can read or that is a link is refused and left unchanged", t => {
  const directories = preparedPair(t, [EFFECT]);
  const moved = join(directories.root, "moved");
  for (const path of [journalFile(directories), witnessFile(directories)]) {
    const before = readFileSync(path);
    chmodSync(path, 0o640);
    assertRefused(directories, "unreadable");
    assert.equal(statSync(path).mode & 0o777, 0o640);
    chmodSync(path, 0o600);

    renameSync(path, moved);
    symlinkSync(moved, path);
    assertRefused(directories, "unreadable");
    rmSync(path);
    renameSync(moved, path);
    assert.deepEqual(readFileSync(path), before);

    using(directories, evidence => {
      evidence.verify();
      chmodSync(path, 0o640);
      assert.throws(() => evidence.decide(HANDOVER, EFFECT, "commit"), unavailable, "also while the pair is open");
      chmodSync(path, 0o600);
    });
  }
  assert.equal(readHandoverStatus(directories).continuity, "proved");
});

test("an existing pair in a directory that others can write is refused, and its journal is not copied", t => {
  const directories = preparedPair(t, [EFFECT]);
  const output = join(directories.root, "copy.sqlite");
  for (const path of [directories.journal, directories.witness]) {
    chmodSync(path, 0o770);
    assert.throws(() => readHandoverStatus(directories), refusal("handover-directory-unsafe"));
    using(directories, evidence => assert.throws(() => evidence.decide(HANDOVER, EFFECT, "commit"), unavailable));
    if (path === directories.journal) {
      const backup = runCli("backup", "--journal-dir", path, "--output", output);
      assert.deepEqual([backup.status, backup.stderr], [1, '{"code":"handover-directory-unsafe"}\n']);
      assert.equal(existsSync(output), false);
    }
    chmodSync(path, 0o700);
  }
  assert.equal(readHandoverStatus(directories).continuity, "proved");
});

for (const [name, continuity] of [["journal", "recoverable"], ["witness", "proved"]] as const) {
  test(`a process killed after the ${name} commit keeps the decision`, t => {
    const directories = preparedPair(t, [EFFECT, ...LATER]);
    const before = readHandoverStatus(directories).last_sequence!;
    crash(directories, name, EFFECT);

    const status = JSON.parse(runCli("status", ...pairArgs(directories)).stdout) as { last_sequence: number; continuity: string };
    assert.deepEqual([status.last_sequence, status.continuity], [before + 1, continuity]);
    using(directories, evidence => {
      assert.throws(() => evidence.decide(HANDOVER, EFFECT, "abort"), refusal("handover-decision-conflict"));
      assert.deepEqual(evidence.decide(HANDOVER, EFFECT, "commit"), { sequence: before + 1, result: "commit", reason: null });
      assert.equal(evidence.decide(HANDOVER, LATER[0]!, "abort").sequence, before + 2);
    });
    assert.equal(readHandoverStatus(directories).continuity, "proved");
  });
}

test("a second crash right after a recovery still leaves the journal only one row ahead", t => {
  const directories = preparedPair(t, [EFFECT, ...LATER]);
  for (const effect of [EFFECT, LATER[0]!]) crash(directories, "journal", effect);
  assert.equal(readHandoverStatus(directories).continuity, "recoverable");
  using(directories, evidence => {
    for (const effect of [EFFECT, LATER[0]!]) assert.throws(() => evidence.decide(HANDOVER, effect, "abort"), refusal("handover-decision-conflict"));
  });
});

test("a failed witness commit reports no success, and the next use compares the files again", t => {
  const directories = preparedPair(t, [EFFECT]);
  const exec = DatabaseSync.prototype.exec;
  t.after(() => { DatabaseSync.prototype.exec = exec; });
  using(directories, evidence => {
    evidence.verify();
    let commits = 0;
    DatabaseSync.prototype.exec = function (sql: string) {
      if (sql === "COMMIT" && ++commits === 2) throw new Error("synthetic disk failure");
      exec.call(this, sql);
    };
    assert.throws(() => evidence.decide(HANDOVER, EFFECT, "commit"), unavailable);
    DatabaseSync.prototype.exec = exec;
    assert.equal(readHandoverStatus(directories).continuity, "recoverable");
    assert.throws(() => evidence.decide(HANDOVER, EFFECT, "abort"), refusal("handover-decision-conflict"));
    assert.equal(evidence.decide(HANDOVER, EFFECT, "commit").result, "commit");
  });
});

test("a restored witness is accepted one row behind and refused two rows behind", t => {
  const directories = preparedPair(t, [EFFECT, ...LATER]);
  const copy = join(directories.root, "witness-copy");
  copyFileSync(witnessFile(directories), copy);
  using(directories, evidence => evidence.decide(HANDOVER, EFFECT, "abort", "lifecycle-changed"));
  copyFileSync(copy, witnessFile(directories));
  assert.equal(readHandoverStatus(directories).continuity, "recoverable");
  using(directories, evidence => {
    assert.throws(() => evidence.decide(HANDOVER, EFFECT, "commit"), refusal("handover-decision-conflict"));
    assert.equal(evidence.decide(HANDOVER, EFFECT, "abort").reason, "lifecycle-changed");
    evidence.decide(HANDOVER, LATER[0]!, "commit");
  });
  copyFileSync(copy, witnessFile(directories));
  assertRefused(directories, "journal-ahead");
});

test("an older journal is refused, and a current backup is accepted", t => {
  const directories = preparedPair(t, [EFFECT]);
  const backup = join(directories.root, "backup.sqlite");
  assert.equal(runCli("backup", "--journal-dir", directories.journal, "--output", backup).status, 0);
  rmSync(journalFile(directories));
  copyFileSync(backup, journalFile(directories));
  using(directories, evidence => {
    evidence.decide(HANDOVER, EFFECT, "commit");
    const db = new DatabaseSync(journalFile(directories), { readOnly: true });
    try { assert.equal(db.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal"); } finally { db.close(); }
  });
  copyFileSync(backup, journalFile(directories));
  assertRefused(directories, "journal-behind");
});

test("a swapped pair and a journal with another history are refused", t => {
  const first = preparedPair(t, [EFFECT]);
  const second = preparedPair(t, [EFFECT]);
  assertRefused({ journal: first.journal, witness: second.witness }, "different-journal");

  const fork = { journal: join(first.root, "fork-journal"), witness: join(first.root, "fork-witness") };
  for (const path of [fork.journal, fork.witness]) mkdirSync(path, { mode: 0o700 });
  copyFileSync(journalFile(first), journalFile(fork));
  copyFileSync(witnessFile(first), witnessFile(fork));
  const sequence = using(first, evidence => evidence.append(opened(LATER[0]!)));
  using(fork, evidence => evidence.append(opened(LATER[1]!)));
  assertRefused({ journal: fork.journal, witness: first.witness }, "digest-mismatch");
  // One row ahead is accepted only when the row before it is the one that the witness has.
  using(fork, evidence => evidence.append(opened(LATER[2]!)));
  assertRefused({ journal: fork.journal, witness: first.witness }, "digest-mismatch");

  // A row with a valid digest from the other history still breaks the row after it.
  using(first, evidence => evidence.append(opened(id(300))));
  edit(journalFile(first), `ATTACH '${journalFile(fork)}' AS fork;
    UPDATE handover_events SET (digest,effect_id,payload,recorded_at)=
      (SELECT digest,effect_id,payload,recorded_at FROM fork.handover_events WHERE sequence=${sequence}) WHERE sequence=${sequence}`);
  assertRefused(first, "digest-mismatch");
});

for (const [name, file] of [["journal", journalFile], ["witness", witnessFile]] as const) {
  test(`a missing, empty or truncated ${name} is refused and stays as it was found`, t => {
    const directories = preparedPair(t, [EFFECT]);
    const path = file(directories);
    const original = readFileSync(path);
    rmSync(path);
    assertRefused(directories, "missing");
    assert.equal(existsSync(path), false);

    writeFileSync(path, "", { mode: 0o600 });
    assertRefused(directories, "unreadable");
    assert.equal(statSync(path).size, 0);

    writeFileSync(path, original);
    truncateSync(path, 4096);
    assertRefused(directories, "unreadable");

    writeFileSync(path, original);
    edit(path, `DELETE FROM ${name === "journal" ? "handover_events" : "handover_witness"}`);
    assertRefused(directories, "unreadable");

    writeFileSync(path, original);
    using(directories, evidence => evidence.verify());
  });
}

test("a file that goes away while the pair is open is refused", t => {
  const directories = preparedPair(t, [EFFECT]);
  using(directories, evidence => {
    evidence.verify();
    for (const file of [journalFile(directories), witnessFile(directories)]) {
      renameSync(file, join(directories.root, "moved"));
      assert.throws(() => evidence.decide(HANDOVER, EFFECT, "commit"), unavailable);
      renameSync(join(directories.root, "moved"), file);
      evidence.verify();
    }
  });
});

test("an edited, removed or reordered journal row is detected, also while the pair is open", t => {
  const directories = preparedPair(t, [EFFECT, ...LATER]);
  using(directories, evidence => evidence.decide(HANDOVER, EFFECT, "commit"));
  const original = readFileSync(journalFile(directories));
  const edits = {
    "edited payload": `UPDATE handover_events SET payload=replace(payload,'"commit"','"abort"') WHERE kind='effect-decided'`,
    "edited time": "UPDATE handover_events SET recorded_at=recorded_at+1 WHERE sequence=3",
    "removed row": "DELETE FROM handover_events WHERE sequence=4",
    "removed and renumbered row": "DELETE FROM handover_events WHERE sequence=4; UPDATE handover_events SET sequence=sequence-1 WHERE sequence>4",
    "reordered rows": `UPDATE handover_events SET sequence=1000 WHERE sequence=4; UPDATE handover_events SET sequence=4 WHERE sequence=5;
      UPDATE handover_events SET sequence=5 WHERE sequence=1000`,
  };
  for (const [name, sql] of Object.entries(edits)) {
    using(directories, evidence => {
      evidence.verify();
      edit(journalFile(directories), sql);
      assert.throws(() => evidence.append(opened(id(500))), unavailable, name);
    });
    assertRefused(directories, "digest-mismatch");
    writeFileSync(journalFile(directories), original);
  }
  using(directories, evidence => evidence.verify());
  edit(witnessFile(directories), "UPDATE handover_decisions SET result='abort'");
  assertRefused(directories, "digest-mismatch");
});

test("two processes that decide the same effects agree on one decision each", async t => {
  const effects = Array.from({ length: 20 }, (_, index) => id(200 + index));
  const directories = preparedPair(t, effects);
  const before = readHandoverStatus(directories).last_sequence!;
  const [commits, aborts] = await Promise.all((["commit", "abort"] as const).map(async result => {
    const child = spawn(process.execPath, [...node, writer, directories.journal, directories.witness, "race", result, ...effects],
      { stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
    await once(child, "close");
    return JSON.parse(output) as string[];
  }));
  for (const index of effects.keys()) {
    assert.ok(["commit handover-decision-conflict", "handover-decision-conflict abort"].includes(`${commits![index]} ${aborts![index]}`));
  }
  const status = readHandoverStatus(directories);
  assert.deepEqual([status.last_sequence, status.continuity], [before + effects.length, "proved"]);
});

test("a repeat returns the recorded event, and the same key with other content is refused", t => {
  const directories = preparedPair(t, [EFFECT]);
  const other = id(3);
  using(directories, evidence => {
    const last = readHandoverStatus(directories).last_sequence!;
    assert.equal(evidence.append(opened(EFFECT)), last);
    assert.throws(() => evidence.append({ ...requested, payload: { ...requested.payload, request_sha256: "b".repeat(64) } }), refusal("handover-binding-conflict"));
    // A request key and an effect each belong to one handover.
    evidence.append({ ...bound, handover_id: other });
    assert.throws(() => evidence.append({ ...requested, handover_id: other }), refusal("handover-binding-conflict"));
    assert.throws(() => evidence.decide(other, EFFECT, "commit"), refusal("handover-record-invalid"));
    assert.throws(() => evidence.decide(HANDOVER, id(999), "commit"), refusal("handover-record-invalid"));
    assert.throws(() => evidence.append({ kind: "effect-decided", handover_id: HANDOVER, effect_id: EFFECT, payload: { result: "commit", reason: null } }),
      refusal("handover-record-invalid"));
    assert.equal(readHandoverStatus(directories).last_sequence, last + 1);
  });
});

test("every record of the contract is read back unchanged after a restart", t => {
  const directories = preparedPair(t, [EFFECT, ...LATER]);
  const childEffect = LATER[0]!;
  const address = { machine: "host-a", session_id: "successor", session_incarnation: "successor-launch" };
  const ready = { ...successor, role: "domain-coordinator", display_revision: "0", lifecycle_managed: null, stopped: false, ready: true };
  const records: HandoverEvent[] = [
    { kind: "participants-expanded", handover_id: HANDOVER, effect_id: null, payload: { participants: ["host-a", "host-b", "host-c"], placement_revision: 2 } },
    { kind: "batch-recorded", handover_id: HANDOVER, effect_id: null, payload: { request_id: REQUEST, rows: [], unresolved: false } },
    { kind: "endpoint-resumed", handover_id: HANDOVER, effect_id: null, payload: {
      endpoint: "successor", position: 1, from: successor, to: { ...successor, runtime_generation: "2" }, outcome: "failed-restored",
      restored: successor, launch_state: null,
    } },
    { kind: "effect-reserved", handover_id: HANDOVER, effect_id: EFFECT, payload: {
      reservations: [{ machine: "host-a", lifecycle_enforced: false, runtimes: [ready] }], parent_before: null,
      delivery: {
        destination_message_id: id(9001), original_message_id: id(9000), body_sha256: "d".repeat(64), expires_at_epoch: 1_800_000_000,
        kind: "return", already_forwarded: false, forward_effect_id: LATER[1]!, reply_copy_id: null,
        carries: [{ message_id: id(9001), from: address, to: { ...address, session_incarnation: "successor-relaunch" },
          controller: address, source_revision: "2", transferred_at_epoch: 1_790_000_000 }],
      },
    } },
    { kind: "effect-opened", handover_id: HANDOVER, effect_id: id(110), payload: {
      request_id: REQUEST, direction: "rollback", source: successor, destination: predecessor,
      target: { kind: "child", child: predecessor.identity, runtime_generation: "3", if_revision: "0" },
    } },
    { kind: "effect-opened", handover_id: HANDOVER, effect_id: id(111), payload: {
      request_id: REQUEST, direction: "forward", source: predecessor, destination: successor, target: { kind: "scan", placement_revision: 2 },
    } },
    { kind: "rollback-bound", handover_id: HANDOVER, effect_id: null, payload: { predecessor, successor } },
  ];
  const settled: HandoverEvent[] = [
    { kind: "effect-settled", handover_id: HANDOVER, effect_id: EFFECT, payload: { machine: "host-b", state: "committed", lineage: null,
      receipt: { message_id: id(9001), recipient: address, persisted_at_epoch: 1_790_000_001, notification_suppressed: true } } },
    { kind: "effect-settled", handover_id: HANDOVER, effect_id: childEffect, payload: { machine: "host-b", state: "committed", receipt: null,
      lineage: { parent: successor.identity, parent_revision: "18446744073709551615" } } },
    { kind: "handover-closed", handover_id: HANDOVER, effect_id: null, payload: { reason: "rollback-complete" } },
  ];
  using(directories, evidence => {
    evidence.append({ kind: "placement-accepted", handover_id: null, effect_id: null, payload: {
      placement_revision: 1, placement_sha256: "c".repeat(64), owners: [{ owner: "owner-1", participants: ["host-a", "host-b"], excluded: ["host-c"] }],
    } });
    for (const event of records) evidence.append(event);
    assert.throws(() => evidence.append(settled[0]!), refusal("handover-record-invalid"), "a receipt needs a decision");
    for (const effect of [EFFECT, childEffect]) evidence.decide(HANDOVER, effect, "commit");
    for (const event of settled) evidence.append(event);
  });
  using(directories, evidence => {
    const stored = evidence.events(HANDOVER).map(({ sequence: _, ...event }) => event).filter(event => event.kind !== "effect-decided");
    assert.deepEqual(stored, [bound, requested, opened(EFFECT), ...LATER.map(opened), ...records, ...settled]);
  });
});

test("no record accepts message text, a credential, a path or an unknown member", t => {
  const directories = preparedPair(t, [EFFECT]);
  const marker = "synthetic secret /var/lib/example";
  const attempts: unknown[] = [
    { ...opened(id(300)), payload: { ...opened(id(300)).payload, body: marker } },
    { ...bound, handover_id: id(4), payload: { ...bound.payload, predecessor: { ...predecessor, subject: marker } } },
    { ...bound, handover_id: id(4), payload: { ...bound.payload, successor: { ...successor, runtime_generation: 1 } } },
    { ...requested, payload: { ...requested.payload, request_id: id(5), caller: { ...predecessor.identity, session_id: marker } } },
    { ...opened(id(300)), kind: marker },
    opened(marker),
  ];
  using(directories, evidence => {
    for (const attempt of attempts) {
      assert.throws(() => evidence.append(attempt as HandoverEvent), (error: Error & { code?: string }) =>
        error.code === "handover-record-invalid" && !error.message.includes(marker));
    }
    assert.throws(() => evidence.decide(HANDOVER, EFFECT, "abort", marker), refusal("handover-record-invalid"));
    for (const directory of [directories.journal, directories.witness]) {
      for (const file of readdirSync(directory)) {
        const bytes = readFileSync(join(directory, file));
        for (const text of [marker, directories.root]) assert.equal(bytes.includes(text), false, file);
      }
    }
  });
});

test("status changes no database and names the failure without a path", t => {
  const directories = preparedPair(t, [EFFECT]);
  crash(directories, "journal", EFFECT);
  const files = [journalFile(directories), `${journalFile(directories)}-wal`, witnessFile(directories), `${witnessFile(directories)}-wal`];
  const before = files.map(file => readFileSync(file));
  const result = runCli("status", ...pairArgs(directories));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(Object.keys(JSON.parse(result.stdout) as object), ["journal_id", "last_sequence", "last_digest", "continuity", "failure"]);
  assert.deepEqual(files.map(file => readFileSync(file)), before);

  rmSync(witnessFile(directories));
  const refused = runCli("status", ...pairArgs(directories));
  assert.equal(refused.status, 1);
  assert.deepEqual({ ...JSON.parse(refused.stdout) as object, journal_id: null, last_digest: null },
    { journal_id: null, last_sequence: 5, last_digest: null, continuity: "unavailable", failure: "missing" });
  const unsafe = runCli("status", "--journal-dir", directories.journal, "--witness-dir", directories.journal);
  assert.deepEqual([unsafe.status, unsafe.stdout, unsafe.stderr], [1, "", '{"code":"handover-directories-not-separate"}\n']);
});

test("a backup taken during writes passes its check and reports its own last sequence", async t => {
  const directories = preparedPair(t, [EFFECT]);
  const child = spawn(process.execPath, [...node, writer, directories.journal, directories.witness, "stream"], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  await once(child.stdout, "data");
  const sequences: number[] = [];
  try {
    for (const name of ["one.sqlite", "two.sqlite"]) {
      const output = join(directories.root, name);
      const result = runCli("backup", "--journal-dir", directories.journal, "--output", output);
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(result.stdout) as { last_sequence: number; last_digest: string; sha256: string };
      assert.equal(createHash("sha256").update(readFileSync(output)).digest("hex"), report.sha256);
      assert.equal(statSync(output).mode & 0o777, 0o600);
      const db = new DatabaseSync(output, { readOnly: true });
      try {
        assert.deepEqual({ ...db.prepare("SELECT sequence, digest FROM handover_events ORDER BY sequence DESC LIMIT 1").get() },
          { sequence: report.last_sequence, digest: report.last_digest });
      } finally { db.close(); }
      // The lock-free status read stays consistent while the writer commits.
      assert.notEqual(readHandoverStatus(directories).continuity, "unavailable");
      sequences.push(report.last_sequence);
    }
  } finally { child.stdin.end(); }
  await closed;
  assert.ok(sequences[1]! > sequences[0]!, "the journal was written between the two copies");
  assert.equal(readHandoverStatus(directories).continuity, "proved");
});

test("backup refuses an existing output and leaves no copy of a damaged journal", t => {
  const directories = preparedPair(t, [EFFECT]);
  const output = join(directories.root, "copy.sqlite");
  writeFileSync(output, "kept");
  const existing = runCli("backup", "--journal-dir", directories.journal, "--output", output);
  assert.deepEqual([existing.status, existing.stderr, readFileSync(output, "utf8")], [1, '{"code":"handover-output-exists"}\n', "kept"]);
  rmSync(output);
  edit(journalFile(directories), "UPDATE handover_events SET recorded_at=0 WHERE sequence=2");
  const damaged = runCli("backup", "--journal-dir", directories.journal, "--output", output);
  assert.deepEqual([damaged.status, damaged.stderr, existsSync(output)], [1, '{"code":"handover-evidence-unavailable"}\n', false]);
});
