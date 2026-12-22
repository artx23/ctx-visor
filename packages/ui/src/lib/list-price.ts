import type { LocalModelUsage, LocalUsageCost } from '../types/studio';

export function totalUsd(price: LocalUsageCost): number {
  return price.newContextUsd + price.cachedUsd + price.outputUsd;
}

/** What the models with a public price would have cost, or null when none of them has one. */
export function sumListPrices(usages: readonly LocalModelUsage[]): LocalUsageCost | null {
  const prices = usages.flatMap((usage) => usage.listPrice ?? []);
  if (prices.length === 0) {
    return null;
  }
  return {
    newContextUsd: prices.reduce((sum, price) => sum + price.newContextUsd, 0),
    cachedUsd: prices.reduce((sum, price) => sum + price.cachedUsd, 0),
    outputUsd: prices.reduce((sum, price) => sum + price.outputUsd, 0),
  };
}
