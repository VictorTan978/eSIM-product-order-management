import type { Db } from '../lib/db.js';
import { enqueue } from '../jobs/queue.js';
import type { ProviderApi } from '../provider/client.js';
import { applyIssued } from './fulfilment.js';
import { JOB_PURCHASE_ESIM } from './intake.js';

export const JOB_RECONCILE_PROVIDER = 'RECONCILE_PROVIDER';

/**
 * Safety net for lost webhooks: attempts that have waited too long are looked up with
 * order/orders by channelOrderNo.
 *  - found with ICCID + QR  -> same transition as the success webhook
 *  - not found and never acknowledged (CREATED) -> re-queue the purchase with the SAME key
 *  - found but not issued yet -> keep waiting
 */
export async function reconcileStuckPurchases(
  db: Db,
  provider: ProviderApi,
  opts: { olderThanMs?: number; now?: Date; limit?: number } = {},
) {
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - (opts.olderThanMs ?? 10 * 60_000));
  const stuck = await db.providerOrder.findMany({
    where: { status: { in: ['CREATED', 'SUBMITTED'] }, updatedAt: { lt: cutoff } },
    take: opts.limit ?? 100,
    orderBy: { updatedAt: 'asc' },
  });
  const summary = { checked: stuck.length, issued: 0, requeued: 0, waiting: 0 };
  for (const a of stuck) {
    const found = (await provider.findOrders({ channelOrderNo: a.channelOrderNo }))[0];
    if (found?.qrCode && found.cardInfo?.iccid) {
      await applyIssued(db, a.id, {
        orderNo: found.orderNo,
        iccid: found.cardInfo.iccid,
        qrCode: found.qrCode,
        imsi: found.cardInfo.imsi,
        msisdn: found.cardInfo.msisdn,
        orderType: found.orderType,
        latestActivationTime: found.latestActivationTime,
      });
      summary.issued++;
    } else if (!found && a.status === 'CREATED') {
      await enqueue(db, { type: JOB_PURCHASE_ESIM, payload: { unitId: a.esimUnitId }, dedupeKey: `${JOB_PURCHASE_ESIM}:${a.esimUnitId}` });
      summary.requeued++;
    } else {
      if (found?.orderNo && !a.providerOrderNo) {
        await db.providerOrder.update({ where: { id: a.id }, data: { providerOrderNo: found.orderNo, status: 'SUBMITTED' } });
      } else {
        await db.providerOrder.update({ where: { id: a.id }, data: { updatedAt: now } });
      }
      summary.waiting++;
    }
  }
  return summary;
}
