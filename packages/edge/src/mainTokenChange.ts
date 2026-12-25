import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const KEY_BYTES = 32;

/**
 * The key stays outside the database, so a copy of the database alone cannot
 * verify guesses of a main token. Only a missing key is created; any other
 * problem stops startup, because a new key would end every sign-in.
 * The caller holds the database write lock, so one process creates the key.
 */
function generationKey(path: string): Buffer {
  let stored: Buffer | undefined;
  try { stored = readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("The main token key file next to the state database cannot be read.", { cause: error });
    }
  }
  if (stored) {
    if (stored.length !== KEY_BYTES) throw new Error("The main token key file next to the state database is damaged.");
    return stored;
  }
  const key = randomBytes(KEY_BYTES);
  // The rename makes the complete key appear at once, also after a crash.
  writeFileSync(`${path}.new`, key, { mode: 0o600, flush: true });
  renameSync(`${path}.new`, path);
  return key;
}

/**
 * End every sign-in made with an earlier main token of the given principals.
 * The main token is fixed while an edge runs, so one call at startup is enough.
 * A principal without a main token is skipped and keeps its recorded generation.
 * The first start only records the generation: it has nothing to compare with.
 */
export function endEarlierSignIns(databasePath: string, principals: readonly string[],
  mainFor: (id: string) => string | undefined, now: number): void {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS main_token_generations (
        principal TEXT PRIMARY KEY, generation TEXT NOT NULL
      ) STRICT;
      BEGIN IMMEDIATE`);
    try {
      const key = generationKey(`${databasePath}.key`);
      for (const principal of principals) {
        const main = mainFor(principal);
        if (!main) continue;
        const generation = createHmac("sha256", key).update(JSON.stringify(["salon-main-token-generation", principal, main])).digest("hex");
        const recorded = db.prepare("SELECT generation FROM main_token_generations WHERE principal=?")
          .get(principal) as { generation: string } | undefined;
        if (recorded?.generation === generation) continue;
        if (recorded) {
          db.prepare("UPDATE device_credentials SET revoked=? WHERE principal=? AND revoked IS NULL").run(now, principal);
          db.prepare("DELETE FROM device_pairings WHERE principal=?").run(principal);
          db.prepare("DELETE FROM auth_sessions WHERE principal_id=?").run(principal);
        }
        db.prepare(`INSERT INTO main_token_generations VALUES (?,?)
          ON CONFLICT(principal) DO UPDATE SET generation=excluded.generation`).run(principal, generation);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  } finally { db.close(); }
}
