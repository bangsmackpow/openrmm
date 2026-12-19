import { compareVersions } from "#/lib/version";

export interface ThirdPartyVersionRange {
  startIncluding?: string;
  startExcluding?: string;
  endIncluding?: string;
  endExcluding?: string;
}

/** Compact version-affected representation stored per advisory. */
export interface ThirdPartyAffectedSpec {
  ranges: ThirdPartyVersionRange[];
  exactVersions: string[];
  anyVersion?: boolean;
}

export interface ThirdPartyProductDefinition {
  key: string;
  label: string;
  vendor: string;
  cpeVendor: string;
  cpeProduct: string;
  /** Catalog app id used for one-click application remediation when present. */
  catalogAppId?: string;
}

export const THIRD_PARTY_PRODUCTS: readonly ThirdPartyProductDefinition[] = [
  {
    key: "app:chrome",
    label: "Google Chrome",
    vendor: "Google",
    cpeVendor: "google",
    cpeProduct: "chrome",
    catalogAppId: "chrome",
  },
  {
    key: "app:firefox-esr",
    label: "Mozilla Firefox ESR",
    vendor: "Mozilla",
    cpeVendor: "mozilla",
    cpeProduct: "firefox_esr",
    catalogAppId: "firefox",
  },
  {
    key: "app:firefox",
    label: "Mozilla Firefox",
    vendor: "Mozilla",
    cpeVendor: "mozilla",
    cpeProduct: "firefox",
  },
  {
    key: "app:powershell7",
    label: "PowerShell 7",
    vendor: "Microsoft",
    cpeVendor: "microsoft",
    cpeProduct: "powershell",
    catalogAppId: "powershell7",
  },
];

export function getThirdPartyProduct(key: string): ThirdPartyProductDefinition | null {
  return THIRD_PARTY_PRODUCTS.find((product) => product.key === key) ?? null;
}

export interface InventoryAppIdentity {
  displayName: string;
  displayVersion?: string | null;
  publisher?: string | null;
  /** True when the app is managed by the software catalog on this device. */
  catalogManaged?: boolean;
}

function cleanVersion(value: string | null | undefined): string {
  return (value ?? "")
    .trim()
    .replace(/^v/i, "")
    .replace(/\s+/g, "");
}

/**
 * Maps a Windows uninstall-inventory application to a supported third-party
 * advisory product. Returns the product and the installed version string.
 * Unsupported apps return null and are shown as not covered rather than guessed.
 */
export function resolveInventoryThirdPartyProduct(
  item: InventoryAppIdentity,
): { product: ThirdPartyProductDefinition; version: string } | null {
  const name = item.displayName.trim();
  const version = cleanVersion(item.displayVersion);
  if (!version) return null;

  if (/^Google Chrome$/i.test(name)) {
    return { product: getThirdPartyProduct("app:chrome")!, version };
  }
  if (/^Microsoft Edge$/i.test(name)) return null;
  if (/^(Microsoft )?PowerShell\s*7\b/i.test(name) || /^PowerShell 7$/i.test(name)) {
    return { product: getThirdPartyProduct("app:powershell7")!, version };
  }
  if (/^Mozilla Firefox/i.test(name)) {
    const esr = /esr/i.test(name) || /esr/i.test(version) || Boolean(item.catalogManaged);
    return {
      product: getThirdPartyProduct(esr ? "app:firefox-esr" : "app:firefox")!,
      version,
    };
  }
  return null;
}

export function isVersionInRange(version: string, range: ThirdPartyVersionRange): boolean {
  if (range.startIncluding && compareVersions(version, range.startIncluding) < 0) return false;
  if (range.startExcluding && compareVersions(version, range.startExcluding) <= 0) return false;
  if (range.endIncluding && compareVersions(version, range.endIncluding) > 0) return false;
  if (range.endExcluding && compareVersions(version, range.endExcluding) >= 0) return false;
  return true;
}

export function isVersionAffectedBySpec(
  installedVersion: string,
  spec: ThirdPartyAffectedSpec,
): boolean {
  const version = cleanVersion(installedVersion);
  if (!version) return false;
  if (spec.anyVersion) return true;
  if ((spec.exactVersions ?? []).some((candidate) => compareVersions(version, candidate) === 0)) {
    return true;
  }
  return (spec.ranges ?? []).some((range) => isVersionInRange(version, range));
}

/**
 * Returns a human-readable fixed-version description for the matching ranges.
 * Picks the highest upper bound among affected ranges; exact-version-only
 * advisories have no fixed version listed and advise updating to the latest release.
 */
export function describeFixedVersionForSpec(spec: ThirdPartyAffectedSpec): string | null {
  let bestExcluding: string | null = null;
  let bestIncluding: string | null = null;
  for (const range of spec.ranges ?? []) {
    if (range.endExcluding) {
      if (!bestExcluding || compareVersions(range.endExcluding, bestExcluding) > 0) {
        bestExcluding = range.endExcluding;
      }
    } else if (range.endIncluding) {
      if (!bestIncluding || compareVersions(range.endIncluding, bestIncluding) > 0) {
        bestIncluding = range.endIncluding;
      }
    }
  }
  if (bestExcluding) return bestExcluding;
  if (bestIncluding) return `> ${bestIncluding}`;
  return null;
}

export function parseAffectedSpec(json: string | null | undefined): ThirdPartyAffectedSpec {
  if (!json) return { ranges: [], exactVersions: [], anyVersion: false };
  try {
    const parsed = JSON.parse(json) as Partial<ThirdPartyAffectedSpec>;
    const ranges = Array.isArray(parsed.ranges)
      ? parsed.ranges.filter((range): range is ThirdPartyVersionRange => Boolean(range) && typeof range === "object")
      : [];
    const exactVersions = Array.isArray(parsed.exactVersions)
      ? parsed.exactVersions.filter((value): value is string => typeof value === "string")
      : [];
    return { ranges, exactVersions, anyVersion: Boolean(parsed.anyVersion) };
  } catch {
    return { ranges: [], exactVersions: [], anyVersion: false };
  }
}

/** Normalizes NVD CVSS severity strings to the console's existing taxonomy. */
export function normalizeNvdSeverity(value: string | null | undefined): string | null {
  const normalized = (value ?? "").trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "critical") return "Critical";
  if (normalized === "high") return "Important";
  if (normalized === "medium" || normalized === "moderate") return "Moderate";
  if (normalized === "low") return "Low";
  return value?.trim() || null;
}
