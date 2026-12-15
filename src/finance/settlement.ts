import { Prisma, type Job } from '@prisma/client';
import type { Db } from '../lib/db.js';
import { money, sum } from '../lib/money.js';
import { PermanentFailure, RetryLater } from '../jobs/worker.js';
import type { Marketplaces } from '../channels/jobs.js';

export const JOB_SYNC_SETTLEMENT = 'SYNC_SETTLEMENT';

/**
 * Replaces an order's estimated revenue with what the marketplace really pays:
 *  - Shopee: escrow_amount from v2.payment.get_escrow_detail (net of commission, service and
 *    transaction fees, vouchers and refunds)
 *  - Lazada: the order's finance transactions (/finance/transaction/details/get), summed
 * The platform figures already include buyer refunds, so our own estimated refund lines are dropped.
 * Lines are keyed by the platform's reference, so re-syncing never double counts.
 */
export async function syncSettlement(db: Db, marketplaces: Marketplaces, orderId: string) {
  const order = await db.order.findUnique({ where: { id: orderId }, include: { settlement: true } });
  if (!order) throw new PermanentFailure(`order ${orderId} not found`);
  if (order.channel === 'WEBSITE') return { updated: false, reason: 'website settlement is known at payment' };
  const s = await marketplaces[order.channel].getSettlement(order.externalOrderId);
  if (!s) return { updated: false, reason: 'not available yet' };
  const net = money(s.netPayoutMyr);
  const linesTotal = sum(s.lines.map((l) => l.amountMyr));
  if (!linesTotal.equals(net)) throw new PermanentFailure(`settlement lines ${linesTotal} do not add up to ${net}`);

  await db.$transaction(async (tx) => {
    const settlement = await tx.orderSettlement.upsert({
      where: { orderId },
      create: {
        orderId,
        channel: order.channel,
        source: order.channel === 'SHOPEE' ? 'SHOPEE_ESCROW' : 'LAZADA_FINANCE',
        state: s.final ? 'FINAL' : 'ESTIMATED',
        netPayoutMyr: net,
        rawJson: s.raw as Prisma.InputJsonValue,
      },
      update: { state: s.final ? 'FINAL' : 'ESTIMATED', netPayoutMyr: net, fetchedAt: new Date(), rawJson: s.raw as Prisma.InputJsonValue },
    });
    await tx.settlementLine.deleteMany({ where: { settlementId: settlement.id } });
    await tx.settlementLine.createMany({
      data: s.lines.map((l) => ({
        settlementId: settlement.id,
        type: l.type,
        externalRef: l.externalRef,
        amountMyr: money(l.amountMyr),
        description: l.description ?? null,
      })),
    });
  });
  return { updated: true, final: s.final };
}

export function syncSettlementHandler(db: Db, marketplaces: Marketplaces) {
  return async (job: Job) => {
    const { orderId } = job.payload as { orderId: string };
    const r = await syncSettlement(db, marketplaces, orderId);
    if (!r.updated && r.reason === 'not available yet') throw new RetryLater(6 * 3600_000, 'settlement not available yet');
    // stored, but the money is not released yet: look again until the figures are final
    if (r.updated && !r.final) throw new RetryLater(6 * 3600_000, 'settlement not final yet');
  };
}
