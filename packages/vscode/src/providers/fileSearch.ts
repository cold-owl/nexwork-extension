/**
 * Normalize a user-entered file query into a safe workspace-relative fragment.
 * Both slash styles are accepted so the same query works on Windows and POSIX.
 */
export function normalizeFileSearchQuery(query: string): string {
  const sanitized = query
    .trim()
    .replace(/\\/gu, "/")
    .replace(/[^\p{L}\p{N}._ /-]/gu, "")
    .replace(/\/+/gu, "/");
  return sanitized
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join("/");
}

/**
 * Build a VS Code glob that matches either a file name or a path containing
 * the supplied partial segments. Also returns files inside a matching folder.
 */
export function buildFileSearchGlob(query: string): string | undefined {
  const normalized = normalizeFileSearchQuery(query);
  if (!normalized) return undefined;

  const pathPattern = normalized
    .split("/")
    .map((segment) => "*" + segment + "*")
    .join("/");
  return "**/{" + pathPattern + "," + pathPattern + "/**}";
}
