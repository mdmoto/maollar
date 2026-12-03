import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { Shell } from "./components/Shell";
import { Login } from "./pages/Login";
import { Me } from "./pages/Me";
import { NewProduct } from "./pages/NewProduct";
import { OrderDetail } from "./pages/OrderDetail";
import { Orders } from "./pages/Orders";
import { Products } from "./pages/Products";
import { ProductSlip } from "./pages/ProductSlip";
import { Setup } from "./pages/Setup";
import { Shipping } from "./pages/Shipping";
import { Welcome } from "./pages/Welcome";
import { SessionProvider, useSession } from "./session";
import "@maollar/brand/fonts.css";
import "@maollar/brand/tokens.css";
import "./styles.css";

function App() {
  const { signedIn, loading, supplier, notSupplier, signOut } = useSession();
  if (!signedIn) return <Login />;
  if (loading && !supplier) return <p className="login muted">正在打开…</p>;
  if (notSupplier)
    return (
      <div className="login">
        <div className="stack" style={{ maxWidth: 380 }}>
          <p>这个账号不是商家账号。买家请前往猫楽商城买家页面。</p>
          <button className="quiet wide" onClick={signOut}>
            换个账号
          </button>
        </div>
      </div>
    );
  if (!supplier) return <Login />;
  if (supplier.status === "invited") return <Welcome />;
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route index element={<Products />} />
        <Route path="products/new" element={<NewProduct />} />
        <Route path="products/:productId" element={<ProductSlip />} />
        <Route path="shipping" element={<Shipping />} />
        <Route path="orders" element={<Orders />} />
        <Route path="orders/:orderId" element={<OrderDetail />} />
        <Route path="me" element={<Me />} />
        <Route path="setup" element={<Setup />} />
        <Route path="*" element={<Products />} />
      </Route>
    </Routes>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <SessionProvider>
        <App />
      </SessionProvider>
    </BrowserRouter>
  </StrictMode>,
);
