import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type * as schema from "@maollar/db";

export type Schema = typeof schema;
export type Db = PgDatabase<PgQueryResultHKT, Schema>;

/** 文件存储：生产用 R2，测试和本地开发用内存实现。 */
export interface FileStore {
  put(key: string, body: ArrayBuffer, contentType: string): Promise<void>;
  get(key: string): Promise<{ body: ArrayBuffer; contentType: string } | null>;
}

/** 发信：邮件服务商待定，接口先固定下来。 */
export interface Mailer {
  sendLoginCode(email: string, code: string): Promise<void>;
  sendSupplierInvitation(email: string, inviteUrl: string, inviterNote?: string): Promise<void>;
}

export type Config = {
  environment: "development" | "test" | "production";
  /** 开发和测试环境：在接口响应里直接返回验证码和邀请令牌，生产环境永远为 false */
  exposeSecretsForDev: boolean;
  /** 第一位管理员的邮箱：系统中还没有管理员时，此邮箱登录即成为管理员 */
  bootstrapAdminEmail?: string;
  /** 供应商端的网址，用来拼邀请链接 */
  supplierAppUrl: string;
  /** 公开源代码地址（AGPL 第 13 条） */
  sourceUrl: string;
  /** 默认的支付手续费估算（bps），收款主体和渠道定下来后调整 */
  defaultVariableFeeBps: number;
  maxUploadBytes: number;
};

export type Deps = {
  db: Db;
  files: FileStore;
  mailer: Mailer;
  config: Config;
  now?: () => Date;
};

export class MemoryFileStore implements FileStore {
  private readonly items = new Map<string, { body: ArrayBuffer; contentType: string }>();
  async put(key: string, body: ArrayBuffer, contentType: string) {
    this.items.set(key, { body, contentType });
  }
  async get(key: string) {
    return this.items.get(key) ?? null;
  }
}

/** 开发用发信：只记在内存里，便于测试读取；生产环境禁止使用。 */
export class MemoryMailer implements Mailer {
  readonly sent: { to: string; kind: "login_code" | "invitation"; payload: string }[] = [];
  async sendLoginCode(email: string, code: string) {
    this.sent.push({ to: email, kind: "login_code", payload: code });
  }
  async sendSupplierInvitation(email: string, inviteUrl: string) {
    this.sent.push({ to: email, kind: "invitation", payload: inviteUrl });
  }
}
