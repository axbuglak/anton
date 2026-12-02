// A pair needs two units, so a smaller limit could never make progress.
const MIN_CHUNK_LENGTH = 2;

/** Splits into pieces of at most `maxLength` code units and never cuts a surrogate pair. Empty text gives []. */
export function splitText(text: string, maxLength: number): string[] {
  if (!Number.isSafeInteger(maxLength) || maxLength < MIN_CHUNK_LENGTH) {
    throw new Error("maxLength must be an integer of at least 2.");
  }
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = chunkEnd(text, start, maxLength);
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

function chunkEnd(text: string, start: number, maxLength: number): number {
  const end = Math.min(start + maxLength, text.length);
  const cutsPair = end < text.length && isHighSurrogate(text, end - 1) && isLowSurrogate(text, end);
  return cutsPair ? end - 1 : end;
}

function isHighSurrogate(text: string, index: number): boolean {
  const unit = text.charCodeAt(index);
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(text: string, index: number): boolean {
  const unit = text.charCodeAt(index);
  return unit >= 0xdc00 && unit <= 0xdfff;
}
