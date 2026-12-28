//! Maollar 链上程序（docs/06 §13、docs/03「MAO 发行」）。
//!
//! 来源：0.9 `maollar-protocol`（负责人 2026-12-29 授权复制进 1.0），在此基础上按 1.0 规则加固：
//! - 发行：铸币权限归程序地址。每档固定 1 亿 MAO，档位必须连续、每档只铸一次；
//!   门槛按斐波那契里程碑，依据的是"已确认"的累计销售额。任何人都可以触发达标的铸币。
//! - 销售额上报：上报人提交累计销售额和账本树头（大小 + 根哈希），先进入待确认状态，
//!   过了等待期才能确认；等待期内守护人或管理员可以否决。等待期给外部观察者核对公开账本的时间。
//! - 兑换：只有兑换签名人能从发放金库转出，带链上连续序号（同一序号只能成功一次，重发不会多发）、
//!   单笔上限和时间窗上限，可以暂停。
//! - 销毁：0.5% 转账费的提取权限归程序地址，只能"归集 → 销毁"，任何人都能触发。
//! - 初始化：只有程序升级权限持有人能初始化，并检查 MAO 的配置（8 位小数、无冻结权限、
//!   转账费 0.5% 且不可再改、不允许其他危险扩展）。

use anchor_lang::prelude::*;
use anchor_spl::token_2022::spl_token_2022::{
    extension::{
        transfer_fee::TransferFeeConfig, BaseStateWithExtensions, ExtensionType,
        StateWithExtensions,
    },
    state::Mint as SplMint,
};
use anchor_spl::token_2022_extensions::{
    self, HarvestWithheldTokensToMint, WithdrawWithheldTokensFromMint,
};
use anchor_spl::token_interface::{
    self, Burn, Mint, MintTo, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("Dav2M7EdxjbRbUFqf87WKYtLVjeXAdxWoxNpg7RWzYFJ");

pub const PROTOCOL_SEED: &[u8] = b"protocol";
pub const DISTRIBUTION_VAULT_SEED: &[u8] = b"distribution-vault";
pub const FEE_VAULT_SEED: &[u8] = b"fee-vault";

pub const MAO_DECIMALS: u8 = 8;
pub const MAO_UNIT: u64 = 100_000_000; // 10^8
/// 每档（含创世档）固定 1 亿 MAO
pub const TIER_AMOUNT: u64 = 100_000_000 * MAO_UNIT;
/// 斐波那契里程碑的单位：10 万美元（以美分计）
pub const TIER_UNIT_USD_CENTS: u64 = 100_000 * 100;
/// 链上每笔转账扣留 0.5%
pub const TRANSFER_FEE_BPS: u16 = 50;

pub const MIN_REPORT_DELAY_SECS: i64 = 60;
pub const MAX_REPORT_DELAY_SECS: i64 = 30 * 24 * 3600;
pub const MIN_WINDOW_SECS: i64 = 60;
pub const MAX_WINDOW_SECS: i64 = 7 * 24 * 3600;

#[program]
pub mod maollar_protocol {
    use super::*;

    /// 只能由程序升级权限持有人调用一次。调用前：创世 1 亿 MAO 已铸出，
    /// 铸币权限已交给本程序的 protocol 地址，转账费的提取权限也指向 protocol 地址。
    pub fn initialize(ctx: Context<Initialize>, params: InitParams) -> Result<()> {
        let protocol_key = ctx.accounts.protocol.key();
        check_mint(&ctx.accounts.mint.to_account_info(), &protocol_key)?;
        require_eq!(ctx.accounts.mint.supply, TIER_AMOUNT, MaollarError::GenesisSupplyMismatch);
        require_eq!(
            ctx.accounts.genesis_token_account.amount,
            TIER_AMOUNT,
            MaollarError::GenesisSupplyMismatch
        );
        require_delay(params.report_delay_secs)?;
        require_limits(params.max_exchange_per_tx, params.max_exchange_per_window, params.window_secs)?;
        require_roles(&params.admin, &params.reporter, &params.exchanger, &params.guardian)?;

        let p = &mut ctx.accounts.protocol;
        p.version = 1;
        p.bump = ctx.bumps.protocol;
        p.distribution_vault_bump = ctx.bumps.distribution_vault;
        p.fee_vault_bump = ctx.bumps.fee_vault;
        p.admin = params.admin;
        p.pending_admin = Pubkey::default();
        p.reporter = params.reporter;
        p.exchanger = params.exchanger;
        p.guardian = params.guardian;
        p.mint = ctx.accounts.mint.key();
        p.distribution_vault = ctx.accounts.distribution_vault.key();
        p.fee_vault = ctx.accounts.fee_vault.key();
        p.genesis_token_account = ctx.accounts.genesis_token_account.key();
        p.exchange_paused = false;
        p.tiers_minted = 0;
        p.report_delay_secs = params.report_delay_secs;
        p.max_exchange_per_tx = params.max_exchange_per_tx;
        p.max_exchange_per_window = params.max_exchange_per_window;
        p.window_secs = params.window_secs;

        emit!(ProtocolInitialized {
            admin: p.admin,
            reporter: p.reporter,
            exchanger: p.exchanger,
            guardian: p.guardian,
            mint: p.mint,
            genesis_token_account: p.genesis_token_account,
            genesis_owner: ctx.accounts.genesis_token_account.owner,
            genesis_amount: TIER_AMOUNT,
        });
        Ok(())
    }

    // ───────────── 销售额上报（带等待期） ─────────────

    /// 上报累计 Eligible GMV（美分）和此刻的账本树头。只能增不能减；覆盖待确认的上报会重新计时。
    pub fn report_sales(
        ctx: Context<Reporter>,
        sales_usd_cents: u64,
        log_size: u64,
        log_root: [u8; 32],
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let p = &mut ctx.accounts.protocol;
        let (min_sales, min_size) = if p.has_pending_report {
            (p.pending_sales_usd_cents, p.pending_log_size)
        } else {
            (p.confirmed_sales_usd_cents, p.confirmed_log_size)
        };
        require!(sales_usd_cents >= min_sales, MaollarError::SalesCannotDecrease);
        require!(log_size >= min_size, MaollarError::LogCannotShrink);
        require!(log_size > p.confirmed_log_size, MaollarError::LogCannotShrink);
        p.pending_sales_usd_cents = sales_usd_cents;
        p.pending_log_size = log_size;
        p.pending_log_root = log_root;
        p.pending_reported_at = now;
        p.has_pending_report = true;
        emit!(SalesReported {
            sales_usd_cents,
            log_size,
            log_root,
            confirmable_at: now + p.report_delay_secs,
        });
        Ok(())
    }

    /// 等待期过后，任何人都可以把待确认的上报转为已确认。
    pub fn confirm_report(ctx: Context<Permissionless>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let p = &mut ctx.accounts.protocol;
        require!(p.has_pending_report, MaollarError::NoPendingReport);
        let ready = p
            .pending_reported_at
            .checked_add(p.report_delay_secs)
            .ok_or(MaollarError::ArithmeticOverflow)?;
        require!(now >= ready, MaollarError::ReportStillInDelay);
        p.confirmed_sales_usd_cents = p.pending_sales_usd_cents;
        p.confirmed_log_size = p.pending_log_size;
        p.confirmed_log_root = p.pending_log_root;
        clear_pending(p);
        emit!(SalesConfirmed {
            sales_usd_cents: p.confirmed_sales_usd_cents,
            log_size: p.confirmed_log_size,
            log_root: p.confirmed_log_root,
        });
        Ok(())
    }

    /// 等待期内，守护人或管理员否决待确认的上报。reason_hash：否决理由的哈希（理由原文公开在别处）。
    pub fn veto_report(ctx: Context<GuardianOrAdmin>, reason_hash: [u8; 32]) -> Result<()> {
        let p = &mut ctx.accounts.protocol;
        require!(p.has_pending_report, MaollarError::NoPendingReport);
        let vetoed_sales = p.pending_sales_usd_cents;
        let vetoed_log_size = p.pending_log_size;
        clear_pending(p);
        emit!(ReportVetoed { by: ctx.accounts.signer.key(), sales_usd_cents: vetoed_sales, log_size: vetoed_log_size, reason_hash });
        Ok(())
    }

    // ───────────── 发行 ─────────────

    /// 已确认的销售额达到下一档门槛时，任何人都可以触发铸币（每档 1 亿 MAO，进发放金库）。
    /// expected_index 必须正好是下一档，防止重复或跳档。
    pub fn mint_next_tier(ctx: Context<MintNextTier>, expected_index: u64) -> Result<()> {
        let p = &mut ctx.accounts.protocol;
        let next = p.tiers_minted.checked_add(1).ok_or(MaollarError::ArithmeticOverflow)?;
        require_eq!(expected_index, next, MaollarError::TierSequenceMismatch);
        let threshold = tier_threshold_usd_cents(next)?;
        require!(p.confirmed_sales_usd_cents >= threshold, MaollarError::TierNotReached);

        let bump = [p.bump];
        let seeds: &[&[u8]] = &[PROTOCOL_SEED, &bump];
        token_interface::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                MintTo {
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.distribution_vault.to_account_info(),
                    authority: p.to_account_info(),
                },
                &[seeds],
            ),
            TIER_AMOUNT,
        )?;
        p.tiers_minted = next;
        emit!(TierMinted {
            index: next,
            threshold_usd_cents: threshold,
            confirmed_sales_usd_cents: p.confirmed_sales_usd_cents,
            confirmed_log_size: p.confirmed_log_size,
            confirmed_log_root: p.confirmed_log_root,
            amount: TIER_AMOUNT,
        });
        Ok(())
    }

    // ───────────── 兑换 ─────────────

    /// 兑换签名人从发放金库转出 amount（最小单位）。seq 必须等于链上的下一个序号：
    /// 同一序号只会成功一次，所以签名服务可以放心地用同一序号重发过期的交易。
    /// ref_hash：兑换申请编号的哈希，把链上转账和账本记录对应起来。
    pub fn exchange(ctx: Context<Exchange>, seq: u64, amount: u64, ref_hash: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let p = &mut ctx.accounts.protocol;
        require!(!p.exchange_paused, MaollarError::ExchangePaused);
        require_eq!(seq, p.next_exchange_seq, MaollarError::ExchangeSequenceMismatch);
        require!(amount > 0, MaollarError::ZeroAmount);
        require!(amount <= p.max_exchange_per_tx, MaollarError::ExchangeOverTxLimit);
        let window_end = p.window_start.checked_add(p.window_secs).ok_or(MaollarError::ArithmeticOverflow)?;
        if now >= window_end {
            p.window_start = now;
            p.window_used = 0;
        }
        let used = p.window_used.checked_add(amount).ok_or(MaollarError::ArithmeticOverflow)?;
        require!(used <= p.max_exchange_per_window, MaollarError::ExchangeOverWindowLimit);
        let dest = &ctx.accounts.destination;
        require!(
            dest.key() != p.distribution_vault && dest.key() != p.fee_vault,
            MaollarError::InvalidDestination
        );

        let bump = [p.bump];
        let seeds: &[&[u8]] = &[PROTOCOL_SEED, &bump];
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.distribution_vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: dest.to_account_info(),
                    authority: p.to_account_info(),
                },
                &[seeds],
            ),
            amount,
            MAO_DECIMALS,
        )?;
        p.window_used = used;
        p.next_exchange_seq = seq.checked_add(1).ok_or(MaollarError::ArithmeticOverflow)?;
        p.total_exchanged = p.total_exchanged.checked_add(amount).ok_or(MaollarError::ArithmeticOverflow)?;
        emit!(Exchanged {
            seq,
            amount,
            ref_hash,
            destination: dest.key(),
            destination_owner: dest.owner,
        });
        Ok(())
    }

    // ───────────── 销毁 ─────────────

    /// 任何人都可以触发：把 remaining_accounts 里各代币账户扣留的转账费归集到 MAO，
    /// 提取到手续费金库，再把金库余额全部销毁。程序里没有别的路径能动这笔钱。
    pub fn harvest_and_burn<'info>(ctx: Context<'info, HarvestAndBurn<'info>>) -> Result<()> {
        if !ctx.remaining_accounts.is_empty() {
            token_2022_extensions::harvest_withheld_tokens_to_mint(
                CpiContext::new(
                    ctx.accounts.token_program.key(),
                    HarvestWithheldTokensToMint {
                        token_program_id: ctx.accounts.token_program.to_account_info(),
                        mint: ctx.accounts.mint.to_account_info(),
                    },
                ),
                ctx.remaining_accounts.to_vec(),
            )?;
        }
        let p = &mut ctx.accounts.protocol;
        let bump = [p.bump];
        let seeds: &[&[u8]] = &[PROTOCOL_SEED, &bump];
        token_2022_extensions::withdraw_withheld_tokens_from_mint(CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            WithdrawWithheldTokensFromMint {
                token_program_id: ctx.accounts.token_program.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                destination: ctx.accounts.fee_vault.to_account_info(),
                authority: p.to_account_info(),
            },
            &[seeds],
        ))?;
        ctx.accounts.fee_vault.reload()?;
        let amount = ctx.accounts.fee_vault.amount;
        require!(amount > 0, MaollarError::NoFeesToBurn);
        token_interface::burn(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                Burn {
                    mint: ctx.accounts.mint.to_account_info(),
                    from: ctx.accounts.fee_vault.to_account_info(),
                    authority: p.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;
        p.total_burned = p.total_burned.checked_add(amount).ok_or(MaollarError::ArithmeticOverflow)?;
        emit!(FeesBurned { amount, total_burned: p.total_burned });
        Ok(())
    }

    // ───────────── 管理 ─────────────

    /// 守护人或管理员可以暂停兑换；只有管理员能恢复。
    pub fn pause_exchange(ctx: Context<GuardianOrAdmin>) -> Result<()> {
        ctx.accounts.protocol.exchange_paused = true;
        emit!(ExchangePausedChanged { paused: true, by: ctx.accounts.signer.key() });
        Ok(())
    }

    pub fn resume_exchange(ctx: Context<Admin>) -> Result<()> {
        ctx.accounts.protocol.exchange_paused = false;
        emit!(ExchangePausedChanged { paused: false, by: ctx.accounts.admin.key() });
        Ok(())
    }

    pub fn set_exchange_limits(ctx: Context<Admin>, max_per_tx: u64, max_per_window: u64, window_secs: i64) -> Result<()> {
        require_limits(max_per_tx, max_per_window, window_secs)?;
        let p = &mut ctx.accounts.protocol;
        p.max_exchange_per_tx = max_per_tx;
        p.max_exchange_per_window = max_per_window;
        p.window_secs = window_secs;
        emit!(ExchangeLimitsChanged { max_per_tx, max_per_window, window_secs });
        Ok(())
    }

    pub fn set_report_delay(ctx: Context<Admin>, report_delay_secs: i64) -> Result<()> {
        require_delay(report_delay_secs)?;
        ctx.accounts.protocol.report_delay_secs = report_delay_secs;
        emit!(ReportDelayChanged { report_delay_secs });
        Ok(())
    }

    pub fn set_roles(ctx: Context<Admin>, reporter: Pubkey, exchanger: Pubkey, guardian: Pubkey) -> Result<()> {
        let p = &mut ctx.accounts.protocol;
        require_roles(&p.admin, &reporter, &exchanger, &guardian)?;
        p.reporter = reporter;
        p.exchanger = exchanger;
        p.guardian = guardian;
        emit!(RolesChanged { reporter, exchanger, guardian });
        Ok(())
    }

    /// 管理员两步交接：现任提名，新任签名接受。
    pub fn propose_admin(ctx: Context<Admin>, new_admin: Pubkey) -> Result<()> {
        require!(new_admin != Pubkey::default(), MaollarError::InvalidRole);
        ctx.accounts.protocol.pending_admin = new_admin;
        emit!(AdminProposed { new_admin });
        Ok(())
    }

    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        let p = &mut ctx.accounts.protocol;
        let new_admin = ctx.accounts.new_admin.key();
        require_roles(&new_admin, &p.reporter, &p.exchanger, &p.guardian)?;
        p.admin = new_admin;
        p.pending_admin = Pubkey::default();
        emit!(AdminChanged { admin: new_admin });
        Ok(())
    }
}

