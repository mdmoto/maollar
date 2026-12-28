//! 在 LiteSVM（本地模拟的 Solana 运行环境）里加载编译好的程序，逐条验证发行、上报、兑换、销毁和权限规则。
//! 先运行 `cargo build-sbf` 生成 target/deploy/maollar_protocol.so，再运行 `cargo test`。
//! 指令和代币操作都按链上格式手工编码，不依赖 Anchor 客户端，顺便核对了对外的指令格式。

use litesvm::LiteSVM;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const PROGRAM_ID: &str = "Dav2M7EdxjbRbUFqf87WKYtLVjeXAdxWoxNpg7RWzYFJ";
const TOKEN_2022: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ATA_PROGRAM: &str = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const UPGRADEABLE_LOADER: &str = "BPFLoaderUpgradeab1e11111111111111111111111";
const SYSTEM: &str = "11111111111111111111111111111111";

const UNIT: u64 = 100_000_000;
const TIER: u64 = 100_000_000 * UNIT;
const DELAY: i64 = 3600;
const WINDOW: i64 = 86_400;

fn a(s: &str) -> Address {
    s.parse().unwrap()
}
fn program() -> Address {
    a(PROGRAM_ID)
}
fn t22() -> Address {
    a(TOKEN_2022)
}
fn pda(seed: &[u8]) -> Address {
    Address::find_program_address(&[seed], &program()).0
}
fn protocol() -> Address {
    pda(b"protocol")
}
fn dist_vault() -> Address {
    pda(b"distribution-vault")
}
fn fee_vault() -> Address {
    pda(b"fee-vault")
}
fn ata(owner: &Address, mint: &Address) -> Address {
    Address::find_program_address(&[owner.as_ref(), t22().as_ref(), mint.as_ref()], &a(ATA_PROGRAM)).0
}
fn disc(name: &str) -> Vec<u8> {
    Sha256::digest(format!("global:{name}").as_bytes())[..8].to_vec()
}

struct Env {
    svm: LiteSVM,
    payer: Keypair,
    admin: Keypair,
    reporter: Keypair,
    exchanger: Keypair,
    guardian: Keypair,
    team: Keypair,
    mint: Keypair,
}

#[derive(Clone, Copy)]
struct MintOpts {
    freeze: bool,
    config_authority: bool,
    permanent_delegate: bool,
    hand_over_mint_authority: bool,
    max_fee: u64,
}

impl Default for MintOpts {
    fn default() -> Self {
        Self { freeze: false, config_authority: false, permanent_delegate: false, hand_over_mint_authority: true, max_fee: u64::MAX }
    }
}

fn opt_key(k: Option<&Address>) -> Vec<u8> {
    match k {
        Some(k) => [&[1u8][..], k.as_ref()].concat(),
        None => vec![0],
    }
}

impl Env {
    fn new(opts: MintOpts) -> Self {
        let mut svm = LiteSVM::new();
        let so = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/maollar_protocol.so"))
            .expect("run `cargo build-sbf` first");
        svm.add_program(program(), &so).unwrap();
        let env = Env {
            svm,
            payer: Keypair::new(),
            admin: Keypair::new(),
            reporter: Keypair::new(),
            exchanger: Keypair::new(),
            guardian: Keypair::new(),
            team: Keypair::new(),
            mint: Keypair::new(),
        };
        let mut env = env;
        for k in [env.payer.pubkey(), env.admin.pubkey(), env.reporter.pubkey(), env.exchanger.pubkey(), env.guardian.pubkey()] {
            env.svm.airdrop(&k, 100_000_000_000).unwrap();
        }
        env.set_upgrade_authority(&env.payer.pubkey());
        env.create_mint(opts);
        env
    }

