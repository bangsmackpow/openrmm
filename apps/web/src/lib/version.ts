function versionSegments(version: string): number[] {
  const core = version.trim().replace(/^v/i, "").split(/[-\s+]/)[0] ?? "";
  return core.split(".").map((part) => {
    const match = /^\d+/.exec(part);
    return match ? Number(match[0]) : 0;
  });
}

/**
 * Numeric version comparison tolerant of vendor suffixes such as "esr" and
 * trailing zero components (7.6.11 == 7.6.11.0). Returns -1, 0, or 1.
 */
export function compareVersions(left: string, right: string): number {
  const a = versionSegments(left);
  const b = versionSegments(right);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}
