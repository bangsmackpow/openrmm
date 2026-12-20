#!/usr/bin/env node
/**
 * D1 backup/restore drill:
 *  1. Export the D1 database with Wrangler (local by default; pass --remote).
 *  2. Restore the exported SQL into a fresh temporary SQLite database using
 *     Node's built-in node:sqlite.
 *  3. Run PRAGMA integrity_check and verify required application tables.
 *  4. Optionally probe the Worker health endpoint (--health-url <url>).
 *
 * Usage:
 *   node scripts/restore-drill.mjs
 *   node scripts/restore-drill.mjs --remote --health-url https://rmm.builtnetworks.com/api/health
 */
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const remote = args.includes("--remote");
const healthIndex = args.indexOf("--health-url");
const healthUrl = healthIndex >= 0 ? (args[healthIndex + 1] ?? "").trim() : "";

const REQUIRED_TABLES = [
  "account",
  "alerts",
  "approval_requests",
  "audit_events",
  "device_group_memberships",
  "device_groups",
  "device_health",
  "device_notes",
  "device_patch_status",
  "device_software",
  "device_software_inventory",
  "device_software_scans",
  "device_vulnerabilities",
  "device_vulnerability_status",
  "devices",
  "enrollment_tokens",
  "events",
  "invitation",
  "jobs",
  "member",
  "metric_rollups",
  "monitoring_policies",
  "organization",
  "patch_operations",
  "patch_policies",
  "remote_sessions",
  "report_schedules",
  "session",
  "sites",
  "software_policies",
  "software_releases",
  "software_uninstall_operations",
  "system_ticks",
  "tenant_settings",
  "third_party_advisories",
  "third_party_sync_state",
  "twoFactor",
  "user",
  "vuln_advisories",
  "vuln_affected_products",
  "vuln_sync_state",
  "verification",
];

function fail(message) {
  console.error(`RESTORE DRILL FAILED: ${message}`);
  process.exit(1);
}

function runWranglerExport(outputPath) {
  const wranglerArgs = [
    "--filter",
    "@rmm/web",
    "exec",
    "wrangler",
    "d1",
    "export",
    "openrmm-db",
    remote ? "--remote" : "--local",
    "--output",
    outputPath,
  ];
  console.log(`export: wrangler d1 export openrmm-db ${remote ? "--remote" : "--local"}`);
  const options = {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WRANGLER_HIDE_BANNER: "true" },
  };
  if (process.platform === "win32") {
    // execFileSync with shell:true + args triggers Node's DEP0190 warning on
    // Windows, so pass a single shell-escaped command string instead.
    const quote = (value) => (/[\s"]/u.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);
    execSync(["pnpm", ...wranglerArgs].map(quote).join(" "), options);
  } else {
    execFileSync("pnpm", wranglerArgs, options);
  }
}

let tempDir = "";
let sqlPath = "";
let restoredPath = "";
let database = null;
try {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrmm-restore-drill-"));
  sqlPath = path.join(tempDir, "openrmm-export.sql");
  restoredPath = path.join(tempDir, "restored.sqlite");
  runWranglerExport(sqlPath);

  if (!fs.existsSync(sqlPath)) fail("Wrangler did not create an export file.");
  const sql = fs.readFileSync(sqlPath, "utf8");
  if (!sql.trim()) fail("D1 export file is empty.");
  if (!/CREATE TABLE/i.test(sql)) fail("D1 export contains no CREATE TABLE statements.");
  const exportSha256 = execFileSync(
    "node",
    [
      "-e",
      "const {createHash}=require('node:crypto');const {readFileSync}=require('node:fs');process.stdout.write(createHash('sha256').update(readFileSync(process.argv[1])).digest('hex'))",
      sqlPath,
    ],
    { encoding: "utf8" },
  ).trim();

  console.log(`restore: importing ${(sql.length / 1024 / 1024).toFixed(2)} MiB SQL into temporary SQLite`);
  database = new DatabaseSync(restoredPath);
  // D1 exports create/insert tables in dependency-independent order with
  // deferred foreign keys, so load inside one transaction with FK enforcement
  // off, then validate with integrity_check + foreign_key_check.
  database.exec("PRAGMA foreign_keys = OFF;");
  database.exec(`BEGIN;\n${sql}\nCOMMIT;`);
  database.exec("PRAGMA foreign_keys = ON;");

  const integrityRows = database.prepare("PRAGMA integrity_check").all();
  const integrity = integrityRows.map((row) => Object.values(row)[0]).join("; ");
  if (integrity !== "ok") fail(`SQLite integrity_check returned: ${integrity}`);
  const foreignKeyViolations = database.prepare("PRAGMA foreign_key_check").all();
  if (foreignKeyViolations.length > 0) {
    fail(`Restored database has ${foreignKeyViolations.length} foreign key violation(s)`);
  }

  const tableRows = database
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
  const tables = new Set(tableRows.map((row) => String(row.name)));
  const missing = REQUIRED_TABLES.filter((table) => !tables.has(table));
  if (missing.length > 0) fail(`Restored backup is missing required tables: ${missing.join(", ")}`);

  const indexCount = Number(
    database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'").get().count,
  );
  const rowCounts = {};
  for (const table of [
    "organization",
    "user",
    "member",
    "devices",
    "device_software",
    "device_software_inventory",
    "device_vulnerabilities",
    "patch_operations",
    "approval_requests",
    "report_schedules",
    "system_ticks",
    "audit_events",
  ]) {
    if (!tables.has(table)) continue;
    rowCounts[table] = Number(database.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count);
  }

  let health = null;
  if (healthUrl) {
    const response = await fetch(healthUrl, { headers: { accept: "application/json" } });
    const payload = await response.json().catch(() => null);
    health = { url: healthUrl, status: response.status, payload };
    if (!response.ok || !payload?.ok) fail(`health endpoint returned HTTP ${response.status}: ${JSON.stringify(payload)}`);
  }

  const report = {
    ok: true,
    mode: remote ? "remote" : "local",
    checkedAt: new Date().toISOString(),
    exportBytes: Buffer.byteLength(sql, "utf8"),
    exportSha256,
    restoredDatabaseBytes: fs.statSync(restoredPath).size,
    integrityCheck: integrity,
    tableCount: tables.size,
    indexCount,
    foreignKeyViolations: foreignKeyViolations.length,
    rowCounts,
    health,
  };
  const reportPath = path.join(ROOT, ".local", "restore-drill-report.json");
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: report.mode,
        exportBytes: report.exportBytes,
        restoredDatabaseBytes: report.restoredDatabaseBytes,
        integrity: report.integrityCheck,
        tables: report.tableCount,
        indexes: report.indexCount,
        rowCounts: report.rowCounts,
        health: report.health
          ? { status: report.health.status, ok: report.health.payload?.ok, version: report.health.payload?.version }
          : null,
        report: reportPath,
      },
      null,
      2,
    ),
  );
  console.log("RESTORE DRILL PASSED");
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  try {
    database?.close();
  } catch {
    // ignore
  }
  if (tempDir) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