    /// LiteSVM 部署的程序没有升级权限；改写 ProgramData 的元数据，把升级权限设成 who
    fn set_upgrade_authority(&mut self, who: &Address) {
        let (pd, _) = Address::find_program_address(&[program().as_ref()], &a(UPGRADEABLE_LOADER));
        let mut acc = self.svm.get_account(&pd).unwrap();
        acc.data[12] = 1;
        acc.data[13..45].copy_from_slice(who.as_ref());
        self.svm.set_account(pd, acc).unwrap();
    }

    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<Vec<String>, Vec<String>> {
        self.svm.expire_blockhash();
        let mut all: Vec<&Keypair> = vec![&self.payer];
        all.extend_from_slice(signers);
        let msg = Message::new(ixs, Some(&self.payer.pubkey()));
        let tx = Transaction::new(&all, msg, self.svm.latest_blockhash());
        match self.svm.send_transaction(tx) {
            Ok(m) => Ok(m.logs),
            Err(e) => Err([e.meta.logs, vec![format!("{:?}", e.err)]].concat()),
        }
    }

    fn create_mint(&mut self, o: MintOpts) {
        let mint = self.mint.pubkey();
        let mut space = 165 + 1 + 4 + 108;
        if o.permanent_delegate {
            space += 4 + 32;
        }
        let lamports = self.svm.minimum_balance_for_rent_exemption(space);
        let mut create = vec![0u8, 0, 0, 0];
        create.extend(lamports.to_le_bytes());
        create.extend((space as u64).to_le_bytes());
        create.extend(t22().as_ref());
        let mut ixs = vec![Instruction::new_with_bytes(
            a(SYSTEM),
            &create,
            vec![AccountMeta::new(self.payer.pubkey(), true), AccountMeta::new(mint, true)],
        )];
        let mut fee = vec![26u8, 0];
        let payer = self.payer.pubkey();
        fee.extend(opt_key(if o.config_authority { Some(&payer) } else { None }));
        fee.extend(opt_key(Some(&protocol())));
        fee.extend(50u16.to_le_bytes());
        fee.extend(o.max_fee.to_le_bytes());
        ixs.push(Instruction::new_with_bytes(t22(), &fee, vec![AccountMeta::new(mint, false)]));
        if o.permanent_delegate {
            let mut d = vec![35u8];
            d.extend(payer.as_ref());
            ixs.push(Instruction::new_with_bytes(t22(), &d, vec![AccountMeta::new(mint, false)]));
        }
        let mut init = vec![20u8, 8];
        init.extend(payer.as_ref());
        init.extend(opt_key(if o.freeze { Some(&payer) } else { None }));
        ixs.push(Instruction::new_with_bytes(t22(), &init, vec![AccountMeta::new(mint, false)]));
        let team = self.team.pubkey();
        ixs.push(self.create_ata_ix(&team));
        ixs.push(mint_to_ix(&mint, &ata(&team, &mint), &payer, TIER));
        if o.hand_over_mint_authority {
            let mut sa = vec![6u8, 0];
            sa.extend(opt_key(Some(&protocol())));
            ixs.push(Instruction::new_with_bytes(t22(), &sa, vec![AccountMeta::new(mint, false), AccountMeta::new_readonly(payer, true)]));
        }
        let m = self.mint.insecure_clone();
        self.send(&ixs, &[&m]).expect("create mint");
    }

    fn create_ata_ix(&self, owner: &Address) -> Instruction {
        let mint = self.mint.pubkey();
        Instruction::new_with_bytes(
            a(ATA_PROGRAM),
            &[1],
            vec![
                AccountMeta::new(self.payer.pubkey(), true),
                AccountMeta::new(ata(owner, &mint), false),
                AccountMeta::new_readonly(*owner, false),
                AccountMeta::new_readonly(mint, false),
                AccountMeta::new_readonly(a(SYSTEM), false),
                AccountMeta::new_readonly(t22(), false),
            ],
        )
    }

    fn user_ata(&mut self) -> Address {
        let owner = Keypair::new().pubkey();
        let ix = self.create_ata_ix(&owner);
        self.send(&[ix], &[]).unwrap();
        ata(&owner, &self.mint.pubkey())
    }

