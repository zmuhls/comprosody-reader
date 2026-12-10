export interface Chunk {
  index: number;
  start: number; // char offset into the document text (inclusive)
  end: number; // exclusive
}

const SPEAKABLE = /[\p{L}\p{N}]/u;

/**
 * Split a document into speakable chunks of at most `max` characters,
 * breaking at paragraph, then sentence, then word boundaries. Offsets are
 * exact, so the browser can map chunk-local word offsets back to the page.
 * Whitespace between chunks is skipped, never spoken, and so is a stretch
 * with no letters or digits at all (a row of asterisks, say), which a voice
 * provider cannot read.
 */
export function chunkText(text: string, max = 1800): Chunk[] {
  const chunks: Chunk[] = [];
  let pos = 0;
  const skipSpace = () => {
    while (pos < text.length && /\s/u.test(text[pos] as string)) pos += 1;
  };
  skipSpace();
  while (pos < text.length) {
    let end = Math.min(pos + max, text.length);
    if (end < text.length) {
      const window = text.slice(pos, end);
      const para = window.lastIndexOf('\n\n');
      const sentence = Math.max(...['. ', '! ', '? ', '.\n', '!\n', '?\n', '." ', '.” '].map((m) => {
        const i = window.lastIndexOf(m);
        return i < 0 ? -1 : i + m.trimEnd().length;
      }));
      const space = window.search(/\s\S*$/u);
      const cut = para > max * 0.4 ? para : sentence > max * 0.4 ? sentence : space > 0 ? space : window.length;
      end = pos + cut;
    }
    let trimmedEnd = end;
    while (trimmedEnd > pos && /\s/u.test(text[trimmedEnd - 1] as string)) trimmedEnd -= 1;
    if (trimmedEnd > pos && SPEAKABLE.test(text.slice(pos, trimmedEnd))) {
      chunks.push({ index: chunks.length, start: pos, end: trimmedEnd });
    }
    pos = end;
    skipSpace();
  }
  return chunks;
}
