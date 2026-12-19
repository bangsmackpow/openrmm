import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireAdmin } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { openText } from "#/server/security/data-crypto";

const PAGE_SIZE = 50;

export interface AuditEventView {
  id: string;
  actorUserId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: string | null;
  createdAt: string;
}

export interface AuditActorOption {
  id: string;
  name: string | null;
  email: string | null;
}

export interface AuditPageData {
  events: AuditEventView[];
  total: number;
  page: number;
  pageSize: number;
  actions: string[];
  actors: AuditActorOption[];
  generatedAt: string;
}

interface AuditRow {
  id: string;
  actor_user_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata_json: string | null;
  created_at: string;
}

const auditQuerySchema = z.object({
  search: z.string().trim().max(120).optional().or(z.literal("")),
  action: z.string().trim().max(120).optional().or(z.literal("")),
  actorUserId: z.string().trim().max(120).optional().or(z.literal("")),
  page: z.coerce.number().int().min(0).max(100_000).optional(),
});

export const getAuditPageFn = createServerFn({ method: "GET" })
  .validator((data: unknown) => auditQuerySchema.parse(data ?? {}))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const page = data.page ?? 0;
    const search = (data.search ?? "").trim();
    const action = (data.action ?? "").trim();
    const actorUserId = (data.actorUserId ?? "").trim();

    const where = ["a.tenant_id = ?"];
    const binds: Array<string | number> = [ctx.tenant.id];
    if (search) {
      const pattern = `%${search}%`;
      where.push(
        "(a.action LIKE ? OR COALESCE(a.target_type, '') LIKE ? OR COALESCE(a.target_id, '') LIKE ? OR COALESCE(u.name, '') LIKE ? OR COALESCE(u.email, '') LIKE ?)",
      );
      binds.push(pattern, pattern, pattern, pattern, pattern);
    }
    if (action) {
      where.push("a.action = ?");
      binds.push(action);
    }
    if (actorUserId) {
      where.push("a.actor_user_id = ?");
      binds.push(actorUserId);
    }
    const whereSql = where.join(" AND ");

    const [countResult, eventRows, actionRows, actorRows] = await Promise.all([
      env.DB.prepare(
        `SELECT COUNT(*) AS count
           FROM audit_events a
           LEFT JOIN user u ON u.id = a.actor_user_id
          WHERE ${whereSql}`,
      )
        .bind(...binds)
        .first<{ count: number }>(),
      env.DB.prepare(
        `SELECT a.id, a.actor_user_id, u.name AS actor_name, u.email AS actor_email, a.action,
                a.target_type, a.target_id, a.metadata_json, a.created_at
           FROM audit_events a
           LEFT JOIN user u ON u.id = a.actor_user_id
          WHERE ${whereSql}
          ORDER BY a.created_at DESC, a.id DESC
          LIMIT ? OFFSET ?`,
      )
        .bind(...binds, PAGE_SIZE, page * PAGE_SIZE)
        .all<AuditRow>(),
      env.DB.prepare(
        "SELECT DISTINCT action FROM audit_events WHERE tenant_id = ? ORDER BY action COLLATE NOCASE",
      )
        .bind(ctx.tenant.id)
        .all<{ action: string }>(),
      env.DB.prepare(
        `SELECT DISTINCT a.actor_user_id AS id, u.name AS name, u.email AS email
           FROM audit_events a
           LEFT JOIN user u ON u.id = a.actor_user_id
          WHERE a.tenant_id = ? AND a.actor_user_id IS NOT NULL
          ORDER BY COALESCE(u.email, a.actor_user_id) COLLATE NOCASE`,
      )
        .bind(ctx.tenant.id)
        .all<AuditActorOption>(),
    ]);

    const events: AuditEventView[] = await Promise.all(
      (eventRows.results ?? []).map(async (row) => {
        let metadata: string | null = null;
        if (row.metadata_json) {
          const opened = await openText(env, row.metadata_json);
          try {
            metadata = JSON.stringify(JSON.parse(opened) as unknown, null, 2);
          } catch {
            metadata = opened;
          }
        }
        return {
          id: row.id,
          actorUserId: row.actor_user_id,
          actorName: row.actor_name,
          actorEmail: row.actor_email,
          action: row.action,
          targetType: row.target_type,
          targetId: row.target_id,
          metadata,
          createdAt: row.created_at,
        };
      }),
    );

    const total = Number(countResult?.count ?? 0);
    return {
      events,
      total,
      page,
      pageSize: PAGE_SIZE,
      actions: (actionRows.results ?? []).map((row) => row.action),
      actors: (actorRows.results ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        email: row.email,
      })),
      generatedAt: isoNow(),
    } satisfies AuditPageData;
  });