    fn init_ix(&self, signer: &Address, admin: &Address, reporter: &Address, exchanger: &Address, guardian: &Address) -> Instruction {
        let mut d = disc("initialize");
        for k in [admin, reporter, exchanger, guardian] {
            d.extend(k.as_ref());
        }
        d.extend(DELAY.to_le_bytes());
        d.extend((1_000 * UNIT).to_le_bytes()); // 单笔上限 1000 MAO
        d.extend((2_500 * UNIT).to_le_bytes()); // 每个时间窗 2500 MAO
        d.extend(WINDOW.to_le_bytes());
        let (pd, _) = Address::find_program_address(&[program().as_ref()], &a(UPGRADEABLE_LOADER));
        let mint = self.mint.pubkey();
        Instruction::new_with_bytes(
            program(),
            &d,
            vec![
                AccountMeta::new(*signer, true),
                AccountMeta::new_readonly(program(), false),
                AccountMeta::new_readonly(pd, false),
                AccountMeta::new(protocol(), false),
                AccountMeta::new_readonly(mint, false),
                AccountMeta::new_readonly(ata(&self.team.pubkey(), &mint), false),
                AccountMeta::new(dist_vault(), false),
                AccountMeta::new(fee_vault(), false),
                AccountMeta::new_readonly(t22(), false),
                AccountMeta::new_readonly(a(SYSTEM), false),
            ],
        )
    }

    fn initialize(&mut self) -> Result<Vec<String>, Vec<String>> {
        let ix = self.init_ix(&self.payer.pubkey(), &self.admin.pubkey(), &self.reporter.pubkey(), &self.exchanger.pubkey(), &self.guardian.pubkey());
        self.send(&[ix], &[])
    }

    fn report(&mut self, who: &Keypair, cents: u64, size: u64) -> Result<Vec<String>, Vec<String>> {
        let mut d = disc("report_sales");
        d.extend(cents.to_le_bytes());
        d.extend(size.to_le_bytes());
        d.extend([7u8; 32]);
        let ix = Instruction::new_with_bytes(program(), &d, vec![AccountMeta::new(protocol(), false), AccountMeta::new_readonly(who.pubkey(), true)]);
        let k = clone(who);
        self.send(&[ix], &[&k])
    }

    fn confirm(&mut self) -> Result<Vec<String>, Vec<String>> {
        let ix = Instruction::new_with_bytes(program(), &disc("confirm_report"), vec![AccountMeta::new(protocol(), false)]);
        self.send(&[ix], &[])
    }

    fn signed(&mut self, name: &str, args: &[u8], who: &Keypair) -> Result<Vec<String>, Vec<String>> {
        let mut d = disc(name);
        d.extend_from_slice(args);
        let ix = Instruction::new_with_bytes(program(), &d, vec![AccountMeta::new(protocol(), false), AccountMeta::new_readonly(who.pubkey(), true)]);
        let k = clone(who);
        self.send(&[ix], &[&k])
    }

    fn mint_tier(&mut self, index: u64) -> Result<Vec<String>, Vec<String>> {
        let mut d = disc("mint_next_tier");
        d.extend(index.to_le_bytes());
        let ix = Instruction::new_with_bytes(
            program(),
            &d,
            vec![
                AccountMeta::new(protocol(), false),
                AccountMeta::new(self.mint.pubkey(), false),
                AccountMeta::new(dist_vault(), false),
                AccountMeta::new_readonly(t22(), false),
            ],
        );
        self.send(&[ix], &[])
    }

    fn exchange(&mut self, who: &Keypair, seq: u64, amount: u64, dest: &Address) -> Result<Vec<String>, Vec<String>> {
        let mut d = disc("exchange");
        d.extend(seq.to_le_bytes());
        d.extend(amount.to_le_bytes());
        d.extend([9u8; 32]);
        let ix = Instruction::new_with_bytes(
            program(),
            &d,
            vec![
                AccountMeta::new(protocol(), false),
                AccountMeta::new_readonly(who.pubkey(), true),
                AccountMeta::new_readonly(self.mint.pubkey(), false),
                AccountMeta::new(dist_vault(), false),
                AccountMeta::new(*dest, false),
                AccountMeta::new_readonly(t22(), false),
            ],
        );
        let k = clone(who);
        self.send(&[ix], &[&k])
    }

