# Maollar 链上程序（maollar-protocol）

Solana 上的一个小程序，用 Anchor 1.2 编写。它让 MAO 的发行、兑换发放和转账费销毁按公开规则在链上执行。任何人都可以读源码、读链上状态，核对执行结果。

来源：0.9 的 `maollar-protocol`。负责人 2026-12-29 授权复制进 1.0，见 AGENTS.md；在此基础上按 1.0 的规则（docs/03、docs/06 §13）加固。

**状态：** 代码和本地测试已完成，还没有部署到 Devnet。主网部署需要负责人单独确认（AGENTS.md 第 7 条），并且要先完成第三方安全审计（docs/07 清理顺序第 17 项）。

## 做什么

| 指令 | 谁能调用 | 规则 |
| --- | --- | --- |
| `initialize` | 程序升级权限持有人，只能一次 | MAO 必须满足以下全部配置，否则拒绝：<br>- 8 位小数；<br>- 铸币权限已交给 protocol 地址；<br>- 没有冻结权限；<br>- 转账费两组参数都是 0.5%，上限不为 0；<br>- 费率配置权限为空，以后不能改费率；<br>- 扣留费的提取权限归 protocol 地址；<br>- 除转账费和元数据外没有其他扩展（永久代理、转账钩子、默认冻结等一律拒绝）；<br>- 创世 1 亿枚已铸出，并且全部在创世账户里。 |
| `report_sales` | 上报人 | 上报累计 Eligible GMV（美分）和账本树头（大小、根哈希）。只能增加；上报后先进入待确认状态。 |
| `confirm_report` | 任何人 | 等待期过后才能确认。 |
| `veto_report` | 守护人或管理员 | 等待期内可以否决；否决理由的哈希写进事件。 |
| `mint_next_tier` | 任何人 | 已确认的销售额达到门槛才能铸，每次 1 亿枚，铸进发放金库。档位必须连续，每档只铸一次。门槛：首笔销售为第 1 档；第 n 档（n ≥ 2）为 G(n−1) × 10 万美元，G = 1, 2, 3, 5, 8 …，与 `packages/shared/src/tiers.ts` 一致。 |
| `exchange` | 兑换签名人 | 从发放金库转出。<br>- 序号必须等于链上的下一个序号；<br>- 受单笔上限和时间窗上限约束，可以暂停；<br>- 不能转进程序自己的金库；<br>- 事件里带兑换申请编号的哈希。 |
| `harvest_and_burn` | 任何人 | 把各账户扣留的 0.5% 归集、提取到手续费金库，再全部销毁。这笔钱在程序里没有别的去处。 |
| `pause_exchange` | 守护人或管理员 | 暂停兑换。 |
| `resume_exchange` | 管理员 | 恢复兑换。 |
| `set_exchange_limits`、`set_report_delay`、`set_roles` | 管理员 | 调整参数，都有范围检查。兑换签名人不能同时是管理员或守护人。 |
| `propose_admin`、`accept_admin` | 现任管理员提名、新任签名接受 | 管理员两步交接。 |

## 为什么这样设计

- **密钥泄露的损失有上限。**
  - 兑换签名人的钥匙在线上，最容易泄露。泄露后，最多只能在一个时间窗内转走上限额度。守护人可以立刻暂停，管理员可以换人。
  - 没有任何钥匙能铸出超过规则的币，也没有任何钥匙能挪走扣留的转账费。
- **重发不会多发。** 链上序号保证同一序号只成功一次。签名服务可以放心地用同一序号重发过期的交易。同一笔申请只用一个序号签名，所以不会发两次。
- **发行依据可以核对。**
  - 每次上报都带账本树头，与公开账本（`apps/transparency`）的树头是同一个东西。
  - 等待期内，外部观察者可以用公开账本重算核对。发现不符时，守护人可以否决。
  - 每次铸币事件都记录它依据的那次确认（销售额、树大小、根哈希）。
- **销毁真正减少总量。** 用 Token-2022 的正式销毁，链上总供应量直接减少；不是转进"黑洞地址"那种总量不变的做法。

## 仍然依赖信任的地方（审计和公开说明要写清楚）

