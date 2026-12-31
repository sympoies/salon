import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { deliveryState, isShellReply, resendPredecessor, CLAUDE_COMPACTION_IN_PROGRESS, OUTBOX_COMPACTION_RETRY_EXHAUSTED, SHARED_OUTBOX_MAX_ITEMS,
  validOutboxText, type RefusedOutboxAction, type SharedOutboxItem, type SharedOutboxSnapshot,
  type UnconfirmedResendAction } from "@agent-console/shared/shared-outbox";
import type { EdgeOutboxInputKey, EdgeOutboxSource } from "./extensions.ts";
import { isPromptRequestId, normalizePromptReceipt, type PromptReceipt } from "@agent-console/shared/prompt-receipt";

export interface OutboxTarget {
  readonly principalId: string;
  readonly machine: string;
  readonly sessionId: string;
  readonly incarnation: string;
}
export interface OutboxLifecycle {
  readonly machine: string;
  readonly sessionId: string;
  readonly incarnation: string | null;
  readonly ownerToken: string;
  readonly operation: "archive" | "maintenance-delete" | "delete" | "stop" | null;
}
export type StopState = "pending" | "stopped" | "refused" | "unknown";
export interface StopReceipt { readonly state: StopState }
/** The delegated successor and the absolute retry deadline an operation is bound to. */
export interface StopBinding {
  readonly delegationId: string;
  readonly callerMachine: string;
  readonly callerSessionId: string;
  readonly callerIncarnation: string;
  readonly retryUntilEpoch: number;
}
export interface StopOutcome { readonly stopResult?: "exited" | "already_stopped"; readonly code?: string }
export interface StopOperation extends StopBinding {
  readonly state: StopState;
  readonly stopResult: "exited" | "already_stopped" | null;
  readonly code: string | null;
}
export interface UnresolvedStop { readonly target: OutboxTarget; readonly operationId: string; readonly binding: StopBinding }
interface StopRow {
  principal_id: string; machine: string; session_id: string; incarnation: string; state: StopState;
  delegation_id: string; caller_machine: string; caller_session_id: string; caller_incarnation: string;
  retry_until_epoch: number; stop_result: "exited" | "already_stopped" | null; code: string | null;
}
export interface ExtensionOutboxGrant {
  readonly routeKey: string;
  readonly permission: string;
  /** Present only for an on-behalf admission, whose target principal is the owner. */
  readonly callerPrincipalId?: string;
  /**
   * True when the admitting extension declared a `submissionScope` hook, so the intent is
   * scope-bound. A scope-bound intent must keep resolving a scope: if the resolver is absent
   * after a restart (the same route installed by an extension without the hook), the work is
   * refused instead of silently accepted. Non-opt-in admissions leave this unset.
   */
  readonly scopeRequired?: boolean;
}
export interface ExtensionOutboxKey extends EdgeOutboxInputKey {
  readonly principalId: string;
  readonly extensionId: string;
}
export interface ExtensionOutboxInput {
  readonly target: OutboxTarget;
  readonly source: EdgeOutboxSource;
  readonly grant: ExtensionOutboxGrant;
  readonly telegramMessageId?: string;
}
interface ExtensionOutboxEntry extends ExtensionOutboxInput {
  readonly admissionHash: string;
  readonly item: Omit<SharedOutboxItem, "text" | "edit_hold">;
}
export interface QueueBlocker {
  readonly id: string;
  readonly kind: "hold" | "unconfirmed";
  readonly target: OutboxTarget;
  readonly item: SharedOutboxItem;
  readonly since: number;
}
interface RetirableAttempt {
  readonly id: string;
  readonly revision: number;
  readonly scope: string;
  readonly target: OutboxTarget;
  readonly intentId: string;
  readonly requestId: string;
  readonly since: number;
}
export interface OutboxAttempt extends OutboxLookup {
  readonly item: SharedOutboxItem;
  readonly extensionGrant?: ExtensionOutboxGrant;
}
export interface OutboxLookup {
  readonly target: OutboxTarget;
  readonly item: Pick<SharedOutboxItem, "id" | "request_id">;
  readonly credentialGeneration: string;
  readonly deviceId: string | null;
  readonly idleBoundary: string | null;
  /** Only the edge observed any idle boundary. The daemon did not require idle. */
  readonly observedIdleOnly: boolean;
  /** Claimed for the daemon's shell route, so only a shell outcome can settle it. */
  readonly shell: boolean;
}
interface ItemRow {
  sequence: number;
  scope: string;
  id: string;
  admission_hash: string;
  credential_generation: string;
  device_id: string | null;
  // The earliest POST for a queued item or the earliest receipt lookup for a sending item.
  next_attempt_at: number;
  compaction_retry_until: number;
  queue_eligible: number;
  queue_position: number;
  intent_json: string;
}
interface TargetRow { scope: string; target: string; revision: number; holds: string }
const key = (target: OutboxTarget) => JSON.stringify([target.principalId, target.machine, target.sessionId, target.incarnation]);
const sqliteText = (value: string) => Buffer.from(value, "utf8").toString("utf8");
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");
const STORE_MAX_ITEMS = 10_000;
const TRANSFER_SHARE_MAX_ITEMS = 2_500;
// Retirement history shares the 10,000-row budget and can use at most half of it.
const RETIRED_MAX_ITEMS = 5_000;
const RETIRED_PRINCIPAL_MAX_ITEMS = 2_500;
const TRANSFER_SHARE_MAX_BYTES = 2 * 1024 * 1024;
// agent-session v1.46.1 serve-prompt-v1 allows 60 s for compaction.
// Leave time for the pane to become ready and for acknowledgement after paste.
export const SHARED_PROMPT_SUBMIT_TIMEOUT_MS = 80_000;
const COMPACTION_RETRY_DELAY_MS = 2_000;
const DRAFT_RETRY_MAX_DELAY_MS = 60_000;
// Longer than every recorded compaction; the longest took 1,351 seconds.
const COMPACTION_RETRY_WINDOW_MS = 30 * 60_000;
const PENDING_RELEASE_GRACE_MS = 30_000;
// Give an in-flight submit its full window and leave time for later replies to dispatch.
const UNCONFIRMED_QUEUE_MAX_WAIT_MS = 2 * 60_000;
/** Only agy attempts and Codex shell attempts are claimed this way, and agy "!" text is only ever claimed for the shell route. */
const shellAttempt = (idleWithoutBoundary: boolean, text: string) => idleWithoutBoundary && isShellReply(text);
const item = (row: ItemRow): SharedOutboxItem => JSON.parse(row.intent_json) as SharedOutboxItem;
export class OutboxError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number) { super(code); this.code = code; this.status = status; }
}

export function outboxRowMayReachProvider(
  db: DatabaseSync,
  row: { queue_eligible: number },
  current: Pick<SharedOutboxItem, "state" | "request_id">,
): boolean {
  if (current.state === "queued") return row.queue_eligible === 1;
  if (current.state !== "sending" && current.state !== "unknown") return false;
  if (!current.request_id) return true;
  const attempt = db.prepare("SELECT obsolete FROM outbox_attempts WHERE request_id=?").get(current.request_id) as { obsolete: number } | undefined;
  return attempt?.obsolete !== 1 && !db.prepare("SELECT 1 FROM outbox_queue_acknowledgements WHERE request_id=?").get(current.request_id);
}

/** A caller that dies cannot keep the edge paused for longer than this. */
export const OUTBOX_PAUSE_MAX_MS = 15 * 60_000;
export const OUTBOX_MAINTENANCE = "outbox-maintenance";
interface PauseRow { owner_token: string; started_at: number; expires_at: number; ended_at: number | null }
export interface OutboxPauseStatus {
  readonly paused: boolean;
  readonly owner_token: string | null;
  readonly expires_at: number | null;
  readonly remaining_ms: number;
  /** Posts to a host that may still be open: claimed replies and direct sends. */
  readonly in_flight: number;
  /** Replies that stay in the database and are carried over a restart. */
  readonly queued: number;
  readonly sending: number;
  readonly unknown: number;
}
// A pause that seems to last longer than the maximum was started before the clock moved back.
const pauseLive = (row: PauseRow, now: number): boolean =>
  row.ended_at === null && now < row.expires_at && row.expires_at - now <= OUTBOX_PAUSE_MAX_MS;

