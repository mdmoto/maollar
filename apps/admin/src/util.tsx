import { useCallback, useEffect, useState } from "react";
import { explain, privateFileUrl } from "./api";

/** 读取数据：返回 data、error 和 reload */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await fn());
    } catch (e) {
      setError(explain(e));
    }
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    void load();
  }, [load]);
  return { data, error, reload: load };
}

const fmt = (v: string | number, symbol: string) => {
  const n = Number(v);
  return `${n < 0 ? "-" : ""}${symbol}${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
export const usd = (v: string | number) => fmt(v, "$");
export const money = (v: string | number, currency: string) => (currency === "USD" ? fmt(v, "$") : currency === "CNY" ? fmt(v, "¥") : `${v} ${currency}`);
export const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short" }) : "—");

export function Tag({ map, value }: { map: Record<string, { text: string; tone: string }>; value: string }) {
  const s = map[value] ?? { text: value, tone: "" };
  return <span className={`tag ${s.tone}`}>{s.text}</span>;
}

/** 私有文件（执照、商家原图、检测报告）：带管理员凭证读取，图片直接预览，其他文件点开看 */
export function PrivateFile({ sha256, mime, caption }: { sha256: string; mime?: string; caption: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const isImage = !mime || mime.startsWith("image/");
  useEffect(() => {
    let u: string | null = null;
    if (isImage) void privateFileUrl(sha256).then((x) => setUrl((u = x)));
    return () => {
      if (u) URL.revokeObjectURL(u);
    };
  }, [sha256, isImage]);
  async function open() {
    const x = url ?? (await privateFileUrl(sha256));
    if (x) window.open(x, "_blank", "noopener");
  }
  return (
    <button type="button" className="file" onClick={() => void open()} title={`SHA-256 ${sha256}`}>
      <span className="thumb">{url ? <img src={url} alt="" /> : <span>{mime?.split("/")[1]?.toUpperCase() ?? "文件"}</span>}</span>
      <span className="cap">{caption}</span>
    </button>
  );
}
