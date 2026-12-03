import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { API_BASE, command, query } from "../api";
import { LimitsFields, limitsInput, type LimitValues } from "../components/Limits";
import { useI18n } from "../i18n";
import type { MessageKey } from "../messages";
import { useSession } from "../session";

type Mandate = {
  mandateId: string;
  agentName: string;
  scopes: string[];
  expiresAt: string;
  revokedAt: string | null;
  oauthClientId: string | null;
  limits: { perOrderUsd?: string; totalUsd?: string } | null;
  spentUsd?: string;
};
type Issued = {
  mandateId: string;
  expiresAt: string;
  credentials: string | null;
};

const RIGHT: Record<string, MessageKey> = {
  "orders.place": "ai.right.orders",
  "wallet.pay": "ai.right.wallet",
};
const DAYS = [7, 30, 90, 365];
const TOOLS: [string, MessageKey, boolean][] = [
  ["catalog.search", "ai.tool.search", false],
  ["catalog.getProduct", "ai.tool.product", false],
  ["catalog.shippingEstimate", "ai.tool.ship", false],
  ["orders.quote", "ai.tool.quote", false],
  ["orders.place", "ai.tool.place", true],
  ["payments.checkout", "ai.tool.pay", true],
  ["orders.listMine", "ai.tool.list", true],
];

const b64url = (b: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(b)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** 在浏览器里生成 Ed25519 密钥对：公钥交给平台，私钥只显示给买家一次，不经过服务器 */
async function generateKey(): Promise<{
  publicKey: string;
  privateJwk: JsonWebKey;
}> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  return {
    publicKey: b64url(await crypto.subtle.exportKey("raw", pair.publicKey)),
    privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
}

function Copy({ text }: { text: string }) {
  const { t } = useI18n();
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="quiet copy"
      onClick={() =>
        void navigator.clipboard.writeText(text).then(
          () => (setDone(true), setTimeout(() => setDone(false), 1500)),
          () => undefined,
        )
      }
    >
      {done ? t("ai.copied") : t("ai.copy")}
    </button>
  );
}

