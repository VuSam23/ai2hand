export type PricingMode = "tiered" | "flat";

export interface PricingOptions {
  pricingMode?: PricingMode;
  markupFixed?: number;
  markupPercent?: number;
  roundTo?: number;
}

export function calcTieredSalePrice(costPrice: number): number {
  const cost = Math.max(0, Number(costPrice) || 0);
  if (cost < 3000) return Math.max(1000, Math.ceil((cost * 1.3 + 500) / 500) * 500);
  if (cost <= 10000) return Math.max(1000, Math.ceil((cost * 1.25 + 1000) / 500) * 500);
  if (cost <= 50000) return Math.max(1000, Math.ceil((cost * 1.2 + 2000) / 1000) * 1000);
  return Math.max(1000, Math.ceil((cost * 1.15 + 5000) / 1000) * 1000);
}

export function calcApiSalePrice(costPrice: number, opts: PricingOptions = {}): number {
  const mode: PricingMode = opts.pricingMode === "flat" ? "flat" : "tiered";
  if (mode === "tiered") return calcTieredSalePrice(costPrice);
  const cost = Math.max(0, Number(costPrice) || 0);
  const markupPercent = Math.max(0, Number(opts.markupPercent) || 0);
  const markupFixed = Math.max(0, Number(opts.markupFixed) || 0);
  const step = Math.max(1, Math.round(Number(opts.roundTo) || 1000));
  const raw = cost * (1 + markupPercent / 100) + markupFixed;
  return Math.max(1000, Math.ceil(raw / step) * step);
}

