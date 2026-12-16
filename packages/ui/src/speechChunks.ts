/** The first chunk is short so audio starts early; later chunks stay well under the edge's 30 s audio limit. */
export const FIRST_CHUNK_CHARS = 60;
export const CHUNK_CHARS = 120;

const SENTENCE_END = /(?<=[\u3002\uff01\uff1f!?\uff1b;])|(?<=[.\u2026](?=\s))|(?<=\n)/;
const CLAUSE_END = /(?<=[\uff0c\u3001,\uff1a:])/;

/**
 * Split spoken text into sentence-sized chunks: the first within `first` characters, the rest within `rest`.
 * A sentence longer than the limit is split at clause marks, then by length. Nothing is dropped except blank space.
 */
export function splitSpeechText(text: string, first = FIRST_CHUNK_CHARS, rest = CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let current = "";
  const limit = () => (chunks.length ? rest : first);
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };
  const add = (piece: string) => {
    if (current && current.length + piece.length > limit()) flush();
    current += piece;
  };
  for (const sentence of text.split(SENTENCE_END)) {
    if (!sentence.trim()) continue;
    if (sentence.length <= limit()) {
      add(sentence);
      continue;
    }
    for (const clause of sentence.split(CLAUSE_END)) {
      if (clause.length <= limit()) add(clause);
      else {
        flush();
        const letters = Array.from(clause);
        for (let start = 0; start < letters.length;) {
          const size = limit();
          current = letters.slice(start, start + size).join("");
          start += size;
          flush();
        }
      }
    }
  }
  flush();
  return chunks;
}
