import { sql } from "drizzle-orm";
import { bigint, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * 身份认证。
 * - accounts、mandates_view：视图，由事件投影（邀请事件私密部分里的邮箱、授权凭证事件），可重建；
 * - auth_codes、sessions、passkeys、webauthn_challenges：运行状态，不是账本，可以修改和删除。
 * 所有令牌和验证码只存哈希。
 */
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export const accounts = pgTable(
  "accounts",
  {
    /** `${kind}:${principalId}` */
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    kind: text("kind").notNull(),
    principalId: text("principal_id").notNull(),
    updatedSeq: bigint("updated_seq", { mode: "number" }).notNull(),
  },
  (t) => [index("accounts_email").on(t.email)],
);

export const mandatesView = pgTable(
  "mandates_view",
  {
    id: text("id").primaryKey(),
    principal: text("principal").notNull(),
    agentId: text("agent_id").notNull(),
    agentName: text("agent_name").notNull(),
    /** Ed25519 公钥，base64url（用签名方式的 AI） */
    agentKey: text("agent_key"),
    /** OAuth 客户端编号（通过 OAuth 授权的 AI） */
    oauthClientId: text("oauth_client_id"),
    scopes: jsonb("scopes").notNull(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    issuedSeq: bigint("issued_seq", { mode: "number" }).notNull(),
    /** 买家给 AI 的额度：{ perOrderUsd?, totalUsd? } */
    limits: jsonb("limits"),
  },
  (t) => [index("mandates_view_principal").on(t.principal)],
);

export const authCodes = pgTable(
  "auth_codes",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("auth_codes_email").on(t.email, t.createdAt)],
);

export const sessions = pgTable(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    accountId: text("account_id").notNull(),
    method: text("method").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [index("sessions_account").on(t.accountId)],
);

export const passkeys = pgTable(
  "passkeys",
  {
    credentialId: text("credential_id").primaryKey(),
    /** 通行密钥属于邮箱（人），登录后再选身份 */
    email: text("email").notNull(),
    publicKey: text("public_key").notNull(),
    counter: bigint("counter", { mode: "number" }).notNull().default(0),
    transports: jsonb("transports").notNull().default(sql`'[]'::jsonb`),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastUsedAt: ts("last_used_at"),
  },
  (t) => [index("passkeys_email").on(t.email)],
);

export const webauthnChallenges = pgTable(
  "webauthn_challenges",
  {
    challenge: text("challenge").primaryKey(),
    purpose: text("purpose").notNull(),
    email: text("email"),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [uniqueIndex("webauthn_challenges_unique").on(t.challenge)],
);

// ---------- OAuth 2.1（MCP 授权规范）：让主流 AI 助手经买家同意后替买家办事 ----------

/** 动态注册的客户端（RFC 7591）。公开客户端，没有密钥，靠 PKCE 保护 */
export const oauthClients = pgTable("oauth_clients", {
  clientId: text("client_id").primaryKey(),
  name: text("name").notNull(),
  redirectUris: jsonb("redirect_uris").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** 授权请求：AI 把买家送到平台的同意页面，买家同意后换成授权码 */
export const oauthRequests = pgTable("oauth_requests", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  scopes: jsonb("scopes").notNull(),
  state: text("state"),
  resource: text("resource"),
  /** 买家同意后写入：授权码哈希、对应的授权凭证 */
  codeHash: text("code_hash"),
  mandateId: text("mandate_id"),
  createdAt: ts("created_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
  consumedAt: ts("consumed_at"),
}, (t) => [index("oauth_requests_code").on(t.codeHash)]);

/** 访问令牌和刷新令牌，只存哈希；授权凭证被撤销或过期时一并失效 */
export const oauthTokens = pgTable("oauth_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  kind: text("kind").notNull(),
  mandateId: text("mandate_id").notNull(),
  clientId: text("client_id").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
  revokedAt: ts("revoked_at"),
}, (t) => [index("oauth_tokens_mandate").on(t.mandateId)]);
