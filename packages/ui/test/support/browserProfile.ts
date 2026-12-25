import { spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const hasBrowserExited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

function killProcessGroup(pid: number | undefined): void {
  // A failed launch has no process id, and group 0 is this process's own group.
  if (!pid || process.platform === "win32") return;
  try { process.kill(-pid, "SIGKILL"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

function removeProfile(profile: string): void {
  // Chrome's subprocesses can still finish profile writes after the main process exits.
  // rmSync's own maxRetries does not retry ENOTEMPTY in Node 24.
  const maxRetries = 5;
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(profile, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt === maxRetries || (code !== "ENOTEMPTY" && code !== "EBUSY")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, (attempt + 1) * 100);
    }
  }
}

/**
 * Run headless Chrome once and wait for it to exit or time out.
 * It gets a temporary profile: without one, Chrome leaves profile and cache
 * directories in the user's home directory.
 */
export function runHeadlessChrome(args: readonly string[], options: { timeout: number; maxBuffer?: number }): SpawnSyncReturns<string> {
  // Keep this path short: Chrome fails when its socket path is too long.
  const profile = mkdtempSync(join(tmpdir(), "chrome-"));
  // spawnSync supports detached, but SpawnSyncOptions in @types/node does not declare it.
  // Page dumps exceed Node's default output limit of 1 MiB, which makes it stop Chrome.
  const spawnOptions = { maxBuffer: 16 * 1024 * 1024, ...options, encoding: "utf8" as const, detached: process.platform !== "win32" };
  try {
    const result = spawnSync(process.env.CHROME_BIN ?? "google-chrome",
      ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${profile}`, ...args], spawnOptions);
    killProcessGroup(result.pid);
    return result;
  } finally { removeProfile(profile); }
}

/**
 * Kill a browser, wait until it is gone, then remove its profile directory.
 * When spawned detached, kill its process group too so Chrome's subprocesses
 * cannot recreate the profile after removal.
 * Safe to call more than once and for a child that has already exited, whose
 * exit event will not fire again.
 */
export async function stopBrowser(child: ChildProcess, profile: string, processGroup = false): Promise<void> {
  if (processGroup) killProcessGroup(child.pid);
  if (child.pid !== undefined && !hasBrowserExited(child)) {
    const gone = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
    child.kill("SIGKILL");
    await gone;
  }
  removeProfile(profile);
}
