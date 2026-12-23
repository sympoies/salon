import { sanitizeAttachmentName } from "@agent-console/shared/conversation-images";

// The composer sends an uploaded file as its single-quoted host path (see
// shellQuote.ts). The daemon stores uploads at <state>/sessions/<id>/attachments/<name>. The match
// starts at the path itself, so an earlier unpaired apostrophe cannot take the opening quote. The
// size limits bound the work and mirror the edge copy in daemonEnvelope.ts; its stricter ending is
// not mirrored, because there a missed path is cut from the line while here text can follow the
// closing quote directly.
const UPLOAD_NAME = "(?:[^'/\\0]|'\\\\''){1,255}";
const QUOTED_UPLOAD = new RegExp(`'(/(?:${UPLOAD_NAME}/){0,64}?sessions/${UPLOAD_NAME}/attachments/${UPLOAD_NAME})'`, "g");
const UPLOAD_PATH = /^\/(?:[^/\0]+\/)*sessions\/([^/\0]+)\/attachments\/([^/\0]+)$/;
const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp|bmp|avif|heic)$/i;
// Inline code spans keep their text exactly.
const INLINE_CODE_OR_QUOTED = new RegExp(`(\`[^\`\\n]*\`)|${QUOTED_UPLOAD.source}`, "g");
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const INDENTED = /^(?: {4}|\t)/;

/** Apply `edit` to each quoted upload path that is not in fenced, indented or inline code. */
function editOutsideCode(text: string, edit: (quoted: string, whole: string) => string, removeUploadLines = false): string {
  let fence: { readonly char: string; readonly size: number } | undefined;
  let afterBlank = true;
  let inIndented = false;
  return text.split("\n").map((line) => {
    const blank = line.trim() === "";
    const open = FENCE.exec(line)?.[1];
    if (fence) {
      if (open && open[0] === fence.char && open.length >= fence.size && line.trim() === open) fence = undefined;
      return line;
    }
    if (open) {
      fence = { char: open[0]!, size: open.length };
      inIndented = false;
      afterBlank = false;
      return line;
    }
    if (INDENTED.test(line) && (afterBlank || inIndented)) {
      inIndented = true;
      return line;
    }
    if (blank) { afterBlank = true; return line; }
    inIndented = false;
    afterBlank = false;
    let removedLine = false;
    const result = line.replace(INLINE_CODE_OR_QUOTED, (whole: string, code: string | undefined, quoted: string | undefined) => {
      if (code !== undefined || quoted === undefined) return whole;
      const replacement = edit(quoted, whole);
      if (removeUploadLines && replacement === "" && line.trim() === whole) removedLine = true;
      return replacement;
    });
    return removedLine ? null : result;
  }).filter((line): line is string => line !== null).join("\n");
}

/** Browser-local upload display data; the provider prompt still contains only the path. */
export interface OutgoingAttachment {
  readonly path: string;
  readonly original_name?: string;
  readonly bytes?: number;
  readonly preview?: Blob;
}

export function composerAttachmentName(attachment: Pick<OutgoingAttachment, "path" | "original_name">): string {
  return sanitizeAttachmentName(attachment.original_name) ?? sanitizeAttachmentName(attachment.path) ?? "File";
}

export interface UploadedFile {
  readonly path: string;
  readonly label: string;
}

/** The upload a quoted path names; with `owner`, only that session's own directory counts. */
function uploadedFile(quoted: string, owner: string | undefined): UploadedFile | null {
  const path = quoted.replaceAll("'\\''", "'");
  const match = UPLOAD_PATH.exec(path);
  if (!match || path.split("/").includes("..")) return null;
  if (owner !== undefined && match[1] !== owner) return null;
  const name = match[2]!;
  return { path, label: `[${IMAGE_NAME.test(name) ? "Image" : "File"} ${name}]` };
}

