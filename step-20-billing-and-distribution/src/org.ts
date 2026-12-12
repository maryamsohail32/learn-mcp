// Companies (tenants): creating the personal company.
//
// Every user gets exactly one personal company, created when their
// account is created (the database hook in src/auth.ts), and is its
// admin. The company is the tenant.
//
// What changed in step 07: this file no longer resolves who is
// calling. Resolution moved to the tenant module
// (src/tenant-context.ts), which re-reads the membership and the
// current role from D1 on every request and adds the company's tier
// and database binding. Creation stays here, and it happens in
// exactly two places: the sign-up hook, and nowhere else. In
// particular, the /mcp request path does NOT create a company for a
// user with no memberships: that is what a removed member looks
// like, and quietly handing them a fresh company would undo the
// removal. A user with no company gets a clear refusal instead
// (see resolveTenantContext).

import type { Kysely } from "kysely";

interface OrganizationRow {
  id: string;
  name: string;
  slug: string;
  createdAt: number;
}

interface MemberRow {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
  createdAt: number;
}

function slugFor(userId: string): string {
  return `personal-${userId.slice(0, 8)}`;
}

/** Create the user's personal company and make them its admin. Safe to call twice: it returns the existing one. */
export async function ensurePersonalOrg(
  db: Kysely<any>,
  userId: string,
  userName: string,
  userEmail: string
): Promise<{ orgId: string; orgName: string }> {
  const existing = await db
    .selectFrom("member as m")
    .innerJoin("organization as o", "o.id", "m.organizationId")
    .select(["o.id as orgId", "o.name as orgName"])
    .where("m.userId", "=", userId)
    .orderBy("m.createdAt", "asc")
    .executeTakeFirst();
  if (existing) return { orgId: existing.orgId, orgName: existing.orgName };

  const orgId = crypto.randomUUID();
  const firstName = (userName || userEmail || "user").split(" ")[0];
  const orgName = `${firstName}'s company`;
  const now = Date.now();
  await db
    .insertInto("organization")
    .values({
      id: orgId,
      name: orgName,
      slug: slugFor(userId),
      createdAt: now,
    } as unknown as OrganizationRow)
    .execute();
  await db
    .insertInto("member")
    .values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId,
      role: "admin",
      createdAt: now,
    } as unknown as MemberRow)
    .execute();
  return { orgId, orgName };
}
