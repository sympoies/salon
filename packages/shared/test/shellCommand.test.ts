import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { projectPublicAgentSession } from "../src/index.ts";
import { normalizeResourceEvent } from "../src/resources.ts";

// Source: sympoies/nils-cli@v1.47.0 (10a56fecd1f3ece3e25ce34cb0976fd834c39262) (see the edge projection test for the digest).
const fixture = JSON.parse(readFileSync(new URL("./fixtures/history-row-classes-v1.json", import.meta.url), "utf8"));
const valid = [
  ...fixture.valid_rows.filter((row: { row_class?: string }) => row.row_class === "shell_command"),
  ...fixture.shell_commands.filter((entry: { expected: unknown }) => entry.expected).map((entry: { name: string; expected: object }) => ({ ...entry.expected, id: entry.name })),
];
const invalid = fixture.invalid_rows.filter((row: { id: string }) => row.id.startsWith("shell-"));
const snapshot = (messages: readonly unknown[]) => normalizeResourceEvent({ schema_version: "agent-console.resource-event.v1", type: "changed",
  resource: "conversation/fixture/history-a", revision: 1, conversation: { messages } })?.conversation?.messages;

test("live conversation snapshots keep frozen shell command rows", () => {
  assert.deepEqual(snapshot(valid), valid);
});

test("live conversation snapshots drop malformed shell command rows and stray shell objects", () => {
  const { shell_command: _command, ...onCommand } = invalid.find((row: { id: string }) => row.id === "shell-object-on-command");
  const { shell_command: _plain, ...unclassified } = invalid.find((row: { id: string }) => row.id === "shell-object-unclassified");
  assert.deepEqual(snapshot(invalid), [onCommand, unclassified]);
});

test("the card preview shows the newest shell command row from its shell_command object", () => {
  const preview = (last_message: unknown) => (projectPublicAgentSession({ id: "s", agent: "claude", last_message }).last_message as { text: string } | undefined);
  const row = (name: string) => ({ ...valid.find((entry: { id: string }) => entry.id === name), timestamp: undefined });
  assert.deepEqual(preview(row("input")), { role: "user", text: "Shell: ls -la" });
  assert.deepEqual(preview(row("input-multiline")), { role: "user", text: "Shell: echo a echo b" });
  assert.deepEqual(preview(row("output-stdout-and-stderr")), { role: "user", text: "Shell output: total 0" }, "an output row with empty text stays eligible");
  assert.deepEqual(preview(row("output-stderr-only")), { role: "user", text: "Shell output: boom" });
  assert.deepEqual(preview(row("output-empty")), { role: "user", text: "Shell output" });
  for (const malformed of invalid) {
    assert.deepEqual(preview(malformed), malformed.id === "shell-object-unclassified" ? { role: "user", text: "ls" } : undefined, malformed.id);
  }
});
