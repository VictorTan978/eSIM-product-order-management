import type { ChannelRules } from './rules.js';

/** The one place channel limits are checked: used by grouping tests, price overrides and catalogue sync. */
export interface ListingShape {
  tierCount: number;
  skuCount: number;
  pricesSen: number[];
}

export type ViolationCode = 'TOO_MANY_TIERS' | 'TOO_MANY_SKUS' | 'PRICE_RATIO' | 'EMPTY_LISTING';

export interface Violation {
  code: ViolationCode;
  message: string;
  limit: number;
  actual: number;
}

export function validateListing(rules: ChannelRules, shape: ListingShape): Violation[] {
  const v: Violation[] = [];
  if (shape.skuCount === 0 || shape.pricesSen.length === 0) {
    v.push({ code: 'EMPTY_LISTING', message: 'listing has no variations', limit: 1, actual: 0 });
    return v;
  }
  if (shape.tierCount > rules.maxTiers) {
    v.push({
      code: 'TOO_MANY_TIERS',
      message: `${rules.channel} allows ${rules.maxTiers} variation tiers, listing has ${shape.tierCount}`,
      limit: rules.maxTiers,
      actual: shape.tierCount,
    });
  }
  if (rules.maxSkus !== null && shape.skuCount > rules.maxSkus) {
    v.push({
      code: 'TOO_MANY_SKUS',
      message: `${rules.channel} allows ${rules.maxSkus} variations, listing has ${shape.skuCount}`,
      limit: rules.maxSkus,
      actual: shape.skuCount,
    });
  }
  if (rules.maxPriceRatio !== null) {
    const min = Math.min(...shape.pricesSen);
    const max = Math.max(...shape.pricesSen);
    if (max > rules.maxPriceRatio * min) {
      v.push({
        code: 'PRICE_RATIO',
        message: `${rules.channel} allows highest/lowest price ≤ ${rules.maxPriceRatio}×, listing is ${(max / min).toFixed(2)}×`,
        limit: rules.maxPriceRatio,
        actual: max / min,
      });
    }
  }
  return v;
}

/**
 * The price range (sen, inclusive) one variation may take without breaking the listing's
 * price-ratio limit, given the prices of the OTHER variations. null bounds = unbounded.
 */
export function allowedPriceRange(
  rules: ChannelRules,
  otherPricesSen: number[],
): { minSen: number; maxSen: number | null } {
  if (rules.maxPriceRatio === null || otherPricesSen.length === 0) return { minSen: 1, maxSen: null };
  const R = rules.maxPriceRatio;
  const minOther = Math.min(...otherPricesSen);
  const maxOther = Math.max(...otherPricesSen);
  return {
    minSen: Math.max(1, Math.ceil(maxOther / R)),
    maxSen: Math.floor(R * minOther),
  };
}
