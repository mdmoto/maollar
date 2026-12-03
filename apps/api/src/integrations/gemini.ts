import type { Extraction, ExtractionRequest, ListingExtractor } from "@maollar/domain";
import { toBase64 } from "@maollar/shared";

/**
 * Gemini 素材识别（负责人 2026-12-03 暂定 Gemini）。
 * 调用 generateContent（REST v1beta，x-goog-api-key 认证），要求返回 JSON；输出由 domain 层整体校验，不合格一条都不写。
 * 2026-12-03 未能打开 Google 的文档站核对，接口按已知的稳定格式编写；模型名用配置（GEMINI_MODEL），
 * 首次接入时用真实密钥跑一次 intake.run 验证。
 */
export type GeminiConfig = { apiKey: string; model: string; fetch?: typeof fetch };

/** 单次请求内嵌文件的总上限（留出余量） */
const INLINE_BUDGET = 15_000_000;
const INLINE_MIME = /^(image\/(jpeg|png|webp|heic|avif)|application\/pdf|video\/(mp4|quicktime)|text\/(plain|csv))$/;

const SYSTEM = `You turn a Chinese supplier's raw material (photos, videos, documents, a few words) into a structured product listing for a zero-profit cross-border marketplace whose buyers, and buyers' AI agents, read English, Thai, Arabic and Chinese.

Rules:
- Only state what the material supports. Never invent specifications, certifications or claims. If you infer something, lower its confidence (0-100) and add a short note to "warnings".
- Never guess the cost. Use only a price the supplier stated. If none is stated, omit "cost" and add a warning.
- Write "title" and "description" in every requested language. Plain, factual, no marketing superlatives, no claims of investment value.
- "category" is a dotted lowercase code such as home.kitchen.drinkware.
- One entry in "skus" per purchasable variant; "attributes" names what varies (e.g. {"color":"silver"}), {} if there is one variant.
- Facts use the given vocabulary keys; custom facts use "x:camelCase". Dimensions and weights need a UN/CEFACT unit (KGM, GRM, CMT, MMT, MTR, MLT, LTR, H87). Numbers are strings.
- Every sku must include each required fact.
- Money amounts are decimal strings; currency is ISO 4217 (usually CNY).

Return only JSON of this shape:
{"title":{"en":"","th":"","ar":"","zh":""},"category":"","description":{"en":"","th":"","ar":"","zh":""},
 "skus":[{"attributes":{},"facts":[{"key":"","value":"","unit":"","confidence":0}],
          "cost":{"currency":"CNY","amount":"","moq":1,"leadTimeDays":0}}],
 "warnings":[]}`;

type Part = { text: string } | { inline_data: { mime_type: string; data: string } };

export function geminiExtractor(cfg: GeminiConfig): ListingExtractor {
  const http = cfg.fetch ?? fetch;
  return {
    async extract(req: ExtractionRequest): Promise<Extraction> {
      const parts: Part[] = [
        {
          text: JSON.stringify({
            supplier: req.supplier,
            currentDraft: req.product,
            languages: req.languages,
            requiredFacts: req.requiredFacts,
            factVocabulary: Object.fromEntries(Object.entries(req.factVocabulary).map(([k, v]) => [k, { units: v.units ?? null, meaning: v.description }])),
          }),
        },
      ];
      const skipped: string[] = [];
      let budget = INLINE_BUDGET;
      for (const m of req.materials) {
        if (m.kind === "text") parts.push({ text: `Supplier wrote: ${m.text}` });
        else if (m.kind === "url") parts.push({ text: `Supplier's own listing link (not fetched): ${m.url}` });
        else {
          if (!INLINE_MIME.test(m.mime)) {
            skipped.push(`${m.mime} ${m.sha256.slice(0, 8)}`);
            continue;
          }
          const data = await m.load();
          if (data.length > budget) {
            skipped.push(`${m.mime} ${m.sha256.slice(0, 8)} (too large)`);
            continue;
          }
          budget -= data.length;
          parts.push({ text: `File ${m.sha256.slice(0, 12)} (${m.role}):` });
          parts.push({ inline_data: { mime_type: m.mime, data: toBase64(data) } });
        }
      }

      const res = await http(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": cfg.apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM }] },
          contents: [{ role: "user", parts }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
        }),
      });
      if (!res.ok) throw new Error(`gemini request failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
      const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      const text = (body.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("");
      let out: Omit<Extraction, "model">;
      try {
        out = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
      } catch {
        throw new Error("gemini returned text that is not JSON");
      }
      // 去掉模型留空的可选字段，避免空字符串单位等无效值
      for (const sku of out.skus ?? []) {
        for (const f of sku.facts ?? []) if (!f.unit) delete (f as { unit?: string }).unit;
      }
      const warnings = [...(out.warnings ?? []), ...skipped.map((s) => `material not sent to the model: ${s}`)];
      return { ...out, warnings, model: { provider: "google", name: cfg.model } };
    },
  };
}
