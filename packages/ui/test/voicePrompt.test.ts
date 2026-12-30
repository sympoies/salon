import { strict as assert } from "node:assert";
import { test } from "node:test";
import { VOICE_PROMPT_TAG, compactPromptPreview, compactVoicePromptNote, plainVoiceOnlyMessage, quoteVoiceTranscript } from "../src/voicePrompt.ts";

const LEGACY_NOTE = "以下文字由語音轉寫，可能有同音字或專有名詞錯誤。請依對話脈絡理解；檔名、路徑、指令、數字或可能修改資料的內容若有歧義，先向我確認。\n\n原始轉寫：\n";

test("voice prompt tag is a language-neutral marker", () => {
  assert.equal(VOICE_PROMPT_TAG, "🎙️ ");
});

test("compactVoicePromptNote shortens the legacy voice note in stored prompts", () => {
  assert.equal(compactVoicePromptNote(`${LEGACY_NOTE}已經 commit 了`), "[語音] 已經 commit 了");
  // Previews may collapse newlines into spaces.
  assert.equal(compactVoicePromptNote(`${LEGACY_NOTE.replace(/\n/g, " ")}已經 commit 了`), "[語音] 已經 commit 了");
});

test("compactVoicePromptNote leaves ordinary prompts unchanged", () => {
  assert.equal(compactVoicePromptNote("以下文字由語音轉寫 is quoted here"), "以下文字由語音轉寫 is quoted here");
  assert.equal(compactVoicePromptNote("[語音] 已經 commit 了"), "[語音] 已經 commit 了");
});

test("quoteVoiceTranscript quotes every line and puts the tag on the first", () => {
  assert.equal(quoteVoiceTranscript("line one\nline two", null), "> 🎙️ line one\n> line two");
  assert.equal(quoteVoiceTranscript("one\n\ntwo", null), "> 🎙️ one\n>\n> two");
});

test("quoteVoiceTranscript carries the response label verbatim", () => {
  assert.equal(quoteVoiceTranscript("hello", "Fast · GPU"), "> 🎙️ (Fast · GPU) hello");
  assert.equal(quoteVoiceTranscript("hello", ""), "> 🎙️ hello");
});

test("compactVoicePromptNote drops quote markers from voice previews", () => {
  assert.equal(compactVoicePromptNote("> [語音] one\n> two"), "[語音] one\ntwo");
  assert.equal(compactVoicePromptNote("typed > [語音·Fast] one > two"), "typed [語音·Fast] one > two");
  assert.equal(compactVoicePromptNote("a > b"), "a > b");
  assert.equal(compactVoicePromptNote("> 🎙️ (Fast) one\n> two"), "🎙️ (Fast) one\ntwo");
  assert.equal(compactVoicePromptNote("typed > 🎙️ one > two"), "typed 🎙️ one > two");
});

test("compactVoicePromptNote keeps typed and literal angle brackets around a voice block", () => {
  assert.equal(compactVoicePromptNote("a > b\n\n> [語音] hello"), "a > b\n\n[語音] hello");
  assert.equal(compactVoicePromptNote("> [語音] x > y\n> z > w\n\nafter > it"), "[語音] x > y\nz > w\n\nafter > it");
  assert.equal(compactVoicePromptNote("a > b > [語音] hello"), "a > b [語音] hello");
  assert.equal(compactVoicePromptNote("a > b\n\n> 🎙️ hello"), "a > b\n\n🎙️ hello");
  assert.equal(compactVoicePromptNote("🎙️ (Fast) plain voice"), "🎙️ (Fast) plain voice");
});

test("plainVoiceOnlyMessage unquotes a message made only of voice blocks", () => {
  assert.equal(plainVoiceOnlyMessage("> 🎙️ one"), "🎙️ one");
  assert.equal(plainVoiceOnlyMessage("> 🎙️ (Fast · GPU) one\n>\n> two"), "🎙️ (Fast · GPU) one\n\ntwo");
  assert.equal(plainVoiceOnlyMessage("> 🎙️ a\n\n> 🎙️ (Fast) b\n> c"), "🎙️ a\n\n🎙️ (Fast) b\nc");
  assert.equal(plainVoiceOnlyMessage("  > 🎙️ one\n> two\n"), "🎙️ one\ntwo");
});

