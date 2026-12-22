-- 商品搜索（可重复执行）。模糊匹配用 pg_trgm（三字组相似度）：拼错一两个字母也能找到，
-- 中文、泰文没有空格，靠子串匹配；索引让 LIKE '%词%' 和相似度查询都能走索引。
-- 改了下面两个函数的内容后要 REINDEX 对应的索引，否则索引里还是旧的文本。

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 标题：所有语言的标题连在一起，小写
CREATE OR REPLACE FUNCTION maollar_search_title(title jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT lower(CASE jsonb_typeof(title)
    WHEN 'object' THEN coalesce((SELECT string_agg(v, ' ') FROM jsonb_each_text(title) AS e(k, v)), '')
    ELSE coalesce(title #>> '{}', '') END)
$$;

-- 全文：标题 + 类目（home.kitchen.drinkware → home kitchen drinkware）+ 描述，小写
CREATE OR REPLACE FUNCTION maollar_search_body(title jsonb, category text, description jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  -- 不调用 maollar_search_title：建索引时 PostgreSQL 17 只用 pg_catalog 查找函数，调用自定义函数会找不到
  SELECT lower(
    CASE jsonb_typeof(title)
      WHEN 'object' THEN coalesce((SELECT string_agg(v, ' ') FROM jsonb_each_text(title) AS e(k, v)), '')
      ELSE coalesce(title #>> '{}', '') END
    || ' ' || replace(coalesce(category, ''), '.', ' ') || ' ' ||
    CASE jsonb_typeof(description)
      WHEN 'object' THEN coalesce((SELECT string_agg(v, ' ') FROM jsonb_each_text(description) AS e(k, v)), '')
      ELSE coalesce(description #>> '{}', '') END)
$$;

CREATE INDEX IF NOT EXISTS products_view_search_title ON products_view USING gin (maollar_search_title(title) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS products_view_search_body ON products_view USING gin (maollar_search_body(title, category, description) gin_trgm_ops);
