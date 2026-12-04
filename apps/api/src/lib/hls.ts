/** Rewrite playlist entries and URI attributes used by variants, keys, and init segments. */
export function rewriteHlsUris(playlist: string, rewrite: (uri: string) => string): string {
  return playlist.split(/\r?\n/).map((line) => {
    const entry = line.trim();
    if (!entry) return line;
    if (entry.startsWith('#')) {
      return entry.replace(/\bURI="([^"]+)"/g, (_match, uri: string) => `URI="${rewrite(uri)}"`);
    }
    return rewrite(entry);
  }).join('\n');
}
