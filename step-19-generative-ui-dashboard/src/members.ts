// Company membership: list, invite, remove (book lesson 18.14, a
// company's life).
//
// These operations work on Better Auth's organization plugin tables
// (member and invitation in D1), the plugin's own storage, through
// the same Kysely handle the plugin uses. Two honest notes about
// why it is done this way:
//
// - The plugin's server API (auth.api.createInvitation and friends)
//   authenticates its caller from a browser session. An MCP request
//   carries an OAuth access token, not a session, so those endpoints
//   cannot be called from a tool handler. Writing the plugin's
//   tables directly is the same storage the plugin reads: an
//   invitation row written here is exactly what the plugin's own
//   accept-invitation endpoint consumes when the invited person
//   signs in and accepts, and a member row deleted here is deleted
//   for every reader, including the plugin.
// - Removal takes effect on the removed person's NEXT call, not at
//   token expiry, because resolveTenantContext (src/tenant-context.ts)
//   re-reads the member table on every request. That is the gap
//   lesson 18.14 warns about, closed.
//
// Every operation here is gated twice: the tool handler checks, and
// this module checks again with requireAdmin, so no future caller
// can forget the gate. Only the caller's own company is ever
// touched: the organization id comes from the tenant context, never
// from an argument.

import type { Kysely } from "kysely";
import { requireAdmin, type TenantContext } from "./tenant-context";

export interface MemberInfo {
  name: string;
  email: string;
  role: string;
}

export async function listMembers(db: Kysely<any>, orgId: string): Promise<MemberInfo[]> {
  const rows = await db
    .selectFrom("member as m")
    .innerJoin("user as u", "u.id", "m.userId")
    .select(["u.name as name", "u.email as email", "m.role as role"])
    .where("m.organizationId", "=", orgId)
    .orderBy("m.createdAt", "asc")
    .execute();
  return rows.map((r) => ({
    name: String(r.name ?? ""),
    email: String(r.email ?? ""),
    role: String(r.role ?? ""),
  }));
}

export class MemberError extends Error {}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITATION_TTL_MS = 48 * 60 * 60 * 1000;

export interface Invitation {
  invitationId: string;
  email: string;
  role: string;
  expiresAt: string;
}

export async function inviteMember(
  db: Kysely<any>,
  ctx: TenantContext,
  input: { email: string; role?: string }
): Promise<Invitation> {
  requireAdmin(ctx, "invite members");
  const email = (input.email ?? "").trim().toLowerCase();
  if (!EMAIL_SHAPE.test(email)) {
    throw new MemberError(`"${input.email}" does not look like an email address. Give the new member's full email address. Nothing was written.`);
  }
  const role = input.role === "admin" ? "admin" : "member";

  const existingMember = await db
    .selectFrom("member as m")
    .innerJoin("user as u", "u.id", "m.userId")
    .select(["u.email as email"])
    .where("m.organizationId", "=", ctx.orgId)
    .where("u.email", "=", email)
    .executeTakeFirst();
  if (existingMember) {
    throw new MemberError(`${email} is already a member of ${ctx.orgName}. Nothing was written.`);
  }
  const existingInvite = await db
    .selectFrom("invitation")
    .select(["id"])
    .where("organizationId", "=", ctx.orgId)
    .where("email", "=", email)
    .where("status", "=", "pending")
    .executeTakeFirst();
  if (existingInvite) {
    throw new MemberError(`A pending invitation for ${email} already exists in ${ctx.orgName}. Nothing was written.`);
  }

  const now = Date.now();
  const invitationId = crypto.randomUUID();
  await db
    .insertInto("invitation")
    .values({
      id: invitationId,
      organizationId: ctx.orgId,
      email,
      role,
      status: "pending",
      expiresAt: now + INVITATION_TTL_MS,
      createdAt: now,
      inviterId: ctx.userId,
    } as never)
    .execute();
  return {
    invitationId,
    email,
    role,
    expiresAt: new Date(now + INVITATION_TTL_MS).toISOString(),
  };
}

export async function removeMember(
  db: Kysely<any>,
  ctx: TenantContext,
  input: { email: string }
): Promise<MemberInfo> {
  requireAdmin(ctx, "remove members");
  const email = (input.email ?? "").trim().toLowerCase();
  if (!EMAIL_SHAPE.test(email)) {
    throw new MemberError(`"${input.email}" does not look like an email address. Give the member's full email address. Nothing was written.`);
  }
  const rows = await db
    .selectFrom("member as m")
    .innerJoin("user as u", "u.id", "m.userId")
    .select(["m.id as memberId", "m.userId as userId", "m.role as role", "u.name as name", "u.email as email"])
    .where("m.organizationId", "=", ctx.orgId)
    .where("u.email", "=", email)
    .execute();
  // The identical wording whether the email is unknown or belongs
  // to another company: only this company's members are visible
  // here at all, and the difference would leak who belongs where.
  if (rows.length === 0) {
    throw new MemberError(`No member with the email ${email} was found in ${ctx.orgName}. Nothing was written.`);
  }
  const target = rows[0];
  if (String(target.userId) === ctx.userId) {
    throw new MemberError("You cannot remove yourself. Ask another admin of the company to remove you if you really mean to leave. Nothing was written.");
  }
  if (String(target.role) === "admin") {
    const admins = await db
      .selectFrom("member")
      .select(["id"])
      .where("organizationId", "=", ctx.orgId)
      .where("role", "=", "admin")
      .execute();
    if (admins.length <= 1) {
      throw new MemberError(`${ctx.orgName} must keep at least one admin, and ${email} is the only one. Promote another member to admin first. Nothing was written.`);
    }
  }
  await db.deleteFrom("member").where("id", "=", String(target.memberId)).execute();
  return {
    name: String(target.name ?? ""),
    email: String(target.email ?? ""),
    role: String(target.role ?? ""),
  };
}
