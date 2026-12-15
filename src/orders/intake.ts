import { Prisma, type Channel } from '@prisma/client';
import type { Db, Tx } from '../lib/db.js';
import { unprocessable } from '../lib/errors.js';
import { dec, money } from '../lib/money.js';
import { enqueue } from '../jobs/queue.js';
import { expandUnits, rollupOrderStatus } from './model.js';

export const JOB_PURCHASE_ESIM = 'PURCHASE_ESIM';

export interface IncomingOrderItem {
  /** Our SKU (Shopee model_sku / Lazada SellerSku / website variation sku) */
  sellerSku: string;
  externalItemRef?: string | null;
  quantity: number;
  unitPriceMyr: string;
  externalOrderItemIds?: string[];
}

/** A channel order in our terms. Website, Shopee and Lazada all arrive here. */
export interface IncomingOrder {
  channel: Channel;
  externalOrderId: string;
  state: 'UNPAID' | 'PAID' | 'CANCELLED' | 'COMPLETED';
  rawStatus: string;
  buyerName?: string | null;
  buyerEmail?: string | null;
  placedAt: Date;
  paidAt?: Date | null;
  totalPaidMyr: string;
  items: IncomingOrderItem[];
  raw?: unknown;
}

export interface IntakeResult {
  orderId: string;
  created: boolean;
  status: string;
  purchaseJobsQueued: number;
  cancelled: boolean;
}

export interface IntakeHooks {
  /** Called inside the transaction when a channel cancels an order that already has bought eSIMs. */
  onCancelAfterPurchase?: (tx: Tx, orderId: string, order: IncomingOrder) => Promise<void>;
  /** Website PSP fee rate, used for the website settlement. */
  websitePspFeeRate?: string;
}

/**
 * Idempotent order upsert, safe under concurrency (push + poll + retry arriving at the same time):
 *   1. INSERT ... ON CONFLICT DO NOTHING on (channel, externalOrderId)
 *   2. SELECT ... FOR UPDATE: whoever holds the lock creates items/units once
 *   3. apply the channel state: PAID -> queue one PURCHASE_ESIM job per unit (deduplicated per unit),
 *      CANCELLED -> cancel units not bought yet (and refund the bought ones)
 * Running it twice with the same input changes nothing the second time.
 */
