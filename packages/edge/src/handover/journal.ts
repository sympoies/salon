import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { HandoverError, HandoverState, parseEvent, type HandoverEvent, type RecordedDecision } from "./events.ts";

// Table access for the two databases. evidence.ts owns the files, the locks and the commit order.

/** Why the pair cannot prove that no decision is missing. */
export type EvidenceFailure = "missing" | "unreadable" | "different-journal" | "journal-behind" | "journal-ahead" | "digest-mismatch";

/** The contract's refusal for every new effect, commit and abort without continuity. */
export class EvidenceUnavailable extends HandoverError {
  readonly cause = "missing-evidence";
  readonly failure: EvidenceFailure;
  constructor(failure: EvidenceFailure) { super("handover-evidence-unavailable"); this.failure = failure; }
}

export interface Head { readonly sequence: number; readonly digest: string }
export interface Witness extends Head { readonly journalId: string; readonly decisions: readonly RecordedDecision[] }
interface EventRow {
  sequence: number; digest: string; handover_id: string | null; effect_id: string | null;
  kind: string; payload: string; recorded_at: number;
}

/** The digest covers every column of the row and the digest of the row before it. */
function rowDigest(previous: string, row: Omit<EventRow, "digest">): string {
  return createHash("sha256").update(JSON.stringify([
    previous, row.sequence, row.handover_id, row.effect_id, row.kind, row.payload, row.recorded_at,
  ])).digest("hex");
}

/** What a fully verified journal says, with its last row and the heads that row moved between. */
export class Replay {
  readonly state = new HandoverState();
  journalId = "";
  last: HandoverEvent | null = null;
  head: Head = { sequence: 0, digest: "" };
  previous: Head = { sequence: 0, digest: "" };

  advance(event: HandoverEvent, head: Head): void {
    this.state.apply(event, head.sequence);
    if (event.kind === "journal-created") this.journalId = event.payload.journal_id;
    this.last = event;
    this.previous = this.head;
    this.head = head;
  }
}

/** Reads and verifies every row. An edited, removed or reordered row breaks the chain. */
export function replayJournal(db: DatabaseSync): Replay {
  const replay = new Replay();
  for (const row of db.prepare("SELECT * FROM handover_events ORDER BY sequence").iterate() as Iterable<EventRow & Record<string, never>>) {
    if (row.sequence !== replay.head.sequence + 1 || row.digest !== rowDigest(replay.head.digest, row)) throw new EvidenceUnavailable("digest-mismatch");
    let event: HandoverEvent;
    try {
      event = parseEvent({ ...row, payload: JSON.parse(row.payload) });
      replay.state.assertFollows(event);
    } catch { throw new EvidenceUnavailable("unreadable"); }
    replay.advance(event, { sequence: row.sequence, digest: row.digest });
  }
  // An empty table is a lost journal. Initialization always writes the first row.
  if (replay.head.sequence === 0) throw new EvidenceUnavailable("unreadable");
  return replay;
}

export function journalHead(db: DatabaseSync): Head {
  const row = db.prepare("SELECT sequence, digest FROM handover_events ORDER BY sequence DESC LIMIT 1").get() as { sequence: number; digest: string } | undefined;
  if (!row) throw new EvidenceUnavailable("unreadable");
  return { sequence: row.sequence, digest: row.digest };
}

/** The caller holds the write transaction and commits it. */
export function insertEvent(db: DatabaseSync, previous: Head, event: HandoverEvent): Head {
  const row = {
    sequence: previous.sequence + 1, handover_id: event.handover_id, effect_id: event.effect_id,
    kind: event.kind, payload: JSON.stringify(event.payload), recorded_at: Date.now(),
  };
  const digest = rowDigest(previous.digest, row);
  db.prepare("INSERT INTO handover_events(sequence,digest,handover_id,effect_id,kind,payload,recorded_at) VALUES(?,?,?,?,?,?,?)")
    .run(row.sequence, digest, row.handover_id, row.effect_id, row.kind, row.payload, row.recorded_at);
  return { sequence: row.sequence, digest };
}

export function readEvents(db: DatabaseSync, where: "sequence" | "handover_id", value: number | string): (HandoverEvent & { readonly sequence: number })[] {
  return (db.prepare(`SELECT * FROM handover_events WHERE ${where}=? ORDER BY sequence`).all(value) as unknown as EventRow[])
    .map(row => ({ ...parseEvent({ ...row, payload: JSON.parse(row.payload) }), sequence: row.sequence }));
}

