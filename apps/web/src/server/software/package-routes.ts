import { randomUUID } from "node:crypto";
import { getAuth } from "#/lib/auth";
import { isAdminRole } from "#/lib/access";
import { compareVersions } from "#/lib/version";
import { createInstallerScanner, type InstallerDetection } from "#/lib/installer-detect";
import { bytesToHex, verifySoftwareDownloadToken } from "#/server/gateway/crypto";
import { isoNow } from "#/server/gateway/shared";
import { gatewayStub } from "#/server/gateway/stub";
import { writeAudit } from "#/server/authz";
import { loadTenantSettings } from "#/server/settings";

export const MAX_PACKAGE_BYTES = 100 * 1024 * 1024;

class RouteError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function routeError(error: unknown): Response {
  if (error instanceof RouteError) return json({ error: error.message }, error.status);
  console.error("software package route failed", error);
  return json({ error: "Software package request failed." }, 500);
}

async function requirePackageAdmin(request: Request, env: Env) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session?.user) throw new RouteError(401, "Sign in to manage software packages.");
  const activeId = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId ?? null;
  const memberships = await env.DB.prepare(
    `SELECT m.organization_id, m.role
       FROM member m
       JOIN organization o ON o.id = m.organization_id
      WHERE m.user_id = ?
      ORDER BY o.name COLLATE NOCASE`,
  )
    .bind(session.user.id)
    .all<{ organization_id: string; role: string }>();
  const active =
    (activeId ? memberships.results?.find((row) => row.organization_id === activeId) : null) ??
    memberships.results?.[0];
  if (!active) throw new RouteError(403, "No workspace is available for this account.");
  if (!isAdminRole(active.role)) {
    throw new RouteError(403, "Only workspace Owners or Admins can manage software packages.");
  }
  const settings = await loadTenantSettings(env, active.organization_id);
  if (settings.requireTwoFactor) {
    const factor = await env.DB.prepare("SELECT two_factor_enabled FROM user WHERE id = ?")
      .bind(session.user.id)
      .first<{ two_factor_enabled: number | boolean | null }>();
    if (!factor?.two_factor_enabled) {
      throw new RouteError(
        403,
        "Two-factor authentication is required by this workspace. Enable it on the Security page before uploading packages.",
      );
    }
  }
  return { userId: session.user.id, tenantId: active.organization_id, role: active.role };
}

function cleanText(params: URLSearchParams, key: string, min: number, max: number): string {
  const value = (params.get(key) ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (value.length < min) throw new RouteError(400, `${key} is required (${min}-${max} characters).`);
  if (value.length > max) throw new RouteError(400, `${key} must be at most ${max} characters.`);
  return value;
}

function optionalText(params: URLSearchParams, key: string, max: number): string | null {
  const value = (params.get(key) ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!value) return null;
  if (value.length > max) throw new RouteError(400, `${key} must be at most ${max} characters.`);
  return value;
}

function cleanVersion(value: string): string {
  const version = value.trim();
  if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,59}$/.test(version)) {
    throw new RouteError(400, "Version must start with a letter or number and contain only letters, numbers, dots, underscores, plus, or hyphens.");
  }
  return version;
}

function cleanFileName(value: string): string {
  const cleaned = (value.split(/[\\/]/).pop() ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 200);
  return cleaned || "installer.bin";
}

function validateInstallArgs(value: string): string {
  if (/[\r\n\u0000]/.test(value)) throw new RouteError(400, "Install arguments must be a single line.");
  const trimmed = value.trim();
  if (trimmed.length > 500) throw new RouteError(400, "Install arguments must be at most 500 characters.");
  return trimmed;
}