test("plainVoiceOnlyMessage leaves any message with other text quoted", () => {
  for (const text of [
    "typed\n\n> 🎙️ one\n> two",
    "> 🎙️ one\n> two\n\ntyped",
    "> typed quote",
    "> typed quote\n\n> 🎙️ one",
    "🎙️ already plain",
    "> 🎙️ one\ntyped line in the block",
    "plain text",
    "",
  ]) assert.equal(plainVoiceOnlyMessage(text), text);
});

test("compactPromptPreview shortens upload paths and keeps the voice tag and text", () => {
  assert.equal(compactPromptPreview("'/s/sessions/a1/attachments/shot.png' 'it' > [語音·Fast] hello"), "[Image shot.png] 'it' [語音·Fast] hello");
  assert.equal(compactPromptPreview("'/s/sessions/a1/attachments/my '\\''x.txt'\n\n> [語音] hi\n> there"), "[File my 'x.txt]\n\n[語音] hi\nthere");
  assert.equal(compactPromptPreview("'/data/file.txt' and \"plain\""), "'/data/file.txt' and \"plain\"");
});

// The daemon trims a History preview and cuts it to 240 characters that end in "…".
const cutPreview = (text: string) => text.trim().length <= 240 ? text.trim() : `${text.trim().slice(0, 239)}…`;
const paste = (text: string, id = "a1b2") => `<pasted_content id="${id}">\n${text}\n</pasted_content id="${id}">`;

test("a preview cut inside a paste shows the pasted text without the tag", () => {
  const long = "pasted words ".repeat(40);
  const open = '<pasted_content id="a1b2">\n';
  assert.equal(compactPromptPreview(cutPreview(paste(long))), `${long.slice(0, 239 - open.length)}…`);
  const typed = "Please review this:\n";
  assert.equal(compactPromptPreview(cutPreview(typed + paste(long))), `${typed}${long.slice(0, 239 - open.length - typed.length)}…`);
  assert.equal(compactPromptPreview(cutPreview(`${paste("first", "c3d4")}\n${paste(long)}`)).startsWith("first\npasted words"), true);
});

test("a preview cut inside a paste tag shows no part of the tag", () => {
  for (let length = 186; length <= 212; length += 1) {
    const text = "x".repeat(length);
    assert.equal(compactPromptPreview(cutPreview(`${paste(text)}\n`)), `${text}…`, `closing tag after ${length} characters`);
  }
  // From the whole opening tag down to "<pasted_"; a shorter piece could be other text.
  for (let length = 212; length <= 231; length += 1) {
    const typed = "x".repeat(length);
    assert.equal(compactPromptPreview(cutPreview(typed + paste("pasted"))), `${typed}…`, `opening tag after ${length} characters`);
  }
  for (const text of [cutPreview("x".repeat(232) + paste("pasted")), `${"x".repeat(200)}<pasted_items…`]) {
    assert.equal(compactPromptPreview(text), text);
  }
});

test("a paste preview hides a session notice header, cut or complete", () => {
  const header = "<!-- agent-notice:v1 kind=mailbox source=fixture -->";
  assert.equal(compactPromptPreview(cutPreview(paste(`${header}\n\nSynthetic update\n${"detail ".repeat(60)}`))), "Notice: Synthetic update");
  assert.equal(compactPromptPreview(paste(`${header}\n\nSynthetic update`)), "Notice: Synthetic update");
  assert.equal(compactPromptPreview(`${header}\n\nSynthetic update`), "Notice: Synthetic update");
});

test("a paste preview cut before the notice body shows only the notice marker", () => {
  // Valid headers with the longest source and id: a kind of 8 characters puts the cut right before the body.
  const header = (kind: number) => `<!-- agent-notice:v1 kind=${"k".repeat(kind)} source=${"s".repeat(64)} id=${"a".repeat(96)} -->`;
  const cutNotice = (kind: number) => compactPromptPreview(cutPreview(paste(`${header(kind)}\n\n${"body ".repeat(60)}`)));
  for (let kind = 8; kind <= 48; kind += 1) assert.equal(cutNotice(kind), "Notice", `kind of ${kind} characters`);
  assert.equal(cutNotice(7), "Notice: b…");
  // Without the paste tag, a kind of 35 characters puts the cut just before the body.
  for (let kind = 35; kind <= 48; kind += 1) {
    assert.equal(compactPromptPreview(cutPreview(`${header(kind)}\n\nbody`)), "Notice", `unwrapped kind of ${kind} characters`);
  }
  assert.equal(compactPromptPreview(cutPreview(`${header(36)}\r\n\r\nbody`)), "Notice");
  const malformed = `<!-- agent-notice:v1 kind=Mailbox -->\n\n${"body ".repeat(20)}`;
  assert.equal(compactPromptPreview(cutPreview(paste(malformed + "body ".repeat(60)))).startsWith(malformed), true);
});

