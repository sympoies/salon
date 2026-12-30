#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { requirePrivateFile } from "../src/operatorFile.ts";
import { OutboxStore } from "../src/outboxStore.ts";
import { readOutboxSessionCounts } from "../src/outboxLifecycleCounts.ts";
import { applyLegacyLifecycleRepair, planLegacyLifecycleRepair } from "../src/outboxLifecycleRepair.ts";

let countsMode = false;
try {
  const { values } = parseArgs({ options: {
    db: { type: "string" }, machine: { type: "string" }, session: { type: "string" },
    counts: { type: "boolean" },
    "proof-file": { type: "string" }, "apply-plan": { type: "string" },
  } });
  countsMode = Boolean(values.counts);
  if (!values.db || !values.machine || !values.session
    || (values["apply-plan"] && !values["proof-file"])
    || (countsMode && (values["proof-file"] || values["apply-plan"]))) {
    throw new Error("usage: --db PATH --machine NAME --session ID [--counts | --proof-file PATH [--apply-plan PATH]]");
  }
  for (const path of [values.db, values["proof-file"], values["apply-plan"]]) if (path) requirePrivateFile(path);
  if (countsMode) {
    process.stdout.write(JSON.stringify(readOutboxSessionCounts(values.db, values.machine, values.session)) + "\n");
  } else {
    const store = new OutboxStore(values.db);
    try {
      if (!values["proof-file"]) {
        process.stdout.write(JSON.stringify({ fence: store.lifecycle(values.machine, values.session) ?? null }) + "\n");
      } else {
        const proof = readFileSync(values["proof-file"], "utf8");
        if (values["apply-plan"]) {
          applyLegacyLifecycleRepair(store, values.machine, values.session, proof, readFileSync(values["apply-plan"], "utf8"));
          process.stdout.write(JSON.stringify({ repaired: true }) + "\n");
        } else {
          process.stdout.write(JSON.stringify(planLegacyLifecycleRepair(store, values.machine, values.session, proof)) + "\n");
        }
      }
    } finally { store.close(); }
  }
} catch {
  // Never echo private file paths, evidence contents or database diagnostics.
  process.stderr.write(countsMode
    ? "Outbox counts failed: check the private database path and schema.\n"
    : "Lifecycle repair refused: check the private inputs, verified archive proof and current dry-run plan.\n");
  process.exitCode = 1;
}
