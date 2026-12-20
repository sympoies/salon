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
 * The answer text a quote keeps: all of it within the caps, otherwise the head,
 * an omission line with the dropped count and the tail. When the caps force a
 * cut but head and tail already cover the whole message (a short message over
 * the line cap), nothing is dropped and no omission line appears.
 */
function quoteExcerpt(text: string): string {
  const chars = [...text];
  if (chars.length <= QUOTE_FULL_MAX_CHARS && text.split("\n").length <= QUOTE_FULL_MAX_LINES) return text;
  const head = chars.slice(0, QUOTE_HEAD_CHARS);
  const tail = chars.slice(Math.max(QUOTE_HEAD_CHARS, chars.length - QUOTE_TAIL_CHARS));
  const omitted = chars.length - head.length - tail.length;
  const headText = head.join("");
  const tailText = tail.join("");
  return omitted > 0 ? `${headText}\n[…${omitted} characters omitted]\n${tailText}` : headText + tailText;
}

/** The quote block a Quote button appends: a `> assistant · HH:MM` header over the quoted excerpt. */
export function buildQuoteReply(quote: ReplyQuote): string {
  const header = quote.time ? `assistant · ${quote.time}` : "assistant";
  const quoted = (line: string) => (line ? `> ${line}` : ">");
  return [`> ${header}`, ...quoteExcerpt(normalizeQuoteText(quote.text)).split("\n").map(quoted)].join("\n");
}
