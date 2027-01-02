import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createPrivateFile, requirePrivateFile } from "../operatorFile.ts";
import { CoverageGap, HandoverError, label, parseEvent, type DecisionResult, type HandoverEvent, type HandoverState } from "./events.ts";
import {
  advanceWitness, assertSameDecisions, createJournal, createWitness, EvidenceUnavailable, insertEvent, journalHead,
  journalIsOneAhead, readEvents, readWitness, replayJournal, witnessHead, type EvidenceFailure, type Replay, type Witness,
} from "./journal.ts";
import type { Ledger } from "./ledger.ts";
import type { Placement } from "./placement.ts";
import type { Stage } from "./wire.ts";

// The handover journal and its decision witness. A restored journal looks valid on its own, so a second
// database in a second directory says which row must be the last one. Every append commits the journal,
// then the witness, and only then returns to a caller that acts on it.

const LOCK_TIMEOUT_MS = 5000;
const SIDE_FILES = ["", "-wal", "-shm", "-journal"];

export interface HandoverDirectories { readonly journal: string; readonly witness: string }
export interface HandoverConfig extends HandoverDirectories {
  /** The name of this relay in reports of its own failures. It need not be a configured machine. */
  readonly authorityKey: string;
  /** What the operator has activated. Every host of a step must have the same stage. */
  readonly stage: Stage;
}

/** Reads the stage of a deployment. The relay can return mail but no child yet, so none may be reversible. */
export function requireStage(value: string): Stage {
  if (value === "reversible") throw new Error("AGENT_CONSOLE_HANDOVER_STAGE cannot be reversible yet: this version cannot return children");
  if (value !== "forward") throw new Error("AGENT_CONSOLE_HANDOVER_STAGE must be forward or reversible");
  return value;
}

export function requireAuthorityKey(value: unknown): string {
  try { return label(value); }
  catch { throw new Error("AGENT_CONSOLE_HANDOVER_AUTHORITY_KEY must have 1 to 128 bytes and no control characters"); }
}

function ownedDirectory(path: string): void {
  const directory = statSync(path);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o022) !== 0) {
    throw new HandoverError("handover-directory-unsafe");
  }
}

/**
 * True for one directory under two names. Device and inode also find it behind a link or a second
 * mount. A directory that cannot be read is not the same: the pair reports it as missing evidence.
 */
export function sameDirectory({ journal, witness }: HandoverDirectories): boolean {
  if (resolve(journal) === resolve(witness)) return true;
  try {
    const [first, second] = [statSync(journal), statSync(witness)];
    return first.dev === second.dev && first.ino === second.ino;
  } catch { return false; }
}

function pairFiles(directories: HandoverDirectories): HandoverDirectories {
  ownedDirectory(directories.journal);
  ownedDirectory(directories.witness);
  if (sameDirectory(directories)) throw new HandoverError("handover-directories-not-separate");
  return { journal: resolve(directories.journal, "handover-journal.sqlite"), witness: resolve(directories.witness, "handover-witness.sqlite") };
}

