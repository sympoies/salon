import { strict as assert } from "node:assert";
import { test } from "node:test";
import { normalizeSessionRow } from "../src/sessionRowPreference.ts";

test("the default session row shows all elements in their original order", () => {
  assert.deepEqual(normalizeSessionRow(null), {
    order: ["status", "agent", "role", "repo", "title"],
    hidden: [],
  });
});

test("the saved order includes hidden elements and keeps the title visible and last", () => {
  assert.deepEqual(normalizeSessionRow({
    order: ["title", "repo", "removed", "agent", "repo", "status"],
    hidden: ["removed", "agent", "title"],
  }), {
    order: ["repo", "agent", "status", "role", "title"],
    hidden: ["agent"],
  });
});
