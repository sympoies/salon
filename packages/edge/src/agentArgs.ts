// The options a session create may pass to its agent in `agent_args`. Each option takes one value;
// `repeats` also takes the words that follow it, up to the next option.
interface AgentOption {
  readonly accepts: (value: string) => boolean;
  readonly repeats?: true;
}

const word: AgentOption = { accepts: value => value !== "" && !value.startsWith("-") };
const jsonObject: AgentOption = {
  accepts: value => {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    } catch { return false; }
  },
};

const CODEX_CONFIG_KEYS = [
  /^(?:model|model_provider|model_reasoning_effort|model_auto_compact_token_limit|model_context_window|web_search)$/,
  /^model_providers\.[\w-]+\.(?:name|wire_api|requires_openai_auth|base_url)$/,
  /^features\.\w+$/,
  /^shell_environment_policy\.set\.\w+$/,
  /^mcp_servers\.[\w-]+(?:\.enabled)?$/,
];
const codexConfig: AgentOption = {
  accepts: value => {
    const equals = value.indexOf("=");
    return equals > 0 && CODEX_CONFIG_KEYS.some(key => key.test(value.slice(0, equals)));
  },
};

const AGENT_OPTIONS: ReadonlyMap<string, ReadonlyMap<string, AgentOption>> = new Map([
  ["claude", new Map<string, AgentOption>([
    ["--model", word],
    ["--effort", word],
    ["--autocompact", word],
    ["--permission-mode", word],
    ["--disallowedTools", { ...word, repeats: true }],
    ["--settings", jsonObject],
    ["--mcp-config", jsonObject],
  ])],
  ["codex", new Map<string, AgentOption>([
    ["-m", word],
    ["--model", word],
    ["-c", codexConfig],
    ["--config", codexConfig],
  ])],
]);

// Whether every element is an option listed for `agent` or a value of that option.
// An agent without a list accepts no options.
export function acceptsAgentArgs(agent: string, args: readonly string[]): boolean {
  const options = AGENT_OPTIONS.get(agent);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const option = options?.get(equals < 0 ? arg : arg.slice(0, equals));
    if (!option) return false;
    if (equals >= 0) {
      if (!option.accepts(arg.slice(equals + 1))) return false;
      continue;
    }
    const value = args[++index];
    if (value === undefined || !option.accepts(value)) return false;
    while (option.repeats && args[index + 1] !== undefined && !args[index + 1]!.startsWith("-")) {
      if (!option.accepts(args[++index]!)) return false;
    }
  }
  return true;
}
