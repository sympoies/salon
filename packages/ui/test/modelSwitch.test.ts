import { strict as assert } from "node:assert";
import { test } from "node:test";
import { modelSuggestions, modelSwitchCommand, unavailableModel } from "../src/modelSwitch.ts";
import { stuckTurn } from "../src/stuckTurn.ts";
import type { HistoryMessage, Session, TurnState } from "../src/types.ts";
import { makeSession } from "./support/fixtures.ts";

const ERROR = "There's an issue with the selected model (example-model). It may not exist or you may not have access to it. Run /model to pick a different model.";

test("only a message that is the whole selected-model error names an unavailable model", () => {
  assert.equal(unavailableModel(ERROR), "example-model");
  assert.equal(unavailableModel(`\n${ERROR.replaceAll("'", "’").replace("example-model", "/models/example[1m]")} `), "/models/example[1m]");
  assert.equal(unavailableModel(ERROR.replace(" Run /model to pick a different model.", "")), "example-model");
  for (const text of ["", "The model is at capacity.", `The log says: ${ERROR}`, `> ${ERROR}`, `${ERROR}\n\nI will look into it.`]) {
    assert.equal(unavailableModel(text), null, text);
  }
});

test("the switch command carries exactly one plain model name", () => {
  for (const name of ["example-model", "org/example-model", "example[1m]", "/models/example", "a".repeat(256)]) {
    assert.equal(modelSwitchCommand(` ${name} `), `/model ${name}`);
  }
  for (const name of ["", "  ", "two names", "example\nDelete it", "example\u0007", "example\u200b", "a".repeat(257)]) {
    assert.equal(modelSwitchCommand(name), null, JSON.stringify(name));
  }
});

test("suggestions come only from running sessions on the same machine, provider and launch profile", () => {
  const session = (id: string, model: string | null, extra: Partial<Session> = {}) =>
    makeSession({ id, machine: "fixture", agent: "claude", agent_profile: "local", model, ...extra });
  const usage = { used_tokens: 1, window_tokens: 2, source: "provider", observed_at: "2030-01-01T00:00:00Z", model: "earlier-model" } as unknown as Session["context_usage"];
  const failing = session("failing", "example-model", { context_usage: usage });
  assert.deepEqual(modelSuggestions([
    failing, session("b", "org/second-model"), session("c", "org/second-model"), session("d", null), session("e", "/private/model"),
    session("machine", "other-machine", { machine: "elsewhere" }), session("provider", "other-provider", { agent: "codex" }),
    session("profile", "other-profile", { agent_profile: undefined }), session("stopped", "stopped-model", { status: "stopped" }),
  ], failing, "example-model"), ["earlier-model", "org/second-model"]);
});

const failed = (extra: Record<string, unknown> = {}) => ({ last_turn: { outcome: "failed", started_at: "2030-01-01T00:00:05Z", completed_at: "2030-01-01T00:00:10Z", ...extra } }) as unknown as TurnState;
const row = (id: string, role: HistoryMessage["role"], text: string, second: number, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ id, role, text, timestamp: `2030-01-01T00:00:${String(second).padStart(2, "0")}Z`, ...extra });
const error = row("a1", "assistant", ERROR, 9);

test("a failed turn that ends with the error names the model and offers Continue, even while auto-resume waits", () => {
  const stuck = stuckTurn(failed(), null, [row("u1", "user", "Do the work", 5), error]);
  assert.deepEqual(stuck, { text: "The last turn failed: the selected model is unavailable.", action: { label: "Continue", text: "Continue" }, unavailableModel: "example-model" });
  const waiting = stuckTurn(failed(), { enabled: true, state: "armed" } as never, [error]);
  assert.equal(waiting?.unavailableModel, "example-model");
  assert.match(waiting!.text, /Auto-resume will continue it\.$/);
  // The switch itself is a runtime command row, not the next try.
  assert.equal(stuckTurn(failed(), null, [error, row("c1", "user", "/model other-model", 20, { row_class: "runtime_command" })])?.unavailableModel, "example-model");
});

test("no other failure, older error or later message counts as an unavailable model", () => {
  assert.equal(stuckTurn(failed({ outcome: "completed" }), null, [error]), null);
  for (const kind of ["provider_capacity", "authentication", "usage_exhausted"]) {
    assert.equal(stuckTurn(failed({ provider_failure_kind: kind }), null, [error])?.unavailableModel, undefined, kind);
  }
  assert.equal(stuckTurn(failed(), null, [row("a1", "assistant", ERROR, 4)])?.unavailableModel, undefined, "an error from before this turn");
  assert.equal(stuckTurn(failed(), null, [error, row("u2", "user", "Do the work", 9)])?.unavailableModel, undefined);
  assert.equal(stuckTurn(failed(), null, [error, row("u2", "user", "Try again", 20)]), null);
});
