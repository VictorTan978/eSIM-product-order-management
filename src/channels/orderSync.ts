import { Prisma, type Job } from '@prisma/client';
import type { Db } from '../lib/db.js';
import { enqueue } from '../jobs/queue.js';
import { PermanentFailure, RetryLater } from '../jobs/worker.js';
import { AppError } from '../lib/errors.js';
import { upsertOrder } from '../orders/intake.js';
import { refundCancelledOrderInTx, upsertChannelRefund, type RefundDeps } from '../refunds/service.js';
import { JOB_SYNC_SETTLEMENT } from '../finance/settlement.js';
import type { Marketplaces } from './jobs.js';
import type { ChannelOrder, MarketplaceChannel } from './types.js';

export const JOB_SYNC_CHANNEL_ORDER = 'SYNC_CHANNEL_ORDER';
export const JOB_SYNC_CHANNEL_REFUND = 'SYNC_CHANNEL_REFUND';
export const JOB_POLL_CHANNEL_ORDERS = 'POLL_CHANNEL_ORDERS';

/**
 * Marketplace push intake (Shopee push / Lazada push). We never trust the push body for order
 * content: it only tells us WHICH order changed. The job re-fetches the order from the platform's
 * API, the source of truth. Pushes can be lost, so a poll (pollChannelOrders) runs as a safety net;
 * both paths end in the same idempotent upsert.
 */
export async function receiveMarketplacePush(
  db: Db,
  marketplaces: Marketplaces,
  channel: MarketplaceChannel,
  input: { rawBody: string; headers: Record<string, string | string[] | undefined>; url: string },
): Promise<{ accepted: boolean; duplicate: boolean }> {
  const adapter = marketplaces[channel];
  const valid = adapter.verifyPush(input);
  let body: unknown;
  try {
    body = JSON.parse(input.rawBody);
  } catch {
    body = { unparsable: input.rawBody.slice(0, 1000) };
  }
  if (!valid) {
    await db.webhookEvent.create({
      data: { source: channel, eventType: 'unknown', dedupeKey: `rejected:${Date.now()}:${Math.random()}`, signatureValid: false, payload: body as Prisma.InputJsonValue, status: 'REJECTED_SIGNATURE' },
    });
    return { accepted: false, duplicate: false };
  }
  const event = adapter.parsePush(body);
  return db.$transaction(async (tx) => {
    const inserted = await tx.webhookEvent.createMany({
      data: [{ source: channel, eventType: event.kind, dedupeKey: event.dedupeKey, signatureValid: true, payload: body as Prisma.InputJsonValue, status: event.kind === 'IGNORE' ? 'IGNORED' : 'PROCESSED' }],
      skipDuplicates: true,
    });
    if (inserted.count === 0) {
      await tx.webhookEvent.update({ where: { source_dedupeKey: { source: channel, dedupeKey: event.dedupeKey } }, data: { receiveCount: { increment: 1 } } });
      return { accepted: true, duplicate: true };
    }
    if (event.kind === 'ORDER') {
      await enqueue(tx, { type: JOB_SYNC_CHANNEL_ORDER, payload: { channel, externalOrderId: event.externalOrderId } });
    } else if (event.kind === 'REFUND') {
      await enqueue(tx, { type: JOB_SYNC_CHANNEL_REFUND, payload: { channel, externalRefundId: event.externalRefundId, externalOrderId: event.externalOrderId } });
    }
    return { accepted: true, duplicate: false };
  });
}

export function toIncoming(channel: MarketplaceChannel, o: ChannelOrder) {
  return {
    channel,
    externalOrderId: o.externalOrderId,
    state: o.state,
    rawStatus: o.rawStatus,
    buyerName: o.buyerName,
    placedAt: o.placedAt,
    paidAt: o.paidAt,
    totalPaidMyr: o.totalPaidMyr,
    items: o.items.map((i) => ({
      sellerSku: i.sellerSku,
      externalItemRef: i.externalItemRef,
      quantity: i.quantity,
      unitPriceMyr: i.unitPriceMyr,
      externalOrderItemIds: i.externalOrderItemIds,
    })),
    raw: o.raw,
  };
}

/** SYNC_CHANNEL_ORDER: fetch the order from the platform and upsert it (idempotent). */
export function syncChannelOrderHandler(db: Db, marketplaces: Marketplaces) {
  return async (job: Job) => {
    const { channel, externalOrderId } = job.payload as { channel: MarketplaceChannel; externalOrderId: string };
    await syncChannelOrder(db, marketplaces, channel, externalOrderId);
  };
}

export async function syncChannelOrder(db: Db, marketplaces: Marketplaces, channel: MarketplaceChannel, externalOrderId: string) {
  const order = await marketplaces[channel].getOrder(externalOrderId);
  if (!order) throw new RetryLater(60_000, `${channel} order ${externalOrderId} not visible yet`);
  const result = await upsertOrder(db, toIncoming(channel, order), {
    onCancelAfterPurchase: (tx, orderId) => refundCancelledOrderInTx(tx, orderId),
  });
  if (order.state === 'COMPLETED') {
    await enqueue(db, { type: JOB_SYNC_SETTLEMENT, payload: { orderId: result.orderId }, dedupeKey: `${JOB_SYNC_SETTLEMENT}:${result.orderId}` });
  }
  return result;
}

/** SYNC_CHANNEL_REFUND: fetch the return / reverse order and apply it (idempotent). */
export function syncChannelRefundHandler(deps: RefundDeps) {
  return async (job: Job) => {
    const { channel, externalRefundId, externalOrderId } = job.payload as { channel: MarketplaceChannel; externalRefundId: string; externalOrderId?: string };
    const refund = await deps.marketplaces[channel].getRefund(externalRefundId, externalOrderId);
    if (!refund) throw new RetryLater(60_000, `${channel} refund ${externalRefundId} not visible yet`);
    try {
      await upsertChannelRefund(deps, channel, refund);
    } catch (e) {
      if (e instanceof AppError && e.code === 'ORDER_NOT_SYNCED') {
        await enqueue(deps.db, { type: JOB_SYNC_CHANNEL_ORDER, payload: { channel, externalOrderId: refund.externalOrderId } });
        throw new RetryLater(30_000, 'order not synced yet');
      }
      if (e instanceof AppError && e.statusCode < 500) throw new PermanentFailure(e.message);
      throw e;
    }
  };
}

/**
 * POLL_CHANNEL_ORDERS (every few minutes): asks the platform for orders updated since the last
 * watermark (minus 10 minutes of overlap) and queues a sync for each. Catches lost pushes.
 */
export async function pollChannelOrders(db: Db, marketplaces: Marketplaces, channel: MarketplaceChannel, now = new Date()) {
  const key = `poll.${channel}.watermark`;
  const state = await db.systemState.findUnique({ where: { key } });
  const last = state ? new Date((state.value as { at: string }).at) : new Date(now.getTime() - 24 * 3600_000);
  const from = new Date(last.getTime() - 10 * 60_000);
  const ids = await marketplaces[channel].listUpdatedOrderIds(from, now);
  for (const id of ids) {
    await enqueue(db, { type: JOB_SYNC_CHANNEL_ORDER, payload: { channel, externalOrderId: id } });
  }
  await db.systemState.upsert({ where: { key }, create: { key, value: { at: now.toISOString() } }, update: { value: { at: now.toISOString() } } });
  return { queued: ids.length, from, to: now };
}
