import { describe, expect, it } from 'vitest';
import { contentHash, destinationCodeOf, normaliseProduct, parseDataSizeMb, UNLIMITED_SORT_VALUE } from '../../src/catalogue/normalise.js';
import { loadNormalisedCatalogue } from '../../src/catalogue/load.js';

const daily = {
  productCode: 'A-0047-ES-AU-K7-MQ-D-4D/60D-1GB',
  productName: '[eSIM] China 1GB/Day 4 Days (60-Day Validity)',
  productType: 'DAILY_PACK',
  countryCodeList: ['CN'],
  netPrice: 2.88,
  usagePeriod: 4,
  validityPeriod: 60,
  dataLimited: 'N',
  highSpeed: '1GB',
  ruleDesc: '1GB high-speed data per day, then reduced speed',
  activeType: 'AUTO_ACTIVATE',
};

describe('normaliseProduct', () => {
  it('reads a capped day pass', () => {
    const p = normaliseProduct(daily);
    expect(p.productType).toBe('DAILY_PACK');
    expect(p.isUnlimited).toBe(false);
    expect(p.dailyDataMb).toBe(1024);
    expect(p.dataLabel).toBe('1GB');
    expect(p.totalDataMb).toBeNull();
    expect(p.netPriceUsd.toFixed(2)).toBe('2.88');
  });

  it('treats a day pass without highSpeed as Unlimited, sorted after every capped tier', () => {
    const { highSpeed: _h, ...noCap } = daily;
    const p = normaliseProduct({ ...noCap, ruleDesc: 'Unlimited data every day' });
    expect(p.isUnlimited).toBe(true);
    expect(p.dataLabel).toBe('Unlimited');
    expect(p.dataSortValue).toBe(UNLIMITED_SORT_VALUE);
  });

  it('keeps 100GB/day as a real allowance, not "Unlimited" (it would mislead buyers)', () => {
    const p = normaliseProduct({ ...daily, countryCodeList: ['HK', 'MO'], highSpeed: '100GB' });
    expect(p.isUnlimited).toBe(false);
    expect(p.dailyDataMb).toBe(100 * 1024);
    expect(p.dataLabel).toBe('100GB');
  });

  it('reads a data plan total', () => {
    const p = normaliseProduct({ ...daily, productType: 'DATA_PACK', highSpeed: undefined, dataLimited: 'Y', dataTotal: 10, dataUnit: 'GB' });
    expect(p.totalDataMb).toBe(10240);
    expect(p.dataLabel).toBe('10GB');
    expect(p.dailyDataMb).toBeNull();
  });

  it('maps HK|MO to one destination', () => {
    expect(destinationCodeOf(['MO', 'HK'])).toBe('HK-MO');
    expect(normaliseProduct({ ...daily, countryCodeList: ['HK', 'MO'] }).destinationCode).toBe('HK-MO');
  });

  it('keeps netPrice exact whether it arrives as a number or a string', () => {
    expect(normaliseProduct({ ...daily, netPrice: 5.24 }).netPriceUsd.toString()).toBe('5.24');
    expect(normaliseProduct({ ...daily, netPrice: '38.40' }).netPriceUsd.toFixed(2)).toBe('38.40');
  });

  it('rejects bad input', () => {
    expect(() => normaliseProduct({ ...daily, netPrice: 0 })).toThrow();
    expect(() => normaliseProduct({ ...daily, productType: 'DATA_PACK', dataTotal: undefined })).toThrow();
    expect(() => normaliseProduct({ ...daily, productType: 'OTHER' })).toThrow();
  });

  it('content hash ignores key order and changes with content', () => {
    const reordered = Object.fromEntries(Object.entries(daily).reverse());
    expect(contentHash(reordered)).toBe(contentHash(daily));
    expect(contentHash({ ...daily, netPrice: 2.89 })).not.toBe(contentHash(daily));
  });
});

describe('parseDataSizeMb', () => {
  it.each([
    ['1GB', 1024],
    ['500MB', 500],
    ['1.5GB', 1536],
    [' 3 gb ', 3072],
    ['unlimited', null],
    [null, null],
  ])('%s -> %s', (input, mb) => expect(parseDataSizeMb(input as string | null)).toBe(mb));
});

describe('the provided catalogue', () => {
  const all = loadNormalisedCatalogue();
  it('has 570 unique products across 5 destinations', () => {
    expect(all).toHaveLength(570);
    expect(new Set(all.map((p) => p.productCode)).size).toBe(570);
    expect([...new Set(all.map((p) => p.destinationCode))].sort()).toEqual(['CN', 'HK-MO', 'SG', 'TH', 'VN']);
  });
  it('has exactly one product per (destination, type, data, days)', () => {
    const keys = all.map((p) => `${p.destinationCode}|${p.productType}|${p.dataLabel}|${p.usageDays}`);
    expect(new Set(keys).size).toBe(570);
  });
});