// ───────────── 规则 ─────────────

/// 发行档位 n 的门槛（美分）：档 1 为首笔销售（> 0），档 n ≥ 2 为 G(n−1) × 10 万美元，
/// G = 1, 2, 3, 5, 8, 13 …（与 docs/03、packages/shared/src/tiers.ts 一致）
pub fn tier_threshold_usd_cents(index: u64) -> Result<u64> {
    require!(index >= 1, MaollarError::TierSequenceMismatch);
    if index == 1 {
        return Ok(1);
    }
    fibonacci(index - 1)?
        .checked_mul(TIER_UNIT_USD_CENTS)
        .ok_or(MaollarError::ArithmeticOverflow.into())
}

/// G(1)=1, G(2)=2, G(n)=G(n−1)+G(n−2)
pub fn fibonacci(n: u64) -> Result<u64> {
    require!(n >= 1, MaollarError::ArithmeticOverflow);
    let (mut a, mut b) = (1u64, 2u64);
    if n == 1 {
        return Ok(1);
    }
    for _ in 2..n {
        let c = a.checked_add(b).ok_or(MaollarError::ArithmeticOverflow)?;
        a = b;
        b = c;
    }
    Ok(b)
}

/// MAO 必须是：8 位小数、铸币权限归 protocol、没有冻结权限、0.5% 转账费（两组参数都是 0.5%，
/// 上限不为 0）、转账费配置权限为空（以后不能改费率）、提取权限归 protocol；
/// 除转账费和元数据外不允许其他扩展（例如永久代理、转账钩子、关闭权限、默认冻结）。
fn check_mint(mint: &AccountInfo, protocol: &Pubkey) -> Result<()> {
    require_keys_eq!(*mint.owner, anchor_spl::token_2022::ID, MaollarError::InvalidMint);
    let data = mint.try_borrow_data()?;
    let state = StateWithExtensions::<SplMint>::unpack(&data).map_err(|_| MaollarError::InvalidMint)?;
    let base = state.base;
    require_eq!(base.decimals, MAO_DECIMALS, MaollarError::InvalidMint);
    let mint_authority: Option<_> = base.mint_authority.into();
    let mint_authority = mint_authority.map(|k: Pubkey| k.to_bytes());
    require!(mint_authority == Some(protocol.to_bytes()), MaollarError::MintAuthorityNotProtocol);
    require!(base.freeze_authority.is_none(), MaollarError::FreezeAuthorityPresent);

    for ext in state.get_extension_types().map_err(|_| MaollarError::InvalidMint)? {
        match ext {
            ExtensionType::TransferFeeConfig | ExtensionType::MetadataPointer | ExtensionType::TokenMetadata => {}
            _ => return err!(MaollarError::ForbiddenMintExtension),
        }
    }
    let fee = state.get_extension::<TransferFeeConfig>().map_err(|_| MaollarError::TransferFeeMisconfigured)?;
    let config_authority: Option<Pubkey> = Option::from(fee.transfer_fee_config_authority);
    require!(config_authority.is_none(), MaollarError::TransferFeeMisconfigured);
    let withdraw: Option<Pubkey> = Option::from(fee.withdraw_withheld_authority);
    let withdraw = withdraw.map(|k| k.to_bytes());
    require!(withdraw == Some(protocol.to_bytes()), MaollarError::TransferFeeMisconfigured);
    for f in [&fee.older_transfer_fee, &fee.newer_transfer_fee] {
        require!(u16::from(f.transfer_fee_basis_points) == TRANSFER_FEE_BPS, MaollarError::TransferFeeMisconfigured);
        require!(u64::from(f.maximum_fee) > 0, MaollarError::TransferFeeMisconfigured);
    }
    Ok(())
}

