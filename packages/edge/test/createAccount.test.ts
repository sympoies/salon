import { strict as assert } from "node:assert";
import { test } from "node:test";
import { projectAccount } from "../src/createAccount.ts";

test("an agy session cannot select a provider account", () => {
  assert.equal(projectAccount({ agent: "agy", account: "example" }, {}), false);
  assert.equal(projectAccount({ agent: "agy", codex_account: "example" }, {}), false);
  assert.equal(projectAccount({ agent: "agy" }, {}), true);
});
