import type { ThirdPartyAffectedSpec, ThirdPartyVersionRange } from "#/lib/third-party";
import { normalizeNvdSeverity } from "#/lib/third-party";

export interface NvdCpeMatch {
  vulnerable?: boolean;
  criteria?: string;
  versionStartIncluding?: string;
  versionStartExcluding?: string;
  versionEndIncluding?: string;
  versionEndExcluding?: string;
}

export interface NvdNode {
  operator?: string;
  negate?: boolean;
  cpeMatch?: NvdCpeMatch[];
  children?: NvdNode[];
  nodes?: NvdNode[];
}

export interface NvdConfiguration {
  operator?: string;
  negate?: boolean;
  nodes?: NvdNode[];
  cpeMatch?: NvdCpeMatch[];
}

export interface NvdCveItem {
  id?: string;
  published?: string;
  lastModified?: string;
  descriptions?: Array<{ lang?: string; value?: string }>;
  metrics?: {
    cvssMetricV40?: Array<{ cvssData?: { baseScore?: number; baseSeverity?: string } }>;
    cvssMetricV31?: Array<{ cvssData?: { baseScore?: number; baseSeverity?: string } }>;
    cvssMetricV30?: Array<{ cvssData?: { baseScore?: number; baseSeverity?: string } }>;
    cvssMetricV2?: Array<{ baseSeverity?: string; cvssData?: { baseScore?: number } }>;
  };
  configurations?: NvdConfiguration[];
  references?: Array<{ url?: string }>;
}

export interface ParsedCpe {
  part: string;
  vendor: string;
  product: string;
  version: string;
  update: string;
}

/** Parses the CPE 2.3 formatted string fields needed for product/version matching. */
export function parseCpe23(criteria: string | null | undefined): ParsedCpe | null {
  const text = (criteria ?? "").trim();
  if (!text.toLowerCase().startsWith("cpe:2.3:")) return null;
  const parts = text.split(":");
  if (parts.length < 6) return null;
  return {
    part: parts[2] ?? "",
    vendor: (parts[3] ?? "").toLowerCase(),
    product: (parts[4] ?? "").toLowerCase(),
    version: (parts[5] ?? "").replace(/\\/g, ""),
    update: parts[6] ?? "",
  };
}

function meaningfulVersion(version: string | undefined): string | null {
  const trimmed = (version ?? "").trim();
  if (!trimmed || trimmed === "*" || trimmed === "-") return null;
  return trimmed;
}

function collectMatchesFromNode(
  node: NvdNode,
  cpeVendor: string,
  cpeProduct: string,
  ranges: ThirdPartyVersionRange[],
  exactVersions: Set<string>,
): void {
  for (const match of node.cpeMatch ?? []) {
    if (!match || match.vulnerable === false) continue;
    const cpe = parseCpe23(match.criteria);
    if (!cpe) continue;
    if (cpe.vendor !== cpeVendor.toLowerCase() || cpe.product !== cpeProduct.toLowerCase()) continue;

    const hasBounds = Boolean(
      match.versionStartIncluding ||
        match.versionStartExcluding ||
        match.versionEndIncluding ||
        match.versionEndExcluding,
    );
    if (hasBounds) {
      ranges.push({
        ...(match.versionStartIncluding ? { startIncluding: match.versionStartIncluding } : {}),
        ...(match.versionStartExcluding ? { startExcluding: match.versionStartExcluding } : {}),
        ...(match.versionEndIncluding ? { endIncluding: match.versionEndIncluding } : {}),
        ...(match.versionEndExcluding ? { endExcluding: match.versionEndExcluding } : {}),
      });
      continue;
    }
    const version = meaningfulVersion(cpe.version);
    if (version) {
      exactVersions.add(version);
    }
    // Unversioned CPE matches (version "*"/"-") carry no usable bound. Ignore
    // them rather than flagging every installed version, which creates
    // permanent false-positive findings that can never resolve.
  }
  for (const child of node.children ?? []) {
    collectMatchesFromNode(child, cpeVendor, cpeProduct, ranges, exactVersions);
  }
  for (const child of node.nodes ?? []) {
    collectMatchesFromNode(child, cpeVendor, cpeProduct, ranges, exactVersions);
  }
}

/** Extracts affected version ranges for a product from NVD configuration nodes. */
export function extractAffectedSpec(
  configurations: NvdConfiguration[] | undefined,
  cpeVendor: string,
  cpeProduct: string,
): ThirdPartyAffectedSpec | null {
  const ranges: ThirdPartyVersionRange[] = [];
  const exactVersions = new Set<string>();
  for (const configuration of configurations ?? []) {
    if (configuration.negate) continue;
    for (const node of configuration.nodes ?? []) {
      if (node.negate) continue;
      collectMatchesFromNode(node, cpeVendor, cpeProduct, ranges, exactVersions);
    }
    if (configuration.cpeMatch) {
      collectMatchesFromNode({ cpeMatch: configuration.cpeMatch }, cpeVendor, cpeProduct, ranges, exactVersions);
    }
  }
  if (ranges.length === 0 && exactVersions.size === 0) return null;

  const dedupedRanges = new Map<string, ThirdPartyVersionRange>();
  for (const range of ranges) {
    dedupedRanges.set(JSON.stringify(range), range);
  }
  const sortedExact = [...exactVersions].sort();
  return {
    ranges: [...dedupedRanges.values()],
    exactVersions: sortedExact,
    anyVersion: false,
  };
}

export function nvdDescription(item: NvdCveItem): string {
  const description = item.descriptions?.find((entry) => entry.lang?.toLowerCase() === "en")?.value;
  return (description ?? "").trim();
}

export function nvdSeverity(item: NvdCveItem): { severity: string | null; baseScore: number | null } {
  const metrics = item.metrics;
  const candidates = [
    ...(metrics?.cvssMetricV40 ?? []),
    ...(metrics?.cvssMetricV31 ?? []),
    ...(metrics?.cvssMetricV30 ?? []),
  ];
  for (const candidate of candidates) {
    const severity = normalizeNvdSeverity(candidate.cvssData?.baseSeverity);
    const score = candidate.cvssData?.baseScore;
    if (severity || typeof score === "number") {
      return {
        severity,
        baseScore: typeof score === "number" && Number.isFinite(score) ? score : null,
      };
    }
  }
  const v2 = metrics?.cvssMetricV2?.[0];
  if (v2) {
    return {
      severity: normalizeNvdSeverity(v2.baseSeverity),
      baseScore:
        typeof v2.cvssData?.baseScore === "number" && Number.isFinite(v2.cvssData.baseScore)
          ? v2.cvssData.baseScore
          : null,
    };
  }
  return { severity: null, baseScore: null };
}

export function nvdReferenceUrls(item: NvdCveItem, max = 12): string[] {
  const urls: string[] = [];
  for (const reference of item.references ?? []) {
    const url = reference.url?.trim();
    if (!url) continue;
    if (!/^https?:\/\//i.test(url)) continue;
    if (urls.includes(url)) continue;
    urls.push(url);
    if (urls.length >= max) break;
  }
  return urls;
}

export function nvdTitle(item: NvdCveItem): string {
  const description = nvdDescription(item);
  if (!description) return item.id ?? "Unnamed vulnerability";
  const firstSentence = description.split(/(?<=[.!?])\s/)[0] ?? description;
  return firstSentence.length > 180 ? `${firstSentence.slice(0, 177)}...` : firstSentence;
}

export function normalizeNvdDate(value: string | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}
