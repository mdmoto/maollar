-- 只追加约束：资金与审计相关表禁止 UPDATE 和 DELETE。
-- 在 drizzle 迁移之后执行；可重复执行。

CREATE OR REPLACE FUNCTION maollar_forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only (% not allowed)', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'cost_records',
    'price_versions',
    'fact_values',
    'sub_order_events',
    'payment_events',
    'shipment_events',
    'after_sale_events',
    'ledger_entries',
    'maocoin_entries',
    'anchors',
    'settlement_events'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I_append_only ON %I', t, t);
    EXECUTE format(
      'CREATE TRIGGER %I_append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION maollar_forbid_mutation()',
      t, t
    );
  END LOOP;
END $$;

-- issuance_tiers 只允许把未触发的档位标记为已触发一次，之后不可再改。
CREATE OR REPLACE FUNCTION maollar_issuance_once() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'issuance_tiers rows cannot be deleted';
  END IF;
  IF OLD.triggered_at IS NOT NULL THEN
    RAISE EXCEPTION 'issuance tier % already triggered', OLD.tier_index;
  END IF;
  IF NEW.tier_index <> OLD.tier_index OR NEW.threshold_usd <> OLD.threshold_usd OR NEW.amount_mao <> OLD.amount_mao THEN
    RAISE EXCEPTION 'issuance tier definition is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS issuance_tiers_once ON issuance_tiers;
CREATE TRIGGER issuance_tiers_once BEFORE UPDATE OR DELETE ON issuance_tiers
  FOR EACH ROW EXECUTE FUNCTION maollar_issuance_once();
