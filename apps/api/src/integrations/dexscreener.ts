import type { MarketPrice } from "../protocol/registry.js";

/**
 * 二级市场价格（docs/06 §13.6）：只读取第三方行情的当前价格、来源和时间，不做涨幅、溢价之类的计算。
 * 取流动性最高的交易对；没有交易对时返回 null。
 */
export function dexscreenerPrice(opts: { mint: string; fetch?: typeof fetch }) {
  const f = opts.fetch ?? fetch;
  return async (): Promise<MarketPrice | null> => {
    const res = await f(`https://api.dexscreener.com/latest/dex/tokens/${opts.mint}`, { headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const body = (await res.json()) as { pairs?: { chainId?: string; priceUsd?: string; url?: string; liquidity?: { usd?: number } }[] | null };
    const pairs = (body.pairs ?? []).filter((p) => p.chainId === "solana" && p.priceUsd);
    if (!pairs.length) return null;
    const best = pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0]!;
    return { priceUsd: String(best.priceUsd), source: "DEX Screener", url: best.url ?? null, at: new Date().toISOString(), demo: false };
  };
}
