import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "stage-agent-packages.mjs");
const agentSource = fs.readFileSync(path.join(ROOT, "agent", "internal", "agent", "agent.go"), "utf8");
const version = agentSource.match(/const AgentVersion = "([^"]+)"/)?.[1];
assert.ok(version, "AgentVersion should be present");

function writePackages(dir) {
  const files = [
    `openrmm-agent-${version}-amd64.deb`,
    `openrmm-agent-${version}-amd64.rpm`,
    `openrmm-agent-${version}-arm64.deb`,
    `openrmm-agent-${version}-arm64.rpm`,
    `OpenRMMAgent-${version}-universal.pkg`,
  ];
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(dir, file), `package:${file}`);
}

function runStage(packagesDir, stageDir, keyFile, extraEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      RMM_AGENT_PACKAGES_DIR: packagesDir,
      RMM_AGENT_STAGE_DIR: stageDir,
      RMM_SIGNING_KEY_FILE: keyFile,
      RMM_ARTIFACT_SIGN_COMMAND: "",
      ...extraEnv,
    },
  });
}

test("stage-agent-packages stages all native packages and a signed index", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "openrmm-agent-packages-"));
  try {
    const packagesDir = path.join(temp, "packages");
    const stageDir = path.join(temp, "stage");
    const keyFile = path.join(temp, "signing.key");
    fs.writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`);
    writePackages(packagesDir);

    const result = runStage(packagesDir, stageDir, keyFile);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const manifest = JSON.parse(fs.readFileSync(path.join(stageDir, "rmm-agent-packages.json"), "utf8"));
    assert.equal(manifest.schema, 1);
    assert.equal(manifest.version, version);
    assert.deepEqual(Object.keys(manifest.packages).sort(), [
      "darwin-universal-pkg",
      "linux-amd64-deb",
      "linux-amd64-rpm",
      "linux-arm64-deb",
      "linux-arm64-rpm",
    ]);
    assert.equal(manifest.packages["darwin-universal-pkg"].kind, "pkg");
    assert.ok(manifest.signature.length > 20);
    assert.ok(fs.existsSync(path.join(stageDir, "packages", `openrmm-agent-${version}-amd64.deb`)));
    assert.ok(fs.existsSync(path.join(stageDir, "packages", `openrmm-agent-${version}-amd64.deb.sha256`)));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("stage-agent-packages rejects incomplete package sets and cleans stale output when skipped", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "openrmm-agent-packages-partial-"));
  try {
    const packagesDir = path.join(temp, "packages");
    const stageDir = path.join(temp, "stage");
    const keyFile = path.join(temp, "signing.key");
    fs.writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`);
    writePackages(packagesDir);
    fs.rmSync(path.join(packagesDir, `openrmm-agent-${version}-arm64.rpm`));

    const partial = runStage(packagesDir, stageDir, keyFile);
    assert.notEqual(partial.status, 0);
    assert.match(`${partial.stderr}\n${partial.stdout}`, /Incomplete native agent package set/);

    // Restore the full package set, seed stale output, then stage from an empty directory.
    writePackages(packagesDir);
    const emptyPackages = path.join(temp, "empty");
    fs.mkdirSync(emptyPackages, { recursive: true });
    const seeded = runStage(packagesDir, stageDir, keyFile);
    assert.equal(seeded.status, 0, seeded.stderr || seeded.stdout);
    assert.ok(fs.existsSync(path.join(stageDir, "rmm-agent-packages.json")));
    const skipped = runStage(emptyPackages, stageDir, keyFile);
    assert.equal(skipped.status, 0, skipped.stderr || skipped.stdout);
    assert.ok(!fs.existsSync(path.join(stageDir, "rmm-agent-packages.json")));
    assert.ok(!fs.existsSync(path.join(stageDir, "packages")));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
