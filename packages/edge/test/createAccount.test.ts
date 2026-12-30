import { strict as assert } from "node:assert";
import { test } from "node:test";
import { projectAccount } from "../src/createAccount.ts";

test("an agy session cannot select a provider account", () => {
  assert.equal(projectAccount({ agent: "agy", account: "example" }, {}), false);
  assert.equal(projectAccount({ agent: "agy", codex_account: "example" }, {}), false);
  assert.equal(projectAccount({ agent: "agy" }, {}), true);
});

test("account projection accepts only a valid unified selection", () => {
  for (const agent of ["claude", "codex"]) {
    const output = {};
    assert.equal(projectAccount({ agent, account: "work" }, output), true);
    assert.deepEqual(output, { account: "work" });
    for (const account of [null, 7, "../invalid"]) assert.equal(projectAccount({ agent, account }, {}), false);
    for (const key of ["claude_account", "codex_account"]) {
      assert.equal(projectAccount({ agent, [key]: "work", account: "work" }, {}), false);
    }
  }
});
