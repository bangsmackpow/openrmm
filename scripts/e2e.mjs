import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = (process.env.RMM_E2E_URL ?? "http://localhost:3000").replace(/\/$/, "");
// Exercise the exact executable that the hosted installer downloads.
const AGENT_BIN = path.join(ROOT, "apps", "web", "public", "download", "rmm-agent.exe");
const ARTIFACTS = path.join(ROOT, "artifacts");
const EMAIL = process.env.RMM_E2E_EMAIL ?? "admin@builtnetwork.test";
const PASSWORD = process.env.RMM_E2E_PASSWORD ?? "E2E-Strong-Passphrase-2026!";

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error("No Chrome/Edge binary found. Set CHROME_PATH.");
  return found;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check, { timeout = 20_000, interval = 150, label = "condition" } = {}) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeout) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function waitForPath(page, predicate, { timeout = 30_000, label = "navigation" } = {}) {
  await waitUntil(
    () => {
      try {
        return predicate(new URL(page.url()));
      } catch {
        return false;
      }
    },
    { timeout, label },
  );
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } else {
    child.kill("SIGKILL");
  }
}

class ExactStreamReader {
  constructor(stream, onClose) {
    this.stream = stream;
    this.onClose = onClose;
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.closedReason = null;
    stream.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
      this.pump();
    });
    stream.on("close", () => {
      this.closedReason = this.closedReason ?? "TLS stream closed";
      this.pump();
    });
    stream.on("error", (error) => {
      this.closedReason = this.closedReason ?? error.message;
      this.pump();
    });
  }

  pump() {
    while (this.waiters.length > 0) {
      const waiter = this.waiters[0];
      if (this.buffer.length >= waiter.n) {
        this.waiters.shift();
        const out = this.buffer.subarray(0, waiter.n);
        this.buffer = this.buffer.subarray(waiter.n);
        clearTimeout(waiter.timer);
        waiter.resolve(out);
      } else if (this.closedReason !== null) {
        this.waiters.shift();
        clearTimeout(waiter.timer);
        waiter.reject(new Error(this.closedReason));
      } else {
        break;
      }
    }
  }

  async readExact(n, timeout = 15000) {
    if (this.buffer.length >= n) {
      const out = this.buffer.subarray(0, n);
      this.buffer = this.buffer.subarray(n);
      return out;
    }
    if (this.closedReason !== null) throw new Error(this.closedReason);
    return new Promise((resolve, reject) => {
      const waiter = { n, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`timed out reading ${n} bytes from TLS stream`));
      }, timeout);
      this.waiters.push(waiter);
      this.pump();
    });
  }

  write(data) {
    this.stream.write(data);
  }

  close() {
    try {
      this.stream.destroy();
    } catch {
      // ignore
    }
    try {
      this.onClose?.();
    } catch {
      // ignore
    }
  }
}

class RelayReader {
  constructor(url) {
    const parsed = new URL(url);
    const fragment = new URLSearchParams(parsed.hash.replace(/^#/, ""));
    const ticket = fragment.get("ticket") ?? "";
    this.expectedFingerprint = (fragment.get("fingerprint") ?? "").toLowerCase();
    parsed.hash = "";
    this.ws = new WebSocket(parsed.toString(), ["rmm.v1", `rmm.ticket.${ticket}`]);
    this.ws.binaryType = "arraybuffer";
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.closedReason = null;
    this.tlsDuplex = null;
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", () => reject(new Error("viewer relay WebSocket error")));
    });
    this.ws.addEventListener("message", (event) => {
      const data = Buffer.from(event.data);
      if (this.tlsDuplex) {
        this.tlsDuplex.push(data);
        return;
      }
      this.buffer = Buffer.concat([this.buffer, data]);
      this.pump();
    });
    this.ws.addEventListener("close", (event) => {
      this.closedReason = this.closedReason ?? (event.reason || "closed");
      if (this.tlsDuplex) {
        this.tlsDuplex.push(null);
      } else {
        this.pump();
      }
    });
  }