export async function upsertOrder(db: Db, input: IncomingOrder, hooks: IntakeHooks = {}): Promise<IntakeResult> {
  validateIncoming(input);
  return db.$transaction(
    async (tx) => {
      await tx.order.createMany({
        data: [
          {
            channel: input.channel,
            externalOrderId: input.externalOrderId,
            externalStatus: input.rawStatus,
            status: 'RECEIVED',
            buyerName: input.buyerName ?? null,
            buyerEmail: input.buyerEmail ?? null,
            totalPaidMyr: money(input.totalPaidMyr),
            placedAt: input.placedAt,
            rawJson: (input.raw ?? Prisma.JsonNull) as Prisma.InputJsonValue,
          },
        ],
        skipDuplicates: true,
      });
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Order" WHERE "channel" = ${input.channel}::"Channel" AND "externalOrderId" = ${input.externalOrderId}
        FOR UPDATE`;
      const orderId = locked!.id;
      const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: { include: { units: true } } } });
      const created = order.items.length === 0;
      if (created) await createItems(tx, orderId, input);

      await tx.order.update({
        where: { id: orderId },
        data: { externalStatus: input.rawStatus, rawJson: (input.raw ?? Prisma.JsonNull) as Prisma.InputJsonValue },
      });

      let purchaseJobsQueued = 0;
      let cancelled = false;
      if (input.state === 'PAID' || input.state === 'COMPLETED') {
        purchaseJobsQueued = await markPaid(tx, orderId, input, hooks);
      } else if (input.state === 'CANCELLED') {
        cancelled = await cancelOrder(tx, orderId, input, hooks);
      }
      const final = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
      return { orderId, created, status: final.status, purchaseJobsQueued, cancelled };
    },
    { isolationLevel: 'ReadCommitted', timeout: 20_000 },
  );
}

function validateIncoming(input: IncomingOrder) {
  if (!input.externalOrderId) throw unprocessable('INVALID_ORDER', 'externalOrderId is required');
  if (input.items.length === 0) throw unprocessable('INVALID_ORDER', 'order has no items');
  for (const it of input.items) {
    if (!Number.isInteger(it.quantity) || it.quantity < 1) throw unprocessable('INVALID_ORDER', 'quantity must be ≥ 1');
    if (dec(it.unitPriceMyr).lt(0)) throw unprocessable('INVALID_ORDER', 'price must be ≥ 0');
  }
}

async function createItems(tx: Tx, orderId: string, input: IncomingOrder) {
  for (const [i, it] of input.items.entries()) {
    const variation = await tx.variation.findUnique({
      where: { channel_sellerSku: { channel: input.channel, sellerSku: it.sellerSku } },
      include: { providerProduct: { include: { destination: true } } },
    });
    if (!variation) {
      // Unknown SKU: keep the order (so it is visible) but it cannot be fulfilled automatically.
      throw unprocessable('UNKNOWN_SKU', `no ${input.channel} variation with SKU ${it.sellerSku}`);
    }
    const p = variation.providerProduct;
    await tx.orderItem.create({
      data: {
        orderId,
        lineNo: i + 1,
        variationId: variation.id,
        providerProductId: p.id,
        externalItemRef: it.externalItemRef ?? null,
        quantity: it.quantity,
        unitPriceMyr: money(it.unitPriceMyr),
        productCode: p.productCode,
        productName: p.productName,
        destinationCode: p.destination.code,
        productType: p.productType,
        units: { create: expandUnits(it.quantity, it.externalOrderItemIds ?? []) },
      },
    });
  }
}

async function markPaid(tx: Tx, orderId: string, input: IncomingOrder, hooks: IntakeHooks): Promise<number> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
  if (order.status === 'RECEIVED') {
    await tx.order.update({
      where: { id: orderId },
      data: { status: 'FULFILLING', paidAt: input.paidAt ?? new Date(), totalPaidMyr: money(input.totalPaidMyr) },
    });
    await createEstimatedSettlement(tx, orderId, input, hooks);
  }
  // queue a purchase for every unit still waiting; the dedupe key makes re-queueing a no-op
  const pending = await tx.esimUnit.findMany({ where: { orderItem: { orderId }, status: 'PENDING' }, select: { id: true } });
  let queued = 0;
  for (const u of pending) {
    if (await enqueue(tx, { type: JOB_PURCHASE_ESIM, payload: { unitId: u.id }, dedupeKey: `${JOB_PURCHASE_ESIM}:${u.id}` })) queued++;
  }
  return queued;
}

/**
 * Revenue estimate until the channel reports real numbers. Website: we know our PSP fee, so it is
 * the real figure. Marketplaces: the amount paid, replaced by Shopee escrow / Lazada transactions
 * when the settlement sync runs.
 */
async function createEstimatedSettlement(tx: Tx, orderId: string, input: IncomingOrder, hooks: IntakeHooks) {
  const paid = money(input.totalPaidMyr);
  const lines: Array<{ type: 'ITEM_PRICE' | 'TRANSACTION_FEE'; externalRef: string; amountMyr: Prisma.Decimal; description: string }> = [
    { type: 'ITEM_PRICE', externalRef: 'estimate:paid', amountMyr: paid, description: 'amount paid by buyer' },
  ];
  if (input.channel === 'WEBSITE') {
    const fee = money(paid.times(dec(hooks.websitePspFeeRate ?? '0')));
    lines.push({ type: 'TRANSACTION_FEE', externalRef: 'psp:fee', amountMyr: fee.negated(), description: 'payment gateway fee' });
  }
  const net = lines.reduce((a, l) => a.plus(l.amountMyr), dec(0));
  await tx.orderSettlement.upsert({
    where: { orderId },
    create: {
      orderId,
      channel: input.channel,
      source: input.channel === 'WEBSITE' ? 'WEBSITE_PSP' : input.channel === 'SHOPEE' ? 'SHOPEE_ESCROW' : 'LAZADA_FINANCE',
      state: input.channel === 'WEBSITE' ? 'FINAL' : 'ESTIMATED',
      netPayoutMyr: net,
      lines: { create: lines },
    },
    update: {},
  });
}

async function cancelOrder(tx: Tx, orderId: string, input: IncomingOrder, hooks: IntakeHooks): Promise<boolean> {
  // units not bought yet are simply cancelled: their purchase jobs see CANCELLED and stop
  await tx.esimUnit.updateMany({ where: { orderItem: { orderId }, status: 'PENDING' }, data: { status: 'CANCELLED' } });
  const bought = await tx.esimUnit.count({
    where: { orderItem: { orderId }, status: { in: ['PURCHASING', 'ISSUED', 'DELIVERED', 'FAILED'] } },
  });
  if (bought > 0 && hooks.onCancelAfterPurchase) {
    await hooks.onCancelAfterPurchase(tx, orderId, input);
  }
  await refreshOrderStatus(tx, orderId);
  return true;
}

/** Recomputes Order.status from its units (no-op before payment). */
export async function refreshOrderStatus(tx: Tx | Db, orderId: string) {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: { include: { units: { select: { status: true } } } } },
  });
  if (order.status === 'RECEIVED') {
    const allCancelled = order.items.every((i) => i.units.every((u) => u.status === 'CANCELLED'));
    if (allCancelled) await tx.order.update({ where: { id: orderId }, data: { status: 'CANCELLED' } });
    return;
  }
  const status = rollupOrderStatus(order.items.flatMap((i) => i.units.map((u) => u.status)));
  if (status !== order.status) await tx.order.update({ where: { id: orderId }, data: { status } });
}
