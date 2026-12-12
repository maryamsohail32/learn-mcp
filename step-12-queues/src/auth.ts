// Better Auth, the sign-in server for this MCP server. This config
// is unchanged since step 04 (see the git history of the earlier
// steps for its full story); step 07's tenancy work lives in
// src/tenant-context.ts, src/router.ts and src/members.ts, which
// read the tables this config creates.
//
// One auth instance per request, built from that request's env, because
// the D1 binding and the secrets arrive with env. Nothing is kept in
// module scope.
//
// What this config does, piece by piece:
// - database: Kysely over the D1 binding (AUTH_DB). D1 holds only auth
//   data: users, sessions, organizations, members, OAuth clients and
//   tokens. The business data (sales) stays in Neon, as step 05
//   teaches: sign-in data and business data live in different stores.
//   ({ db, type }) is the documented Kysely setup, and it is also the
//   form the Better Auth CLI understands when it generates or runs
//   migrations.
// - emailAndPassword: the sign-in method. No social login in this step,
//   so a user is just an email and a password they choose on the
//   sign-in page. Email verification is off: this is a small internal
//   server, and the defence is about the OAuth flow, not email delivery.
// - jwt(): the signing keys for access tokens. The MCP plugin needs it,
//   and requireMcpAuth verifies tokens against its JWKS. Its /token
//   route is disabled (disabledPaths) so browsers never get a session
//   JWT signed with the same key as access tokens.
// - organization(): every user belongs to a company (a tenant) with a
//   role, member or admin. Users may NOT create companies themselves
//   (allowUserToCreateOrganization: false); the server creates one
//   personal company per user, see src/org.ts.
// - mcp(): this server becomes an OAuth 2.1 authorization server and a
//   protected resource for MCP clients. resource is the /mcp URL the
//   tokens are bound to. CIMD is the preferred client identity; DCR is
//   enabled only as the fallback the spec still allows, because
//   ChatGPT's client still registers dynamically.
// - cimd(): Client ID Metadata Documents, pinned to the MCP 2026-07-28
//   profile, fetched with the Workers-safe transport in
//   src/oauth-network.ts.
// - databaseHooks: after a user is created, make their personal company
//   (best effort; the /mcp wrapper in src/index.ts does the same check
//   lazily, so the invariant holds even if the hook ever fails).

import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { workersCimdFetch } from "./oauth-network";
import { ensurePersonalOrg } from "./org";

export interface AuthEnv {
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}

export function createAuth(db: Kysely<any>, baseURL: string, secret: string) {
  const base = baseURL.replace(/\/$/, "");

  const auth = betterAuth({
    baseURL: base,
    secret,
    database: { db, type: "sqlite" },
    disabledPaths: ["/token"],
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      organization({
        allowUserToCreateOrganization: false,
      }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource: `${base}/mcp`,
        scopes: ["openid", "profile", "offline_access"],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        clientRegistrationDefaultScopes: ["openid", "profile", "offline_access"],
      }),
      cimd({
        fetchClientMetadataResource: workersCimdFetch,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            try {
              await ensurePersonalOrg(db, user.id, user.name, user.email);
            } catch {
              // Never break sign-up over this: the /mcp wrapper creates
              // the personal company lazily on first use instead.
            }
          },
        },
      },
    },
  });

  return { auth, db };
}

/** The Worker's version: Kysely over the D1 binding from env. */
export function createAuthFromEnv(env: AuthEnv) {
  const db = new Kysely<any>({
    dialect: new D1Dialect({ database: env.AUTH_DB }),
  });
  return createAuth(db, env.BETTER_AUTH_URL, env.BETTER_AUTH_SECRET);
}

export type AuthInstance = ReturnType<typeof createAuth>;
