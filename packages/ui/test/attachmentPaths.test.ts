import { strict as assert } from "node:assert";
import { test } from "node:test";
import { extractUploadedFiles, linkUploadedFiles, shortenUploadedFiles, uploadedFilePaths } from "../src/attachmentPaths.ts";

// The composer sends an upload as its single-quoted host path. An earlier unpaired apostrophe in
// the message must not take the opening quote of that path, or the bubble shows the raw path.
const OWN = "/fixture/sessions/s1/attachments";

// The quote after the unpaired `'90s ...` words is the path's own opening quote: it leaves with
// the path, and the earlier apostrophe stays in the user's text.
test("linkUploadedFiles finds an upload after an earlier unpaired apostrophe", () => {
  const result = linkUploadedFiles(`Summarise the '90s report '${OWN}/name.pdf'`, "s1");
  assert.deepEqual(result.files, [{ path: `${OWN}/name.pdf`, label: "[File name.pdf]" }]);
  assert.equal(result.text, `Summarise the '90s report [file](#salon-attachment-0)`);
});

test("an upload after an unpaired apostrophe is found behind non-ASCII letters", () => {
  const text = `L'été '90s '${OWN}/voilà.pdf'`;
  const file = { path: `${OWN}/voilà.pdf`, label: "[File voilà.pdf]" };
  const linked = linkUploadedFiles(text, "s1");
  assert.deepEqual(linked.files, [file]);
  assert.equal(linked.text, `L'été '90s [file](#salon-attachment-0)`);
  assert.equal(extractUploadedFiles(text, "s1").text, `L'été '90s `);
  assert.equal(shortenUploadedFiles(text), `L'été '90s [File voilà.pdf]`);
  assert.deepEqual(uploadedFilePaths(text, "s1"), [`${OWN}/voilà.pdf`]);
});

test("an upload placed right after a letter or a digit is found", () => {
  assert.deepEqual(uploadedFilePaths(`report'${OWN}/name.pdf'`, "s1"), [`${OWN}/name.pdf`]);
  assert.deepEqual(uploadedFilePaths(`page2'${OWN}/name.pdf'`, "s1"), [`${OWN}/name.pdf`]);
});

// Text can continue right after the closing quote. CJK writing systems join words without spaces,
// so a directly following letter must not hide the path; these shapes were found before the fix.
test("an upload directly followed by Chinese text is still found", () => {
  const text = `'${OWN}/name.pdf'請看`;
  const file = { path: `${OWN}/name.pdf`, label: "[File name.pdf]" };
  const linked = linkUploadedFiles(text, "s1");
  assert.deepEqual(linked.files, [file]);
  assert.equal(linked.text, `[file](#salon-attachment-0)請看`);
  assert.equal(extractUploadedFiles(text, "s1").text, `請看`);
  assert.equal(shortenUploadedFiles(text), `[File name.pdf]請看`);
  assert.deepEqual(uploadedFilePaths(text, "s1"), [`${OWN}/name.pdf`]);
});

test("an upload directly followed by an ASCII letter is still found", () => {
  const linked = linkUploadedFiles(`'${OWN}/name.pdf'please`, "s1");
  assert.deepEqual(linked.files, [{ path: `${OWN}/name.pdf`, label: "[File name.pdf]" }]);
  assert.equal(linked.text, `[file](#salon-attachment-0)please`);
});

test("extractUploadedFiles removes an owned upload that follows an earlier unpaired apostrophe", () => {
  const result = extractUploadedFiles(`Summarise the '90s report '${OWN}/name.pdf'`, "s1");
  assert.equal(result.text, `Summarise the '90s report `);
  assert.deepEqual(result.files, [{ path: `${OWN}/name.pdf`, label: "[File name.pdf]" }]);
});

test("shortenUploadedFiles shortens an upload that follows an earlier unpaired apostrophe", () => {
  assert.equal(shortenUploadedFiles(`Summarise the '90s report '${OWN}/notes.txt'`), `Summarise the '90s report [File notes.txt]`);
});

test("uploadedFilePaths lists every owned upload after an earlier unpaired apostrophe, in order", () => {
  const text = `the '90s reports '${OWN}/one.pdf' and '${OWN}/two.png'`;
  assert.deepEqual(uploadedFilePaths(text, "s1"), [`${OWN}/one.pdf`, `${OWN}/two.png`]);
});

test("file names with a space or an escaped apostrophe still work after an earlier unpaired apostrophe", () => {
  const spaced = linkUploadedFiles(`the '90s '${OWN}/my report.pdf'`, "s1");
  assert.deepEqual(spaced.files.map((file) => file.path), [`${OWN}/my report.pdf`]);
  const escaped = linkUploadedFiles(`the '90s '${OWN}/o'\\''brien.pdf'`, "s1");
  assert.deepEqual(escaped.files.map((file) => file.path), [`${OWN}/o'brien.pdf`]);
  assert.deepEqual(escaped.files.map((file) => file.label), ["[File o'brien.pdf]"]);
});

test("quoted text and other quoted paths stay unchanged", () => {
  const text = `She said 'yes' about '/fixture/sessions/s2/attachments/other.pdf' and '/data/file.txt'`;
  const result = linkUploadedFiles(text, "s1");
  assert.deepEqual(result.files, []);
  assert.equal(result.text, text);
});

test("an upload path in fenced, indented or inline code stays literal", () => {
  const text = `the '90s report\n\n\`\`\`\ncat '${OWN}/name.pdf'\n\`\`\`\n\n    run '${OWN}/name.pdf'\n\nsee \`${OWN}/name.pdf'\``;
  const result = linkUploadedFiles(text, "s1");
  assert.deepEqual(result.files, []);
  assert.equal(result.text, text);
});

test("a path with a dot-dot segment is not linked", () => {
  const text = `the '90s '/fixture/sessions/../attachments/x'`;
  assert.deepEqual(linkUploadedFiles(text, "s1").files, []);
  assert.equal(shortenUploadedFiles(text), text);
});
