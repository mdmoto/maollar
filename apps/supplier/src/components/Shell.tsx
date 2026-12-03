import { NavLink, Outlet, useLocation } from "react-router";
import { SOURCE_URL } from "../api";
import { useSession } from "../session";

export function Shell() {
  const { supplier } = useSession();
  const onSetup = useLocation().pathname === "/setup";
  return (
    <div className="shell">
      <nav className="rail" aria-label="主菜单">
        <span className="brand">
          <img src="/logo-64.png" alt="" width="30" height="30" />
          <span>
            喵樂商城
            <small>商家</small>
          </span>
        </span>
        <NavLink to="/" end>
          商品
        </NavLink>
        <NavLink to="/orders">订单</NavLink>
        <NavLink to="/shipping">运费</NavLink>
        <NavLink to="/me">我的</NavLink>
      </nav>
      <main className="main">
        {supplier && supplier.status !== "approved" && !onSetup && <StatusNotice status={supplier.status} />}
        <Outlet />
        <p className="source-link" style={{ marginTop: "3rem" }}>
          Maollar 以 AGPL-3.0 开源，<a href={SOURCE_URL}>查看源代码</a>
        </p>
      </main>
    </div>
  );
}

function StatusNotice({ status }: { status: string }) {
  if (status === "submitted") return <p className="notice">公司资料审核中。可以先上传商品，审核通过后才能确认上架。</p>;
  if (status === "rejected")
    return (
      <p className="notice">
        公司资料未通过审核，<NavLink to="/setup">查看原因并修改</NavLink>
      </p>
    );
  return (
    <p className="notice">
      还差几步就能开店：<NavLink to="/setup">完成入驻资料</NavLink>
    </p>
  );
}