/** Owns only outbox tables in the configured state DB. Transactions never span network I/O. */
export class OutboxStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    if (path === ":memory:") throw new OutboxError("outbox-durability-unavailable", 503);
    let db: DatabaseSync | undefined;
    try {
      this.#db = db = new DatabaseSync(path);
      this.#db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS outbox_targets (
          scope TEXT PRIMARY KEY, target TEXT NOT NULL, revision INTEGER NOT NULL, holds TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS outbox_items (
          sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT NOT NULL,
          admission_hash TEXT NOT NULL, credential_generation TEXT NOT NULL,
          next_attempt_at INTEGER NOT NULL, intent_json TEXT NOT NULL, device_id TEXT, UNIQUE(scope,id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS outbox_items_scope ON outbox_items(scope,sequence);
        CREATE TABLE IF NOT EXISTS outbox_attempts (
          request_id TEXT PRIMARY KEY, scope TEXT NOT NULL, intent_id TEXT NOT NULL,
          payload_hash TEXT NOT NULL, receipt TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS outbox_cancellations (
          scope TEXT NOT NULL, id TEXT NOT NULL, admission_hash TEXT NOT NULL,
          value TEXT NOT NULL, PRIMARY KEY(scope,id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS outbox_extension_inputs (
          principal_id TEXT NOT NULL, extension_id TEXT NOT NULL, channel TEXT NOT NULL, input_id TEXT NOT NULL,
          scope TEXT NOT NULL, intent_id TEXT NOT NULL, admission_hash TEXT NOT NULL, admission TEXT NOT NULL,
          retired_item TEXT, PRIMARY KEY(principal_id,extension_id,channel,input_id), UNIQUE(scope,intent_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS outbox_extension_inputs_intent
          ON outbox_extension_inputs(principal_id,extension_id,intent_id);
        CREATE TABLE IF NOT EXISTS outbox_extension_resends (
          principal_id TEXT NOT NULL, extension_id TEXT NOT NULL, prior_id TEXT NOT NULL,
          channel TEXT NOT NULL, input_id TEXT NOT NULL,
          PRIMARY KEY(principal_id,extension_id,prior_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS outbox_stop_operations (
          operation_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, machine TEXT NOT NULL,
          session_id TEXT NOT NULL, incarnation TEXT NOT NULL, state TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS outbox_stop_blocks (
          machine TEXT NOT NULL, session_id TEXT NOT NULL, incarnation TEXT NOT NULL,
          operation_id TEXT NOT NULL, PRIMARY KEY(machine,session_id,incarnation)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS outbox_lifecycle (
          machine TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY(machine,session_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS outbox_pause (
          id INTEGER PRIMARY KEY CHECK(id=1), owner_token TEXT NOT NULL,
          started_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ended_at INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS outbox_open_sends (
          id TEXT PRIMARY KEY, deadline_at INTEGER NOT NULL
        ) STRICT;
      `);
      // Upgrade queue metadata atomically while retaining existing attempt evidence.
      this.#transaction(() => {
        this.#db.exec(`CREATE TABLE IF NOT EXISTS outbox_transfer_batches (
          principal_id TEXT NOT NULL, machine TEXT NOT NULL, session_id TEXT NOT NULL, batch_hash TEXT NOT NULL,
          PRIMARY KEY(principal_id,machine,session_id)
        ) STRICT`);
        this.#db.exec(`CREATE TABLE IF NOT EXISTS outbox_hold_blockers (
          scope TEXT NOT NULL, intent_id TEXT NOT NULL, blocker_id TEXT NOT NULL UNIQUE,
          PRIMARY KEY(scope,intent_id)
        ) STRICT`);
        this.#db.exec(`CREATE TABLE IF NOT EXISTS outbox_terminal_admissions (
          scope TEXT NOT NULL, id TEXT NOT NULL, admission_hash TEXT NOT NULL,
          value TEXT NOT NULL, PRIMARY KEY(scope,id)
        ) STRICT`);
        if (!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE name='outbox_retired_attempts'").get()) {
          this.#db.exec(`CREATE TABLE outbox_retired_attempts (
            request_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, retired_by TEXT NOT NULL, retired_at INTEGER NOT NULL
          ) STRICT;
          CREATE INDEX outbox_retired_attempts_principal ON outbox_retired_attempts(principal_id);
          CREATE INDEX outbox_attempts_intent ON outbox_attempts(scope,intent_id);
          UPDATE outbox_terminal_admissions SET value=json_remove(value,'$.text');`);
        }
        if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('outbox_retired_attempts') WHERE name='lookup_count'").get()) {
          // Old retirements lack the original authorization and shell classification. Leave them unscheduled.
          this.#db.exec(`ALTER TABLE outbox_retired_attempts ADD COLUMN credential_generation TEXT;
            ALTER TABLE outbox_retired_attempts ADD COLUMN device_id TEXT;
            ALTER TABLE outbox_retired_attempts ADD COLUMN shell INTEGER;
            ALTER TABLE outbox_retired_attempts ADD COLUMN lookup_count INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE outbox_retired_attempts ADD COLUMN next_lookup_at INTEGER;
            CREATE INDEX outbox_retired_due ON outbox_retired_attempts(next_lookup_at,request_id)
              WHERE next_lookup_at IS NOT NULL;`);
        }
        const columns = this.#db.prepare("PRAGMA table_info(outbox_items)").all() as { name: string }[];
        if (columns.some(column => column.name === "value")) {
          this.#db.exec("ALTER TABLE outbox_items RENAME COLUMN value TO intent_json");
        }
        this.#db.exec(`INSERT OR IGNORE INTO outbox_hold_blockers(scope,intent_id,blocker_id)
          SELECT scope,id,lower(hex(randomblob(32))) FROM outbox_items WHERE json_extract(intent_json,'$.edit_hold') IS NOT NULL`);
        if (!columns.some(column => column.name === "queue_position")) {
          this.#db.exec("ALTER TABLE outbox_items ADD COLUMN queue_position INTEGER NOT NULL DEFAULT 0");
          this.#db.exec("UPDATE outbox_items SET queue_position=sequence");
        }
        if (!columns.some(column => column.name === "queue_eligible")) {
          if (columns.some(column => column.name === "native_handoff")) {
            this.#db.exec("ALTER TABLE outbox_items RENAME COLUMN native_handoff TO queue_eligible");
          } else this.#db.exec("ALTER TABLE outbox_items ADD COLUMN queue_eligible INTEGER NOT NULL DEFAULT 0");
        }
        if (!columns.some(column => column.name === "device_id")) {
          this.#db.exec("ALTER TABLE outbox_items ADD COLUMN device_id TEXT");
        }
        if (!columns.some(column => column.name === "compaction_retry_until")) {
          this.#db.exec("ALTER TABLE outbox_items ADD COLUMN compaction_retry_until INTEGER NOT NULL DEFAULT 0");
        }
        const attempts = this.#db.prepare("PRAGMA table_info(outbox_attempts)").all() as { name: string }[];
        if (!attempts.some(column => column.name === "obsolete")) {
          this.#db.exec("ALTER TABLE outbox_attempts ADD COLUMN obsolete INTEGER NOT NULL DEFAULT 0");
        }
        if (!attempts.some(column => column.name === "blocker_id")) {
          this.#db.exec("ALTER TABLE outbox_attempts ADD COLUMN blocker_id TEXT");
        }
        if (!attempts.some(column => column.name === "pending_since")) {
          this.#db.exec("ALTER TABLE outbox_attempts ADD COLUMN pending_since INTEGER");
        }
        if (!attempts.some(column => column.name === "unknown_since")) {
          this.#db.exec("ALTER TABLE outbox_attempts ADD COLUMN unknown_since INTEGER");
        }
        if (!attempts.some(column => column.name === "idle_boundary")) {
          this.#db.exec("ALTER TABLE outbox_attempts ADD COLUMN idle_boundary TEXT");
          const attempted = this.#db.prepare(`SELECT items.intent_json, targets.target, attempts.request_id, attempts.receipt
            FROM outbox_items AS items JOIN outbox_targets AS targets USING(scope)
            JOIN outbox_attempts AS attempts ON attempts.rowid=(SELECT MAX(history.rowid) FROM outbox_attempts AS history
              WHERE history.scope=items.scope AND history.intent_id=items.id)
            WHERE json_extract(items.intent_json,'$.state')='queued'`).all() as {
              intent_json: string; target: string; request_id: string; receipt: string | null;
            }[];
          for (const row of attempted) {
            const target = JSON.parse(row.target) as OutboxTarget;
            const current = JSON.parse(row.intent_json) as SharedOutboxItem;
            let raw: unknown = null;
            try { raw = row.receipt === null ? null : JSON.parse(row.receipt); } catch { /* Unreadable evidence is uncertain. */ }
            const receipt = normalizePromptReceipt(raw, { request_id: row.request_id, session_id: target.sessionId, session_incarnation: target.incarnation })
              ?? { request_id: row.request_id, session_id: target.sessionId, session_incarnation: target.incarnation,
                outcome: "unknown" as const, code: "structured-prompt-outcome-unknown" };
            const outcome = receipt.outcome === "pending" ? "sending" : receipt.outcome;
            if (receipt.outcome === "pending") this.#db.prepare("UPDATE outbox_attempts SET pending_since=COALESCE(pending_since,?) WHERE request_id=?")
              .run(Date.now(), row.request_id);
            this.#write(target, { ...current, state: outcome, request_id: row.request_id, receipt, error_code: receipt.code, edit_hold: null });
          }
          const paused = this.#db.prepare(`SELECT items.intent_json, targets.target FROM outbox_items AS items
            JOIN outbox_targets AS targets USING(scope) WHERE items.queue_eligible=0
              AND json_extract(items.intent_json,'$.state')='queued'`).all() as { intent_json: string; target: string }[];
          for (const row of paused) {
            const target = JSON.parse(row.target) as OutboxTarget;
            const current = JSON.parse(row.intent_json) as SharedOutboxItem;
            this.#write(target, { ...current, state: "refused", error_code: "outbox-transfer-overtaken", edit_hold: null });
          }
        }
        if (!attempts.some(column => column.name === "unknown_since")) {
          const unresolved = this.#db.prepare(`SELECT scope,id,intent_json FROM outbox_items
            WHERE json_extract(intent_json,'$.state') IN ('unknown','sending')`).all() as { scope: string; id: string; intent_json: string }[];
          for (const row of unresolved) {
            const current = JSON.parse(row.intent_json) as SharedOutboxItem;
            if (!current.request_id) continue;
            const existing = this.#db.prepare("SELECT scope,intent_id FROM outbox_attempts WHERE request_id=?")
              .get(current.request_id) as { scope: string; intent_id: string } | undefined;
            if (existing && (existing.scope !== row.scope || existing.intent_id !== row.id)) throw new Error("attempt identity conflict");
            if (!existing) this.#db.prepare("INSERT INTO outbox_attempts(request_id,scope,intent_id,payload_hash,receipt) VALUES(?,?,?,?,?)")
              .run(current.request_id, row.scope, row.id, fingerprint(JSON.stringify([current.text, "historical"])), current.receipt ? JSON.stringify(current.receipt) : null);
            if (current.state === "unknown") this.#db.prepare("UPDATE outbox_attempts SET unknown_since=COALESCE(unknown_since,?) WHERE request_id=?")
              .run(current.updated_at, current.request_id);
            if (current.state === "sending" && current.receipt?.outcome === "pending") this.#db.prepare("UPDATE outbox_attempts SET pending_since=COALESCE(pending_since,?) WHERE request_id=?")
              .run(current.updated_at, current.request_id);
          }
        }
        if (!attempts.some(column => column.name === "blocker_id")) {
          this.#db.exec("UPDATE outbox_attempts SET blocker_id=lower(hex(randomblob(32))) WHERE blocker_id IS NULL");
          this.#db.exec("CREATE UNIQUE INDEX outbox_attempts_blocker_id ON outbox_attempts(blocker_id)");
        }
        const stops = this.#db.prepare("PRAGMA table_info(outbox_stop_operations)").all() as { name: string }[];
        for (const column of ["delegation_id", "caller_machine", "caller_session_id", "caller_incarnation"]) {
          if (!stops.some(existing => existing.name === column)) this.#db.exec(`ALTER TABLE outbox_stop_operations ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
        }
        if (!stops.some(column => column.name === "retry_until_epoch")) this.#db.exec("ALTER TABLE outbox_stop_operations ADD COLUMN retry_until_epoch INTEGER NOT NULL DEFAULT 0");
        for (const column of ["stop_result", "code"]) {
          if (!stops.some(existing => existing.name === column)) this.#db.exec(`ALTER TABLE outbox_stop_operations ADD COLUMN ${column} TEXT`);
        }
        const lifecycle = this.#db.prepare("PRAGMA table_info(outbox_lifecycle)").all() as { name: string }[];
        if (!lifecycle.some(column => column.name === "incarnation")) {
          this.#db.exec("ALTER TABLE outbox_lifecycle ADD COLUMN incarnation TEXT");
          this.#db.exec("ALTER TABLE outbox_lifecycle ADD COLUMN owner_token TEXT");
          this.#db.exec("ALTER TABLE outbox_lifecycle ADD COLUMN operation TEXT");
        }
        if (!attempts.some(column => column.name === "observed_idle_only")) {
          this.#db.exec("ALTER TABLE outbox_attempts ADD COLUMN observed_idle_only INTEGER NOT NULL DEFAULT 0");
        }
        if (!attempts.some(column => column.name === "require_unblocked")) {
          this.#db.exec("ALTER TABLE outbox_attempts ADD COLUMN require_unblocked INTEGER NOT NULL DEFAULT 0");
        }
        if (!attempts.some(column => column.name === "idle_without_boundary")) {
          this.#db.exec("ALTER TABLE outbox_attempts ADD COLUMN idle_without_boundary INTEGER NOT NULL DEFAULT 0");
        }
        // A settle in progress holds a token; only the latest one may record an inconclusive result.
        if (!attempts.some(column => column.name === "settle_check")) {
          this.#db.exec("ALTER TABLE outbox_attempts ADD COLUMN settle_check TEXT");
        }
        if (!attempts.some(column => column.name === "settle_inconclusive_at")) {
          this.#db.exec("ALTER TABLE outbox_attempts ADD COLUMN settle_inconclusive_at INTEGER");
        }
        this.#db.exec(`CREATE TABLE IF NOT EXISTS outbox_confirmed_resends (
          request_id TEXT PRIMARY KEY, intent_id TEXT NOT NULL, successor_id TEXT NOT NULL,
          principal_id TEXT NOT NULL, confirmed_at INTEGER NOT NULL
        ) STRICT`);
        if (!columns.some(column => column.name === "retried_at")) {
          this.#db.exec("ALTER TABLE outbox_items ADD COLUMN retried_at INTEGER NOT NULL DEFAULT 0");
        }
        if (!columns.some(column => column.name === "compaction_seen_at")) {
          this.#db.exec("ALTER TABLE outbox_items ADD COLUMN compaction_seen_at INTEGER NOT NULL DEFAULT 0");
        }
        if (!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE name='outbox_gateable_sessions'").get()) {
          // An earlier attempt that carried an idle boundary proves its session was gateable.
          this.#db.exec(`CREATE TABLE outbox_gateable_sessions (
              machine TEXT NOT NULL, session_id TEXT NOT NULL, incarnation TEXT NOT NULL,
              PRIMARY KEY(machine,session_id,incarnation)
            ) STRICT;
            INSERT OR IGNORE INTO outbox_gateable_sessions SELECT json_extract(targets.target,'$.machine'),
              json_extract(targets.target,'$.sessionId'),json_extract(targets.target,'$.incarnation')
              FROM outbox_attempts AS attempts JOIN outbox_targets AS targets USING(scope) WHERE attempts.idle_boundary IS NOT NULL`);
        }
        // Dispatch rounds find unsettled work through these indexes; settled history is never scanned.
        this.#db.exec(`CREATE INDEX IF NOT EXISTS outbox_items_state ON outbox_items(json_extract(intent_json,'$.state'),scope);
          CREATE INDEX IF NOT EXISTS outbox_targets_session ON outbox_targets(json_extract(target,'$.machine'),
            json_extract(target,'$.sessionId'),json_extract(target,'$.incarnation'));
          CREATE INDEX IF NOT EXISTS outbox_attempts_boundary ON outbox_attempts(idle_boundary)`);
        // Earlier migrations could stamp existing uncertainty with their startup time.
        for (const [state, column] of [["unknown", "unknown_since"], ["sending", "pending_since"]] as const) {
          this.#db.prepare(`UPDATE outbox_attempts AS attempts SET ${column}=json_extract(items.intent_json,'$.updated_at')
            FROM outbox_items AS items
            WHERE attempts.scope=items.scope AND attempts.intent_id=items.id
              AND attempts.request_id=json_extract(items.intent_json,'$.request_id')
              AND json_extract(items.intent_json,'$.state')=?
              AND attempts.${column} > json_extract(items.intent_json,'$.updated_at')`).run(state);
        }
        if (!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE name='outbox_queue_acknowledgements'").get()) {
          this.#db.exec(`CREATE TABLE outbox_queue_acknowledgements (
            request_id TEXT PRIMARY KEY, intent_id TEXT NOT NULL, principal_id TEXT NOT NULL,
            reason TEXT NOT NULL, acknowledged_at INTEGER NOT NULL
          ) STRICT`);
          const legacy = this.#db.prepare(`SELECT items.intent_json, targets.target FROM outbox_items AS items
            JOIN outbox_targets AS targets USING(scope)
            WHERE json_extract(items.intent_json,'$.state') IN ('unknown','sending')`).all() as { intent_json: string; target: string }[];
          const acknowledge = this.#db.prepare(`INSERT INTO outbox_queue_acknowledgements
            (request_id,intent_id,principal_id,reason,acknowledged_at) VALUES(?,?,?,'pre-queue-upgrade',?)`);
          const recordTime = this.#db.prepare("UPDATE outbox_attempts SET unknown_since=? WHERE request_id=?");
          for (const row of legacy) {
            const target = JSON.parse(row.target) as OutboxTarget;
            const current = JSON.parse(row.intent_json) as SharedOutboxItem;
            if (!current.request_id) continue;
            acknowledge.run(current.request_id, current.id, target.principalId, Date.now());
            if (current.state === "sending") {
              recordTime.run(current.updated_at, current.request_id);
              this.#write(target, { ...current, state: "unknown", receipt: null, error_code: "structured-prompt-outcome-unknown" });
            }
          }
        }
        // Legacy rows gain identity, never guessed operation provenance.
        for (const row of this.#db.prepare("SELECT machine,session_id FROM outbox_lifecycle WHERE owner_token IS NULL").all() as { machine: string; session_id: string }[]) {
          this.#db.prepare("UPDATE outbox_lifecycle SET owner_token=? WHERE machine=? AND session_id=?")
            .run(randomUUID(), row.machine, row.session_id);
        }
      });
    } catch {
      try { db?.close(); } catch { /* Preserve the fixed refusal. */ }
      throw new OutboxError("outbox-durability-unavailable", 503);
    }
  }
  close(): void { this.#db.close(); }
  #pauseRow(): PauseRow | undefined {
    return this.#db.prepare("SELECT owner_token,started_at,expires_at,ended_at FROM outbox_pause WHERE id=1").get() as PauseRow | undefined;
  }
  paused(now = Date.now()): boolean {
    const row = this.#pauseRow();
    return row !== undefined && pauseLive(row, now);
  }
  /** Stop every new reply and claim until `resume` or the expiry. Repeating a live pause never extends it. */
  pause(token: string, durationMs: number, now = Date.now()): { readonly expires_at: number } {
    if (!isPromptRequestId(token) || !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > OUTBOX_PAUSE_MAX_MS)
      throw new OutboxError("outbox-invalid-request", 400);
    return this.#transaction(() => {
      const current = this.#pauseRow();
      if (current && pauseLive(current, now)) {
        if (current.owner_token !== token) throw new OutboxError("outbox-pause-busy", 409);
        return { expires_at: current.expires_at };
      }
      // A late retry of a finished operation must not pause the edge again.
      if (current?.owner_token === token) throw new OutboxError("outbox-pause-ended", 409);
      this.#db.prepare("INSERT OR REPLACE INTO outbox_pause(id,owner_token,started_at,expires_at,ended_at) VALUES(1,?,?,?,NULL)")
        .run(token, now, now + durationMs);
      return { expires_at: now + durationMs };
    });
  }
  /** End the caller's own pause. `false` means that it had already ended, so replies were accepted since. */
  resume(token: string, now = Date.now()): boolean {
    return this.#transaction(() => {
      const current = this.#pauseRow();
      if (current?.owner_token !== token) throw new OutboxError("outbox-pause-not-owner", 409);
      if (!pauseLive(current, now)) return false;
      this.#db.prepare("UPDATE outbox_pause SET ended_at=? WHERE id=1").run(now);
      return true;
    });
  }
  pauseStatus(now = Date.now()): OutboxPauseStatus {
    return this.#transaction(() => {
      const current = this.#pauseRow();
      const live = current && pauseLive(current, now) ? current : undefined;
      const { open } = this.#db.prepare("SELECT count(*) AS open FROM outbox_open_sends WHERE deadline_at>?").get(now) as { open: number };
      const counts = new Map((this.#db.prepare(`SELECT json_extract(intent_json,'$.state') AS state, count(*) AS count FROM outbox_items
        WHERE json_extract(intent_json,'$.state') IN ('queued','sending','unknown') GROUP BY 1`).all() as { state: string; count: number }[])
        .map(row => [row.state, row.count]));
      return { paused: live !== undefined, owner_token: live?.owner_token ?? null, expires_at: live?.expires_at ?? null,
        remaining_ms: live ? live.expires_at - now : 0, in_flight: open,
        queued: counts.get("queued") ?? 0, sending: counts.get("sending") ?? 0, unknown: counts.get("unknown") ?? 0 };
    });
  }
  #requireUnpaused(now = Date.now()): void {
    if (this.paused(now)) throw new OutboxError(OUTBOX_MAINTENANCE, 503);
  }
  /** Callers return an existing result first; only new work needs an open edge and session. */
  #requireOpen(target: OutboxTarget): void {
    this.#requireUnpaused();
    if (this.#lifecycleBlocked(target)) throw new OutboxError("outbox-lifecycle-pending", 409);
  }
  #recordSend(id: string, deadlineAt: number, now: number): void {
    this.#db.prepare("DELETE FROM outbox_open_sends WHERE deadline_at<=?").run(now);
    // The request timer starts a little later than this record.
    this.#db.prepare("INSERT INTO outbox_open_sends(id,deadline_at) VALUES(?,?)").run(id, deadlineAt + 1_000);
  }
  /** Admit one direct post to a host. A pause refuses it here or counts it until `endSend`. */
  beginSend(timeoutMs: number): string {
    return this.#transaction(() => {
      const now = Date.now();
      this.#requireUnpaused(now);
      const id = randomUUID();
      this.#recordSend(id, now + timeoutMs, now);
      return id;
    });
  }
  endSend(id: string): void {
    // The post has its own result. A record that stays behind lapses at its deadline.
    try { this.#db.prepare("DELETE FROM outbox_open_sends WHERE id=?").run(id); } catch { /* See above. */ }
  }
  /** Read the attempt recorded before dispatch, even while its receipt is pending. */
  intentForRequest(target: OutboxTarget, requestId: string): string | undefined {
    const row = this.#db.prepare("SELECT intent_id FROM outbox_attempts WHERE request_id=? AND scope=?")
      .get(requestId, key(target)) as { intent_id: string } | undefined;
    return row?.intent_id;
  }

  #transaction<T>(action: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try { const result = action(); this.#db.exec("COMMIT"); return result; }
    catch (error) { this.#db.exec("ROLLBACK"); throw error; }
  }
  #target(target: OutboxTarget): TargetRow | undefined {
    return this.#db.prepare("SELECT * FROM outbox_targets WHERE scope=?").get(key(target)) as unknown as TargetRow | undefined;
  }
  #rows(target: OutboxTarget): ItemRow[] {
    return this.#db.prepare("SELECT * FROM outbox_items WHERE scope=? ORDER BY sequence").all(key(target)) as unknown as ItemRow[];
  }
  #count(): number {
    return (this.#db.prepare(`SELECT (SELECT count(*) FROM outbox_items)
      + (SELECT count(*) FROM outbox_retired_attempts) AS count`).get() as { count: number }).count;
  }
  /**
   * At capacity the oldest submitted/command_dispatched/cancelled rows make room, keeping the
   * newest `keep` rows untouched (#1051). Retained admission records fence late
   * PUT replay even after edited terminal items leave the visible list.
   */
  #prune(scope: string | null, keep: number): void {
    const where = scope === null ? "" : "scope=? AND";
    const args = scope === null ? [keep] : [scope, scope, keep];
    const older = `sequence < (SELECT min(sequence) FROM (SELECT sequence FROM outbox_items ${scope === null ? "" : "WHERE scope=?"} ORDER BY sequence DESC LIMIT ?))`;
    this.#db.prepare(`INSERT INTO outbox_cancellations(scope,id,admission_hash,value)
      SELECT scope,id,admission_hash,intent_json FROM outbox_items
      WHERE ${where} json_extract(intent_json,'$.state') = 'cancelled' AND ${older}`)
      .run(...args);
    this.#db.prepare(`INSERT INTO outbox_terminal_admissions(scope,id,admission_hash,value)
      SELECT scope,id,admission_hash,json_remove(intent_json,'$.text') FROM outbox_items
      WHERE ${where} json_extract(intent_json,'$.state') IN ('submitted','command_dispatched') AND ${older}`)
      .run(...args);
    const terminal = `${where} json_extract(intent_json,'$.state') IN ('submitted','command_dispatched','cancelled') AND ${older}`;
    this.#db.prepare(`UPDATE outbox_extension_inputs SET retired_item=json_remove(retired.intent_json,'$.text','$.edit_hold')
      FROM (SELECT scope,id,intent_json FROM outbox_items WHERE ${terminal}) AS retired
      WHERE outbox_extension_inputs.scope=retired.scope AND intent_id=retired.id`).run(...args);
    this.#db.prepare(`DELETE FROM outbox_items WHERE ${terminal}`)
      .run(...args);
  }
  #row(target: OutboxTarget, id: string): ItemRow | undefined {
    return this.#db.prepare("SELECT * FROM outbox_items WHERE scope=? AND id=?").get(key(target), id) as unknown as ItemRow | undefined;
  }
  #ensure(target: OutboxTarget): void {
    this.#db.prepare("INSERT OR IGNORE INTO outbox_targets(scope,target,revision,holds) VALUES(?,?,0,'[]')")
      .run(key(target), JSON.stringify(target));
  }
  #bump(target: OutboxTarget): void {
    this.#db.prepare("UPDATE outbox_targets SET revision=revision+1 WHERE scope=?").run(key(target));
  }
  #queueRevision(target: OutboxTarget): number {
    // The queue revision covers all principal views of this session incarnation.
    const row = this.#db.prepare(`SELECT COALESCE(SUM(revision),0) AS revision FROM outbox_targets
      WHERE json_extract(target,'$.machine')=? AND json_extract(target,'$.sessionId')=?
        AND json_extract(target,'$.incarnation')=?`).get(target.machine, target.sessionId, target.incarnation) as { revision: number };
    return row.revision;
  }
  #write(target: OutboxTarget, value: SharedOutboxItem, nextAttemptAt = 0, compactionRetryUntil: number | null = null): SharedOutboxItem {
    const updated = { ...value, revision: value.revision + 1, updated_at: Date.now() };
    this.#db.prepare("UPDATE outbox_items SET intent_json=?,next_attempt_at=?,compaction_retry_until=COALESCE(?,compaction_retry_until) WHERE scope=? AND id=?")
      .run(JSON.stringify(updated), nextAttemptAt, compactionRetryUntil, key(target), value.id);
    if (value.edit_hold === null) this.#db.prepare("DELETE FROM outbox_hold_blockers WHERE scope=? AND intent_id=?").run(key(target), value.id);
    this.#bump(target); return updated;
  }
  #lifecycleBlocked(target: OutboxTarget): boolean {
    return Boolean(this.#db.prepare("SELECT 1 FROM outbox_lifecycle WHERE machine=? AND session_id=?")
      .get(target.machine, target.sessionId)) || Boolean(this.#db.prepare(
        "SELECT 1 FROM outbox_stop_blocks WHERE machine=? AND session_id=? AND incarnation=?")
        .get(target.machine, target.sessionId, target.incarnation));
  }
  snapshot(target: OutboxTarget): SharedOutboxSnapshot {
    return this.#transaction(() => {
      const row = this.#target(target);
      return { revision: row?.revision ?? 0, items: this.#rows(target).map(item), compose_holds: row ? JSON.parse(row.holds) as string[] : [] };
    });
  }
  /** Ordered queue view; its revision spans every principal for the incarnation. */
  queueSnapshot(target: OutboxTarget, principalRevision = false): SharedOutboxSnapshot {
    return this.#transaction(() => {
      const row = this.#target(target);
      const rows = this.#db.prepare("SELECT * FROM outbox_items WHERE scope=? ORDER BY queue_position,sequence")
        .all(key(target)) as unknown as ItemRow[];
      const items = rows.map(row => {
        const value = item(row);
        return { ...value, delivery_state: deliveryState[value.state] };
      });
      // Interactive readers cannot reorder the shared queue or observe another principal's changes.
      const revision = principalRevision ? row?.revision ?? 0 : this.#queueRevision(target);
      return { revision, items, compose_holds: row ? JSON.parse(row.holds) as string[] : [] };
    });
  }
  #editable(target: OutboxTarget, id: string, revision: number): SharedOutboxItem {
    const current = this.get(target, id);
    if (!current) throw new OutboxError("outbox-intent-not-found", 404);
    if (current.revision !== revision) throw new OutboxError("outbox-revision-conflict", 409);
    if (current.state !== "queued" || current.request_id !== null || (current.receipt?.outcome !== "refused" && this.#db.prepare(
      "SELECT 1 FROM outbox_attempts WHERE scope=? AND intent_id=? LIMIT 1").get(key(target), id))) throw new OutboxError("outbox-not-editable", 409);
    return current;
  }
  holdQueueItem(target: OutboxTarget, id: string, revision: number, hold: string): SharedOutboxItem {
    return this.#transaction(() => {
      const current = this.#editable(target, id, revision);
      if (!hold || current.edit_hold) throw new OutboxError("outbox-edit-hold-conflict", 409);
      const held = this.#write(target, { ...current, edit_hold: hold }, this.#row(target, id)!.next_attempt_at);
      this.#db.prepare("INSERT INTO outbox_hold_blockers(scope,intent_id,blocker_id) VALUES(?,?,?)")
        .run(key(target), id, randomBytes(32).toString("hex"));
      return held;
    });
  }
  editQueueItem(target: OutboxTarget, id: string, revision: number, hold: string, text: string): SharedOutboxItem {
    return this.#transaction(() => {
      const current = this.#editable(target, id, revision);
      if (!hold || current.edit_hold !== hold) throw new OutboxError("outbox-edit-hold-conflict", 409);
      if (!validOutboxText(text)) throw new OutboxError("outbox-invalid-text", 400);
      if (this.#share(target).bytes - Buffer.byteLength(current.text, "utf8") + Buffer.byteLength(text, "utf8") > TRANSFER_SHARE_MAX_BYTES)
        throw new OutboxError("outbox-capacity", 507);
      const extension = this.#db.prepare("SELECT admission FROM outbox_extension_inputs WHERE scope=? AND intent_id=?")
        .get(key(target), id) as { admission: string } | undefined;
      if (extension && !text.startsWith((JSON.parse(extension.admission) as ExtensionOutboxInput).source.prefix))
        throw new OutboxError("outbox-source-prefix-required", 409);
      return this.#write(target, { ...current, text, edit_hold: null }, this.#row(target, id)!.next_attempt_at);
    });
  }
  releaseQueueHold(target: OutboxTarget, id: string, revision: number, hold: string): SharedOutboxItem {
    return this.#transaction(() => {
      const current = this.#editable(target, id, revision);
      if (!hold || current.edit_hold !== hold) throw new OutboxError("outbox-edit-hold-conflict", 409);
      return this.#write(target, { ...current, edit_hold: null }, this.#row(target, id)!.next_attempt_at);
    });
  }
  cancelQueueItem(target: OutboxTarget, id: string, revision: number, hold: string | null): SharedOutboxItem {
    return this.#transaction(() => {
      const current = this.get(target, id);
      if (!current) throw new OutboxError("outbox-intent-not-found", 404);
      if (current.revision !== revision) throw new OutboxError("outbox-revision-conflict", 409);
      // While Claude compacts, the reply is claimed almost all the time. The open attempt decides; settle applies the request.
      if (current.state === "sending" && current.error_code === CLAUDE_COMPACTION_IN_PROGRESS) {
        return this.#write(target, { ...current, cancel_requested: true }, this.#row(target, id)!.next_attempt_at);
      }
      if (current.state !== "queued" || current.request_id !== null) throw new OutboxError("outbox-not-editable", 409);
      if (current.edit_hold !== hold) throw new OutboxError("outbox-edit-hold-conflict", 409);
      return this.#write(target, { ...current, state: "cancelled", edit_hold: null });
    });
  }
  reorderQueueItem(target: OutboxTarget, id: string, revision: number, queueRevision: number, beforeId: string | null): void {
    this.#transaction(() => {
      const current = this.#editable(target, id, revision);
      if (current.edit_hold || this.#queueRevision(target) !== queueRevision) throw new OutboxError("outbox-revision-conflict", 409);
      const scope = key(target);
      const rows = this.#db.prepare(`SELECT items.* FROM outbox_items AS items JOIN outbox_targets AS targets USING(scope)
        WHERE json_extract(targets.target,'$.machine')=? AND json_extract(targets.target,'$.sessionId')=?
          AND json_extract(targets.target,'$.incarnation')=? ORDER BY items.queue_position,items.sequence`)
        .all(target.machine, target.sessionId, target.incarnation) as unknown as ItemRow[];
      const before = beforeId === null ? undefined : rows.find(row => row.scope === scope && row.id === beforeId);
      if (beforeId !== null && (!before || beforeId === id || item(before).state !== "queued")) throw new OutboxError("outbox-not-editable", 409);
      const moving = rows.find(row => row.scope === scope && row.id === id)!;
      const from = rows.indexOf(moving), to = before ? rows.indexOf(before) : rows.length;
      const crossed = from < to ? rows.slice(from + 1, to) : rows.slice(to, from);
      if (crossed.some(row => row.scope !== scope && ["queued", "sending", "unknown"].includes(item(row).state)))
        throw new OutboxError("outbox-cross-principal-order", 409);
      const ordered = rows.filter(row => row !== moving);
      if (before) ordered.splice(ordered.indexOf(before), 0, moving);
      else ordered.push(moving);
      const update = this.#db.prepare("UPDATE outbox_items SET queue_position=? WHERE scope=? AND id=?");
      for (const [position, row] of ordered.entries()) update.run(position + 1, row.scope, row.id);
      this.#bump(target);
    });
  }
  get(target: OutboxTarget, id: string): SharedOutboxItem | undefined {
    const row = this.#row(target, id);
    if (row) return item(row);
    const cancelled = this.#db.prepare("SELECT value FROM outbox_cancellations WHERE scope=? AND id=?")
      .get(key(target), id) as { value: string } | undefined;
    return cancelled ? JSON.parse(cancelled.value) as SharedOutboxItem : undefined;
  }
  extensionInput(input: ExtensionOutboxKey): ExtensionOutboxEntry | undefined {
    return this.#extensionInput("principal_id=? AND extension_id=? AND channel=? AND input_id=?",
      input.principalId, input.extensionId, input.channel, input.inputId);
  }

  /** Resolve only the admission owned by this principal and extension. */
  extensionInputForDelivery(principalId: string, extensionId: string,
    selector: { outboxIntentId: string } | { receiptRequestId: string }): ExtensionOutboxEntry | undefined {
    if ("receiptRequestId" in selector) {
      return this.#extensionInput(`principal_id=? AND extension_id=? AND (extension.scope,extension.intent_id)=
        (SELECT scope,intent_id FROM outbox_attempts WHERE request_id=?)`,
        principalId, extensionId, selector.receiptRequestId);
    }
    const current = this.#extensionInput("principal_id=? AND extension_id=? AND extension.intent_id=?",
      principalId, extensionId, selector.outboxIntentId);
    if (current) return current;
    const prior = this.#db.prepare(`SELECT channel,input_id FROM outbox_extension_resends
      WHERE principal_id=? AND extension_id=? AND prior_id=?`)
      .get(principalId, extensionId, selector.outboxIntentId) as { channel: string; input_id: string } | undefined;
    return prior && this.extensionInput({ principalId, extensionId, channel: prior.channel, inputId: prior.input_id });
  }

  /**
   * The persisted route grant of an extension-owned item, keyed by its exact target
   * scope and intent. Returns undefined for a core-admitted item, so the retry
   * authorization checkpoint only gates work an extension actually owns.
   */
  extensionGrantFor(target: OutboxTarget, intentId: string): ExtensionOutboxGrant | undefined {
    const row = this.#db.prepare("SELECT admission FROM outbox_extension_inputs WHERE scope=? AND intent_id=?")
      .get(key(target), intentId) as { admission: string } | undefined;
    return row ? (JSON.parse(row.admission) as ExtensionOutboxInput).grant : undefined;
  }

  /** The archive label of an extension-owned item. Browser reads never include it. */
  telegramMessageIdFor(target: OutboxTarget, intentId: string): string | undefined {
    const row = this.#db.prepare("SELECT admission FROM outbox_extension_inputs WHERE scope=? AND intent_id=?")
      .get(key(target), intentId) as { admission: string } | undefined;
    return row ? (JSON.parse(row.admission) as ExtensionOutboxInput).telegramMessageId : undefined;
  }

  #extensionInput(where: string, ...parameters: string[]): ExtensionOutboxEntry | undefined {
    const row = this.#db.prepare(`SELECT admission, extension.admission_hash, COALESCE(json_remove(items.intent_json,'$.text','$.edit_hold'),retired_item) AS item
      FROM outbox_extension_inputs AS extension LEFT JOIN outbox_items AS items
        ON items.scope=extension.scope AND items.id=extension.intent_id
      WHERE ${where}`).get(...parameters) as { admission: string; admission_hash: string; item: string } | undefined;
    if (!row) return undefined;
    return { ...JSON.parse(row.admission) as ExtensionOutboxInput,
      admissionHash: row.admission_hash, item: JSON.parse(row.item) as ExtensionOutboxEntry["item"] };
  }
  admitExtensionInput(input: ExtensionOutboxKey, admission: ExtensionOutboxInput, originalText: string,
    credentialGeneration: string, deviceId: string | null): { created: boolean; entry: ExtensionOutboxEntry } {
    const { target, source, telegramMessageId } = admission;
    // Without an id the hash is the one that stored rows already have.
    const admissionHash = fingerprint(JSON.stringify([key(target), originalText, source.label, source.prefix,
      ...(telegramMessageId === undefined ? [] : [telegramMessageId])]));
    return this.#transaction(() => {
      const existing = this.extensionInput(input);
      if (existing) {
        if (existing.admissionHash !== admissionHash) throw new OutboxError("outbox-intent-conflict", 409);
        return { created: false, entry: existing };
      }
      const intentId = randomUUID();
      const { item } = this.#admit(target, intentId, source.prefix + originalText, credentialGeneration, deviceId);
      this.#db.prepare(`INSERT INTO outbox_extension_inputs
        (principal_id,extension_id,channel,input_id,scope,intent_id,admission_hash,admission) VALUES(?,?,?,?,?,?,?,?)`)
        .run(input.principalId, input.extensionId, input.channel, input.inputId, key(target), intentId, admissionHash, JSON.stringify(admission));
      return { created: true, entry: { ...admission, admissionHash, item } };
    });
  }
  admit(target: OutboxTarget, id: string, text: string, credentialGeneration: string, deviceId: string | null = null): { created: boolean; item: SharedOutboxItem } {
    return this.#transaction(() => this.#admit(target, id, text, credentialGeneration, deviceId));
  }
  #share(target: OutboxTarget): { count: number; bytes: number } {
    return this.#db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(json_extract(items.intent_json,'$.text') AS BLOB))),0) AS bytes
      FROM outbox_items AS items JOIN outbox_targets AS targets USING(scope)
      WHERE json_extract(targets.target,'$.principalId')=? AND json_extract(targets.target,'$.machine')=?
        AND json_extract(targets.target,'$.sessionId')=?
        AND json_extract(items.intent_json,'$.state') IN ('queued','sending','unknown','refused')`)
      .get(target.principalId, target.machine, target.sessionId) as { count: number; bytes: number };
  }
  #admit(target: OutboxTarget, id: string, text: string, credentialGeneration: string, deviceId: string | null, transfer = false): { created: boolean; item: SharedOutboxItem } {
    const existing = this.#row(target, id);
    if (existing) {
      if (existing.admission_hash !== fingerprint(text)) throw new OutboxError("outbox-intent-conflict", 409);
      return { created: false, item: item(existing) };
    }
    const cancelled = this.#db.prepare("SELECT admission_hash,value FROM outbox_cancellations WHERE scope=? AND id=?")
      .get(key(target), id) as { admission_hash: string; value: string } | undefined;
    if (cancelled) {
      if (cancelled.admission_hash !== fingerprint(text)) throw new OutboxError("outbox-intent-conflict", 409);
      return { created: false, item: JSON.parse(cancelled.value) as SharedOutboxItem };
    }
    const terminal = this.#db.prepare("SELECT admission_hash FROM outbox_terminal_admissions WHERE scope=? AND id=?")
      .get(key(target), id) as { admission_hash: string } | undefined;
    if (terminal) {
      if (terminal.admission_hash !== fingerprint(text)) throw new OutboxError("outbox-intent-conflict", 409);
      throw new OutboxError("outbox-admission-replay-pruned", 409);
    }
    const pruned = this.#db.prepare("SELECT 1 FROM outbox_attempts WHERE scope=? AND intent_id=? LIMIT 1")
      .get(key(target), id);
    if (pruned) throw new OutboxError("outbox-admission-replay-pruned", 409);
    this.#requireOpen(target);
    if (!transfer) {
      const share = this.#share(target);
      if (share.count >= TRANSFER_SHARE_MAX_ITEMS || share.bytes + Buffer.byteLength(text, "utf8") > TRANSFER_SHARE_MAX_BYTES)
        throw new OutboxError("outbox-capacity", 507);
    }
    if (!transfer && this.#rows(target).length >= SHARED_OUTBOX_MAX_ITEMS) this.#prune(key(target), SHARED_OUTBOX_MAX_ITEMS / 2);
    if (this.#count() >= STORE_MAX_ITEMS) {
      const { keep } = this.#db.prepare("SELECT count(*) / 2 AS keep FROM outbox_items").get() as { keep: number };
      this.#prune(null, keep);
    }
    if ((!transfer && this.#rows(target).length >= SHARED_OUTBOX_MAX_ITEMS) || this.#count() >= STORE_MAX_ITEMS) throw new OutboxError("outbox-capacity", 507);
    this.#ensure(target);
    const now = Date.now();
    const value: SharedOutboxItem = { id, text, session_incarnation: target.incarnation, state: "queued", revision: 1,
      created_at: now, updated_at: now, request_id: null, receipt: null, edit_hold: null, error_code: null };
    this.#db.prepare(`INSERT INTO outbox_items(scope,id,admission_hash,credential_generation,next_attempt_at,intent_json,queue_eligible,device_id,queue_position)
      VALUES(?,?,?,?,?,?,1,?,(SELECT COALESCE(MAX(sequence),0)+1 FROM outbox_items))`)
      .run(key(target), id, fingerprint(text), credentialGeneration, 0, JSON.stringify(value), deviceId);
    this.#bump(target); return { created: true, item: value };
  }
  /** Atomically transfer a browser queue; historical attempts are lookup-only. */
  transfer(target: OutboxTarget, entries: readonly { id: string; text: string; request_id: string | null }[],
    credentialGeneration: string, deviceId: string | null = null): void {
    this.#transaction(() => {
      const batchHash = fingerprint(JSON.stringify([target.incarnation, entries]));
      const batchArgs = [target.principalId, target.machine, target.sessionId];
      const previous = this.#db.prepare("SELECT batch_hash FROM outbox_transfer_batches WHERE principal_id=? AND machine=? AND session_id=?")
        .get(...batchArgs) as { batch_hash: string } | undefined;
      const replay = previous?.batch_hash === batchHash;
      if (!replay) {
        const share = this.#share(target);
        const newEntries = entries.filter(entry => !this.#row(target, entry.id)
          && !this.#db.prepare("SELECT 1 FROM outbox_cancellations WHERE scope=? AND id=? UNION ALL SELECT 1 FROM outbox_terminal_admissions WHERE scope=? AND id=? UNION ALL SELECT 1 FROM outbox_attempts WHERE scope=? AND intent_id=? LIMIT 1")
            .get(key(target), entry.id, key(target), entry.id, key(target), entry.id));
        const count = share.count + newEntries.length;
        const bytes = share.bytes + newEntries.reduce((sum, entry) => sum + Buffer.byteLength(entry.text, "utf8"), 0);
        if (newEntries.length && (count > TRANSFER_SHARE_MAX_ITEMS || bytes > TRANSFER_SHARE_MAX_BYTES
          || (previous && count > SHARED_OUTBOX_MAX_ITEMS))) throw new OutboxError("outbox-capacity", 507);
      }
      // Client and edge clocks do not prove ordering. Any retained prior claim
      // makes a transferred unattempted row require an explicit choice.
      const priorClaim = this.#db.prepare(`SELECT 1 FROM outbox_attempts AS attempts JOIN outbox_targets AS targets USING(scope)
        WHERE json_extract(targets.target,'$.machine')=? AND json_extract(targets.target,'$.sessionId')=?
          AND json_extract(targets.target,'$.incarnation')=? LIMIT 1`)
        .get(target.machine, target.sessionId, target.incarnation);
      const created: string[] = [];
      for (const entry of entries) {
        let admitted: ReturnType<OutboxStore["admit"]>;
        try { admitted = this.#admit(target, entry.id, entry.text, credentialGeneration, deviceId, true); }
        catch (error) {
          if (error instanceof OutboxError && error.code === "outbox-admission-replay-pruned") continue;
          throw error;
        }
        if (admitted.created) {
          created.push(entry.id);
          if (entry.request_id) {
            const conflict = this.#db.prepare("SELECT scope,intent_id FROM outbox_attempts WHERE request_id=?").get(entry.request_id);
            if (conflict) throw new OutboxError("outbox-intent-conflict", 409);
            this.#db.prepare("INSERT INTO outbox_attempts(request_id,scope,intent_id,payload_hash,idle_boundary,unknown_since,blocker_id) VALUES(?,?,?,?,NULL,?,?)")
              .run(entry.request_id, key(target), entry.id, fingerprint(JSON.stringify([entry.text, "historical"])), Date.now(), randomBytes(32).toString("hex"));
            this.#write(target, { ...admitted.item, state: "unknown", request_id: entry.request_id,
              receipt: { request_id: entry.request_id, session_id: target.sessionId, session_incarnation: target.incarnation,
                outcome: "unknown", code: "structured-prompt-outcome-unknown" }, error_code: "structured-prompt-outcome-unknown" });
          } else if (priorClaim) {
            this.#write(target, { ...admitted.item, state: "refused", error_code: "outbox-transfer-overtaken" });
          }
        } else if (entry.request_id && this.intentForRequest(target, entry.request_id) !== entry.id) {
          throw new OutboxError("outbox-intent-conflict", 409);
        }
      }
      if (!previous) this.#db.prepare("INSERT INTO outbox_transfer_batches(principal_id,machine,session_id,batch_hash) VALUES(?,?,?,?)")
        .run(...batchArgs, batchHash);
      if (!created.length) return;
      const rows = this.#db.prepare(`SELECT items.* FROM outbox_items AS items JOIN outbox_targets AS targets USING(scope)
        WHERE json_extract(targets.target,'$.machine')=? AND json_extract(targets.target,'$.sessionId')=?
          AND json_extract(targets.target,'$.incarnation')=? ORDER BY items.queue_position,items.sequence`)
        .all(target.machine, target.sessionId, target.incarnation) as unknown as ItemRow[];
      const moved = entries.flatMap(entry => {
        const row = rows.find(row => row.scope === key(target) && row.id === entry.id);
        return row ? [row] : [];
      });
      // A legacy client cannot prove ordering relative to another principal.
      // Preserve the established global order whenever another principal has rows.
      const ordered = rows.some(row => row.scope !== key(target)) ? rows : [...moved, ...rows.filter(row => !moved.includes(row))];
      const update = this.#db.prepare("UPDATE outbox_items SET queue_position=? WHERE scope=? AND id=?");
      for (const [position, row] of ordered.entries()) update.run(position + 1, row.scope, row.id);
      this.#bump(target);
    });
  }
  /** Retire an attempted reply and admit its linked successor. Runs inside the caller's transaction. */
  #supersede(target: OutboxTarget, current: SharedOutboxItem, predecessor: string, credentialGeneration: string, deviceId: string | null): SharedOutboxItem {
    // The daemon accepts a fresh keyed prompt. Salon owns the link between intents.
    this.#write(target, { ...current, state: "cancelled" });
    const next = this.#admit(target, randomUUID(), current.text, credentialGeneration, deviceId).item;
    // The input key and grant follow the latest intent. Previously returned intent IDs
    // still identify that input, while a receipt lookup remains specific to one request.
    this.#db.prepare(`INSERT INTO outbox_extension_resends
      (principal_id,extension_id,prior_id,channel,input_id)
      SELECT principal_id,extension_id,intent_id,channel,input_id FROM outbox_extension_inputs
      WHERE scope=? AND intent_id=?`).run(key(target), current.id);
    this.#db.prepare("UPDATE outbox_extension_inputs SET intent_id=?,retired_item=NULL WHERE scope=? AND intent_id=?")
      .run(next.id, key(target), current.id);
    return this.#write(target, { ...next, resend_of: predecessor });
  }
  /** Withdraw any earlier inconclusive result; the returned token names the latest settle. */
  beginSettle(attempt: OutboxAttempt): string {
    const token = randomUUID();
    this.#db.prepare("UPDATE outbox_attempts SET settle_check=?,settle_inconclusive_at=NULL WHERE request_id=?")
      .run(token, attempt.item.request_id);
    return token;
  }
  /** Record that the latest settle answered and the reply is still unknown. */
  finishInconclusiveSettle(attempt: OutboxAttempt, token: string): void {
    this.#transaction(() => {
      if (!this.unknownAttempt(attempt.target, attempt.item.request_id!)) return;
      this.#db.prepare("UPDATE outbox_attempts SET settle_inconclusive_at=? WHERE request_id=? AND settle_check=?")
        .run(Date.now(), attempt.item.request_id, token);
    });
  }
  /** The only resend without proof: it needs the user's confirmation and an inconclusive settle. */
  resendUnconfirmed(target: OutboxTarget, id: string, action: UnconfirmedResendAction, credentialGeneration?: string, deviceId: string | null = null): SharedOutboxItem {
    return this.#transaction(() => {
      const current = this.get(target, id);
      if (!current) throw new OutboxError("outbox-intent-not-found", 404);
      if (current.revision !== action.base_revision) throw new OutboxError("outbox-revision-conflict", 409);
      const attempt = this.unknownAttempt(target, action.resend_of);
      if (attempt?.item.id !== id) throw new OutboxError("outbox-not-unknown", 409);
      // An unconfirmed command may have run, so it never runs again.
      if (attempt.shell) throw new OutboxError("outbox-shell-resend-unavailable", 409);
      if (!credentialGeneration) throw new OutboxError("outbox-authorization-changed", 403);
      this.#requireOpen(target);
      const settled = this.#db.prepare("SELECT 1 FROM outbox_attempts WHERE request_id=? AND settle_inconclusive_at IS NOT NULL")
        .get(action.resend_of);
      if (!settled) throw new OutboxError("outbox-settle-required", 409);
      const next = this.#supersede(target, current, action.resend_of, credentialGeneration, deviceId);
      this.#db.prepare("INSERT INTO outbox_confirmed_resends(request_id,intent_id,successor_id,principal_id,confirmed_at) VALUES(?,?,?,?,?)")
        .run(action.resend_of, id, next.id, target.principalId, Date.now());
      return next;
    });
  }
  actOnRefused(target: OutboxTarget, id: string, action: RefusedOutboxAction, credentialGeneration?: string, deviceId: string | null = null): SharedOutboxItem {
    return this.#transaction(() => {
      const current = this.get(target, id);
      if (!current) throw new OutboxError("outbox-intent-not-found", 404);
      if (current.revision !== action.base_revision) throw new OutboxError("outbox-revision-conflict", 409);
      if (current.state !== "refused") throw new OutboxError("outbox-not-refused", 409);
      if (action.operation === "discard_refused") {
        // Keep the item and its refusal receipt as the durable discard record.
        return this.#write(target, { ...current, state: "cancelled", edit_hold: null });
      }
      if (!credentialGeneration) throw new OutboxError("outbox-authorization-changed", 403);
      this.#requireOpen(target);
      const predecessor = resendPredecessor(current);
      if (current.request_id || current.receipt || action.resend_of) {
        // Salon v0.1.173 and earlier send no resend_of. A stored refused receipt is then the only accepted proof.
        const proven = action.resend_of ? action.resend_of === predecessor : current.receipt?.outcome === "refused";
        if (!predecessor || !proven || this.intentForRequest(target, predecessor) !== id)
          throw new OutboxError("outbox-not-refused", 409);
        if (action.resend_of) return this.#supersede(target, current, predecessor, credentialGeneration, deviceId);
      }
      // A local refusal before claim has no daemon request to supersede. A client that sent no resend_of
      // lists only the intents it created, so its reply keeps its intent instead of getting a successor.
      this.#db.prepare("UPDATE outbox_items SET credential_generation=?,device_id=?,queue_eligible=1,compaction_retry_until=0,retried_at=? WHERE scope=? AND id=?")
        .run(credentialGeneration, deviceId, Date.now(), key(target), id);
      // Prior attempt receipts remain in outbox_attempts. Claim allocates a new
      // request ID; replaying this action with its old revision cannot resend.
      return this.#write(target, { ...current, state: "queued", request_id: null, receipt: null, error_code: null, edit_hold: null });
    });
  }
  /** `cancelled` here records that the owner retired an unproven submitted reply; text and receipt stay. */
  retireSubmitted(target: OutboxTarget, id: string, revision: number): SharedOutboxItem {
    return this.#transaction(() => {
      const current = this.get(target, id);
      if (!current) throw new OutboxError("outbox-intent-not-found", 404);
      if (current.revision !== revision) throw new OutboxError("outbox-revision-conflict", 409);
      if (current.state !== "submitted") throw new OutboxError("outbox-not-submitted", 409);
      return this.#write(target, { ...current, state: "cancelled", edit_hold: null });
    });
  }
  /** Minimal blocker identities are opaque outside this store. */
  queueBlockers(target: OutboxTarget): QueueBlocker[] {
    const rows = this.#db.prepare(`SELECT items.*, targets.target FROM outbox_items AS items JOIN outbox_targets AS targets USING(scope)
      WHERE json_extract(targets.target,'$.machine')=? AND json_extract(targets.target,'$.sessionId')=?
        AND json_extract(targets.target,'$.incarnation')=? AND json_extract(items.intent_json,'$.state') IN ('unknown','sending')
      ORDER BY items.queue_position,items.sequence`).all(target.machine, target.sessionId, target.incarnation) as unknown as (ItemRow & { target: string })[];
    const uncertain = rows.flatMap(row => {
      const current = item(row);
      if (!current.request_id || this.#db.prepare("SELECT 1 FROM outbox_queue_acknowledgements WHERE request_id=?").get(current.request_id)) return [];
      const attempt = this.#db.prepare("SELECT pending_since,unknown_since,blocker_id,obsolete FROM outbox_attempts WHERE request_id=?").get(current.request_id) as { pending_since: number | null; unknown_since: number | null; blocker_id: string; obsolete: number } | undefined;
      if (attempt?.obsolete === 1) return [];
      if (current.state === "sending" && (current.receipt?.outcome !== "pending" || attempt?.pending_since == null
        || Date.now() - attempt.pending_since <= PENDING_RELEASE_GRACE_MS)) return [];
      if (!attempt?.blocker_id || (current.state === "unknown" && attempt.unknown_since == null)) return [];
      return [{ id: attempt.blocker_id, kind: "unconfirmed" as const, target: JSON.parse(row.target) as OutboxTarget, item: current,
        since: current.state === "sending" ? attempt!.pending_since! : attempt!.unknown_since! }];
    });
    const holds = this.#db.prepare(`SELECT items.*,targets.target,holds.blocker_id FROM outbox_hold_blockers AS holds
      JOIN outbox_items AS items ON items.scope=holds.scope AND items.id=holds.intent_id JOIN outbox_targets AS targets ON targets.scope=items.scope
      WHERE json_extract(targets.target,'$.machine')=? AND json_extract(targets.target,'$.sessionId')=?
        AND json_extract(targets.target,'$.incarnation')=? AND json_extract(items.intent_json,'$.state')='queued'
        AND json_extract(items.intent_json,'$.edit_hold') IS NOT NULL
      ORDER BY items.queue_position,items.sequence`).all(target.machine, target.sessionId, target.incarnation) as unknown as (ItemRow & { target: string; blocker_id: string })[];
    return [...uncertain, ...holds.map(row => ({ id: row.blocker_id, kind: "hold" as const,
      target: JSON.parse(row.target) as OutboxTarget, item: item(row), since: item(row).updated_at }))];
  }
  #acknowledgeUnknown(target: OutboxTarget, id: string, revision: number, actor: string): SharedOutboxItem {
    const current = this.get(target, id);
    if (!current) throw new OutboxError("outbox-intent-not-found", 404);
    if (current.revision !== revision) throw new OutboxError("outbox-revision-conflict", 409);
    if (!current.request_id || (current.state !== "unknown" && !(current.state === "sending" && current.receipt?.outcome === "pending")))
      throw new OutboxError("outbox-not-unknown", 409);
    if (this.#db.prepare("SELECT 1 FROM outbox_queue_acknowledgements WHERE request_id=?").get(current.request_id)) throw new OutboxError("outbox-revision-conflict", 409);
    this.#db.prepare("INSERT INTO outbox_queue_acknowledgements(request_id,intent_id,principal_id,reason,acknowledged_at) VALUES(?,?,?,?,?)")
      .run(current.request_id, current.id, actor, "acknowledged-unconfirmed-delivery", Date.now());
    return this.#write(target, current);
  }
  releaseBlocker(target: OutboxTarget, blockerId: string, revision: number, privileged: boolean): void {
    this.#transaction(() => {
      const blocker = this.queueBlockers(target).find(value => value.id === blockerId);
      if (!blocker) throw new OutboxError("outbox-intent-not-found", 404);
      if (blocker.target.principalId !== target.principalId && !privileged) throw new OutboxError("outbox-authorization-changed", 403);
      if (blocker.kind === "hold") {
        const current = this.get(blocker.target, blocker.item.id);
        if (!current || current.revision !== revision || !current.edit_hold) throw new OutboxError("outbox-revision-conflict", 409);
        this.#db.prepare("INSERT INTO outbox_queue_acknowledgements(request_id,intent_id,principal_id,reason,acknowledged_at) VALUES(?,?,?,?,?)")
          .run(blocker.id, current.id, target.principalId, "released-edit-hold", Date.now());
        this.#write(blocker.target, { ...current, edit_hold: null }, this.#row(blocker.target, current.id)!.next_attempt_at);
        return;
      }
      this.#acknowledgeUnknown(blocker.target, blocker.item.id, revision, target.principalId);
    });
  }
  #retirable(target: OutboxTarget, blockerId?: string): RetirableAttempt[] {
    const rows = this.#db.prepare(`SELECT items.scope,items.id AS intent_id,targets.target,attempts.blocker_id,attempts.request_id,
      json_extract(items.intent_json,'$.revision') AS revision,
      COALESCE(attempts.unknown_since,attempts.pending_since,json_extract(items.intent_json,'$.updated_at')) AS since
      FROM outbox_items AS items JOIN outbox_targets AS targets USING(scope)
      JOIN outbox_attempts AS attempts ON attempts.request_id=json_extract(items.intent_json,'$.request_id')
        AND attempts.scope=items.scope AND attempts.intent_id=items.id
      WHERE json_extract(targets.target,'$.machine')=? AND json_extract(targets.target,'$.sessionId')=?
        AND json_extract(items.intent_json,'$.state') IN ('sending','unknown') AND attempts.blocker_id IS NOT NULL
        AND (attempts.obsolete=1 OR EXISTS (SELECT 1 FROM outbox_queue_acknowledgements AS acknowledged
          WHERE acknowledged.request_id=attempts.request_id))
        ${blockerId === undefined ? "ORDER BY items.sequence" : "AND attempts.blocker_id=?"}`)
      .all(target.machine, target.sessionId, ...(blockerId === undefined ? [] : [blockerId])) as {
        scope: string; intent_id: string; target: string; blocker_id: string; request_id: string; revision: number; since: number;
      }[];
    return rows.map(row => ({ id: row.blocker_id, revision: row.revision, target: JSON.parse(row.target) as OutboxTarget,
      scope: row.scope, intentId: row.intent_id, requestId: row.request_id, since: row.since }));
  }
  /**
   * Every attempt the actor may retire in one step: an unconfirmed attempt still blocking the queue and
   * a released one still holding its saved text are one attempt, so they share one identity.
   */
  queueRetirements(target: OutboxTarget, ownsSession: boolean): { id: string; revision: number; since: number; own: boolean; intent_id?: string }[] {
    const released = this.#retirable(target);
    const blocking = this.queueBlockers(target).filter(blocker => blocker.kind === "unconfirmed" && !released.some(attempt => attempt.id === blocker.id))
      .map(blocker => ({ id: blocker.id, revision: blocker.item.revision, target: blocker.target, intentId: blocker.item.id, since: blocker.since }));
    return [...released, ...blocking].flatMap(attempt => {
      const own = attempt.target.principalId === target.principalId;
      return own || ownsSession ? [{ id: attempt.id, revision: attempt.revision, since: attempt.since, own, ...(own ? { intent_id: attempt.intentId } : {}) }] : [];
    });
  }
  /** Release the queue if this attempt still blocks it, then return it as a released attempt. Nothing is resent. */
  #releaseAttempt(target: OutboxTarget, blockerId: string, revision: number, ownsSession: boolean): RetirableAttempt {
    const foreign = (owner: OutboxTarget) => owner.principalId !== target.principalId && !ownsSession;
    const released = this.#retirable(target, blockerId)[0];
    if (released) {
      if (foreign(released.target)) throw new OutboxError("outbox-intent-not-found", 404);
      if (released.revision !== revision) throw new OutboxError("outbox-revision-conflict", 409);
      return released;
    }
    const blocker = this.queueBlockers(target).find(value => value.kind === "unconfirmed" && value.id === blockerId);
    if (!blocker || foreign(blocker.target)) throw new OutboxError("outbox-intent-not-found", 404);
    this.#acknowledgeUnknown(blocker.target, blocker.item.id, revision, target.principalId);
    return this.#retirable(target, blockerId)[0]!;
  }
  /** Continue the queue and remove the attempt's saved text in one transaction. Nothing is resent. */
  retireAttempt(target: OutboxTarget, blockerId: string, revision: number, ownsSession: boolean): void {
    this.#transaction(() => {
      const attempt = this.#releaseAttempt(target, blockerId, revision, ownsSession);
      const retired = this.#db.prepare(`SELECT (SELECT count(*) FROM outbox_retired_attempts) AS total,
        (SELECT count(*) FROM outbox_retired_attempts WHERE principal_id=?) AS sender`)
        .get(attempt.target.principalId) as { total: number; sender: number };
      if (retired.total >= RETIRED_MAX_ITEMS || retired.sender >= RETIRED_PRINCIPAL_MAX_ITEMS)
        throw new OutboxError("outbox-retirement-capacity", 507);
      const row = this.#row(attempt.target, attempt.intentId)!;
      const current = item(row);
      const lookup = this.#lookupAttempt(attempt.target, row, current, false);
      const { text, edit_hold, ...retained } = current;
      if (retained.receipt) this.#db.prepare("UPDATE outbox_attempts SET receipt=COALESCE(receipt,?) WHERE request_id=?")
        .run(JSON.stringify(retained.receipt), attempt.requestId);
      const now = Date.now();
      this.#db.prepare(`INSERT INTO outbox_retired_attempts
        (request_id,principal_id,retired_by,retired_at,credential_generation,device_id,shell,next_lookup_at)
        SELECT request_id,?,?,?,?,?,?,CASE WHEN json_extract(receipt,'$.outcome') IN ('pending','unknown') THEN ? END
        FROM outbox_attempts WHERE request_id=?`)
        .run(attempt.target.principalId, target.principalId, now, row.credential_generation, row.device_id,
          lookup ? Number(lookup.shell) : null, lookup ? now : null, attempt.requestId);
      this.#db.prepare("UPDATE outbox_extension_inputs SET retired_item=? WHERE scope=? AND intent_id=?")
        .run(JSON.stringify(retained), attempt.scope, retained.id);
      this.#db.prepare("DELETE FROM outbox_items WHERE scope=? AND id=?").run(attempt.scope, retained.id);
      this.#bump(attempt.target);
    });
  }
  /** Charge the check before I/O so competing dispatchers and restarts share the same budget. */
  reserveRetiredLookups(now: number, limit: number): OutboxLookup[] {
    return this.#transaction(() => {
      const due = this.#db.prepare(`SELECT r.request_id,r.credential_generation,r.device_id,r.shell,
        a.intent_id,a.idle_boundary,a.observed_idle_only,t.target
        FROM outbox_retired_attempts AS r JOIN outbox_attempts AS a USING(request_id)
        JOIN outbox_targets AS t ON t.scope=a.scope
        WHERE r.next_lookup_at<=? ORDER BY r.next_lookup_at,r.request_id LIMIT ?`).all(now, limit) as {
          request_id: string; credential_generation: string; device_id: string | null; shell: number;
          intent_id: string; idle_boundary: string | null; observed_idle_only: number; target: string;
        }[];
      const reserve = this.#db.prepare(`UPDATE outbox_retired_attempts SET lookup_count=lookup_count+1,
        next_lookup_at=CASE WHEN lookup_count+1<10 THEN ? END WHERE request_id=?`);
      return due.map(row => {
        reserve.run(now + 60_000, row.request_id);
        return { target: JSON.parse(row.target) as OutboxTarget, item: { id: row.intent_id, request_id: row.request_id },
          credentialGeneration: row.credential_generation, deviceId: row.device_id, shell: row.shell === 1,
          idleBoundary: row.idle_boundary, observedIdleOnly: row.observed_idle_only === 1 };
      });
    });
  }
  /** Expire waiting rows even when the daemon is unavailable to observe. */
  expireCompactionRetries(now = Date.now()): void {
    this.#transaction(() => {
      const expired = this.#db.prepare(`SELECT items.intent_json, targets.target
        FROM outbox_items AS items JOIN outbox_targets AS targets USING (scope)
        WHERE compaction_retry_until > 0 AND compaction_retry_until < ? AND json_extract(items.intent_json,'$.state')='queued'`)
        .all(now + SHARED_PROMPT_SUBMIT_TIMEOUT_MS) as { intent_json: string; target: string }[];
      for (const row of expired) {
        const target = JSON.parse(row.target) as OutboxTarget;
        const current = JSON.parse(row.intent_json) as SharedOutboxItem;
        this.#write(target, { ...current, state: "refused", error_code: OUTBOX_COMPACTION_RETRY_EXHAUSTED }, 0, 0);
      }
    });
  }
  #hasUnacknowledgedAttempt(target: OutboxTarget): boolean {
    return Boolean(this.#db.prepare(`SELECT 1 FROM outbox_targets AS targets CROSS JOIN outbox_items AS items USING(scope)
      LEFT JOIN outbox_queue_acknowledgements AS acknowledged ON acknowledged.request_id=json_extract(items.intent_json,'$.request_id')
      WHERE json_extract(targets.target,'$.machine')=? AND json_extract(targets.target,'$.sessionId')=?
        AND json_extract(targets.target,'$.incarnation')=?
        AND json_extract(items.intent_json,'$.state') IN ('sending','unknown') AND acknowledged.request_id IS NULL LIMIT 1`)
      .get(target.machine, target.sessionId, target.incarnation));
  }
  /** Release the queue without changing or replaying the earlier delivery attempt. */
  acknowledgeExpiredBlockers(now = Date.now()): void {
    const targets = this.targetsWith(["sending", "unknown"]);
    if (!targets.length) return;
    this.#transaction(() => {
      const expired = this.#db.prepare(`SELECT items.id, attempts.request_id FROM outbox_items AS items
        JOIN outbox_attempts AS attempts ON attempts.request_id=json_extract(items.intent_json,'$.request_id')
        LEFT JOIN outbox_queue_acknowledgements AS acknowledged ON acknowledged.request_id=attempts.request_id
        WHERE items.scope=? AND json_extract(items.intent_json,'$.state') IN ('sending','unknown')
          AND acknowledged.request_id IS NULL
          AND MIN(COALESCE(attempts.pending_since,json_extract(items.intent_json,'$.updated_at')),
            COALESCE(attempts.unknown_since,json_extract(items.intent_json,'$.updated_at'))) <= ?`);
      const acknowledge = this.#db.prepare(`INSERT INTO outbox_queue_acknowledgements
        (request_id,intent_id,principal_id,reason,acknowledged_at) VALUES(?,?,?,'unconfirmed-delivery-timeout',?)`);
      for (const target of targets) {
        const rows = expired.all(key(target), now - UNCONFIRMED_QUEUE_MAX_WAIT_MS) as { id: string; request_id: string }[];
        for (const { id, request_id } of rows) acknowledge.run(request_id, id, target.principalId, now);
        if (rows.length) this.#bump(target);
      }
    });
  }
  /** Caller authorizes this exact candidate after asynchronous daemon reads. Claim rechecks the transaction winner. */
  candidate(target: OutboxTarget, now = Date.now()): OutboxAttempt | undefined {
    const row = this.#db.prepare(`SELECT items.* FROM outbox_targets AS targets CROSS JOIN outbox_items AS items USING(scope)
      WHERE json_extract(targets.target,'$.machine')=? AND json_extract(targets.target,'$.sessionId')=?
        AND json_extract(targets.target,'$.incarnation')=? AND json_extract(items.intent_json,'$.state')='queued'
      ORDER BY items.queue_position,items.sequence LIMIT 1`)
      .get(target.machine, target.sessionId, target.incarnation) as unknown as ItemRow | undefined;
    if (!row || row.scope !== key(target) || row.queue_eligible !== 1 || row.next_attempt_at > now
      || (row.compaction_retry_until > 0 && now + SHARED_PROMPT_SUBMIT_TIMEOUT_MS > row.compaction_retry_until)) return undefined;
    const value = item(row);
    if (value.edit_hold !== null || this.#lifecycleBlocked(target) || this.#hasUnacknowledgedAttempt(target)) return undefined;
    const extension = this.#db.prepare("SELECT admission FROM outbox_extension_inputs WHERE scope=? AND intent_id=?")
      .get(row.scope, row.id) as { admission: string } | undefined;
    return { target, item: value, credentialGeneration: row.credential_generation, deviceId: row.device_id, idleBoundary: null, observedIdleOnly: false, shell: false,
      ...(extension && { extensionGrant: (JSON.parse(extension.admission) as ExtensionOutboxInput).grant }) };
  }
  /** When this reply was admitted, last explicitly retried, last known to wait for a compaction, or released by the end of a pause. */
  waitingSince(attempt: Pick<OutboxAttempt, "target" | "item">, now = Date.now()): number {
    const row = this.#db.prepare("SELECT MAX(retried_at,compaction_seen_at) AS since FROM outbox_items WHERE scope=? AND id=?")
      .get(key(attempt.target), attempt.item.id) as { since: number } | undefined;
    const pause = this.#pauseRow();
    const pauseEnd = pause && !pauseLive(pause, now) ? Math.min(pause.ended_at ?? pause.expires_at, now) : 0;
    return Math.max(row?.since || attempt.item.created_at, pauseEnd);
  }
  claim(candidate: OutboxAttempt, boundary: string | null, now?: number, observedIdleOnly = false,
    { authorized, requireUnblocked = false }: { authorized?: () => boolean; requireUnblocked?: boolean } = {}
  ): (OutboxAttempt & { readonly submitDeadlineAt: number }) | undefined {
    return this.#transaction(() => {
      const claimedAt = now ?? Date.now();
      if ((authorized && !authorized()) || this.paused(claimedAt)) return undefined;
      const current = this.candidate(candidate.target, claimedAt);
      if (!current || current.item.id !== candidate.item.id || current.item.revision !== candidate.item.revision) return undefined;
      // The daemon never spends a boundary on an ungated attempt, so a refused one, which
      // delivered nothing, must not fence it either.
      const used = boundary !== null && this.#db.prepare(`SELECT 1 FROM outbox_attempts AS attempts JOIN outbox_targets AS targets USING(scope)
        WHERE NOT (attempts.observed_idle_only=1 AND COALESCE(json_extract(attempts.receipt,'$.outcome'),'')='refused')
          AND attempts.idle_boundary=? AND json_extract(targets.target,'$.machine')=?
          AND json_extract(targets.target,'$.sessionId')=? AND json_extract(targets.target,'$.incarnation')=?`)
        .get(boundary, current.target.machine, current.target.sessionId, current.target.incarnation);
      if (used) return undefined;
      const requestId = randomUUID();
      const idleWithoutBoundary = !observedIdleOnly && boundary === null;
      const payload = observedIdleOnly ? [current.item.text, false]
        : idleWithoutBoundary ? [current.item.text, true] : [current.item.text, true, boundary];
      this.#db.prepare(`INSERT INTO outbox_attempts(request_id,scope,intent_id,payload_hash,idle_boundary,blocker_id,
        observed_idle_only,idle_without_boundary,require_unblocked) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(requestId, key(current.target), current.item.id,
          fingerprint(JSON.stringify(payload)),
          boundary, randomBytes(32).toString("hex"), observedIdleOnly ? 1 : 0, idleWithoutBoundary ? 1 : 0, Number(requireUnblocked));
      const submitDeadlineAt = claimedAt + SHARED_PROMPT_SUBMIT_TIMEOUT_MS;
      this.#recordSend(requestId, submitDeadlineAt, claimedAt);
      const sending = this.#write(current.target, { ...current.item, state: "sending", request_id: requestId, receipt: null },
        submitDeadlineAt);
      return { ...current, item: sending, idleBoundary: boundary, observedIdleOnly,
        shell: shellAttempt(idleWithoutBoundary, current.item.text), submitDeadlineAt };
    });
  }
  settle(attempt: OutboxLookup, value: unknown, retry: { compaction?: boolean; controlTimeout?: boolean; lookup?: boolean } = {}
  ): "agent-blocked" | undefined {
    return this.#transaction(() => {
      const row = this.#row(attempt.target, attempt.item.id);
      if (!row) {
        const requestId = attempt.item.request_id;
        if (!requestId) return;
        const receipt = normalizePromptReceipt(value, { request_id: requestId, session_id: attempt.target.sessionId,
          session_incarnation: attempt.target.incarnation });
        if (receipt && receipt.outcome !== "unknown" && receipt.outcome !== "pending") {
          const scope = key(attempt.target);
          const value = JSON.stringify(receipt);
          // As on the live path, busy cannot rule out an earlier native write.
          // Only a missing receipt needs unknown_since to distinguish unknown from sending.
          const nativeBusy = !attempt.shell && receipt.code === "busy";
          const updated = this.#db.prepare(`UPDATE outbox_attempts SET receipt=? WHERE request_id=? AND scope=? AND intent_id=?
            AND EXISTS (SELECT 1 FROM outbox_retired_attempts WHERE request_id=outbox_attempts.request_id)
            AND COALESCE(json_extract(receipt,'$.outcome'),'unknown') IN ('pending','unknown')
            AND (?=0 OR idle_without_boundary=0 OR json_extract(receipt,'$.outcome')='pending'
              OR (receipt IS NULL AND unknown_since IS NULL))`)
            .run(value, requestId, scope, attempt.item.id, Number(nativeBusy));
          if (!updated.changes) return;
          this.#db.prepare("UPDATE outbox_retired_attempts SET next_lookup_at=NULL WHERE request_id=?").run(requestId);
          this.#db.prepare(`UPDATE outbox_extension_inputs
            SET retired_item=json_set(retired_item,'$.state',?,'$.receipt',json(?),'$.error_code',?,'$.updated_at',?,
              '$.revision',json_extract(retired_item,'$.revision')+1)
            WHERE scope=? AND intent_id=?`).run(receipt.outcome, value, receipt.code, Date.now(), scope, attempt.item.id);
        }
        return;
      }
      const current = item(row);
      if (!["sending", "unknown"].includes(current.state) || current.request_id !== attempt.item.request_id) return;
      const identity = { request_id: current.request_id!, session_id: attempt.target.sessionId, session_incarnation: attempt.target.incarnation };
      // A failed lookup cannot invalidate pending; a valid unknown receipt can.
      if (value == null && current.receipt?.outcome === "pending") return;
      const reported = normalizePromptReceipt(value, identity);
      const storedAttempt = this.#db.prepare("SELECT obsolete,idle_without_boundary,require_unblocked FROM outbox_attempts WHERE request_id=?")
        .get(identity.request_id) as { obsolete: number; idle_without_boundary: number; require_unblocked: number } | undefined;
      const idleWithoutBoundary = storedAttempt?.idle_without_boundary === 1;
      const shell = shellAttempt(idleWithoutBoundary, current.text);
      // Only a shell outcome resolves a shell attempt; its refusal proves that no command started.
      // For an ordinary agy reply, a busy response after an unconfirmed native write cannot disprove that write.
      if (idleWithoutBoundary && current.state === "unknown" && (shell
        ? reported?.outcome !== "command_dispatched" && reported?.outcome !== "refused"
        : reported?.code === "busy")) return;
      const receipt: PromptReceipt = reported ?? { ...identity, outcome: "unknown", code: "structured-prompt-outcome-unknown" };
      if ((current.state === "unknown" || (current.state === "sending" && receipt.outcome === "pending"))
        && JSON.stringify(current.receipt) === JSON.stringify(receipt)) return;
      this.#db.prepare("UPDATE outbox_attempts SET receipt=? WHERE request_id=?").run(JSON.stringify(receipt), identity.request_id);
      if (receipt.outcome === "unknown") this.#db.prepare("UPDATE outbox_attempts SET unknown_since=COALESCE(unknown_since,?) WHERE request_id=?")
        .run(Date.now(), identity.request_id);
      // The attempt delivered nothing, so the reply is taken back like one that was never claimed.
      if (receipt.outcome === "refused" && current.cancel_requested) {
        this.#write(attempt.target, { ...current, state: "cancelled", request_id: null, receipt, error_code: receipt.code }, 0, 0);
        return;
      }
      const acknowledged = this.#db.prepare("SELECT 1 FROM outbox_queue_acknowledgements WHERE request_id=?").get(identity.request_id);
      const historical = attempt.idleBoundary === null && !attempt.observedIdleOnly && !idleWithoutBoundary;
      // In agent-session v1.47.20 these guarded refusals prove no write started, even on lookup.
      const guardedLookup = retry.lookup && storedAttempt?.require_unblocked === 1;
      const controlTimeout = (retry.controlTimeout || guardedLookup) && receipt.code === "structured-prompt-unavailable";
      const confirmedRefusal = guardedLookup && receipt.outcome === "refused" && (receipt.code === "agent-blocked" || controlTimeout);
      const lookupOnly = historical || Boolean(acknowledged) || storedAttempt?.obsolete === 1
        || (current.state === "unknown" && !confirmedRefusal);
      // The agy bridge can still refuse before writing after the initial idle check.
      const bridgeBusy = idleWithoutBoundary && current.state === "sending" && receipt.code === "send-session-not-idle";
      // A refused shell command runs again only after an explicit Resend.
      if (!shell && receipt.outcome === "refused"
        && (bridgeBusy || controlTimeout || receipt.code === "busy" || receipt.code === "stale-idle-ready-boundary")) {
        this.#write(attempt.target, { ...current, state: lookupOnly ? "refused" : "queued", request_id: lookupOnly ? current.request_id : null,
          receipt, error_code: receipt.code }, lookupOnly ? 0 : Date.now() + COMPACTION_RETRY_DELAY_MS);
        return;
      }
      if (!lookupOnly && attempt.observedIdleOnly && receipt.outcome === "refused"
        && (receipt.code === "composer-not-empty" || receipt.code === "agent-blocked")) {
        // Someone is typing, or a prompt is open: nothing was delivered, so try again later.
        const { drafts } = this.#db.prepare(`SELECT count(*) AS drafts FROM outbox_attempts WHERE scope=? AND intent_id=?
          AND json_extract(receipt,'$.code') IN ('composer-not-empty','agent-blocked')`).get(key(attempt.target), attempt.item.id) as { drafts: number };
        this.#write(attempt.target, { ...current, state: "queued", request_id: null, receipt, error_code: receipt.code },
          Date.now() + Math.min(COMPACTION_RETRY_DELAY_MS * 2 ** (drafts - 1), DRAFT_RETRY_MAX_DELAY_MS));
        return guardedLookup && receipt.code === "agent-blocked" ? "agent-blocked" : undefined;
      }
      if (!lookupOnly && !idleWithoutBoundary && retry.compaction && receipt.outcome === "refused" && receipt.code === CLAUDE_COMPACTION_IN_PROGRESS) {
        const now = Date.now();
        // Keep a single budget from the first definite refusal, including across restarts.
        const retryUntil = row.compaction_retry_until || now + COMPACTION_RETRY_WINDOW_MS;
        const nextAttemptAt = now + COMPACTION_RETRY_DELAY_MS;
        if (nextAttemptAt + SHARED_PROMPT_SUBMIT_TIMEOUT_MS <= retryUntil) {
          this.#write(attempt.target, { ...current, state: "queued", request_id: null, receipt, error_code: receipt.code }, nextAttemptAt, retryUntil);
          // The compaction holds the whole session queue, so no reply in it goes stale meanwhile.
          // A later reply gets this only for one window after admission or its last explicit resend, so a stuck
          // session cannot hold it forever.
          this.#db.prepare(`UPDATE outbox_items SET compaction_seen_at=? WHERE json_extract(intent_json,'$.state')='queued'
            AND ((scope=? AND id=?) OR MAX(retried_at,json_extract(intent_json,'$.created_at'))>?)
            AND scope IN (SELECT scope FROM outbox_targets WHERE json_extract(target,'$.machine')=?
              AND json_extract(target,'$.sessionId')=? AND json_extract(target,'$.incarnation')=?)`)
            .run(now, key(attempt.target), current.id, now - COMPACTION_RETRY_WINDOW_MS,
              attempt.target.machine, attempt.target.sessionId, attempt.target.incarnation);
        } else {
          this.#write(attempt.target, { ...current, state: "refused", receipt, error_code: OUTBOX_COMPACTION_RETRY_EXHAUSTED }, 0, 0);
        }
        return;
      }
      // A v1.46.5 pending receipt remains eligible for same-key lookup.
      if (receipt.outcome === "pending") {
        this.#db.prepare("UPDATE outbox_attempts SET pending_since=COALESCE(pending_since,?) WHERE request_id=?").run(Date.now(), identity.request_id);
        // An attempt that is still open has not ended the wait for a compaction, so the reply stays cancellable.
        this.#write(attempt.target, { ...current, state: "sending", receipt,
          error_code: current.error_code === CLAUDE_COMPACTION_IN_PROGRESS ? current.error_code : null });
        return;
      }
      // Lookup can upgrade an unknown claim, never downgrade a terminal receipt.
      const retryUntil = receipt.outcome === "unknown" ? null : 0;
      this.#write(attempt.target, { ...current, state: receipt.outcome, receipt, error_code: receipt.code }, 0, retryUntil);
    });
  }
  refuse(attempt: Pick<OutboxAttempt, "target" | "item">, code: string): void {
    this.#transaction(() => {
      const current = this.get(attempt.target, attempt.item.id);
      // A cancel request changes the revision of a claimed reply, but not its attempt.
      const requested = current?.cancel_requested && current.request_id === attempt.item.request_id;
      if (!current || (current.revision !== attempt.item.revision && !requested)) return;
      if (requested && code === "keyed-prompt-unsupported") {
        this.#write(attempt.target, { ...current, state: "cancelled", request_id: null, error_code: code, receipt: null });
        return;
      }
      const reason = code === "outbox-reply-stale" && this.#hasUnacknowledgedAttempt(attempt.target)
        ? "outbox-reply-blocked" : code;
      this.#write(attempt.target, { ...current, state: "refused", error_code: reason, receipt: null, edit_hold: null });
    });
  }
  /** Revoke only work that has not crossed the durable dispatch boundary. */
  refuseDevice(id: string): void {
    this.#transaction(() => {
      const rows = this.#db.prepare("SELECT * FROM outbox_items WHERE device_id=? AND json_extract(intent_json,'$.state')='queued'")
        .all(id) as unknown as ItemRow[];
      for (const row of rows) {
        const targetRow = this.#db.prepare("SELECT target FROM outbox_targets WHERE scope=?").get(row.scope) as { target: string };
        const target = JSON.parse(targetRow.target) as OutboxTarget;
        this.#write(target, { ...item(row), state: "refused", error_code: "outbox-authorization-changed", receipt: null, edit_hold: null });
      }
    });
  }
  /** Retire obsolete intentions without retracting a confirmed provider outcome. */
  cancelUnconfirmed(target: OutboxTarget, replaced = false): void {
    this.#transaction(() => {
      for (const row of this.#rows(target)) {
        const current = item(row);
        if (replaced && (current.state === "sending" || current.state === "unknown") && current.request_id) {
          this.#db.prepare("UPDATE outbox_attempts SET obsolete=1 WHERE request_id=?").run(current.request_id);
        }
        if (["sending", "unknown", "submitted", "command_dispatched", "cancelled"].includes(current.state)) continue;
        this.#write(target, { ...current, state: "cancelled", error_code: "outbox-session-changed", edit_hold: null });
      }
    });
  }
  /** A user can check a migrated claim even when automatic lookup has stopped. */
  unknownAttempt(target: OutboxTarget, requestId: string): OutboxAttempt | undefined {
    const id = this.intentForRequest(target, requestId);
    const row = id && this.#row(target, id);
    if (!row) return undefined;
    const value = item(row);
    if (value.state !== "unknown" || value.request_id !== requestId) return undefined;
    return this.#lookupAttempt(target, row, value, true);
  }
  uncertain(target: OutboxTarget, now = Date.now()): OutboxAttempt[] {
    return this.#rows(target).flatMap(row => {
      const value = item(row);
      if (row.next_attempt_at > now || (value.state !== "sending" && value.state !== "unknown")) return [];
      return this.#lookupAttempt(target, row, value, false) ?? [];
    });
  }
  #lookupAttempt(target: OutboxTarget, row: ItemRow, value: SharedOutboxItem, explicit: boolean): OutboxAttempt | undefined {
    const attempt = this.#db.prepare(`SELECT attempts.idle_boundary,attempts.observed_idle_only,attempts.idle_without_boundary,acknowledged.reason
      FROM outbox_attempts AS attempts LEFT JOIN outbox_queue_acknowledgements AS acknowledged USING(request_id)
      WHERE attempts.request_id=?`)
      .get(value.request_id) as {
        idle_boundary: string | null; observed_idle_only: number; idle_without_boundary: number; reason: string | null } | undefined;
    if (!explicit && attempt?.reason === "pre-queue-upgrade") return undefined;
    return { target, item: value, credentialGeneration: row.credential_generation, deviceId: row.device_id,
      idleBoundary: attempt?.idle_boundary ?? null, observedIdleOnly: attempt?.observed_idle_only === 1,
      shell: shellAttempt(attempt?.idle_without_boundary === 1, value.text) };
  }
  held(target: OutboxTarget): OutboxAttempt[] {
    return this.#rows(target).filter(row => item(row).state === "queued" && item(row).edit_hold !== null).map(row => {
      const extension = this.#db.prepare("SELECT admission FROM outbox_extension_inputs WHERE scope=? AND intent_id=?")
        .get(row.scope, row.id) as { admission: string } | undefined;
      return { target, item: item(row), credentialGeneration: row.credential_generation, deviceId: row.device_id, idleBoundary: null, observedIdleOnly: false, shell: false,
        ...(extension && { extensionGrant: (JSON.parse(extension.admission) as ExtensionOutboxInput).grant }) };
    });
  }
  orphanHold(attempt: OutboxAttempt): void {
    this.#transaction(() => {
      const current = this.get(attempt.target, attempt.item.id);
      if (!current || current.revision !== attempt.item.revision || current.state !== "queued" || !current.edit_hold) return;
      this.#write(attempt.target, { ...current, state: "refused", error_code: "outbox-authorization-changed" });
    });
  }
  targets(): OutboxTarget[] {
    return (this.#db.prepare("SELECT target FROM outbox_targets ORDER BY scope").all() as { target: string }[])
      .map(row => JSON.parse(row.target) as OutboxTarget);
  }
  /** Replies not yet claimed, including those a backoff or an earlier row hides from dispatch. */
  queued(target: OutboxTarget): SharedOutboxItem[] {
    return (this.#db.prepare("SELECT * FROM outbox_items WHERE json_extract(intent_json,'$.state')='queued' AND scope=?")
      .all(key(target)) as unknown as ItemRow[]).map(item);
  }
  /** Replies of every principal on this session incarnation whose delivery is not settled. */
  pendingCount(target: Omit<OutboxTarget, "principalId">): number {
    return (this.#db.prepare(`SELECT count(*) AS count FROM outbox_items AS items JOIN outbox_targets AS targets USING(scope)
      WHERE json_extract(targets.target,'$.machine')=? AND json_extract(targets.target,'$.sessionId')=?
        AND json_extract(targets.target,'$.incarnation')=?
        AND json_extract(items.intent_json,'$.state') IN ('queued','sending','unknown')`)
      .get(target.machine, target.sessionId, target.incarnation) as { count: number }).count;
  }
  /** Targets holding at least one item in these states, without reading any other history. */
  targetsWith(states: readonly SharedOutboxItem["state"][]): OutboxTarget[] {
    return (this.#db.prepare(`SELECT target FROM outbox_targets WHERE scope IN
      (SELECT scope FROM outbox_items WHERE json_extract(intent_json,'$.state') IN (${states.map(() => "?").join(",")})) ORDER BY scope`)
      .all(...states) as { target: string }[]).map(row => JSON.parse(row.target) as OutboxTarget);
  }
  #mayReachProvider(row: ItemRow): boolean {
    return outboxRowMayReachProvider(this.#db, row, item(row));
  }
  lifecycle(machine: string, sessionId: string): OutboxLifecycle | undefined {
    const row = this.#db.prepare("SELECT incarnation,owner_token,operation FROM outbox_lifecycle WHERE machine=? AND session_id=?")
      .get(machine, sessionId) as { incarnation: string | null; owner_token: string; operation: OutboxLifecycle["operation"] } | undefined;
    return row ? { machine, sessionId, incarnation: row.incarnation, ownerToken: row.owner_token, operation: row.operation } : undefined;
  }
  /** Uncertain unguarded deletion cannot be retired by an incarnation change. */
  beginLifecycle(machine: string, sessionId: string, incarnation: string | null, operation: Exclude<OutboxLifecycle["operation"], null | "stop">): OutboxLifecycle {
    return this.#transaction(() => {
      // The fence is stored as SQLite text, so compare targets in that form.
      for (const target of this.targets().filter(target => sqliteText(target.machine) === sqliteText(machine)
        && sqliteText(target.sessionId) === sqliteText(sessionId)
        && (incarnation === null || sqliteText(target.incarnation) === sqliteText(incarnation)))) {
        if (this.#rows(target).some(row => this.#mayReachProvider(row))) throw new OutboxError("outbox-pending-replies", 409);
      }
      // Only the operation that acquires this fence may reach upstream and
      // subsequently release it. A competing refusal cannot clear its owner.
      const fence = { machine, sessionId, incarnation, operation, ownerToken: randomUUID() };
      const acquired = this.#db.prepare("INSERT OR IGNORE INTO outbox_lifecycle(machine,session_id,incarnation,owner_token,operation) VALUES(?,?,?,?,?)")
        .run(machine, sessionId, incarnation, fence.ownerToken, operation);
      if (acquired.changes !== 1) throw new OutboxError("outbox-lifecycle-pending", 409);
      return fence;
    });
  }
  /** Bind an operation to its issuer, exact target, delegated successor and deadline while acquiring the shared lifecycle slot. */
  beginStop(target: OutboxTarget, operationId: string, binding: StopBinding): StopReceipt {
    return this.#transaction(() => {
      if ([target.principalId, target.machine, target.sessionId, target.incarnation].some(value => sqliteText(value) !== value))
        throw new OutboxError("outbox-lifecycle-pending", 409);
      const existing = this.#stopRow(operationId);
      if (existing) {
        if (!this.#sameStop(existing, target, binding)) throw new OutboxError("operation-id-conflict", 409);
        return { state: existing.state };
      }
      if (this.#db.prepare("SELECT 1 FROM outbox_stop_blocks WHERE machine=? AND session_id=? AND incarnation=?")
        .get(target.machine, target.sessionId, target.incarnation))
        throw new OutboxError("outbox-lifecycle-pending", 409);
      // SQLite replaces lone surrogates when binding text; older JSON targets retain them.
      for (const candidate of this.targets().filter(value => sqliteText(value.machine) === target.machine &&
        sqliteText(value.sessionId) === target.sessionId && sqliteText(value.incarnation) === target.incarnation)) {
        if (this.#rows(candidate).some(row => this.#mayReachProvider(row))) throw new OutboxError("outbox-pending-replies", 409);
      }
      const acquired = this.#db.prepare("INSERT OR IGNORE INTO outbox_lifecycle(machine,session_id,incarnation,owner_token,operation) VALUES(?,?,?,?,'stop')")
        .run(target.machine, target.sessionId, target.incarnation, operationId);
      if (acquired.changes !== 1) {
        const owner = this.lifecycle(target.machine, target.sessionId);
        throw new OutboxError(owner?.operation === "stop" ? "session-stop-busy" : "outbox-lifecycle-pending", 409);
      }
      this.#db.prepare(`INSERT INTO outbox_stop_operations(operation_id,principal_id,machine,session_id,incarnation,state,
        delegation_id,caller_machine,caller_session_id,caller_incarnation,retry_until_epoch) VALUES(?,?,?,?,?,'pending',?,?,?,?,?)`)
        .run(operationId, target.principalId, target.machine, target.sessionId, target.incarnation,
          binding.delegationId, binding.callerMachine, binding.callerSessionId, binding.callerIncarnation, binding.retryUntilEpoch);
      return { state: "pending" };
    });
  }
  #stopRow(operationId: string): StopRow | undefined {
    return this.#db.prepare("SELECT * FROM outbox_stop_operations WHERE operation_id=?").get(operationId) as unknown as StopRow | undefined;
  }
  #sameStop(row: StopRow, target: OutboxTarget, binding: StopBinding): boolean {
    return row.principal_id === target.principalId && row.machine === target.machine && row.session_id === target.sessionId
      && row.incarnation === target.incarnation && row.delegation_id === binding.delegationId && row.caller_machine === binding.callerMachine
      && row.caller_session_id === binding.callerSessionId && row.caller_incarnation === binding.callerIncarnation && row.retry_until_epoch === binding.retryUntilEpoch;
  }
  stopReceipt(target: OutboxTarget, operationId: string): StopReceipt {
    return { state: this.stopOperation(target, operationId).state };
  }
  stopOperation(target: OutboxTarget, operationId: string): StopOperation {
    if ([target.principalId, target.machine, target.sessionId, target.incarnation].some(value => sqliteText(value) !== value))
      throw new OutboxError("stop-operation-not-found", 404);
    const row = this.#db.prepare("SELECT * FROM outbox_stop_operations WHERE operation_id=? AND principal_id=? AND machine=? AND session_id=? AND incarnation=?")
      .get(operationId, target.principalId, target.machine, target.sessionId, target.incarnation) as unknown as StopRow | undefined;
    if (!row) throw new OutboxError("stop-operation-not-found", 404);
    return { state: row.state, stopResult: row.stop_result, code: row.code, delegationId: row.delegation_id, callerMachine: row.caller_machine,
      callerSessionId: row.caller_session_id, callerIncarnation: row.caller_incarnation, retryUntilEpoch: row.retry_until_epoch };
  }
  /** Operations whose outcome is not settled, for read-only reconciliation. */
  unresolvedStops(): UnresolvedStop[] {
    const rows = this.#db.prepare("SELECT * FROM outbox_stop_operations WHERE state IN ('pending','unknown')").all() as unknown as (StopRow & { operation_id: string })[];
    return rows.map(row => ({ operationId: row.operation_id, target: { principalId: row.principal_id, machine: row.machine, sessionId: row.session_id, incarnation: row.incarnation },
      binding: { delegationId: row.delegation_id, callerMachine: row.caller_machine, callerSessionId: row.caller_session_id, callerIncarnation: row.caller_incarnation, retryUntilEpoch: row.retry_until_epoch } }));
  }
  /** Invoke only after verified stop or a proven refusal before any effect. */
  resolveStop(target: OutboxTarget, operationId: string, result: "stopped" | "refused" | "unknown", outcome: StopOutcome = {}): StopReceipt {
    return this.#transaction(() => {
      const receipt = this.stopOperation(target, operationId);
      if (receipt.state !== "pending" && receipt.state !== "unknown") {
        if (receipt.state !== result || (outcome.stopResult ?? null) !== receipt.stopResult || (outcome.code ?? null) !== receipt.code) throw new OutboxError("operation-id-conflict", 409);
        return { state: receipt.state };
      }
      if (result === "unknown") {
        this.#db.prepare("UPDATE outbox_stop_operations SET state='unknown' WHERE operation_id=?").run(operationId);
        return { state: "unknown" };
      }
      if (result === "stopped" ? !outcome.stopResult || outcome.code !== undefined : !outcome.code || outcome.stopResult !== undefined) throw new Error("stop outcome does not match its state");
      const fence = this.#db.prepare("DELETE FROM outbox_lifecycle WHERE machine=? AND session_id=? AND incarnation=? AND owner_token=? AND operation='stop'")
        .run(target.machine, target.sessionId, target.incarnation, operationId);
      if (fence.changes !== 1) throw new OutboxError("outbox-lifecycle-pending", 409);
      if (result === "stopped") this.#db.prepare("INSERT OR IGNORE INTO outbox_stop_blocks VALUES(?,?,?,?)")
        .run(target.machine, target.sessionId, target.incarnation, operationId);
      this.#db.prepare("UPDATE outbox_stop_operations SET state=?,stop_result=?,code=? WHERE operation_id=?").run(result, outcome.stopResult ?? null, outcome.code ?? null, operationId);
      return { state: result };
    });
  }
  /** The snapshot must be captured before the asynchronous proof or operation. */
  releaseLifecycle(fence: OutboxLifecycle): boolean {
    if (fence.operation === "stop") return false;
    return this.#db.prepare("DELETE FROM outbox_lifecycle WHERE machine=? AND session_id=? AND owner_token=? AND incarnation IS ? AND operation IS ?")
      .run(fence.machine, fence.sessionId, fence.ownerToken, fence.incarnation, fence.operation).changes === 1;
  }
  releaseObsoleteLifecycle(fence: OutboxLifecycle, runningIncarnation: string): boolean {
    if (!["archive", "maintenance-delete"].includes(fence.operation ?? "") || fence.incarnation === null || fence.incarnation === runningIncarnation) return false;
    return this.releaseLifecycle(fence);
  }
  /** Owner-local repair supplies verified archive provenance; admission still needs replacement proof. */
  repairLegacyLifecycle(fence: OutboxLifecycle, incarnation: string): boolean {
    if (fence.incarnation !== null || fence.operation !== null) return false;
    return this.#db.prepare("UPDATE outbox_lifecycle SET incarnation=?,operation='archive' WHERE machine=? AND session_id=? AND owner_token=? AND incarnation IS NULL AND operation IS NULL")
      .run(incarnation, fence.machine, fence.sessionId, fence.ownerToken).changes === 1;
  }
}
