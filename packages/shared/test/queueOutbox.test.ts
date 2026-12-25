import { strict as assert } from "node:assert";
import { test } from "node:test";
import { normalizeOutboxAdmission, normalizeOutboxTransfer, normalizeQueueOutboxAction, normalizeRefusedOutboxAction,
  normalizeShellReply, normalizeSubmittedOutboxAction, normalizeUnconfirmedResendAction, SHARED_OUTBOX_MAX_TEXT_BYTES } from "../src/sharedOutbox.ts";

const incarnation = "inc-a";
test("queue mutations require the intended revision and bounded operation fields", () => {
  assert.deepEqual(normalizeQueueOutboxAction({ operation: "edit", expected_session_incarnation: incarnation,
    base_revision: 2, hold: "hold-a", text: "Revised reply" }),
  { operation: "edit", expected_session_incarnation: incarnation, base_revision: 2, hold: "hold-a", text: "Revised reply" });
  assert.equal(normalizeQueueOutboxAction({ operation: "edit", expected_session_incarnation: incarnation, base_revision: 2, hold: "hold-a", text: "" }), null);
  assert.deepEqual(normalizeQueueOutboxAction({ operation: "move_before", expected_session_incarnation: incarnation, base_revision: 2,
    queue_revision: 5, before_id: null }), { operation: "move_before", expected_session_incarnation: incarnation,
    base_revision: 2, queue_revision: 5, before_id: null });
  assert.equal(normalizeQueueOutboxAction({ operation: "acknowledge_unknown", expected_session_incarnation: incarnation, base_revision: 0 }), null);
  assert.equal(normalizeQueueOutboxAction({ operation: "acknowledge_unknown", expected_session_incarnation: incarnation, base_revision: 1, text: "extra" }), null);
});

test("historical transfers reject duplicate identities and invalid payloads", () => {
  const item = { id: "intent-a", text: "A reply", request_id: "request-a" };
  assert.deepEqual(normalizeOutboxTransfer({ expected_session_incarnation: incarnation, items: [item] }),
    { expected_session_incarnation: incarnation, items: [item] });
  assert.equal(normalizeOutboxTransfer({ expected_session_incarnation: incarnation, items: [item, item] }), null);
  assert.equal(normalizeOutboxTransfer({ expected_session_incarnation: incarnation, items: [{ ...item, text: "" }] }), null);
});

test("legacy transfer accepts over-limit rows while new text admissions stay bounded", () => {
  const items = Array.from({ length: 257 }, (_, index) => ({ id: `legacy-${index}`, text: index ? "Reply" : "x".repeat(16_385), request_id: null }));
  assert.deepEqual(normalizeOutboxTransfer({ expected_session_incarnation: incarnation, items })?.items, items);
  assert.equal(normalizeOutboxAdmission({ expected_session_incarnation: incarnation, text: items[0]!.text }), null);
  assert.equal(normalizeOutboxTransfer({ expected_session_incarnation: incarnation, items: [{ ...items[0], text: "bad\u0000text" }] }), null);
});

test("retiring a submitted reply accepts only its exact revision-fenced shape", () => {
  const action = { operation: "retire_submitted", expected_session_incarnation: incarnation, base_revision: 3 };
  assert.deepEqual(normalizeSubmittedOutboxAction(action), action);
  assert.equal(normalizeSubmittedOutboxAction({ ...action, text: "extra" }), null);
  assert.equal(normalizeSubmittedOutboxAction({ ...action, base_revision: 0 }), null);
  assert.equal(normalizeSubmittedOutboxAction({ ...action, expected_session_incarnation: "" }), null);
  assert.equal(normalizeSubmittedOutboxAction({ ...action, operation: "discard_refused" }), null);
  assert.equal(normalizeRefusedOutboxAction(action), null, "the refused-only actions stay distinct");
  assert.equal(normalizeQueueOutboxAction(action), null);
});

test("resending an unconfirmed reply accepts only its exact, explicitly confirmed shape", () => {
  const action = { operation: "resend_unconfirmed", resend_of: "request-a", confirm_duplicate: true,
    expected_session_incarnation: incarnation, base_revision: 3 };
  assert.deepEqual(normalizeUnconfirmedResendAction(action), action);
  for (const invalid of [{ confirm_duplicate: undefined }, { confirm_duplicate: false }, { confirm_duplicate: "true" }, { resend_of: undefined },
    { base_revision: 0 }, { expected_session_incarnation: "" }, { operation: "retry_refused" }, { text: "extra" }])
    assert.equal(normalizeUnconfirmedResendAction({ ...action, ...invalid }), null, JSON.stringify(invalid));
  for (const other of [normalizeRefusedOutboxAction, normalizeSubmittedOutboxAction, normalizeQueueOutboxAction])
    assert.equal(other(action), null, "no other action accepts it");
});

test("a shell reply has one form, and only when it has a command to run", () => {
  for (const text of ["!echo hello", "! echo hello", "  !echo hello", "\n! echo hello"]) assert.equal(normalizeShellReply(text), "! echo hello");
  assert.equal(normalizeShellReply("!  printf 'a\n b'\necho c\n"), "!  printf 'a\n b'\necho c\n", "the script itself is unchanged");
  for (const text of ["!", "!  ", "!\n", "echo hello", "say !hi", "! bad\u0000text"]) assert.equal(normalizeShellReply(text), null, JSON.stringify(text));
  assert.equal(normalizeShellReply(`!${"x".repeat(SHARED_OUTBOX_MAX_TEXT_BYTES - 1)}`), null, "the added space counts toward the limit");
});
