import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { organization, twoFactor } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import * as schema from "#/db/schema";
import { getDb } from "#/lib/db";

let authInstance: ReturnType<typeof createAuth> | undefined;

function createAuth() {
  const db = getDb();

  return betterAuth({
    secret: env.BETTER_AUTH_SECRET,
    ...(env.BETTER_AUTH_URL ? { baseURL: env.BETTER_AUTH_URL } : {}),
    database: drizzleAdapter(db, { provider: "sqlite", schema }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
    },
    databaseHooks: {
      user: {
        create: {
          // Single-admin MVP: public sign-up is only open until the first account exists.
          // Invitations/SSO will replace this when additional tiers are introduced.
          before: async (user) => {
            // First account bootstraps the console. Additional accounts can only
            // be created when a workspace owner/admin has a pending invitation
            // for that email address.
            const anyUser = await db.select({ id: schema.user.id }).from(schema.user).limit(1);
            if (anyUser.length === 0) return { data: user };
            const email = String(user.email ?? "").trim().toLowerCase();
            if (!email) return false;
            const invitation = await env.DB.prepare(
              "SELECT id FROM invitation WHERE lower(email) = ? AND status = 'pending' AND expires_at > ? LIMIT 1",
            )
              .bind(email, Date.now())
              .first<{ id: string }>();
            return invitation ? { data: user } : false;
          },
        },
      },
    },
    plugins: [
      organization({
        creatorRole: "owner",
        membershipLimit: 100,
        invitationExpiresIn: 7 * 24 * 60 * 60,
      }),
      twoFactor(),
      // Must be last so Better Auth can attach cookies to TanStack server-function responses.
      tanstackStartCookies(),
    ],
  });
}

export function getAuth() {
  authInstance ??= createAuth();
  return authInstance;
}
