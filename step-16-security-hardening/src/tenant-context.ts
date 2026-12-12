// The tenant module: one tenant context per request, resolved from
// the verified token only (book lessons 18.9, 18.10 and 18.14).
//
// resolveTenantContext runs at the start of every /mcp request,
// after requireMcpAuth has verified the token. The token proves WHO
// is calling (its subject is the user id). Everything else about the
// tenant comes from the membership table in D1, read fresh on this
// request:
//
// - Which company: the company the token speaks for. A token speaks
//   for one company for its whole life: the first company the user
//   belongs to (for an owner, their personal company, created at
//   sign-up by src/org.ts). If the token itself names a company
//   (claims.orgId), that company is used, but only after the
//   membership check below proves the user belongs to it. No tool
//   argument is ever consulted: no tool in this server accepts an
//   org_id or a user_id, by design and by test.
// - Membership: the user must still be a member of that company,
//   read from the member table on THIS request. Book lesson 18.14
//   warns that a removed person's token keeps working until it
//   expires (up to 10 minutes in the book's example). This check
//   closes that gap: a removed member's very next call is refused,
//   token or no token.
// - Role: the CURRENT role from the same row. A demoted admin is a
//   member on the next call; a promoted member is an admin.
//   Membership decides which company's data a call may touch; the
//   role decides what the call may do there.
// - Tier: the company's row in the tenants table (D1) says whether
//   it is shared or enterprise, and which database binding the
//   tenant router (src/router.ts) must use. No row means the
//   default: shared tier, the HYPERDRIVE binding.
//
// The context is resolved once per request and handed to every tool
// handler. Nothing in it can be changed by a tool call, and it is
// never cached across requests: the next request resolves again.

import type { Kysely } from "kysely";

export type TenantTier = "shared" | "enterprise";
export type TenantRole = "admin" | "member";

export interface TenantContext {
  orgId: string;
  orgName: string;
  userId: string;
  userName: string;
  userEmail: string;
  role: TenantRole;
  tier: TenantTier;
  // The Hyperdrive binding name the router uses for this company,
  // from the tenants table (or the default below).
  bindingName: string;
  requestId: string;
}

export const DEFAULT_BINDING = "HYPERDRIVE";

// The caller is authenticated (the token verified) but may not act
// for the company they asked for: not a member, or no longer a
// member. index.ts turns this into a 403 response.
export class TenantAccessError extends Error {
  readonly status = 403;
}

// The caller is a member of the company but their role does not
// allow this action (a member calling an admin tool). Tool handlers
// turn this into a clear 403-style error result, the same wording
// shape as step 04's list_company_members refusal.
export class ForbiddenError extends Error {
  readonly status = 403;
}

export function requireAdmin(ctx: TenantContext, action: string): void {
  if (ctx.role !== "admin") {
    throw new ForbiddenError(
      `Only an admin of your company can ${action}. You are a member, not an admin, so this request is refused (403). ` +
        `Ask an admin of ${ctx.orgName} to do it for you.`
    );
  }
}

// ---- The membership store ----
//
// The resolver reads through this small interface, so the queries
// exist in exactly one place. In production the store is Kysely
// over the D1 binding (createMembershipStore below). The local test
// suite runs the same store code against the same schema in SQLite
// (D1's dialect family), because D1 itself needs the Cloudflare
// toolchain; see tests/tenancy/run.ts and TENANCY.md for exactly
// what was and was not tested.

export interface Membership {
  orgId: string;
  orgName: string;
  role: string;
  createdAt: number;
}

export interface TenantRoute {
  tier: TenantTier;
  bindingName: string;
}

export interface MembershipStore {
  /** Every company the user belongs to, oldest first. */
  listMemberships(userId: string): Promise<Membership[]>;
  /** The tenants-table row for a company, or null for the default (shared). */
  findRoute(orgId: string): Promise<TenantRoute | null>;
}

