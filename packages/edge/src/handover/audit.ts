import { DatabaseSync } from "node:sqlite";

// The record of every attempt on the handover routes. It is an ordinary edge table and not the journal, so a
// refusal can be recorded without continuity and never makes the journal grow.

/**
 * How many records each class keeps. The classes never push each other out. A record of an operation that can
 * change state has no bound.
 */
const BOUNDS = { routine: 4096, unverified: 256 } as const;
export type Retention = keyof typeof BOUNDS;

export interface AuditEntry {
  readonly operation: string;
  readonly result: "observed" | "refused" | "applied" | "in-progress";
  readonly reason: string | null;
  /** Checked identifiers, counters and codes only. Null stands for a value that was not verified. */
  readonly record: Readonly<Record<string, unknown>>;
}

export class HandoverAudit {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS handover_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, retention TEXT NOT NULL, recorded_at INTEGER NOT NULL,
        operation TEXT NOT NULL, result TEXT NOT NULL, reason TEXT, record TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS handover_audit_retention ON handover_audit(retention, id);
      CREATE TABLE IF NOT EXISTS handover_audit_dropped (
        retention TEXT NOT NULL, operation TEXT NOT NULL, reason TEXT NOT NULL,
        dropped INTEGER NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
        PRIMARY KEY (retention, operation, reason)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS handover_audit_effects (
        effect_id TEXT PRIMARY KEY, recorded_at INTEGER NOT NULL, record TEXT NOT NULL
      ) STRICT;
    `);
  }

  /** Adds one finished attempt. The oldest records above the bound of its class become counts in the same commit. */
  record(retention: Retention, { operation, result, reason, record }: AuditEntry): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("INSERT INTO handover_audit(retention,recorded_at,operation,result,reason,record) VALUES(?,?,?,?,?,?)")
        .run(retention, Date.now(), operation, result, reason, JSON.stringify(record));
      const oldest = this.#db.prepare("SELECT id FROM handover_audit WHERE retention=? ORDER BY id DESC LIMIT 1 OFFSET ?").get(retention, BOUNDS[retention]) as { id: number } | undefined;
      if (oldest) {
        this.#db.prepare(`INSERT INTO handover_audit_dropped(retention,operation,reason,dropped,first_at,last_at)
          SELECT retention, operation, COALESCE(reason, result), count(*), min(recorded_at), max(recorded_at)
            FROM handover_audit WHERE retention=? AND id<=? GROUP BY operation, COALESCE(reason, result)
          ON CONFLICT(retention,operation,reason) DO UPDATE SET
            dropped=dropped+excluded.dropped, first_at=min(first_at,excluded.first_at), last_at=max(last_at,excluded.last_at)`).run(retention, oldest.id);
        this.#db.prepare("DELETE FROM handover_audit WHERE retention=? AND id<=?").run(retention, oldest.id);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Persists the intent of an operation that can change state. This record has no bound. */
  intend(operation: string, record: AuditEntry["record"]): number {
    return Number(this.#db.prepare("INSERT INTO handover_audit(retention,recorded_at,operation,result,record) VALUES('mutation',?,?,'started',?)")
      .run(Date.now(), operation, JSON.stringify(record)).lastInsertRowid);
  }

  /** Completes an intent, and the earlier ones of the same request. */
  complete(id: number, { result, reason, record }: AuditEntry): void {
    this.#db.prepare("UPDATE handover_audit SET result=?, reason=?, record=? WHERE id=?").run(result, reason, JSON.stringify(record), id);
    this.interrupt(record.handover_id as string, record.request_id as string, id);
  }

  /** Marks each intent of one request that an interruption left without a result. */
  interrupt(handoverId: string, requestId: string, before = Number.MAX_SAFE_INTEGER): void {
    this.#db.prepare(`UPDATE handover_audit SET result='interrupted' WHERE retention='mutation' AND result='started' AND id<?
      AND record->>'handover_id'=? AND record->>'request_id'=?`).run(before, handoverId, requestId);
  }

  /** Records each settled effect once. A later attempt adds what an interruption left out. */
  settled(effects: Iterable<readonly [id: string, record: AuditEntry["record"]]>): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const insert = this.#db.prepare("INSERT OR IGNORE INTO handover_audit_effects(effect_id,recorded_at,record) VALUES(?,?,?)");
      for (const [id, record] of effects) insert.run(id, Date.now(), JSON.stringify(record));
      this.#db.exec("COMMIT");
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void { this.#db.close(); }
}
