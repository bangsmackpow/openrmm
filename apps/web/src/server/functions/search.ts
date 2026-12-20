import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { escapeLikePattern } from "#/lib/command-palette";
import { requireMember } from "#/server/authz";

export interface QuickDeviceHit {
  id: string;
  name: string;
  hostname: string;
  siteName: string | null;
  lanIp: string | null;
  osVersion: string | null;
}

interface QuickDeviceRow {
  id: string;
  name: string;
  hostname: string;
  site_name: string | null;
  lan_ip: string | null;
  os_version: string | null;
}

export const searchDevicesFn = createServerFn({ method: "GET" })
  .validator((data: unknown) =>
    z.object({ query: z.string().trim().min(1).max(120) }).parse(data),
  )
  .handler(async ({ data }): Promise<QuickDeviceHit[]> => {
    const ctx = await requireMember();
    const pattern = `%${escapeLikePattern(data.query.toLowerCase())}%`;
    const rows = await env.DB.prepare(
      `SELECT d.id, d.name, d.hostname, s.name AS site_name, d.lan_ip, d.os_version
         FROM devices d
         LEFT JOIN sites s ON s.id = d.site_id AND s.tenant_id = d.tenant_id
        WHERE d.tenant_id = ?
          AND (
            lower(d.name) LIKE ? ESCAPE '\\'
            OR lower(d.hostname) LIKE ? ESCAPE '\\'
            OR lower(COALESCE(d.lan_ip, '')) LIKE ? ESCAPE '\\'
            OR lower(COALESCE(d.wan_ip, '')) LIKE ? ESCAPE '\\'
            OR lower(COALESCE(s.name, '')) LIKE ? ESCAPE '\\'
            OR lower(COALESCE(d.os_version, '')) LIKE ? ESCAPE '\\'
          )
        ORDER BY d.name COLLATE NOCASE
        LIMIT 20`,
    )
      .bind(ctx.tenant.id, pattern, pattern, pattern, pattern, pattern, pattern)
      .all<QuickDeviceRow>();
    return (rows.results ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      hostname: row.hostname,
      siteName: row.site_name,
      lanIp: row.lan_ip,
      osVersion: row.os_version,
    }));
  });
