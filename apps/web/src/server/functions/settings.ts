import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireAdmin, requireMember, writeAudit } from "#/server/authz";
import { isoNow } from "#/server/gateway/shared";
import { loadTenantSettings, saveTenantSettings } from "#/server/settings";
import {
  ALERT_MIN_SEVERITIES,
  MAX_PATCH_DEADLINE_DAYS,
  MAX_VULNERABILITY_SLA_DAYS,
  normalizeAlertEmailTo,
  parseAlertRecipientList,
  type TenantSettings,
} from "#/lib/settings";

export interface SettingsPageData {
  settings: TenantSettings;
  canEdit: boolean;
  workerAlertEmailFallbackConfigured: boolean;
  workerAlertEmailFromConfigured: boolean;
  emailBindingConfigured: boolean;
  generatedAt: string;
}

async function loadPage(canEdit: boolean): Promise<SettingsPageData> {
  const ctx = await requireMember();
  const settings = await loadTenantSettings(env, ctx.tenant.id);
  return {
    settings,
    canEdit,
    workerAlertEmailFallbackConfigured: Boolean(env.ALERT_EMAIL_TO?.trim()),
    workerAlertEmailFromConfigured: Boolean(env.ALERT_EMAIL_FROM?.trim() || env.AUTH_EMAIL_FROM?.trim()),
    emailBindingConfigured: Boolean(env.EMAIL),
    generatedAt: isoNow(),
  };
}

export const getSettingsPageFn = createServerFn({ method: "GET" }).handler(async () => {
  // Admins who just enabled enforced 2FA may still load the page to see the
  // policy banner and reach Security; saving still requires an enrolled 2FA.
  const ctx = await requireAdmin({ allowWithoutTwoFactor: true });
  return loadPage(ctx.role === "owner" || ctx.role === "admin");
});

const updateSchema = z.object({
  alertEmailTo: z.string().trim().max(2000).nullable().optional(),
  alertMinSeverity: z.enum(ALERT_MIN_SEVERITIES),
  notifySecurityAlerts: z.boolean(),
  requireTwoFactor: z.boolean(),
  requireUninstallApproval: z.boolean(),
  requireScriptApproval: z.boolean(),
  requireTerminalApproval: z.boolean(),
  requireRemoteAccessApproval: z.boolean(),
  requireFileTransferApproval: z.boolean(),
  allowTechnicianScripts: z.boolean(),
  allowTechnicianTerminal: z.boolean(),
  allowTechnicianRemoteAccess: z.boolean(),
  allowTechnicianFileTransfer: z.boolean(),
  allowTechnicianSoftware: z.boolean(),
  allowTechnicianPatches: z.boolean(),
  allowTechnicianVulnerabilities: z.boolean(),
  allowTechnicianDevices: z.boolean(),
  patchDeadlineDays: z.number().int().min(0).max(MAX_PATCH_DEADLINE_DAYS),
  vulnerabilitySlaDays: z.number().int().min(0).max(MAX_VULNERABILITY_SLA_DAYS),
});

