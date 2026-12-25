import { parseSessionNotice } from "@agent-console/shared";
import { isUploadedPathLine, shortenUploadedFiles } from "./attachmentPaths.ts";
import { stripPasteWrappers } from "./pastedContent.ts";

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

const OPEN_PASTE_TAG = /<pasted_content id="([^"]*)">\n?/;

/**
 * The daemon cuts a History preview to 240 characters that end in "…". Drop the
 * paste tag whose closing tag was lost, and any part of a tag left at the cut.
 */
function stripCutPasteTag(text: string): string {
  if (!text.endsWith("…")) return text;
  const open = OPEN_PASTE_TAG.exec(text);
  if (!open) return text.replace(/<pasted_content[^>]*…$/, "…");
  const pasted = text.slice(open.index + open[0].length, -1);
  const lastLine = pasted.lastIndexOf("\n");
  const closeCut = lastLine >= 0 && `\n</pasted_content id="${open[1]}">`.startsWith(pasted.slice(lastLine));
  return `${text.slice(0, open.index)}${closeCut ? pasted.slice(0, lastLine) : pasted}…`;
}

// A notice whose cut falls in the header or before the body, so the parser cannot read it.
const CUT_NOTICE_HEADER = /^<!-- agent-notice:v1 [^\n]*(?:\r?\n){0,2}…$/;

/** A pasted session notice by its first body line, without the header. */
function pastedNoticePreview(prompt: string): string {
  if (CUT_NOTICE_HEADER.test(prompt)) return "Notice";
  const notice = parseSessionNotice(prompt);
  return notice ? `Notice: ${notice.body.split(/\r?\n/, 1)[0]!}` : prompt;
}

/** A stored prompt as the Session list and History previews show it. */
export function compactPromptPreview(text: string): string {
  const prompt = stripCutPasteTag(stripPasteWrappers(text));
  return shortenUploadedFiles(compactVoicePromptNote(prompt === text ? text : pastedNoticePreview(prompt)));
}
