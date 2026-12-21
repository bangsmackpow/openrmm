import { isoNow } from "#/server/gateway/shared";
import {
  defaultTenantSettings,
  normalizeAlertEmailTo,
  normalizeAlertMinSeverity,
  MAX_PATCH_DEADLINE_DAYS,
  MAX_VULNERABILITY_SLA_DAYS,
  type TenantSettings,
} from "#/lib/settings";

interface TenantSettingsRow {
  tenant_id: string;
  alert_email_to: string | null;
  alert_min_severity: string;
  notify_security_alerts: number;
  require_two_factor: number;
  require_uninstall_approval: number;
  require_script_approval: number;
  require_terminal_approval: number;
  require_remote_access_approval: number;
  require_file_transfer_approval: number;
  allow_technician_scripts: number;
  allow_technician_terminal: number;
  allow_technician_remote_access: number;
  allow_technician_file_transfer: number;
  allow_technician_software: number;
  allow_technician_patches: number;
  allow_technician_vulnerabilities: number;
  allow_technician_devices: number;
  patch_deadline_days: number;
  vulnerability_sla_days: number;
  updated_by: string | null;
  updated_at: string;
}

function clampDays(value: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < 0) return 0;
  if (rounded > max) return max;
  return rounded;
}

function rowToSettings(row: TenantSettingsRow): TenantSettings {
  const defaults = defaultTenantSettings(row.tenant_id);
  return {
    tenantId: row.tenant_id,
    alertEmailTo: normalizeAlertEmailTo(row.alert_email_to),
    alertMinSeverity: normalizeAlertMinSeverity(row.alert_min_severity),
    notifySecurityAlerts: Boolean(row.notify_security_alerts),
    requireTwoFactor: Boolean(row.require_two_factor),
    requireUninstallApproval: Boolean(row.require_uninstall_approval),
    requireScriptApproval: Boolean(row.require_script_approval),
    requireTerminalApproval: Boolean(row.require_terminal_approval),
    requireRemoteAccessApproval: Boolean(row.require_remote_access_approval),
    requireFileTransferApproval: Boolean(row.require_file_transfer_approval),
    allowTechnicianScripts: Boolean(row.allow_technician_scripts),
    allowTechnicianTerminal: Boolean(row.allow_technician_terminal),
    allowTechnicianRemoteAccess: Boolean(row.allow_technician_remote_access),
    allowTechnicianFileTransfer: Boolean(row.allow_technician_file_transfer),
    allowTechnicianSoftware: Boolean(row.allow_technician_software),
    allowTechnicianPatches: Boolean(row.allow_technician_patches),
    allowTechnicianVulnerabilities: Boolean(row.allow_technician_vulnerabilities),
    allowTechnicianDevices: Boolean(row.allow_technician_devices),
    patchDeadlineDays: clampDays(row.patch_deadline_days, MAX_PATCH_DEADLINE_DAYS, defaults.patchDeadlineDays),
    vulnerabilitySlaDays: clampDays(row.vulnerability_sla_days, MAX_VULNERABILITY_SLA_DAYS, defaults.vulnerabilitySlaDays),
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

/** Loads workspace settings, returning conservative defaults when no row exists. */
export async function loadTenantSettings(env: Env, tenantId: string): Promise<TenantSettings> {
  const row = await env.DB.prepare("SELECT * FROM tenant_settings WHERE tenant_id = ?")
    .bind(tenantId)
    .first<TenantSettingsRow>();
  return row ? rowToSettings(row) : defaultTenantSettings(tenantId);
}

export interface TenantSettingsInput {
  alertEmailTo: string | null;
  alertMinSeverity: string;
  notifySecurityAlerts: boolean;
  requireTwoFactor: boolean;
  requireUninstallApproval: boolean;
  requireScriptApproval: boolean;
  requireTerminalApproval: boolean;
  requireRemoteAccessApproval: boolean;
  requireFileTransferApproval: boolean;
  allowTechnicianScripts: boolean;
  allowTechnicianTerminal: boolean;
  allowTechnicianRemoteAccess: boolean;
  allowTechnicianFileTransfer: boolean;
  allowTechnicianSoftware: boolean;
  allowTechnicianPatches: boolean;
  allowTechnicianVulnerabilities: boolean;
  allowTechnicianDevices: boolean;
  patchDeadlineDays: number;
  vulnerabilitySlaDays: number;
}

export async function saveTenantSettings(
  env: Env,
  tenantId: string,
  input: TenantSettingsInput,
  actorUserId: string,
): Promise<TenantSettings> {
  const now = isoNow();
  const defaults = defaultTenantSettings(tenantId);
  const normalized = {
    alertEmailTo: normalizeAlertEmailTo(input.alertEmailTo),
    alertMinSeverity: normalizeAlertMinSeverity(input.alertMinSeverity),
    notifySecurityAlerts: input.notifySecurityAlerts ? 1 : 0,
    requireTwoFactor: input.requireTwoFactor ? 1 : 0,
    requireUninstallApproval: input.requireUninstallApproval ? 1 : 0,
    requireScriptApproval: input.requireScriptApproval ? 1 : 0,
    requireTerminalApproval: input.requireTerminalApproval ? 1 : 0,
    requireRemoteAccessApproval: input.requireRemoteAccessApproval ? 1 : 0,
    requireFileTransferApproval: input.requireFileTransferApproval ? 1 : 0,
    allowTechnicianScripts: input.allowTechnicianScripts ? 1 : 0,
    allowTechnicianTerminal: input.allowTechnicianTerminal ? 1 : 0,
    allowTechnicianRemoteAccess: input.allowTechnicianRemoteAccess ? 1 : 0,
    allowTechnicianFileTransfer: input.allowTechnicianFileTransfer ? 1 : 0,
    allowTechnicianSoftware: input.allowTechnicianSoftware ? 1 : 0,
    allowTechnicianPatches: input.allowTechnicianPatches ? 1 : 0,
    allowTechnicianVulnerabilities: input.allowTechnicianVulnerabilities ? 1 : 0,
    allowTechnicianDevices: input.allowTechnicianDevices ? 1 : 0,
    patchDeadlineDays: clampDays(input.patchDeadlineDays, MAX_PATCH_DEADLINE_DAYS, defaults.patchDeadlineDays),
    vulnerabilitySlaDays: clampDays(
      input.vulnerabilitySlaDays,
      MAX_VULNERABILITY_SLA_DAYS,
      defaults.vulnerabilitySlaDays,
    ),
  };
  await env.DB.prepare(
    `INSERT INTO tenant_settings
       (tenant_id, alert_email_to, alert_min_severity, notify_security_alerts, require_two_factor,
        require_uninstall_approval, require_script_approval, require_terminal_approval,
        require_remote_access_approval, require_file_transfer_approval, allow_technician_scripts, allow_technician_terminal,
        allow_technician_remote_access, allow_technician_file_transfer, allow_technician_software, allow_technician_patches,
        allow_technician_vulnerabilities, allow_technician_devices, patch_deadline_days,
        vulnerability_sla_days, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id) DO UPDATE SET
       alert_email_to = excluded.alert_email_to,
       alert_min_severity = excluded.alert_min_severity,
       notify_security_alerts = excluded.notify_security_alerts,
       require_two_factor = excluded.require_two_factor,
       require_uninstall_approval = excluded.require_uninstall_approval,
       require_script_approval = excluded.require_script_approval,
       require_terminal_approval = excluded.require_terminal_approval,
       require_remote_access_approval = excluded.require_remote_access_approval,
       require_file_transfer_approval = excluded.require_file_transfer_approval,
       allow_technician_scripts = excluded.allow_technician_scripts,
       allow_technician_terminal = excluded.allow_technician_terminal,
       allow_technician_remote_access = excluded.allow_technician_remote_access,
       allow_technician_file_transfer = excluded.allow_technician_file_transfer,
       allow_technician_software = excluded.allow_technician_software,
       allow_technician_patches = excluded.allow_technician_patches,
       allow_technician_vulnerabilities = excluded.allow_technician_vulnerabilities,
       allow_technician_devices = excluded.allow_technician_devices,
       patch_deadline_days = excluded.patch_deadline_days,
       vulnerability_sla_days = excluded.vulnerability_sla_days,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  )
    .bind(
      tenantId,
      normalized.alertEmailTo,
      normalized.alertMinSeverity,
      normalized.notifySecurityAlerts,
      normalized.requireTwoFactor,
      normalized.requireUninstallApproval,
      normalized.requireScriptApproval,
      normalized.requireTerminalApproval,
      normalized.requireRemoteAccessApproval,
      normalized.requireFileTransferApproval,
      normalized.allowTechnicianScripts,
      normalized.allowTechnicianTerminal,
      normalized.allowTechnicianRemoteAccess,
      normalized.allowTechnicianFileTransfer,
      normalized.allowTechnicianSoftware,
      normalized.allowTechnicianPatches,
      normalized.allowTechnicianVulnerabilities,
      normalized.allowTechnicianDevices,
      normalized.patchDeadlineDays,
      normalized.vulnerabilitySlaDays,
      actorUserId,
      now,
    )
    .run();
  return loadTenantSettings(env, tenantId);
}
