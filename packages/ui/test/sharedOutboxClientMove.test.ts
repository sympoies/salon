import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { act } from "react";
import { fixture, session, sharedItem } from "./support/sharedOutboxClient.ts";

const [a, b, c] = [sharedItem("first", "Alpha", "queued", 1), sharedItem("second", "Beta", "queued", 2),
  sharedItem("third", "Gamma", "queued", 3)] as const;

async function queue(t: TestContext, items = [a, b, c], owned = items) {
  const h = await fixture(undefined, false);
  t.after(() => h.close());
  await h.ownServer({ revision: 9, items: owned, compose_holds: [] });
  h.server({ revision: 9, items, compose_holds: [] });
  await h.showReplies();
  const order = () => [...h.container.querySelectorAll(".history-outgoing-text")].map(node => node.textContent);
  const buttons = () => [...h.container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Move "]')];
  const move = async (label: string) => {
    const button = buttons().find(node => node.getAttribute("aria-label") === label);
    assert.ok(button, label);
    await act(async () => button.click());
    await h.settle();
  };
  return { ...h, order, buttons, move };
}

test("move the third waiting reply above the second using both displayed revisions", async t => {
  const h = await queue(t);
  assert.deepEqual(h.order(), ["Alpha", "Beta", "Gamma"]);
  await h.move("Move up, reply 3 of 3");
  assert.deepEqual(h.patches, [{ operation: "move_before", base_revision: 3, queue_revision: 9,
    expected_session_incarnation: "inc-1", before_id: "second" }]);
  assert.deepEqual(h.order(), ["Alpha", "Gamma", "Beta"]);
});

const held = { ...b, edit_hold: "edit-token" };
for (const [description, items, owned, label, before, order] of [
  ["above a held reply", [a, held, c], [a, held, c], "Move up, reply 3 of 3", b.id, ["Alpha", "Gamma", "Beta"]],
  ["above a hidden reply", [a, b, c], [a, c], "Move up, reply 2 of 2", a.id, ["Gamma", "Alpha"]],
  ["below a held reply", [a, held, c], [a, held, c], "Move down, reply 1 of 3", c.id, ["Beta", "Alpha", "Gamma"]],
  ["before a hidden successor", [a, b, c], [a, b], "Move down, reply 1 of 2", c.id, ["Beta", "Alpha"]],
  ["to the end", [a, b, c], [a, b, c], "Move down, reply 2 of 3", null, ["Alpha", "Gamma", "Beta"]],
] as const) test("move " + description, async t => {
  const h = await queue(t, [...items], [...owned]);
  await h.move(label);
  assert.deepEqual(h.patches.map(value => (value as { before_id: string | null }).before_id), [before]);
  assert.deepEqual(h.order(), order);
});

test("omit impossible directions and controls for held and nonwaiting replies", async t => {
  const h = await queue(t, [a, held, sharedItem("sending", "Sending", "sending", 4),
    sharedItem("unknown", "Unknown", "unknown", 5), sharedItem("refused", "Refused", "refused", 6), c]);
  assert.deepEqual(h.buttons().map(node => node.getAttribute("aria-label")), ["Move down, reply 1 of 3", "Move up, reply 3 of 3"]);
  h.server({ revision: 10, items: [a], compose_holds: [] });
  await act(async () => h.client.sync(h.target));
  assert.deepEqual(h.order(), ["Alpha"]);
  assert.equal(h.buttons().length, 0);
});

test("a concurrent change refreshes the queue without retrying the move", async t => {
  const h = await queue(t);
  h.server({ revision: 10, items: [b, a, c], compose_holds: [] });
  await h.move("Move up, reply 3 of 3");
  assert.deepEqual(h.order(), ["Beta", "Alpha", "Gamma"]);
  assert.match(h.container.textContent ?? "", /queue changed.*not moved/);
  assert.equal(h.patches.length, 1);
  assert.deepEqual(h.admissions, []);
});

test("explain why another user's reply cannot be crossed", async t => {
  const h = await queue(t);
  h.patchConflict("outbox-cross-principal-order");
  await h.move("Move down, reply 2 of 3");
  assert.deepEqual(h.order(), ["Alpha", "Beta", "Gamma"]);
  assert.match(h.container.textContent ?? "", /cannot pass another user/);
});

test("a lost acknowledgement reconciles once and a delayed read cannot roll it back", async t => {
  const h = await queue(t);
  const read = h.blockRead();
  const pending = h.client.sync(h.target);
  await read.entered;
  h.mode("lost-patch");
  await h.move("Move up, reply 3 of 3");
  read.release();
  await act(async () => pending);
  assert.deepEqual(h.order(), ["Alpha", "Gamma", "Beta"]);
  assert.equal(h.patches.length, 1);
});

test("a failed refresh leaves the previous order visible and reports uncertainty", async t => {
  const h = await queue(t);
  h.failRead();
  await h.move("Move up, reply 3 of 3");
  assert.deepEqual(h.order(), ["Alpha", "Beta", "Gamma"]);
  assert.match(h.container.textContent ?? "", /Could not refresh the queue/);
});

test("ignore another move while waiting for the new order", async t => {
  const h = await queue(t);
  const read = h.blockRead();
  await h.move("Move up, reply 3 of 3");
  await read.entered;
  try {
    await h.move("Move down, reply 1 of 3");
    assert.equal(h.patches.length, 1);
  } finally {
    read.release();
    await h.settle();
  }
  assert.deepEqual(h.order(), ["Alpha", "Gamma", "Beta"]);
});

test("an old pane cannot move a reply after a session restart", async t => {
  const h = await queue(t);
  h.client.observe([{ ...session, session_incarnation: "inc-2" }]);
  await h.move("Move up, reply 3 of 3");
  assert.deepEqual(h.patches, []);
});

test("dismiss a failed move after the refreshed queue becomes empty", async t => {
  const h = await queue(t);
  h.patchConflict("outbox-revision-conflict");
  h.server({ revision: 10, items: [], compose_holds: [] });
  await h.move("Move up, reply 3 of 3");
  assert.deepEqual(h.order(), []);
  assert.match(h.container.textContent ?? "", /queue changed.*not moved/);
  const dismiss = [...h.container.querySelectorAll("button")].find(node => node.textContent === "Dismiss");
  assert.ok(dismiss, "Dismiss the failed move notice");
  await act(async () => dismiss.click());
  assert.equal(h.container.querySelectorAll(".history-shared-outgoing").length, 0);
});
