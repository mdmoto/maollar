# Maollar 1.0

AI 原生的跨境零利润商城：中国供应商自助上架，海外买家和他们自己的 AI 通过开放接口查询、比较、下单；平台统一收款，按零利润规则结算，资金流全部可审计。

本仓库是 1.0 版本，从零编写，与 0.9 的代码、资料、部署完全分开，不含任何第三方旧商城的代码、命名或文档。

## 目录

| 路径 | 内容 |
| --- | --- |
| `docs/` | 理念、已确认决策、架构、账本规则、对外表述边界、路线图 |
| `apps/api` | 边缘接口（Cloudflare Workers + Hono），买家端、供应商端、后台、AI 共用 |
| `apps/web` | 买家端（网页 + H5，英语/泰语/阿拉伯语，后续打包 App）；账户里的 Maocoin 兑换入口、身份验证器、防钓鱼码 |
| `apps/supplier` | 供应商端 |
| `apps/admin` | 平台后台：审核、退款、应付、公开账本、邀请商家 |
| `apps/transparency` | 公开账本（透明度站）：资金、平台利润恒为 0、Maocoin 发行与兑换、链上对账，公开只读 |
| `apps/about` | 介绍页 about.maollar.com（英语、中文）：价格公式、订单流程、AI 接入、公开账本、猫币与 MAO、进度；maollar.com 暂时不动 |
| `apps/signer` | 兑换签名服务：独立部署，唯一持有热钱包私钥；只发放账本已预留的兑换，对账不平自动暂停（目前只支持 Devnet） |
| `packages/domain` | 供应商入驻、商品上架（AI 做事、人确认属实）、视图投影、公开目录与 JSON-LD |
| `packages/core` | 内核：事件存储、复式记账与记账规则、独立审计、签名树头 |
| `packages/db` | Postgres 表结构（Drizzle）、只追加触发器、迁移脚本 |
| `packages/shared` | 金额定点运算、零利润定价、档位、Merkle 树与证明（任何人可独立验证） |
| `packages/brand` | 猫楽商城品牌：Noto Sans 字体、颜色、字号、招财猫 logo，买家端和商家端共用 |

## 开发

```bash
pnpm install
pnpm typecheck
pnpm test        # 测试使用内嵌 Postgres（PGlite），不需要数据库
pnpm --filter @maollar/api dev
```

需要 Node 22 和 pnpm 10。密钥只放在 Cloudflare 的密钥存储或本机 `.dev.vars`，不进仓库。

## 当前阶段

内核与协议层已完成：只追加事件日志、RFC 6962 Merkle 证明、复式记账（零平台利润由数据库强制）、公开审计重放，以及由同一份定义生成的 REST、OpenAPI 3.1 和 MCP 接口。供应商入驻与商品上架已完成：AI 通过 MCP 工具完成资料识别、多语言描述、规格整理和图片处理，商家只需丢素材、确认属实。身份认证已完成：商家邮箱验证码 + 通行密钥登录；AI 持商家签发的授权凭证、按 RFC 9421 签名调用。文件上传、素材识别、买家登录（邮箱、Google、Apple）、下单、Stripe 收款、发货与退款已完成。外部账号开通后联调，待办见 `docs/07-技术债与待办.md`。设计见 `docs/06-核心设计.md`，路线见 `docs/05-路线图与待确认.md`。

## 许可证

本项目以 [GNU AGPL-3.0](LICENSE) 开源。任何人可以使用、修改和部署；如果把修改后的版本作为网络服务提供给他人，必须同样公开修改后的完整源代码。
