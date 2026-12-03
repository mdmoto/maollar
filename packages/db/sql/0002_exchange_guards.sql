-- 兑换的发送记录和对账快照只能追加（可重复执行，依赖 0001 的 maollar_forbid_mutation）
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payout_attempts', 'chain_snapshots', 'anchor_attempts'] LOOP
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