    fn burn(&mut self, sources: &[Address]) -> Result<Vec<String>, Vec<String>> {
        let mut metas = vec![
            AccountMeta::new(protocol(), false),
            AccountMeta::new(self.mint.pubkey(), false),
            AccountMeta::new(fee_vault(), false),
            AccountMeta::new_readonly(t22(), false),
        ];
        metas.extend(sources.iter().map(|s| AccountMeta::new(*s, false)));
        let ix = Instruction::new_with_bytes(program(), &disc("harvest_and_burn"), metas);
        self.send(&[ix], &[])
    }

    fn warp(&mut self, secs: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp += secs;
        c.slot += 1;
        self.svm.set_sysvar(&c);
    }

    fn account(&self, k: &Address) -> Account {
        self.svm.get_account(k).unwrap()
    }
    fn token_amount(&self, k: &Address) -> u64 {
        u64::from_le_bytes(self.account(k).data[64..72].try_into().unwrap())
    }
    fn supply(&self) -> u64 {
        u64::from_le_bytes(self.account(&self.mint.pubkey()).data[36..44].try_into().unwrap())
    }
    /// Protocol 账户里的字段（按声明顺序的偏移）
    fn state_u64(&self, offset: usize) -> u64 {
        u64::from_le_bytes(self.account(&protocol()).data[offset..offset + 8].try_into().unwrap())
    }
}

// Protocol 布局：8 判别 + 4×u8 + 9×Pubkey(288) = 300 起
const OFF_TIERS: usize = 300;
const OFF_CONFIRMED_SALES: usize = 308;
const OFF_NEXT_SEQ: usize = 300 + 8 * 3 + 32 + 8 * 2 + 32 + 8 + 1 + 8 + 1;
const OFF_TOTAL_BURNED: usize = OFF_NEXT_SEQ + 8 * 7;

fn clone(k: &Keypair) -> Keypair {
    k.insecure_clone()
}

fn mint_to_ix(mint: &Address, dest: &Address, auth: &Address, amount: u64) -> Instruction {
    let mut d = vec![14u8];
    d.extend(amount.to_le_bytes());
    d.push(8);
    Instruction::new_with_bytes(t22(), &d, vec![AccountMeta::new(*mint, false), AccountMeta::new(*dest, false), AccountMeta::new_readonly(*auth, true)])
}

fn fails_with(r: Result<Vec<String>, Vec<String>>, code: &str) {
    match r {
        Ok(logs) => panic!("expected {code}, but succeeded: {logs:#?}"),
        Err(logs) => assert!(logs.iter().any(|l| l.contains(code)), "expected {code}, got {logs:#?}"),
    }
}

/// 把发行推进到第 1 档：首笔销售上报、等待期、确认、铸币
fn ready(env: &mut Env) {
    env.initialize().expect("initialize");
    let r = clone(&env.reporter);
    env.report(&r, 5_000, 10).unwrap();
    env.warp(DELAY);
    env.confirm().unwrap();
    env.mint_tier(1).unwrap();
}

#[test]
fn tier_thresholds_follow_docs_03() {
    use maollar_protocol::tier_threshold_usd_cents as t;
    let k = 100_000 * 100;
    assert_eq!(t(1).unwrap(), 1);
    let expected = [1, 2, 3, 5, 8, 13, 21];
    for (i, g) in expected.iter().enumerate() {
        assert_eq!(t(i as u64 + 2).unwrap(), g * k, "tier {}", i + 2);
    }
    assert!(t(0).is_err());
    assert!(t(200).is_err()); // 溢出时报错，不会绕回
}

#[test]
fn initialize_requires_upgrade_authority() {
    let mut env = Env::new(MintOpts::default());
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 10_000_000_000).unwrap();
    let ix = env.init_ix(&stranger.pubkey(), &env.admin.pubkey(), &env.reporter.pubkey(), &env.exchanger.pubkey(), &env.guardian.pubkey());
    fails_with(env.send(&[ix], &[&stranger]), "NotUpgradeAuthority");
    env.initialize().expect("upgrade authority can initialize");
    fails_with(env.initialize(), "already in use");
}

