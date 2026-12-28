import { DatabaseSync } from "node:sqlite";
import { deliveryState, type SharedOutboxItem, type SharedOutboxState } from "@agent-console/shared/shared-outbox";
import { outboxRowMayReachProvider, type OutboxTarget } from "./outboxStore.ts";

export interface OutboxStateCount {
  readonly count: number;
  readonly oldest_created_at: number;
  readonly newest_updated_at: number;
}

export interface OutboxIncarnationCounts {
  readonly incarnation: string;
  readonly blocks_removal: number;
  readonly states: Partial<Record<SharedOutboxState, OutboxStateCount>>;
}

export interface OutboxSessionCounts {
  readonly blocks_removal: number;
  readonly incarnations: readonly OutboxIncarnationCounts[];
}

const STATE_ORDER = Object.keys(deliveryState) as SharedOutboxState[];
const VALID_STATES = new Set<string>(STATE_ORDER);
const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  outbox_targets: ["scope", "target"],
  outbox_items: ["scope", "id", "queue_eligible", "intent_json"],
  outbox_attempts: ["request_id", "obsolete"],
  outbox_queue_acknowledgements: ["request_id"],
};

const sqliteText = (value: string) => Buffer.from(value, "utf8").toString("utf8");

function assertSupportedSchema(db: DatabaseSync): void {
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) {
      throw new Error("unsupported outbox schema");
    }
    const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name));
    for (const column of required) {
      if (!columns.has(column)) throw new Error("unsupported outbox schema");
    }
  }
}

/** Read-only per-incarnation reply counts across all principals; runs no migration and emits no text or identities. */
export function readOutboxSessionCounts(
  dbPath: string,
  machine: string,
  sessionId: string,
  afterItemsRead?: () => void,
): OutboxSessionCounts {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
  let inTransaction = false;
  try {
    db.exec("BEGIN");
    inTransaction = true;
    assertSupportedSchema(db);
    const wantedMachine = sqliteText(machine);
    const wantedSession = sqliteText(sessionId);
    const targetRows = db.prepare("SELECT scope,target FROM outbox_targets ORDER BY scope").all() as { scope: string; target: string }[];
    const scopesByIncarnation = new Map<string, string[]>();
    for (const row of targetRows) {
      const target = JSON.parse(row.target) as Partial<OutboxTarget>;
      if (typeof target.machine !== "string" || typeof target.sessionId !== "string" || typeof target.incarnation !== "string") {
        throw new Error("malformed outbox target");
      }
      if (sqliteText(target.machine) !== wantedMachine || sqliteText(target.sessionId) !== wantedSession) continue;
      const incarnation = sqliteText(target.incarnation);
      const list = scopesByIncarnation.get(incarnation) ?? [];
      list.push(row.scope);
      scopesByIncarnation.set(incarnation, list);
    }

    const itemsByScope = db.prepare("SELECT queue_eligible,intent_json FROM outbox_items WHERE scope=?");
    const incarnations: OutboxIncarnationCounts[] = [];
    let totalBlocksRemoval = 0;

    for (const incarnation of [...scopesByIncarnation.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const stateStats = new Map<SharedOutboxState, { count: number; oldest_created_at: number; newest_updated_at: number }>();
      let blocksRemoval = 0;
      for (const scope of scopesByIncarnation.get(incarnation)!) {
        const rows = itemsByScope.all(scope) as { queue_eligible: number; intent_json: string }[];
        afterItemsRead?.();
        for (const row of rows) {
          const current = JSON.parse(row.intent_json) as Partial<SharedOutboxItem>;
          if (typeof current.state !== "string" || !VALID_STATES.has(current.state)
            || typeof current.created_at !== "number" || !Number.isFinite(current.created_at)
            || typeof current.updated_at !== "number" || !Number.isFinite(current.updated_at)
            || (current.request_id !== null && typeof current.request_id !== "string")) {
            throw new Error("malformed outbox item");
          }
          const state = current.state as SharedOutboxState;
          const existing = stateStats.get(state);
          if (existing) {
            existing.count += 1;
            existing.oldest_created_at = Math.min(existing.oldest_created_at, current.created_at);
            existing.newest_updated_at = Math.max(existing.newest_updated_at, current.updated_at);
          } else {
            stateStats.set(state, { count: 1, oldest_created_at: current.created_at, newest_updated_at: current.updated_at });
          }
          if (outboxRowMayReachProvider(db, row, { state, request_id: current.request_id })) {
            blocksRemoval += 1;
          }
        }
      }
      if (stateStats.size === 0) continue;
      const states: Partial<Record<SharedOutboxState, OutboxStateCount>> = {};
      for (const state of STATE_ORDER) {
        const stats = stateStats.get(state);
        if (stats) states[state] = stats;
      }
      totalBlocksRemoval += blocksRemoval;
      incarnations.push({ incarnation, blocks_removal: blocksRemoval, states });
    }

    db.exec("COMMIT");
    inTransaction = false;
    return { blocks_removal: totalBlocksRemoval, incarnations };
  } finally {
    if (inTransaction) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    }
    db.close();
  }
}
