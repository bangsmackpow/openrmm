import {
  extractAffectedSpec,
  nvdDescription,
  nvdReferenceUrls,
  nvdSeverity,
  nvdTitle,
  normalizeNvdDate,
  type NvdCveItem,
} from "#/lib/nvd";
import {
  resolveInventoryThirdPartyProduct,
  THIRD_PARTY_PRODUCTS,
  type ThirdPartyProductDefinition,
} from "#/lib/third-party";
import { isoNow } from "#/server/gateway/shared";
import { runThirdPartyAssessmentGlobal } from "#/server/vulnerabilities/third-party-assess";

const NVD_API_BASE = "https://services.nvd.nist.gov/rest/json/cves/2.0";
const NVD_PAGE_SIZE = 2000;
const NVD_MAX_PAGES = 20;
const NVD_CACHE_MS = 24 * 60 * 60 * 1000;
const NVD_TIMEOUT_MS = 30_000;

export interface ThirdPartySyncProductResult {
  key: string;
  status: "synced" | "cached" | "error" | "skipped";
  totalResults?: number;
  stored?: number;
  pages?: number;
  error?: string;
}

export interface ThirdPartyTickResult {
  checkedAt: string;
  products: ThirdPartySyncProductResult[];
  evaluatedDevices: number;
  findingsWritten: number;
  resolved: number;
  errors: string[];
}

interface NvdPage {
  totalResults?: number;
  vulnerabilities?: Array<{ cve?: NvdCveItem }>;
}

type EnvWithNvd = Env & { NVD_API_KEY?: string };

function nvdApiKey(env: Env): string {
  return ((env as EnvWithNvd).NVD_API_KEY ?? "").trim();
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Sliding-window NVD request limiter: 5 requests / 30 s without key, 50 with key. */
async function waitForNvdRequestSlot(env: Env, requestTimes: number[]): Promise<void> {
  const limit = nvdApiKey(env) ? 50 : 5;
  const windowMs = 30_000;
  for (;;) {
    const now = Date.now();
    while (requestTimes.length > 0 && now - requestTimes[0] >= windowMs) requestTimes.shift();
    if (requestTimes.length < limit) break;
    await sleep(Math.max(50, requestTimes[0] + windowMs - now + 100));
  }
  requestTimes.push(Date.now());
}

function capText(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

async function fetchNvdPage(
  env: Env,
  product: ThirdPartyProductDefinition,
  startIndex: number,
): Promise<NvdPage> {
  const params = new URLSearchParams({
    virtualMatchString: `cpe:2.3:a:${product.cpeVendor}:${product.cpeProduct}`,
    noRejected: "",
    resultsPerPage: String(NVD_PAGE_SIZE),
    startIndex: String(startIndex),
  });
  const url = `${NVD_API_BASE}?${params.toString()}`;
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "openrmm-third-party-sync" };
  const key = nvdApiKey(env);
  if (key) headers.apiKey = key;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NVD_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 240);
      } catch {
        // ignore body read failures
      }
      throw new Error(`NVD returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
    }
    return (await response.json()) as NvdPage;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("NVD request timed out.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

interface StoredAdvisory {
  productKey: string;
  cveNumber: string;
  title: string;
  description: string | null;
  severity: string | null;
  baseScore: number | null;
  publishedAt: string | null;
  modifiedAt: string | null;
  advisoryUrl: string;
  rangesJson: string;
  referencesJson: string;
  syncedAt: string;
}

function collectProductAdvisories(
  product: ThirdPartyProductDefinition,
  pages: NvdPage[],
  syncedAt: string,
): StoredAdvisory[] {
  const byCve = new Map<string, StoredAdvisory>();
  for (const page of pages) {
    for (const wrapper of page.vulnerabilities ?? []) {
      const cve = wrapper.cve;
      if (!cve?.id || !/^CVE-\d{4}-\d{4,}$/i.test(cve.id)) continue;
      const spec = extractAffectedSpec(cve.configurations, product.cpeVendor, product.cpeProduct);
      if (!spec) continue;
      const description = capText(nvdDescription(cve), 4000) || null;
      const severity = nvdSeverity(cve);
      const title = capText(nvdTitle(cve), 240) || cve.id.toUpperCase();
      const cveUpper = cve.id.toUpperCase();
      byCve.set(cveUpper, {
        productKey: product.key,
        cveNumber: cveUpper,
        title,
        description,
        severity: severity.severity,
        baseScore: severity.baseScore,
        publishedAt: normalizeNvdDate(cve.published),
        modifiedAt: normalizeNvdDate(cve.lastModified),
        advisoryUrl: `https://nvd.nist.gov/vuln/detail/${encodeURIComponent(cveUpper)}`,
        rangesJson: JSON.stringify(spec),
        referencesJson: JSON.stringify(nvdReferenceUrls(cve)),
        syncedAt,
      });
    }
  }
  return [...byCve.values()];
}

