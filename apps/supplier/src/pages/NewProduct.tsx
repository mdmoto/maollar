import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { command, explain } from "../api";
import { MaterialDrop } from "../components/MaterialDrop";
import { sendMaterials } from "../intake";
import { useSession } from "../session";

const STEPS = ["上传素材", "整理助手正在识别和撰写", "整理完成"];

/** 上新：丢素材 + 一句话 → 整理助手整理 → 打开确认单 */
export function NewProduct() {
  const { supplier } = useSession();
  const navigate = useNavigate();
  const [files, setFiles] = useState<File[]>([]);
  const [text, setText] = useState("");
  const [step, setStep] = useState(-1);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setStep(0);
    let productId: string | null = null;
    try {
      const first = text.trim().split(/[，,。\n]/)[0]?.slice(0, 40) || "新商品";
      productId = (
        await command<{ productId: string }>("product.draft", {
          supplierId: supplier!.supplierId,
          title: { zh: first },
          category: "unsorted",
          description: { zh: text.trim() || "待整理" },
        })
      ).productId;
      await sendMaterials(productId, files, text, setStep);
      navigate(`/products/${productId}`);
    } catch (err) {
      setError(explain(err));
      setStep(-1);
      if (productId) navigate(`/products/${productId}`, { state: { error: explain(err) } });
    }
  }

  const working = step >= 0;
  return (
    <form onSubmit={submit}>
      <div className="page-head">
        <h1>上新商品</h1>
      </div>
      <div className="stack">
        <MaterialDrop files={files} onChange={setFiles} disabled={working} />
        <div className="field">
          <label htmlFor="say">用一句话说说这个商品</label>
          <textarea
            id="say"
            placeholder="例如：竹制砧板，38×28 厘米，出厂价 45 元，50 个起订，5 天发货"
            value={text}
            disabled={working}
            onChange={(e) => setText(e.target.value)}
          />
          <p className="muted small" style={{ marginTop: "0.4rem" }}>
            价格、起订量、发货天数说清楚就行，名称、介绍、规格参数和外语由整理助手完成。
          </p>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="wide" type="submit" disabled={working || (files.length === 0 && !text.trim())}>
          交给整理助手
        </button>
        {working && (
          <ol className="progress" aria-live="polite">
            {STEPS.map((s, i) => (
              <li key={s} data-state={i < step ? "done" : i === step ? "now" : "todo"}>
                {i < step ? "✓ " : ""}
                {s}
              </li>
            ))}
          </ol>
        )}
      </div>
    </form>
  );
}
