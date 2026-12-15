import { Prisma } from '@prisma/client';
import type { Db } from '../lib/db.js';

/**
 * Report 1: profit by day × channel × destination (Malaysia time).
 * Why: it answers the pricing question directly. The same 1.5× markup lands very differently
 * after Shopee/Lazada fees, refunds and provider credits; this shows per channel and destination
 * whether the markup still earns money, and which days/destinations drive profit.
 * Order revenue (settlement) is allocated to its items by share of the amount paid.
 */
export async function profitByDayChannelDestination(db: Db, opts: { from?: Date; to?: Date } = {}) {
  const from = opts.from ?? new Date('2000-01-01');
  const to = opts.to ?? new Date('2100-01-01');
  const rows = await db.$queryRaw<
    Array<{
      day: string;
      channel: string;
      destination: string;
      orders: bigint;
      esimsSold: bigint;
      revenueMyr: Prisma.Decimal;
      costMyr: Prisma.Decimal;
      providerCreditMyr: Prisma.Decimal;
      buyerRefundMyr: Prisma.Decimal;
      profitMyr: Prisma.Decimal;
    }>
  >`
    WITH item AS (
      SELECT o."id" AS order_id, o."channel", oi."id" AS item_id, oi."destinationCode" AS destination,
             to_char((o."placedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kuala_Lumpur', 'YYYY-MM-DD') AS day,
             oi."quantity" * oi."unitPriceMyr" AS item_paid, o."totalPaidMyr" AS order_paid
      FROM "Order" o JOIN "OrderItem" oi ON oi."orderId" = o."id"
      WHERE o."status" NOT IN ('RECEIVED', 'CANCELLED') AND o."placedAt" >= ${from} AND o."placedAt" < ${to}
    ),
    cost AS (
      SELECT u."orderItemId" AS item_id, SUM(po."costMyr") AS cost, COUNT(*) AS esims
      FROM "ProviderOrder" po JOIN "EsimUnit" u ON u."id" = po."esimUnitId"
      WHERE po."status" = 'ISSUED' GROUP BY 1
    ),
    refund AS (
      SELECT u."orderItemId" AS item_id, SUM(COALESCE(ri."providerCreditMyr", 0)) AS credit, SUM(ri."buyerAmountMyr") AS refunded
      FROM "RefundItem" ri JOIN "Refund" r ON r."id" = ri."refundId" JOIN "EsimUnit" u ON u."id" = ri."esimUnitId"
      WHERE ri."activeUnitId" IS NOT NULL AND r."status" IN ('APPROVED', 'COMPLETED') GROUP BY 1
    )
    SELECT i.day, i."channel"::text AS channel, i.destination,
           COUNT(DISTINCT i.order_id) AS orders,
           COALESCE(SUM(c.esims), 0) AS "esimsSold",
           ROUND(SUM(v."revenueMyr" * i.item_paid / NULLIF(i.order_paid, 0)), 2) AS "revenueMyr",
           COALESCE(SUM(c.cost), 0) AS "costMyr",
           COALESCE(SUM(r.credit), 0) AS "providerCreditMyr",
           COALESCE(SUM(r.refunded), 0) AS "buyerRefundMyr",
           ROUND(SUM(v."revenueMyr" * i.item_paid / NULLIF(i.order_paid, 0)) - COALESCE(SUM(c.cost), 0) + COALESCE(SUM(r.credit), 0), 2) AS "profitMyr"
    FROM item i
    JOIN "order_profit_v" v ON v."orderId" = i.order_id
    LEFT JOIN cost c ON c.item_id = i.item_id
    LEFT JOIN refund r ON r.item_id = i.item_id
    GROUP BY i.day, i."channel", i.destination
    ORDER BY i.day DESC, i."channel", i.destination`;
  return rows.map((r) => {
    const revenue = r.revenueMyr ?? new Prisma.Decimal(0);
    return {
      day: r.day,
      channel: r.channel,
      destination: r.destination,
      orders: Number(r.orders),
      esimsSold: Number(r.esimsSold),
      revenueMyr: revenue.toFixed(2),
      costMyr: r.costMyr.toFixed(2),
      buyerRefundMyr: r.buyerRefundMyr.toFixed(2),
      providerCreditMyr: r.providerCreditMyr.toFixed(2),
      profitMyr: r.profitMyr.toFixed(2),
      marginPct: revenue.isZero() ? null : r.profitMyr.dividedBy(revenue).times(100).toFixed(1),
    };
  });
}

/**
 * Report 2: refund rate and provider-credit recovery by product and channel.
 * Why: refunds are where money silently leaks: the buyer gets money back but the provider often
 * credits little or nothing. This shows which products/carriers get refunded and how much of
 * their cost we actually recover.
 */
export async function refundRateByProduct(db: Db) {
  const rows = await db.$queryRaw<
    Array<{ productCode: string; channel: string; sold: bigint; refunded: bigint; refundedCostUsd: Prisma.Decimal | null; creditUsd: Prisma.Decimal | null; buyerRefundMyr: Prisma.Decimal | null }>
  >`
    SELECT oi."productCode", o."channel"::text AS channel,
           COUNT(u."id") FILTER (WHERE u."status" <> 'CANCELLED') AS sold,
           COUNT(u."id") FILTER (WHERE u."status" = 'REFUNDED') AS refunded,
           SUM(po."netPriceUsd") FILTER (WHERE u."status" = 'REFUNDED') AS "refundedCostUsd",
           SUM(ri."providerCreditUsd") AS "creditUsd",
           SUM(ri."buyerAmountMyr") AS "buyerRefundMyr"
    FROM "EsimUnit" u
    JOIN "OrderItem" oi ON oi."id" = u."orderItemId"
    JOIN "Order" o ON o."id" = oi."orderId"
    LEFT JOIN "ProviderOrder" po ON po."id" = u."issuedProviderOrderId"
    LEFT JOIN "RefundItem" ri ON ri."esimUnitId" = u."id" AND ri."activeUnitId" IS NOT NULL
    GROUP BY oi."productCode", o."channel"
    ORDER BY refunded DESC, sold DESC`;
  return rows.map((r) => {
    const sold = Number(r.sold);
    const refunded = Number(r.refunded);
    const cost = r.refundedCostUsd ?? new Prisma.Decimal(0);
    const credit = r.creditUsd ?? new Prisma.Decimal(0);
    return {
      productCode: r.productCode,
      channel: r.channel,
      sold,
      refunded,
      refundRatePct: sold === 0 ? null : ((refunded / sold) * 100).toFixed(1),
      buyerRefundMyr: (r.buyerRefundMyr ?? new Prisma.Decimal(0)).toFixed(2),
      refundedCostUsd: cost.toFixed(2),
      providerCreditUsd: credit.toFixed(2),
      recoveryPct: cost.isZero() ? null : credit.dividedBy(cost).times(100).toFixed(1),
    };
  });
}
