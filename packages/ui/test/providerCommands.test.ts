import { strict as assert } from "node:assert";
import { test } from "node:test";
import { conversationCommandBlock, providerCommands } from "../src/providerCommands.ts";

const labels = (agent: string | null | undefined) => providerCommands(agent).map((command) => command.label);

test("Claude Code offers its confirmed command list", () => {
  assert.deepEqual(labels("claude"), ["/clear", "/compact", "/model", "/effort", "/usage", "/context", "/status"]);
});

test("Codex offers its confirmed command list with the queued-question answer last", () => {
  assert.deepEqual(labels("codex"), ["/clear", "/new", "/compact", "/model", "/usage", "/status", "Answer Q"]);
  const answer = providerCommands("codex").at(-1);
  assert.deepEqual(answer, {
    kind: "sequence",
    id: "answer-question",
    label: "Answer Q",
    ariaLabel: "Answer queued question (Shift+Left)",
    sequence: "\x1b[1;2D",
  });
});

test("a provider without a list, or no provider, gets no bar", () => {
  for (const agent of ["shell", "hermes", "", undefined, null]) {
    assert.deepEqual(providerCommands(agent), [], `agent ${String(agent)}`);
  }
});

test("slash commands are plain text without a line break, so a tap never submits", () => {
  for (const agent of ["claude", "codex"]) {
    for (const command of providerCommands(agent)) {
      if (command.kind === "text") assert.match(command.text, /^\/[a-z]+$/);
    }
  }
});

test("every command has a unique id per provider and the list is reused between renders", () => {
  for (const agent of ["claude", "codex"]) {
    const commands = providerCommands(agent);
    assert.equal(new Set(commands.map((command) => command.id)).size, commands.length);
    assert.equal(providerCommands(agent), commands);
  }
});

test("the conversation view sends text commands and refuses key sequences with a reason", () => {
  const [clear] = providerCommands("claude");
  assert.equal(conversationCommandBlock(clear!), null);
  const answer = providerCommands("codex").at(-1)!;
  assert.match(conversationCommandBlock(answer) ?? "", /terminal/i);
});
