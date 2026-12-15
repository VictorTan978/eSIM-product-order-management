import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { loadNormalisedCatalogue } from '../../src/catalogue/load.js';
import {
  bandColumns,
  bandsOf,
  buildMatrix,
  chooseBest,
  groupForChannel,
  isFullGrid,
  segmentDays,
  type GroupingProduct,
} from '../../src/grouping/algorithm.js';
import { validateListing } from '../../src/grouping/constraints.js';
import { toGroupingProducts } from '../../src/grouping/fromCatalogue.js';
import { CHANNEL_RULES, LAZADA_ALT_RULES, type ChannelRules } from '../../src/grouping/rules.js';
import { listingTitle } from '../../src/grouping/titles.js';

const catalogue = toGroupingProducts(loadNormalisedCatalogue(), { markup: '1.5', usdToMyr: '4.00' });

function product(dataLabel: string, sort: number, days: number, priceSen: number, extra: Partial<GroupingProduct> = {}): GroupingProduct {
  return {
    productCode: `P-${dataLabel}-${days}`,
    destinationCode: 'XX',
    destinationName: 'Testland',
    productType: 'DAILY_PACK',
    isUnlimited: dataLabel === 'Unlimited',
    dailyDataMb: dataLabel === 'Unlimited' ? null : sort,
    dataLabel,
    dataSortValue: sort,
    usageDays: days,
    priceSen,
    ...extra,
  };
}

/** Every property a valid grouping must have, checked on the real catalogue for every channel. */
function assertValidGrouping(products: GroupingProduct[], rules: ChannelRules) {
  const g = groupForChannel(products, rules);
  // every product exactly once
  expect(g.coveredProductCodes.length).toBe(products.length);
  expect(new Set(g.coveredProductCodes).size).toBe(products.length);
  for (const l of g.listings) {
    expect(validateListing(rules, { tierCount: 2, skuCount: l.skuCount, pricesSen: l.variations.map((v) => v.priceSen) })).toEqual([]);
    // full grid: every tier1 × tier2 combination exists exactly once
    expect(l.skuCount).toBe(l.tier1.options.length * l.tier2.options.length);
    const combos = new Set(l.variations.map((v) => `${v.dataLabel}|${v.daysLabel}`));
    expect(combos.size).toBe(l.skuCount);
    // one destination and one type per listing
    const ps = l.variations.map((v) => products.find((p) => p.productCode === v.productCode)!);
    expect(new Set(ps.map((p) => p.destinationCode)).size).toBe(1);
    expect(new Set(ps.map((p) => p.productType)).size).toBe(1);
  }
  expect(new Set(g.listings.map((l) => l.groupingKey)).size).toBe(g.listings.length);
  return g;
}

