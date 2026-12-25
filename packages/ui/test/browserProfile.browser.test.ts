import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { measureUiMarkup } from "./support/browserLayout.ts";
import { runHeadlessChrome, stopBrowser } from "./support/browserProfile.ts";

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

/** Run with an empty home and temp directory, and list the profile and cache directories left in them. */
function leftovers(run: () => void): string[] {
  const root = mkdtempSync(join(tmpdir(), "chrome-home-"));
  // Chrome uses the cache directory only when its resolved profile path is inside the config directory.
  const home = realpathSync(root);
  const saved = { ...process.env };
  try {
    const temp = join(root, "tmp");
    mkdirSync(temp);
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), TMPDIR: temp });
    run();
    const profiles = readdirSync(temp).filter(entry => entry.startsWith("chrome-"));
    return profiles.concat([".config", ".cache"].flatMap(name => {
      const directory = join(root, name, "google-chrome-headless");
      return existsSync(directory) ? readdirSync(directory).map(entry => `${name}/${entry}`) : [];
    }));
  } finally {
    for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "TMPDIR"]) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
    rmSync(root, { recursive: true, force: true });
  }
}

test("a layout measurement leaves no Chrome directory in the home directory", () => {
  assert.deepEqual(leftovers(() => { measureUiMarkup("<p>fixture</p>", 390, "const result={}"); }), []);
});

test("a one-shot Chrome returns a page dump larger than Node's default output limit", () => {
  const root = mkdtempSync(join(tmpdir(), "chrome-dump-"));
  try {
    const path = join(root, "large.html");
    writeFileSync(path, `<!doctype html><p>${"x".repeat(4 * 1024 * 1024)}</p>`);
    const result = runHeadlessChrome(["--dump-dom", `file://${path}`], { timeout: 15_000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0);
    assert.match(result.stdout.slice(-100), /<\/html>\s*$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a one-shot Chrome that times out leaves no Chrome directory", () => {
  assert.deepEqual(leftovers(() => {
    // A debugging port keeps Chrome running until the timeout stops it.
    const result = runHeadlessChrome(["--remote-debugging-port=0", "about:blank"], { timeout: 2_000 });
    assert.equal((result.error as NodeJS.ErrnoException | undefined)?.code, "ETIMEDOUT");
  }), []);
});

test("a page that never reports its layout fails as a missing measurement", () => {
  assert.throws(() => measureUiMarkup("<p>fixture</p>", 390, "await new Promise(()=>{});const result={}"),
    { message: /^Chrome returned no measurement \(.+\)\. This is not a layout failure\.$/ });
});
