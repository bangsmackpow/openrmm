import { classifyOs } from "#/lib/groups";
import type { VulnerabilityKbArticle } from "#/lib/vulnerabilities";
import { isoNow } from "#/server/gateway/shared";

const SUG_BASE = "https://api.msrc.microsoft.com/sug/v2.0/en-US";
const SUG_API_VERSION = "2024-08";
const CATALOG_FRESH_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_PAGES = 20;

const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface ParsedBuild {
  major: number;
  minor: number;
  build: number;
  revision: number | null;
  raw: string;
}

export function parseBuildNumber(value: string | null | undefined): ParsedBuild | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  const match = /(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const build = Number(match[3]);
  const revision = match[4] !== undefined ? Number(match[4]) : null;
  if (![major, minor, build].every(Number.isFinite)) return null;
  if (revision !== null && !Number.isFinite(revision)) return null;
  return { major, minor, build, revision, raw };
}

export function compareBuildNumbers(installed: ParsedBuild, fixed: ParsedBuild): number {
  const left = [installed.major, installed.minor, installed.build, installed.revision ?? 0];
  const right = [fixed.major, fixed.minor, fixed.build, fixed.revision ?? 0];
  for (let index = 0; index < 4; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

export function formatReleaseNumber(date: Date): string {
  return `${date.getUTCFullYear()}-${MONTH_LABELS[date.getUTCMonth()]}`;
}

export function candidateReleaseNumbers(now = new Date()): string[] {
  const values: string[] = [];
  for (let offset = 0; offset < 3; offset += 1) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
    values.push(formatReleaseNumber(date));
  }
  return [...new Set(values)];
}

function archLabel(arch: string): string | null {
  const value = arch.trim().toLowerCase();
  if (value === "amd64" || value === "x64" || value === "x86_64") return "x64-based Systems";
  if (value === "arm64" || value === "aarch64") return "ARM64-based Systems";
  if (value === "386" || value === "x86" || value === "ia32") return "32-bit Systems";
  return null;
}

const WINDOWS_11_VERSIONS: Record<number, string> = {
  22000: "21H2",
  22621: "22H2",
  22631: "23H2",
  26100: "24H2",
  26200: "25H2",
  26300: "26H2",
  28000: "26H1",
};

const WINDOWS_10_VERSIONS: Record<number, string> = {
  19041: "2004",
  19042: "20H2",
  19043: "21H1",
  19044: "21H2",
  19045: "22H2",
  18362: "1903",
  18363: "1909",
  17134: "1803",
  16299: "1709",
  15063: "1703",
};

export interface WindowsProductResolution {
  /** Stable logical catalog key for sync-state scoping. */
  key: string;
  productNames: string[];
  primaryProductName: string;
  family: string;
  versionLabel: string;
  build: ParsedBuild & { revision: number };
}

export interface ProductResolutionResult {
  resolution: WindowsProductResolution | null;
  reason: "ok" | "unsupported" | "missing_build" | "missing_revision";
}

export function resolveWindowsProduct(input: {
  os: string;
  arch: string;
  osVersion: string | null;
  osCaption?: string | null;
  osBuild?: string | null;
}): ProductResolutionResult {
  const os = (input.os ?? "").trim().toLowerCase();
  if (!os.includes("windows")) return { resolution: null, reason: "unsupported" };
  const parsed = parseBuildNumber(input.osBuild) ?? parseBuildNumber(input.osVersion);
  if (!parsed) return { resolution: null, reason: "missing_build" };
  if (parsed.revision === null) return { resolution: null, reason: "missing_revision" };

  const arch = archLabel(input.arch);
  if (!arch) return { resolution: null, reason: "unsupported" };
  const family = classifyOs({
    os: input.os,
    osVersion: `${parsed.major}.${parsed.minor}.${parsed.build}`,
    osCaption: input.osCaption ?? null,
  });
  const build = parsed as ParsedBuild & { revision: number };
  const buildNumber = parsed.build;

  let versionLabel = "";
  let productNames: string[] = [];
  if (family === "windows-11") {
    versionLabel = WINDOWS_11_VERSIONS[buildNumber] ?? "";
    if (!versionLabel) return { resolution: null, reason: "unsupported" };
    productNames = [
      `Windows 11 Version ${versionLabel} for ${arch}`,
      `Windows 11 version ${versionLabel} for ${arch}`,
    ];
  } else if (family === "windows-10") {
    versionLabel = WINDOWS_10_VERSIONS[buildNumber] ?? "";
    if (!versionLabel) return { resolution: null, reason: "unsupported" };
    productNames = [`Windows 10 Version ${versionLabel} for ${arch}`];
  } else if (family === "windows-server-2025") {
    versionLabel = "Server 2025";
    productNames = ["Windows Server 2025"];
  } else if (family === "windows-server-2022") {
    versionLabel = "Server 2022";
    productNames = ["Windows Server 2022"];
  } else if (family === "windows-server-2019") {
    versionLabel = "Server 2019";
    productNames = ["Windows Server 2019"];
  } else {
    return { resolution: null, reason: "unsupported" };
  }

  const uniqueNames = [...new Set(productNames)];
  return {
    resolution: {
      key: uniqueNames[0],
      productNames: uniqueNames,
      primaryProductName: uniqueNames[0],
      family,
      versionLabel,
      build,
    },
    reason: "ok",
  };
}

export function selectPrimaryKbArticle(articles: readonly VulnerabilityKbArticle[]): VulnerabilityKbArticle | null {
  const withFixed = articles.filter((article) => {
    const parsed = parseBuildNumber(article.fixedBuildNumber);
    return parsed !== null && parsed.revision !== null;
  });
  if (withFixed.length === 0) return null;
  const standardSecurity = withFixed.find(
    (article) => /security update/i.test(article.downloadName ?? "") && !/hotpatch/i.test(article.downloadName ?? ""),
  );
  if (standardSecurity) return standardSecurity;
  const nonHotpatch = withFixed.find((article) => !/hotpatch/i.test(article.downloadName ?? ""));
  return nonHotpatch ?? withFixed[0];
}

async function fetchJson(url: string): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "openrmm-vulnerability-sync" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`MSRC Security Update Guide returned HTTP ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPages(url: string): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  let next: string | null = url;
  for (let page = 0; page < MAX_PAGES && next; page += 1) {
    const data = await fetchJson(next);
    const values = data.value;
    if (Array.isArray(values)) {
      for (const entry of values) {
        if (entry && typeof entry === "object") all.push(entry as Record<string, unknown>);
      }
    }
    const rawNext = data["@odata.nextLink"];
    next = typeof rawNext === "string" && rawNext ? rawNext : null;
  }
  return all;
}

function odataString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function stripHtml(value: string | null | undefined): string | null {
  const text = (value ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.slice(0, 4000) : null;
}

interface SyncStateRow {
  scope: string;
  synced_at: string;
  details_json: string | null;
}

interface ReleaseAdvisoryRow {
  cveNumber?: string;
  cveTitle?: string;
  description?: string;
  unformattedDescription?: string;
  severity?: string;
  baseScore?: string | number;
  impact?: string;
  exploited?: string;
  publiclyDisclosed?: string;
  latestRevisionDate?: string;
}

export async function readSyncState(env: Env, scope: string): Promise<SyncStateRow | null> {
  return (
    (await env.DB.prepare("SELECT scope, synced_at, details_json FROM vuln_sync_state WHERE scope = ?")
      .bind(scope)
      .first<SyncStateRow>()) ?? null
  );
}

export async function listSyncStates(env: Env): Promise<SyncStateRow[]> {
  const rows = await env.DB.prepare("SELECT scope, synced_at, details_json FROM vuln_sync_state").all<SyncStateRow>();
  return rows.results ?? [];
}

function isFresh(syncedAt: string, nowMs: number): boolean {
  const parsed = Date.parse(syncedAt);
  return Number.isFinite(parsed) && nowMs - parsed < CATALOG_FRESH_MS;
}

async function syncReleaseAdvisories(
  env: Env,
  release: string,
  force: boolean,
): Promise<{ found: boolean; syncedAt: string; advisoryCount: number }> {
  const scope = `release:${release}`;
  const existing = await readSyncState(env, scope);
  const nowMs = Date.now();
  if (!force && existing && isFresh(existing.synced_at, nowMs)) {
    let advisoryCount = 0;
    try {
      const details = existing.details_json ? (JSON.parse(existing.details_json) as { advisoryCount?: number }) : null;
      advisoryCount = details?.advisoryCount ?? 0;
    } catch {
      advisoryCount = 0;
    }
    return { found: true, syncedAt: existing.synced_at, advisoryCount };
  }

  const filter = `releaseNumber eq ${odataString(release)} and isMariner eq false and customerActionRequired eq true`;
  const url = `${SUG_BASE}/vulnerability?api-version=${SUG_API_VERSION}&$top=500&$filter=${encodeURIComponent(filter)}`;
  const rows = await fetchPages(url);
  if (rows.length === 0) return { found: false, syncedAt: nowIso(), advisoryCount: 0 };

  const now = isoNow();
  const statements: D1PreparedStatement[] = [];
  statements.push(
    env.DB.prepare("DELETE FROM vuln_advisories WHERE release_number = ?").bind(release),
  );
  for (const raw of rows) {
    const row = raw as ReleaseAdvisoryRow;
    const cve = (row.cveNumber ?? "").trim();
    if (!cve) continue;
    const title = (row.cveTitle ?? cve).trim().slice(299);
    const description = stripHtml(row.unformattedDescription ?? row.description);
    const score =
      typeof row.baseScore === "number"
        ? row.baseScore
        : Number.parseFloat(String(row.baseScore ?? ""));
    statements.push(
      env.DB.prepare(
        `INSERT INTO vuln_advisories
           (release_number, cve_number, title, description, severity, base_score, impact, exploited,
            publicly_disclosed, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(release_number, cve_number) DO UPDATE SET
           title = excluded.title,
           description = excluded.description,
           severity = excluded.severity,
           base_score = excluded.base_score,
           impact = excluded.impact,
           exploited = excluded.exploited,
           publicly_disclosed = excluded.publicly_disclosed,
           updated_at = excluded.updated_at`,
      ).bind(
        release,
        cve,
        title,
        description,
        (row.severity ?? "").trim() || null,
        Number.isFinite(score) ? score : null,
        (row.impact ?? "").trim() || null,
        (row.exploited ?? "").trim() || null,
        (row.publiclyDisclosed ?? "").trim() || null,
        row.latestRevisionDate ?? now,
      ),
    );
  }
  // Keeping only the latest release's catalog bounds D1 growth; historical
  // findings keep their own snapshots in device_vulnerabilities.
  statements.push(
    env.DB.prepare("DELETE FROM vuln_affected_products WHERE release_number != ?").bind(release),
    env.DB.prepare("DELETE FROM vuln_advisories WHERE release_number != ?").bind(release),
    env.DB.prepare("DELETE FROM vuln_sync_state WHERE scope LIKE 'release:%' AND scope != ?").bind(scope),
    env.DB.prepare("DELETE FROM vuln_sync_state WHERE scope LIKE 'product:%' AND scope NOT LIKE ?").bind(
      `product:${release}:%`,
    ),
    env.DB.prepare(
      `INSERT INTO vuln_sync_state (scope, synced_at, details_json)
       VALUES (?, ?, ?)
       ON CONFLICT(scope) DO UPDATE SET synced_at = excluded.synced_at, details_json = excluded.details_json`,
    ).bind(scope, now, JSON.stringify({ releaseNumber: release, advisoryCount: rows.length })),
  );
  for (let index = 0; index < statements.length; index += 40) {
    await env.DB.batch(statements.slice(index, index + 40));
  }
  return { found: true, syncedAt: now, advisoryCount: rows.length };
}

function nowIso(): string {
  return isoNow();
}

export interface ProductSyncOutcome {
  key: string;
  status: "fresh" | "synced" | "error";
  count: number;
  actualProductNames: string[];
  syncedAt: string | null;
  error?: string;
}

async function syncProductAffected(
  env: Env,
  release: string,
  resolution: WindowsProductResolution,
  force: boolean,
): Promise<ProductSyncOutcome> {
  const scope = `product:${release}:${resolution.key}`;
  const existing = await readSyncState(env, scope);
  const nowMs = Date.now();
  if (!force && existing && isFresh(existing.synced_at, nowMs)) {
    let details: { actualProductNames?: string[]; count?: number } = {};
    try {
      details = existing.details_json ? (JSON.parse(existing.details_json) as typeof details) : {};
    } catch {
      details = {};
    }
    return {
      key: resolution.key,
      status: "fresh",
      count: details.count ?? 0,
      actualProductNames: details.actualProductNames ?? resolution.productNames,
      syncedAt: existing.synced_at,
    };
  }

  const productClause = resolution.productNames.map((name) => `product eq ${odataString(name)}`).join(" or ");
  const filter = `releaseNumber eq ${odataString(release)} and productFamily eq 'Windows' and (${productClause})`;
  const url = `${SUG_BASE}/affectedProduct?api-version=${SUG_API_VERSION}&$top=500&$filter=${encodeURIComponent(filter)}`;
  try {
    const rows = await fetchPages(url);
    const now = isoNow();
    const actualProductNames = new Set<string>();
    const statements: D1PreparedStatement[] = [
      env.DB.prepare(
        `DELETE FROM vuln_affected_products
          WHERE release_number = ? AND product_name IN (${resolution.productNames.map(() => "?").join(", ")})`,
      ).bind(release, ...resolution.productNames),
    ];
    for (const raw of rows) {
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      const productName = typeof raw.product === "string" ? raw.product.trim() : "";
      const cveNumber = typeof raw.cveNumber === "string" ? raw.cveNumber.trim() : "";
      if (!id || !productName || !cveNumber) continue;
      actualProductNames.add(productName);
      const kbArticles = Array.isArray(raw.kbArticles) ? raw.kbArticles : [];
      statements.push(
        env.DB.prepare(
          `INSERT INTO vuln_affected_products
             (id, release_number, product_name, cve_number, architecture, base_product_version, severity,
              kb_articles_json, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             release_number = excluded.release_number,
             product_name = excluded.product_name,
             cve_number = excluded.cve_number,
             architecture = excluded.architecture,
             base_product_version = excluded.base_product_version,
             severity = excluded.severity,
             kb_articles_json = excluded.kb_articles_json,
             synced_at = excluded.synced_at`,
        ).bind(
          id,
          release,
          productName,
          cveNumber,
          typeof raw.architecture === "string" ? raw.architecture : null,
          typeof raw.baseProductVersion === "string" ? raw.baseProductVersion : null,
          typeof raw.severity === "string" ? raw.severity : null,
          JSON.stringify(kbArticles),
          now,
        ),
      );
    }
    const names = actualProductNames.size > 0 ? [...actualProductNames] : resolution.productNames;
    statements.push(
      env.DB.prepare(
        `INSERT INTO vuln_sync_state (scope, synced_at, details_json)
         VALUES (?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET synced_at = excluded.synced_at, details_json = excluded.details_json`,
      ).bind(scope, now, JSON.stringify({ count: rows.length, actualProductNames: names })),
    );
    for (let index = 0; index < statements.length; index += 40) {
      await env.DB.batch(statements.slice(index, index + 40));
    }
    return {
      key: resolution.key,
      status: "synced",
      count: rows.length,
      actualProductNames: names,
      syncedAt: now,
    };
  } catch (error) {
    return {
      key: resolution.key,
      status: "error",
      count: 0,
      actualProductNames: resolution.productNames,
      syncedAt: existing?.synced_at ?? null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface EnsureCatalogResult {
  releaseNumber: string | null;
  releaseSyncedAt: string | null;
  advisoryCount: number;
  products: ProductSyncOutcome[];
  errors: string[];
}

/**
 * Ensures the Microsoft Security Update Guide catalog (latest release
 * advisories and affected-product fixed builds for the current fleet's Windows
 * products) is synced and fresh. Cached for 24 hours unless force is set.
 */
export async function ensureVulnerabilityCatalog(
  env: Env,
  resolutions: readonly WindowsProductResolution[],
  options: { force?: boolean; release?: string | null } = {},
): Promise<EnsureCatalogResult> {
  const force = Boolean(options.force);
  const nowMs = Date.now();
  const errors: string[] = [];
  const states = await listSyncStates(env);

  let releaseNumber: string | null = null;
  let releaseSyncedAt: string | null = null;
  let advisoryCount = 0;
  let found = false;

  if (!force) {
    const cached = states
      .filter((row) => row.scope.startsWith("release:"))
      .sort((left, right) => right.synced_at.localeCompare(left.synced_at))[0];
    if (cached && isFresh(cached.synced_at, nowMs)) {
      releaseNumber = cached.scope.slice("release:".length);
      releaseSyncedAt = cached.synced_at;
      try {
        const details = cached.details_json ? (JSON.parse(cached.details_json) as { advisoryCount?: number }) : null;
        advisoryCount = details?.advisoryCount ?? 0;
      } catch {
        advisoryCount = 0;
      }
      found = true;
    }
  }

  if (!found && options.release) {
    const outcome = await syncReleaseAdvisories(env, options.release, force);
    if (outcome.found) {
      releaseNumber = options.release;
      releaseSyncedAt = outcome.syncedAt;
      advisoryCount = outcome.advisoryCount;
      found = true;
    }
  }

  if (!found) {
    for (const candidate of candidateReleaseNumbers()) {
      try {
        const outcome = await syncReleaseAdvisories(env, candidate, force);
        if (!outcome.found) continue;
        releaseNumber = candidate;
        releaseSyncedAt = outcome.syncedAt;
        advisoryCount = outcome.advisoryCount;
        found = true;
        break;
      } catch (error) {
        errors.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (!releaseNumber) {
    return {
      releaseNumber: null,
      releaseSyncedAt: null,
      advisoryCount: 0,
      products: [],
      errors: errors.length > 0 ? errors : ["No Microsoft Security Update Guide release data was available."],
    };
  }

  const uniqueResolutions = new Map<string, WindowsProductResolution>();
  for (const resolution of resolutions) {
    if (!uniqueResolutions.has(resolution.key)) uniqueResolutions.set(resolution.key, resolution);
  }
  const products: ProductSyncOutcome[] = [];
  for (const resolution of uniqueResolutions.values()) {
    const outcome = await syncProductAffected(env, releaseNumber, resolution, force);
    if (outcome.status === "error") {
      errors.push(`${resolution.key}: ${outcome.error ?? "sync failed"}`);
    }
    products.push(outcome);
  }

  return {
    releaseNumber,
    releaseSyncedAt,
    advisoryCount,
    products,
    errors,
  };
}
