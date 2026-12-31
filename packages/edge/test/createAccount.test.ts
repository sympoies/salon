import { strict as assert } from "node:assert";
import { test } from "node:test";
import { projectAccount } from "../src/createAccount.ts";

test("a fresh agy session selects only the generic account field", () => {
  const selected = {};
  assert.equal(projectAccount({ agent: "agy", account: "example" }, selected), true);
  assert.deepEqual(selected, { account: "example" });
  const omitted = {};
  assert.equal(projectAccount({ agent: "agy" }, omitted), true);
  assert.deepEqual(omitted, {});
});

test("agy rejects malformed accounts, legacy fields and account selection on resume", () => {
  assert.equal(projectAccount({ agent: "agy", agy_account: "example" }, {}), "agy_account");
  for (const account of [null, "", "bad/name", 1]) {
    assert.equal(projectAccount({ agent: "agy", account }, {}), "account");
  }
  for (const key of ["codex_account", "claude_account"]) {
    assert.equal(projectAccount({ agent: "agy", [key]: "example" }, {}), key);
    assert.equal(projectAccount({ agent: "agy", account: "example", [key]: "example" }, {}), key);
  }
  for (const key of ["resume", "provider_resume_id", "resume_id"]) {
    assert.equal(projectAccount({ agent: "agy", account: "example", [key]: "prior" }, {}), key);
  }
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
