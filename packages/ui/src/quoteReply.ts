/**
 * The Quote reply button's excerpt builder (#1248). A quote is plain text: a
 * role and time header over a Markdown blockquote of the answer, appended to
 * the reply draft. The agent identifies the quoted message by its verbatim
 * text, so the excerpt is the whole contract; no row id is sent.
 */

/** An answer is quoted in full within both caps; beyond them it keeps a head and a tail. */
const QUOTE_FULL_MAX_CHARS = 600;
const QUOTE_FULL_MAX_LINES = 12;
const QUOTE_HEAD_CHARS = 400;
const QUOTE_TAIL_CHARS = 150;
/** Head and tail line counts when the character windows cover the message but the line cap binds. */
const QUOTE_OVERLAP_HALF_LINES = Math.floor(QUOTE_FULL_MAX_LINES / 2);

/** One quoted assistant answer: the bubble's text and, when the message has one, its time label. */
export interface ReplyQuote {
  /** The answer text as the message bubble shows it. */
  readonly text: string;
  /** The message's local time label ("HH:MM"), absent without a timestamp. */
  readonly time?: string;
}

/**
 * Tabs become the reply outbox's four spaces and the control characters the
 * outbox refuses go, so a built quote is always sendable. Runs before the
 * caps: stripped characters never push a message over them.
 */
function normalizeQuoteText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "    ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

/**
 * The answer text a quote keeps: all of it within both caps, otherwise the
 * head, an omission line with the dropped count and the tail. A message over
 * the line cap is always cut: when it is short enough that the head and tail
 * character windows already cover it, the head and tail bound by half the line
 * cap each so the omission line still appears.
 */
function quoteExcerpt(text: string): string {
  const chars = [...text];
  if (chars.length <= QUOTE_FULL_MAX_CHARS && text.split("\n").length <= QUOTE_FULL_MAX_LINES) return text;
  const head = chars.slice(0, QUOTE_HEAD_CHARS);
  const tail = chars.slice(Math.max(QUOTE_HEAD_CHARS, chars.length - QUOTE_TAIL_CHARS));
  const omitted = chars.length - head.length - tail.length;
  if (omitted > 0) return `${head.join("")}\n[…${omitted} characters omitted]\n${tail.join("")}`;
  // The character windows cover the message but the line cap binds, so the
  // cut is by line: a half cap of head lines, the omission count, a half cap
  // of tail lines. The answer exceeds the line cap, so lines always remain.
  const lines = text.split("\n");
  const headLines = lines.slice(0, QUOTE_OVERLAP_HALF_LINES).join("\n");
  const tailLines = lines.slice(lines.length - QUOTE_OVERLAP_HALF_LINES).join("\n");
  const lineOmitted = chars.length - [...headLines].length - [...tailLines].length;
  return `${headLines}\n[…${lineOmitted} characters omitted]\n${tailLines}`;
}

/**
 * The quote block a Quote button appends: a `> assistant · HH:MM` header over
 * the quoted excerpt. The trailing blank line closes the block, so a reply
 * typed right after the quote starts its own paragraph instead of joining it.
 */
export function buildQuoteReply(quote: ReplyQuote): string {
  const header = quote.time ? `assistant · ${quote.time}` : "assistant";
  const quoted = (line: string) => (line ? `> ${line}` : ">");
  return [`> ${header}`, ...quoteExcerpt(normalizeQuoteText(quote.text)).split("\n").map(quoted)].join("\n") + "\n\n";
}