1. **上报人报的销售额。** 程序只能保证"只增不减、有等待期、可否决、带树头"。销售额本身是否真实，要靠公开账本和外部观察者核对。
2. **管理员和程序升级权限。** 这两项权限都能改变规则，主网必须放进多签并加时间锁（例如 Squads，docs/07 A27）。审计通过、运行稳定后，可以考虑把程序设为不可升级。
3. **兑换的上限和时间窗。** 由管理员设定，数额待定（docs/07 A26）。时间窗是固定窗口，窗口交界处最多可能连续用掉两个窗口的额度。

## 与 0.9 的区别

| 0.9 | 1.0 |
| --- | --- |
| 一个 authority 管所有事 | 管理员、上报人、兑换签名人、守护人分开 |
| 上报的销售额立即生效 | 先进入待确认，过了等待期才生效，等待期内可以否决；上报带账本树头 |
| 兑换数量不限、没有防重 | 链上连续序号，加单笔上限、时间窗上限和暂停 |
| 初始化不检查 MAO 的配置 | 检查小数位、铸币和冻结权限、转账费参数、费率能否再改、扩展类型 |
| 任何人都能抢先初始化（只要有创世币） | 只有程序升级权限持有人能初始化 |
| 6 位小数 | 8 位小数，与账本的定点小数一致 |
| 发行档位"首笔销售 + 斐波那契里程碑" | 规则不变，函数改名为 `tier_threshold_usd_cents`，并加了与 docs/03 对照的测试 |

## 构建与测试

需要 Rust 和 Solana 的 `cargo build-sbf`：`cargo install solana-cargo-build-sbf --version 4.0.0 --locked`。

```bash
cd programs/maollar-protocol
cargo build-sbf        # 生成 target/deploy/maollar_protocol.so
cargo test             # 在 LiteSVM 里加载上面的 .so，跑 9 组测试
```

测试覆盖以下内容：
- 初始化权限、拒绝不安全的 MAO 配置、角色检查；
- 发行必须依据已确认的上报，并且按顺序；
- 否决；
- 兑换的序号、上限、时间窗和暂停；
- 销毁后总供应量减少；
- 管理员交接；
- 档位门槛与 docs/03 一致。

注意：
- `cargo build-sbf` 第一次运行会从 GitHub 下载 Solana 平台工具。云端环境证书校验失败时，可以手动下载后解压到 `~/.cache/solana/v1.53/platform-tools`。
- `declare_id!` 里的程序地址目前是占位地址。部署 Devnet 时，由负责人生成程序密钥对，把地址改进 `declare_id!` 和 `Anchor.toml`。密钥对文件不进仓库（`.gitignore` 已排除）。

## 部署顺序（Devnet；主网需负责人确认）

在你自己的 Mac 终端运行（需要 Solana CLI；Claude 的环境连不上 Devnet）：

```bash
cd programs/maollar-protocol
solana config set -u devnet
solana-keygen new -o target/deploy/maollar_protocol-keypair.json   # 程序密钥对，只第一次；不进仓库
./scripts/sync-program-id.sh                                        # 把程序地址写进代码
cargo build-sbf
solana program deploy target/deploy/maollar_protocol.so --program-id target/deploy/maollar_protocol-keypair.json
cd ../..
MAO_PROGRAM_ID=<上一步输出的程序地址> pnpm --filter @maollar/signer devnet:setup
```

`devnet:setup` 做的事：
- 生成管理员、上报人、兑换签名人、守护人、创世持有人的 Devnet 钥匙（放在 `apps/signer/.devnet/`，不进仓库）；
- 按程序要求创建 MAO：铸出创世 1 亿枚，把铸币权限交给程序；
- 用你的 CLI 钥匙（即升级权限）调用 `initialize`；
- 打印接口和签名服务的配置。

之后的事由签名服务完成（`apps/signer/src/run.ts`）：
- 兑换调用 `exchange`；
- 账本进入新档位时 `report_sales`，等待期过后 `confirm_report`、`mint_next_tier`；
- 每天 `harvest_and_burn`，并把每次销毁记进公开账本。

主网时，升级权限和管理员都换成多签，部署步骤另行确认。
