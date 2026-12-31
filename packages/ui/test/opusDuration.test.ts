import { strict as assert } from "node:assert";
import { test } from "node:test";
import { opusDuration } from "../src/opusDuration.ts";
import { opusFile } from "./support/opus.ts";

test("Ogg Opus uses a 48 kHz clock for mono and stereo and subtracts pre-skip", () => {
  assert.equal(opusDuration(opusFile()), 8);
  assert.equal(opusDuration(opusFile(2, 312)), 8 - 312 / 48000);
});

test("partial streams and non-Opus bytes defer to the media element", () => {
  const bytes = opusFile();
  assert.equal(opusDuration(bytes.subarray(0, -1)), undefined);
  assert.equal(opusDuration(bytes.subarray(0, -227)), 7);
  assert.equal(opusDuration(Buffer.from("another format")), undefined);
  bytes[28] = 0;
  assert.equal(opusDuration(bytes), undefined);
});

test("a final page with no completed packet keeps the preceding granule position", () => {
  const bytes = opusFile();
  bytes.writeBigInt64LE(-1n, bytes.length - 227 + 6);
  assert.equal(opusDuration(bytes), 7);
});
