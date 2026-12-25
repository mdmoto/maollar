import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router";
import { command, explain, privateFileUrl, query } from "../api";
import { ORDER_STATUS } from "../labels";
import { useSession } from "../session";

type Order = {
  orderId: string;
  status: string;
  lines: { skuId: string; productId?: string; qty: number; unitCost: string; costCurrency: string }[];
  shipping: { payee?: string; route?: string; weightKg: string }[];
  shipments: { carrier: string; trackingNumber: string | null }[];
  shipTo: { name: string; line1: string; line2?: string; city: string; region?: string; postalCode?: string; country: string; phone?: string } | null;
};

type ProductInfo = {
  product: { title?: Record<string, string>; media?: { mediaId: string; sha256: string; role: string }[] };
  skus: { id?: string; attributes?: Record<string, string>; media_ids?: string[] }[];
};

/** 发货清单的一行：商品照片、名称、规格，工厂打包时一眼认得出（只写规格编号看不懂） */
function PackLine({ line, info }: { line: Order["lines"][number]; info: ProductInfo | undefined }) {
  const [url, setUrl] = useState<string | null>(null);
  const sku = info?.skus.find((k) => k.id === line.skuId);
  const images = info?.product.media?.filter((m) => m.role === "image") ?? [];
  const sha = images.find((m) => sku?.media_ids?.includes(m.mediaId))?.sha256 ?? images[0]?.sha256;
  useEffect(() => {
    if (!sha) return;
    let u: string | null = null;
    void privateFileUrl(sha).then((x) => setUrl((u = x)));
    return () => {
      if (u) URL.revokeObjectURL(u);
    };
  }, [sha]);
  const title = info?.product.title?.zh ?? info?.product.title?.en;
  const option = Object.values(sku?.attributes ?? {}).join(" · ");
  return (
    <div className="pack-line">
      <figure>{url ? <img src={url} alt="" /> : null}</figure>
      <div>
        <strong>{title ?? line.skuId}</strong>
        {option && <span className="muted small">{option}</span>}
        {title && <span className="muted xsmall mono">{line.skuId}</span>}
      </div>
      <span className="qty">× {line.qty}</span>
    </div>
  );
}

export function OrderDetail() {
  const { orderId = "" } = useParams();
  const { supplier } = useSession();
  const [o, setO] = useState<Order | null>(null);
  const [carrier, setCarrier] = useState("");
  const [tracking, setTracking] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => query<Order>("orders.get", { orderId }).then(setO, (e) => setError(explain(e))), [orderId]);
  useEffect(() => {
    void load();
  }, [load]);

  // 订单里只有商品和规格编号：取商品资料（名称、规格、照片）给发货清单用
  const [products, setProducts] = useState<Record<string, ProductInfo>>({});
  useEffect(() => {
    const ids = [...new Set((o?.lines ?? []).flatMap((l) => (l.productId ? [l.productId] : [])))];
    if (!ids.length) return;
    void Promise.all(ids.map((id) => query<ProductInfo>("product.get", { productId: id }).then((p) => [id, p] as const, () => null))).then((rs) =>
      setProducts(Object.fromEntries(rs.flatMap((r) => (r ? [r] : [])))),
    );
  }, [o]);

  async function ship(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await command("orders.markShipped", { orderId, supplierId: supplier!.supplierId, carrier, trackingNumber: tracking });
      await load();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  if (!o) return <p className="muted">{error ?? "正在打开…"}</p>;
  const platform = o.shipping[0]?.payee?.startsWith("carrier:");
  const a = o.shipTo;
  return (
    <>
      <div className="page-head">
        <Link to="/orders">← 订单</Link>
        <span className="status">{ORDER_STATUS[o.status] ?? o.status}</span>
      </div>
      <div className="stack">
        <h2>发货清单</h2>
        <ul className="list">
          {o.lines.map((l) => (
            <li key={l.skuId}>
              <PackLine line={l} info={l.productId ? products[l.productId] : undefined} />
            </li>
          ))}
        </ul>
        <p className="muted small">
          总重约 {Number(o.shipping[0]?.weightKg ?? 0).toFixed(2)} 千克 ·{" "}
          {platform ? `平台物流：买家付的是 ${o.shipping[0]?.route ?? "4PX"} 线路的运费，交给 4PX 时请按这条线路下单` : "自己发货"}
        </p>
        {a && (
          <>
            <h2>收货地址</h2>
            <p className="address" lang="en">
              {a.name}
              <br />
              {a.line1}
              {a.line2 ? <>, {a.line2}</> : null}
              <br />
              {a.city}
              {a.region ? `, ${a.region}` : ""} {a.postalCode ?? ""}
              <br />
              {a.country}
              {a.phone ? (
                <>
                  <br />
                  {a.phone}
                </>
              ) : null}
            </p>
          </>
        )}
        {o.shipments.length > 0 ? (
          <p className="notice ok">
            已发货：{o.shipments[0]!.carrier} {o.shipments[0]!.trackingNumber}
          </p>
        ) : o.status === "paid" ? (
          <form onSubmit={ship} className="stack">
            <h2>登记发货</h2>
            <div className="row">
              <div className="field">
                <label htmlFor="cr">物流公司</label>
                <input id="cr" value={carrier} onChange={(e) => setCarrier(e.target.value)} placeholder={platform ? "4PX" : "例如 云途"} required />
              </div>
              <div className="field">
                <label htmlFor="tn">运单号</label>
                <input id="tn" value={tracking} onChange={(e) => setTracking(e.target.value)} required />
              </div>
            </div>
            {error && <p className="error">{error}</p>}
            <button className="wide" disabled={busy || !carrier || !tracking}>
              确认已发货
            </button>
          </form>
        ) : null}
      </div>
    </>
  );
}
