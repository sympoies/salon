import { strict as assert } from "node:assert";
import test from "node:test";
import { spawnChildEnv } from "./support.ts";

test("spawnChildEnv strips every ambient agent-console variable and keeps the rest", () => {
  // Pin the helper itself: every ambient AGENT_CONSOLE_-prefixed key is
  // stripped, the caller's overrides win, and unrelated variables are kept.
  const ambient = [
    "AGENT_CONSOLE_TOKEN",
    "AGENT_CONSOLE_MACHINES",
    "AGENT_CONSOLE_USAGE_URL",
    "AGENT_CONSOLE_LAYOUT_URL",
    "AGENT_CONSOLE_FUTURE_UNKNOWN",
  ] as const;
  const previous = ambient.map((name) => [name, process.env[name]] as const);
  for (const name of ambient) process.env[name] = "ambient-value";
  try {
    const env = spawnChildEnv({ AGENT_CONSOLE_USAGE_URL: "http://127.0.0.1:9" });
    for (const name of ambient) {
      if (name === "AGENT_CONSOLE_USAGE_URL") {
        assert.equal(env[name], "http://127.0.0.1:9");
      } else {
        assert.equal(Object.hasOwn(env, name), false, `${name} leaked into the child env`);
      }
    }
    assert.equal(env.PATH, process.env.PATH);
  } finally {
    for (const [name, prior] of previous) {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
  }
});