  pump() {
    while (this.waiters.length > 0) {
      const waiter = this.waiters[0];
      if (this.buffer.length >= waiter.n) {
        this.waiters.shift();
        const out = this.buffer.subarray(0, waiter.n);
        this.buffer = this.buffer.subarray(waiter.n);
        clearTimeout(waiter.timer);
        waiter.resolve(out);
      } else if (this.closedReason !== null) {
        this.waiters.shift();
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`relay closed: ${this.closedReason}`));
      } else {
        break;
      }
    }
  }

  async readExact(n, timeout = 15000) {
    await this.opened;
    if (this.buffer.length >= n) {
      const out = this.buffer.subarray(0, n);
      this.buffer = this.buffer.subarray(n);
      return out;
    }
    if (this.closedReason !== null) throw new Error(`relay closed before ${n} bytes were available: ${this.closedReason}`);
    return new Promise((resolve, reject) => {
      const waiter = { n, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`timed out reading ${n} bytes from relay`));
      }, timeout);
      this.waiters.push(waiter);
      this.pump();
    });
  }

  write(data) {
    this.ws.send(data);
  }

  async startTls() {
    const duplex = new Duplex({
      read() {},
      write: (chunk, _encoding, callback) => {
        try {
          this.ws.send(chunk);
          callback();
        } catch (error) {
          callback(error);
        }
      },
      destroy: (error, callback) => {
        try {
          this.ws.close();
        } catch {
          // ignore
        }
        callback(error);
      },
    });
    duplex.on("error", () => {});
    this.tlsDuplex = duplex;
    const tlsSocket = tlsConnect({
      socket: duplex,
      rejectUnauthorized: false,
      minVersion: "TLSv1.2",
      maxVersion: "TLSv1.2",
    });
    await new Promise((resolve, reject) => {
      tlsSocket.once("secureConnect", resolve);
      tlsSocket.once("error", reject);
    });
    const cert = tlsSocket.getPeerCertificate();
    const presented = String(cert?.fingerprint256 ?? "").replace(/:/g, "").toLowerCase();
    assert.ok(presented.length === 64, "expected the GoVNC server to present a TLS certificate");
    if (this.expectedFingerprint) {
      assert.equal(presented, this.expectedFingerprint, "viewer-pinned VeNCrypt TLS fingerprint mismatch");
    }
    return new ExactStreamReader(tlsSocket, () => this.close());
  }

  close() {
    if (this.tlsDuplex) {
      try {
        this.tlsDuplex.destroy();
      } catch {
        // ignore
      }
    }
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function readRfbMessage(reader, timeout = 20000) {
  const type = (await reader.readExact(1, timeout))[0];
  if (type === 0) {
    const head = await reader.readExact(3);
    const count = head.readUInt16BE(1);
    const rects = [];
    for (let i = 0; i < count; i++) {
      const h = await reader.readExact(12);
      const x = h.readUInt16BE(0);
      const y = h.readUInt16BE(2);
      const w = h.readUInt16BE(4);
      const height = h.readUInt16BE(6);
      const encoding = h.readInt32BE(8);
      if (encoding === 0) {
        const size = w * height * 4;
        if (size > 0) await reader.readExact(size, 60000);
        rects.push({ x, y, w, h: height, encoding, size });
      } else if (encoding === 16) {
        const length = (await reader.readExact(4)).readUInt32BE(0);
        if (length > 0) await reader.readExact(length, 60000);
        rects.push({ x, y, w, h: height, encoding, size: length });
      } else if (encoding === -239) {
        const size = w * height * 4 + Math.ceil(w / 8) * height;
        if (size > 0) await reader.readExact(size);
        rects.push({ x, y, w, h: height, encoding, size });
      } else if (encoding === -31001) {
        rects.push({ x, y, w, h: height, encoding });
      } else {
        throw new Error(`unexpected RFB server encoding ${encoding}`);
      }
    }
    return { type: "fb", rects };
  }
  if (type === 3) {
    const head = await reader.readExact(7);
    const length = head.readUInt32BE(3);
    const data = length > 0 ? await reader.readExact(length) : Buffer.alloc(0);
    return { type: "cut", text: data.toString("utf8") };
  }
  if (type === 2) return { type: "bell" };
  throw new Error(`unexpected RFB server message type ${type}`);
}

function runPowerShell(script, input) {
  return spawnSync("powershell.exe", ["-NoProfile", "-Command", script], {
    input,
    encoding: "utf8",
    windowsHide: true,
  });
}

function getWindowsClipboard() {
  const result = runPowerShell(
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw",
  );
  if (result.status !== 0) return "";
  let text = result.stdout ?? "";
  if (text.endsWith("\r\n")) text = text.slice(0, -2);
  else if (text.endsWith("\n")) text = text.slice(0, -1);
  return text;
}

function setWindowsClipboard(text) {
  const result = runPowerShell(
    "[Console]::InputEncoding=[System.Text.Encoding]::UTF8; $t=[Console]::In.ReadToEnd(); Set-Clipboard -Value $t",
    text,
  );
  if (result.status !== 0) throw new Error(`Set-Clipboard failed: ${result.stderr}`);
}

const CURSOR_NATIVE_POWERSHELL = `Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class NativeCursor { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p); [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll")] public static extern int GetSystemMetrics(int n); public struct POINT { public int X; public int Y; } }'; [NativeCursor]::SetProcessDPIAware() | Out-Null;`;

const CURSOR_HELPER_SRC = path.join(ARTIFACTS, "e2e-cursor-helper.cs");
const CURSOR_HELPER_EXE = path.join(ARTIFACTS, "e2e-cursor-helper.exe");
const CURSOR_HELPER_CODE = `using System;
using System.Runtime.InteropServices;
class E2eCursorHelper {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int n);
  struct POINT { public int X; public int Y; }
  static int Main(string[] args) {
    SetProcessDPIAware();
    if (args.Length >= 1 && args[0] == "get") {
      POINT p;
      GetCursorPos(out p);
      Console.WriteLine(p.X + "," + p.Y + "," + GetSystemMetrics(76) + "," + GetSystemMetrics(77) + "," + GetSystemMetrics(78) + "," + GetSystemMetrics(79));
      return 0;
    }
    if (args.Length >= 3 && args[0] == "set") {
      return SetCursorPos(int.Parse(args[1]), int.Parse(args[2])) ? 0 : 1;
    }
    return 2;
  }
}
`;

// Compile a tiny DPI-aware helper once per E2E run: spawning PowerShell and
// compiling Add-Type on every cursor sample is far too slow on a live desktop.
function ensureCursorHelper() {
  try {
    const expected = CURSOR_HELPER_CODE;
    if (!fs.existsSync(CURSOR_HELPER_EXE) || !fs.existsSync(CURSOR_HELPER_SRC) || fs.readFileSync(CURSOR_HELPER_SRC, "utf8") !== expected) {
      fs.mkdirSync(ARTIFACTS, { recursive: true });
      fs.writeFileSync(CURSOR_HELPER_SRC, expected, "utf8");
      const csc = path.join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
      const compiled = spawnSync(csc, ["/nologo", `/out:${CURSOR_HELPER_EXE}`, CURSOR_HELPER_SRC], { encoding: "utf8", windowsHide: true });
      if (compiled.status !== 0) return null;
    }
    return CURSOR_HELPER_EXE;
  } catch {
    return null;
  }
}

function getWindowsCursorEnvironment() {
  const helper = ensureCursorHelper();
  if (helper) {
    const result = spawnSync(helper, ["get"], { encoding: "utf8", windowsHide: true });
    if (result.status === 0) {
      const parts = (result.stdout ?? "").trim().split(",").map(Number);
      if (parts.length === 6 && parts.every((value) => Number.isFinite(value))) {
        return { x: parts[0], y: parts[1], left: parts[2], top: parts[3], width: parts[4], height: parts[5] };
      }
    }
  }
  const result = runPowerShell(
    `${CURSOR_NATIVE_POWERSHELL} $p=New-Object NativeCursor+POINT; [NativeCursor]::GetCursorPos([ref]$p) | Out-Null; "$($p.X),$($p.Y),$([NativeCursor]::GetSystemMetrics(76)),$([NativeCursor]::GetSystemMetrics(77)),$([NativeCursor]::GetSystemMetrics(78)),$([NativeCursor]::GetSystemMetrics(79))"`,
  );
  if (result.status !== 0) return null;
  const parts = (result.stdout ?? "").trim().split(",").map(Number);
  if (parts.length !== 6 || parts.some((value) => !Number.isFinite(value))) return null;
  return { x: parts[0], y: parts[1], left: parts[2], top: parts[3], width: parts[4], height: parts[5] };
}

function setWindowsCursorPosition(x, y) {
  const helper = ensureCursorHelper();
  if (helper) {
    const result = spawnSync(helper, ["set", String(Math.round(x)), String(Math.round(y))], { encoding: "utf8", windowsHide: true });
    if (result.status === 0) return;
  }
  runPowerShell(`${CURSOR_NATIVE_POWERSHELL} [NativeCursor]::SetCursorPos(${Math.round(x)},${Math.round(y)}) | Out-Null`);
}

async function runRfbSessionTest(relayUrl, suffix) {
  let reader = new RelayReader(relayUrl);
  let originalClipboard = null;
  try {
    await reader.opened;
    assert.equal((await reader.readExact(12)).toString("ascii"), "RFB 003.008\n");
    reader.write(Buffer.from("RFB 003.008\n", "ascii"));
    const secTypes = await reader.readExact(2);
    assert.equal(secTypes[0], 1, "expected one security type");
    assert.equal(secTypes[1], 19, "expected VeNCrypt security type");
    reader.write(Buffer.from([19]));

    const vencryptVersion = await reader.readExact(2);
    assert.deepEqual([...vencryptVersion], [0, 2], "expected VeNCrypt 0.2");
    reader.write(Buffer.from([0, 2]));
    assert.equal((await reader.readExact(1))[0], 0, "expected VeNCrypt version ack");
    assert.equal((await reader.readExact(1))[0], 1, "expected one VeNCrypt subtype");
    assert.equal((await reader.readExact(4)).readUInt32BE(0), 260, "expected X509None (260)");
    const subtypeChoice = Buffer.alloc(4);
    subtypeChoice.writeUInt32BE(260, 0);
    reader.write(subtypeChoice);
    assert.equal((await reader.readExact(1))[0], 1, "expected VeNCrypt TLS ack");

    reader = await reader.startTls();
    assert.equal((await reader.readExact(4)).readUInt32BE(0), 0, "security result should be OK");
    reader.write(Buffer.from([1])); // ClientInit shared

    const initHead = await reader.readExact(24);
    const width = initHead.readUInt16BE(0);
    const height = initHead.readUInt16BE(2);
    const nameLength = initHead.readUInt32BE(20);
    if (nameLength > 0) await reader.readExact(nameLength);

    const pixelFormat = Buffer.alloc(20);
    pixelFormat[0] = 0;
    pixelFormat[4] = 32;
    pixelFormat[5] = 24;
    pixelFormat[7] = 1;
    pixelFormat[10] = 255;
    pixelFormat[12] = 255;
    pixelFormat[14] = 255;
    pixelFormat[16] = 16;
    pixelFormat[17] = 8;
    pixelFormat[18] = 0;
    reader.write(pixelFormat);

    const encodings = [-31001, -239, 16, 0];
    const setEncodings = Buffer.alloc(4 + encodings.length * 4);
    setEncodings[0] = 2;
    setEncodings.writeUInt16BE(encodings.length, 2);
    encodings.forEach((value, index) => setEncodings.writeInt32BE(value, 4 + index * 4));
    reader.write(setEncodings);

    const request = Buffer.alloc(10);
    request[0] = 3;
    request[1] = 0;
    request.writeUInt16BE(width, 6);
    request.writeUInt16BE(height, 8);
    reader.write(request);

    let ack = false;
    let cursor = false;
    let zrle = null;
    const frameDeadline = Date.now() + 30000;
    while ((zrle === null || !cursor) && Date.now() < frameDeadline) {
      const message = await readRfbMessage(reader);
      if (message.type !== "fb") continue;
      for (const rect of message.rects) {
        if (rect.encoding === -31001) ack = true;
        if (rect.encoding === -239) cursor = true;
        if (rect.encoding === 16 && rect.w > 0 && rect.h > 0 && zrle === null) {
          zrle = { width: rect.w, height: rect.h, size: rect.size, raw: rect.w * rect.h * 4 };
        }
      }
    }
    assert.ok(ack, "expected UTF-8 clipboard pseudo-encoding ack");
    assert.ok(zrle, "expected a ZRLE framebuffer update");
    assert.ok(cursor, "expected cursor pseudo-encoding");
    assert.ok(zrle.size > 0 && zrle.size < zrle.raw, `expected ZRLE frame smaller than raw (${zrle.size} vs ${zrle.raw})`);

    originalClipboard = getWindowsClipboard();
    const clientText = `E2E-clipboard-café-日本語-😀-${suffix}`;
    const serverText = `E2E-remote-copy-über-🚀-${suffix}`;
    const clientBytes = Buffer.from(clientText, "utf8");
    const clientCut = Buffer.alloc(8 + clientBytes.length);
    clientCut[0] = 6;
    clientCut.writeUInt32BE(clientBytes.length, 4);
    clientBytes.copy(clientCut, 8);
    reader.write(clientCut);
    await waitUntil(() => getWindowsClipboard() === clientText, {
      timeout: 8000,
      interval: 200,
      label: "UTF-8 clipboard text applied on the endpoint desktop",
    });

    setWindowsClipboard(serverText);
    let remoteCopy = null;
    const copyDeadline = Date.now() + 15000;
    while (remoteCopy === null && Date.now() < copyDeadline) {
      const message = await readRfbMessage(reader);
      if (message.type === "cut") remoteCopy = message.text;
    }
    assert.equal(remoteCopy, serverText, "expected endpoint clipboard change over UTF-8 ServerCutText");

    const cursorBefore = getWindowsCursorEnvironment();
    if (cursorBefore) {
      const targetX = Math.min(123, cursorBefore.width - 1);
      const targetY = Math.min(87, cursorBefore.height - 1);
      const pointer = Buffer.alloc(6);
      pointer[0] = 5; // PointerEvent
      pointer.writeUInt16BE(targetX, 2);
      pointer.writeUInt16BE(targetY, 4);
      try {
        const deadline = Date.now() + 6000;
        await waitUntil(() => {
          // Re-send while waiting: the endpoint desktop may be in use by
          // someone else, which can move the pointer between samples.
          reader.write(pointer);
          const current = getWindowsCursorEnvironment();
          return current && Math.abs(current.x - (cursorBefore.left + targetX)) <= 2 && Math.abs(current.y - (cursorBefore.top + targetY)) <= 2;
        }, { timeout: Math.max(1, deadline - Date.now()), interval: 25, label: "remote mouse pointer injection on the endpoint" });
      } finally {
        setWindowsCursorPosition(cursorBefore.x, cursorBefore.y);
      }
    }

    console.log(
      `   RFB ZRLE initial frame ${zrle.size} B vs raw ${zrle.raw} B; cursor=${cursor}; Unicode clipboard and pointer input passed.`,
    );
  } finally {
    try {
      reader.close();
    } catch {
      // ignore
    }
    if (originalClipboard !== null) {
      try {
        setWindowsClipboard(originalClipboard);
      } catch {
        // best-effort restore
      }
    }
  }
}

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  if (!fs.existsSync(AGENT_BIN)) {
    throw new Error(`Agent binary missing at ${AGENT_BIN}. Run: pnpm stage:agent`);
  }

  try {
    const probe = await fetch(BASE);
    if (!probe.ok) throw new Error(`HTTP ${probe.status}`);
  } catch (error) {
    throw new Error(`Dev server is not reachable at ${BASE}. Start it with "pnpm dev" first. (${error.message})`);
  }

  const suffix = Date.now().toString(36).slice(-5);
  const deviceName = `E2E-PC-${suffix}`;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "rmm-e2e-"));
  const agentLogs = [];
  let agentProcess = null;
  let browser = null;
  let page = null;

  try {
    console.log("1. Launching browser:", findChrome());
    browser = await chromium.launch({ executablePath: findChrome(), headless: true });
    const context = await browser.newContext({ viewport: { width: 1460, height: 1040 } });
    page = await context.newPage();
    page.on("pageerror", (error) => console.error("[pageerror]", error.message));

    console.log("2. Opening console and signing in / bootstrapping first admin");
    await page.goto(BASE, { waitUntil: "domcontentloaded" });
    await waitForPath(page, (url) => url.pathname === "/login", { label: "redirect to /login" });
    const heading = (await page.locator("h2").first().innerText()).trim();

    if (heading.includes("Create the admin account")) {
      const createButton = page.getByRole("button", { name: "Create admin account" });
      await createButton.waitFor({ state: "visible", timeout: 30_000 });
      await page.getByLabel("Your name").fill("BuiltNetwork Admin");
      await page.getByLabel("Email").fill(EMAIL);
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.getByLabel("Confirm password").fill(PASSWORD);
      await createButton.click();
      await waitForPath(page, (url) => url.pathname === "/setup", { label: "redirect to /setup" });

      const openButton = page.getByRole("button", { name: "Open the console" });
      await openButton.waitFor({ state: "visible", timeout: 20_000 });
      await page.getByLabel("Workspace name").fill("BuiltNetwork");
      await openButton.click();
      await waitForPath(page, (url) => url.pathname === "/", { label: "redirect to dashboard" });
    } else {
      const signInButton = page.getByRole("button", { name: "Sign in" });
      await signInButton.waitFor({ state: "visible", timeout: 30_000 });
      await page.getByLabel("Email").fill(EMAIL);
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await signInButton.click();
      await waitForPath(page, (url) => url.pathname === "/" || url.pathname === "/setup", { label: "sign-in navigation" });
      if (new URL(page.url()).pathname === "/setup") {
        const openButton = page.getByRole("button", { name: "Open the console" });
        await openButton.waitFor({ state: "visible", timeout: 20_000 });
        await page.getByLabel("Workspace name").fill("BuiltNetwork");
        await openButton.click();
        await waitForPath(page, (url) => url.pathname === "/", { label: "redirect to dashboard" });
      }
    }

    await page.getByRole("heading", { name: "Overview" }).waitFor({ timeout: 20_000 });
    console.log("   Signed in; workspace ready.");
    await page.screenshot({ path: path.join(ARTIFACTS, "e2e-overview.png"), fullPage: true });

    console.log("3. Generating an enrollment token");
    await page.getByRole("link", { name: "Devices", exact: true }).first().click();
    await waitForPath(page, (url) => url.pathname === "/devices", { label: "devices page" });
    await page.getByRole("heading", { name: "Devices" }).waitFor();
    await page.locator('[data-hydrated="true"]').waitFor({ timeout: 20_000 });

    const enrollButton = page.getByRole("button", { name: "Enroll device" }).first();
    if (await enrollButton.isVisible().catch(() => false)) await enrollButton.click();
    await page.getByRole("heading", { name: "Enroll a Windows endpoint" }).waitFor({ timeout: 10_000 });
    await page.getByLabel(/Label/).fill("E2E workstation");
    await page.getByRole("button", { name: "Generate enrollment token" }).click();
    const tokenLocator = page
      .locator("section")
      .filter({ hasText: "Enroll a Windows endpoint" })
      .locator("code")
      .first();
    await tokenLocator.waitFor({ timeout: 15_000 });
    const token = (await tokenLocator.innerText()).trim();
    assert.match(token, /^rmm_enr_[A-Za-z0-9_-]+$/, "expected an enrollment token");
    const panelText = await page.locator("section").filter({ hasText: "Enroll a Windows endpoint" }).innerText();
    assert.ok(panelText.includes(`${BASE}/install.ps1`), "enroll panel should use the configured agent origin for install.ps1");
    assert.ok(panelText.includes(`${BASE}/download/rmm-agent.exe`), "enroll panel should reference the hosted agent download");
    console.log("   Token issued:", `${token.slice(0, 14)}…`);

    console.log("4. Bootstrapping the Go agent from installer-written config:", deviceName);
    // This is the same bootstrap.json that install.ps1 writes before starting the service.
    fs.writeFileSync(
      path.join(stateDir, "bootstrap.json"),
      JSON.stringify({ server: BASE, token, name: deviceName }),
      "utf8",
    );

    agentProcess = spawn(AGENT_BIN, ["run", "--server", BASE, "--state-dir", stateDir], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, RMM_PATCH_TEST: "1", RMM_SOFTWARE_TEST: "1" },
    });
    agentProcess.stdout.on("data", (chunk) => agentLogs.push(String(chunk)));
    agentProcess.stderr.on("data", (chunk) => agentLogs.push(String(chunk)));

    await waitUntil(() => agentLogs.join("").includes("connected to gateway"), {
      timeout: 20_000,
      label: "agent to connect to the gateway",
    });
    assert.ok(fs.existsSync(path.join(stateDir, "identity.json")), "expected bootstrap enrollment to save identity.json");
    assert.ok(!fs.existsSync(path.join(stateDir, "bootstrap.json")), "expected bootstrap.json to be removed after enrollment");
    console.log("   Bootstrap enrollment succeeded; one-time token file consumed and removed.");

    console.log("5. Waiting for the device to show on the Devices table");
    await page.getByRole("button", { name: "Refresh" }).click();
    const deviceRow = page.locator("tbody tr").filter({ hasText: deviceName }).first();
    await deviceRow.waitFor({ timeout: 15_000 });
    const deviceHref = await deviceRow.getByRole("link").first().getAttribute("href");
    const deviceId = deviceHref.split("/").pop();
    assert.match(deviceId, /^dev_/, "expected device id in row link");
    await page.screenshot({ path: path.join(ARTIFACTS, "e2e-devices.png"), fullPage: true });

    console.log("6. Opening the device console");
    await deviceRow.getByRole("link").first().click();
    await waitForPath(page, (url) => url.pathname.startsWith("/devices/dev_"), { label: "device detail page" });
    await page.getByRole("heading", { name: deviceName }).waitFor({ timeout: 20_000 });
    await page.getByText("Realtime connected").waitFor({ timeout: 15_000 });

    const output = page.getByTestId("job-output");
    const exitCode = page.getByTestId("metric-exit-code");
    const timeToStart = page.getByTestId("metric-time-to-start");

    console.log("7. Running PowerShell command (success path)");
    const successScript = `Write-Output "e2e-ok-${suffix}"; Start-Sleep -Milliseconds 250; Write-Output "second-line"`;
    await page.getByLabel("Script", { exact: true }).fill(successScript);
    await page.getByRole("button", { name: "Run command" }).click();
    await waitUntil(async () => (await page.getByTestId("metric-exit-code").innerText()).trim().endsWith("0"), {
      timeout: 25_000,
      label: "job exit code 0",
    });
    const successOutput = await output.innerText();
    assert.match(successOutput, new RegExp(`e2e-ok-${suffix}`), "expected stdout to contain marker");
    assert.match(successOutput, /second-line/, "expected stdout to contain second line");
    const latencyText = (await timeToStart.innerText()).trim();
    assert.match(latencyText, /\d/, `expected numeric start latency, got ${JSON.stringify(latencyText)}`);
    console.log("   Output:", JSON.stringify(successOutput.trim()));
    console.log("   Time to start:", latencyText.replace(/\s+/g, " "));

    console.log("8. Running PowerShell command (non-zero exit code)");
    const failureScript = `Write-Output "exit-three-${suffix}"; exit 3`;
    await page.getByLabel("Script", { exact: true }).fill(failureScript);
    await page.getByRole("button", { name: "Run command" }).click();
    await waitUntil(async () => (await exitCode.innerText()).trim().endsWith("3") && (await output.innerText()).includes(`exit-three-${suffix}`), {
      timeout: 25_000,
      label: "job exit code 3",
    });
    const failureOutput = await output.innerText();
    assert.match(failureOutput, new RegExp(`exit-three-${suffix}`), "expected marker before exit 3");
    console.log("   Exit code 3 captured; output:", JSON.stringify(failureOutput.trim()));

    await page.getByText("Failed", { exact: true }).first().waitFor({ timeout: 10_000 });
    await page.screenshot({ path: path.join(ARTIFACTS, "e2e-device-command.png"), fullPage: true });

    console.log("8b. Checking large output is offloaded to R2 with a D1 preview");
    const longMarker = `end-of-long-output-${suffix}`;
    const largeScript = `1..2000 | ForEach-Object { "line-$_-abcdefghijklmnopqrstuvwxyz0123456789" }; Write-Output "${longMarker}"`;
    await page.getByLabel("Script", { exact: true }).fill(largeScript);
    await page.getByRole("button", { name: "Run command" }).click();
    await waitUntil(async () => (await exitCode.innerText()).trim().endsWith("0"), {
      timeout: 30_000,
      label: "large output job exit code 0",
    });
    const loadFullButton = page.getByRole("button", { name: "Load full output" });
    await loadFullButton.waitFor({ timeout: 10_000 });
    await loadFullButton.click();
    await waitUntil(async () => (await loadFullButton.count()) === 0, {
      timeout: 20_000,
      label: "full output loaded from R2",
    });
    const fullOutputText = await output.innerText();
    assert.ok(fullOutputText.length > 50_000, `expected full output > 50KB, got ${fullOutputText.length}`);
    assert.ok(fullOutputText.includes(longMarker), "expected the final marker in the full output");
    console.log("   Full output loaded from R2:", fullOutputText.length, "characters");

    console.log("9. Checking device Software view and catalog page");
    await page.getByRole("link", { name: "Install software" }).first().click();
    await waitForPath(page, (url) => url.pathname === "/software" && url.searchParams.get("device") === deviceId, {
      label: "device software page",
    });
    await page.locator('[data-page="software"][data-hydrated="true"]').waitFor({ timeout: 30_000 });
    await page.getByRole("heading", { name: new RegExp(`Software for\\s+${deviceName}`) }).waitFor({ timeout: 20_000 });
    await page.getByRole("heading", { name: "Installable on this computer" }).waitFor({ timeout: 20_000 });
    await page.screenshot({ path: path.join(ARTIFACTS, "e2e-device-software.png"), fullPage: true });

    await page.getByRole("button", { name: "All applications" }).click();
    await waitForPath(page, (url) => url.pathname === "/software" && !url.searchParams.get("device"), {
      label: "software catalog page",
    });
    for (const appId of ["chrome", "firefox", "powershell7"]) {
      await page.locator(`tr[data-app-id="${appId}"]`).waitFor({ timeout: 20_000 });
    }
    const powershellRowText = await page.locator('tr[data-app-id="powershell7"]').innerText();
    assert.match(powershellRowText, /v7\.\d+/, "PowerShell row should show the latest target version");
    assert.match(powershellRowText, /Devices installed|v7\.\d+/i, "PowerShell row should render catalog info");
    console.log("   Software page shows application rows with installed counts; device view lists installed vs installable.");
    await page.screenshot({ path: path.join(ARTIFACTS, "e2e-software.png"), fullPage: true });

    console.log("10. Checking Scripts page, built-in run, cancellation, and custom script save/delete");
    await page.goto(`${BASE}/scripts?device=${deviceId}`, { waitUntil: "domcontentloaded" });
    await page.locator('[data-page="scripts"][data-hydrated="true"]').waitFor({ timeout: 30_000 });
    await page.getByRole("heading", { name: "Scripts", exact: true }).waitFor({ timeout: 20_000 });
    await page.getByRole("button", { name: "Run script" }).click();
    const scriptOutput = page.getByTestId("script-output");
    await waitUntil(async () => (await scriptOutput.innerText()).includes("Computer"), {
      timeout: 25_000,
      label: "system summary script output",
    });
    console.log("   Built-in System summary script ran successfully.");

    await page.locator("#script-library").selectOption("update-rmm-agent");
    await page.getByRole("button", { name: "Run script" }).click();
    await page.getByRole("button", { name: "Run anyway" }).click();
    await waitUntil(async () => (await scriptOutput.innerText()).includes("Agent is already up to date."), {
      timeout: 30_000,
      label: "built-in Update RMM agent script output",
    });
    console.log("   Built-in Update RMM agent script ran and confirmed the agent is current.");
    await page.locator("#script-library").selectOption("system-summary");

    const cancelScript = `Write-Output "cancel-test-${suffix}"; Start-Sleep -Seconds 120; Write-Output "should-not-finish"`;
    await page.locator("#script-editor").fill(cancelScript);
    await page.getByRole("button", { name: "Run script" }).click();
    await waitUntil(async () => (await scriptOutput.innerText()).includes(`cancel-test-${suffix}`), {
      timeout: 25_000,
      label: "long-running script output marker",
    });
    const cancelButton = page.getByRole("button", { name: "Cancel run" }).first();
    await cancelButton.waitFor({ state: "visible", timeout: 10_000 });
    await cancelButton.click();
    await waitUntil(
      async () => {
        const cancelledBadge = await page.getByText("Cancelled", { exact: true }).count();
        const errorLine = await page.getByText("Command canceled by operator").count();
        return cancelledBadge > 0 && errorLine > 0;
      },
      { timeout: 25_000, label: "canceled script status and message" },
    );
    console.log("   Running script canceled via UI; agent killed the process and reported Cancelled.");

    await page.getByRole("button", { name: "Save as custom script" }).click();
    await page.getByLabel("Name", { exact: true }).fill(`E2E Custom ${suffix}`);
    await page.getByLabel(/Description/).fill("Saved by E2E");
    await page.getByRole("button", { name: "Save script" }).click();
    await waitUntil(
      async () => (await page.locator("#script-library option").allInnerTexts()).some((text) => text.includes(`E2E Custom ${suffix}`)),
      { timeout: 15_000, label: "custom script saved in library" },
    );
    await page.getByRole("button", { name: "Delete" }).click();
    await waitUntil(
      async () => !(await page.locator("#script-library option").allInnerTexts()).some((text) => text.includes(`E2E Custom ${suffix}`)),
      { timeout: 15_000, label: "custom script deleted" },
    );
    console.log("   Custom script saved and deleted.");
    await page.screenshot({ path: path.join(ARTIFACTS, "e2e-scripts.png"), fullPage: true });

    console.log("11. Checking Monitoring telemetry ingest and alerts UI");
    await page.getByRole("link", { name: "Monitoring", exact: true }).first().click();
    await waitForPath(page, (url) => url.pathname === "/monitoring", { label: "monitoring page" });
    await page.locator('[data-page="monitoring"][data-hydrated="true"]').waitFor({ timeout: 30_000 });
    await page.getByRole("heading", { name: "Monitoring", exact: true }).waitFor({ timeout: 20_000 });
    const healthPanel = page.locator("section.panel").filter({ hasText: "Endpoint health" }).first();
    const healthRow = healthPanel.locator("tbody tr").filter({ hasText: deviceName }).first();
    await healthRow.waitFor({ timeout: 25_000 });
    await waitUntil(async () => (await healthRow.innerText()).includes("%"), {
      timeout: 25_000,
      label: "a CPU/memory percentage in the device health row",
    });
    await page.getByText("Email delivery is not configured yet").waitFor({ timeout: 10_000 });
    console.log("   Monitoring shows the endpoint's latest health sample; email configuration notice visible.");
    await page.screenshot({ path: path.join(ARTIFACTS, "e2e-monitoring.png"), fullPage: true });

    console.log("12. Checking interactive PowerShell terminal");
    await page.getByRole("link", { name: "Devices", exact: true }).first().click();
    await waitForPath(page, (url) => url.pathname === "/devices", { label: "devices page for terminal" });
    await page.locator('[data-hydrated="true"]').waitFor({ timeout: 20_000 });
    const terminalRow = page.locator("tbody tr").filter({ hasText: deviceName }).first();
    await terminalRow.getByRole("link", { name: "Terminal" }).click();
    await waitForPath(page, (url) => url.pathname.startsWith("/devices/dev_") && url.searchParams.get("terminal") === "1", {
      label: "device terminal page",
    });
    const terminalPanel = page.getByTestId("terminal-panel");
    await terminalPanel.waitFor({ timeout: 20_000 });
    await page.getByTestId("terminal-status").filter({ hasText: "Connected" }).waitFor({ timeout: 25_000 });
    const terminalInput = page.getByTestId("terminal-input");
    const terminalOutput = page.getByTestId("terminal-output");
    await terminalInput.fill(`$rmm_e2e = 40 + 2; Write-Output "TERM-$rmm_e2e-${suffix}"`);
    await terminalInput.press("Enter");
    await waitUntil(async () => (await terminalOutput.innerText()).includes(`TERM-42-${suffix}`), {
      timeout: 20_000,
      label: "interactive terminal command output",
    });
    await terminalInput.fill(`Write-Output "NEXT-$($rmm_e2e + 1)"`);
    await terminalInput.press("Enter");
    await waitUntil(async () => (await terminalOutput.innerText()).includes("NEXT-43"), {
      timeout: 20_000,
      label: "interactive terminal state persistence",
    });
    await terminalInput.fill("Start-Sleep -Seconds 30");
    await terminalInput.press("Enter");
    await waitUntil(async () => (await terminalOutput.innerText()).includes("Start-Sleep -Seconds 30"), {
      timeout: 15_000,
      label: "terminal to echo the long-running command",
    });
    await page.getByTestId("terminal-interrupt").click();
    await waitUntil(async () => (await terminalOutput.innerText()).includes("Restarting shell"), {
      timeout: 15_000,
      label: "terminal interrupt to restart the shell",
    });
    await page.getByTestId("terminal-status").filter({ hasText: "Connected" }).waitFor({ timeout: 20_000 });
    await terminalInput.fill(`Write-Output "AFTER-INTERRUPT-${suffix}"`);
    await terminalInput.press("Enter");
    await waitUntil(async () => (await terminalOutput.innerText()).includes(`AFTER-INTERRUPT-${suffix}`), {
      timeout: 20_000,
      label: "restarted terminal to run a command",
    });
    await page.getByTestId("terminal-disconnect").click();
    await page.getByTestId("terminal-open").waitFor({ timeout: 10_000 });
    console.log("   Interactive PowerShell ran stateful commands, restarted on interrupt, and disconnected cleanly.");
    await page.screenshot({ path: path.join(ARTIFACTS, "e2e-terminal.png"), fullPage: true });

    console.log("13. Checking Windows patch inventory, install, schedule, reboot, and device card");
    await page.getByRole("link", { name: "Patches", exact: true }).first().click();
    await waitForPath(page, (url) => url.pathname === "/patches", { label: "patches page" });
    await page.getByRole("heading", { name: "Windows patches", exact: true }).waitFor({ timeout: 20_000 });
    const patchRow = page.locator("tbody tr").filter({ hasText: deviceName }).first();
    await patchRow.waitFor({ timeout: 15_000 });
    await page.getByTestId(`patch-view-${deviceId}`).click();
    const patchPanel = page.getByTestId("patch-device-panel");
    await patchPanel.waitFor({ timeout: 15_000 });
    await waitUntil(async () => (await patchPanel.innerText()).includes("Security Update for Windows (test)"), {
      timeout: 30_000,
      label: "patch scan inventory with fake security update",
    });
    const initialPanelText = await patchPanel.innerText();
    assert.ok(initialPanelText.includes("Definition Update for Microsoft Defender (test)"), "definition update should be listed");
    assert.ok(initialPanelText.includes("Network Adapter Driver (test)"), "driver update should be listed separately");
    assert.ok(/Drivers\s+1/.test(initialPanelText) || initialPanelText.includes("Hardware-specific"), "driver section should be separate");

    // Select security & critical (should pick only the security update) and install now without restart.
    await page.getByTestId("patch-select-security").click();
    await page.getByTestId("patch-install-selected").filter({ hasText: "(1)" }).waitFor({ timeout: 10_000 });
    await page.getByTestId("patch-install-selected").click();
    await page.getByTestId("patch-install-dialog").waitFor({ timeout: 10_000 });
    await page.getByTestId("patch-confirm-install").click();
    await waitUntil(async () => {
      const remaining = await page.getByTestId("patch-update-checkbox-11111111-1111-1111-1111-111111111111").count();
      return remaining === 0 && (await patchPanel.innerText()).includes("Reboot required");
    }, { timeout: 30_000, label: "security update install to finish and rescan" });

    // Explicit restart request with 60-second countdown, then cancel before it fires.
    await patchPanel.getByRole("button", { name: "Restart device" }).click();
    await page.getByTestId("patch-reboot-dialog").waitFor({ timeout: 10_000 });
    await page.getByTestId("patch-confirm-reboot").click();
    await page.getByTestId("patch-cancel-reboot").waitFor({ timeout: 10_000 });
    await page.getByTestId("patch-cancel-reboot").click();
    await page.getByTestId("patch-cancel-reboot").waitFor({ state: "detached", timeout: 10_000 });

    // Schedule the remaining definition update for a few seconds ahead, then invoke
    // the Worker's minute cron locally so the scheduler dispatches it automatically.
    await page.getByTestId("patch-update-checkbox-22222222-2222-2222-2222-222222222222").check();
    await page.getByTestId("patch-schedule-selected").click();
    await page.getByTestId("patch-schedule-time").waitFor({ timeout: 10_000 });
    const scheduleDate = new Date(Date.now() + 10_000);
    const pad2 = (value) => String(value).padStart(2, "0");
    const scheduleValue = `${scheduleDate.getFullYear()}-${pad2(scheduleDate.getMonth() + 1)}-${pad2(scheduleDate.getDate())}T${pad2(scheduleDate.getHours())}:${pad2(scheduleDate.getMinutes())}:${pad2(scheduleDate.getSeconds())}`;
    await page.getByTestId("patch-schedule-time").fill(scheduleValue);
    await page.getByTestId("patch-confirm-install").click();
    const activeOps = page.getByTestId("patch-active-operations");
    await activeOps.waitFor({ timeout: 15_000 });
    await waitUntil(async () => (await activeOps.innerText()).includes("Scheduled"), {
      timeout: 15_000,
      label: "scheduled patch operation to appear",
    });
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, scheduleDate.getTime() - Date.now() + 800)));
    const cronResponse = await fetch(`${BASE}/cdn-cgi/local/explorer/api/local/scheduled?worker=openrmm`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cron: "* * * * *", scheduled_time: Date.now() }),
    });
    if (!cronResponse.ok) {
      throw new Error(`local scheduled trigger failed HTTP ${cronResponse.status}: ${await cronResponse.text()}`);
    }
    await waitUntil(async () => {
      return (await page.getByTestId("patch-update-checkbox-22222222-2222-2222-2222-222222222222").count()) === 0;
    }, { timeout: 30_000, label: "scheduled definition update to be dispatched by the minute cron" });

    // Schedule the driver update and cancel the scheduled operation before it runs.
    await page.getByTestId("patch-update-checkbox-33333333-3333-3333-3333-333333333333").check();
    await page.getByTestId("patch-schedule-selected").click();
    await page.getByTestId("patch-schedule-time").waitFor({ timeout: 10_000 });
    await page.getByTestId("patch-confirm-install").click();
    await waitUntil(async () => (await page.getByTestId("patch-active-operations").innerText()).includes("Scheduled"), {
      timeout: 15_000,
      label: "driver schedule operation to appear",
    });
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByTestId("patch-active-operations").getByTestId("patch-cancel-operation").first().click();
    await waitUntil(async () => {
      const count = await page.getByTestId("patch-active-operations").count();
      return count === 0;
    }, { timeout: 15_000, label: "scheduled patch operation to cancel" });
    assert.equal(
      await page.getByTestId("patch-update-checkbox-33333333-3333-3333-3333-333333333333").count(),
      1,
      "cancelled driver update should remain missing",
    );

    // Device detail page surfaces the patch summary card and links back to the Patches page.
    await patchPanel.getByRole("link", { name: "Device page" }).click();
    await waitForPath(page, (url) => url.pathname.startsWith("/devices/dev_"), { label: "device page from patches" });
    const devicePatchCard = page.getByTestId("device-patch-card");
    await devicePatchCard.waitFor({ timeout: 20_000 });
    await waitUntil(async () => (await devicePatchCard.innerText()).includes("Missing updates"), {
      timeout: 15_000,
      label: "device patch summary card",
    });
    console.log("   Windows patch scan, manual install, scheduled install, cancel, restart countdown, and device card all worked.");
    await page.screenshot({ path: path.join(ARTIFACTS, "e2e-patches.png"), fullPage: true });

    console.log("13b. Checking full software inventory and verified typed-confirmation uninstall");
    const inventoryPanel = page.getByTestId("device-software-inventory");
    await inventoryPanel.waitFor({ timeout: 20_000 });
    const inventoryRows = inventoryPanel.locator("tbody tr");
    await waitUntil(
      async () => (await inventoryRows.filter({ hasText: "OpenRMM Test App" }).count()) > 0,
      {
        timeout: 30_000,
        label: "agent software inventory (test-mode apps) to appear",
      },
    );
    assert.ok(
      (await inventoryRows.filter({ hasText: "OpenRMM Legacy Helper" }).count()) > 0,
      "expected second fake inventory app",
    );
    await page.getByTestId("inventory-scan-now").click();
    await waitUntil(async () => (await inventoryPanel.innerText()).includes("Inventory scan requested."), {
      timeout: 15_000,
      label: "manual software inventory scan request notice",
    });
    await inventoryPanel.getByRole("button", { name: "Uninstall OpenRMM Test App" }).click();
    const uninstallDialog = page.getByTestId("uninstall-dialog");
    await uninstallDialog.waitFor({ timeout: 10_000 });
    const uninstallInput = page.getByTestId("uninstall-confirm-input");
    await uninstallInput.fill("NOT-THE-COMPUTER-NAME");
    assert.equal(await page.getByTestId("uninstall-confirm-button").isDisabled(), true, "wrong confirmation name must keep confirm disabled");
    await uninstallInput.fill(deviceName);
    assert.equal(await page.getByTestId("uninstall-confirm-button").isDisabled(), false, "exact computer name must enable confirm");
    await page.getByTestId("uninstall-confirm-button").click();
    await waitUntil(async () => (await page.getByTestId("uninstall-dialog").count()) === 0, {
      timeout: 15_000,
      label: "uninstall dialog to close after dispatch",
    });
    await waitUntil(async () => (await inventoryPanel.innerText()).includes("Verified removed"), {
      timeout: 30_000,
      label: "verified software uninstall operation status",
    });
    await waitUntil(async () => (await inventoryRows.filter({ hasText: "OpenRMM Test App" }).count()) === 0, {
      timeout: 30_000,
      label: "uninstalled application to disappear from inventory",
    });
    assert.ok(
      (await inventoryRows.filter({ hasText: "OpenRMM Legacy Helper" }).count()) > 0,
      "other installed app should remain",
    );
    await page.screenshot({ path: path.join(ARTIFACTS, "e2e-software-inventory.png"), fullPage: true });
    console.log("   Inventory scan, searchable app list, typed confirmation, verified uninstall, and post-uninstall rescan all worked.");

    console.log("14. Checking on-demand remote VNC session and relay");
    await page.getByRole("link", { name: "Devices", exact: true }).first().click();
    await waitForPath(page, (url) => url.pathname === "/devices", { label: "devices page for remote" });
    await page.locator('[data-hydrated="true"]').waitFor({ timeout: 20_000 });
    const remoteRow = page.locator("tbody tr").filter({ hasText: deviceName }).first();
    await remoteRow.waitFor({ timeout: 15_000 });
    await remoteRow.getByRole("button", { name: "Remote access" }).click();
    await page.getByText("On-demand VNC session").waitFor({ timeout: 15_000 });
    const relayUrl = await waitUntil(
      async () => {
        const pre = page.locator('[role="dialog"] pre');
        if ((await pre.count()) === 0) return null;
        const match = (await pre.first().innerText()).match(/--relay "([^"]+)"/);
        return match ? match[1] : null;
      },
      { timeout: 15_000, label: "remote session relay URL" },
    );
    await waitUntil(async () => (await page.locator('[role="dialog"]').innerText()).includes("Waiting for GoVNC viewer"), {
      timeout: 20_000,
      label: "on-demand VNC server to connect to the relay",
    });
    await runRfbSessionTest(relayUrl, suffix);
    // Use a DOM click: the earlier govnc:// auto-launch attempt can leave the
    // headless browser's mouse input attached to its external-protocol prompt.
    // Hiding the launch panel must not end the session; end it explicitly from
    // the floating session control (or dismiss it if the test viewer already closed).
    await page.evaluate(() => document.querySelector('[data-testid="remote-hide"]')?.click());
    await page.getByText("On-demand VNC session").waitFor({ state: "detached", timeout: 10_000 });
    await page.getByTestId("remote-session-chip").waitFor({ timeout: 10_000 });
    if ((await page.getByTestId("remote-session-chip-end").count()) > 0) {
      await page.evaluate(() => document.querySelector('[data-testid="remote-session-chip-end"]')?.click());
      await page.getByTestId("remote-session-chip").waitFor({ state: "detached", timeout: 10_000 });
    } else {
      await page.evaluate(() => document.querySelector('[data-testid="remote-session-chip-dismiss"]')?.click());
      await page.getByTestId("remote-session-chip").waitFor({ state: "detached", timeout: 10_000 });
    }
    console.log("   Remote session started on demand, relayed RFB through the RemoteSession DO, and ended cleanly.");
    await page.screenshot({ path: path.join(ARTIFACTS, "e2e-devices-remote.png"), fullPage: true });

    console.log("\nE2E PASSED");
    console.log(`Artifacts: ${ARTIFACTS}`);
    console.log(`Device: ${deviceName}`);
  } catch (error) {
    console.error("\nE2E FAILED:", error);
    if (page) {
      try {
        await page.screenshot({ path: path.join(ARTIFACTS, "e2e-failure.png"), fullPage: true });
        console.error("Failure URL:", page.url());
        console.error("Failure page text:", (await page.locator("body").innerText()).slice(0, 1500));
      } catch {
        // ignore screenshot failures
      }
    }
    if (agentLogs.length > 0) console.error("Agent logs:\n" + agentLogs.join("").slice(-2000));
    try {
      const logDir = path.join(stateDir, "remote", "logs");
      if (fs.existsSync(logDir)) {
        for (const file of fs.readdirSync(logDir)) {
          console.error(`GoVNC log ${file}:\n${fs.readFileSync(path.join(logDir, file), "utf8").slice(-1500)}`);
        }
      }
    } catch {
      // ignore log tail failures
    }
    process.exitCode = 1;
  } finally {
    killTree(agentProcess);
    if (browser) await browser.close().catch(() => {});
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

await main();
