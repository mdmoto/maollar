import { useEffect, useState, type FormEvent } from "react";
import { command, explain, query, upload } from "../api";
import { Seal } from "../components/Seal";
import { missingText } from "../labels";
import { useSession } from "../session";

type Preview = { contentHash: string; missing: string[] };
type Mandate = { mandateId: string; agentKey: string; revokedAt: string | null; expiresAt: string };

/** 入驻：填公司资料和营业执照 → 授权整理助手 → 盖章提交审核（这三步确实有先后顺序） */
export function Setup() {
  const { supplier, refresh } = useSession();
  const s = supplier!;
  const [company, setCompany] = useState({ companyName: s.companyName ?? "", province: s.province ?? "", city: s.city ?? "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [agent, setAgent] = useState<{ agentName: string; agentKey: string | null } | null>(null);
  const [authorized, setAuthorized] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [stamping, setStamping] = useState(false);

  const hasLicence = s.documents.some((d) => d.docType === "business_license");
  const profileDone = Boolean(s.companyName) && hasLicence;
  const locked = s.status === "submitted" || s.status === "approved";

  useEffect(() => {
    void (async () => {
      try {
        const a = await query<{ agentName: string; agentKey: string | null }>("intake.agent");
        setAgent(a);
        const m = await query<{ items: Mandate[] }>("mandate.list");
        setAuthorized(m.items.some((x) => x.agentKey === a.agentKey && !x.revokedAt && new Date(x.expiresAt) > new Date()));
      } catch {
        /* 整理助手未开通时这一步显示为不可用 */
      }
    })();
  }, []);

  useEffect(() => {
    if (profileDone && !locked) void query<Preview>("supplier.attestationPreview", { supplierId: s.supplierId }).then(setPreview, () => setPreview(null));
  }, [profileDone, locked, s.supplierId, s.companyName, s.documents.length]);

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(label);
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(null);
    }
  }

  function saveProfile(e: FormEvent) {
    e.preventDefault();
    void run("profile", () =>
      command("supplier.updateProfile", { supplierId: s.supplierId, ...company, categories: s.categories }),
    );
  }

  function addLicence(file: File | undefined) {
    if (!file) return;
    void run("licence", async () => {
      const f = await upload(file);
      await command("supplier.addDocument", { supplierId: s.supplierId, docType: "business_license", sha256: f.sha256 });
    });
  }

  function authorize() {
    if (!agent?.agentKey) return;
    void run("agent", async () => {
      await command("mandate.issue", { agentName: agent.agentName, agentKey: agent.agentKey, scopes: ["catalog.write"], expiresInDays: 365 });
      setAuthorized(true);
    });
  }

  function attest() {
    if (!preview) return;
    setStamping(true);
    void run("attest", () => command("supplier.attest", { supplierId: s.supplierId, contentHash: preview.contentHash }));
  }

  return (
    <>
      <div className="page-head">
        <h1>入驻资料</h1>
      </div>
      {s.status === "rejected" && s.rejection && (
        <p className="notice">未通过原因：{s.rejection.note ?? s.rejection.reasonCode}。修改后重新盖章提交。</p>
      )}
      {s.status === "submitted" && <p className="notice ok">已盖章提交，等待平台审核。审核期间可以先上传商品。</p>}
      {error && <p className="error" role="alert">{error}</p>}

      <ol className="steps">
        <li data-done={profileDone}>
          <h3>公司资料和营业执照</h3>
          <form onSubmit={saveProfile}>
            <div className="field">
              <label htmlFor="cn">公司名称（与营业执照一致）</label>
              <input id="cn" value={company.companyName} disabled={locked} onChange={(e) => setCompany({ ...company, companyName: e.target.value })} required />
            </div>
            <div className="row">
              <div className="field">
                <label htmlFor="pv">省份</label>
                <input id="pv" value={company.province} disabled={locked} onChange={(e) => setCompany({ ...company, province: e.target.value })} required />
              </div>
              <div className="field">
                <label htmlFor="ct">城市</label>
                <input id="ct" value={company.city} disabled={locked} onChange={(e) => setCompany({ ...company, city: e.target.value })} required />
              </div>
            </div>
            {!locked && (
              <button type="submit" className="quiet" disabled={busy !== null || !company.companyName || !company.province || !company.city}>
                {busy === "profile" ? "正在保存…" : "保存公司资料"}
              </button>
            )}
          </form>
          <div className="field" style={{ marginTop: "1rem" }}>
            <label htmlFor="lic">营业执照照片</label>
            {hasLicence ? (
              <p>已上传 ✓</p>
            ) : (
              <input id="lic" type="file" accept="image/*,application/pdf" capture="environment" disabled={busy !== null} onChange={(e) => addLicence(e.target.files?.[0])} />
            )}
            {busy === "licence" && <p className="muted small">正在上传…</p>}
          </div>
        </li>

        <li data-done={authorized}>
          <h3>授权整理助手</h3>
          <p className="muted" style={{ marginBottom: "0.75rem" }}>
            授权后，整理助手可以替你识别照片、写四种语言的介绍、整理规格和参数。它不能替你确认，也碰不到钱，随时可以在“我的”里撤销。
          </p>
          {authorized ? (
            <p>已授权 ✓</p>
          ) : (
            <button className="quiet" onClick={authorize} disabled={busy !== null || !agent?.agentKey}>
              {agent?.agentKey ? `授权 ${agent.agentName}` : "整理助手暂未开通"}
            </button>
          )}
        </li>

        <li data-done={locked}>
          <h3>盖章确认，提交审核</h3>
          {locked ? (
            <div className="seal-area">
              <p className="small muted">已盖章确认资料属实。</p>
              <Seal name={s.companyName ?? ""} label="确认属实" stamping={stamping} />
            </div>
          ) : !profileDone ? (
            <p className="muted">先完成第 1 步。</p>
          ) : (
            <div className="slip">
              <p className="slip-title">入驻确认单</p>
              <dl>
                <div className="line">
                  <dt>公司名称</dt>
                  <dd>{s.companyName}</dd>
                </div>
                <div className="line">
                  <dt>所在地</dt>
                  <dd>
                    {s.province} {s.city}
                  </dd>
                </div>
                <div className="line">
                  <dt>证件</dt>
                  <dd>营业执照 {s.documents.filter((d) => d.docType === "business_license").length} 份</dd>
                </div>
              </dl>
              {preview && preview.missing.length > 0 && <p className="error">还缺：{preview.missing.map(missingText).join("、")}</p>}
              <div className="seal-area">
                <p className="small muted">盖章即确认以上资料真实，与营业执照一致。</p>
                {stamping ? (
                  <Seal name={s.companyName ?? ""} label="确认属实" stamping />
                ) : (
                  <button className="stamp" onClick={attest} disabled={busy !== null || !preview || preview.missing.length > 0}>
                    盖章确认
                  </button>
                )}
              </div>
            </div>
          )}
        </li>
      </ol>
    </>
  );
}
