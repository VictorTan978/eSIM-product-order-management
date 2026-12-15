import { describe, expect, it } from 'vitest';
import { pickUnitsToRefund, suggestBuyerRefund, type RefundPolicyInput } from '../../src/refunds/policy.js';
import { allocate } from '../../src/refunds/service.js';

const base: RefundPolicyInput = {
  unitPaidMyr: '30.00',
  productType: 'DAILY_PACK',
  usageDays: 10,
  unitStatus: 'DELIVERED',
  providerStatus: 'NOTACTIVE',
  daysUsed: null,
  dataUsedFraction: null,
};

describe('suggestBuyerRefund (website policy)', () => {
  it('case 1: not activated -> full refund', () => {
    const s = suggestBuyerRefund(base);
    expect(s.amountMyr.toFixed(2)).toBe('30.00');
    expect(s.usage).toBe('UNUSED');
  });

  it('never delivered (still being bought / failed) -> full refund', () => {
    expect(suggestBuyerRefund({ ...base, unitStatus: 'PURCHASING', providerStatus: null }).amountMyr.toFixed(2)).toBe('30.00');
    expect(suggestBuyerRefund({ ...base, unitStatus: 'FAILED', providerStatus: null }).amountMyr.toFixed(2)).toBe('30.00');
  });

  it('case 2: day pass used 3 of 10 days -> 70%', () => {
    const s = suggestBuyerRefund({ ...base, providerStatus: 'INUSE', daysUsed: 2.4 });
    expect(s.amountMyr.toFixed(2)).toBe('21.00');
    expect(s.usage).toBe('PARTIALLY_USED');
  });

  it('case 2: data plan uses the smaller of days left and data left', () => {
    const s = suggestBuyerRefund({ ...base, productType: 'DATA_PACK', providerStatus: 'INUSE', daysUsed: 1, dataUsedFraction: 0.8 });
    expect(s.amountMyr.toFixed(2)).toBe('6.00'); // 20% data left < 90% days left
  });

  it('used up or expired -> nothing', () => {
    expect(suggestBuyerRefund({ ...base, providerStatus: 'USED' }).amountMyr.toFixed(2)).toBe('0.00');
    expect(suggestBuyerRefund({ ...base, providerStatus: 'EXPIRED' }).amountMyr.toFixed(2)).toBe('0.00');
  });

  it('in use without usage data -> 0 and flagged for an admin', () => {
    const s = suggestBuyerRefund({ ...base, providerStatus: 'INUSE', daysUsed: null });
    expect(s.needsAdminReview).toBe(true);
    const d = suggestBuyerRefund({ ...base, productType: 'DATA_PACK', providerStatus: 'INUSE', daysUsed: 1, dataUsedFraction: null });
    expect(d.needsAdminReview).toBe(true);
  });

  it('never refunds more than was paid, never negative', () => {
    const s = suggestBuyerRefund({ ...base, providerStatus: 'INUSE', daysUsed: 50 });
    expect(s.amountMyr.toFixed(2)).toBe('0.00');
  });

  it('refuses an already refunded unit', () => {
    expect(() => suggestBuyerRefund({ ...base, unitStatus: 'REFUNDED' })).toThrow();
  });
});

describe('pickUnitsToRefund (Shopee gives item + quantity, not eSIMs)', () => {
  const units = [
    { id: 'used', status: 'DELIVERED', providerStatus: 'INUSE', inActiveRefund: false },
    { id: 'unused', status: 'DELIVERED', providerStatus: 'NOTACTIVE', inActiveRefund: false },
    { id: 'pending', status: 'PURCHASING', providerStatus: null, inActiveRefund: false },
    { id: 'gone', status: 'REFUNDED', providerStatus: null, inActiveRefund: false },
    { id: 'busy', status: 'DELIVERED', providerStatus: 'NOTACTIVE', inActiveRefund: true },
  ];
  it('picks undelivered first, then unactivated, then used', () => {
    expect(pickUnitsToRefund(units, 1)).toEqual(['pending']);
    expect(pickUnitsToRefund(units, 2)).toEqual(['pending', 'unused']);
    expect(pickUnitsToRefund(units, 3)).toEqual(['pending', 'unused', 'used']);
  });
  it('never picks refunded units or units in another refund', () => {
    expect(() => pickUnitsToRefund(units, 4)).toThrow(/only 3/);
  });
});

describe('allocate (split a platform refund over eSIMs by price)', () => {
  it('keeps the exact total', () => {
    const parts = allocate('10.00', ['30', '30', '30']).map((d) => d.toFixed(2));
    expect(parts).toEqual(['3.33', '3.33', '3.34']);
  });
  it('weights by price', () => {
    expect(allocate('40.00', ['10', '30']).map((d) => d.toFixed(2))).toEqual(['10.00', '30.00']);
  });
});
