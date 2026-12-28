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
