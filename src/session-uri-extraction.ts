/** Extract and normalize URI keys from original message text. */
export function extractSessionUris(text: string): string[] {
  // Try a scheme only once per eligible run, rather than at every letter of a
  // long URI-free token. The capture preserves the original first-letter start.
  const matches = Array.from(text.matchAll(/(?<![a-zA-Z0-9+.-])[0-9+.-]*([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s<>"'`]+)/g), match => match[1]!);
  return matches.map(value => {
    let uri = value;
    while (uri) {
      const last = uri.at(-1)!;
      if (/[.,;:!?'\"]/.test(last)) { uri = uri.slice(0, -1); continue; }
      const opening: Record<string, string> = { ')': '(', ']': '[', '}': '{', '>': '<' };
      const open = opening[last];
      if (open && [...uri].filter(c => c === last).length > [...uri].filter(c => c === open).length) {
        uri = uri.slice(0, -1); continue;
      }
      break;
    }
    return uri.split('#', 1)[0]!.toLowerCase();
  }).filter(Boolean);
}