fn require_delay(secs: i64) -> Result<()> {
    require!(
        (MIN_REPORT_DELAY_SECS..=MAX_REPORT_DELAY_SECS).contains(&secs),
        MaollarError::InvalidDelay
    );
    Ok(())
}

fn require_limits(per_tx: u64, per_window: u64, window_secs: i64) -> Result<()> {
    require!(per_tx > 0 && per_tx <= per_window, MaollarError::InvalidLimits);
    require!((MIN_WINDOW_SECS..=MAX_WINDOW_SECS).contains(&window_secs), MaollarError::InvalidLimits);
    Ok(())
}

/// 各角色都不能为空，兑换签名人不能同时是管理员或守护人（热钥匙泄露时还有别人能暂停）
fn require_roles(admin: &Pubkey, reporter: &Pubkey, exchanger: &Pubkey, guardian: &Pubkey) -> Result<()> {
    let none = Pubkey::default();
    require!(
        *admin != none && *reporter != none && *exchanger != none && *guardian != none,
        MaollarError::InvalidRole
    );
    require!(exchanger != admin && exchanger != guardian, MaollarError::InvalidRole);
    require!(reporter != guardian, MaollarError::InvalidRole);
    Ok(())
}

fn clear_pending(p: &mut Protocol) {
    p.pending_sales_usd_cents = 0;
    p.pending_log_size = 0;
    p.pending_log_root = [0; 32];
    p.pending_reported_at = 0;
    p.has_pending_report = false;
}

