/** Keep note locations actionable without publishing the build machine's paths. */
export function formatNoteTypeDiagnostic(text: string, directory: string): string {
  const root = directory.replaceAll('\\', '/').replace(/\/+$/, '') + '/';
  const windows = /^(?:[A-Za-z]:\/|\/\/)/.test(root);
  const displayPath = (path: string) => {
    const local = windows ? path.toLowerCase().startsWith(root.toLowerCase()) : path.startsWith(root);
    if (local) return path.slice(root.length);
    return /^(?:[A-Za-z]:\/|\/)/.test(path) ? '<path>' : path;
  };
  return text.replaceAll('\\', '/')
    // File locations may contain spaces or parentheses; preserve their line/column.
    .replace(/^(.+?)\((\d+),(\d+)\):/, (_match, path, line, column) => displayPath(path) + ':' + line + ':' + column + ':')
    // TypeScript quotes paths embedded in messages, including module type names.
    .replace(/(['"\x60])((?:[A-Za-z]:\/|\/)(?:(?!\1)[^\r\n])*)\1/g,
      (_match, quote, path) => quote + displayPath(path) + quote)
    // Unquoted fallback commands may contain several paths and spaces; omit the
    // whole path-bearing fragment rather than exposing the remaining arguments.
    .replace(/(^|[\s=(])(?:[A-Za-z]:\/|\/)[^\s'"\x60()<>;,][^'"\x60()<>;,\r\n]*/g,
      (_match, prefix) => prefix + '<path>');
}