async function replaceProductAdvisories(env: Env, productKey: string, advisories: StoredAdvisory[]): Promise<void> {
  await env.DB.prepare("DELETE FROM third_party_advisories WHERE product_key = ?").bind(productKey).run();
  const statements: D1PreparedStatement[] = advisories.map((advisory) =>
    env.DB.prepare(
      `INSERT INTO third_party_advisories
         (product_key, cve_number, title, description, severity, base_score, published_at, modified_at,
          advisory_url, ranges_json, references_json, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(product_key, cve_number) DO UPDATE SET
         title = excluded.title,
         description = excluded.description,
         severity = excluded.severity,
         base_score = excluded.base_score,
         published_at = excluded.published_at,
         modified_at = excluded.modified_at,
         advisory_url = excluded.advisory_url,
         ranges_json = excluded.ranges_json,
         references_json = excluded.references_json,
         synced_at = excluded.synced_at`,
    ).bind(
      advisory.productKey,
      advisory.cveNumber,
      advisory.title,
      advisory.description,
      advisory.severity,
      advisory.baseScore,
      advisory.publishedAt,
      advisory.modifiedAt,
      advisory.advisoryUrl,
      advisory.rangesJson,
      advisory.referencesJson,
      advisory.syncedAt,
    ),
  );
  for (let index = 0; index < statements.length; index += 30) {
    await env.DB.batch(statements.slice(index, index + 30));
  }
}

