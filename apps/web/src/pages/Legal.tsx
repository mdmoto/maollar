import { Link } from "react-router";
import { SOURCE_URL } from "../api";

/**
 * 隐私政策和服务条款（/privacy、/terms）。
 * 2026-12-24 为配置 Google 登录而写的预览版本：内容按 1.0 实际的数据处理方式写，只写已经做到的事。
 * 正式上线前请香港律师审阅（docs/07 A36），并补泰语、阿拉伯语版本；目前各语言都显示英文。
 */

const UPDATED = "24 December 2026";
const CONTACT = "ss@maollar.com";

function Doc({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <article className="legal" dir="ltr" lang="en">
      <h1>{title}</h1>
      <p className="muted">Last updated: {UPDATED}</p>
      {children}
    </article>
  );
}

export function Privacy() {
  return (
    <Doc title="Privacy policy">
      <p>
        This policy explains what MaoMall (猫楽商城, shop.maollar.com and m.maollar.com) collects about you, why, and who it is shared with. MaoMall is operated by
        the Maollar team. Questions or requests: <a href={`mailto:${CONTACT}`}>{CONTACT}</a>.
      </p>

      <h2>What we collect</h2>
      <ul>
        <li>
          <strong>Your account.</strong> Your email address. If you sign in with Google or Apple, we receive the email address and account identifier that service
          shares with us, and your name if it provides one. If you add a passkey, we store its public key, never your fingerprint, face or device PIN.
        </li>
        <li>
          <strong>Your orders.</strong> What you bought, the prices, and the delivery details you enter: name, address, and optionally a phone number and email
          for the courier.
        </li>
        <li>
          <strong>Payments.</strong> Card payments are handled by Stripe. Your card number goes to Stripe, not to us; we receive the payment status and amount.
        </li>
        <li>
          <strong>Security data.</strong> Your IP address is used briefly to limit repeated requests and protect sign-in. Our hosting providers keep short-lived
          technical logs.
        </li>
        <li>
          <strong>Your browser.</strong> We store your sign-in session, cart, and language, currency and delivery-country choices on your own device. We do not
          use advertising or tracking cookies and we do not run third-party analytics.
        </li>
      </ul>

      <h2>How we use it</h2>
      <p>
        To run your account, take payment, get your order made and delivered, handle refunds and support, prevent fraud, and meet legal and tax obligations. We
        do not sell your data and we do not use it for advertising.
      </p>

      <h2>Who we share it with</h2>
      <ul>
        <li>The factory that makes and ships your order receives your delivery details for that order.</li>
        <li>Logistics companies, such as 4PX and the local carrier, receive the delivery details they need to deliver your parcel.</li>
        <li>Stripe processes your payment.</li>
        <li>Our infrastructure providers, Cloudflare (hosting, file storage, email) and Neon (database), store and process data on our behalf.</li>
        <li>AI assistants you connect to your account can see and do only what you approve on the authorisation screen, and you can disconnect them at any time.</li>
        <li>Authorities, when the law requires it.</li>
      </ul>

      <h2>The public ledger</h2>
      <p>
        MaoMall records orders, prices and payments in a public, append-only ledger so that anyone can check how prices are made up. A ledger entry shows the
        items, prices, totals and destination country, linked to a random account identifier. Your name, email, delivery address, phone number and tracking
        number are kept out of the public ledger and stored separately.
      </p>

      <h2>How long we keep it</h2>
      <p>
        Ledger entries cannot be changed or deleted, by design; that is why personal details are kept out of them. Account and delivery details are kept while
        your account is open and afterwards for as long as we need them for refunds, disputes, accounting and tax law.
      </p>

      <h2>Your choices</h2>
      <p>
        You can ask us for a copy of your data, to correct it, or to delete your account and the personal details that the law does not require us to keep.
        Email <a href={`mailto:${CONTACT}`}>{CONTACT}</a> from the address on your account.
      </p>

      <h2>Where your data is processed</h2>
      <p>Our providers run servers in several countries, so your data may be processed outside the country you live in.</p>

      <h2>Children</h2>
      <p>MaoMall is not meant for children under 16, and we do not knowingly collect their data.</p>

      <h2>Changes</h2>
      <p>
        If we change this policy, we will update the date above. The code that handles your data is
        open source: <a href={SOURCE_URL}>{SOURCE_URL.replace("https://", "")}</a>.
      </p>
      <p>
        <Link to="/terms">Terms of service</Link>
      </p>
    </Doc>
  );
}

export function Terms() {
  return (
    <Doc title="Terms of service">
      <p>
        These terms apply when you use MaoMall (猫楽商城, shop.maollar.com and m.maollar.com), operated by the Maollar team. By creating an account or placing an
        order you agree to them. Contact: <a href={`mailto:${CONTACT}`}>{CONTACT}</a>.
      </p>

      <h2>What MaoMall is</h2>
      <p>
        MaoMall is a marketplace. Factories list their own products and ship them to you; MaoMall takes the payment and passes it on. Each product page names
        the factory and shows how the price is made up: the factory's price plus card processing, a fund reserve and an operating budget. MaoMall adds no
        margin of its own.
      </p>

      <h2>Your account</h2>
      <p>
        Keep access to your email, passkeys and connected Google or Apple account secure; actions taken from your account are treated as yours. If you connect
        an AI assistant, it can act within the permissions and spending limits you set, and you are responsible for orders it places within them.
      </p>

      <h2>Orders and payment</h2>
      <ul>
        <li>Prices are charged in US dollars. Prices shown in other currencies are estimates for convenience.</li>
        <li>The price, shipping cost and exchange rate are fixed when you pay and are not recalculated afterwards.</li>
        <li>An order is accepted when payment succeeds. If a factory cannot fulfil it, you get a refund.</li>
        <li>
          Import duties and taxes in your country are not included unless the checkout says so, and are payable by you on delivery.
        </li>
        <li>Delivery times shown are estimates from the factory and the carrier.</li>
      </ul>

      <h2>Refunds and problems</h2>
      <p>
        If an item does not arrive, arrives damaged, or is not as described, contact us from your order page. We decide which party is responsible under the
        shop rules, which apply to every buyer and factory alike, and refund you accordingly. Your statutory rights as a consumer are not affected.
      </p>

      <h2>Rewards</h2>
      <p>
        If MaoMall offers shop rewards such as Maocoin, their rules are published separately. Rewards are not money or an investment, and their value is not
        guaranteed.
      </p>

      <h2>Acceptable use</h2>
      <p>
        Do not use MaoMall for anything illegal, to resell stolen goods, to attack or overload the service, or to impersonate others. We may suspend accounts
        that break these terms or the published shop rules.
      </p>

      <h2>Liability</h2>
      <p>
        Factories are responsible for their products. To the extent the law allows, MaoMall is not liable for indirect losses, and our liability for an order is
        limited to what you paid for it. Nothing here limits liability that cannot be limited by law.
      </p>

      <h2>Changes and law</h2>
      <p>
        We may update these terms; the date above shows the latest version, and orders follow the terms in force when they were placed. These terms are governed
        by the laws of the Hong Kong SAR.
      </p>
      <p>
        <Link to="/privacy">Privacy policy</Link>
      </p>
    </Doc>
  );
}