#[test]
fn initialize_rejects_unsafe_mints() {
    let cases: [(MintOpts, &str); 5] = [
        (MintOpts { freeze: true, ..Default::default() }, "FreezeAuthorityPresent"),
        (MintOpts { config_authority: true, ..Default::default() }, "TransferFeeMisconfigured"),
        (MintOpts { max_fee: 0, ..Default::default() }, "TransferFeeMisconfigured"),
        (MintOpts { permanent_delegate: true, ..Default::default() }, "ForbiddenMintExtension"),
        (MintOpts { hand_over_mint_authority: false, ..Default::default() }, "MintAuthorityNotProtocol"),
    ];
    for (opts, code) in cases {
        let mut env = Env::new(opts);
        fails_with(env.initialize(), code);
    }
}

#[test]
fn initialize_rejects_bad_roles() {
    let mut env = Env::new(MintOpts::default());
    let e = env.exchanger.pubkey();
    let ix = env.init_ix(&env.payer.pubkey(), &env.admin.pubkey(), &env.reporter.pubkey(), &e, &e);
    fails_with(env.send(&[ix], &[]), "InvalidRole");
}

#[test]
fn issuance_needs_confirmed_sales_and_goes_in_order() {
    let mut env = Env::new(MintOpts::default());
    env.initialize().unwrap();
    fails_with(env.mint_tier(1), "TierNotReached");

    let r = clone(&env.reporter);
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    fails_with(env.report(&stranger, 5_000, 10), "Unauthorized");
    env.report(&r, 5_000, 10).unwrap();
    fails_with(env.confirm(), "ReportStillInDelay");
    fails_with(env.mint_tier(1), "TierNotReached"); // 待确认的上报不算数
    env.warp(DELAY);
    env.confirm().unwrap();
    assert_eq!(env.state_u64(OFF_CONFIRMED_SALES), 5_000);

    fails_with(env.mint_tier(2), "TierSequenceMismatch");
    env.mint_tier(1).unwrap();
    assert_eq!(env.supply(), 2 * TIER);
    assert_eq!(env.token_amount(&dist_vault()), TIER);
    fails_with(env.mint_tier(1), "TierSequenceMismatch");
    fails_with(env.mint_tier(2), "TierNotReached");

    // 累计 10 万美元：第 2 档
    fails_with(env.report(&r, 4_999, 11), "SalesCannotDecrease");
    fails_with(env.report(&r, 10_000_000, 10), "LogCannotShrink");
    env.report(&r, 10_000_000, 20).unwrap();
    env.warp(DELAY);
    env.confirm().unwrap();
    env.mint_tier(2).unwrap();
    assert_eq!(env.state_u64(OFF_TIERS), 2);
    assert_eq!(env.supply(), 3 * TIER);
    fails_with(env.mint_tier(3), "TierNotReached");
}

#[test]
fn guardian_can_veto_a_pending_report() {
    let mut env = Env::new(MintOpts::default());
    env.initialize().unwrap();
    let (r, g, x) = (clone(&env.reporter), clone(&env.guardian), clone(&env.exchanger));
    env.report(&r, 999_999_999_999, 10).unwrap();
    fails_with(env.signed("veto_report", &[0u8; 32], &x), "Unauthorized");
    env.signed("veto_report", &[0u8; 32], &g).unwrap();
    env.warp(DELAY);
    fails_with(env.confirm(), "NoPendingReport");
    assert_eq!(env.state_u64(OFF_CONFIRMED_SALES), 0);
    fails_with(env.mint_tier(1), "TierNotReached");
}

