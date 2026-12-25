import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import "@maollar/brand/fonts.css";
import "@maollar/brand/tokens.css";
import { Layout } from "./components/Layout";
import { Invite } from "./pages/Invite";
import { Ledger } from "./pages/Ledger";
import { Login, PasskeyConfirm } from "./pages/Login";
import { OrderDetail } from "./pages/OrderDetail";
import { Orders } from "./pages/Orders";
import { Overview } from "./pages/Overview";
import { Payables } from "./pages/Payables";
import { ProductDetail } from "./pages/ProductDetail";
import { Products } from "./pages/Products";
import { SupplierDetail } from "./pages/SupplierDetail";
import { Suppliers } from "./pages/Suppliers";
import { SessionProvider, useSession } from "./session";
import "./styles.css";
import { Reviews } from "./pages/Reviews";
import { SearchMisses } from "./pages/SearchMisses";

function App() {
  const { adminId, loading, passkeyStep } = useSession();
  if (loading) return <p className="login muted">正在打开…</p>;
  if (!adminId) return <Login />;
  if (passkeyStep) return <PasskeyConfirm />;
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Overview />} />
        <Route path="suppliers" element={<Suppliers />} />
        <Route path="suppliers/:supplierId" element={<SupplierDetail />} />
        <Route path="products" element={<Products />} />
        <Route path="products/:productId" element={<ProductDetail />} />
        <Route path="orders" element={<Orders />} />
        <Route path="orders/:orderId" element={<OrderDetail />} />
        <Route path="payables" element={<Payables />} />
        <Route path="ledger" element={<Ledger />} />
        <Route path="invite" element={<Invite />} />
        <Route path="reviews" element={<Reviews />} />
        <Route path="search-misses" element={<SearchMisses />} />
        <Route path="*" element={<Overview />} />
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
