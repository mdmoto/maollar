import { agentIdFor, domainKernel, getProduct, intakeMandate, productCommands, runIntake } from "@maollar/domain";
import { z } from "zod/v4";
import { ApiError, defineOperation } from "../protocol/registry.js";

/**
 * 平台的素材识别 AI。商家先授权它（mandate.issue，公钥见 intake.agent），
 * 之后丢完素材点一下"整理"（intake.run），剩下的就是看摘要、确认属实。
 */

export const intakeAgent = defineOperation({
  id: "intake.agent",
  kind: "query",
  audience: ["public"],
  summary: {
    en: "The platform's intake AI: its public key, to authorize it with mandate.issue (scope catalog.write).",
    zh: "平台素材识别 AI 的公钥，商家用 mandate.issue 授权它（权限 catalog.write）。",
  },
  input: z.object({}),
  output: z.object({ available: z.boolean(), agentName: z.string(), agentKey: z.string().nullable(), agentId: z.string().nullable(), scopes: z.array(z.string()) }),
  async handler(_input, ctx) {
    const i = ctx.services.intake;
    return {
      available: Boolean(i.extractor && i.agentKey),
      agentName: i.agentName,
      agentKey: i.agentKey,
      agentId: i.agentKey ? await agentIdFor(i.agentKey) : null,
      scopes: ["catalog.write"],
    };
  },
});

export const intakeRun = defineOperation({
  id: "intake.run",
  kind: "command",
  idempotency: "none",
  audience: ["supplier"],
  summary: {
    en: "Have the platform AI read all material of a draft product and fill in titles (en/th/ar/zh), variants, facts and cost. Results are AI-inferred until you attest.",
    zh: "让平台 AI 读取商品的全部素材，填写四种语言的标题描述、规格、参数和成本。结果标为 AI 推断，等你确认。",
  },
  input: z.object({ productId: z.string() }),
  output: z.object({
    skuIds: z.array(z.string()),
    warnings: z.array(z.string()),
    model: z.object({ provider: z.string(), name: z.string() }),
    missing: z.array(z.string()),
  }),
  async handler(input, ctx) {
    const actor = ctx.actor!;
    const i = ctx.services.intake;
    if (!i.extractor || !i.agentKey) throw new ApiError(503, "INTAKE_UNAVAILABLE", "the intake model is not configured yet");
    const product = await getProduct(ctx.db(), input.productId);
    if (product.supplierId !== actor.id) throw new ApiError(403, "FORBIDDEN", "not your product");
    const agentId = await agentIdFor(i.agentKey);
    const mandateId = await intakeMandate(ctx.db(), actor.id, agentId);
    if (!mandateId) {
      throw new ApiError(403, "MANDATE_REQUIRED", "authorize the platform intake AI first with mandate.issue", {
        agentName: i.agentName,
        agentKey: i.agentKey,
        scopes: ["catalog.write"],
      });
    }
    const agent = { kind: "agent" as const, id: agentId, mandateId, onBehalfOf: `supplier:${actor.id}` };
    const files = ctx.services.files;
    const result = await runIntake(
      ctx.db(),
      domainKernel,
      {
        extractor: i.extractor,
        fx: ctx.services.fx,
        async load(storageKey) {
          const f = await files.get(storageKey.replace(/^sha256\//, ""));
          if (!f) throw new ApiError(404, "NOT_FOUND", "material file missing");
          return new Uint8Array(await new Response(f.body).arrayBuffer());
        },
      },
      agent,
      input.productId,
    );
    const preview = await productCommands(domainKernel, ctx.services.fx).attestationPreview(ctx.db(), actor, input.productId);
    return { ...result, missing: preview.missing };
  },
});

export const INTAKE_OPERATIONS = [intakeAgent, intakeRun] as const;