export const updateTenantSettingsFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => updateSchema.parse(data))
  .handler(async ({ data }) => {
    const ctx = await requireAdmin();
    const recipients = parseAlertRecipientList(data.alertEmailTo ?? "");
    if (recipients.length > 20) throw new Error("Enter at most 20 alert email recipients.");
    const previous = await loadTenantSettings(env, ctx.tenant.id);
    const normalizedEmail = normalizeAlertEmailTo(data.alertEmailTo);
    const saved = await saveTenantSettings(
      env,
      ctx.tenant.id,
      {
        alertEmailTo: normalizedEmail,
        alertMinSeverity: data.alertMinSeverity,
        notifySecurityAlerts: data.notifySecurityAlerts,
        requireTwoFactor: data.requireTwoFactor,
        requireUninstallApproval: data.requireUninstallApproval,
        requireScriptApproval: data.requireScriptApproval,
        requireTerminalApproval: data.requireTerminalApproval,
        requireRemoteAccessApproval: data.requireRemoteAccessApproval,
        requireFileTransferApproval: data.requireFileTransferApproval,
        allowTechnicianScripts: data.allowTechnicianScripts,
        allowTechnicianTerminal: data.allowTechnicianTerminal,
        allowTechnicianRemoteAccess: data.allowTechnicianRemoteAccess,
        allowTechnicianFileTransfer: data.allowTechnicianFileTransfer,
        allowTechnicianSoftware: data.allowTechnicianSoftware,
        allowTechnicianPatches: data.allowTechnicianPatches,
        allowTechnicianVulnerabilities: data.allowTechnicianVulnerabilities,
        allowTechnicianDevices: data.allowTechnicianDevices,
        patchDeadlineDays: data.patchDeadlineDays,
        vulnerabilitySlaDays: data.vulnerabilitySlaDays,
      },
      ctx.user.id,
    );
    await writeAudit({
      tenantId: ctx.tenant.id,
      actorUserId: ctx.user.id,
      action: "settings.updated",
      targetType: "tenant_settings",
      targetId: ctx.tenant.id,
      metadata: {
        previous: {
          alertEmailTo: previous.alertEmailTo,
          alertMinSeverity: previous.alertMinSeverity,
          notifySecurityAlerts: previous.notifySecurityAlerts,
          requireTwoFactor: previous.requireTwoFactor,
          requireUninstallApproval: previous.requireUninstallApproval,
          requireScriptApproval: previous.requireScriptApproval,
          requireTerminalApproval: previous.requireTerminalApproval,
          requireRemoteAccessApproval: previous.requireRemoteAccessApproval,
          requireFileTransferApproval: previous.requireFileTransferApproval,
          allowTechnicianScripts: previous.allowTechnicianScripts,
          allowTechnicianTerminal: previous.allowTechnicianTerminal,
          allowTechnicianRemoteAccess: previous.allowTechnicianRemoteAccess,
          allowTechnicianFileTransfer: previous.allowTechnicianFileTransfer,
          allowTechnicianSoftware: previous.allowTechnicianSoftware,
          allowTechnicianPatches: previous.allowTechnicianPatches,
          allowTechnicianVulnerabilities: previous.allowTechnicianVulnerabilities,
          allowTechnicianDevices: previous.allowTechnicianDevices,
          patchDeadlineDays: previous.patchDeadlineDays,
          vulnerabilitySlaDays: previous.vulnerabilitySlaDays,
        },
        current: {
          alertEmailTo: saved.alertEmailTo,
          alertMinSeverity: saved.alertMinSeverity,
          notifySecurityAlerts: saved.notifySecurityAlerts,
          requireTwoFactor: saved.requireTwoFactor,
          requireUninstallApproval: saved.requireUninstallApproval,
          requireScriptApproval: saved.requireScriptApproval,
          requireTerminalApproval: saved.requireTerminalApproval,
          requireRemoteAccessApproval: saved.requireRemoteAccessApproval,
          requireFileTransferApproval: saved.requireFileTransferApproval,
          allowTechnicianScripts: saved.allowTechnicianScripts,
          allowTechnicianTerminal: saved.allowTechnicianTerminal,
          allowTechnicianRemoteAccess: saved.allowTechnicianRemoteAccess,
          allowTechnicianFileTransfer: saved.allowTechnicianFileTransfer,
          allowTechnicianSoftware: saved.allowTechnicianSoftware,
          allowTechnicianPatches: saved.allowTechnicianPatches,
          allowTechnicianVulnerabilities: saved.allowTechnicianVulnerabilities,
          allowTechnicianDevices: saved.allowTechnicianDevices,
          patchDeadlineDays: saved.patchDeadlineDays,
          vulnerabilitySlaDays: saved.vulnerabilitySlaDays,
        },
      },
    });
    return { settings: saved };
  });