/** Opens an existing database. `mode=rw` never creates one, even if the file goes away after the check. */
function openExisting(path: string, readOnly: boolean): DatabaseSync {
  requirePrivateFile(path);
  const url = pathToFileURL(path);
  url.searchParams.set("mode", readOnly ? "ro" : "rw");
  const db = new DatabaseSync(url, { readOnly, timeout: LOCK_TIMEOUT_MS });
  try {
    if (!readOnly) db.exec("PRAGMA synchronous=FULL");
    return db;
  } catch (error) { db.close(); throw error; }
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** Creates a new pair. Refuses when any file of an earlier pair is still there, and never repairs one. */
export function initializeHandoverEvidence(directories: HandoverDirectories): { journal_id: string } {
  const files = pairFiles(directories);
  if ([files.journal, files.witness].some(path => SIDE_FILES.some(suffix => exists(path + suffix)))) {
    throw new HandoverError("handover-evidence-exists");
  }
  const created: string[] = [];
  const databases: DatabaseSync[] = [];
  try {
    for (const path of [files.journal, files.witness]) {
      createPrivateFile(path, "");
      created.push(path);
      const db = openExisting(path, false);
      databases.push(db);
      db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
    }
    const [journal, witness] = databases as [DatabaseSync, DatabaseSync];
    const { journalId, head } = createJournal(journal);
    createWitness(witness, journalId, head);
    journal.exec("COMMIT");
    witness.exec("COMMIT");
    return { journal_id: journalId };
  } catch (error) {
    // Only files that this call created exclusively. They hold no decision yet.
    for (const db of databases.splice(0)) db.close();
    for (const path of created) for (const suffix of SIDE_FILES) rmSync(path + suffix, { force: true });
    throw error;
  } finally {
    for (const db of databases) db.close();
  }
}

function unavailable(error: unknown): EvidenceUnavailable {
  if (error instanceof EvidenceUnavailable) return error;
  return new EvidenceUnavailable((error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? "missing" : "unreadable");
}

function fileIdentity(path: string): string {
  requirePrivateFile(path);
  const file = lstatSync(path);
  return `${file.dev}:${file.ino}`;
}

/** Changes when another connection commits, so a foreign write is never missed between two appends. */
function dataVersion(db: DatabaseSync): number {
  return (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
}

/** One open pair and what was verified through it. Any failure discards it, so the next use starts from the files. */
class OpenPair {
  readonly journal: DatabaseSync;
  readonly witness: DatabaseSync;
  readonly #files: HandoverDirectories;
  readonly #opened: string;
  #versions = "";
  replay!: Replay;

  constructor(directories: HandoverDirectories) {
    this.#files = pairFiles(directories);
    this.#opened = this.#identities();
    this.journal = openExisting(this.#files.journal, false);
    try { this.witness = openExisting(this.#files.witness, false); }
    catch (error) { this.journal.close(); throw error; }
    try {
      // Read first, so that an empty file stays as it was found. A restored copy is in rollback mode,
      // where synchronous=FULL can lose the last commit on a power failure. WAL mode keeps it.
      journalHead(this.journal);
      witnessHead(this.witness);
      for (const db of [this.journal, this.witness]) db.exec("PRAGMA journal_mode=WAL");
    } catch (error) { this.close(); throw error; }
  }

  #identities(): string { return `${fileIdentity(this.#files.journal)} ${fileIdentity(this.#files.witness)}`; }

  /**
   * Takes the lock and proves continuity. The witness write transaction is the lock across processes:
   * it is held from this comparison until the witness commits, and the journal commits inside it.
   */
  begin(): void {
    for (;;) {
      this.witness.exec("BEGIN IMMEDIATE");
      this.journal.exec("BEGIN IMMEDIATE");
      if (this.#identities() !== this.#opened) throw new EvidenceUnavailable("missing");
      const versions = `${dataVersion(this.journal)} ${dataVersion(this.witness)}`;
      if (versions !== this.#versions) {
        this.replay = replayJournal(this.journal);
        assertSameDecisions(this.replay, readWitness(this.witness));
        this.#versions = versions;
      }
      if (journalHead(this.journal).digest !== this.replay.head.digest) throw new EvidenceUnavailable("digest-mismatch");
      if (!journalIsOneAhead(this.replay, witnessHead(this.witness))) return;
      // Catch up before the next append. A second row ahead would end continuity for good.
      advanceWitness(this.witness, this.replay);
      this.witness.exec("COMMIT");
      this.journal.exec("ROLLBACK");
    }
  }

  append(event: HandoverEvent): number {
    this.replay.state.assertFollows(event);
    const head = insertEvent(this.journal, this.replay.head, event);
    this.journal.exec("COMMIT");
    this.replay.advance(event, head);
    advanceWitness(this.witness, this.replay);
    this.witness.exec("COMMIT");
    return head.sequence;
  }

  release(): void {
    for (const db of [this.journal, this.witness]) if (db.isTransaction) db.exec("ROLLBACK");
  }

  close(): void {
    try { this.journal.close(); } finally { this.witness.close(); }
  }
}

/**
 * Refuses an owner whose machines are not proved. `held` lists the participants of its open handovers. It runs
 * under the lock, for the requesting owner and for the owner of each handover that would expand, because a
 * participant can never be removed again.
 */
export type AssertCovered = (owner: string, held: readonly string[]) => void;

/**
 * Compares a placement with the recorded one and returns the next event that it needs, if any. A new revision
 * must be higher, and the same revision must have the same content. No open handover may lose a participant.
 */
function nextPlacementEvent({ placement, open }: HandoverState, { revision, sha256, owners }: Placement, requesting: string, assertCovered: AssertCovered): HandoverEvent | null {
  const participants = (owner: string): string[] => owners.find(entry => entry.owner === owner)?.participants ?? [];
  const held = (owner: string): string[] => [...open.values()].filter(handover => handover.owner === owner).flatMap(handover => handover.participants);
  if (placement && revision < placement.revision) throw new CoverageGap("revision-lower");
  if (placement?.revision === revision && placement.sha256 !== sha256) throw new CoverageGap("revision-reused");
  for (const handover of open.values()) {
    if (!handover.participants.every(machine => participants(handover.owner).includes(machine))) throw new CoverageGap("participant-removed");
  }
  const expanding = [...open].filter(([, handover]) => participants(handover.owner).length > handover.participants.length);
  for (const owner of [requesting, ...expanding.map(([, handover]) => handover.owner)]) assertCovered(owner, held(owner));
  if (placement?.revision !== revision) {
    return parseEvent({ kind: "placement-accepted", handover_id: null, effect_id: null,
      payload: { placement_revision: revision, placement_sha256: sha256, owners } });
  }
  const [next] = expanding;
  return next ? parseEvent({ kind: "participants-expanded", handover_id: next[0], effect_id: null,
    payload: { participants: participants(next[1].owner), placement_revision: revision } }) : null;
}

export interface StoredDecision { readonly sequence: number; readonly result: DecisionResult; readonly reason: string | null }

/**
 * The relay's durable handover evidence. Without continuity every call refuses with
 * `handover-evidence-unavailable`. There is no override, timeout or repair.
 */
export class HandoverEvidence {
  readonly #directories: HandoverDirectories;
  #pair: OpenPair | null = null;

  constructor(directories: HandoverDirectories) { this.#directories = directories; }

  /** Refuses unless the pair proves continuity now. */
  verify(): void { this.#proved(() => undefined); }

  /**
   * Records one event and returns its sequence after both commits. A repeat of a recorded event returns
   * the stored sequence. The same key with other content is refused.
   */
  append(value: HandoverEvent): number {
    const event = parseEvent(value);
    if (event.kind === "effect-decided") throw new HandoverError("handover-record-invalid");
    return this.#proved(pair => {
      const stored = this.#stored(pair, event);
      if (!stored) return pair.append(event);
      if (stored.handover_id !== event.handover_id || stored.effect_id !== event.effect_id
        || JSON.stringify(stored.payload) !== JSON.stringify(event.payload)) throw new HandoverError("handover-binding-conflict");
      return stored.sequence;
    });
  }

  /** An effect accepts one decision. A repeat returns the stored one, and the opposite result is refused. */
  decide(handoverId: string, effectId: string, result: DecisionResult, reason: string | null = null): StoredDecision {
    const event = parseEvent({ kind: "effect-decided", handover_id: handoverId, effect_id: effectId, payload: { result, reason } });
    return this.#proved(pair => {
      const stored = this.#stored(pair, event);
      if (!stored) return { sequence: pair.append(event), result, reason };
      if (stored.kind !== "effect-decided" || stored.handover_id !== handoverId || stored.payload.result !== result) {
        throw new HandoverError("handover-decision-conflict");
      }
      return { sequence: stored.sequence, ...stored.payload };
    });
  }

  /**
   * Records a placement before its first use, then adds its new participants to each open handover of every owner.
   * One event per lock. Each step compares again, because another edge can accept a newer revision in between.
   * After a crash, the next use of this revision adds what is missing.
   */
  acceptPlacement(placement: Placement, owner: string, assertCovered: AssertCovered): void {
    const step = (): boolean => this.#proved(pair => {
      const event = nextPlacementEvent(pair.replay.state, placement, owner, assertCovered);
      if (event) pair.append(event);
      return event !== null;
    });
    while (step());
  }

  /** The same checks for a request that is not admitted yet. It records nothing. */
  checkPlacement(placement: Placement, owner: string, assertCovered: AssertCovered): void {
    this.#proved(pair => { nextPlacementEvent(pair.replay.state, placement, owner, assertCovered); });
  }

  /**
   * Derives the next event of one handover from everything recorded so far, and records it under the same lock.
   * Another request or another edge can therefore not open a second effect for the same work. Null records nothing.
   */
  next(handoverId: string, derive: (ledger: Ledger | undefined, state: HandoverState) => HandoverEvent | null): void {
    this.#proved(pair => {
      const event = derive(pair.replay.state.ledgers.get(handoverId), pair.replay.state);
      if (event) pair.append(parseEvent(event));
    });
  }

  /** The recorded state of one open handover. */
  ledger(handoverId: string): Ledger | undefined { return this.#proved(pair => pair.replay.state.ledgers.get(handoverId)); }

  /** The recorded events of one handover, oldest first. */
  events(handoverId: string): (HandoverEvent & { readonly sequence: number })[] {
    return this.#proved(pair => readEvents(pair.journal, "handover_id", handoverId));
  }

  close(): void {
    const pair = this.#pair;
    this.#pair = null;
    pair?.close();
  }

  #stored(pair: OpenPair, event: HandoverEvent): (HandoverEvent & { readonly sequence: number }) | undefined {
    const sequence = pair.replay.state.recorded(event);
    return sequence === undefined ? undefined : readEvents(pair.journal, "sequence", sequence)[0];
  }

  #proved<T>(work: (pair: OpenPair) => T): T {
    let proved = false;
    try {
      const pair = this.#pair ??= new OpenPair(this.#directories);
      pair.begin();
      proved = true;
      try { return work(pair); }
      finally { pair.release(); }
    } catch (error) {
      // A refused request leaves the proof intact. After anything else, including a failed witness
      // commit, nothing is appended until the next call has compared the files again.
      if (proved && error instanceof HandoverError && !(error instanceof EvidenceUnavailable)) throw error;
      try { this.close(); } catch { /* The next call opens the files again. */ }
      throw unavailable(error);
    }
  }
}

