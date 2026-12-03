import { Hono } from "hono";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";
import { accounts, supplierInvitations, supplierMembers, suppliers } from "@maollar/db";
import { type AppEnv, audit, now, requireAccount, requireKind } from "../lib/context.js";
import { hashSecret, randomToken } from "../lib/crypto.js";
import { HttpError, readJson } from "../lib/http.js";
import { idempotent } from "../lib/idempotency.js";

const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** 管理员和合作伙伴：发出、查看供应商邀请。 */
export const invitationAdminRoutes = new Hono<AppEnv>();

invitationAdminRoutes.post("/", async (c) => {
  const inviter = requireKind(c, "admin", "partner");
  const body = await readJson(
    c,
    z.object({
      email: z.string().trim().toLowerCase().email(),
      legalName: z.string().trim().min(1).max(200).optional(),
    }),
  );
  return idempotent(c, "POST /admin/invitations", async () => {
    const { db, mailer, config } = c.get("deps");
    const token = randomToken();
    const [invitation] = await db
      .insert(supplierInvitations)
      .values({
        email: body.email,
        legalName: body.legalName ?? null,
        tokenHash: await hashSecret(token),
        invitedBy: inviter.id,
        expiresAt: new Date(now(c).getTime() + INVITE_TTL_MS),
      })
      .returning();
    const inviteUrl = `${config.supplierAppUrl.replace(/\/$/, "")}/invite/${token}`;
    await mailer.sendSupplierInvitation(body.email, inviteUrl);
    await audit(c, "invitation.create", "supplier_invitation", invitation!.id, { email: body.email });
    // 邮件服务未定之前，邀请人需要手动把链接发给供应商，所以把链接返回给邀请人（只返回这一次）。
    return { status: 201, body: { id: invitation!.id, email: body.email, expiresAt: invitation!.expiresAt, inviteUrl } };
  });
});

invitationAdminRoutes.get("/", async (c) => {
  const account = requireKind(c, "admin", "partner");
  const { db } = c.get("deps");
  const rows = await db
    .select({
      id: supplierInvitations.id,
      email: supplierInvitations.email,
      legalName: supplierInvitations.legalName,
      invitedBy: accounts.email,
      expiresAt: supplierInvitations.expiresAt,
      acceptedAt: supplierInvitations.acceptedAt,
      supplierId: supplierInvitations.supplierId,
      createdAt: supplierInvitations.createdAt,
    })
    .from(supplierInvitations)
    .innerJoin(accounts, eq(accounts.id, supplierInvitations.invitedBy))
    .where(account.kind === "partner" ? eq(supplierInvitations.invitedBy, account.id) : undefined)
    .orderBy(desc(supplierInvitations.createdAt))
    .limit(200);
  return c.json({ invitations: rows });
});

/** 供应商：查看、接受邀请。 */
export const invitationPublicRoutes = new Hono<AppEnv>();

async function findOpenInvitation(c: Parameters<typeof requireAccount>[0], token: string) {
  const [invitation] = await c
    .get("deps")
    .db.select()
    .from(supplierInvitations)
    .where(
      and(
        eq(supplierInvitations.tokenHash, await hashSecret(token)),
        isNull(supplierInvitations.acceptedAt),
        gt(supplierInvitations.expiresAt, now(c)),
      ),
    )
    .limit(1);
  if (!invitation) throw new HttpError(404, "invitation_not_found_or_expired");
  return invitation;
}

invitationPublicRoutes.get("/:token", async (c) => {
  const invitation = await findOpenInvitation(c, c.req.param("token"));
  const [local, domain] = invitation.email.split("@");
  return c.json({
    email: `${(local ?? "").slice(0, 2)}***@${domain ?? ""}`,
    legalName: invitation.legalName,
    expiresAt: invitation.expiresAt,
  });
});

invitationPublicRoutes.post("/:token/accept", async (c) => {
  const account = requireAccount(c);
  const invitation = await findOpenInvitation(c, c.req.param("token"));
  if (invitation.email !== account.email) throw new HttpError(403, "invitation_email_mismatch");
  const { db } = c.get("deps");

  const [existing] = await db.select().from(supplierMembers).where(eq(supplierMembers.accountId, account.id)).limit(1);
  if (existing) throw new HttpError(409, "already_supplier_member");

  const supplier = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(suppliers)
      .values({ legalName: invitation.legalName ?? "", invitedBy: invitation.invitedBy, status: "invited" })
      .returning();
    await tx.insert(supplierMembers).values({ supplierId: created!.id, accountId: account.id, role: "owner" });
    const accepted = await tx
      .update(supplierInvitations)
      .set({ acceptedAt: now(c), supplierId: created!.id })
      .where(and(eq(supplierInvitations.id, invitation.id), isNull(supplierInvitations.acceptedAt)))
      .returning({ id: supplierInvitations.id });
    if (accepted.length === 0) throw new HttpError(409, "invitation_already_used");
    if (account.kind === "buyer") {
      await tx.update(accounts).set({ kind: "supplier_member" }).where(eq(accounts.id, account.id));
    }
    await audit(c, "invitation.accept", "supplier", created!.id, { invitationId: invitation.id }, tx);
    return created!;
  });

  return c.json({ supplier: { id: supplier.id, status: supplier.status, legalName: supplier.legalName } }, 201);
});