export function createMembershipStore(db: Kysely<any>): MembershipStore {
  return {
    async listMemberships(userId: string): Promise<Membership[]> {
      const rows = await db
        .selectFrom("member as m")
        .innerJoin("organization as o", "o.id", "m.organizationId")
        .select(["o.id as orgId", "o.name as orgName", "m.role as role", "m.createdAt as createdAt"])
        .where("m.userId", "=", userId)
        .orderBy("m.createdAt", "asc")
        .execute();
      return rows.map((r) => ({
        orgId: String(r.orgId),
        orgName: String(r.orgName),
        role: String(r.role),
        createdAt: Number(r.createdAt),
      }));
    },
    async findRoute(orgId: string): Promise<TenantRoute | null> {
      const row = await db
        .selectFrom("tenants")
        .select(["tier", "database_binding"])
        .where("org_id", "=", orgId)
        .executeTakeFirst();
      if (!row) return null;
      return {
        tier: String(row.tier) === "enterprise" ? "enterprise" : "shared",
        bindingName: String(row.database_binding),
      };
    },
  };
}

// ---- Resolution ----

export interface TokenClaims {
  userId: string;
  // The company the token names, if it names one. In this server's
  // OAuth setup the access token carries only the user, so this is
  // normally absent and the token speaks for the user's first
  // company. The field exists so the rule "a named company is
  // honored only after a membership check" is real code, tested by
  // the cross-tenant suite, not a comment.
  orgId?: string;
}

export interface UserProfile {
  name: string;
  email: string;
}

export async function resolveTenantContext(
  store: MembershipStore,
  claims: TokenClaims,
  profile: UserProfile
): Promise<TenantContext> {
  const memberships = await store.listMemberships(claims.userId);
  if (memberships.length === 0) {
    throw new TenantAccessError(
      "You are not a member of any company, so this request is refused (403). " +
        "If an admin removed you from your company, this is that removal taking effect: " +
        "membership is checked on every request, so a removed member loses access on the next call, even with a token that has not expired. " +
        "Ask a company admin to invite you again if this is a mistake."
    );
  }

  let membership: Membership | undefined;
  if (claims.orgId) {
    membership = memberships.find((m) => m.orgId === claims.orgId);
    if (!membership) {
      // The identical refusal whether the company does not exist or
      // the user simply does not belong to it: the difference would
      // leak which companies exist (lesson 19.10).
      throw new TenantAccessError(
        "You are not a member of the company this token speaks for, so this request is refused (403). " +
          "A token speaks for one company, and membership in that company is checked on every request. " +
          "Use list_my_companies after reconnecting with your own company to see the companies you do belong to."
      );
    }
  } else {
    membership = memberships[0];
  }

  const route = (await store.findRoute(membership.orgId)) ?? {
    tier: "shared" as TenantTier,
    bindingName: DEFAULT_BINDING,
  };

  return {
    orgId: membership.orgId,
    orgName: membership.orgName,
    userId: claims.userId,
    userName: profile.name,
    userEmail: profile.email,
    role: membership.role === "admin" ? "admin" : "member",
    tier: route.tier,
    bindingName: route.bindingName,
    requestId: crypto.randomUUID(),
  };
}

/** Every company the user belongs to, with role and tier, for list_my_companies. */
export async function listCompanies(
  store: MembershipStore,
  userId: string
): Promise<{ orgId: string; orgName: string; role: TenantRole; tier: TenantTier }[]> {
  const memberships = await store.listMemberships(userId);
  const out: { orgId: string; orgName: string; role: TenantRole; tier: TenantTier }[] = [];
  for (const m of memberships) {
    const route = await store.findRoute(m.orgId);
    out.push({
      orgId: m.orgId,
      orgName: m.orgName,
      role: m.role === "admin" ? "admin" : "member",
      tier: route?.tier ?? "shared",
    });
  }
  return out;
}
