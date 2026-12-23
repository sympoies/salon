import { chmodSync, closeSync, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";

function errorCode(error: unknown): unknown { return (error as NodeJS.ErrnoException).code; }

/**
 * Keep the edge state database private to its owner: credentials and account
 * state live there, and the owner-local commands refuse a file others can read.
 * Call it before the first SQLite open. SQLite gives new -wal and -shm files the
 * mode of the database, so only files left by an earlier run need correcting.
 */
export function secureStateDatabase(path: string): void {
  if (path === ":memory:") return;
  mkdirSync(dirname(path), { recursive: true });
  // Exclusive create never opens an existing database: closing such a
  // descriptor would drop SQLite's locks held elsewhere in this process.
  try { closeSync(openSync(path, "wx", 0o600)); }
  catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
  const database = realpathSync(path);
  for (const file of [database, `${database}-wal`, `${database}-shm`]) {
    try { if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600); }
    // Another connection may remove -wal and -shm when it closes.
    catch (error) { if (file === database || errorCode(error) !== "ENOENT") throw error; }
  }
}
