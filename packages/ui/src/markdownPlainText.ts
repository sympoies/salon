/**
 * A message's Markdown source as plain text with the markers removed.
 * "copy" keeps code block contents; "speech" replaces each code block with a short spoken placeholder.
 */
export function markdownToPlainText(source: string, mode: "copy" | "speech" = "copy"): string {
  let fence: string | null = null;
  const lines = source.split("\n").map(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (!fence || marker[0] === fence[0] && marker.length >= fence.length)) {
      fence = fence ? null : marker;
      return fence && mode === "speech" ? "Code block." : null;
    }
    if (fence) return mode === "speech" ? null : line;
    return line
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/\s+#+\s*$/, "")
      .replace(/^\s{0,3}>\s?/, "")
      .replace(/^(\s*)[*+-]\s+/, "$1- ")
      .replace(/^\s{0,3}([-*_])(\s*\1){2,}\s*$/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(^|[^\w*])([*_])(?=\S)(.+?)(?<=\S)\2(?![\w*])/g, "$1$3")
      .replace(/~~(.+?)~~/g, "$1")
      .replace(/`+([^`]+)`+/g, "$1");
  });
  return lines.filter((line): line is string => line !== null).join("\n").trim();
}
