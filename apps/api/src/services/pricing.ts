import { and, eq, gte, isNotNull, max } from "drizzle-orm";
import { issuanceTiers, priceVersions, skus } from "@maollar/db";
import {
  chainHash,
  computeZeroProfitPrice,
  convertToUsd,
  fundRateBps,
  GENESIS_HASH,
  OPERATING_BUDGET_BPS,
} from "@maollar/shared";
import type { Db } from "../deps.js";
import { HttpError } from "../lib/http.js";
import { latestCosts, latestPrices } from "./catalog.js";

export type FxInput = Record<string, { rateToUsd: string; source: string }>;
export type FeeInput = { fixedUsd: string; variableBps: number };

/** 当前生效的发行档位：已触发的最大档位；还没有任何销售时按第 1 档定价。 */
export async function currentTierIndex(db: Db): Promise<number> {
  const [row] = await db
    .select({ tier: max(issuanceTiers.tierIndex) })
    .from(issuanceTiers)
    .where(and(isNotNull(issuanceTiers.triggeredAt), gte(issuanceTiers.tierIndex, 1)));
  return row?.tier ?? 1;
}

/**
 * 为商品的所有在售 SKU 生成新的零利润价格版本（只追加，按 SKU 串成哈希链）。
 * 汇率由审核人提供并记录来源；费用参数同时写入价格版本，任何人都可以重算。
 */
export async function createPriceVersions(db: Db, productId: string, fx: FxInput, fees: FeeInput) {
  const tier = await currentTierIndex(db);
  const fund = fundRateBps(tier);

  return db.transaction(async (tx) => {
    const skuRows = await tx.select().from(skus).where(and(eq(skus.productId, productId), eq(skus.active, true)));
    if (skuRows.length === 0) throw new HttpError(422, "no_active_sku");
    const ids = skuRows.map((s) => s.id);
    const costs = await latestCosts(tx as unknown as Db, ids);
    const prices = await latestPrices(tx as unknown as Db, ids);

    const created = [];
    for (const sku of skuRows) {
      const cost = costs.get(sku.id);
      if (!cost) throw new HttpError(422, "missing_cost", sku.supplierSku);
      let costUsd: string;
      let fxSource: string;
      if (cost.currency === "USD") {
        costUsd = cost.unitCost;
        fxSource = "none:USD";
      } else {
        const rate = fx[cost.currency];
        if (!rate) throw new HttpError(422, "missing_fx_rate", cost.currency);
        costUsd = convertToUsd(cost.unitCost, rate.rateToUsd);
        fxSource = `${cost.currency}->USD@${rate.rateToUsd} (${rate.source})`;
      }

      const breakdown = computeZeroProfitPrice({
        costUsd,
        fixedFeesUsd: fees.fixedUsd,
        variableFeeBps: fees.variableBps,
        fundRateBps: fund,
        operatingRateBps: OPERATING_BUDGET_BPS,
      });

      const previous = prices.get(sku.id);
      const version = (previous?.version ?? 0) + 1;
      const prevHash = previous?.hash ?? GENESIS_HASH;
      const feeRecord = {
        fixedUsd: breakdown.fixedFeesUsd,
        variableBps: fees.variableBps,
        variableUsd: breakdown.variableFeesUsd,
        fundReserveUsd: breakdown.fundReserveUsd,
        operatingBudgetUsd: breakdown.operatingBudgetUsd,
        tierIndex: tier,
      };
      const record = {
        skuId: sku.id,
        version,
        costRecordId: cost.id,
        costUsd: breakdown.costUsd,
        fxSource,
        fees: feeRecord,
        fundRateBps: fund,
        operatingRateBps: OPERATING_BUDGET_BPS,
        platformProfitUsd: breakdown.platformProfitUsd,
        priceUsd: breakdown.priceUsd,
      };
      const hash = await chainHash(prevHash, record);
      const [row] = await tx.insert(priceVersions).values({ ...record, prevHash, hash }).returning();
      created.push(row!);
    }
    return created;
  });
}
