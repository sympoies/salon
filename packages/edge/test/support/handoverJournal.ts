// Reads, fills and interrupts the journal of a relay under test.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { HandoverEvidence } from "../../src/handover/evidence.ts";
import type { HandoverEvent } from "../../src/handover/events.ts";
import { insertEvent, journalHead } from "../../src/handover/journal.ts";
import { id } from "./handoverFixture.ts";
import type { Relay } from "./handoverRelay.ts";

/** Every recorded event of the first handover. */
export function events(relay: Relay): (HandoverEvent & { sequence: number })[] {
  const evidence = new HandoverEvidence(relay.directories);
  try { return evidence.events(id(1)); } finally { evidence.close(); }
}
export const kinds = (relay: Relay, kind: string) => events(relay).filter(event => event.kind === kind);

/** Writes many events in one commit for each database, as single appends would leave them. */
export function fillJournal(relay: Relay, added: readonly HandoverEvent[]): void {
  const journal = new DatabaseSync(join(relay.directories.journal, "handover-journal.sqlite"));
  const witness = new DatabaseSync(join(relay.directories.witness, "handover-witness.sqlite"));
  try {
    for (const db of [journal, witness]) db.exec("BEGIN IMMEDIATE");
    const decision = witness.prepare("INSERT INTO handover_decisions(effect_id,handover_id,sequence,result) VALUES(?,?,?,?)");
    let head = journalHead(journal);
    for (const event of added) {
      head = insertEvent(journal, head, event);
      if (event.kind === "effect-decided") decision.run(event.effect_id, event.handover_id, head.sequence, event.payload.result);
    }
    witness.prepare("UPDATE handover_witness SET sequence=?, digest=?").run(head.sequence, head.digest);
    for (const db of [journal, witness]) db.exec("COMMIT");
  } finally { journal.close(); witness.close(); }
}

/** Ends the edge, as a crash would, directly after the journal has taken the given number of further records. */
export function stopAfter(t: TestContext, relay: Relay): { left: number } {
  const records = { left: Infinity };
  for (const method of ["append", "next", "decide"] as const) {
    const original = HandoverEvidence.prototype[method] as (this: HandoverEvidence, ...values: unknown[]) => unknown;
    t.mock.method(HandoverEvidence.prototype, method, function (this: HandoverEvidence, ...values: unknown[]) {
      if (records.left <= 0) throw new Error("the process has ended");
      const before = relay.sequence();
      const result = original.apply(this, values);
      if (relay.sequence() !== before && (records.left -= 1) === 0) throw new Error("the process has ended");
      return result;
    });
  }
  return records;
}
