# Maollar 1.0

AI 原生的跨境零利润商城：中国供应商自助上架，海外买家和他们自己的 AI 通过开放接口查询、比较、下单；平台统一收款，按零利润规则结算，资金流全部可审计。

本仓库是 1.0 版本，从零编写，与 0.9 的代码、资料、部署完全分开，不含任何第三方旧商城的代码、命名或文档。

## 目录

| 路径 | 内容 |
| --- | --- |
| `docs/` | 理念、已确认决策、架构、账本规则、对外表述边界、路线图 |
| `apps/api` | 边缘接口（Cloudflare Workers + Hono），买家端、供应商端、后台、AI 共用 |
| `apps/web` | 买家端（网页 + H5，后续打包 App） |
| `apps/supplier` | 供应商端 |
| `apps/admin` | 平台后台 |
| `apps/transparency` | 透明度站与兑换 |
| `packages/db` | Postgres 表结构（Drizzle）与只追加约束 |
| `packages/shared` | 共用类型和金额工具 |

## 开发

```bash
pnpm install
pnpm typecheck
pnpm --filter @maollar/api dev
```

需要 Node 22 和 pnpm 10。密钥只放在 Cloudflare 的密钥存储或本机 `.dev.vars`，不进仓库。

## 当前阶段

阶段 0（准备）：骨架、文档和数据库表结构草案已建立，等待「待确认事项」定案后进入阶段 1。详见 `docs/05-路线图与待确认.md`。

## 许可证

本项目以 [GNU AGPL-3.0](LICENSE) 开源。任何人可以使用、修改和部署；如果把修改后的版本作为网络服务提供给他人，必须同样公开修改后的完整源代码。
