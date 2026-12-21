const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export interface RealtimeTicketClaims {
  scope: "realtime";
  tenantId: string;
  userId: string;
  exp: number;
}

export async function mintRealtimeTicket(
  secret: string,
  claims: Omit<RealtimeTicketClaims, "exp" | "scope">,
  ttlSeconds = 300,
): Promise<string> {
  const body: RealtimeTicketClaims = {
    ...claims,
    scope: "realtime",
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const payload = bytesToBase64Url(encoder.encode(JSON.stringify(body)));
  const key = await importHmacKey(secret);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  return `${payload}.${bytesToBase64Url(signature)}`;
}

export async function verifyRealtimeTicket(
  secret: string,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<RealtimeTicketClaims | null> {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return null;

  try {
    const key = await importHmacKey(secret);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlToBytes(signature) as unknown as BufferSource,
      encoder.encode(payload),
    );
    if (!valid) return null;
    const parsed = JSON.parse(decoder.decode(base64UrlToBytes(payload))) as Partial<RealtimeTicketClaims>;
    if (
      parsed.scope !== "realtime" ||
      typeof parsed.tenantId !== "string" ||
      typeof parsed.userId !== "string" ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= nowSeconds
    ) {
      return null;
    }
    return { scope: "realtime", tenantId: parsed.tenantId, userId: parsed.userId, exp: parsed.exp };
  } catch {
    return null;
  }
}

export interface RemoteTicketClaims {
  scope: "remote";
  sessionId: string;
  tenantId: string;
  userId: string;
  exp: number;
}

export async function mintRemoteTicket(
  secret: string,
  claims: Omit<RemoteTicketClaims, "exp" | "scope">,
  ttlSeconds: number,
): Promise<string> {
  const body: RemoteTicketClaims = {
    ...claims,
    scope: "remote",
    exp: Math.floor(Date.now() / 1000) + Math.max(1, ttlSeconds),
  };
  const payload = bytesToBase64Url(encoder.encode(JSON.stringify(body)));
  const key = await importHmacKey(secret);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  return `${payload}.${bytesToBase64Url(signature)}`;
}

export async function verifyRemoteTicket(
  secret: string,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<RemoteTicketClaims | null> {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return null;
  try {
    const key = await importHmacKey(secret);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlToBytes(signature) as unknown as BufferSource,
      encoder.encode(payload),
    );
    if (!valid) return null;
    const parsed = JSON.parse(decoder.decode(base64UrlToBytes(payload))) as Partial<RemoteTicketClaims>;
    if (
      parsed.scope !== "remote" ||
      typeof parsed.sessionId !== "string" ||
      typeof parsed.tenantId !== "string" ||
      typeof parsed.userId !== "string" ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= nowSeconds
    ) {
      return null;
    }
    return {
      scope: "remote",
      sessionId: parsed.sessionId,
      tenantId: parsed.tenantId,
      userId: parsed.userId,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export interface SoftwareDownloadClaims {
  scope: "software_download";
  versionId: string;
  tenantId: string;
  deviceId: string;
  exp: number;
}

export async function mintSoftwareDownloadToken(
  secret: string,
  claims: Omit<SoftwareDownloadClaims, "exp" | "scope">,
  ttlSeconds = 6 * 60 * 60,
): Promise<string> {
  const body: SoftwareDownloadClaims = {
    ...claims,
    scope: "software_download",
    exp: Math.floor(Date.now() / 1000) + Math.max(1, ttlSeconds),
  };
  const payload = bytesToBase64Url(encoder.encode(JSON.stringify(body)));
  const key = await importHmacKey(secret);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  return `${payload}.${bytesToBase64Url(signature)}`;
}

export async function verifySoftwareDownloadToken(
  secret: string,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<SoftwareDownloadClaims | null> {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return null;
  try {
    const key = await importHmacKey(secret);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlToBytes(signature) as unknown as BufferSource,
      encoder.encode(payload),
    );
    if (!valid) return null;
    const parsed = JSON.parse(decoder.decode(base64UrlToBytes(payload))) as Partial<SoftwareDownloadClaims>;
    if (
      parsed.scope !== "software_download" ||
      typeof parsed.versionId !== "string" ||
      typeof parsed.tenantId !== "string" ||
      typeof parsed.deviceId !== "string" ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= nowSeconds
    ) {
      return null;
    }
    return {
      scope: "software_download",
      versionId: parsed.versionId,
      tenantId: parsed.tenantId,
      deviceId: parsed.deviceId,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export interface TerminalTicketClaims {
  scope: "terminal";
  terminalId: string;
  deviceId: string;
  tenantId: string;
  userId: string;
  engine: "auto" | "powershell" | "bash";
  exp: number;
}

export async function mintTerminalTicket(
  secret: string,
  claims: Omit<TerminalTicketClaims, "exp" | "scope">,
  ttlSeconds = 300,
): Promise<string> {
  const body: TerminalTicketClaims = {
    ...claims,
    scope: "terminal",
    exp: Math.floor(Date.now() / 1000) + Math.max(1, ttlSeconds),
  };
  const payload = bytesToBase64Url(encoder.encode(JSON.stringify(body)));
  const key = await importHmacKey(secret);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  return `${payload}.${bytesToBase64Url(signature)}`;
}

export async function verifyTerminalTicket(
  secret: string,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<TerminalTicketClaims | null> {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return null;
  try {
    const key = await importHmacKey(secret);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlToBytes(signature) as unknown as BufferSource,
      encoder.encode(payload),
    );
    if (!valid) return null;
    const parsed = JSON.parse(decoder.decode(base64UrlToBytes(payload))) as Partial<TerminalTicketClaims>;
    if (
      parsed.scope !== "terminal" ||
      typeof parsed.terminalId !== "string" ||
      typeof parsed.deviceId !== "string" ||
      typeof parsed.tenantId !== "string" ||
      typeof parsed.userId !== "string" ||
      (parsed.engine !== "auto" && parsed.engine !== "powershell" && parsed.engine !== "bash") ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= nowSeconds
    ) {
      return null;
    }
    return {
      scope: "terminal",
      terminalId: parsed.terminalId,
      deviceId: parsed.deviceId,
      tenantId: parsed.tenantId,
      userId: parsed.userId,
      engine: parsed.engine,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

export function randomToken(bytes = 32): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return bytesToBase64Url(buffer);
}

/** Length-independent comparison for hex digests of equal length. */
export function timingSafeEqualText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
