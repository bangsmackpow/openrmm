import { spawnSync } from "node:child_process";

/**
 * Runs an optional external signing/verification command for a staged
 * artifact. The command is executed through the platform shell so release
 * pipelines can point it at signtool, codesign/notarytool helpers, gpg, etc.
 *
 * Artifact metadata is passed as RMM_ARTIFACT_* environment variables so
 * paths with spaces or shell metacharacters do not need interpolation.
 */
export function runArtifactHook(envName, details) {
  const command = process.env[envName]?.trim();
  if (!command) return false;
  console.log(`Running ${envName} for ${details.file}`);
  const result = spawnSync(command, {
    shell: true,
    stdio: "inherit",
    env: {
      ...process.env,
      RMM_ARTIFACT_KIND: details.kind,
      RMM_ARTIFACT_VERSION: details.version,
      RMM_ARTIFACT_PLATFORM: details.platform ?? "",
      RMM_ARTIFACT_GOOS: details.goos ?? "",
      RMM_ARTIFACT_GOARCH: details.goarch ?? "",
      RMM_ARTIFACT_FILE: details.file,
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${envName} failed for ${details.file} (exit ${result.status ?? "unknown"})`);
  }
  return true;
}
