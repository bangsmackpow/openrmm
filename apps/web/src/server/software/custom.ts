import { getSoftwareDefinition, SOFTWARE_CATALOG, type SoftwareDefinition, type SoftwareInstallerType } from "#/server/software/catalog";

export interface SoftwarePackageRow {
  id: string;
  tenant_id: string;
  name: string;
  publisher: string | null;
  description: string | null;
  detection_name: string;
  signer_contains: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface SoftwarePackageVersionRow {
  id: string;
  tenant_id: string;
  package_id: string;
  version: string;
  installer_type: string;
  install_args: string;
  sha256: string;
  size_bytes: number;
  original_file_name: string;
  r2_key: string;
  detected_framework: string | null;
  suggested_args: string | null;
  created_by: string | null;
  created_at: string;
}

export function isCustomPackageId(appId: string): boolean {
  return appId.startsWith("pkg_");
}

function normalizeInstallerType(value: string): SoftwareInstallerType {
  return value === "exe" ? "exe" : "msi";
}

export function customPackageToDefinition(
  pkg: SoftwarePackageRow,
  latestVersion: SoftwarePackageVersionRow | null,
): SoftwareDefinition {
  const installerType = latestVersion ? normalizeInstallerType(latestVersion.installer_type) : "msi";
  return {
    id: pkg.id,
    name: pkg.name,
    publisher: pkg.publisher?.trim() || "Custom package",
    channel: `Custom · ${installerType.toUpperCase()}${latestVersion?.detected_framework ? ` · ${latestVersion.detected_framework}` : ""}`,
    description: pkg.description?.trim() || "Tenant-managed installer package published from the Software page.",
    installerType,
    installArgs: latestVersion?.install_args ?? "",
    detectionNameContains: pkg.detection_name,
    ...(pkg.signer_contains ? { signerContains: pkg.signer_contains } : {}),
    custom: true,
  };
}

export async function loadCustomPackageRows(env: Env, tenantId: string): Promise<SoftwarePackageRow[]> {
  const rows = await env.DB.prepare(
    "SELECT * FROM software_packages WHERE tenant_id = ? ORDER BY name COLLATE NOCASE",
  )
    .bind(tenantId)
    .all<SoftwarePackageRow>();
  return rows.results ?? [];
}

export async function loadCustomPackageVersionRows(
  env: Env,
  tenantId: string,
): Promise<SoftwarePackageVersionRow[]> {
  const rows = await env.DB.prepare(
    `SELECT * FROM software_package_versions
      WHERE tenant_id = ?
      ORDER BY package_id, created_at DESC`,
  )
    .bind(tenantId)
    .all<SoftwarePackageVersionRow>();
  return rows.results ?? [];
}

export async function loadTenantSoftwareDefinitions(env: Env, tenantId: string): Promise<SoftwareDefinition[]> {
  const [packages, versions] = await Promise.all([
    loadCustomPackageRows(env, tenantId),
    loadCustomPackageVersionRows(env, tenantId),
  ]);
  const latestByPackage = new Map<string, SoftwarePackageVersionRow>();
  for (const version of versions) {
    if (!latestByPackage.has(version.package_id)) latestByPackage.set(version.package_id, version);
  }
  return [
    ...SOFTWARE_CATALOG,
    ...packages.map((pkg) => customPackageToDefinition(pkg, latestByPackage.get(pkg.id) ?? null)),
  ];
}

export async function resolveSoftwareDefinition(
  env: Env,
  tenantId: string,
  appId: string,
): Promise<SoftwareDefinition | undefined> {
  const builtIn = getSoftwareDefinition(appId);
  if (builtIn) return builtIn;
  if (!isCustomPackageId(appId)) return undefined;
  const pkg = await env.DB.prepare("SELECT * FROM software_packages WHERE id = ? AND tenant_id = ?")
    .bind(appId, tenantId)
    .first<SoftwarePackageRow>();
  if (!pkg) return undefined;
  const version = await env.DB.prepare(
    `SELECT * FROM software_package_versions
      WHERE package_id = ? AND tenant_id = ?
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(appId, tenantId)
    .first<SoftwarePackageVersionRow>();
  return customPackageToDefinition(pkg, version ?? null);
}
