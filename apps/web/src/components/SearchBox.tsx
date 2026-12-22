import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { query } from "../api";
import { useI18n } from "../i18n";

type Suggestion = { text: string; count: number; productId: string; category: string };

/** 拉丁字母至少 2 个字符才联想；中文、泰文、阿拉伯文 1 个字就够 */
const enough = (q: string) => (/^[\x00-\x7f]+$/.test(q) ? q.length >= 2 : q.length >= 1);

/** 把输入的部分加粗，方便看出为什么出现这条建议 */
function Highlight({ text, q }: { text: string; q: string }) {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

/**
 * 搜索框：边输入边联想（拼错也能联想），↑↓ 选择，回车搜索，Esc 关闭。
 * 选中一条建议就按这个商品名搜索，同一款的各个颜色、规格都会列出来。
 */
export function SearchBox() {
  const { t, lang } = useI18n();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [q, setQ] = useState(params.get("q") ?? "");
  const [items, setItems] = useState<Suggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const seq = useRef(0);
  const listId = useId();
  const typed = useRef(false);

  useEffect(() => {
    setQ(params.get("q") ?? "");
    setOpen(false);
  }, [params]);

  useEffect(() => {
    const text = q.trim();
    if (!typed.current || !enough(text)) {
      setItems([]);
      return;
    }
    const n = ++seq.current;
    const timer = setTimeout(() => {
      query<{ suggestions: Suggestion[] }>("catalog.suggest", { q: text, lang, limit: 8 })
        .then((r) => {
          if (n !== seq.current) return;
          setItems(r.suggestions);
          setActive(-1);
          setOpen(true);
        })
        .catch(() => n === seq.current && setItems([]));
    }, 150);
    return () => clearTimeout(timer);
  }, [q, lang]);

  function go(text: string) {
    const v = text.trim();
    typed.current = false;
    seq.current++;
    setOpen(false);
    setQ(v);
    navigate(v ? `/?q=${encodeURIComponent(v)}` : "/");
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    go(active >= 0 && items[active] ? items[active].text : q);
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      setOpen(false);
      return;
    }
    if (!items.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((a) => (a + 1) % items.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      setActive((a) => (a <= 0 ? items.length - 1 : a - 1));
    }
  }

  const shown = open && items.length > 0;
  return (
    <form className="search" role="search" onSubmit={submit}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="M20 20l-3.5-3.5" />
      </svg>
      <input
        type="search"
        role="combobox"
        aria-label={t("nav.search")}
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={listId}
        aria-activedescendant={shown && active >= 0 ? `${listId}-${active}` : undefined}
        placeholder={t("nav.search")}
        value={q}
        autoComplete="off"
        onChange={(e) => {
          typed.current = true;
          setQ(e.target.value);
        }}
        onKeyDown={onKey}
        onFocus={() => items.length && setOpen(true)}
        onBlur={() => setOpen(false)}
        enterKeyHint="search"
      />
      {shown && (
        <ul className="suggest" role="listbox" id={listId} aria-label={t("search.suggestions")}>
          {items.map((s, i) => (
            <li
              key={s.text}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              // 用 mousedown 而不是 click：输入框失去焦点会先关掉列表
              onMouseDown={(e) => {
                e.preventDefault();
                go(s.text);
              }}
              onMouseEnter={() => setActive(i)}
            >
              <span className="suggest-text">
                <Highlight text={s.text} q={q.trim()} />
              </span>
              {s.count > 1 && <span className="xs muted">{t("search.options", { n: s.count })}</span>}
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}
