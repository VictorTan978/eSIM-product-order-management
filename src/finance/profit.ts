import { Prisma } from '@prisma/client';
import type { Db } from '../lib/db.js';

export interface OrderProfitRow {
  orderId: string;
  channel: string;
  externalOrderId: string;
  orderStatus: string;
  placedAt: Date;
  buyerPaidMyr: Prisma.Decimal;
  settlementState: string | null;
  revenueMyr: Prisma.Decimal;
  costMyr: Prisma.Decimal;
  issuedEsims: bigint;
  buyerRefundMyr: Prisma.Decimal;
  providerCreditMyr: Prisma.Decimal;
  pendingProviderCredits: bigint;
  profitMyr: Prisma.Decimal;
  profitState: 'FINAL' | 'PROVISIONAL';
}

/** Profit per order from the order_profit_v view (see the constraints migration for the formula). */
export async function orderProfit(db: Db, orderId: string): Promise<OrderProfitRow | null> {
  const rows = await db.$queryRaw<OrderProfitRow[]>`SELECT * FROM "order_profit_v" WHERE "orderId" = ${orderId}`;
  return rows[0] ?? null;
}

export async function listOrderProfit(db: Db, opts: { channel?: string; limit?: number } = {}): Promise<OrderProfitRow[]> {
  const where = opts.channel ? Prisma.sql`WHERE "channel" = ${opts.channel}::"Channel"` : Prisma.empty;
  return db.$queryRaw<OrderProfitRow[]>`SELECT * FROM "order_profit_v" ${where} ORDER BY "placedAt" DESC LIMIT ${opts.limit ?? 100}`;
}

export function serializeProfit(r: OrderProfitRow) {
  return {
    orderId: r.orderId,
    channel: r.channel,
    externalOrderId: r.externalOrderId,
    orderStatus: r.orderStatus,
    placedAt: r.placedAt,
    buyerPaidMyr: r.buyerPaidMyr.toFixed(2),
    revenueMyr: r.revenueMyr.toFixed(2),
    revenueSource:
      r.channel === 'SHOPEE' ? 'Shopee escrow_amount (estimate until escrow is synced)'
        : r.channel === 'LAZADA' ? 'Lazada finance transactions (estimate until synced)'
          : 'amount paid minus payment gateway fee',
    settlementState: r.settlementState,
    costMyr: r.costMyr.toFixed(2),
    costSource: 'provider netPrice (USD) of each issued eSIM × USD→MYR rate stored at purchase',
    issuedEsims: Number(r.issuedEsims),
    buyerRefundMyr: r.buyerRefundMyr.toFixed(2),
    providerCreditMyr: r.providerCreditMyr.toFixed(2),
    pendingProviderCredits: Number(r.pendingProviderCredits),
    profitMyr: r.profitMyr.toFixed(2),
    profitState: r.profitState,
  };
}
