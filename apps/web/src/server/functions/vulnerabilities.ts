import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { isAdminRole, requireAdmin, requireMember, writeAudit } from "#/server/authz";
import { loadVulnerabilitiesPageData } from "#/server/vulnerabilities/page-data";
import { runVulnerabilityTick } from "#/server/vulnerabilities/assess";

export type {
  DeviceVulnerabilitySummaryView,
  VulnerabilityCatalogStatus,
  VulnerabilityFindingView,
  VulnerabilitiesPageData,
  VulnerabilitiesSummary,
} from "#/lib/vulnerabilities";

const querySchema = z.object({
  search: z.string().trim().max(200).optional().or(z.literal("")),
  severity: z.string().trim().max(40).optional().or(z.literal("")),
  deviceId: z.string().trim().max(120).optional().or(z.literal("")),
  status: z.enum(["open", "resolved", "all"]).default("open"),
  page: z.coerce.number().int().min(0).max(100_000).optional(),
});

function parseQuery(data: unknown) {
  const parsed = querySchema.parse(data ?? {});
  return {
    search: parsed.search ?? "",
    severity: parsed.severity ?? "",
    deviceId: parsed.deviceId ?? "",
    status: parsed.status,
    page: parsed.page ?? 0,
  };
}

async function ensureCatalogInitialized(): Promise<void> {
  try {
    const existing = await env.DB.prepare(
      "SELECT scope FROM vuln_sync_state WHERE scope LIKE 'release:%' LIMIT 1",
    ).first<{ scope: string }>();
    if (existing) return;
    await runVulnerabilityTick(env, { force: false });
  } catch (error) {
    console.warn("vulnerabilities: initial catalog sync failed", error);
  }
}

export const getVulnerabilitiesPageFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => parseQuery(data))
  .handler(async ({ data }) => {
    const ctx = await requireMember();
    await ensureCatalogInitialized();
    return loadVulnerabilitiesPageData(ctx.tenant.id, data, isAdminRole(ctx.role));
  });

export const syncVulnerabilityCatalogFn = createServerFn({ method: "POST" }).handler(async () => {
  const ctx = await requireAdmin();
  const result = await runVulnerabilityTick(env, { force: true });
  await writeAudit({
    tenantId: ctx.tenant.id,
    actorUserId: ctx.user.id,
    action: "vulnerability.catalog_synced",
    targetType: "vulnerability_catalog",
    targetId: result.releaseNumber ?? "unknown",
    metadata: {
      releaseNumber: result.releaseNumber,
      advisoryCount: result.advisoryCount,
      products: result.products,
      errors: result.errors,
      evaluatedDevices: result.evaluatedDevices,
      findingsWritten: result.findingsWritten,
    },
  });
  const page = await loadVulnerabilitiesPageData(
    ctx.tenant.id,
    { search: "", severity: "", deviceId: "", status: "open", page: 0 },
    isAdminRole(ctx.role),
  );
  return { page, result };
});