#[test]
fn exchange_rules() {
    let mut env = Env::new(MintOpts::default());
    ready(&mut env);
    let (x, g, ad) = (clone(&env.exchanger), clone(&env.guardian), clone(&env.admin));
    let user = env.user_ata();

    fails_with(env.exchange(&g, 0, UNIT, &user), "Unauthorized");
    fails_with(env.exchange(&x, 1, UNIT, &user), "ExchangeSequenceMismatch");
    fails_with(env.exchange(&x, 0, 0, &user), "ZeroAmount");
    fails_with(env.exchange(&x, 0, 1_001 * UNIT, &user), "ExchangeOverTxLimit");
    fails_with(env.exchange(&x, 0, UNIT, &fee_vault()), "InvalidDestination");

    env.exchange(&x, 0, 1_000 * UNIT, &user).unwrap();
    // 0.5% 转账费扣留在收款账户里：到账 995 MAO
    assert_eq!(env.token_amount(&user), 995 * UNIT);
    // 同一序号不能再成功一次（换了区块哈希的重发也不行）
    fails_with(env.exchange(&x, 0, 1_000 * UNIT, &user), "ExchangeSequenceMismatch");
    env.exchange(&x, 1, 1_000 * UNIT, &user).unwrap();
    fails_with(env.exchange(&x, 2, 600 * UNIT, &user), "ExchangeOverWindowLimit");
    env.exchange(&x, 2, 500 * UNIT, &user).unwrap();

    env.signed("pause_exchange", &[], &g).unwrap();
    env.warp(WINDOW);
    fails_with(env.exchange(&x, 3, UNIT, &user), "ExchangePaused");
    fails_with(env.signed("resume_exchange", &[], &g), "Unauthorized");
    env.signed("resume_exchange", &[], &ad).unwrap();
    env.exchange(&x, 3, 1_000 * UNIT, &user).unwrap(); // 新的时间窗
    assert_eq!(env.state_u64(OFF_NEXT_SEQ), 4);
    assert_eq!(env.token_amount(&dist_vault()), TIER - 3_500 * UNIT);
}

#[test]
fn withheld_fees_can_only_be_burned() {
    let mut env = Env::new(MintOpts::default());
    ready(&mut env);
    let x = clone(&env.exchanger);
    let user = env.user_ata();
    fails_with(env.burn(&[user]), "NoFeesToBurn");
    env.exchange(&x, 0, 1_000 * UNIT, &user).unwrap();
    let before = env.supply();
    let logs = env.burn(&[user]).unwrap();
    assert!(logs.iter().any(|l| l.contains("Program data:")), "FeesBurned event emitted");
    assert_eq!(env.supply(), before - 5 * UNIT);
    assert_eq!(env.state_u64(OFF_TOTAL_BURNED), 5 * UNIT);
    assert_eq!(env.token_amount(&fee_vault()), 0);
    fails_with(env.burn(&[user]), "NoFeesToBurn");
}

#[test]
fn admin_controls_and_handover() {
    let mut env = Env::new(MintOpts::default());
    env.initialize().unwrap();
    let (ad, g) = (clone(&env.admin), clone(&env.guardian));

    let mut limits = Vec::new();
    limits.extend((10 * UNIT).to_le_bytes());
    limits.extend((5 * UNIT).to_le_bytes());
    limits.extend(WINDOW.to_le_bytes());
    fails_with(env.signed("set_exchange_limits", &limits, &ad), "InvalidLimits"); // 单笔不能大于时间窗
    fails_with(env.signed("set_report_delay", &1i64.to_le_bytes(), &ad), "InvalidDelay");
    fails_with(env.signed("set_report_delay", &(2 * DELAY).to_le_bytes(), &g), "Unauthorized");
    env.signed("set_report_delay", &(2 * DELAY).to_le_bytes(), &ad).unwrap();

    let mut roles = Vec::new();
    let e = env.exchanger.pubkey();
    roles.extend(env.reporter.pubkey().as_ref());
    roles.extend(e.as_ref());
    roles.extend(e.as_ref());
    fails_with(env.signed("set_roles", &roles, &ad), "InvalidRole");

    let next = Keypair::new();
    env.svm.airdrop(&next.pubkey(), 1_000_000_000).unwrap();
    env.signed("propose_admin", next.pubkey().as_ref(), &ad).unwrap();
    fails_with(env.signed("accept_admin", &[], &g), "Unauthorized");
    env.signed("accept_admin", &[], &next).unwrap();
    fails_with(env.signed("resume_exchange", &[], &ad), "Unauthorized");
    env.signed("resume_exchange", &[], &next).unwrap();
}