export interface HandoverStatus {
  readonly journal_id: string | null;
  readonly last_sequence: number | null;
  readonly last_digest: string | null;
  /** `recoverable`: the journal is one row ahead, and the edge advances the witness on its next use. */
  readonly continuity: "proved" | "recoverable" | "unavailable";
  readonly failure: EvidenceFailure | null;
}

/**
 * Takes one consistent view of both databases without the lock. If the witness did not move while the
 * journal snapshot was taken, the two belong together. The caller ends the journal transaction.
 */
function snapshotPair(journal: DatabaseSync, witness: DatabaseSync): Witness {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    witness.exec("BEGIN");
    const recorded = readWitness(witness);
    journal.exec("BEGIN");
    journalHead(journal);
    witness.exec("ROLLBACK");
    if (witnessHead(witness).digest === recorded.digest) return recorded;
    journal.exec("ROLLBACK");
  }
  throw new HandoverError("handover-evidence-busy");
}

/**
 * Reports the pair through read-only connections. It advances and repairs nothing. SQLite can leave an
 * empty `-wal` file and a `-shm` file next to a database that it reads.
 */
export function readHandoverStatus(directories: HandoverDirectories): HandoverStatus {
  const databases: DatabaseSync[] = [];
  const open = (path: string): DatabaseSync => { const db = openExisting(path, true); databases.push(db); return db; };
  let replay: Replay | undefined;
  const report = (continuity: HandoverStatus["continuity"], failure: EvidenceFailure | null): HandoverStatus => ({
    journal_id: replay?.journalId ?? null, last_sequence: replay?.head.sequence ?? null,
    last_digest: replay?.head.digest ?? null, continuity, failure,
  });
  try {
    const files = pairFiles(directories);
    const journal = open(files.journal);
    replay = replayJournal(journal);
    const recorded = snapshotPair(journal, open(files.witness));
    replay = replayJournal(journal);
    const ahead = journalIsOneAhead(replay, recorded);
    assertSameDecisions(replay, recorded);
    return report(ahead ? "recoverable" : "proved", null);
  } catch (error) {
    if (error instanceof HandoverError && !(error instanceof EvidenceUnavailable)) throw error;
    return report("unavailable", unavailable(error).failure);
  } finally { for (const db of databases) db.close(); }
}

