import { createContext, useContext } from "react";
import { NavLink, Outlet } from "react-router";
import { query } from "../api";
import { useSession } from "../session";
import { useLoad } from "../util";

export type Overview = {
  suppliers: Record<string, number>;
  products: Record<string, number>;
  orders: Record<string, number>;
  gmv: { progressUsd: string; tier: number; tierEndsAtUsd: string };
  accounts: { account: string; asset: string; posted: string; pending: string }[];
  logSize: number;
};

/** 侧栏的待办数字：审核或退款后各页面调用 refreshCounts 刷新 */
const Counts = createContext<{ overview: Overview | null; refreshCounts(): Promise<void> }>({ overview: null, refreshCounts: async () => {} });
export const useCounts = () => useContext(Counts);

export function Layout() {
  const { adminId, signOut } = useSession();
  const { data, reload } = useLoad(() => query<Overview>("admin.overview"), []);
  const n = (x: number | undefined) => (x ? <span className="badge">{x}</span> : null);
  return (
    <Counts.Provider value={{ overview: data, refreshCounts: reload }}>
      <div className="frame">
        <aside className="side">
          <NavLink to="/" className="brand" end>
            <img src="/logo-64.png" alt="" />
            <span>
              <b>猫楽商城</b>
              <small>平台后台</small>
            </span>
          </NavLink>
          <nav aria-label="后台菜单">
            <NavLink to="/" end>
              总览
            </NavLink>
            <NavLink to="/suppliers">商家审核 {n(data?.suppliers.submitted)}</NavLink>
            <NavLink to="/products">商品审核 {n(data?.products.attested)}</NavLink>
            <NavLink to="/orders">订单与退款 {n(data?.orders.paid)}</NavLink>
            <NavLink to="/payables">应付结算</NavLink>
            <NavLink to="/ledger">公开账本</NavLink>
            <NavLink to="/reviews">安全审核</NavLink>
            <NavLink to="/search-misses">搜索无结果</NavLink>
            <NavLink to="/invite">邀请商家</NavLink>
          </nav>
          <div className="who">
            <span>管理员 {adminId}</span>
            <button type="button" onClick={() => void signOut()}>
              退出
            </button>
          </div>
        </aside>
        <main className="content">
          <Outlet />
        </main>
      </div>
    </Counts.Provider>
  );
}
