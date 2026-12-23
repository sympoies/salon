import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createEdgeServer } from "../src/server.ts";
import { makeEdgeConfig } from "./support.ts";

const files = (path: string) => [path, `${path}-wal`, `${path}-shm`];
const modes = (path: string) => files(path).map(file => statSync(file).mode & 0o777);

function fixture(run: (path: string, startEdge: () => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), "agent-console-state-mode-"));
  const path = join(dir, "state.sqlite");
  // A permissive umask makes the default SQLite mode 0644 on every host.
  const umask = process.umask(0o022);
  const servers: ReturnType<typeof createEdgeServer>[] = [];
  try {
    run(path, () => servers.push(createEdgeServer(makeEdgeConfig({ accessDbPath: path }))));
  } finally {
    process.umask(umask);
    for (const server of servers) server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("#1307 the edge creates its state database private to the owner", () => fixture((path, startEdge) => {
  startEdge();
  assert.deepEqual(modes(path), [0o600, 0o600, 0o600]);
}));

test("#1307 startup makes an existing public state database private, so the owner-local command accepts it", () => fixture((path, startEdge) => {
  // An open WAL connection keeps the public -wal and -shm files in place.
  const existing = new DatabaseSync(path);
  try {
    existing.exec("PRAGMA journal_mode=WAL; CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('kept')");
    for (const file of files(path)) { assert.ok(existsSync(file)); chmodSync(file, 0o644); }
    startEdge();
    assert.deepEqual(modes(path), [0o600, 0o600, 0o600]);
    assert.equal(existing.prepare("SELECT value FROM retained").get()!.value, "kept");
  } finally { existing.close(); }
  const result = spawnSync(process.execPath, [new URL("../src/machinePreferencesCli.ts", import.meta.url).pathname,
    "--db", path, "--principal", "fixture-owner", "--machine", "fixture-a", "--enable", "--reason", "Recovery", "--actor", "operator"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}));
