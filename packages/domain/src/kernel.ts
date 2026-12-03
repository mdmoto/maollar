import { createKernel, type Kernel } from "@maollar/core";
import { PROJECTORS, VIEWS } from "./projections.js";
import { productEvents } from "./product.js";
import { supplierEvents } from "./supplier.js";

export type DomainKernel = Kernel;

/** 带领域事件结构和视图投影的内核 */
export const domainKernel: DomainKernel = createKernel({
  schemas: { ...supplierEvents, ...productEvents },
  projectors: PROJECTORS,
  views: VIEWS,
});