// ───────────── 账户 ─────────────

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitParams {
    pub admin: Pubkey,
    pub reporter: Pubkey,
    pub exchanger: Pubkey,
    pub guardian: Pubkey,
    pub report_delay_secs: i64,
    pub max_exchange_per_tx: u64,
    pub max_exchange_per_window: u64,
    pub window_secs: i64,
}

#[account]
#[derive(InitSpace)]
pub struct Protocol {
    pub version: u8,
    pub bump: u8,
    pub distribution_vault_bump: u8,
    pub fee_vault_bump: u8,
    pub admin: Pubkey,
    pub pending_admin: Pubkey,
    pub reporter: Pubkey,
    pub exchanger: Pubkey,
    pub guardian: Pubkey,
    pub mint: Pubkey,
    pub distribution_vault: Pubkey,
    pub fee_vault: Pubkey,
    pub genesis_token_account: Pubkey,
    /// 已铸到第几档（0 = 只有创世档）
    pub tiers_minted: u64,
    pub confirmed_sales_usd_cents: u64,
    pub confirmed_log_size: u64,
    pub confirmed_log_root: [u8; 32],
    pub pending_sales_usd_cents: u64,
    pub pending_log_size: u64,
    pub pending_log_root: [u8; 32],
    pub pending_reported_at: i64,
    pub has_pending_report: bool,
    pub report_delay_secs: i64,
    pub exchange_paused: bool,
    pub next_exchange_seq: u64,
    pub max_exchange_per_tx: u64,
    pub max_exchange_per_window: u64,
    pub window_secs: i64,
    pub window_start: i64,
    pub window_used: u64,
    pub total_exchanged: u64,
    pub total_burned: u64,
    pub reserved: [u8; 128],
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub upgrade_authority: Signer<'info>,

