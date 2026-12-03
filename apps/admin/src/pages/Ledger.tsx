import { Fragment, useState } from "react";
import { query } from "../api";
import { useLoad, when } from "../util";

type Entry = { seq: number; type: string; streamType: string; streamId: string; public: Record<string, unknown>; privateCommitment: string | null; actor: { kind: string; id: string; mandateId?: string }; occurredAt: string; leafHash: string };
type Head = { size: number; signed: { treeSize: number; rootHash: string; timestamp: string; keyId: string } | null };

const TYPES: Record<string, string> = {
  SupplierInvited: "邀请商家",
  SupplierJoined: "商家接受邀请",
  SupplierProfileUpdated: "商家更新资料",
  SupplierDocumentAdded: "商家上传证件",
  SupplierAttested: "商家盖章确认资料",
  SupplierApproved: "商家审核通过",
  SupplierRejected: "商家审核驳回",
  ProductDrafted: "新建商品",
  ProductAttested: "商品盖章确认",
  ProductApproved: "商品审核通过",
  ProductRejected: "商品审核驳回",
  PriceVersionPublished: "发布价格版本",
  OrderPlaced: "下单",
  PaymentCaptured: "收款",
  ShipmentDispatched: "发货",
  DeliveryConfirmed: "确认收货",
  PaymentRefunded: "退款",
  MandateIssued: "签发 AI 授权",
  MandateRevoked: "撤销 AI 授权",
  BuyerRegistered: "买家注册",
  BuyerIdentityLinked: "买家绑定登录方式",
  ProductDetailsRevised: "修改商品信息",
  ProductSourceAdded: "添加素材",
  ProductMediaAdded: "添加图片",
  ProductMediaRemoved: "删除图片",
  SkuDeclared: "声明规格和参数",
  SkuRemoved: "删除规格",
  SkuCostRecorded: "记录出厂价",
  SkuEvidenceAttached: "附加证据",
  IntakeCompleted: "整理助手完成整理",
  SupplierShippingDeclared: "设置运费",
  SupplierShippingRemoved: "取消发往某国",
  OrderCancelled: "取消订单",
  ChargebackRecorded: "拒付",
  SettlementPaid: "结算付款",
  WalletToppedUp: "余额充值",
  WalletWithdrawn: "余额提现",
  PartnerRegistered: "登记合作伙伴",
};
const ACTOR: Record<string, string> = { admin: "管理员", supplier: "商家", buyer: "买家", agent: "AI", partner: "合作伙伴", system: "系统", provider: "支付渠道" };

export function Ledger() {
  const head = useLoad(() => query<Head>("log.head"), []);
  const size = head.data?.size ?? 0;
  const [upto, setUpto] = useState<number | null>(null);
  const end = upto ?? size;
  const from = Math.max(0, end - 50);
  const list = useLoad(() => (head.data ? query<{ entries: Entry[] }>("log.entries", { from, limit: 50 }) : Promise.resolve({ entries: [] })), [head.data, from]);
  const [open, setOpen] = useState<number | null>(null);
  return (
    <>
      <div className="page-head">
        <div>
          <h1>公开账本</h1>
          <p className="muted">平台上发生的每件事都按顺序记在这里，只能追加，不能修改。个人信息只以加盐哈希出现。</p>
        </div>
      </div>
      <section className="stats" style={{ marginBottom: "1rem" }}>
        <div className="stat">
          <span className="label">记录总数</span>
          <span className="value">{size}</span>
        </div>
        <div className="stat" style={{ gridColumn: "span 2" }}>
          <span className="label">最新签名树头</span>
          {head.data?.signed ? (
            <span className="xs">
              第 {head.data.signed.treeSize} 条 · {when(head.data.signed.timestamp)} · <code>{head.data.signed.rootHash.slice(0, 24)}…</code>
            </span>
          ) : (
            <span className="muted">还没有签名（平台签名密钥待生成，docs/07 B3）</span>
          )}
        </div>
      </section>
      {list.error && <p className="error">{list.error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th className="r">序号</th>
              <th>事件</th>
              <th>对象</th>
              <th>由谁</th>
              <th>时间</th>
            </tr>
          </thead>
          <tbody>
            {[...(list.data?.entries ?? [])].reverse().map((e) => (
              <Fragment key={e.seq}>
                <tr className="link" onClick={() => setOpen(open === e.seq ? null : e.seq)}>
                  <td className="r num">{e.seq}</td>
                  <td>
                    {TYPES[e.type] ?? e.type}
                    <div className="xs faint">{e.type}</div>
                  </td>
                  <td>
                    <code>{e.streamId}</code>
                  </td>
                  <td>
                    {ACTOR[e.actor.kind] ?? e.actor.kind} <span className="xs faint">{e.actor.id}</span>
                  </td>
                  <td className="num">{when(e.occurredAt)}</td>
                </tr>
                {open === e.seq && (
                  <tr>
                    <td />
                    <td colSpan={4}>
                      <pre className="mono" style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: "0.75rem" }}>
                        {JSON.stringify({ public: e.public, privateCommitment: e.privateCommitment, actor: e.actor, leafHash: e.leafHash }, null, 2)}
                      </pre>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      <div className="spread" style={{ marginTop: "0.75rem" }}>
        <span className="xs faint">
          显示第 {from}–{Math.max(from, end - 1)} 条
        </span>
        <div className="row">
          <button type="button" className="quiet" disabled={from === 0} onClick={() => setUpto(from)}>
            更早
          </button>
          <button type="button" className="quiet" disabled={end >= size} onClick={() => setUpto(Math.min(size, end + 50))}>
            更新
          </button>
        </div>
      </div>
    </>
  );
}
