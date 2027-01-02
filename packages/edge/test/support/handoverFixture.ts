import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { HandoverEvent } from "../../src/handover/events.ts";
import { HandoverEvidence, initializeHandoverEvidence, type HandoverDirectories } from "../../src/handover/evidence.ts";
import { ProtectedRecords } from "../../src/handover/protectedRecord.ts";

/** A deterministic UUIDv7. */
export const id = (value: number): string => `01900000-0000-7000-8000-${value.toString(16).padStart(12, "0")}`;
export const HANDOVER = id(1);
export const REQUEST = id(2);

const session = (name: string) => ({
  machine: "host-a", session_id: name, session_created_at: "2027-01-02T03:04:05.123456789Z", session_incarnation: `${name}-launch`,
});
// The largest generation is above the exact range of a JavaScript number.
export const predecessor = { identity: session("predecessor"), runtime_generation: "18446744073709551615" };
export const successor = { identity: session("successor"), runtime_generation: "1" };

export const bound: HandoverEvent<"handover-bound"> = { kind: "handover-bound", handover_id: HANDOVER, effect_id: null, payload: {
  owner: "owner-1", participants: ["host-a", "host-b"], placement_revision: 1, predecessor, successor,
} };
export const requested: HandoverEvent<"request-bound"> = { kind: "request-bound", handover_id: HANDOVER, effect_id: null, payload: {
  request_id: REQUEST, caller: session("coordinator"), operation: "transfer", direction: "forward", final: false, request_sha256: "a".repeat(64),
} };
export const opened = (effect: string): HandoverEvent<"effect-opened"> => ({ kind: "effect-opened", handover_id: HANDOVER, effect_id: effect, payload: {
  request_id: REQUEST, direction: "forward", source: predecessor, destination: successor,
  target: { kind: "mail", source_message_id: id(9000), source_revision: "1" },
} });

export function pairDirectories(t: TestContext): HandoverDirectories & { readonly root: string } {
  const root = mkdtempSync(join(tmpdir(), "salon-handover-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directories = { root, journal: join(root, "journal"), witness: join(root, "witness") };
  for (const path of [directories.journal, directories.witness]) mkdirSync(path, { mode: 0o700 });
  return directories;
}

/** A protected tree that belongs to the test user, as the system tree belongs to root. */
export function protectedTree(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "salon-protected-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parents = process.platform === "darwin" ? ["private", "private/etc"] : ["etc"];
  for (const path of [...parents, `${parents.at(-1)}/agent-session`]) mkdirSync(join(root, path), { mode: 0o755 });
  const parent = join(root, parents.at(-1)!);
  const directory = join(parent, "agent-session");
  /** Replaces a file the way the contract tells the operator to: a new file, then a rename over the old one. */
  const install = (name: string, content: unknown): void => {
    writeFileSync(join(directory, "new"), typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content), { mode: 0o644 });
    renameSync(join(directory, "new"), join(directory, name));
  };
  return { root, parent, directory, install, records: new ProtectedRecords(root, process.getuid!()) };
}

/** An initialized pair with one handover, one request and the given open effects. */
export function preparedPair(t: TestContext, effects: readonly string[]): HandoverDirectories & { readonly root: string } {
  const directories = pairDirectories(t);
  initializeHandoverEvidence(directories);
  const evidence = new HandoverEvidence(directories);
  for (const event of [bound, requested, ...effects.map(opened)]) evidence.append(event);
  evidence.close();
  return directories;
}