    #[account(
        constraint = program.programdata_address()? == Some(program_data.key()) @ MaollarError::NotUpgradeAuthority
    )]
    pub program: Program<'info, crate::program::MaollarProtocol>,

    #[account(
        constraint = program_data.upgrade_authority_address == Some(upgrade_authority.key()) @ MaollarError::NotUpgradeAuthority
    )]
    pub program_data: Box<Account<'info, ProgramData>>,

    #[account(init, payer = upgrade_authority, space = 8 + Protocol::INIT_SPACE, seeds = [PROTOCOL_SEED], bump)]
    pub protocol: Box<Account<'info, Protocol>>,

    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(token::mint = mint, token::token_program = token_program)]
    pub genesis_token_account: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        init,
        payer = upgrade_authority,
        seeds = [DISTRIBUTION_VAULT_SEED],
        bump,
        token::mint = mint,
        token::authority = protocol,
        token::token_program = token_program,
    )]
    pub distribution_vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        init,
        payer = upgrade_authority,
        seeds = [FEE_VAULT_SEED],
        bump,
        token::mint = mint,
        token::authority = protocol,
        token::token_program = token_program,
    )]
    pub fee_vault: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(address = anchor_spl::token_2022::ID @ MaollarError::InvalidMint)]
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Reporter<'info> {
    #[account(mut, seeds = [PROTOCOL_SEED], bump = protocol.bump, has_one = reporter @ MaollarError::Unauthorized)]
    pub protocol: Box<Account<'info, Protocol>>,
    pub reporter: Signer<'info>,
}

