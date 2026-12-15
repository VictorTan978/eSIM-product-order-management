import { describe, expect, it } from 'vitest';
import { allowedPriceRange, validateListing } from '../../src/grouping/constraints.js';
import { CHANNEL_RULES } from '../../src/grouping/rules.js';

const { SHOPEE, LAZADA, WEBSITE } = CHANNEL_RULES;

describe('validateListing', () => {
  it('accepts exactly 50 SKUs on Shopee and 60 on Lazada, rejects one more', () => {
    expect(validateListing(SHOPEE, { tierCount: 2, skuCount: 50, pricesSen: [100] })).toEqual([]);
    expect(validateListing(SHOPEE, { tierCount: 2, skuCount: 51, pricesSen: [100] }).map((v) => v.code)).toEqual(['TOO_MANY_SKUS']);
    expect(validateListing(LAZADA, { tierCount: 2, skuCount: 60, pricesSen: [100] })).toEqual([]);
    expect(validateListing(LAZADA, { tierCount: 2, skuCount: 61, pricesSen: [100] }).map((v) => v.code)).toEqual(['TOO_MANY_SKUS']);
  });

  it('accepts exactly 7.00× on Shopee, rejects 7.01×', () => {
    expect(validateListing(SHOPEE, { tierCount: 2, skuCount: 2, pricesSen: [1000, 7000] })).toEqual([]);
    expect(validateListing(SHOPEE, { tierCount: 2, skuCount: 2, pricesSen: [1000, 7001] }).map((v) => v.code)).toEqual(['PRICE_RATIO']);
  });

  it('Lazada and the website have no price-range limit', () => {
    expect(validateListing(LAZADA, { tierCount: 2, skuCount: 2, pricesSen: [100, 100_000] })).toEqual([]);
    expect(validateListing(WEBSITE, { tierCount: 2, skuCount: 500, pricesSen: [100, 100_000] })).toEqual([]);
  });

  it('more than 2 tiers is rejected everywhere', () => {
    for (const r of [SHOPEE, LAZADA, WEBSITE]) {
      expect(validateListing(r, { tierCount: 3, skuCount: 1, pricesSen: [100] }).map((v) => v.code)).toContain('TOO_MANY_TIERS');
    }
  });

  it('reports every violation at once', () => {
    const v = validateListing(SHOPEE, { tierCount: 3, skuCount: 51, pricesSen: [100, 800] });
    expect(v.map((x) => x.code).sort()).toEqual(['PRICE_RATIO', 'TOO_MANY_SKUS', 'TOO_MANY_TIERS']);
  });

  it('an empty listing is invalid', () => {
    expect(validateListing(SHOPEE, { tierCount: 2, skuCount: 0, pricesSen: [] })[0]!.code).toBe('EMPTY_LISTING');
  });
});

describe('allowedPriceRange', () => {
  it('gives the window that keeps the listing within 7×', () => {
    // others: RM 17.28 .. RM 92.88 -> new price must be within [92.88/7, 17.28×7]
    expect(allowedPriceRange(SHOPEE, [1728, 9288])).toEqual({ minSen: Math.ceil(9288 / 7), maxSen: 1728 * 7 });
  });
  it('is unbounded where there is no ratio limit or no other variation', () => {
    expect(allowedPriceRange(LAZADA, [100, 200])).toEqual({ minSen: 1, maxSen: null });
    expect(allowedPriceRange(SHOPEE, [])).toEqual({ minSen: 1, maxSen: null });
  });
});
