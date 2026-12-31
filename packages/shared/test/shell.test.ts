import { strict as assert } from "node:assert";
import { test } from "node:test";
import { detectShellForegroundAssistant, normalizeEmergencyShell } from "../src/shell.ts";

const running = { schema_version: "agent-session.shell.v1", owner: "alice", status: "running", incarnation: "shell-one", tmux_name: "ac-shell-alice" };
const stopped = { ...running, status: "stopped", incarnation: null };

test("normalizeEmergencyShell keeps a reported foreground command", () => {
  assert.deepEqual(normalizeEmergencyShell({ ...running, foreground_command: "zsh" }),
    { ...running, foreground_command: "zsh" });
  assert.deepEqual(normalizeEmergencyShell({ ...running, foreground_command: "claude-2.1.354" })?.foreground_command,
    "claude-2.1.354");
});

test("normalizeEmergencyShell maps a missing or malformed foreground command to null without invalidating the shell", () => {
  for (const foreground_command of [undefined, null, "", "   ", 42, true, {}, [], "x".repeat(129)]) {
    const shell = normalizeEmergencyShell({ ...running, foreground_command });
    assert.ok(shell, `the shell stays valid for foreground_command=${JSON.stringify(foreground_command)}`);
    assert.equal(shell.foreground_command, null, `foreground_command=${JSON.stringify(foreground_command)} becomes null`);
  }
  assert.equal(normalizeEmergencyShell(running)?.foreground_command, null, "an older daemon without the field reads as null");
  assert.equal(normalizeEmergencyShell(stopped)?.status, "stopped");
});

test("detectShellForegroundAssistant names each assistant CLI tmux reports", () => {
  assert.equal(detectShellForegroundAssistant("codex"), "codex");
  assert.equal(detectShellForegroundAssistant("claude"), "claude");
  assert.equal(detectShellForegroundAssistant("agy"), "agy");
  // A CLI can report a versioned process name; tmux truncates comm at 15 characters.
  assert.equal(detectShellForegroundAssistant("codex-0.180.0"), "codex");
  assert.equal(detectShellForegroundAssistant("claude-2.1.354"), "claude");
  assert.equal(detectShellForegroundAssistant("agy-1.2.3"), "agy");
  assert.equal(detectShellForegroundAssistant("codex-0.180.0-e"), "codex");
  assert.equal(detectShellForegroundAssistant("claude2"), "claude");
});

test("detectShellForegroundAssistant leaves a plain shell and ordinary programs alone", () => {
  for (const value of ["zsh", "bash", "sh", "fish", "tmux", "vim", "nano", "less", "top", "git",
    "node", "bun", "python3", "codex.js", "codexx", "claudette", "agility", "ecvalid"]) {
    assert.equal(detectShellForegroundAssistant(value), null, `${value} is not an assistant`);
  }
  for (const value of [null, undefined, "", "  "]) {
    assert.equal(detectShellForegroundAssistant(value), null, `${JSON.stringify(value)} reports nothing`);
  }
  assert.equal(detectShellForegroundAssistant(42 as unknown as string), null, "a non-string never matches");
});