-- Constraints and views Prisma's schema language cannot express.
-- Prisma Migrate does not diff CHECK constraints or views, so they are never dropped by later migrations.

-- ── listings ──────────────────────────────────────────────────────────────
ALTER TABLE "ListingTier"
  ADD CONSTRAINT "ListingTier_level_check" CHECK ("level" IN (1, 2));

ALTER TABLE "Variation"
  ADD CONSTRAINT "Variation_prices_positive" CHECK (
    "computedPriceMyr" > 0
    AND "effectivePriceMyr" > 0
    AND ("overridePriceMyr" IS NULL OR "overridePriceMyr" > 0)
  ),
  -- effective price is always override ?? computed
  ADD CONSTRAINT "Variation_effective_price" CHECK (
    "effectivePriceMyr" = COALESCE("overridePriceMyr", "computedPriceMyr")
  );

ALTER TABLE "PricingConfig"
  ADD CONSTRAINT "PricingConfig_positive" CHECK ("markup" > 0 AND "usdToMyr" > 0);

ALTER TABLE "ProviderProduct"
  ADD CONSTRAINT "ProviderProduct_net_price_positive" CHECK ("netPriceUsd" > 0);

-- ── orders ────────────────────────────────────────────────────────────────
ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "OrderItem_price_non_negative" CHECK ("unitPriceMyr" >= 0);

ALTER TABLE "EsimUnit"
  ADD CONSTRAINT "EsimUnit_unit_index_positive" CHECK ("unitIndex" >= 1),
  -- a refunded eSIM must carry revokedAt (that is what hides the QR code)
  ADD CONSTRAINT "EsimUnit_refunded_is_revoked" CHECK ("status" <> 'REFUNDED' OR "revokedAt" IS NOT NULL);

-- One live order/create attempt per eSIM unit:
-- liveUnitId is UNIQUE; it must equal esimUnitId while the attempt is not FAILED, and be NULL once FAILED.
ALTER TABLE "ProviderOrder"
  ADD CONSTRAINT "ProviderOrder_live_slot" CHECK (
    ("status" =  'FAILED' AND "liveUnitId" IS NULL)
    OR ("status" <> 'FAILED' AND "liveUnitId" = "esimUnitId")
  ),
  ADD CONSTRAINT "ProviderOrder_issued_has_esim" CHECK (
    "status" <> 'ISSUED' OR ("iccid" IS NOT NULL AND "qrCode" IS NOT NULL)
  ),
  ADD CONSTRAINT "ProviderOrder_cost_non_negative" CHECK ("netPriceUsd" >= 0 AND "costMyr" >= 0);

-- ── refunds ───────────────────────────────────────────────────────────────
-- An eSIM can be in at most one live (not rejected) refund: activeUnitId is UNIQUE and equals esimUnitId or NULL.
ALTER TABLE "RefundItem"
  ADD CONSTRAINT "RefundItem_active_slot" CHECK ("activeUnitId" IS NULL OR "activeUnitId" = "esimUnitId"),
  ADD CONSTRAINT "RefundItem_amounts_non_negative" CHECK (
    "buyerAmountMyr" >= 0
    AND ("providerCreditUsd" IS NULL OR "providerCreditUsd" >= 0)
    AND ("providerCreditMyr" IS NULL OR "providerCreditMyr" >= 0)
  ),
  -- a RECORDED provider credit always has its amount (0 is a valid amount)
  ADD CONSTRAINT "RefundItem_recorded_has_amount" CHECK (
    "providerCreditStatus" <> 'RECORDED'
    OR ("providerCreditUsd" IS NOT NULL AND "providerCreditMyr" IS NOT NULL AND "usdToMyr" IS NOT NULL)
  );

ALTER TABLE "Refund"
  ADD CONSTRAINT "Refund_buyer_amount_non_negative" CHECK ("buyerRefundMyr" >= 0);

-- ── jobs ──────────────────────────────────────────────────────────────────
ALTER TABLE "Job"
  ADD CONSTRAINT "Job_active_key" CHECK (
    ("status" IN ('PENDING', 'RUNNING') AND "activeKey" IS NOT DISTINCT FROM "dedupeKey")
    OR ("status" NOT IN ('PENDING', 'RUNNING') AND "activeKey" IS NULL)
  );

-- ── profit per order ──────────────────────────────────────────────────────
-- revenue  = what the channel pays us (OrderSettlement.netPayoutMyr: Shopee escrow_amount,
--            Lazada finance transactions, website amount paid minus PSP fee). Buyer refunds are
--            already inside it (escrow / finance reversals / website REFUND line).
-- cost     = provider netPrice of every eSIM actually ISSUED, at the FX rate stored at purchase.
-- credit   = what the provider credited back for refunded eSIMs (recorded by an admin, may be 0).
CREATE VIEW "order_profit_v" AS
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
    WHEN s."state" = 'FINAL' AND COALESCE(r."pendingCredits", 0) = 0 THEN 'FINAL'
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
