// The provider command bar: each harness has its own list of commands, kept here so
// the agent-to-commands rule has one owner and one test surface. Both views render
// the same list; only how a tap is delivered differs (see conversationCommandBlock).
export type ProviderCommand =
  | { readonly kind: "text"; readonly id: string; readonly label: string; readonly text: string }
  | { readonly kind: "sequence"; readonly id: string; readonly label: string; readonly ariaLabel: string; readonly sequence: string };

const slash = (name: string): ProviderCommand => ({ kind: "text", id: name, label: `/${name}`, text: `/${name}` });

// Codex shows Shift+Left when a queued follow-up question can be answered.
// The daemon's literal-input path pastes bytes without bracketed-paste markers,
// so this CSI sequence reaches Codex as the same key as a keyboard tap.
const ANSWER_QUESTION: ProviderCommand = {
  kind: "sequence", id: "answer-question", label: "Answer Q",
  ariaLabel: "Answer queued question (Shift+Left)", sequence: "\x1b[1;2D",
};

const COMMANDS: Readonly<Record<string, readonly ProviderCommand[]>> = {
  claude: Object.freeze(["clear", "compact", "model", "effort", "usage", "context", "status"].map(slash)),
  codex: Object.freeze([...["clear", "new", "compact", "model", "usage", "status"].map(slash), ANSWER_QUESTION]),
};
const NO_COMMANDS: readonly ProviderCommand[] = Object.freeze([]);

/** Only providers with a list receive commands; any other provider shows no bar. */
export function providerCommands(agent: string | null | undefined): readonly ProviderCommand[] {
  return agent && Object.hasOwn(COMMANDS, agent) ? COMMANDS[agent]! : NO_COMMANDS;
}

/** Why the conversation view cannot send this command as a prompt, or null when it can. */
export function conversationCommandBlock(command: ProviderCommand): string | null {
  return command.kind === "text" ? null : "This is a key press, not a prompt. Use the terminal.";
}
