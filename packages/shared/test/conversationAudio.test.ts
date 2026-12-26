import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { normalizeConversationSnapshot } from "../src/resources.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/history-audio-v1.json", import.meta.url), "utf8"));
const id = (ordinal: number | string) => `${"a".repeat(16)}.0.${ordinal}.${"b".repeat(32)}`;
const ref = `agent-session-audio:${"0".repeat(32)}`;
const audioOn = (role: string, audio: unknown) =>
  (normalizeConversationSnapshot({ messages: [{ id: "row", role, text: "Synthetic row", audio }] })?.messages[0] as { audio?: unknown } | undefined)?.audio;

test("the frozen audio descriptors survive on user and assistant rows", () => {
  assert.deepEqual(normalizeConversationSnapshot(fixture), fixture);
});

test("audio descriptors keep only bounded contract fields and never a path", () => {
  const entry = { id: id(0), original_name: "/private/voices/note.ogg", bytes: 5, mime: "audio/ogg" };
  assert.deepEqual(audioOn("user", [{ ...entry, path: "/private/voices/note.ogg", upload_path: "/private", reason: "too-large" }]),
    [{ id: id(0), original_name: "note.ogg", bytes: 5, mime: "audio/ogg" }]);
  for (const bytes of [-1, 1.5, "5", 16 * 1024 * 1024 + 1]) {
    assert.deepEqual(audioOn("user", [{ ...entry, bytes }]), [{ id: id(0), original_name: "note.ogg", mime: "audio/ogg" }], String(bytes));
  }
  assert.deepEqual(audioOn("user", [{ ...entry, bytes: 16 * 1024 * 1024, mime: "video/mp4" }]),
    [{ id: id(0), original_name: "note.ogg", bytes: 16 * 1024 * 1024 }]);
  // Without a valid id or name there is nothing to fetch or show.
  assert.deepEqual(audioOn("user", [entry, null, "x", { ...entry, id: "/private/voices/note.ogg" }, { ...entry, id: id(16) },
    { ...entry, original_name: "" }, { id: id(1) }]), [{ id: id(0), original_name: "note.ogg", bytes: 5, mime: "audio/ogg" }]);
  assert.deepEqual(audioOn("user", Array.from({ length: 17 }, () => entry)), Array.from({ length: 16 }, () => ({ ...entry, original_name: "note.ogg" })));
  assert.equal(audioOn("user", { 0: entry }), undefined);
});

test("only assistant rows carry the exact offered reference, and no other role has audio", () => {
  const entry = { id: id(0), original_name: "tone.m4a" };
  assert.deepEqual(audioOn("assistant", [{ ...entry, ref }]), [{ id: id(0), ref, original_name: "tone.m4a" }]);
  assert.deepEqual(audioOn("user", [{ ...entry, ref }]), [entry]);
  for (const invalid of [undefined, ref.toUpperCase(), `${ref}0`, ref.slice(0, -1), `${ref}\n`, ` ${ref}`, `agent-session-audio:${"A".repeat(32)}`, "/private/tone.m4a"]) {
    assert.equal(audioOn("assistant", [{ ...entry, ref: invalid }]), undefined, String(invalid));
  }
  assert.equal(audioOn("goal", [{ ...entry, ref }]), undefined);
});
