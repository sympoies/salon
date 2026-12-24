import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

// #1341: a browser test file must end on its own when Chrome fails to start. These
// tests run the real files with a stand-in executable, so no browser is needed.
let directory = "";
before(() => {
  directory = mkdtempSync(join(tmpdir(), "launch-failure-"));
  const fake = join(directory, "fake-chrome.mjs");
  // FAKE_MODE=exit stops at launch. late creates the port file empty, fills it in
  // afterwards, and serves a page list without pages.
  writeFileSync(fake, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
if (process.argv.includes("--version")) process.exit(0);
if (process.env.FAKE_MODE === "exit") process.exit(3);
const profile = process.argv.find(argument => argument.startsWith("--user-data-dir=")).slice("--user-data-dir=".length);
const portFile = profile + "/DevToolsActivePort";
writeFileSync(portFile, "");
const server = createServer((request, response) => response.end("[]"));
server.listen(0, "127.0.0.1", () => setTimeout(() => writeFileSync(portFile, server.address().port + "\\n/devtools/browser/fake\\n"), 1000));
`);
  chmodSync(fake, 0o755);
});
after(() => { rmSync(directory, { recursive: true, force: true }); });

/** Run one test file on its own; the signal is set only when it had to be stopped at the limit. */
async function runTestFile(name: string, mode: "exit" | "late") {
  const env: NodeJS.ProcessEnv = { ...process.env, CHROME_BIN: join(directory, "fake-chrome.mjs"), FAKE_MODE: mode };
  delete env.NODE_TEST_CONTEXT; // otherwise the file reports to this run instead of printing its result
  const child = spawn(process.execPath, ["--conditions=source", fileURLToPath(new URL(name, import.meta.url))],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGKILL" });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text: string) => { output += text; });
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (...result) => resolve(result));
  });
  return { code, signal, output };
}

for (const [name, launchError] of [
  ["modalLightDismiss.browser.test.ts", "Chrome exited before debugging was ready"],
  ["sessionPageMenu.browser.test.ts", "Chrome exited before it exposed a DevTools port"],
] as const) {
  test(`${name} reports a failed Chrome launch and exits`, async () => {
    const { code, signal, output } = await runTestFile(name, "exit");
    assert.deepEqual({ code, signal }, { code: 1, signal: null }, "fails and exits on its own");
    assert.ok(output.includes(launchError), `shows the launch error:\n${output}`);
  });
}

test("headerUsagePress.browser.test.ts keeps polling while the DevTools port file is empty", async () => {
  const { output } = await runTestFile("headerUsagePress.browser.test.ts", "late");
  // The stand-in lists no pages, so this is the first check after the port was read.
  assert.match(output, /Chrome creates a page target/);
});
