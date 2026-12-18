import { sha256Hex } from "#/server/gateway/crypto";

export interface RateLimitRule {
  /** Window length in seconds. */
  windowSeconds: number;
  /** Maximum requests allowed in the window. */
  max: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

export function clientIp(source: Request | Headers): string {
  const headers = source instanceof Headers ? source : source.headers;
  return (
    headers.get("cf-connecting-ip")?.trim() ||
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

export async function hashedRateLimitKey(scope: string, value: string): Promise<string> {
  return `rmm:${scope}:${await sha256Hex(value.trim().toLowerCase())}`;
}

/**
 * Atomically consume one request from a D1-backed fixed-window counter.
 * Shares the `rate_limit` table with Better Auth (`rateLimit.storage = "database"`).
 */
export async function consumeRateLimit(
  env: Env,
  key: string,
  rule: RateLimitRule,
  nowMs = Date.now(),
): Promise<RateLimitDecision> {
  const windowMs = Math.max(1, rule.windowSeconds) * 1000;
  const cutoff = nowMs - windowMs;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limit (key, count, last_request)
     VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN rate_limit.last_request <= ? THEN 1 ELSE rate_limit.count + 1 END,
       last_request = CASE WHEN rate_limit.last_request <= ? THEN ? ELSE rate_limit.last_request END
     RETURNING count, last_request`,
  )
    .bind(key, nowMs, cutoff, cutoff, nowMs)
    .first<{ count: number; last_request: number }>();

  if (!row) return { allowed: true, retryAfterSeconds: 0 };
  if (row.count <= rule.max) return { allowed: true, retryAfterSeconds: 0 };
  return {
    allowed: false,
    retryAfterSeconds: Math.max(1, Math.ceil((row.last_request + windowMs - nowMs) / 1000)),
  };
}

export function tooManyRequests(decision: RateLimitDecision, message = "Too many requests. Please try again later."): Response {
  return new Response(JSON.stringify({ error: "rate_limited", message }), {
    status: 429,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": String(decision.retryAfterSeconds),
    },
  });
}

const LOGIN_FAILURE_WINDOW_SECONDS = 15 * 60;
const LOGIN_FAILURE_MAX = 8;

async function loginFailureKey(email: string): Promise<string> {
  return hashedRateLimitKey("login-fail", email);
}

export async function getLoginLockout(
  env: Env,
  email: string,
  nowMs = Date.now(),
): Promise<{ locked: boolean; retryAfterSeconds: number; failures: number }> {
  const key = await loginFailureKey(email);
  const row = await env.DB.prepare("SELECT count, last_request FROM rate_limit WHERE key = ?")
    .bind(key)
    .first<{ count: number; last_request: number }>();
  if (!row) return { locked: false, retryAfterSeconds: 0, failures: 0 };
  const windowMs = LOGIN_FAILURE_WINDOW_SECONDS * 1000;
  if (nowMs - row.last_request >= windowMs) {
    return { locked: false, retryAfterSeconds: 0, failures: 0 };
  }
  const locked = row.count >= LOGIN_FAILURE_MAX;
  return {
    locked,
    failures: row.count,
    retryAfterSeconds: locked ? Math.max(1, Math.ceil((row.last_request + windowMs - nowMs) / 1000)) : 0,
  };
}

export async function recordLoginFailure(env: Env, email: string, nowMs = Date.now()): Promise<void> {
  const key = await loginFailureKey(email);
  const windowMs = LOGIN_FAILURE_WINDOW_SECONDS * 1000;
  const cutoff = nowMs - windowMs;
  await env.DB.prepare(
    `INSERT INTO rate_limit (key, count, last_request)
     VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE
         WHEN rate_limit.last_request <= ? OR rate_limit.count >= ? THEN 1
         ELSE rate_limit.count + 1
       END,
       last_request = CASE
         WHEN rate_limit.last_request <= ? OR rate_limit.count >= ? THEN ?
         ELSE rate_limit.last_request
       END`,
  )
    .bind(key, nowMs, cutoff, LOGIN_FAILURE_MAX, cutoff, LOGIN_FAILURE_MAX, nowMs)
    .run();
}

export async function clearLoginFailures(env: Env, email: string): Promise<void> {
  const key = await loginFailureKey(email);
  await env.DB.prepare("DELETE FROM rate_limit WHERE key = ?").bind(key).run();
}
