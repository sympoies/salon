import { strict as assert } from "node:assert";
import { test } from "node:test";
import { markdownToPlainText } from "../src/markdownPlainText.ts";
import { messageButtonDef, normalizeMessageButtons, visibleMessageButtons } from "../src/messageButtonsPreference.ts";

test("the default shows Copy and Copy as plain text in order and hides Read aloud", () => {
  const preference = normalizeMessageButtons(null);
  assert.deepEqual(preference, {
    enabled: true,
    mode: "on-demand",
    order: ["copy", "copy-plain", "read-aloud"],
    hidden: ["read-aloud"],
  });
  assert.deepEqual(visibleMessageButtons(preference), ["copy", "copy-plain"]);
});

test("a saved choice keeps its order, drops unknown buttons and honors the master toggle", () => {
  const saved = normalizeMessageButtons({ enabled: true, order: ["read-aloud", "gone", "copy"], hidden: ["copy-plain", "gone"] });
  assert.deepEqual(saved, { enabled: true, mode: "on-demand", order: ["read-aloud", "copy", "copy-plain"], hidden: ["copy-plain"] });
  assert.deepEqual(visibleMessageButtons(saved), ["read-aloud", "copy"]);
  assert.deepEqual(visibleMessageButtons({ ...saved, enabled: false }), []);
  assert.deepEqual(normalizeMessageButtons({ hidden: [] }).hidden, []);
});

test("plain text removes Markdown markers and keeps code block contents", () => {
  assert.equal(markdownToPlainText([
    "## Steps", "", "* **Bold** and _soft_ with `code`", "- [Docs](https://example.com/a_b)", "> quoted", "",
    "```sh", "# keep **this**", "```",
  ].join("\n")), [
    "Steps", "", "- Bold and soft with code", "- Docs", "quoted", "", "# keep **this**",
  ].join("\n"));
});

test("speech mode replaces a code block with a spoken placeholder", () => {
  assert.equal(markdownToPlainText("Run this:\n\n```sh\nwater --now\n```\n\nDone **now**.", "speech"),
    "Run this:\n\nCode block.\n\nDone now.");
});

test("a button missing from the saved order is appended at the end, not dropped", () => {
  assert.deepEqual(normalizeMessageButtons({ order: ["copy-plain", "copy"], hidden: [] }).order,
    ["copy-plain", "copy", "read-aloud"]);
});

test("a button is available only when its check passes", () => {
  assert.equal(messageButtonDef("read-aloud").available({ speechAvailable: false }), false);
  assert.equal(messageButtonDef("read-aloud").available({ speechAvailable: true }), true);
  assert.equal(messageButtonDef("copy").available({ speechAvailable: false }), true);
});

test("plain text keeps the text of inline code and links with parentheses", () => {
  assert.equal(markdownToPlainText("Use `__init__` and `src/**/*.ts` with **care**."), "Use __init__ and src/**/*.ts with care.");
  assert.equal(markdownToPlainText("See [the page](https://example.com/a_(b)) now."), "See the page now.");
  assert.equal(markdownToPlainText("Say `[a](b)` and `x`"), "Say [a](b) and x");
  assert.equal(markdownToPlainText("Run `__init__`.", "speech"), "Run __init__.");
});

test("the display mode is Show on demand unless the saved value is explicitly always", () => {
  assert.equal(normalizeMessageButtons({ mode: "always" }).mode, "always");
  assert.equal(normalizeMessageButtons({ mode: "on-demand" }).mode, "on-demand");
  assert.equal(normalizeMessageButtons({ mode: "sometimes" }).mode, "on-demand");
  assert.equal(normalizeMessageButtons({}).mode, "on-demand");
});
