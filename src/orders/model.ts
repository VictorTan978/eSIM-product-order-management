import type { Channel, EsimUnitStatus, OrderStatus } from '@prisma/client';

/** Allowed eSIM unit transitions. Every status change goes through this table. */
export const UNIT_TRANSITIONS: Record<EsimUnitStatus, EsimUnitStatus[]> = {
  PENDING: ['PURCHASING', 'CANCELLED', 'REFUNDED'],
  PURCHASING: ['ISSUED', 'FAILED', 'REFUNDED'],
  ISSUED: ['DELIVERED', 'REFUNDED'],
  DELIVERED: ['REFUNDED'],
  FAILED: ['REFUNDED'],
  CANCELLED: [],
  REFUNDED: [],
};

export function canTransition(from: EsimUnitStatus, to: EsimUnitStatus): boolean {
  return UNIT_TRANSITIONS[from].includes(to);
}

/** All statuses that may move to `to` (used for conditional updates: UPDATE ... WHERE status IN (...)). */
export function sourcesOf(to: EsimUnitStatus): EsimUnitStatus[] {
  return (Object.keys(UNIT_TRANSITIONS) as EsimUnitStatus[]).filter((s) => canTransition(s, to));
}

const CHANNEL_PREFIX: Record<Channel, string> = { WEBSITE: 'WEB', SHOPEE: 'SHP', LAZADA: 'LZD' };

/**
 * Our order number sent to the provider (channelOrderNo, ≤ 100 chars), one per purchase attempt:
 * SHP-240601ABC-L1-U2-A1 = Shopee order 240601ABC, line 1, unit 2, attempt 1.
 * Readable by support staff, and unique because (order, line, unit, attempt) is unique.
 */
export function channelOrderNo(input: {
  channel: Channel;
  externalOrderId: string;
  lineNo: number;
  unitIndex: number;
  attemptNo: number;
}): string {
  const suffix = `-L${input.lineNo}-U${input.unitIndex}-A${input.attemptNo}`;
  const prefix = `${CHANNEL_PREFIX[input.channel]}-`;
  const safeId = input.externalOrderId.replace(/[^A-Za-z0-9_-]/g, '');
  const room = 100 - prefix.length - suffix.length;
  if (room < 8) throw new Error('channelOrderNo parts too long');
  return prefix + safeId.slice(0, room) + suffix;
}

/** quantity 3 -> unit indexes [1, 2, 3]; Lazada's per-unit order_item_ids are attached in order. */
export function expandUnits(quantity: number, externalOrderItemIds: string[] = []) {
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error('quantity must be a positive integer');
  if (externalOrderItemIds.length > 0 && externalOrderItemIds.length !== quantity) {
    throw new Error(`expected ${quantity} external order item ids, got ${externalOrderItemIds.length}`);
  }
  return Array.from({ length: quantity }, (_, i) => ({
    unitIndex: i + 1,
    externalOrderItemId: externalOrderItemIds[i] ?? null,
  }));
}

/**
 * Order status derived from its units (only once the order is paid). Live units = not cancelled/refunded.
 */
export function rollupOrderStatus(units: EsimUnitStatus[]): OrderStatus {
  if (units.length === 0) return 'PAID';
  const n = (s: EsimUnitStatus) => units.filter((u) => u === s).length;
  if (n('CANCELLED') === units.length) return 'CANCELLED';
  if (n('REFUNDED') + n('CANCELLED') === units.length) return 'REFUNDED';
  if (n('REFUNDED') > 0) return 'PARTIALLY_REFUNDED';
  const live = units.filter((u) => u !== 'CANCELLED');
  if (live.every((u) => u === 'DELIVERED')) return 'FULFILLED';
  if (live.every((u) => u === 'FAILED')) return 'FAILED';
  if (live.every((u) => u === 'DELIVERED' || u === 'FAILED')) return 'PARTIALLY_FAILED';
  return 'FULFILLING';
}

export const MAX_PURCHASE_ATTEMPTS = 3;