#[derive(Accounts)]
pub struct Permissionless<'info> {
    #[account(mut, seeds = [PROTOCOL_SEED], bump = protocol.bump)]
    pub protocol: Box<Account<'info, Protocol>>,
}

#[derive(Accounts)]
pub struct GuardianOrAdmin<'info> {
    #[account(
        mut,
        seeds = [PROTOCOL_SEED],
        bump = protocol.bump,
        constraint = signer.key() == protocol.guardian || signer.key() == protocol.admin @ MaollarError::Unauthorized
    )]
    pub protocol: Box<Account<'info, Protocol>>,
    pub signer: Signer<'info>,
}

#[derive(Accounts)]
pub struct Admin<'info> {
    #[account(mut, seeds = [PROTOCOL_SEED], bump = protocol.bump, has_one = admin @ MaollarError::Unauthorized)]
    pub protocol: Box<Account<'info, Protocol>>,
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    #[account(
        mut,
        seeds = [PROTOCOL_SEED],
        bump = protocol.bump,
        constraint = protocol.pending_admin != Pubkey::default() && protocol.pending_admin == new_admin.key() @ MaollarError::Unauthorized
    )]
    pub protocol: Box<Account<'info, Protocol>>,
    pub new_admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct MintNextTier<'info> {
    #[account(mut, seeds = [PROTOCOL_SEED], bump = protocol.bump, has_one = mint, has_one = distribution_vault)]
    pub protocol: Box<Account<'info, Protocol>>,
    #[account(mut)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub distribution_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = anchor_spl::token_2022::ID)]
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Exchange<'info> {
    #[account(
        mut,
        seeds = [PROTOCOL_SEED],
        bump = protocol.bump,
        has_one = exchanger @ MaollarError::Unauthorized,
        has_one = mint,
        has_one = distribution_vault
    )]
    pub protocol: Box<Account<'info, Protocol>>,
    pub exchanger: Signer<'info>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub distribution_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = mint, token::token_program = token_program)]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = anchor_spl::token_2022::ID)]
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct HarvestAndBurn<'info> {
    #[account(mut, seeds = [PROTOCOL_SEED], bump = protocol.bump, has_one = mint, has_one = fee_vault)]
    pub protocol: Box<Account<'info, Protocol>>,
    #[account(mut)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub fee_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = anchor_spl::token_2022::ID)]
    pub token_program: Interface<'info, TokenInterface>,
}