describe('grouping of the real catalogue', () => {
  it('Shopee: 35 listings, all 570 products, every listing ≤ 50 SKUs and ≤ 7×', () => {
    const g = assertValidGrouping(catalogue, CHANNEL_RULES.SHOPEE);
    expect(g.listings).toHaveLength(35);
    expect(Math.max(...g.listings.map((l) => l.skuCount))).toBeLessThanOrEqual(50);
    expect(Math.max(...g.listings.map((l) => l.priceRatio))).toBeLessThanOrEqual(7);
    // Unlimited never shares a Shopee listing with capped day passes
    for (const l of g.listings.filter((x) => x.productType === 'DAILY_PACK')) {
      const labels = l.tier1.options.map((o) => o.label);
      if (labels.includes('Unlimited') || labels.includes('100GB')) expect(labels).toHaveLength(1);
    }
  });

  it('Shopee reproduces the README China listings', () => {
    const g = groupForChannel(catalogue, CHANNEL_RULES.SHOPEE);
    const cnData = g.listings.filter((l) => l.destinationCode === 'CN' && l.productType === 'DATA_PACK');
    expect(cnData.map((l) => [l.skuCount, l.minPriceSen, l.maxPriceSen])).toEqual([
      [18, 732, 3144], // China Data Plan 1–5GB: 7.32 – 31.44
      [24, 4392, 23040], // China Data Plan 10–50GB: 43.92 – 230.40
    ]);
  });

  it('Lazada: 11 listings, one per destination and type where 60 SKUs fit', () => {
    const g = assertValidGrouping(catalogue, CHANNEL_RULES.LAZADA);
    expect(g.listings).toHaveLength(11);
    const cnDaily = g.listings.filter((l) => l.destinationCode === 'CN' && l.productType === 'DAILY_PACK');
    expect(cnDaily).toHaveLength(1);
    expect(cnDaily[0]!.skuCount).toBe(60);
    // HK & Macau day passes (120) split into two balanced listings
    const hk = g.listings.filter((l) => l.destinationCode === 'HK-MO' && l.productType === 'DAILY_PACK');
    expect(hk.map((l) => l.skuCount)).toEqual([60, 60]);
  });

  it('Lazada alternative (Unlimited split off): 16 listings with headroom', () => {
    const g = assertValidGrouping(catalogue, LAZADA_ALT_RULES);
    expect(g.listings).toHaveLength(16);
    expect(Math.max(...g.listings.map((l) => l.skuCount))).toBeLessThan(60);
  });

  it('Website: one listing per destination and type (10)', () => {
    const g = assertValidGrouping(catalogue, CHANNEL_RULES.WEBSITE);
    expect(g.listings).toHaveLength(10);
  });

  it('is deterministic', () => {
    const a = groupForChannel(catalogue, CHANNEL_RULES.SHOPEE).listings.map((l) => l.groupingKey);
    const b = groupForChannel([...catalogue].reverse(), CHANNEL_RULES.SHOPEE).listings.map((l) => l.groupingKey);
    expect(b).toEqual(a);
  });

  it('does not depend on markup or FX (only on cost ratios)', () => {
    const other = toGroupingProducts(loadNormalisedCatalogue(), { markup: '1.3', usdToMyr: '4.7' });
    const keys = (ps: GroupingProduct[]) => groupForChannel(ps, CHANNEL_RULES.SHOPEE).listings.map((l) => l.groupingKey);
    expect(keys(other)).toEqual(keys(catalogue));
  });
});

