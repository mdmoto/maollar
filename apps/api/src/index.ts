import { Hono } from "hono";
import { fundRateBps, OPERATING_BUDGET_BPS } from "@maollar/shared";

type Env = {
  Bindings: {
    APP_VERSION: string;
    ENVIRONMENT: string;
  };
};

const app = new Hono<Env>();

app.get("/health", (c) =>
  c.json({ status: "ok", version: c.env.APP_VERSION, environment: c.env.ENVIRONMENT }),
);

/**
 * 公开的规则说明：只陈述规则本身，不包含任何价格或收益表述。
 * 阶段 1 起由数据库中的档位表驱动。
 */
app.get("/v1/rules", (c) =>
  c.json({
    platformProfitBps: 0,
    operatingBudgetBps: OPERATING_BUDGET_BPS,
    fundReserveBps: { tier1: fundRateBps(1), floor: fundRateBps(1000) },
    maocoinToMao: "1:1 before on-chain transfer fee",
  }),
);

export default app;
