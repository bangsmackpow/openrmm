import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { organization, twoFactor } from "better-auth/plugins";
import { defaultRoles, memberAc } from "better-auth/plugins/organization/access";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import * as schema from "#/db/schema";
import { getDb } from "#/lib/db";
import { sendPasswordResetEmail, sendVerificationEmail } from "#/server/security/email";
import {
  clearLoginFailures,
  getLoginLockout,
  recordLoginFailure,
} from "#/server/security/rate-limit";

let authInstance: ReturnType<typeof createAuth> | undefined;

function requestHeader(headers: unknown, name: string): string {
  if (!headers) return "";
  if (headers instanceof Headers) return headers.get(name)?.trim() ?? "";
  if (typeof headers === "object") {
    const record = headers as Record<string, unknown>;
    const value = record[name] ?? record[name.toLowerCase()];
    if (typeof value === "string") return value.trim();
    if (Array.isArray(value) && typeof value[0] === "string") return value[0].trim();
  }
  return "";
}

function isFailedAuthResult(returned: unknown): boolean {
  if (!returned) return false;
  if (returned instanceof APIError) return true;
  if (returned instanceof Error) return true;
  if (typeof returned !== "object") return false;
  const candidate = returned as { statusCode?: unknown; code?: unknown };
  return typeof candidate.statusCode === "string" || typeof candidate.statusCode === "number";
}

function createAuth() {
  const db = getDb();

  return betterAuth({
    appName: "OpenRMM",
    secret: env.BETTER_AUTH_SECRET,
    ...(env.BETTER_AUTH_URL ? { baseURL: env.BETTER_AUTH_URL } : {}),
    database: drizzleAdapter(db, { provider: "sqlite", schema }),
    advanced: {
      // Cloudflare overwrites cf-connecting-ip at the edge; never trust arbitrary
      // x-forwarded-for values from clients.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    session: {
      // Bearer session tokens currently live in D1 (Better Auth does not hash
      // them), so cap lifetime and rotate on a much shorter interval. Combine
      // with tightly scoped D1 credentials and regular cleanup.
      expiresIn: 60 * 60 * 12,
      updateAge: 60 * 60,
      freshAge: 60 * 10,
      // Access assurance requires immediate session revocation: skip Better
      // Auth's cookie cache so every authenticated request checks the D1
      // session row (revoked/expired sessions are rejected right away).
      cookieCache: {
        enabled: false,
      },
    },
    rateLimit: {
      enabled: true,
      // Durable across Worker isolates, unlike the default in-memory store.
      storage: "database",
      window: 60,
      max: 120,
      customRules: {
        "/sign-in/email": { window: 60, max: 10 },
        "/sign-up/email": { window: 60 * 60, max: 10 },
        "/change-password": { window: 15 * 60, max: 5 },
        "/two-factor/enable": { window: 15 * 60, max: 10 },
        "/two-factor/disable": { window: 15 * 60, max: 5 },
        "/two-factor/verify-totp": { window: 60, max: 10 },
        "/two-factor/verify-backup-code": { window: 60, max: 10 },
        "/request-password-reset": { window: 15 * 60, max: 5 },
        "/reset-password": { window: 15 * 60, max: 10 },
        "/send-verification-email": { window: 15 * 60, max: 5 },
        "/verify-email": { window: 15 * 60, max: 10 },
        "/organization/create": { window: 60 * 60, max: 10 },
        "/organization/invite-member": { window: 60 * 60, max: 30 },
      },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      resetPasswordTokenExpiresIn: 60 * 60,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }) => {
        await sendPasswordResetEmail(env, {
          to: user.email,
          name: user.name,
          url,
        });
      },
    },
    emailVerification: {
      expiresIn: 60 * 60,
      sendOnSignUp: false,
      autoSignInAfterVerification: false,
      sendVerificationEmail: async ({ user, url }) => {
        await sendVerificationEmail(env, {
          to: user.email,
          name: user.name,
          url,
        });
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user, context) => {
            // First account bootstraps the console. Additional accounts can only
            // be created with the unguessable invitation id from a pending
            // invitation for that exact email address (sent by the accept page).
            const anyUser = await db.select({ id: schema.user.id }).from(schema.user).limit(1);
            if (anyUser.length === 0) return { data: user };
            const email = String(user.email ?? "").trim().toLowerCase();
            if (!email) return false;
            const inviteId = requestHeader(context?.headers, "x-invite-id");
            if (!inviteId) return false;
            const invitation = await env.DB.prepare(
              `SELECT id FROM invitation
                WHERE id = ? AND lower(email) = ? AND status = 'pending' AND expires_at > ?
                LIMIT 1`,
            )
              .bind(inviteId, email, Date.now())
              .first<{ id: string }>();
            return invitation ? { data: user } : false;
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-in/email") return;
        const email = String((ctx.body as { email?: unknown } | undefined)?.email ?? "")
          .trim()
          .toLowerCase();
        if (!email) return;
        const lockout = await getLoginLockout(env, email);
        if (lockout.locked) {
          throw new APIError("TOO_MANY_REQUESTS", {
            message: `Too many failed sign-in attempts. Try again in ${Math.ceil(lockout.retryAfterSeconds / 60)} minute(s).`,
            code: "ACCOUNT_TEMPORARILY_LOCKED",
          });
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-in/email") return;
        const email = String((ctx.body as { email?: unknown } | undefined)?.email ?? "")
          .trim()
          .toLowerCase();
        if (!email) return;
        const returned = ctx.context.returned;
        if (isFailedAuthResult(returned)) {
          const statusCode =
            returned && typeof returned === "object" && "statusCode" in returned
              ? String((returned as { statusCode?: unknown }).statusCode ?? "")
              : "";
          // Do not extend a lock while the account is already rate limited.
          if (statusCode === "TOO_MANY_REQUESTS" || statusCode === "429") return;
          await recordLoginFailure(env, email);
          return;
        }
        await clearLoginFailures(env, email);
      }),
    },
    plugins: [
      organization({
        creatorRole: "owner",
        membershipLimit: 100,
        invitationExpiresIn: 7 * 24 * 60 * 60,
        roles: {
          // Read-only role for customer viewers/auditors. Operational
          // permissions are enforced in server/authz.ts; Better Auth only
          // needs to accept the role for invitations/member updates.
          ...defaultRoles,
          viewer: memberAc,
        },
      }),
      twoFactor({
        issuer: "OpenRMM",
        accountLockout: {
          enabled: true,
          maxFailedAttempts: 5,
          durationSeconds: 15 * 60,
        },
      }),
      // Must be last so Better Auth can attach cookies to TanStack server-function responses.
      tanstackStartCookies(),
    ],
  });
}

export function getAuth() {
  authInstance ??= createAuth();
  return authInstance;
}
