import { gatewayStub } from "#/server/gateway/stub";
import { isoNow } from "#/server/gateway/shared";
import { reconcileAllSoftwarePolicies } from "#/server/software/policies";

const FETCH_TIMEOUT_MS = 15_000;

interface ReleaseInput {
  appId: string;
  version: string;
  downloadUrl: string;
  sha256: string | null;
}

export interface SoftwareSyncResult {
  checkedAt: string;
  changed: string[];
  errors: Record<string, string>;
  pushed: number;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function chromeRelease(): Promise<ReleaseInput> {
  const response = await fetchWithTimeout(
    "https://versionhistory.googleapis.com/v1/chrome/platforms/win64/channels/stable/versions?pageSize=1",
    { headers: { accept: "application/json" } },
  );
  if (!response.ok) throw new Error(`Chrome version feed returned HTTP ${response.status}`);
  const data = (await response.json()) as { versions?: Array<{ version?: string }> };
  const version = data.versions?.[0]?.version?.trim();
  if (!version || !/^\d+(\.\d+)+$/.test(version)) throw new Error("Chrome version feed did not return a stable version");
  return {
    appId: "chrome",
    version,
    downloadUrl: "https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi",
    sha256: null,
  };
}

async function firefoxRelease(): Promise<ReleaseInput> {
  const versionsResponse = await fetchWithTimeout("https://product-details.mozilla.org/1.0/firefox_versions.json", {
    headers: { accept: "application/json" },
  });
  if (!versionsResponse.ok) throw new Error(`Firefox version feed returned HTTP ${versionsResponse.status}`);
  const versions = (await versionsResponse.json()) as { FIREFOX_ESR?: string };
  const version = versions.FIREFOX_ESR?.trim();
  if (!version || !/^\d+(\.\d+)+(esr)?$/i.test(version)) {
    throw new Error("Firefox version feed did not return FIREFOX_ESR");
  }

  // The -msi product variant redirects to the version-pinned MSI on Mozilla's CDN.
  const download = await fetchWithTimeout(
    "https://download.mozilla.org/?product=firefox-esr-msi-latest-ssl&os=win64&lang=en-US",
    { redirect: "follow" },
  );
  const downloadUrl = download.url;
  await download.body?.cancel();
  if (!download.ok) throw new Error(`Firefox MSI redirect returned HTTP ${download.status}`);
  if (!downloadUrl.toLowerCase().endsWith(".msi")) {
    throw new Error("Firefox MSI feed did not redirect to an .msi installer");
  }
  return { appId: "firefox", version, downloadUrl, sha256: null };
}

async function powershell7Release(): Promise<ReleaseInput> {
  const releaseResponse = await fetchWithTimeout("https://api.github.com/repos/PowerShell/PowerShell/releases/latest", {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "openrmm-catalog",
    },
  });
  if (!releaseResponse.ok) throw new Error(`PowerShell release feed returned HTTP ${releaseResponse.status}`);
  const release = (await releaseResponse.json()) as {
    tag_name?: string;
    draft?: boolean;
    prerelease?: boolean;
    assets?: Array<{ name: string; browser_download_url: string }>;
  };
  if (release.draft || release.prerelease) throw new Error("PowerShell latest release is a draft/prerelease");
  const version = (release.tag_name ?? "").trim().replace(/^v/i, "");
  if (!version || !/^\d+(\.\d+)+$/.test(version)) throw new Error("PowerShell latest release has no usable tag");
  const assets = release.assets ?? [];
  const assetName = `PowerShell-${version}-win-x64.zip`;
  const asset = assets.find((candidate) => candidate.name === assetName);
  if (!asset) throw new Error(`PowerShell release ${version} has no ${assetName} asset`);

  const hashAsset = assets.find((candidate) => candidate.name === "hashes.sha256");
  let sha256: string | null = null;
  if (hashAsset) {
    // GitHub hashes.sha256 is a convenience file; it has occasionally omitted
    // Windows ZIP entries. A missing hash is tolerated because the agent
    // verifies the extracted pwsh.exe Authenticode signature before activation.
    try {
      const hashResponse = await fetchWithTimeout(hashAsset.browser_download_url);
      if (hashResponse.ok) {
        const hashText = await hashResponse.text();
        for (const line of hashText.split(/\r?\n/)) {
          const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
          if (match && match[2]?.trim().toLowerCase() === assetName.toLowerCase()) {
            sha256 = match[1].toLowerCase();
            break;
          }
        }
      }
    } catch {
      sha256 = null;
    }
  }

  return {
    appId: "powershell7",
    version,
    downloadUrl: asset.browser_download_url,
    sha256,
  };
}

const RELEASE_FEEDS: Record<string, () => Promise<ReleaseInput>> = {
  chrome: chromeRelease,
  firefox: firefoxRelease,
  powershell7: powershell7Release,
};

/**
 * Refresh software_releases from vendor feeds. Failures are isolated per app:
 * an unreachable feed keeps the previous release and is reported in errors.
 */
export async function syncSoftwareCatalog(
  env: Env,
): Promise<{ checkedAt: string; changed: string[]; errors: Record<string, string> }> {
  const checkedAt = isoNow();
  const changed: string[] = [];
  const errors: Record<string, string> = {};

  for (const [appId, load] of Object.entries(RELEASE_FEEDS)) {
    try {
      const release = await load();
      const existing = await env.DB.prepare("SELECT version, download_url, sha256 FROM software_releases WHERE app_id = ?")
        .bind(appId)
        .first<{ version: string; download_url: string; sha256: string | null }>();
      const isChanged =
        !existing ||
        existing.version !== release.version ||
        existing.download_url !== release.downloadUrl ||
        (existing.sha256 ?? "") !== (release.sha256 ?? "");
      if (!isChanged) continue;

      await env.DB.prepare(
        `INSERT INTO software_releases (app_id, version, download_url, sha256, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(app_id) DO UPDATE SET
           version = excluded.version,
           download_url = excluded.download_url,
           sha256 = excluded.sha256,
           updated_at = excluded.updated_at`,
      )
        .bind(release.appId, release.version, release.downloadUrl, release.sha256, checkedAt)
        .run();
      changed.push(appId);
    } catch (error) {
      errors[appId] = error instanceof Error ? error.message : String(error);
    }
  }

  return { checkedAt, changed, errors };
}

/** Sync catalog releases, then refresh targets and push desired state to online agents. */
export async function refreshSoftwareCatalogAndNotify(env: Env): Promise<SoftwareSyncResult> {
  const sync = await syncSoftwareCatalog(env);
  let pushed = 0;
  try {
    await reconcileAllSoftwarePolicies(env);
    pushed = (await gatewayStub(env).refreshAllSoftware()).pushed;
  } catch (error) {
    sync.errors.gateway = error instanceof Error ? error.message : String(error);
  }
  return { ...sync, pushed };
}