describe('grouping building blocks', () => {
  const m = buildMatrix([
    product('1GB', 1024, 1, 100),
    product('1GB', 1024, 2, 200),
    product('2GB', 2048, 1, 150),
    product('2GB', 2048, 2, 300),
  ]);

  it('buildMatrix sorts data rows by size', () => {
    expect(m.rows.map((r) => r.label)).toEqual(['1GB', '2GB']);
  });

  it('buildMatrix rejects two products for the same variation', () => {
    expect(() => buildMatrix([product('1GB', 1024, 1, 100), { ...product('1GB', 1024, 1, 120), productCode: 'other' }])).toThrow(/same variation/);
  });

  it('bandsOf enumerates every contiguous cut', () => {
    expect(bandsOf(1)).toEqual([[[0, 0]]]);
    expect(bandsOf(3)).toHaveLength(4);
    expect(bandsOf(3)).toContainEqual([[0, 0], [1, 2]]);
  });

  it('bandColumns lists the days of the band', () => {
    expect(bandColumns(m, 0, 1)).toEqual([1, 2]);
  });

  it('isFullGrid detects a missing cell', () => {
    const holey = buildMatrix([product('1GB', 1024, 1, 100), product('1GB', 1024, 2, 200), product('2GB', 2048, 1, 150)]);
    expect(isFullGrid(holey, { r0: 0, r1: 1, days: [1] })).toBe(true);
    expect(isFullGrid(holey, { r0: 0, r1: 1, days: [1, 2] })).toBe(false);
  });

  it('segmentDays splits only when the price ratio requires it', () => {
    const rules = { ...CHANNEL_RULES.SHOPEE, maxPriceRatio: 2.5 };
    const wide = buildMatrix([1, 2, 3, 4].map((d) => product('1GB', 1024, d, d * 100)));
    const plan = segmentDays(wide, 0, 0, rules)!;
    expect(plan.count).toBe(2);
    for (const b of plan.blocks) {
      const prices = b.days.map((d) => d * 100);
      expect(Math.max(...prices) / Math.min(...prices)).toBeLessThanOrEqual(2.5);
    }
  });

  it('segmentDays respects the SKU cap', () => {
    const many = buildMatrix(Array.from({ length: 10 }, (_, i) => product('1GB', 1024, i + 1, 100)));
    expect(segmentDays(many, 0, 0, { ...CHANNEL_RULES.LAZADA, maxSkus: 4 })!.count).toBe(3);
  });

  it('a price exactly at the 7× limit is allowed, one sen more is not', () => {
    const at = buildMatrix([product('1GB', 1024, 1, 100), product('1GB', 1024, 2, 700)]);
    expect(chooseBest(at, CHANNEL_RULES.SHOPEE).count).toBe(1);
    const over = buildMatrix([product('1GB', 1024, 1, 100), product('1GB', 1024, 2, 701)]);
    expect(chooseBest(over, CHANNEL_RULES.SHOPEE).count).toBe(2);
  });

  it('routes around a missing cell instead of creating a listing with a hole', () => {
    const holey = [product('1GB', 1024, 1, 100), product('1GB', 1024, 2, 200), product('2GB', 2048, 1, 150)];
    const g = groupForChannel(holey, CHANNEL_RULES.LAZADA);
    for (const l of g.listings) expect(l.skuCount).toBe(l.tier1.options.length * l.tier2.options.length);
    expect(g.coveredProductCodes).toHaveLength(3);
  });

  it('listing titles', () => {
    expect(listingTitle({ destinationName: 'China', productType: 'DAILY_PACK', dataLabels: ['1GB', '2GB'], days: [4, 5, 10] })).toBe('China eSIM 1GB/2GB per Day, 4–10 Days');
    expect(listingTitle({ destinationName: 'China', productType: 'DAILY_PACK', dataLabels: ['Unlimited'], days: [1] })).toBe('China eSIM Unlimited Data, 1 Day');
    expect(listingTitle({ destinationName: 'Thailand', productType: 'DATA_PACK', dataLabels: ['1GB', '5GB'], days: [3, 30] })).toBe('Thailand eSIM Data Plan 1GB–5GB, 3–30 Days');
  });
});

describe('grouping property test: any future catalogue', () => {
  // Random grids with random prices and random missing cells: the grouping must still cover every
  // product exactly once with valid, hole-free listings on every channel (no crash, no overflow).
  const arbCatalogue = fc
    .record({
      rows: fc.integer({ min: 1, max: 6 }),
      cols: fc.integer({ min: 1, max: 30 }),
      prices: fc.array(fc.integer({ min: 50, max: 80_000 }), { minLength: 180, maxLength: 180 }),
      holes: fc.array(fc.boolean(), { minLength: 180, maxLength: 180 }),
      unlimited: fc.boolean(),
    })
    .map(({ rows, cols, prices, holes, unlimited }) => {
      const out: GroupingProduct[] = [];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const i = r * 30 + c;
          if (holes[i] && out.length > 0) continue;
          const isUnl = unlimited && r === rows - 1;
          out.push(product(isUnl ? 'Unlimited' : `${r + 1}GB`, isUnl ? Number.MAX_SAFE_INTEGER : (r + 1) * 1024, c + 1, prices[i]!));
        }
      }
      return out;
    });

  for (const rules of [CHANNEL_RULES.SHOPEE, CHANNEL_RULES.LAZADA, CHANNEL_RULES.WEBSITE]) {
    it(`${rules.channel}: always valid`, () => {
      fc.assert(
        fc.property(arbCatalogue, (ps) => {
          assertValidGrouping(ps, rules);
        }),
        { numRuns: 150 },
      );
    });
  }
});