test("unwrapped previews keep malformed and unknown notice headers and ordinary text", () => {
  for (const text of [
    "<!-- agent-notice:v1 kind=Mailbox source=fixture -->\n\nUpdate",
    "<!-- agent-notice:v2 kind=mailbox source=fixture -->\n\nUpdate",
    "Ordinary prompt\nSecond line",
  ]) assert.equal(compactPromptPreview(text), text);
});

test("a pasted notice is replaced in place and the text around it stays", () => {
  const header = "<!-- agent-notice:v1 kind=mailbox source=fixture -->";
  const notice = paste(`${header}\n\nSynthetic update\nSecond line`);
  assert.equal(compactPromptPreview(`${notice}\nplease check this`), "Notice: Synthetic update\nplease check this");
  assert.equal(compactPromptPreview(`please check\n${notice}\nand this`), "please check\nNotice: Synthetic update\nand this");
  assert.equal(compactPromptPreview(cutPreview(`please check\n${paste(`${header}\n\nSynthetic update\n${"detail ".repeat(60)}`)}`)), "please check\nNotice: Synthetic update");
  // The cut falls at each place from "<!-- agent-" to right before the body.
  for (let length = 158; length <= 201; length += 1) {
    const typed = "x".repeat(length);
    assert.equal(compactPromptPreview(cutPreview(typed + notice)), `${typed}Notice`, `notice after ${length} characters`);
  }
});

test("a pasted malformed notice header stays visible when the preview is cut", () => {
  const header = "<!-- agent-notice:v1 kind=mailbox source=fixture -->";
  for (const text of [`${header} ${"body ".repeat(60)}`, `<!-- agent-notice:v1 kind=Mailbox ${"body ".repeat(60)}`]) {
    assert.equal(compactPromptPreview(cutPreview(paste(text))), `${text.slice(0, 212)}…`);
  }
});

test("previews without a cut paste keep their tags and text", () => {
  for (const text of [
    '<pasted_content id="a1b2">\nRun the build',
    '<pasted_content id="a1b2">\nRun the build\n</pasted_content id="c3d4">',
    // The mobile session list passes text that the edge already marked.
    "Notice: Synthetic update",
    "Notice: Synthetic update…",
    cutPreview("if a <b then ".repeat(40)),
    cutPreview(`${"x".repeat(238)}<${"y".repeat(20)}`),
  ]) assert.equal(compactPromptPreview(text), text);
});

const IMAGE = "'/state/sessions/s-1/attachments/shot.png'";
const FILE = "'/state/sessions/s-1/attachments/my '\\''notes.txt'";

test("uploaded attachment paths are not typed text: attachments plus voice send the voice plain", () => {
  assert.equal(plainVoiceOnlyMessage(`${IMAGE}\n\n> 🎙️ one\n> two`), `${IMAGE}\n\n🎙️ one\ntwo`);
  assert.equal(plainVoiceOnlyMessage(`${IMAGE}\n${FILE}\n\n> 🎙️ (Fast) one`), `${IMAGE}\n${FILE}\n\n🎙️ (Fast) one`);
  assert.equal(plainVoiceOnlyMessage(`> 🎙️ one\n\n${IMAGE}`), `🎙️ one\n\n${IMAGE}`);
  assert.equal(plainVoiceOnlyMessage(`${IMAGE}\n\n> 🎙️ a\n\n> 🎙️ b`), `${IMAGE}\n\n🎙️ a\n\n🎙️ b`);
});

test("typed text, another path or a bare attachment keeps the message as it is", () => {
  for (const text of [
    `typed\n\n${IMAGE}\n\n> 🎙️ one`,
    `${IMAGE}\n\nlook at this\n\n> 🎙️ one`,
    `'/data/other.txt'\n\n> 🎙️ one`,
    `${IMAGE} extra words\n\n> 🎙️ one`,
    `${IMAGE}\n\n> typed quote\n\n> 🎙️ one`,
    IMAGE,
  ]) assert.equal(plainVoiceOnlyMessage(text), text);
});
