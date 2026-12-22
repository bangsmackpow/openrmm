export type EnrollmentInstallPlatform = "windows" | "unix";

function quotePowerShellSingle(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quoteShellSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** One-line Windows enrollment/install command shown in the console. */
export function buildWindowsInstallCommand(origin: string, token: string): string {
  const base = origin.replace(/\/+$/, "");
  const scriptUrl = `${base}/install.ps1`;
  return `powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm ${quotePowerShellSingle(scriptUrl)}))) -Server ${quotePowerShellSingle(base)} -Token ${quotePowerShellSingle(token)}"`;
}

/** One-line Linux/macOS enrollment/install command shown in the console. */
export function buildUnixInstallCommand(origin: string, token: string): string {
  const base = origin.replace(/\/+$/, "");
  const scriptUrl = `${base}/install.sh`;
  return `curl -fsSL ${quoteShellSingle(scriptUrl)} | sudo sh -s -- --server ${quoteShellSingle(base)} --token ${quoteShellSingle(token)}`;
}