export interface HandoverBackup {
  readonly journal_id: string;
  readonly last_sequence: number;
  readonly last_digest: string;
  readonly sha256: string;
}

function syncPath(path: string): void {
  const descriptor = openSync(path, "r");
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

/** Copies one snapshot of a live journal into a new private file and verifies the copy, not the source. */
export function backupHandoverJournal(journalDirectory: string, output: string): HandoverBackup {
  const destination = resolve(output);
  const directory = resolve(journalDirectory);
  // The digest chain has no key. Another writer could add a side file with a forged history that replays.
  ownedDirectory(directory);
  const source = openExisting(join(directory, "handover-journal.sqlite"), true);
  try {
    if (exists(destination)) throw new HandoverError("handover-output-exists");
    createPrivateFile(destination, "");
    try {
      source.prepare("VACUUM INTO ?").run(destination);
      const copy = openExisting(destination, true);
      let replay: Replay;
      try {
        if (copy.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw new EvidenceUnavailable("unreadable");
        replay = replayJournal(copy);
      } finally { copy.close(); }
      syncPath(destination);
      syncPath(dirname(destination));
      return {
        journal_id: replay.journalId, last_sequence: replay.head.sequence, last_digest: replay.head.digest,
        sha256: createHash("sha256").update(readFileSync(destination)).digest("hex"),
      };
    } catch (error) {
      // A copy that failed its check must not look like a backup.
      rmSync(destination, { force: true });
      throw error;
    }
  } finally { source.close(); }
}
