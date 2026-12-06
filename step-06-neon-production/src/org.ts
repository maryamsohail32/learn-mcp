// Companies (tenants) and roles.
//
// Every user belongs to exactly one personal company, created the first
// time they appear, and is its admin. The company is the tenant: from
// here on, every note key carries the company id and the user id, so no
// user can ever read another company's notes, even by guessing a note id.
//
// The membership (and therefore the role) is looked up in D1 on every
// /mcp request, never taken from a tool argument and never cached in a
// token, so a role change takes effect on the very next call.

import type { Kysely } from "kysely";

export interface Identity {
  userId: string;
  orgId: string;
  orgName: string;
  role: "admin" | "member";
}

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

/** The company and role for a signed-in user, creating the personal company on first use. */
export async function resolveIdentity(
  db: Kysely<any>,
  userId: string,
  userName: string,
  userEmail: string
): Promise<Identity> {
  const member = await db
    .selectFrom("member as m")
    .innerJoin("organization as o", "o.id", "m.organizationId")
    .select(["o.id as orgId", "o.name as orgName", "m.role as role"])
    .where("m.userId", "=", userId)
    .orderBy("m.createdAt", "asc")
    .executeTakeFirst();
  if (member) {
    return {
      userId,
      orgId: member.orgId,
      orgName: member.orgName,
      role: member.role === "admin" ? "admin" : "member",
    };
  }
  const created = await ensurePersonalOrg(db, userId, userName, userEmail);
  return { userId, orgId: created.orgId, orgName: created.orgName, role: "admin" };
}
