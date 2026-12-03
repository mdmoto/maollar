import type { Actor, Db, Projector } from "@maollar/core";
import { z } from "zod";
import { DomainError, eventInput, id, loadStream, newId } from "./common.js";
import type { DomainKernel } from "./kernel.js";

/**
 * 买家账号：邮箱验证码、Google、Apple 都可以注册登录（首次登录自动注册）。
 * 公开日志里只有匿名的 buyerRef；邮箱和第三方身份只在私密部分。
 */

export const BUYER_STREAM = "buyer";

const provider = z.enum(["google", "apple"]);
const identity = z.object({ provider, subject: z.string().min(1).max(255) }).strict();
export type ExternalIdentity = z.infer<typeof identity>;

export const buyerEvents = {
  BuyerRegistered: z.object({ buyerRef: id, method: z.enum(["email_code", "google", "apple"]) }).strict(),
  BuyerIdentityLinked: z.object({ buyerRef: id, provider }).strict(),
};

const privateRegistration = z
  .object({ email: z.string().email().max(200).optional(), identity: identity.optional() })
  .strict()
  .refine((x) => x.email || x.identity, "email or identity required");

export function buyerCommands(kernel: DomainKernel) {
  return {
    /** 由认证层调用（系统身份），不对外直接开放 */
    async register(db: Db, input: { email?: string | undefined; identity?: ExternalIdentity | undefined; method: "email_code" | "google" | "apple" }) {
      const buyerRef = newId("byr");
      const priv = privateRegistration.parse({
        ...(input.email ? { email: input.email.toLowerCase() } : {}),
        ...(input.identity ? { identity: input.identity } : {}),
      });
      const actor: Actor = { kind: "system", id: "auth" };
      const r = await kernel.commit(
        db,
        eventInput(actor, BUYER_STREAM, buyerRef, 0, "BuyerRegistered", { buyerRef, method: input.method }, { private: priv }),
      );
      return { buyerRef, seq: r.event.seq };
    },

    async linkIdentity(db: Db, buyerRef: string, ident: ExternalIdentity) {
      const events = await loadStream(db, BUYER_STREAM, buyerRef);
      if (!events.length) throw new DomainError("NOT_FOUND", "buyer not found");
      const actor: Actor = { kind: "system", id: "auth" };
      await kernel.commit(
        db,
        eventInput(actor, BUYER_STREAM, buyerRef, events.length, "BuyerIdentityLinked", { buyerRef, provider: ident.provider }, { private: { identity: identity.parse(ident) } }),
      );
    },
  };
}

export const buyerProjectors: Record<string, Projector> = {
  async BuyerRegistered(tx, e, priv) {
    const buyerRef = String(e.public.buyerRef);
    const accountId = `buyer:${buyerRef}`;
    if (typeof priv?.email === "string") {
      await tx.query(
        `INSERT INTO accounts (id, email, kind, principal_id, updated_seq) VALUES ($1, $2, 'buyer', $3, $4)
         ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, updated_seq = EXCLUDED.updated_seq`,
        [accountId, priv.email.toLowerCase(), buyerRef, e.seq],
      );
    }
    const ident = priv?.identity as ExternalIdentity | undefined;
    if (ident) {
      await tx.query("INSERT INTO identities (provider, subject, account_id, updated_seq) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [
        ident.provider,
        ident.subject,
        accountId,
        e.seq,
      ]);
    }
  },
  async BuyerIdentityLinked(tx, e, priv) {
    const ident = priv?.identity as ExternalIdentity | undefined;
    if (!ident) return;
    await tx.query("INSERT INTO identities (provider, subject, account_id, updated_seq) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [
      ident.provider,
      ident.subject,
      `buyer:${e.public.buyerRef}`,
      e.seq,
    ]);
  },
};
