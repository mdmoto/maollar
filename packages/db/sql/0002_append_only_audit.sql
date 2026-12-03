-- 审计日志同样只追加。依赖 0001_append_only.sql 中的 maollar_forbid_mutation()。可重复执行。
DROP TRIGGER IF EXISTS audit_log_append_only ON audit_log;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION maollar_forbid_mutation();
