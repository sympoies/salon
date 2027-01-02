#!/usr/bin/env node
import { parseArgs } from "node:util";
import { HandoverError } from "../src/handover/events.ts";
import { backupHandoverJournal, initializeHandoverEvidence, readHandoverStatus } from "../src/handover/evidence.ts";

const usage = `Create, inspect and back up the relay's handover evidence.

  agent-console-handover init   --journal-dir DIR --witness-dir DIR
  agent-console-handover status --journal-dir DIR --witness-dir DIR
  agent-console-handover backup --journal-dir DIR --output PATH

init    Creates an empty journal and its witness. Both directories must exist, must belong to the
        current user and must differ. It refuses when a file of an earlier pair is still there.
status  Prints the journal ID, the last sequence and digest, and the continuity. It changes no record.
        "proved" and "recoverable" are usable. "unavailable" exits 1, and failure says why.
backup  Copies the live journal into a new private file, checks the copy and prints its last sequence
        and SHA-256. It never copies the witness. Do not back up or restore the witness.

Every command prints one JSON object. A refusal prints its code on stderr and exits 1.
`;

function command(): object {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: {
      "journal-dir": { type: "string" }, "witness-dir": { type: "string" }, output: { type: "string" },
    } });
  } catch { throw new HandoverError("handover-invalid-request"); }
  const { values: { "journal-dir": journal, "witness-dir": witness, output }, positionals } = parsed;
  const action = positionals.length === 1 ? positionals[0] : undefined;
  if (journal && witness && output === undefined) {
    if (action === "init") return initializeHandoverEvidence({ journal, witness });
    if (action === "status") {
      const status = readHandoverStatus({ journal, witness });
      if (status.continuity === "unavailable") process.exitCode = 1;
      return status;
    }
  }
  if (action === "backup" && journal && output && witness === undefined) return backupHandoverJournal(journal, output);
  throw new HandoverError("handover-invalid-request");
}

if (process.argv.slice(2).some(value => value === "--help" || value === "-h")) process.stdout.write(usage);
else {
  try {
    process.stdout.write(JSON.stringify(command()) + "\n");
  } catch (error) {
    // Fixed codes only: a path or a database diagnostic stays out of the output.
    process.stderr.write(JSON.stringify({ code: error instanceof HandoverError ? error.code : "handover-command-failed" }) + "\n");
    process.exitCode = 1;
  }
}
