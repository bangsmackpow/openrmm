import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "stage-govnc.mjs");

function artifact(fixtureDir, name) {
  const bytes = fs.readFileSync(path.join(fixtureDir, name));
  return {
    file: name,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
  };
}

function createFixture(tempDir) {
  const fixtureDir = path.join(tempDir, "release");
  const stageDir = path.join(tempDir, "stage");
  const keyFile = path.join(tempDir, "signing.key");
  fs.mkdirSync(fixtureDir, { recursive: true });
  fs.writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`);

  const files = [
    "GoVNC.exe",
    "GoVNCServer.exe",
    "GoVNC-2.0.0-x64.msi",
    "govnc-linux-amd64",
    "govnc-server-linux-amd64",
    "govnc-2.0.0-amd64.deb",
    "govnc-2.0.0-amd64.rpm",
    "govnc-linux-arm64",
    "govnc-server-linux-arm64",
    "govnc-2.0.0-arm64.deb",
    "govnc-2.0.0-arm64.rpm",
    "govnc-darwin-universal",
    "govnc-server-darwin-universal",
    "GoVNC-2.0.0-universal.zip",
    "GoVNC-2.0.0-universal.pkg",
    "OpenRMMRemote-2.0.0-universal.zip",
    "OpenRMMRemote-2.0.0-universal.pkg",
  ];
  for (const name of files) {
    fs.writeFileSync(path.join(fixtureDir, name), `fixture:${name}`);
  }

  const manifest = {
    schema: 1,
    version: "2.0.0",
    artifacts: {
      "windows-amd64": {
        client: artifact(fixtureDir, "GoVNC.exe"),
        server: artifact(fixtureDir, "GoVNCServer.exe"),
        package: artifact(fixtureDir, "GoVNC-2.0.0-x64.msi"),
      },
      "linux-amd64": {
        client: artifact(fixtureDir, "govnc-linux-amd64"),
        server: artifact(fixtureDir, "govnc-server-linux-amd64"),
        package: artifact(fixtureDir, "govnc-2.0.0-amd64.deb"),
        rpm: artifact(fixtureDir, "govnc-2.0.0-amd64.rpm"),
      },
      "linux-arm64": {
        client: artifact(fixtureDir, "govnc-linux-arm64"),
        server: artifact(fixtureDir, "govnc-server-linux-arm64"),
        package: artifact(fixtureDir, "govnc-2.0.0-arm64.deb"),
        rpm: artifact(fixtureDir, "govnc-2.0.0-arm64.rpm"),
      },
      "darwin-amd64": {
        client: artifact(fixtureDir, "govnc-darwin-universal"),
        server: artifact(fixtureDir, "govnc-server-darwin-universal"),
        viewerApp: artifact(fixtureDir, "GoVNC-2.0.0-universal.zip"),
        package: artifact(fixtureDir, "GoVNC-2.0.0-universal.pkg"),
        serverApp: artifact(fixtureDir, "OpenRMMRemote-2.0.0-universal.zip"),
        serverPackage: artifact(fixtureDir, "OpenRMMRemote-2.0.0-universal.pkg"),
      },
      "darwin-arm64": {
        client: artifact(fixtureDir, "govnc-darwin-universal"),
        server: artifact(fixtureDir, "govnc-server-darwin-universal"),
        viewerApp: artifact(fixtureDir, "GoVNC-2.0.0-universal.zip"),
        package: artifact(fixtureDir, "GoVNC-2.0.0-universal.pkg"),
        serverApp: artifact(fixtureDir, "OpenRMMRemote-2.0.0-universal.zip"),
        serverPackage: artifact(fixtureDir, "OpenRMMRemote-2.0.0-universal.pkg"),
      },
    },
  };
  fs.writeFileSync(path.join(fixtureDir, "govnc-release-manifest.json"), JSON.stringify(manifest, null, 2));
  return { fixtureDir, stageDir, keyFile };
}

function runStage(fixture, stageDir, keyFile, extraEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      GOVNC_RELEASE_DIR: fixture,
      GOVNC_STAGE_DIR: stageDir,
      GOVNC_RELEASE_VERSION: "2.0.0",
      RMM_SIGNING_KEY_FILE: keyFile,
      RMM_ARTIFACT_VERIFY_COMMAND: "",
      ...extraEnv,
    },
  });
}

test("stage-govnc stages platform servers and packaged viewer downloads", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrmm-stage-govnc-"));
  try {
    const { fixtureDir, stageDir, keyFile } = createFixture(tempDir);
    const result = runStage(fixtureDir, stageDir, keyFile);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const manifestPath = path.join(stageDir, "manifest-v2.json");
    assert.ok(fs.existsSync(manifestPath), "manifest-v2.json should be staged");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.version, "2.0.0");
    assert.equal(manifest.platforms["darwin-arm64"].server.file, "OpenRMMRemote-2.0.0-universal.zip");
    assert.deepEqual(
      manifest.viewers.map((viewer) => viewer.key),
      [
        "windows-amd64",
        "windows-amd64-msi",
        "linux-amd64-deb",
        "linux-amd64-rpm",
        "linux-arm64-deb",
        "linux-arm64-rpm",
        "macos-universal",
      ],
    );
    const macViewer = manifest.viewers.find((viewer) => viewer.key === "macos-universal");
    assert.equal(macViewer.file, "GoVNC-2.0.0-universal.zip");
    assert.ok(fs.existsSync(path.join(stageDir, "GoVNC-2.0.0-universal.zip")));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("stage-govnc fails when the optional verification hook fails", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrmm-stage-govnc-fail-"));
  try {
    const { fixtureDir, stageDir, keyFile } = createFixture(tempDir);
    const result = runStage(fixtureDir, stageDir, keyFile, {
      RMM_ARTIFACT_VERIFY_COMMAND: 'node -e "process.exit(1)"',
    });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stderr}\n${result.stdout}`, /RMM_ARTIFACT_VERIFY_COMMAND failed/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
