import { Hono } from "hono";
import { and, count, desc, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";
import { accounts, emailOtps, sessions, supplierMembers, suppliers } from "@maollar/db";
import { type AppEnv, now, requireAccount } from "../lib/context.js";
import { hashSecret, randomDigits, randomToken, safeEqual } from "../lib/crypto.js";
import { HttpError, normalizeEmail, readJson } from "../lib/http.js";

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_PER_HOUR = 5;
const OTP_MAX_ATTEMPTS = 5;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const emailSchema = z.string().trim().toLowerCase().email().max(254);

export const authRoutes = new Hono<AppEnv>();

/** 申请邮箱验证码。不论邮箱是否已注册，都返回同样的结果，避免泄露账号是否存在。 */
authRoutes.post("/otp/request", async (c) => {
  const { email } = await readJson(c, z.object({ email: emailSchema }));
  const { db, mailer, config } = c.get("deps");
  const t = now(c);

  const [recent] = await db
    .select({ n: count() })
    .from(emailOtps)
    .where(and(eq(emailOtps.email, email), gt(emailOtps.createdAt, new Date(t.getTime() - 60 * 60 * 1000))));
  if ((recent?.n ?? 0) >= OTP_MAX_PER_HOUR) throw new HttpError(429, "too_many_codes");

  const code = randomDigits(6);
  await db.insert(emailOtps).values({
    email,
    codeHash: await hashSecret(`${email}:${code}`),
    expiresAt: new Date(t.getTime() + OTP_TTL_MS),
    createdAt: t,
  });
  await mailer.sendLoginCode(email, code);
  return c.json({ sent: true, ...(config.exposeSecretsForDev ? { devCode: code } : {}) });
});

/** 校验验证码并登录；新邮箱自动建立买家账号。 */
authRoutes.post("/otp/verify", async (c) => {
  const body = await readJson(c, z.object({ email: emailSchema, code: z.string().regex(/^\d{6}$/) }));
  const { db, config } = c.get("deps");
  const t = now(c);

  const [otp] = await db
    .select()
    .from(emailOtps)
    .where(and(eq(emailOtps.email, body.email), isNull(emailOtps.consumedAt), gt(emailOtps.expiresAt, t)))
    .orderBy(desc(emailOtps.createdAt))
    .limit(1);
  if (!otp || otp.attempts >= OTP_MAX_ATTEMPTS) throw new HttpError(401, "invalid_code");

  const ok = safeEqual(otp.codeHash, await hashSecret(`${body.email}:${body.code}`));
  if (!ok) {
    await db.update(emailOtps).set({ attempts: otp.attempts + 1 }).where(eq(emailOtps.id, otp.id));
    throw new HttpError(401, "invalid_code");
  }

  const result = await db.transaction(async (tx) => {
    const consumed = await tx
      .update(emailOtps)
      .set({ consumedAt: t })
      .where(and(eq(emailOtps.id, otp.id), isNull(emailOtps.consumedAt)))
      .returning({ id: emailOtps.id });
    if (consumed.length === 0) throw new HttpError(401, "invalid_code");

    let [account] = await tx.select().from(accounts).where(eq(accounts.email, body.email)).limit(1);
    if (!account) {
      [account] = await tx.insert(accounts).values({ email: body.email, kind: "buyer" }).returning();
    }
    if (!account) throw new Error("account creation failed");

    if (config.bootstrapAdminEmail && normalizeEmail(config.bootstrapAdminEmail) === body.email && account.kind !== "admin") {
      const [admins] = await tx.select({ n: count() }).from(accounts).where(eq(accounts.kind, "admin"));
      if ((admins?.n ?? 0) === 0) {
        [account] = await tx.update(accounts).set({ kind: "admin" }).where(eq(accounts.id, account.id)).returning();
      }
    }

    const token = randomToken();
    await tx.insert(sessions).values({
      accountId: account!.id,
      tokenHash: await hashSecret(token),
      expiresAt: new Date(t.getTime() + SESSION_TTL_MS),
    });
    return { token, account: account! };
  });

  return c.json({ token: result.token, account: publicAccount(result.account) });
});

authRoutes.post("/logout", async (c) => {
  const header = c.req.header("authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (token) {
    await c.get("deps").db.update(sessions).set({ revokedAt: now(c) }).where(eq(sessions.tokenHash, await hashSecret(token)));
  }
  return c.json({ ok: true });
});

authRoutes.get("/me", async (c) => {
  const account = requireAccount(c);
  const memberships = await c
    .get("deps")
    .db.select({ supplierId: suppliers.id, legalName: suppliers.legalName, status: suppliers.status, role: supplierMembers.role })
    .from(supplierMembers)
    .innerJoin(suppliers, eq(suppliers.id, supplierMembers.supplierId))
    .where(eq(supplierMembers.accountId, account.id));
  return c.json({ account: publicAccount(account), suppliers: memberships });
});

export function publicAccount(a: typeof accounts.$inferSelect) {
  return { id: a.id, email: a.email, kind: a.kind, displayName: a.displayName, locale: a.locale };
}
