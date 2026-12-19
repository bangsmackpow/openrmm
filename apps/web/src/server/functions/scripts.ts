import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { MAX_SCRIPT_BYTES, MAX_TIMEOUT_SECONDS, scriptEngineSchema } from "@rmm/protocol";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireMember, requirePermission, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { BUILTIN_SCRIPTS, type BuiltInScriptView } from "#/server/scripts/builtins";
import { openText, sealText } from "#/server/security/data-crypto";

export interface CustomScriptView {
  id: string;
  name: string;
  description: string | null;
  script: string;
  engine: "auto" | "powershell" | "bash";
  timeoutSeconds: number;
  createdAt: string;
  updatedAt: string;
}

interface CustomScriptRow {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  script: string;
  engine: string;
  timeout_seconds: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface ScriptDeviceRow {
  id: string;
  name: string;
  online: boolean;
  os: string;
}

async function toCustomScriptView(row: CustomScriptRow): Promise<CustomScriptView> {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    script: await openText(env, row.script),
    engine: row.engine as CustomScriptView["engine"],
    timeoutSeconds: row.timeout_seconds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface ScriptsPageData {
  devices: Array<{ id: string; name: string; online: boolean; os: string }>;
  builtIns: BuiltInScriptView[];
  customScripts: CustomScriptView[];
  generatedAt: string;
}

export const getScriptsPageFn = createServerFn({ method: "GET" }).handler(async () => {
  const ctx = await requireMember();
  const [deviceRows, onlineIds, customResult] = await Promise.all([
    env.DB.prepare("SELECT id, name, os FROM devices WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
      .bind(ctx.tenant.id)
      .all<{ id: string; name: string; os: string }>(),
    gatewayStub(env).getOnlineDeviceIds(),
    env.DB.prepare("SELECT * FROM custom_scripts WHERE tenant_id = ? ORDER BY name COLLATE NOCASE")
      .bind(ctx.tenant.id)
      .all<CustomScriptRow>(),
  ]);
  const online = new Set(onlineIds);
  const devices = (deviceRows.results ?? []).map(
    (row): ScriptDeviceRow => ({ id: row.id, name: row.name, online: online.has(row.id), os: row.os }),
  );
  return {
    devices,
    builtIns: [...BUILTIN_SCRIPTS],
    customScripts: await Promise.all((customResult.results ?? []).map((row) => toCustomScriptView(row))),
    generatedAt: isoNow(),
  };
});

const saveCustomScriptSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(240).optional(),
  script: z
    .string()
    .min(1)
    .refine((value) => new TextEncoder().encode(value).length <= MAX_SCRIPT_BYTES, {
      message: `Script exceeds ${MAX_SCRIPT_BYTES} bytes`,
    }),
  engine: scriptEngineSchema.default("auto"),
  timeoutSeconds: z.number().int().min(1).max(MAX_TIMEOUT_SECONDS).default(120),
});

export const saveCustomScriptFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => saveCustomScriptSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("scripts");
    const existing = await env.DB.prepare("SELECT id FROM custom_scripts WHERE tenant_id = ? AND name = ?")
      .bind(ctx.tenant.id, data.name)
      .first<{ id: string }>();
    if (existing) throw new Error(`A saved script named “${data.name}” already exists.`);

    const id = `script_${randomUUID()}`;
    const now = isoNow();
    await env.DB.prepare(
      `INSERT INTO custom_scripts
         (id, tenant_id, name, description, script, engine, timeout_seconds, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        ctx.tenant.id,
        data.name,
        data.description?.trim() || null,
        await sealText(env, data.script),
        data.engine,
        data.timeoutSeconds,
        ctx.user.id,
        now,
        now,
      )
      .run();

    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "script.saved",
      targetType: "script",
      targetId: id,
      metadata: { name: data.name, engine: data.engine, timeoutSeconds: data.timeoutSeconds },
    });

    const row = await env.DB.prepare("SELECT * FROM custom_scripts WHERE id = ? AND tenant_id = ?")
      .bind(id, ctx.tenant.id)
      .first<CustomScriptRow>();
    if (!row) throw new Error("Saved script could not be loaded.");
    return { script: await toCustomScriptView(row) };
  });

export const deleteCustomScriptFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ id: z.string().min(1) }).parse(data))
  .handler(async ({ data }) => {
    const ctx = await requirePermission("scripts");
    const row = await env.DB.prepare("SELECT id, name FROM custom_scripts WHERE id = ? AND tenant_id = ?")
      .bind(data.id, ctx.tenant.id)
      .first<{ id: string; name: string }>();
    if (!row) throw new Error("Saved script not found in this workspace.");
    await env.DB.prepare("DELETE FROM custom_scripts WHERE id = ? AND tenant_id = ?")
      .bind(data.id, ctx.tenant.id)
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "script.deleted",
      targetType: "script",
      targetId: row.id,
      metadata: { name: row.name },
    });
    return { deleted: true };
  });
