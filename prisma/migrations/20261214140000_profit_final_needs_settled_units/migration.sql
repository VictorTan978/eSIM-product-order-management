-- Profit is FINAL only when the money is final AND every eSIM is settled. Before this, a website
-- order (settled at payment) showed FINAL profit while its eSIMs were still being bought (cost 0).
CREATE OR REPLACE VIEW "order_profit_v" AS
SELECT
  o."id"                                   AS "orderId",
  o."channel"                              AS "channel",
  o."externalOrderId"                      AS "externalOrderId",
  o."status"                               AS "orderStatus",
  o."placedAt"                             AS "placedAt",
  o."totalPaidMyr"                         AS "buyerPaidMyr",
  s."state"                                AS "settlementState",
  COALESCE(s."netPayoutMyr", 0)            AS "revenueMyr",
  COALESCE(c."costMyr", 0)                 AS "costMyr",
  COALESCE(c."issuedCount", 0)             AS "issuedEsims",
  COALESCE(r."buyerRefundMyr", 0)          AS "buyerRefundMyr",
  COALESCE(r."providerCreditMyr", 0)       AS "providerCreditMyr",
  COALESCE(r."pendingCredits", 0)          AS "pendingProviderCredits",
  COALESCE(s."netPayoutMyr", 0) - COALESCE(c."costMyr", 0) + COALESCE(r."providerCreditMyr", 0) AS "profitMyr",
  CASE
    WHEN s."state" = 'FINAL' AND COALESCE(r."pendingCredits", 0) = 0
         -- every eSIM settled: delivered, refunded or cancelled (a FAILED one still owes a refund)
         AND NOT EXISTS (
           SELECT 1 FROM "EsimUnit" u2 JOIN "OrderItem" oi2 ON oi2."id" = u2."orderItemId"
           WHERE oi2."orderId" = o."id" AND u2."status" IN ('PENDING', 'PURCHASING', 'ISSUED', 'FAILED')
         ) THEN 'FINAL'
    ELSE 'PROVISIONAL'
  END                                      AS "profitState"
FROM "Order" o
LEFT JOIN "OrderSettlement" s ON s."orderId" = o."id"
LEFT JOIN (
  SELECT oi."orderId", SUM(po."costMyr") AS "costMyr", COUNT(*) AS "issuedCount"
  FROM "ProviderOrder" po
  JOIN "EsimUnit" u   ON u."id" = po."esimUnitId"
  JOIN "OrderItem" oi ON oi."id" = u."orderItemId"
  WHERE po."status" = 'ISSUED'
  GROUP BY oi."orderId"
) c ON c."orderId" = o."id"
LEFT JOIN (
  SELECT rf."orderId",
         SUM(ri."buyerAmountMyr")                                            AS "buyerRefundMyr",
         SUM(COALESCE(ri."providerCreditMyr", 0))                            AS "providerCreditMyr",
         COUNT(*) FILTER (WHERE ri."providerCreditStatus" <> 'RECORDED')     AS "pendingCredits"
  FROM "RefundItem" ri
  JOIN "Refund" rf ON rf."id" = ri."refundId"
  WHERE ri."activeUnitId" IS NOT NULL AND rf."status" IN ('APPROVED', 'COMPLETED')
  GROUP BY rf."orderId"
) r ON r."orderId" = o."id";