export async function handleSoftwarePackageUpload(request: Request, env: Env): Promise<Response> {
  try {
    if (request.method !== "POST") throw new RouteError(405, "Method not allowed.");
    const admin = await requirePackageAdmin(request, env);
    const url = new URL(request.url);
    const params = url.searchParams;

    const declaredSize = Number(request.headers.get("content-length") ?? "");
    if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
      throw new RouteError(411, "Content-Length is required for package uploads.");
    }
    if (declaredSize > MAX_PACKAGE_BYTES) {
      throw new RouteError(413, `Installer exceeds the ${MAX_PACKAGE_BYTES / (1024 * 1024)} MiB upload limit.`);
    }
    if (!request.body) throw new RouteError(400, "Upload body is required.");

    const existingPackageId = optionalText(params, "packageId", 80);
    let packageId: string;
    let packageName: string;
    let publisher: string | null = null;
    let description: string | null = null;
    let detectionName: string | null = null;
    let signerContains: string | null = null;
    if (existingPackageId) {
      const existing = await env.DB.prepare(
        "SELECT id, name, detection_name FROM software_packages WHERE id = ? AND tenant_id = ?",
      )
        .bind(existingPackageId, admin.tenantId)
        .first<{ id: string; name: string; detection_name: string }>();
      if (!existing) throw new RouteError(404, "Software package not found in this workspace.");
      packageId = existing.id;
      packageName = existing.name;
      detectionName = existing.detection_name;
    } else {
      packageId = `pkg_${randomUUID()}`;
      packageName = cleanText(params, "name", 2, 80);
      publisher = optionalText(params, "publisher", 120);
      description = optionalText(params, "description", 500);
      detectionName = cleanText(params, "detectionName", 2, 200);
      signerContains = optionalText(params, "signerContains", 200);
      const duplicate = await env.DB.prepare(
        "SELECT id FROM software_packages WHERE tenant_id = ? AND lower(name) = lower(?) LIMIT 1",
      )
        .bind(admin.tenantId, packageName)
        .first<{ id: string }>();
      if (duplicate) throw new RouteError(409, `A software package named "${packageName}" already exists in this workspace.`);
    }

    const version = cleanVersion(cleanText(params, "version", 1, 60));
    const originalFileName = cleanFileName(params.get("fileName") ?? "");
    const suppliedArgs = params.has("installArgs") ? validateInstallArgs(params.get("installArgs") ?? "") : null;

    if (existingPackageId) {
      const latest = await env.DB.prepare(
        `SELECT version FROM software_package_versions
          WHERE tenant_id = ? AND package_id = ?
          ORDER BY created_at DESC LIMIT 1`,
      )
        .bind(admin.tenantId, packageId)
        .first<{ version: string }>();
      if (latest && compareVersions(version, latest.version) <= 0) {
        throw new RouteError(400, `New version ${version} must be greater than the current latest version ${latest.version}.`);
      }
    }

    const versionId = `pkgv_${randomUUID()}`;
    const r2Key = `software-packages/${admin.tenantId}/${packageId}/${versionId}/installer.bin`;
    const fixed = new FixedLengthStream(declaredSize);
    const putPromise = env.OUTPUTS.put(r2Key, fixed.readable, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { tenantId: admin.tenantId, packageId, versionId },
    });
    try {
      await Promise.all([request.body.pipeTo(fixed.writable), putPromise]);
    } catch (error) {
      console.warn("software package upload stream failed", error);
      await env.OUTPUTS.delete(r2Key).catch(() => undefined);
      throw new RouteError(400, "Package upload failed or its size did not match Content-Length.");
    }

    let uploadedBytes = 0;
    let sha256 = "";
    let detection: InstallerDetection | null = null;
    try {
      const object = await env.OUTPUTS.get(r2Key);
      if (!object?.body) throw new RouteError(500, "Uploaded package could not be read back.");
      // Workers expose DigestStream on the crypto global; the bundled DOM/Node
      // type declarations merge a Crypto interface without it.
      const DigestStreamClass = (
        crypto as unknown as {
          DigestStream: new (algorithm: string) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> };
        }
      ).DigestStream;
      const digest = new DigestStreamClass("SHA-256");
      const digestWriter = digest.getWriter();
      const scanner = createInstallerScanner();
      const reader = object.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        uploadedBytes += value.byteLength;
        if (uploadedBytes > MAX_PACKAGE_BYTES) throw new RouteError(413, "Uploaded package exceeds the limit.");
        scanner.feed(value);
        await digestWriter.write(value);
      }
      await digestWriter.close();
      sha256 = bytesToHex(new Uint8Array(await digest.digest));
      detection = scanner.result();
    } catch (error) {
      await env.OUTPUTS.delete(r2Key).catch(() => undefined);
      throw error;
    }

    if (uploadedBytes !== declaredSize) {
      await env.OUTPUTS.delete(r2Key).catch(() => undefined);
      throw new RouteError(400, "Uploaded package size did not match Content-Length.");
    }
    if (!detection) {
      await env.OUTPUTS.delete(r2Key).catch(() => undefined);
      throw new RouteError(415, "Only Windows MSI and EXE installers are supported.");
    }

    const now = isoNow();
    const installerType = detection.installerType;
    const installArgs = suppliedArgs ?? detection.defaultInstallArgs;
    try {
      if (!existingPackageId) {
        await env.DB.prepare(
          `INSERT INTO software_packages
             (id, tenant_id, name, publisher, description, detection_name, signer_contains,
              created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
          .bind(
            packageId,
            admin.tenantId,
            packageName,
            publisher,
            description,
            detectionName,
            signerContains,
            admin.userId,
            now,
            now,
          )
          .run();
      }
      await env.DB.prepare(
        `INSERT INTO software_package_versions
           (id, tenant_id, package_id, version, installer_type, install_args, sha256, size_bytes,
            original_file_name, r2_key, detected_framework, suggested_args, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          versionId,
          admin.tenantId,
          packageId,
          version,
          installerType,
          installArgs,
          sha256,
          uploadedBytes,
          originalFileName,
          r2Key,
          detection.framework,
          detection.suggestedSwitches,
          admin.userId,
          now,
        )
        .run();
      const downloadPath = `/api/software/packages/versions/${versionId}/download`;
      await env.DB.prepare(
        `INSERT INTO software_releases (app_id, version, download_url, sha256, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(app_id) DO UPDATE SET
           version = excluded.version,
           download_url = excluded.download_url,
           sha256 = excluded.sha256,
           updated_at = excluded.updated_at`,
      )
        .bind(packageId, version, downloadPath, sha256, now)
        .run();
      await env.DB.prepare("UPDATE software_packages SET updated_at = ? WHERE id = ? AND tenant_id = ?")
        .bind(now, packageId, admin.tenantId)
        .run();
    } catch (error) {
      await env.OUTPUTS.delete(r2Key).catch(() => undefined);
      throw error;
    }

    await writeAudit({
      tenantId: admin.tenantId,
      actorUserId: admin.userId,
      action: "software.package_version_uploaded",
      targetType: "software_package",
      targetId: packageId,
      metadata: {
        packageName,
        versionId,
        version,
        installerType,
        framework: detection.framework,
        suggestedArgs: detection.suggestedSwitches,
        installArgs,
        sha256,
        sizeBytes: uploadedBytes,
        fileName: originalFileName,
      },
    });

    try {
      await gatewayStub(env).refreshAllSoftware();
    } catch (error) {
      console.warn("software package upload: gateway refresh failed", error);
    }

    return json({
      packageId,
      versionId,
      packageName,
      version,
      installerType,
      installArgs,
      sha256,
      sizeBytes: uploadedBytes,
      detection,
    });
  } catch (error) {
    return routeError(error);
  }
}

