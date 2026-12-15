import { describe, expect, it } from 'vitest';
import { costMyr, defaultPriceMyr, effectivePrice } from '../../src/pricing/price.js';
import { money, splitEvenly } from '../../src/lib/money.js';

const rule = { markup: '1.5', usdToMyr: '4.00' };

describe('defaultPriceMyr', () => {
  // the README's China examples: cost × 1.5 × 4.00
  it.each([
    ['2.88', '17.28'],
    ['18.98', '113.88'],
    ['9.14', '54.84'],
    ['58.50', '351.00'],
    ['1.22', '7.32'],
    ['5.24', '31.44'],
    ['7.32', '43.92'],
    ['38.40', '230.40'],
  ])('cost %s USD -> %s MYR', (cost, myr) => expect(defaultPriceMyr(cost, rule).toFixed(2)).toBe(myr));

  it('rounds half up to the sen', () => {
    expect(defaultPriceMyr('0.125', { markup: '1', usdToMyr: '1' }).toFixed(2)).toBe('0.13');
    expect(defaultPriceMyr('1.001', { markup: '1.5', usdToMyr: '4.1' }).toFixed(2)).toBe('6.16'); // 6.1561
  });

  it('follows the configured markup and FX', () => {
    expect(defaultPriceMyr('10', { markup: '1.3', usdToMyr: '4.70' }).toFixed(2)).toBe('61.10');
  });

  it('rejects a zero or negative rule', () => {
    expect(() => defaultPriceMyr('1', { markup: '0', usdToMyr: '4' })).toThrow();
    expect(() => defaultPriceMyr('1', { markup: '1.5', usdToMyr: '-1' })).toThrow();
  });
});

describe('effectivePrice', () => {
  it('uses the override when set, otherwise the computed price', () => {
    expect(effectivePrice('17.28', '15.00').toFixed(2)).toBe('15.00');
    expect(effectivePrice('17.28', null).toFixed(2)).toBe('17.28');
  });
  it('rejects a non-positive override', () => {
    expect(() => effectivePrice('17.28', '0')).toThrow();
  });
});

describe('money helpers', () => {
  it('costMyr converts at the stored rate', () => expect(costMyr('2.88', '4').toFixed(2)).toBe('11.52'));
  it('splitEvenly keeps the total exact, remainder on the last part', () => {
    const parts = splitEvenly('10.00', 3).map((d) => d.toFixed(2));
    expect(parts).toEqual(['3.33', '3.33', '3.34']);
    expect(money('10').toFixed(2)).toBe('10.00');
  });
  it('splitEvenly rejects bad part counts', () => expect(() => splitEvenly('1', 0)).toThrow());
});
