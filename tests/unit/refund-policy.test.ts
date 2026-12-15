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

  it('refuses an already refunded or cancelled unit', () => {
    expect(() => suggestBuyerRefund({ ...base, unitStatus: 'REFUNDED' })).toThrow(/already refunded/);
    expect(() => suggestBuyerRefund({ ...base, unitStatus: 'CANCELLED' })).toThrow(/already cancelled/);
  });

  it('case 1: issued but not delivered yet, or provider status unknown -> full refund', () => {
    expect(suggestBuyerRefund({ ...base, unitStatus: 'ISSUED' }).amountMyr.toFixed(2)).toBe('30.00');
    expect(suggestBuyerRefund({ ...base, providerStatus: null })).toMatchObject({ usage: 'UNUSED', needsAdminReview: false });
  });

  it.each([
    // a started day counts as a used day
    { daysUsed: 0.01, left: 9, amount: '27.00' },
    { daysUsed: 1, left: 9, amount: '27.00' },
    { daysUsed: 1.01, left: 8, amount: '24.00' },
    { daysUsed: 9, left: 1, amount: '3.00' },
    { daysUsed: 9.5, left: 0, amount: '0.00' },
  ])('case 2: 10-day pass, $daysUsed days used -> $left days left, RM $amount', ({ daysUsed, left, amount }) => {
    const s = suggestBuyerRefund({ ...base, providerStatus: 'INUSE', daysUsed });
    expect(s.amountMyr.toFixed(2)).toBe(amount);
    expect(s.rule).toBe(`${left} of 10 days left`);
  });

  it('case 2: data plan with little data used is limited by the days left', () => {
    const s = suggestBuyerRefund({ ...base, productType: 'DATA_PACK', providerStatus: 'INUSE', daysUsed: 8, dataUsedFraction: 0.1 });
    expect(s.amountMyr.toFixed(2)).toBe('6.00'); // 20% days left < 90% data left
    expect(s.rule).toBe('2 of 10 days left');
  });

  it('case 2: data used beyond the allowance -> nothing, never negative', () => {
    const s = suggestBuyerRefund({ ...base, productType: 'DATA_PACK', providerStatus: 'INUSE', daysUsed: 1, dataUsedFraction: 1.2 });
    expect(s.amountMyr.toFixed(2)).toBe('0.00');
  });

  it('a fraction of a sen is rounded down', () => {
    const s = suggestBuyerRefund({ ...base, unitPaidMyr: '10.00', usageDays: 3, providerStatus: 'INUSE', daysUsed: 1 });
    expect(s.amountMyr.toFixed(2)).toBe('6.66'); // 2/3 of 10.00
  });

  it('terminated by the provider -> nothing', () => {
    expect(suggestBuyerRefund({ ...base, providerStatus: 'TERMINATION' }).amountMyr.toFixed(2)).toBe('0.00');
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
  it('case 3: equal eSIMs are picked in order, so the choice is always the same', () => {
    const same = ['u1', 'u2', 'u3'].map((id) => ({ id, status: 'DELIVERED', providerStatus: 'NOTACTIVE', inActiveRefund: false }));
    expect(pickUnitsToRefund(same, 1)).toEqual(['u1']);
    expect(pickUnitsToRefund(same, 3)).toEqual(['u1', 'u2', 'u3']);
  });
  it('failed first, then issued but not delivered, then delivered', () => {
    const mixed = [
      { id: 'delivered', status: 'DELIVERED', providerStatus: 'NOTACTIVE', inActiveRefund: false },
      { id: 'issued', status: 'ISSUED', providerStatus: 'NOTACTIVE', inActiveRefund: false },
      { id: 'failed', status: 'FAILED', providerStatus: null, inActiveRefund: false },
    ];
    expect(pickUnitsToRefund(mixed, 3)).toEqual(['failed', 'issued', 'delivered']);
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
  it('one eSIM gets everything; no eSIMs gives nothing', () => {
    expect(allocate('17.28', ['17.28']).map((d) => d.toFixed(2))).toEqual(['17.28']);
    expect(allocate('17.28', [])).toEqual([]);
  });
  it('free eSIMs (price 0) still keep the exact total', () => {
    expect(allocate('5.00', ['0', '0']).map((d) => d.toFixed(2))).toEqual(['0.00', '5.00']);
  });
});
