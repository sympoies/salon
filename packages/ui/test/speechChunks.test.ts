import { strict as assert } from "node:assert";
import { test } from "node:test";
import { CHUNK_CHARS, FIRST_CHUNK_CHARS, splitSpeechText } from "../src/speechChunks.ts";

const squash = (value: string) => value.replace(/\s+/g, "");

test("a long Chinese reply becomes sentence-sized chunks with a short first chunk and no lost text", () => {
  const sentence = "今天的天气很好，我们可以一起去公园散步，然后在湖边喝一杯热茶。";
  const reply = sentence.repeat(20);
  assert.ok(reply.length >= 450);
  const chunks = splitSpeechText(reply);
  assert.ok(chunks.length > 4);
  assert.ok(chunks[0]!.length <= FIRST_CHUNK_CHARS);
  assert.ok(chunks.every(chunk => chunk.length <= CHUNK_CHARS));
  assert.equal(squash(chunks.join("")), squash(reply));
  assert.ok(chunks.every(chunk => /[。！？]$/.test(chunk)), "chunks end on sentence marks");
});

test("English sentences stay whole, an oversized sentence is cut, and blank text yields no chunk", () => {
  const chunks = splitSpeechText("Water the seedlings early. Then check the soil! Is it damp? Keep going.", 40, 40);
  assert.deepEqual(chunks, ["Water the seedlings early.", "Then check the soil! Is it damp?", "Keep going."]);
  const unbroken = "a".repeat(250);
  const cut = splitSpeechText(unbroken, 60, 120);
  assert.deepEqual(cut.map(chunk => chunk.length), [60, 120, 70]);
  assert.equal(cut.join(""), unbroken);
  assert.deepEqual(splitSpeechText(" \n "), []);
});

test("a limit from the provider caps every chunk, including the first", () => {
  const chunks = splitSpeechText("一二三四五六七八九十，一二三四五六七八九十，一二三四五六七八九十。", 12, 12);
  assert.ok(chunks.every(chunk => chunk.length <= 12));
});
