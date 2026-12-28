import path from "node:path";

/**
 * Merge user-approved executable roots with Nexwork's platform defaults.
 * Only absolute directory paths are accepted. VS Code declares this setting
 * machine-scoped so a workspace cannot grant itself executable trust.
 */
export function mergeTrustedExecutableRoots(
  defaultRoots: readonly string[],
  configuredRoots: unknown
): string[] {
  const configured = Array.isArray(configuredRoots)
    ? configuredRoots.filter((value): value is string =>
      typeof value === "string" &&
      value.trim().length > 0 &&
      !value.includes("\0") &&
      path.isAbsolute(value)
    )
    : [];
  const candidates = [...defaultRoots, ...configured];
  const roots: string[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.includes("\0") || !path.isAbsolute(candidate)) {
      continue;
    }
    const normalized = path.resolve(candidate);
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(normalized);
    }
  }
  return roots;
}
