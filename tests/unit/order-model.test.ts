import { describe, expect, it } from 'vitest';
import { canTransition, channelOrderNo, expandUnits, rollupOrderStatus, sourcesOf, UNIT_TRANSITIONS } from '../../src/orders/model.js';
import { backoffMs } from '../../src/jobs/queue.js';

describe('channelOrderNo', () => {
  it('is readable and unique per order/line/unit/attempt', () => {
    expect(channelOrderNo({ channel: 'SHOPEE', externalOrderId: '240601ABC', lineNo: 1, unitIndex: 2, attemptNo: 1 })).toBe('SHP-240601ABC-L1-U2-A1');
    expect(channelOrderNo({ channel: 'LAZADA', externalOrderId: '777', lineNo: 2, unitIndex: 3, attemptNo: 2 })).toBe('LZD-777-L2-U3-A2');
  });
  it('never exceeds the provider limit of 100 characters', () => {
    const no = channelOrderNo({ channel: 'WEBSITE', externalOrderId: 'X'.repeat(300), lineNo: 99, unitIndex: 99, attemptNo: 3 });
    expect(no.length).toBeLessThanOrEqual(100);
    expect(no.endsWith('-L99-U99-A3')).toBe(true);
  });
  it('strips characters the provider might reject', () => {
    expect(channelOrderNo({ channel: 'WEBSITE', externalOrderId: 'a/b c', lineNo: 1, unitIndex: 1, attemptNo: 1 })).toBe('WEB-abc-L1-U1-A1');
  });
});

describe('expandUnits', () => {
  it('quantity 3 -> 3 units', () => {
    expect(expandUnits(3)).toEqual([
      { unitIndex: 1, externalOrderItemId: null },
      { unitIndex: 2, externalOrderItemId: null },
      { unitIndex: 3, externalOrderItemId: null },
    ]);
  });
  it('attaches Lazada per-unit order item ids', () => {
    expect(expandUnits(2, ['a', 'b']).map((u) => u.externalOrderItemId)).toEqual(['a', 'b']);
  });
  it('rejects a mismatch or bad quantity', () => {
    expect(() => expandUnits(2, ['a'])).toThrow();
    expect(() => expandUnits(0)).toThrow();
    expect(() => expandUnits(1.5)).toThrow();
  });
});

describe('eSIM unit state machine', () => {
  const allowed: Array<[string, string]> = [
    ['PENDING', 'PURCHASING'],
    ['PENDING', 'CANCELLED'],
    ['PENDING', 'REFUNDED'],
    ['PURCHASING', 'ISSUED'],
    ['PURCHASING', 'FAILED'],
    ['PURCHASING', 'REFUNDED'],
    ['ISSUED', 'DELIVERED'],
    ['ISSUED', 'REFUNDED'],
    ['DELIVERED', 'REFUNDED'],
    ['FAILED', 'REFUNDED'],
  ];
  const statuses = Object.keys(UNIT_TRANSITIONS) as Array<keyof typeof UNIT_TRANSITIONS>;
  it('allows exactly the listed transitions', () => {
    for (const from of statuses) {
      for (const to of statuses) {
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(allowed.some(([f, t]) => f === from && t === to));
      }
    }
  });
  it('a refunded or cancelled eSIM can never come back', () => {
    expect(UNIT_TRANSITIONS.REFUNDED).toEqual([]);
    expect(UNIT_TRANSITIONS.CANCELLED).toEqual([]);
  });
  it('DELIVERED can only be reached from ISSUED (never deliver what was not issued)', () => {
    expect(sourcesOf('DELIVERED')).toEqual(['ISSUED']);
  });
});

describe('rollupOrderStatus', () => {
  it.each([
    [['DELIVERED', 'DELIVERED'], 'FULFILLED'],
    [['DELIVERED', 'PURCHASING'], 'FULFILLING'],
    [['DELIVERED', 'REFUNDED', 'DELIVERED'], 'PARTIALLY_REFUNDED'],
    [['REFUNDED', 'REFUNDED'], 'REFUNDED'],
    [['CANCELLED', 'CANCELLED'], 'CANCELLED'],
    [['FAILED', 'FAILED'], 'FAILED'],
    [['DELIVERED', 'FAILED'], 'PARTIALLY_FAILED'],
    [['REFUNDED', 'CANCELLED'], 'REFUNDED'],
  ])('%j -> %s', (units, status) => expect(rollupOrderStatus(units as any)).toBe(status));
});

describe('job backoff', () => {
  it('grows exponentially and is capped', () => {
    expect(backoffMs(1)).toBe(5_000);
    expect(backoffMs(2)).toBe(10_000);
    expect(backoffMs(3)).toBe(20_000);
    expect(backoffMs(30)).toBe(15 * 60_000);
  });
});