export function Assistants() {
  const { t, date, explain, usd } = useI18n();
  const { me } = useSession();
  const [mandates, setMandates] = useState<Mandate[] | null>(null);
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"generate" | "paste">("generate");
  const [pasted, setPasted] = useState("");
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<Issued | null>(null);
  const [limits, setLimits] = useState<LimitValues>({ perOrderUsd: "", totalUsd: "" });
  const canGenerate = typeof crypto !== "undefined" && "subtle" in crypto;

  const load = () =>
    query<{ items: Mandate[] }>("mandate.list").then(
      (r) => setMandates(r.items),
      (e) => setError(explain(e)),
    );
  useEffect(() => {
    if (me) void load();
  }, [me]); // eslint-disable-line react-hooks/exhaustive-deps

  const mcpConfig = JSON.stringify(
    { mcpServers: { maomall: { type: "http", url: `${API_BASE}/mcp` } } },
    null,
    2,
  );

  async function authorize(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setIssued(null);
    try {
      let agentKey = pasted.trim();
      let jwk: JsonWebKey | null = null;
      if (mode === "generate") {
        try {
          const k = await generateKey();
          agentKey = k.publicKey;
          jwk = k.privateJwk;
        } catch {
          setError(t("ai.noCrypto"));
          setMode("paste");
          return;
        }
      } else if (!/^[A-Za-z0-9_-]{43}$/.test(agentKey)) {
        setError(t("ai.badKey"));
        return;
      }
      const r = await command<{ mandateId: string; expiresAt: string }>(
        "mandate.issue",
        {
          agentName: name.trim(),
          agentKey,
          scopes: ["orders.place"],
          expiresInDays: days,
          limits: limitsInput(limits),
        },
      );
      // 给 AI 的凭证：按 RFC 9421 签名，keyid 填 mandateId
      const credentials = jwk
        ? JSON.stringify(
            {
              api: API_BASE,
              mcp: `${API_BASE}/mcp`,
              signing: {
                standard: "RFC 9421 HTTP Message Signatures",
                alg: "ed25519",
                keyid: r.mandateId,
                privateKey: jwk,
              },
              scopes: ["orders.place"],
              expiresAt: r.expiresAt,
            },
            null,
            2,
          )
        : null;
      setIssued({
        mandateId: r.mandateId,
        expiresAt: r.expiresAt,
        credentials,
      });
      setName("");
      setPasted("");
      await load();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    try {
      await command("mandate.revoke", { mandateId: id });
      await load();
    } catch (e) {
      setError(explain(e));
    }
  }

  const active = (mandates ?? []).filter(
    (m) => !m.revokedAt && new Date(m.expiresAt) > new Date(),
  );
  return (
    <div className="assistants-wrap">
      <div className="assistants">
        <header className="ai-head">
          <h1>{t("ai.title")}</h1>
          <p className="lede">{t("ai.lede")}</p>
        </header>

        <section className="ai-step">
          <span className="ai-num" aria-hidden="true">
            1
          </span>
          <div className="stack">
            <h2>{t("ai.browse.h")}</h2>
            <p className="muted">{t("ai.browse.p")}</p>
            <dl className="endpoints" dir="ltr">
              <dt>MCP</dt>
              <dd>
                <code>{API_BASE}/mcp</code>
                <Copy text={`${API_BASE}/mcp`} />
              </dd>
              <dt>OpenAPI</dt>
              <dd>
                <code>{API_BASE}/v1/openapi.json</code>
                <Copy text={`${API_BASE}/v1/openapi.json`} />
              </dd>
            </dl>
            <div>
              <div className="code-head">
                <span className="xs muted">{t("ai.config")}</span>
                <Copy text={mcpConfig} />
              </div>
              <pre className="code" dir="ltr">
                {mcpConfig}
              </pre>
            </div>
          </div>
        </section>

        <section className="ai-step">
          <span className="ai-num" aria-hidden="true">
            2
          </span>
          <div className="stack">
            <h2>{t("ai.connect.h")}</h2>
            <p className="muted">{t("ai.connect.p")}</p>
            <dl className="endpoints" dir="ltr">
              <dt>{t("ai.connect.url")}</dt>
              <dd>
                <code>{API_BASE}/mcp/buyer</code>
                <Copy text={`${API_BASE}/mcp/buyer`} />
              </dd>
            </dl>
          </div>
        </section>

        <section className="ai-step">
          <span className="ai-num" aria-hidden="true">
            3
          </span>
          <div className="stack">
            <h2>{t("ai.key.h")}</h2>
            <p className="muted">{t("ai.order.p")}</p>
            {!me ? (
              <p>
                <Link className="button" to="/signin?next=/assistants">
                  {t("ai.signin")}
                </Link>
              </p>
            ) : (
              <form className="ai-form stack" onSubmit={authorize}>
                <div>
                  <label htmlFor="ai-name">{t("ai.name")}</label>
                  <input
                    id="ai-name"
                    required
                    maxLength={100}
                    placeholder={t("ai.namePh")}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>
                <fieldset>
                  <legend>{t("ai.key")}</legend>
                  <label className="check">
                    <input
                      type="radio"
                      name="key"
                      checked={mode === "generate"}
                      onChange={() => setMode("generate")}
                      disabled={!canGenerate}
                    />
                    {t("ai.key.generate")}
                  </label>
                  <label className="check">
                    <input
                      type="radio"
                      name="key"
                      checked={mode === "paste"}
                      onChange={() => setMode("paste")}
                    />
                    {t("ai.key.paste")}
                  </label>
                  {mode === "paste" && (
                    <div style={{ marginBlockStart: "0.5rem" }}>
                      <label htmlFor="ai-key">{t("ai.key.pasteLabel")}</label>
                      <input
                        id="ai-key"
                        dir="ltr"
                        required
                        spellCheck={false}
                        value={pasted}
                        onChange={(e) => setPasted(e.target.value)}
                        style={{ fontFamily: "ui-monospace, monospace" }}
                      />
                    </div>
                  )}
                </fieldset>
                <fieldset>
                  <legend>{t("ai.rights")}</legend>
                  <p className="xs muted" style={{ marginBlockEnd: "0.4rem" }}>
                    {t("ai.always")}
                  </p>
                  <label className="check">
                    <input type="checkbox" checked readOnly />
                    {t("ai.right.orders")}
                  </label>
                  <label className="check off">
                    <input type="checkbox" disabled />
                    {t("ai.right.wallet")}{" "}
                    <span className="xs">({t("ai.right.walletOff")})</span>
                  </label>
                </fieldset>
                <fieldset>
                  <legend>{t("ai.valid")}</legend>
                  <div className="options">
                    {DAYS.map((d) => (
                      <label key={d}>
                        <input
                          type="radio"
                          name="days"
                          checked={days === d}
                          onChange={() => setDays(d)}
                        />
                        {t("ai.days", { n: d })}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <LimitsFields value={limits} onChange={setLimits} />
                <div>
                  <button disabled={busy || !name.trim()}>
                    {t("ai.authorize")}
                  </button>
                </div>
                {error && (
                  <p className="error" role="alert">
                    {error}
                  </p>
                )}
              </form>
            )}

            {issued && (
              <div className="issued" role="status">
                <p>
                  <strong>{t("ai.done")}</strong>
                </p>
                {issued.credentials ? (
                  <>
                    <p className="banner small">{t("ai.secret")}</p>
                    <div className="code-head">
                      <span className="xs muted" dir="ltr">
                        maollar-agent.json
                      </span>
                      <Copy text={issued.credentials} />
                    </div>
                    <pre className="code" dir="ltr">
                      {issued.credentials}
                    </pre>
                  </>
                ) : (
                  <p className="small" dir="ltr">
                    keyid: <code>{issued.mandateId}</code>
                  </p>
                )}
              </div>
            )}
          </div>
        </section>

        {me && (
          <section className="ai-list">
            <h2>{t("ai.list")}</h2>
            {mandates && active.length === 0 && (
              <p className="muted">{t("ai.none")}</p>
            )}
            <ul className="list">
              {active.map((m) => (
                <li key={m.mandateId} className="mandate">
                  <div>
                    <strong>{m.agentName}</strong>
                    <p className="xs muted">
                      {t("ai.can", {
                        rights: m.scopes
                          .map((s) => (RIGHT[s] ? t(RIGHT[s]) : s))
                          .join(", "),
                      })}{" "}
                      · {t("ai.expires", { date: date(m.expiresAt) })}
                    </p>
                    <p className="xs muted">
                      {m.limits?.totalUsd
                        ? t("limits.spent", { spent: usd(m.spentUsd ?? "0"), total: usd(m.limits.totalUsd) })
                        : m.limits?.perOrderUsd
                          ? t("limits.spentOpen", { spent: usd(m.spentUsd ?? "0") })
                          : t("limits.none")}
                      {m.limits?.perOrderUsd && ` · ${t("limits.perOrderShow", { amount: usd(m.limits.perOrderUsd) })}`}
                    </p>
                    <p className="xs muted">
                      {m.oauthClientId ? t("ai.via.oauth") : t("ai.via.key")}
                      {!m.oauthClientId && <span dir="ltr"> · keyid {m.mandateId}</span>}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="quiet"
                    onClick={() => void revoke(m.mandateId)}
                  >
                    {t("ai.revoke")}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
      <aside className="tools-aside">
        <h2>{t("ai.tools.h")}</h2>
        <p className="xs muted">{t("ai.tools.p")}</p>
        <ol dir="auto">
          {TOOLS.map(([op, key, you]) => (
            <li key={op} className={you ? "you" : ""}>
              <code dir="ltr">{op}</code>
              <span className="xs muted">{t(key)}</span>
            </li>
          ))}
        </ol>
      </aside>
    </div>
  );
}