export function createJournal(db: DatabaseSync): { journalId: string; head: Head } {
  const journalId = randomUUID();
  db.exec(`CREATE TABLE handover_events (
      sequence INTEGER PRIMARY KEY CHECK(sequence>0), digest TEXT NOT NULL, handover_id TEXT, effect_id TEXT,
      kind TEXT NOT NULL, payload TEXT NOT NULL, recorded_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX handover_events_handover ON handover_events(handover_id,sequence);`);
  const head = insertEvent(db, { sequence: 0, digest: "" }, parseEvent({
    kind: "journal-created", handover_id: null, effect_id: null,
    payload: { schema_version: "salon.handover-journal.v1", journal_id: journalId },
  }));
  return { journalId, head };
}

export function createWitness(db: DatabaseSync, journalId: string, head: Head): void {
  db.exec(`CREATE TABLE handover_witness (
      id INTEGER PRIMARY KEY CHECK(id=1), journal_id TEXT NOT NULL, sequence INTEGER NOT NULL, digest TEXT NOT NULL
    ) STRICT;
    CREATE TABLE handover_decisions (
      effect_id TEXT PRIMARY KEY, handover_id TEXT NOT NULL, sequence INTEGER NOT NULL UNIQUE,
      result TEXT NOT NULL CHECK(result IN ('commit','abort'))
    ) STRICT;`);
  db.prepare("INSERT INTO handover_witness(id,journal_id,sequence,digest) VALUES(1,?,?,?)").run(journalId, head.sequence, head.digest);
}

export function witnessHead(db: DatabaseSync): Head & { readonly journalId: string } {
  const row = db.prepare("SELECT journal_id, sequence, digest FROM handover_witness").get() as { journal_id: string; sequence: number; digest: string } | undefined;
  if (!row) throw new EvidenceUnavailable("unreadable");
  return { journalId: row.journal_id, sequence: row.sequence, digest: row.digest };
}

export function readWitness(db: DatabaseSync): Witness {
  return { ...witnessHead(db),
    decisions: db.prepare("SELECT handover_id, effect_id, sequence, result FROM handover_decisions").all() as unknown as RecordedDecision[] };
}

/** Moves the witness to the journal's last row. The caller holds the write transaction and commits it. */
export function advanceWitness(db: DatabaseSync, replay: Replay): void {
  db.prepare("UPDATE handover_witness SET sequence=?, digest=? WHERE id=1").run(replay.head.sequence, replay.head.digest);
  if (replay.last?.kind !== "effect-decided") return;
  db.prepare("INSERT INTO handover_decisions(effect_id,handover_id,sequence,result) VALUES(?,?,?,?)")
    .run(replay.last.effect_id, replay.last.handover_id, replay.head.sequence, replay.last.payload.result);
}

/**
 * Compares a verified journal with its witness. True means that the journal is exactly one row ahead:
 * it has every row that the witness has and one more, so no decision is missing. A crash between the
 * two commits leaves this state, and so does a restored witness. Anything else is refused.
 */
export function journalIsOneAhead(replay: Replay, witness: Head & { readonly journalId: string }): boolean {
  if (witness.journalId !== replay.journalId) throw new EvidenceUnavailable("different-journal");
  const ahead = replay.head.sequence - witness.sequence;
  if (ahead < 0) throw new EvidenceUnavailable("journal-behind");
  if (ahead > 1) throw new EvidenceUnavailable("journal-ahead");
  if ((ahead === 0 ? replay.head : replay.previous).digest !== witness.digest) throw new EvidenceUnavailable("digest-mismatch");
  return ahead === 1;
}

/** Every decision up to the witness head is in both databases, with the same result. */
export function assertSameDecisions(replay: Replay, witness: Witness): void {
  const recorded = [...replay.state.decisions.values()].filter(decision => decision.sequence <= witness.sequence);
  const same = recorded.length === witness.decisions.length && witness.decisions.every(decision => {
    const match = replay.state.decisions.get(decision.effect_id);
    return match?.handover_id === decision.handover_id && match.sequence === decision.sequence && match.result === decision.result;
  });
  if (!same) throw new EvidenceUnavailable("digest-mismatch");
}