// ───────────── 事件 ─────────────

#[event]
pub struct ProtocolInitialized {
    pub admin: Pubkey,
    pub reporter: Pubkey,
    pub exchanger: Pubkey,
    pub guardian: Pubkey,
    pub mint: Pubkey,
    pub genesis_token_account: Pubkey,
    pub genesis_owner: Pubkey,
    pub genesis_amount: u64,
}

#[event]
pub struct SalesReported {
    pub sales_usd_cents: u64,
    pub log_size: u64,
    pub log_root: [u8; 32],
    pub confirmable_at: i64,
}

#[event]
pub struct SalesConfirmed {
    pub sales_usd_cents: u64,
    pub log_size: u64,
    pub log_root: [u8; 32],
}

#[event]
pub struct ReportVetoed {
    pub by: Pubkey,
    pub sales_usd_cents: u64,
    pub log_size: u64,
    pub reason_hash: [u8; 32],
}

#[event]
pub struct TierMinted {
    pub index: u64,
    pub threshold_usd_cents: u64,
    pub confirmed_sales_usd_cents: u64,
    pub confirmed_log_size: u64,
    pub confirmed_log_root: [u8; 32],
    pub amount: u64,
}

#[event]
pub struct Exchanged {
    pub seq: u64,
    pub amount: u64,
    pub ref_hash: [u8; 32],
    pub destination: Pubkey,
    pub destination_owner: Pubkey,
}

