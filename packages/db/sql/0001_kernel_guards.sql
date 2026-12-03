-- 内核兜底规则（可重复执行）。在 drizzle 迁移之后运行。
-- 应用层已经做了同样的检查；这里保证即使绕过应用直接连库，也无法改写历史或产生平台利润。

INSERT INTO log_state (id, next_seq) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;
INSERT INTO gmv_state (id, progress, deficit) VALUES (1, 0, 0) ON CONFLICT (id) DO NOTHING;

-- 1. 事实表只能追加
CREATE OR REPLACE FUNCTION maollar_forbid_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'MAOLLAR_APPEND_ONLY: % on % is not allowed', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['events', 'ledger_accounts', 'ledger_transfers', 'tree_heads'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION maollar_forbid_mutation()',
      t || '_append_only', t);
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_no_truncate', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION maollar_forbid_mutation()',
      t || '_no_truncate', t);
  END LOOP;
END;
$$;

-- 2. 转账类型、资产一致、平台利润恒为 0
ALTER TABLE ledger_transfers DROP CONSTRAINT IF EXISTS ledger_transfers_kind_valid;
ALTER TABLE ledger_transfers ADD CONSTRAINT ledger_transfers_kind_valid
  CHECK (kind IN ('single', 'pending', 'post', 'void'));

CREATE OR REPLACE FUNCTION maollar_check_transfer() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE d ledger_accounts; c ledger_accounts;
BEGIN
  SELECT * INTO d FROM ledger_accounts WHERE code = NEW.debit;
  SELECT * INTO c FROM ledger_accounts WHERE code = NEW.credit;
  IF d.asset <> NEW.asset OR c.asset <> NEW.asset THEN
    RAISE EXCEPTION 'MAOLLAR_ASSET_MISMATCH: transfer % mixes assets', NEW.id;
  END IF;
  IF d.locked OR c.locked THEN
    RAISE EXCEPTION 'MAOLLAR_ACCOUNT_LOCKED: transfer % touches a locked account', NEW.id;
  END IF;
  IF NEW.debit LIKE '%:platform:profit' OR NEW.credit LIKE '%:platform:profit' THEN
    RAISE EXCEPTION 'MAOLLAR_PLATFORM_PROFIT: platform profit must stay zero';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ledger_transfers_check ON ledger_transfers;
CREATE TRIGGER ledger_transfers_check BEFORE INSERT ON ledger_transfers
  FOR EACH ROW EXECUTE FUNCTION maollar_check_transfer();

-- 3. 平台利润账户在创世时即锁定
INSERT INTO ledger_accounts (code, asset, no_negative, locked, created_seq)
VALUES ('USD:platform:profit', 'USD', false, true, -1)
ON CONFLICT (code) DO NOTHING;
INSERT INTO ledger_balances (account) VALUES ('USD:platform:profit') ON CONFLICT (account) DO NOTHING;
