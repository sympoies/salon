// A separate process that writes to a pair. Usage: handoverWriter.ts JOURNAL WITNESS MODE ...
import { DatabaseSync } from "node:sqlite";
import { HandoverEvidence } from "../../src/handover/evidence.ts";
import { HANDOVER, id, opened } from "./handoverFixture.ts";

const [journal, witness, mode, ...rest] = process.argv.slice(2) as [string, string, string, ...string[]];
const evidence = new HandoverEvidence({ journal, witness });
if (mode === "crash") {
  // Dies right after the first COMMIT of the chosen database, "journal" or "witness".
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql: string) {
    exec.call(this, sql);
    if (sql === "COMMIT" && this.location()?.endsWith(`handover-${rest[0]}.sqlite`)) process.kill(process.pid, "SIGKILL");
  };
  evidence.decide(HANDOVER, rest[1]!, "commit");
} else if (mode === "race") {
  const results = [];
  for (const effect of rest.slice(1)) {
    try { results.push(evidence.decide(HANDOVER, effect, rest[0] as "commit" | "abort").result); }
    catch (error) { results.push((error as { code: string }).code); }
  }
  process.stdout.write(JSON.stringify(results));
} else if (mode === "stream") {
  // Appends until the parent closes stdin.
  let running = true;
  process.stdin.on("end", () => { running = false; }).resume();
  for (let value = 1000; running; value += 1) {
    evidence.append(opened(id(value)));
    if (value === 1000) process.stdout.write("started\n");
    await new Promise(resolve => setImmediate(resolve));
  }
}
evidence.close();
