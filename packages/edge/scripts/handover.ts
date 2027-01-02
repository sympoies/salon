#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig, type EdgeConfig } from "../src/config.ts";
import type { EdgeExtension } from "../src/extensions.ts";
import { HandoverError } from "../src/handover/events.ts";
import { backupHandoverJournal, initializeHandoverEvidence, readHandoverStatus } from "../src/handover/evidence.ts";
import type { ProtectedRecords } from "../src/handover/protectedRecord.ts";
import { reconcileRevoked } from "../src/handover/reconcile.ts";

const usage = `Create, inspect and back up the relay's handover evidence, and finish interrupted work.

  agent-console-handover init   --journal-dir DIR --witness-dir DIR
  agent-console-handover status --journal-dir DIR --witness-dir DIR
  agent-console-handover backup --journal-dir DIR --output PATH
  agent-console-handover reconcile

init    Creates an empty journal and its witness. Both directories must exist, must belong to the
        current user and must differ. It refuses when a file of an earlier pair is still there.
status  Prints the journal ID, the last sequence and digest, and the continuity. It changes no record.
        "proved" and "recoverable" are usable. "unavailable" exits 1, and failure says why.
backup  Copies the live journal into a new private file, checks the copy and prints its last sequence
        and SHA-256. It never copies the witness. Do not back up or restore the witness.
reconcile
        Works only while no coordinator is designated. Run it as the user of the edge and with the
        same environment. It sends recorded decisions again and aborts undecided work. It starts
        nothing new. "unresolved" lists what is left with its hosts, and then the command exits 1.

Every command prints one JSON object. A refusal prints its code on stderr and exits 1.
`;

export interface HandoverCommandOptions {
  /** A distribution passes its edge extensions, so that principals may hold the permissions that they declare. */
  readonly extensions?: readonly EdgeExtension[];
  /** Tests only: another root for the protected handover files. */
  readonly records?: ProtectedRecords;
}

function edgeConfig(env: NodeJS.ProcessEnv, extensions: readonly EdgeExtension[]): EdgeConfig {
  try { return loadConfig(env, { extraPermissions: extensions.flatMap(extension => extension.permissions ?? []) }); }
  catch { throw new HandoverError("handover-config-invalid"); }
}

/** Runs one command. Without `ok`, its result says what is wrong, and the command exits 1. */
export async function handoverCommand(args: readonly string[], env: NodeJS.ProcessEnv, { extensions = [], records }: HandoverCommandOptions = {}): Promise<{ readonly result: object; readonly ok: boolean }> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, options: {
      "journal-dir": { type: "string" }, "witness-dir": { type: "string" }, output: { type: "string" },
    } });
  } catch { throw new HandoverError("handover-invalid-request"); }
  const { values, positionals } = parsed;
  const { "journal-dir": journal, "witness-dir": witness, output } = values;
  const action = positionals.length === 1 ? positionals[0] : undefined;
  if (journal && witness && output === undefined) {
    if (action === "init") return { result: initializeHandoverEvidence({ journal, witness }), ok: true };
    if (action === "status") {
      const status = readHandoverStatus({ journal, witness });
      return { result: status, ok: status.continuity !== "unavailable" };
    }
  }
  if (action === "backup" && journal && output && witness === undefined) return { result: backupHandoverJournal(journal, output), ok: true };
  if (action === "reconcile" && Object.keys(values).length === 0) {
    const result = await reconcileRevoked(edgeConfig(env, extensions), records && { records });
    return { result, ok: result.unresolved.length === 0 };
  }
  throw new HandoverError("handover-invalid-request");
}

export async function runHandoverCli(args: readonly string[], env: NodeJS.ProcessEnv, options: HandoverCommandOptions = {}): Promise<void> {
  if (args.some(value => value === "--help" || value === "-h")) { process.stdout.write(usage); return; }
  try {
    const { result, ok } = await handoverCommand(args, env, options);
    process.stdout.write(JSON.stringify(result) + "\n");
    if (!ok) process.exitCode = 1;
  } catch (error) {
    // Fixed codes only: a path or a database diagnostic stays out of the output.
    process.stderr.write(JSON.stringify({ code: error instanceof HandoverError ? error.code : "handover-command-failed" }) + "\n");
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) await runHandoverCli(process.argv.slice(2), process.env);
