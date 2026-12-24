import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { CartProvider } from "./cart";
import { Layout } from "./components/Layout";
import { I18nProvider } from "./i18n";
import { Account } from "./pages/Account";
import { AppInstall } from "./pages/AppInstall";
import { Privacy, Terms } from "./pages/Legal";
import { Assistants } from "./pages/Assistants";
import { Cart } from "./pages/Cart";
import { Checkout } from "./pages/Checkout";
import { Consent } from "./pages/Consent";
import { Exchange } from "./pages/Exchange";
import { Freeze } from "./pages/Freeze";
import { Home } from "./pages/Home";
import { OrderPage } from "./pages/OrderPage";
import { Orders } from "./pages/Orders";
import { ProductPage } from "./pages/ProductPage";
import { SignIn } from "./pages/SignIn";
import { SessionProvider } from "./session";
import "@maollar/brand/fonts.css";
import "@maollar/brand/tokens.css";
import "./styles.css";

// 安装到主屏幕需要（见 pwa.ts）；开发时不注册，免得干扰热更新
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* 注册失败只影响安装，不影响使用 */
    });
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <I18nProvider>
        <SessionProvider>
          <CartProvider>
            <Routes>
              <Route element={<Layout />}>
                <Route index element={<Home />} />
                <Route path="p/:productId" element={<ProductPage />} />
                <Route path="cart" element={<Cart />} />
                <Route path="signin" element={<SignIn />} />
                <Route path="checkout" element={<Checkout />} />
                <Route path="assistants" element={<Assistants />} />
                <Route path="authorize" element={<Consent />} />
                <Route path="orders" element={<Orders />} />
                <Route path="orders/:orderId" element={<OrderPage />} />
                <Route path="account" element={<Account />} />
                <Route path="exchange" element={<Exchange />} />
                <Route path="freeze" element={<Freeze />} />
                <Route path="app" element={<AppInstall />} />
                <Route path="privacy" element={<Privacy />} />
                <Route path="terms" element={<Terms />} />
                <Route path="*" element={<Home />} />
              </Route>
            </Routes>
          </CartProvider>
        </SessionProvider>
      </I18nProvider>
    </BrowserRouter>
  </StrictMode>,
);
