/** Counts are characters of the ESCAPED payload, the same unit as the cap and `resultChars`. */
export function truncationMarker(shown: number, total: number): string {
  return `\n[truncated: ${String(shown)} of ${String(total)} characters shown]`;
}
