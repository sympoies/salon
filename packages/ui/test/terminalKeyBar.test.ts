import { strict as assert } from "node:assert";
import { test } from "node:test";
import { TERMINAL_KEY_BAR } from "../src/terminalKeyBar.ts";
import { providerCommands } from "../src/providerCommands.ts";

const ids = TERMINAL_KEY_BAR.map((entry) => entry.id);

test("the key bar orders the arrows left, right, up, down", () => {
  assert.deepEqual(ids.filter((id) => ["left", "right", "up", "down"].includes(id)), ["left", "right", "up", "down"]);
});

test("the key bar keeps the always-available terminal keys and nothing else", () => {
  assert.deepEqual(ids, ["escape", "tab", "left", "right", "up", "down", "enter"]);
});

test("the bar offers no ^C key", () => {
  // Dropped deliberately: the width is worth more to the keys this bar actually
  // gets used for. c-c stays a supported SpecialKey everywhere else, so Ctrl+C
  // from a physical keyboard still reaches the session via terminalInput.
  assert.ok(TERMINAL_KEY_BAR.every((entry) => entry.key !== "c-c"));
});

test("provider commands live in the provider command bar, not in the key bar", () => {
  const labels = new Set(TERMINAL_KEY_BAR.map((entry) => entry.label));
  for (const agent of ["claude", "codex"]) {
    for (const command of providerCommands(agent)) assert.ok(!labels.has(command.label), command.label);
  }
});

test("every entry carries a stable unique id and a visible label", () => {
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(TERMINAL_KEY_BAR.every((entry) => entry.label.trim().length > 0));
});