async function upsertSyncState(
  env: Env,
  productKey: string,
  syncedAt: string,
  details: Record<string, unknown>,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO third_party_sync_state (product_key, synced_at, details_json)
     VALUES (?, ?, ?)
     ON CONFLICT(product_key) DO UPDATE SET
       synced_at = excluded.synced_at,
       details_json = excluded.details_json`,
  )
    .bind(productKey, syncedAt, JSON.stringify(details))
    .run();
}

async function loadSyncState(env: Env): Promise<Map<string, { synced_at: string; details_json: string | null }>> {
  const rows = await env.DB.prepare("SELECT product_key, synced_at, details_json FROM third_party_sync_state")
    .all<{ product_key: string; synced_at: string; details_json: string | null }>();
  return new Map((rows.results ?? []).map((row) => [row.product_key, row]));
}

/**
 * Detects which supported third-party products exist in the fleet's installed
 * software inventory so the NVD sync does not spend rate-limited requests on
 * products nobody has installed.
 */
async function detectRelevantProductKeys(env: Env): Promise<Set<string>> {
  const [inventoryRows, deploymentRows] = await Promise.all([
    env.DB.prepare(
      `SELECT DISTINCT display_name, display_version, publisher FROM device_software_inventory LIMIT 50000`,
    ).all<{ display_name: string; display_version: string | null; publisher: string | null }>(),
    env.DB.prepare("SELECT DISTINCT app_id FROM device_software").all<{ app_id: string }>(),
  ]);
  const keys = new Set<string>();
  for (const row of inventoryRows.results ?? []) {
    const resolved = resolveInventoryThirdPartyProduct({
      displayName: row.display_name,
      displayVersion: row.display_version,
      publisher: row.publisher,
    });
    if (!resolved) continue;
    if (resolved.product.key === "app:firefox" || resolved.product.key === "app:firefox-esr") {
      keys.add("app:firefox");
      keys.add("app:firefox-esr");
    } else {
      keys.add(resolved.product.key);
    }
  }
  // Managed Firefox deployments are ESR even when the registry display name omits "ESR".
  const managedApps = new Set((deploymentRows.results ?? []).map((row) => row.app_id));
  if (managedApps.has("firefox")) keys.add("app:firefox-esr");
  return keys;
}

/**
 * Synchronizes NVD advisories for the supported third-party products present
 * in the fleet (24-hour cache unless force is set), replacing only the rows of
 * products that completed a full fetch. Existing rows survive a failed fetch.
 */
/**
 * Marks existing product checkpoints stale so the next background sync / hourly
 * cron refreshes them (used by the admin Sync advisories action).
 */
export async function invalidateThirdPartyAdvisoryCache(env: Env): Promise<void> {
  await env.DB.prepare(
    "UPDATE third_party_sync_state SET synced_at = ?, details_json = NULL",
  )
    .bind("1970-01-01T00:00:00.000Z")
    .run();
}

export async function runThirdPartyTick(
  env: Env,
  options: { force?: boolean; productKeys?: string[]; maxProducts?: number } = {},
): Promise<ThirdPartyTickResult> {
  const checkedAt = isoNow();
  const force = Boolean(options.force);
  const maxProducts =
    typeof options.maxProducts === "number" && options.maxProducts > 0
      ? Math.floor(options.maxProducts)
      : Number.POSITIVE_INFINITY;
  const errors: string[] = [];
  const products: ThirdPartySyncProductResult[] = [];

  const relevant = options.productKeys ? new Set(options.productKeys) : await detectRelevantProductKeys(env);
  const syncState = await loadSyncState(env);
  const definitions = THIRD_PARTY_PRODUCTS.filter((product) => relevant.has(product.key));

  if (definitions.length === 0) {
    return { checkedAt, products, evaluatedDevices: 0, findingsWritten: 0, resolved: 0, errors };
  }

  const requestTimes: number[] = [];
  let processedDueProducts = 0;
  let syncedAny = false;
  for (const product of definitions) {
    if (processedDueProducts >= maxProducts) break;
    const state = syncState.get(product.key);
    if (!force && state) {
      let error: string | null = null;
      let failedAt: string | null = null;
      try {
        const details = state.details_json
          ? (JSON.parse(state.details_json) as { error?: string; failedAt?: string })
          : null;
        error = typeof details?.error === "string" ? details.error : null;
        failedAt = typeof details?.failedAt === "string" ? details.failedAt : null;
      } catch {
        // Ignore malformed state details.
      }
      if (error) {
        const failedMs = Date.parse(failedAt ?? state.synced_at);
        if (!Number.isFinite(failedMs) || Date.now() - failedMs < 60 * 60 * 1000) {
          products.push({ key: product.key, status: "cached" });
          continue;
        }
      } else if (Date.now() - Date.parse(state.synced_at) < NVD_CACHE_MS) {
        products.push({ key: product.key, status: "cached" });
        continue;
      }
    }
    processedDueProducts += 1;
    try {
      const pages: NvdPage[] = [];
      let totalResults = 0;
      let startIndex = 0;
      let fetchedPages = 0;
      let lastPageCount = 0;
      for (let page = 0; page < NVD_MAX_PAGES; page += 1) {
        await waitForNvdRequestSlot(env, requestTimes);
        const payload = await fetchNvdPage(env, product, startIndex);
        pages.push(payload);
        totalResults = Number(payload.totalResults ?? 0);
        lastPageCount = (payload.vulnerabilities ?? []).length;
        startIndex += lastPageCount;
        fetchedPages = page + 1;
        if (startIndex >= totalResults || lastPageCount === 0) break;
      }
      if (startIndex < totalResults && lastPageCount >= NVD_PAGE_SIZE) {
        throw new Error(
          `NVD returned more than ${NVD_MAX_PAGES * NVD_PAGE_SIZE} results for ${product.label}; refusing a partial catalog.`,
        );
      }
      const syncedAt = isoNow();
      const advisories = collectProductAdvisories(product, pages, syncedAt);
      await replaceProductAdvisories(env, product.key, advisories);
      await upsertSyncState(env, product.key, syncedAt, {
        label: product.label,
        totalResults,
        stored: advisories.length,
        pages: fetchedPages,
      });
      syncedAny = true;
      products.push({
        key: product.key,
        status: "synced",
        totalResults,
        stored: advisories.length,
        pages: fetchedPages,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${product.label}: ${message}`);
      products.push({ key: product.key, status: "error", error: message });
      try {
        const existing = syncState.get(product.key);
        await upsertSyncState(env, product.key, existing?.synced_at ?? checkedAt, {
          label: product.label,
          error: message,
          failedAt: checkedAt,
        });
      } catch {
        // Keep the original fetch error as the surfaced failure.
      }
    }
  }

  let assessment = { evaluatedDevices: 0, findingsWritten: 0, resolved: 0 };
  // Reassess only after a catalog actually changed. Cached checks (lazy page
  // loads, hourly cron when everything is fresh) should stay read-only and not
  // rewrite every open finding on each invocation.
  if (syncedAny) {
    try {
      assessment = await runThirdPartyAssessmentGlobal(env);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`assessment: ${message}`);
    }
  }

  return {
    checkedAt,
    products,
    evaluatedDevices: assessment.evaluatedDevices,
    findingsWritten: assessment.findingsWritten,
    resolved: assessment.resolved,
    errors,
  };
}
