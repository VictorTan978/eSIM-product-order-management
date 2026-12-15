import type { Channel, Job } from '@prisma/client';
import type { Db } from '../lib/db.js';
import { enqueue } from '../jobs/queue.js';
import { PermanentFailure } from '../jobs/worker.js';
import type { Marketplaces } from '../channels/jobs.js';
import { refreshOrderStatus } from './intake.js';

export const JOB_MARK_CHANNEL_DELIVERED = 'MARK_CHANNEL_DELIVERED';

export interface EsimDelivery {
  unitId: string;
  channel: Channel;
  externalOrderId: string;
  buyerEmail: string | null;
  buyerName: string | null;
  productName: string;
  iccid: string;
  qrCode: string;
}

/**
 * How an eSIM reaches the buyer. Stubbed: the website would email the QR code (and show it on
 * GET /orders/:id/esims); for Shopee / Lazada we would send it through the platform's buyer chat,
 * since marketplaces do not give us the buyer's email. Returns a delivery reference.
 */
export interface DeliveryChannel {
  send(d: EsimDelivery): Promise<string>;
}

/** Records deliveries in memory (and logs them): stands in for email / marketplace chat. */
export class StubDelivery implements DeliveryChannel {
  readonly sent: EsimDelivery[] = [];
  constructor(private readonly log?: (m: string, e?: unknown) => void) {}
  reset() {
    this.sent.length = 0;
  }
  async send(d: EsimDelivery): Promise<string> {
    this.sent.push(d);
    const via = d.channel === 'WEBSITE' ? `email:${d.buyerEmail ?? 'unknown'}` : `${d.channel.toLowerCase()}-chat`;
    this.log?.(`delivered eSIM ${d.iccid} via ${via}`, { unitId: d.unitId });
    return `${via}:${d.unitId}`;
  }
}

/**
 * DELIVER_ESIM job. The unit row is locked while sending, so a refund approved at the same moment
 * either happens first (we see revokedAt and do not send) or waits until delivery is recorded.
 */
export function deliverEsimHandler(db: Db, delivery: DeliveryChannel) {
  return async (job: Job) => {
    const { unitId } = job.payload as { unitId: string };
    const result = await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "EsimUnit" WHERE "id" = ${unitId} FOR UPDATE`;
        const unit = await tx.esimUnit.findUnique({
          where: { id: unitId },
          include: { issuedProviderOrder: true, orderItem: { include: { order: true } } },
        });
        if (!unit) throw new PermanentFailure(`unit ${unitId} not found`);
        if (unit.status !== 'ISSUED' || unit.revokedAt) return null; // refunded / already delivered
        const esim = unit.issuedProviderOrder;
        if (!esim?.iccid || !esim.qrCode) throw new PermanentFailure('issued unit without eSIM data');
        const order = unit.orderItem.order;
        const ref = await delivery.send({
          unitId,
          channel: order.channel,
          externalOrderId: order.externalOrderId,
          buyerEmail: order.buyerEmail,
          buyerName: order.buyerName,
          productName: unit.orderItem.productName,
          iccid: esim.iccid,
          qrCode: esim.qrCode,
        });
        await tx.esimUnit.update({ where: { id: unitId }, data: { status: 'DELIVERED', deliveredAt: new Date(), deliveryChannel: ref } });
        return { orderId: order.id, channel: order.channel };
      },
      { timeout: 20_000 },
    );
    if (!result) return;
    await refreshOrderStatus(db, result.orderId);
    if (result.channel !== 'WEBSITE') {
      const waiting = await db.esimUnit.count({
        where: { orderItem: { orderId: result.orderId }, status: { in: ['PENDING', 'PURCHASING', 'ISSUED'] } },
      });
      if (waiting === 0) {
        await enqueue(db, {
          type: JOB_MARK_CHANNEL_DELIVERED,
          payload: { orderId: result.orderId },
          dedupeKey: `${JOB_MARK_CHANNEL_DELIVERED}:${result.orderId}`,
        });
      }
    }
  };
}

/** Tells Shopee / Lazada the digital goods were delivered, once every live eSIM of the order is out. */
export function markChannelDeliveredHandler(db: Db, marketplaces: Marketplaces) {
  return async (job: Job) => {
    const { orderId } = job.payload as { orderId: string };
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId } });
    if (order.channel === 'WEBSITE') return;
    await marketplaces[order.channel].markDelivered(order.externalOrderId, `esim-${order.id}`);
  };
}

/** What the buyer may see: QR codes only for live, delivered/issued eSIMs; refunded ones are hidden. */
export async function buyerEsims(db: Db, orderId: string) {
  const units = await db.esimUnit.findMany({
    where: { orderItem: { orderId } },
    include: { issuedProviderOrder: true, orderItem: true },
    orderBy: [{ orderItem: { lineNo: 'asc' } }, { unitIndex: 'asc' }],
  });
  return units.map((u) => {
    const visible = (u.status === 'ISSUED' || u.status === 'DELIVERED') && !u.revokedAt;
    return {
      unitId: u.id,
      product: u.orderItem.productName,
      status: u.status,
      iccid: visible ? (u.issuedProviderOrder?.iccid ?? null) : null,
      qrCode: visible ? (u.issuedProviderOrder?.qrCode ?? null) : null,
    };
  });
}