/** Replace each quoted upload path in a message with a link the bubble renders as a chip. */
export function linkUploadedFiles(text: string, owner: string | undefined): { readonly text: string; readonly files: readonly UploadedFile[] } {
  const files: UploadedFile[] = [];
  const linked = editOutsideCode(text, (quoted, whole) => {
    const file = uploadedFile(quoted, owner);
    if (!file) return whole;
    files.push(file);
    return `[file](#salon-attachment-${files.length - 1})`;
  });
  return { text: linked, files };
}

/** Extract owned uploads from a draft without rewriting other user text. */
export function extractUploadedFiles(text: string, owner: string): { readonly text: string; readonly files: readonly UploadedFile[] } {
  const files: UploadedFile[] = [];
  const remaining = editOutsideCode(text, (quoted, whole) => {
    const file = uploadedFile(quoted, owner);
    if (!file) return whole;
    files.push(file);
    return "";
  }, true);
  return { text: remaining, files };
}

/** Keep image tokens inline; file cards follow the message's literal text. */
export function separateFileUploads(linked: { readonly text: string; readonly files: readonly UploadedFile[] }): { text: string; files: readonly UploadedFile[] } {
  const files: UploadedFile[] = [];
  const text = linked.text.split("\n").flatMap(line => {
    let removed = false;
    const remaining = line.replace(/\[file\]\(#salon-attachment-(\d+)\)/g, (token, index: string) => {
      const file = linked.files[Number(index)];
      if (!file || file.label.startsWith("[Image ")) return token;
      files.push(file); removed = true; return "";
    });
    return removed && !remaining.trim() ? [] : [remaining];
  }).join("\n");
  return { text, files };
}

/** Keep the reply source intact except for the composer labels of its uploaded files. */
export function outgoingReplyCopyText(text: string, owner: string, attachments: readonly OutgoingAttachment[]): string {
  return editOutsideCode(text, (quoted, whole) => {
    const file = uploadedFile(quoted, owner);
    if (!file) return whole;
    return composerAttachmentName(attachments.find(attachment => attachment.path === file.path) ?? file);
  });
}

/** A prompt preview with each quoted upload path shortened to its chip label. */
export function shortenUploadedFiles(text: string): string {
  return editOutsideCode(text, (quoted, whole) => uploadedFile(quoted, undefined)?.label ?? whole);
}

/** The owner's quoted upload paths in a message, in order. */
export function uploadedFilePaths(text: string, owner: string): readonly string[] {
  return linkUploadedFiles(text, owner).files.map((file) => file.path);
}

const WHOLE_QUOTED = /^'((?:[^']|'\\'')*)'$/;

/** Whether a line is exactly one quoted upload path, as the composer adds for an attached file. */
export function isUploadedPathLine(line: string): boolean {
  const quoted = WHOLE_QUOTED.exec(line.trim())?.[1];
  return quoted !== undefined && uploadedFile(quoted, undefined) !== null;
}

/** The upload paths that a history image selector can represent, in message order; documents never pair with an image. */
export function imageUploadPaths(paths: readonly string[]): readonly string[] {
  return paths.filter(path => IMAGE_NAME.test(path));
}

/** Remove upload image tokens represented by history image selectors. */
export function hideUploadedImages(text: string, owner: string | undefined, count: number): string {
  return editOutsideCode(text, (quoted, whole) => {
    const file = uploadedFile(quoted, owner);
    if (!file || !IMAGE_NAME.test(file.path) || count <= 0) return whole;
    count -= 1;
    return "";
  });
}

/** All quoted non-raster uploads, including literal code, in runtime part order. */
export function historyFilePaths(text: string, owner: string | undefined): readonly string[] {
  const paths: string[] = [];
  // Match nils-cli f2e8f710's quoted_paths and raster exclusions. Its file parts
  // can describe paths that the Markdown renderer intentionally leaves literal.
  for (const match of text.matchAll(/(['"])(\/.*?)\1/gs)) {
    const file = uploadedFile(match[2]!, owner);
    if (file && !/\.(?:png|jpe?g|gif|webp)$/i.test(file.path)) paths.push(file.path);
  }
  return paths;
}
