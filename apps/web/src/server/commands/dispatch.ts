import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import type { JobView, ProtocolJob } from "@rmm/protocol";
import * as schema from "#/db/schema";
import { getDb } from "#/lib/db";
import { writeAudit } from "#/server/authz";
import { isoNow, type JobRow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { decryptJobRow, sealText } from "#/server/security/data-crypto";

export interface CommandDispatchResult {
  delivered: boolean;
  job: JobView;
}

/**
 * Creates, seals, and dispatches one command job. Shared by direct script
 * execution and approval execution so both paths use identical job/audit
 * semantics. The caller must have already verified the device and permission.
 */
export async function dispatchCommandJob(
  ctx: { tenant: { id: string }; user: { id: string } },
  data: {
    deviceId: string;
    scriptName?: string;
    script: string;
    engine: "auto" | "powershell" | "bash";
    timeoutSeconds: number;
  },
  options: { requestedBy?: string; approvalRequestId?: string } = {},
): Promise<CommandDispatchResult> {
  const createdBy = options.requestedBy ?? ctx.user.id;
  const jobId = `job_${randomUUID()}`;
  const createdAt = isoNow();
  const timeoutSeconds = data.timeoutSeconds;
  const protocolJob: ProtocolJob = {
    id: jobId,
    tenantId: ctx.tenant.id,
    deviceId: data.deviceId,
    kind: "command",
    engine: data.engine,
    script: data.script,
    timeoutSeconds,
    createdAt,
  };

  await getDb()
    .insert(schema.jobs)
    .values({
      id: jobId,
      tenantId: ctx.tenant.id,
      deviceId: data.deviceId,
      kind: "command",
      engine: data.engine,
      script: await sealText(env, data.script),
      timeoutSeconds,
      status: "queued",
      createdBy,
      createdAt,
    });

  let delivered = false;
  try {
    delivered = (await gatewayStub(env).dispatchJob(protocolJob)).delivered;
  } catch (error) {
    console.error("dispatchJob failed", error);
  }

  if (delivered) {
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "command.dispatched",
      targetType: "job",
      targetId: jobId,
      metadata: {
        deviceId: data.deviceId,
        engine: data.engine,
        timeoutSeconds,
        ...(data.scriptName ? { scriptName: data.scriptName } : {}),
        ...(options.requestedBy ? { requestedBy: options.requestedBy } : {}),
        ...(options.approvalRequestId ? { approvalRequestId: options.approvalRequestId } : {}),
      },
    });
  } else {
    const completedAt = isoNow();
    await env.DB.prepare(
      "UPDATE jobs SET status = 'delivery_failed', error = ?, completed_at = ? WHERE id = ? AND tenant_id = ? AND status IN ('queued', 'dispatched')",
    )
      .bind("Device is offline - command was not queued.", completedAt, jobId, ctx.tenant.id)
      .run();
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "command.failed_offline",
      targetType: "job",
      targetId: jobId,
      metadata: {
        deviceId: data.deviceId,
        engine: data.engine,
        ...(options.requestedBy ? { requestedBy: options.requestedBy } : {}),
        ...(options.approvalRequestId ? { approvalRequestId: options.approvalRequestId } : {}),
      },
    });
  }

  const jobRow = await env.DB.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ?")
    .bind(jobId, ctx.tenant.id)
    .first<JobRow>();
  const job: JobView = jobRow
    ? await decryptJobRow(env, jobRow)
    : {
        id: jobId,
        tenantId: ctx.tenant.id,
        deviceId: data.deviceId,
        kind: "command",
        engine: data.engine,
        script: data.script,
        status: "queued",
        timeoutSeconds,
        exitCode: null,
        output: null,
        outputTruncated: false,
        error: null,
        engineUsed: null,
        createdBy,
        createdAt,
        dispatchedAt: null,
        ackedAt: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      };

  return { delivered, job };
}
