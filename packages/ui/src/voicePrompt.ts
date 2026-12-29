import { parseSessionNotice } from "@agent-console/shared";
import { isUploadedPathLine, shortenUploadedFiles } from "./attachmentPaths.ts";

/** Language-neutral marker prepended to voice-transcribed prompts so previews keep the transcript visible. */
export const VOICE_PROMPT_TAG = "🎙️ ";

// Stored prompts and previews from earlier releases carry the Chinese tags
// `[語音] ` and `[語音·label] `, and before that a long transcription note.
const LEGACY_VOICE_PROMPT_TAG = "[語音] ";
const LEGACY_VOICE_PROMPT_NOTE = /^以下文字由語音轉寫，[^]*?原始轉寫：\s*/;
// Either generation of tag, as it opens a voice text (the microphone emoji may
// or may not carry its variation selector).
const ANY_VOICE_TAG = "(?:\\[語音[\\]·]|\\u{1F399})";
const QUOTED_VOICE_TAG = new RegExp(`^> ${ANY_VOICE_TAG}`, "u");

export function compactVoicePromptNote(text: string): string {
  return dropVoiceQuoteMarkers(text.replace(LEGACY_VOICE_PROMPT_NOTE, LEGACY_VOICE_PROMPT_TAG));
}

/** A voice transcript as a Markdown blockquote; the tag, with the response label verbatim, opens its first line. */
export function quoteVoiceTranscript(text: string, label: string | null): string {
  const tag = label ? `${VOICE_PROMPT_TAG.trimEnd()} (${label}) ` : VOICE_PROMPT_TAG;
  return `${tag}${text}`.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
}

// Only the markers this app generated come off: the one before the tag and, on
// a multi-line text, the quoted lines that follow it. A collapsed preview cannot
// tell later markers from typed ">", so those stay.
const COLLAPSED_QUOTE_MARKER = new RegExp(`(^|\\s)> (?=${ANY_VOICE_TAG})`, "gu");

function dropVoiceQuoteMarkers(text: string): string {
  if (!new RegExp(`> ${ANY_VOICE_TAG}`, "u").test(text)) return text;
  if (!text.includes("\n")) return text.replace(COLLAPSED_QUOTE_MARKER, "$1");
  let quoted = false;
  return text.split("\n").map((line) => {
    if (QUOTED_VOICE_TAG.test(line)) { quoted = true; return line.slice(2); }
    if (quoted && /^>( |$)/.test(line)) return line.slice(2);
    quoted = false;
    return line;
  }).join("\n");
}

/**
 * A message made only of voice blocks (and attached upload paths, which are not
 * typed text) is sent without the quote markers; any other text beside voice
 * keeps every voice block quoted.
 */
export function plainVoiceOnlyMessage(text: string): string {
  const message = text.trim();
  if (!message) return text;
  const blocks = message.split(/\n{2,}/);
  const isVoice = (block: string) => {
    const lines = block.split("\n");
    return QUOTED_VOICE_TAG.test(lines[0]!) && lines.every((line) => /^>( |$)/.test(line));
  };
  const isAttachment = (block: string) => block.split("\n").every(isUploadedPathLine);
  const voice = blocks.filter(isVoice).length;
  if (voice === 0 || voice + blocks.filter(isAttachment).length !== blocks.length) return text;
  return blocks.map((block) => isVoice(block) ? block.split("\n").map((line) => line.slice(2)).join("\n") : block).join("\n\n");
}

// A complete paste wrapper, or one whose closing tag was lost: the daemon cuts a
// History preview to 240 characters that end in "…".
const PREVIEW_PASTE = /<pasted_content id="([^"]*)">\n?([\s\S]*?)(?:\n?<\/pasted_content id="\1">|…$)/g;
const OPEN_PASTE_TAG = /^<pasted_content id="[^"]*">$/;

/** Whether `part` is the start of a text that `matches`, tried with each ending of `sample`. */
function startsMatch(part: string, sample: string, matches: (text: string) => boolean): boolean {
  return [...sample].some((_, index) => matches(part + sample.slice(index)));
}

/** The pasted text; a session notice shows by its first body line, without the header. */
function pastePreview(wrapper: string, id: string, inner: string): string {
  const closeTag = `\n</pasted_content id="${id}">`;
  const cut = !wrapper.endsWith(closeTag.trimStart());
  const lastLine = inner.lastIndexOf("\n");
  const pasted = cut && lastLine >= 0 && closeTag.startsWith(inner.slice(lastLine)) ? inner.slice(0, lastLine) : inner;
  return noticePreview(cut ? `${pasted}…` : pasted, cut);
}

function noticePreview(shown: string, cut: boolean): string {
  const line = parseSessionNotice(shown)?.body.split(/\r?\n/, 1)[0];
  if (line !== undefined) return line && line !== "…" ? `Notice: ${line}` : "Notice";
  const cutHeader = cut && shown.startsWith("<!-- agent-")
    && startsMatch(shown.slice(0, -1), "<!-- agent-notice:v1 kind=x source=x id=x -->\n\n", (text) => parseSessionNotice(text) !== null);
  return cutHeader ? "Notice" : shown;
}

/** Drop an opening paste tag that is itself cut, from "<pasted_" on; a shorter piece could be other text. */
function dropCutOpenTag(text: string): string {
  const start = text.endsWith("…") ? text.lastIndexOf("<pasted_") : -1;
  return start >= 0 && startsMatch(text.slice(start, -1), '<pasted_content id="x">', (tag) => OPEN_PASTE_TAG.test(tag))
    ? `${text.slice(0, start)}…` : text;
}

/** A stored prompt as the Session list and History previews show it. */
export function compactPromptPreview(text: string): string {
  const preview = text.startsWith("<!-- agent-") ? noticePreview(text, text.endsWith("…")) : text;
  return shortenUploadedFiles(compactVoicePromptNote(dropCutOpenTag(preview.replace(PREVIEW_PASTE, pastePreview))));
}
