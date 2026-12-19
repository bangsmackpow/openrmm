#!/usr/bin/env node
/**
 * Copies the locally built GoVNC client/server executables into the Worker's
 * static assets and writes a manifest with SHA-256 hashes. GoVNC is compiled
 * with the .NET Framework csc.exe on Windows (`powershell -File govnc/build.ps1`),
 * so the resulting executables are committed under apps/web/public/govnc.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { govncManifestPayload, signPayload } from "./signing.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "govnc", "dist");
const DEST = path.join(ROOT, "apps", "web", "public", "govnc");

function describe(filename) {
  const full = path.join(SRC, filename);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing ${full}. Run: powershell -File govnc/build.ps1`);
  }
  const bytes = fs.readFileSync(full);
  return {
    bytes,
    meta: {
      file: filename,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    },
  };
}

fs.mkdirSync(DEST, { recursive: true });
const client = describe("GoVNC.exe");
const server = describe("GoVNCServer.exe");
fs.writeFileSync(path.join(DEST, "GoVNC.exe"), client.bytes);
fs.writeFileSync(path.join(DEST, "GoVNCServer.exe"), server.bytes);
const version = "1.3.7";
const manifest = {
  version,
  client: client.meta,
  server: server.meta,
  signature: signPayload(
    govncManifestPayload(version, server.meta.file, server.meta.sha256, server.meta.size),
  ),
};
fs.writeFileSync(path.join(DEST, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(`Staged GoVNC 1.3.7 · client ${client.meta.size} B · server ${server.meta.size} B`);