const DOWNLOAD_PATH = /^\/api\/software\/packages\/versions\/([^/]+)\/download$/;

export async function handleSoftwarePackageDownload(request: Request, env: Env): Promise<Response> {
  try {
    if (request.method !== "GET" && request.method !== "HEAD") throw new RouteError(405, "Method not allowed.");
    const url = new URL(request.url);
    const match = DOWNLOAD_PATH.exec(url.pathname);
    if (!match?.[1]) throw new RouteError(404, "Package download not found.");
    const versionId = decodeURIComponent(match[1]);
    const token = url.searchParams.get("token") ?? "";
    const claims = await verifySoftwareDownloadToken(env.REALTIME_TICKET_SECRET, token);
    if (!claims || claims.versionId !== versionId) {
      throw new RouteError(403, "Package download link is invalid or has expired.");
    }
    const row = await env.DB.prepare(
      `SELECT id, tenant_id, package_id, original_file_name, r2_key, size_bytes
         FROM software_package_versions
        WHERE id = ? AND tenant_id = ?`,
    )
      .bind(versionId, claims.tenantId)
      .first<{
        id: string;
        tenant_id: string;
        package_id: string;
        original_file_name: string;
        r2_key: string;
        size_bytes: number;
      }>();
    if (!row) throw new RouteError(404, "Package version not found.");
    const object = await env.OUTPUTS.get(row.r2_key);
    if (!object?.body) throw new RouteError(404, "Package file not found.");
    const safeName = row.original_file_name.replace(/["\\\r\n]/g, "_") || "installer.bin";
    if (request.method === "HEAD") {
      await object.body.cancel().catch(() => undefined);
    }
    return new Response(request.method === "HEAD" ? null : object.body, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(object.size),
        "content-disposition": `attachment; filename="${safeName}"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    return routeError(error);
  }
}
