#!/usr/bin/env node
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { requirePrivateFile } from "../src/operatorFile.ts";
import { OUTBOX_PAUSE_MAX_MS, OutboxError, OutboxStore, SHARED_PROMPT_SUBMIT_TIMEOUT_MS } from "../src/outboxStore.ts";

const usage = `Pause every new reply on this edge while it is replaced.

  agent-console-outbox-pause pause  --db PATH --token TOKEN --seconds N
  agent-console-outbox-pause status --db PATH
  agent-console-outbox-pause resume --db PATH --token TOKEN

pause   Refuses new replies with 503 outbox-maintenance and stops claims. Repeating it with the
        same token returns the same expiry. N is at most ${OUTBOX_PAUSE_MAX_MS / 1000}. The pause ends by itself after N seconds.
status  Prints the counts and the time left. Replace the edge only when in_flight is 0 and
        remaining_ms covers the replacement and its checks. Otherwise resume and stop.
        One send can stay open for ${SHARED_PROMPT_SUBMIT_TIMEOUT_MS / 1000} seconds, so wait longer than that for in_flight to reach 0.
resume  Ends the pause. "resumed": false means that it had already ended by itself.

Every command prints one JSON object. A refusal prints its code on stderr and exits 1.
`;

function readArguments() {
  try {
    return parseArgs({ allowPositionals: true, options: {
      db: { type: "string" }, token: { type: "string" }, seconds: { type: "string" },
    } });
  } catch { throw new OutboxError("outbox-invalid-request", 400); }
}

function command(): Record<string, unknown> {
  const { values, positionals } = readArguments();
  const [action] = positionals;
  const { db, token, seconds } = values;
  const valid = positionals.length === 1 && db !== undefined && (action === "pause" ? token !== undefined && /^[1-9][0-9]*$/.test(seconds ?? "")
    : action === "resume" ? token !== undefined && seconds === undefined
      : action === "status" && token === undefined && seconds === undefined);
  if (!valid) throw new OutboxError("outbox-invalid-request", 400);
  // Opening a missing path would create an empty database that no edge reads.
  if (!existsSync(db)) throw new OutboxError("outbox-database-not-found", 404);
  try { requirePrivateFile(db); } catch { throw new OutboxError("outbox-database-not-private", 403); }
  const store = new OutboxStore(db);
  try {
    if (action === "pause") return store.pause(token!, Number(seconds) * 1000);
    if (action === "resume") return { resumed: store.resume(token!) };
    return { ...store.pauseStatus() };
  } finally { store.close(); }
}

if (process.argv.slice(2).some(value => value === "--help" || value === "-h")) process.stdout.write(usage);
else {
  try {
    process.stdout.write(JSON.stringify(command()) + "\n");
  } catch (error) {
    // Fixed codes only: a path or a database diagnostic stays out of the output.
    process.stderr.write(JSON.stringify({ code: error instanceof OutboxError ? error.code : "outbox-pause-failed" }) + "\n");
    process.exitCode = 1;
  }
}