#[event]
pub struct FeesBurned {
    pub amount: u64,
    pub total_burned: u64,
}

#[event]
pub struct ExchangePausedChanged {
    pub paused: bool,
    pub by: Pubkey,
}

#[event]
pub struct ExchangeLimitsChanged {
    pub max_per_tx: u64,
    pub max_per_window: u64,
    pub window_secs: i64,
}

#[event]
pub struct ReportDelayChanged {
    pub report_delay_secs: i64,
}

#[event]
pub struct RolesChanged {
    pub reporter: Pubkey,
    pub exchanger: Pubkey,
    pub guardian: Pubkey,
}

#[event]
pub struct AdminProposed {
    pub new_admin: Pubkey,
}

#[event]
pub struct AdminChanged {
    pub admin: Pubkey,
}

#[error_code]
pub enum MaollarError {
    #[msg("Genesis supply must be exactly 100,000,000 MAO and held by the genesis account.")]
    GenesisSupplyMismatch,
    #[msg("Only the program upgrade authority can initialize.")]
    NotUpgradeAuthority,
    #[msg("Mint is not a Token-2022 mint with 8 decimals.")]
    InvalidMint,
    #[msg("Mint authority must be the protocol account.")]
    MintAuthorityNotProtocol,
    #[msg("Mint must not have a freeze authority.")]
    FreezeAuthorityPresent,
    #[msg("Mint has an extension that is not allowed.")]
    ForbiddenMintExtension,
    #[msg("Transfer fee must be 0.5%, non-zero maximum, fixed, and withdrawable only by the protocol.")]
    TransferFeeMisconfigured,
    #[msg("Signer is not allowed to do this.")]
    Unauthorized,
    #[msg("Invalid role configuration.")]
    InvalidRole,
    #[msg("Report delay out of range.")]
    InvalidDelay,
    #[msg("Invalid exchange limits.")]
    InvalidLimits,
    #[msg("Reported sales cannot decrease.")]
    SalesCannotDecrease,
    #[msg("Reported log size cannot shrink.")]
    LogCannotShrink,
    #[msg("There is no pending report.")]
    NoPendingReport,
    #[msg("The pending report is still in its delay period.")]
    ReportStillInDelay,
    #[msg("Requested tier is not the next tier.")]
    TierSequenceMismatch,
    #[msg("Confirmed sales have not reached the next tier threshold.")]
    TierNotReached,
    #[msg("Exchange is paused.")]
    ExchangePaused,
    #[msg("Exchange sequence number is not the next one.")]
    ExchangeSequenceMismatch,
    #[msg("Amount must be greater than zero.")]
    ZeroAmount,
    #[msg("Amount exceeds the per-transaction limit.")]
    ExchangeOverTxLimit,
    #[msg("Amount exceeds the limit for the current window.")]
    ExchangeOverWindowLimit,
    #[msg("Destination cannot be a protocol vault.")]
    InvalidDestination,
    #[msg("There are no collected fees to burn.")]
    NoFeesToBurn,
    #[msg("Arithmetic overflow.")]
    ArithmeticOverflow,
}
