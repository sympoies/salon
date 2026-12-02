import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { stopBrowser } from "./support/browserProfile.ts";

test("repeated browser launches leave no profile directories", async () => {
  const root = mkdtempSync(join(tmpdir(), "browser-profile-check-"));
  try {
    for (let index = 0; index < 36; index++) {
      const profile = mkdtempSync(join(root, "profile-"));
      const child = spawn(process.env.CHROME_BIN || "google-chrome", ["--headless", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore", detached: process.platform !== "win32" });
      try {
        for (let attempt = 0; attempt < 100 && !existsSync(join(profile, "DevToolsActivePort")); attempt++) await sleep(50);
        assert.ok(existsSync(join(profile, "DevToolsActivePort")), "browser started");
      } finally { await stopBrowser(child, profile, true); }
    }
    await sleep(500);
    assert.deepEqual(readdirSync(root), [], "no profile directories remain");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
