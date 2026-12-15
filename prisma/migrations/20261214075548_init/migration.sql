-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('WEBSITE', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "ProductType" AS ENUM ('DAILY_PACK', 'DATA_PACK');

-- CreateEnum
CREATE TYPE "ActiveType" AS ENUM ('AUTO_ACTIVATE', 'ACTIVATE_ON_ORDER');

-- CreateEnum
CREATE TYPE "CatalogStatus" AS ENUM ('ACTIVE', 'DELISTED');

-- CreateEnum
CREATE TYPE "SyncRunStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "ListingStatus" AS ENUM ('DRAFT', 'ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "ConstraintStatus" AS ENUM ('OK', 'VIOLATED');

-- CreateEnum
CREATE TYPE "VariationStatus" AS ENUM ('ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "ChannelSyncStatus" AS ENUM ('NOT_SYNCED', 'PENDING', 'SYNCED', 'FAILED', 'HELD');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('RECEIVED', 'PAID', 'FULFILLING', 'FULFILLED', 'PARTIALLY_FAILED', 'FAILED', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "EsimUnitStatus" AS ENUM ('PENDING', 'PURCHASING', 'ISSUED', 'DELIVERED', 'FAILED', 'CANCELLED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "ProviderOrderStatus" AS ENUM ('CREATED', 'SUBMITTED', 'ISSUED', 'FAILED');

-- CreateEnum
CREATE TYPE "WebhookSource" AS ENUM ('PROVIDER', 'SHOPEE', 'LAZADA');

-- CreateEnum
CREATE TYPE "WebhookStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED', 'REJECTED_SIGNATURE');

-- CreateEnum
CREATE TYPE "RefundSource" AS ENUM ('SHOPEE_RETURN', 'SHOPEE_CANCEL', 'LAZADA_REVERSE', 'WEBSITE_BUYER', 'ADMIN');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED', 'COMPLETED');

-- CreateEnum
CREATE TYPE "ProviderCreditStatus" AS ENUM ('NOT_REQUESTED', 'REQUESTED', 'RECORDED');

-- CreateEnum
CREATE TYPE "UsageAtRefund" AS ENUM ('UNUSED', 'PARTIALLY_USED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "SettlementSource" AS ENUM ('SHOPEE_ESCROW', 'LAZADA_FINANCE', 'WEBSITE_PSP');

-- CreateEnum
CREATE TYPE "SettlementState" AS ENUM ('ESTIMATED', 'FINAL');

-- CreateEnum
CREATE TYPE "SettlementLineType" AS ENUM ('ITEM_PRICE', 'VOUCHER', 'COMMISSION', 'SERVICE_FEE', 'TRANSACTION_FEE', 'REFUND', 'ADJUSTMENT', 'PAYOUT');

-- CreateTable
CREATE TABLE "Destination" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "countryCodes" TEXT[],

    CONSTRAINT "Destination_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CatalogSyncRun" (
    "id" TEXT NOT NULL,
    "status" "SyncRunStatus" NOT NULL DEFAULT 'RUNNING',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "totalReported" INTEGER,
    "seenCount" INTEGER NOT NULL DEFAULT 0,
    "createdCount" INTEGER NOT NULL DEFAULT 0,
    "changedCount" INTEGER NOT NULL DEFAULT 0,
    "delistedCount" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,

    CONSTRAINT "CatalogSyncRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderProduct" (
    "id" TEXT NOT NULL,
    "productCode" TEXT NOT NULL,
    "destinationId" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "productType" "ProductType" NOT NULL,
    "activeType" "ActiveType" NOT NULL,
    "countryCodes" TEXT[],
    "netPriceUsd" DECIMAL(12,2) NOT NULL,
    "usageDays" INTEGER NOT NULL,
    "validityDays" INTEGER NOT NULL,
    "isUnlimited" BOOLEAN NOT NULL DEFAULT false,
    "dailyDataMb" INTEGER,
    "totalDataMb" INTEGER,
    "dataLabel" TEXT NOT NULL,
    "dataLimited" BOOLEAN NOT NULL,
    "highSpeed" TEXT,
    "limitSpeed" TEXT,
    "ruleDesc" TEXT,
    "cardType" TEXT,
    "periodType" INTEGER,
    "mccList" TEXT[],
    "contentHash" TEXT NOT NULL,
    "rawJson" JSONB NOT NULL,
    "status" "CatalogStatus" NOT NULL DEFAULT 'ACTIVE',
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "delistedAt" TIMESTAMP(3),

    CONSTRAINT "ProviderProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderProductSnapshot" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "syncRunId" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "netPriceUsd" DECIMAL(12,2) NOT NULL,
    "rawJson" JSONB NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderProductSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Listing" (
    "id" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "groupingKey" TEXT NOT NULL,
    "destinationId" TEXT NOT NULL,
    "productType" "ProductType" NOT NULL,
    "title" TEXT NOT NULL,
    "status" "ListingStatus" NOT NULL DEFAULT 'DRAFT',
    "constraintStatus" "ConstraintStatus" NOT NULL DEFAULT 'OK',
    "constraintNote" TEXT,
    "externalItemId" TEXT,
    "syncStatus" "ChannelSyncStatus" NOT NULL DEFAULT 'NOT_SYNCED',
    "lastSyncedAt" TIMESTAMP(3),
    "lastSyncError" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Listing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListingTier" (
    "id" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "level" INTEGER NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "ListingTier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListingTierOption" (
    "id" TEXT NOT NULL,
    "tierId" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "sortValue" INTEGER NOT NULL,

    CONSTRAINT "ListingTierOption_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Variation" (
    "id" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "providerProductId" TEXT NOT NULL,
    "tier1OptionId" TEXT NOT NULL,
    "tier2OptionId" TEXT NOT NULL,
    "status" "VariationStatus" NOT NULL DEFAULT 'ACTIVE',
    "sellerSku" TEXT NOT NULL,
    "externalSkuId" TEXT,
    "computedPriceMyr" DECIMAL(12,2) NOT NULL,
    "computedWithConfigId" TEXT NOT NULL,
    "overridePriceMyr" DECIMAL(12,2),
    "overrideSetBy" TEXT,
    "overrideSetAt" TIMESTAMP(3),
    "effectivePriceMyr" DECIMAL(12,2) NOT NULL,
    "platformPriceMyr" DECIMAL(12,2),
    "priceSyncStatus" "ChannelSyncStatus" NOT NULL DEFAULT 'NOT_SYNCED',
    "priceVersion" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "Variation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PricingConfig" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "markup" DECIMAL(8,4) NOT NULL,
    "usdToMyr" DECIMAL(12,6) NOT NULL,
    "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PricingConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "externalOrderId" TEXT NOT NULL,
    "externalStatus" TEXT,
    "status" "OrderStatus" NOT NULL DEFAULT 'RECEIVED',
    "buyerEmail" TEXT,
    "buyerName" TEXT,
    "totalPaidMyr" DECIMAL(12,2) NOT NULL,
    "placedAt" TIMESTAMP(3) NOT NULL,
    "paidAt" TIMESTAMP(3),
    "rawJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "variationId" TEXT,
    "providerProductId" TEXT NOT NULL,
    "externalItemRef" TEXT,
    "quantity" INTEGER NOT NULL,
    "unitPriceMyr" DECIMAL(12,2) NOT NULL,
    "productCode" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "destinationCode" TEXT NOT NULL,
    "productType" "ProductType" NOT NULL,

    CONSTRAINT "OrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EsimUnit" (
    "id" TEXT NOT NULL,
    "orderItemId" TEXT NOT NULL,
    "unitIndex" INTEGER NOT NULL,
    "externalOrderItemId" TEXT,
    "status" "EsimUnitStatus" NOT NULL DEFAULT 'PENDING',
    "issuedProviderOrderId" TEXT,
    "deliveredAt" TIMESTAMP(3),
    "deliveryChannel" TEXT,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EsimUnit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderOrder" (
    "id" TEXT NOT NULL,
    "esimUnitId" TEXT NOT NULL,
    "attemptNo" INTEGER NOT NULL,
    "idempotencyKey" VARCHAR(64) NOT NULL,
    "channelOrderNo" VARCHAR(100) NOT NULL,
    "providerOrderNo" TEXT,
    "productCode" TEXT NOT NULL,
    "status" "ProviderOrderStatus" NOT NULL DEFAULT 'CREATED',
    "submitCount" INTEGER NOT NULL DEFAULT 0,
    "failureCode" TEXT,
    "lastError" TEXT,
    "iccid" TEXT,
    "qrCode" TEXT,
    "imsi" TEXT,
    "msisdn" TEXT,
    "orderType" TEXT,
    "latestActivationTime" TIMESTAMP(3),
    "esimStatus" TEXT,
    "profileState" TEXT,
    "issuedAt" TIMESTAMP(3),
    "netPriceUsd" DECIMAL(12,2) NOT NULL,
    "usdToMyr" DECIMAL(12,6) NOT NULL,
    "costMyr" DECIMAL(12,2) NOT NULL,
    "pricingConfigId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "liveUnitId" TEXT,

    CONSTRAINT "ProviderOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookEvent" (
    "id" TEXT NOT NULL,
    "source" "WebhookSource" NOT NULL,
    "eventType" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "signatureValid" BOOLEAN NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "WebhookStatus" NOT NULL DEFAULT 'RECEIVED',
    "receiveCount" INTEGER NOT NULL DEFAULT 1,
    "error" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "WebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IdempotencyRecord" (
    "key" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "responseCode" INTEGER NOT NULL,
    "responseBody" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IdempotencyRecord_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "Job" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "dedupeKey" TEXT,
    "activeKey" TEXT,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "runAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 10,
    "lockedBy" TEXT,
    "lockedUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "Job_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SystemState" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SystemState_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "source" "RefundSource" NOT NULL,
    "externalRefundId" TEXT NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'REQUESTED',
    "reason" TEXT,
    "buyerRefundMyr" DECIMAL(12,2) NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "rawJson" JSONB,

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefundItem" (
    "id" TEXT NOT NULL,
    "refundId" TEXT NOT NULL,
    "esimUnitId" TEXT NOT NULL,
    "usageAtRefund" "UsageAtRefund" NOT NULL DEFAULT 'UNKNOWN',
    "providerStatusAtRefund" TEXT,
    "buyerAmountMyr" DECIMAL(12,2) NOT NULL,
    "providerCreditStatus" "ProviderCreditStatus" NOT NULL DEFAULT 'NOT_REQUESTED',
    "providerTicketRef" TEXT,
    "providerCreditUsd" DECIMAL(12,2),
    "usdToMyr" DECIMAL(12,6),
    "providerCreditMyr" DECIMAL(12,2),
    "recordedBy" TEXT,
    "recordedAt" TIMESTAMP(3),
    "activeUnitId" TEXT,

    CONSTRAINT "RefundItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderSettlement" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "channel" "Channel" NOT NULL,
    "source" "SettlementSource" NOT NULL,
    "state" "SettlementState" NOT NULL DEFAULT 'ESTIMATED',
    "netPayoutMyr" DECIMAL(12,2) NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rawJson" JSONB,

    CONSTRAINT "OrderSettlement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementLine" (
    "id" TEXT NOT NULL,
    "settlementId" TEXT NOT NULL,
    "type" "SettlementLineType" NOT NULL,
    "externalRef" TEXT NOT NULL,
    "amountMyr" DECIMAL(12,2) NOT NULL,
    "description" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SettlementLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Destination_code_key" ON "Destination"("code");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderProduct_productCode_key" ON "ProviderProduct"("productCode");

-- CreateIndex
CREATE INDEX "ProviderProduct_destinationId_productType_status_idx" ON "ProviderProduct"("destinationId", "productType", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderProductSnapshot_productId_contentHash_key" ON "ProviderProductSnapshot"("productId", "contentHash");

-- CreateIndex
CREATE INDEX "Listing_channel_destinationId_productType_idx" ON "Listing"("channel", "destinationId", "productType");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_id_channel_key" ON "Listing"("id", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_groupingKey_key" ON "Listing"("channel", "groupingKey");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_externalItemId_key" ON "Listing"("channel", "externalItemId");

-- CreateIndex
CREATE UNIQUE INDEX "ListingTier_listingId_level_key" ON "ListingTier"("listingId", "level");

-- CreateIndex
CREATE UNIQUE INDEX "ListingTierOption_tierId_position_key" ON "ListingTierOption"("tierId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "ListingTierOption_tierId_label_key" ON "ListingTierOption"("tierId", "label");

-- CreateIndex
CREATE UNIQUE INDEX "ListingTierOption_id_listingId_key" ON "ListingTierOption"("id", "listingId");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_channel_providerProductId_key" ON "Variation"("channel", "providerProductId");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_listingId_tier1OptionId_tier2OptionId_key" ON "Variation"("listingId", "tier1OptionId", "tier2OptionId");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_channel_sellerSku_key" ON "Variation"("channel", "sellerSku");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_channel_externalSkuId_key" ON "Variation"("channel", "externalSkuId");

-- CreateIndex
CREATE UNIQUE INDEX "PricingConfig_version_key" ON "PricingConfig"("version");

-- CreateIndex
CREATE INDEX "Order_channel_placedAt_idx" ON "Order"("channel", "placedAt");

-- CreateIndex
CREATE INDEX "Order_status_idx" ON "Order"("status");

-- CreateIndex
CREATE UNIQUE INDEX "Order_channel_externalOrderId_key" ON "Order"("channel", "externalOrderId");

-- CreateIndex
CREATE INDEX "OrderItem_destinationCode_productType_idx" ON "OrderItem"("destinationCode", "productType");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItem_orderId_lineNo_key" ON "OrderItem"("orderId", "lineNo");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_issuedProviderOrderId_key" ON "EsimUnit"("issuedProviderOrderId");

-- CreateIndex
CREATE INDEX "EsimUnit_status_idx" ON "EsimUnit"("status");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_orderItemId_unitIndex_key" ON "EsimUnit"("orderItemId", "unitIndex");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_externalOrderItemId_key" ON "EsimUnit"("externalOrderItemId");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderOrder_idempotencyKey_key" ON "ProviderOrder"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderOrder_channelOrderNo_key" ON "ProviderOrder"("channelOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderOrder_providerOrderNo_key" ON "ProviderOrder"("providerOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderOrder_iccid_key" ON "ProviderOrder"("iccid");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderOrder_liveUnitId_key" ON "ProviderOrder"("liveUnitId");

-- CreateIndex
CREATE INDEX "ProviderOrder_status_updatedAt_idx" ON "ProviderOrder"("status", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderOrder_esimUnitId_attemptNo_key" ON "ProviderOrder"("esimUnitId", "attemptNo");

-- CreateIndex
CREATE INDEX "WebhookEvent_status_receivedAt_idx" ON "WebhookEvent"("status", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WebhookEvent_source_dedupeKey_key" ON "WebhookEvent"("source", "dedupeKey");

-- CreateIndex
CREATE UNIQUE INDEX "Job_activeKey_key" ON "Job"("activeKey");

-- CreateIndex
CREATE INDEX "Job_status_runAt_idx" ON "Job"("status", "runAt");

-- CreateIndex
CREATE INDEX "Refund_orderId_idx" ON "Refund"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_channel_externalRefundId_key" ON "Refund"("channel", "externalRefundId");

-- CreateIndex
CREATE UNIQUE INDEX "RefundItem_activeUnitId_key" ON "RefundItem"("activeUnitId");

-- CreateIndex
CREATE INDEX "RefundItem_esimUnitId_idx" ON "RefundItem"("esimUnitId");

-- CreateIndex
CREATE UNIQUE INDEX "RefundItem_refundId_esimUnitId_key" ON "RefundItem"("refundId", "esimUnitId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderSettlement_orderId_key" ON "OrderSettlement"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "SettlementLine_settlementId_externalRef_key" ON "SettlementLine"("settlementId", "externalRef");

-- AddForeignKey
ALTER TABLE "ProviderProduct" ADD CONSTRAINT "ProviderProduct_destinationId_fkey" FOREIGN KEY ("destinationId") REFERENCES "Destination"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderProductSnapshot" ADD CONSTRAINT "ProviderProductSnapshot_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderProductSnapshot" ADD CONSTRAINT "ProviderProductSnapshot_syncRunId_fkey" FOREIGN KEY ("syncRunId") REFERENCES "CatalogSyncRun"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Listing" ADD CONSTRAINT "Listing_destinationId_fkey" FOREIGN KEY ("destinationId") REFERENCES "Destination"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingTier" ADD CONSTRAINT "ListingTier_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingTierOption" ADD CONSTRAINT "ListingTierOption_tierId_fkey" FOREIGN KEY ("tierId") REFERENCES "ListingTier"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListingTierOption" ADD CONSTRAINT "ListingTierOption_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_listingId_channel_fkey" FOREIGN KEY ("listingId", "channel") REFERENCES "Listing"("id", "channel") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_providerProductId_fkey" FOREIGN KEY ("providerProductId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_tier1OptionId_listingId_fkey" FOREIGN KEY ("tier1OptionId", "listingId") REFERENCES "ListingTierOption"("id", "listingId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_tier2OptionId_listingId_fkey" FOREIGN KEY ("tier2OptionId", "listingId") REFERENCES "ListingTierOption"("id", "listingId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Variation" ADD CONSTRAINT "Variation_computedWithConfigId_fkey" FOREIGN KEY ("computedWithConfigId") REFERENCES "PricingConfig"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "Variation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_providerProductId_fkey" FOREIGN KEY ("providerProductId") REFERENCES "ProviderProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EsimUnit" ADD CONSTRAINT "EsimUnit_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EsimUnit" ADD CONSTRAINT "EsimUnit_issuedProviderOrderId_fkey" FOREIGN KEY ("issuedProviderOrderId") REFERENCES "ProviderOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderOrder" ADD CONSTRAINT "ProviderOrder_esimUnitId_fkey" FOREIGN KEY ("esimUnitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderOrder" ADD CONSTRAINT "ProviderOrder_pricingConfigId_fkey" FOREIGN KEY ("pricingConfigId") REFERENCES "PricingConfig"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundItem" ADD CONSTRAINT "RefundItem_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundItem" ADD CONSTRAINT "RefundItem_esimUnitId_fkey" FOREIGN KEY ("esimUnitId") REFERENCES "EsimUnit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrderSettlement" ADD CONSTRAINT "OrderSettlement_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SettlementLine" ADD CONSTRAINT "SettlementLine_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "OrderSettlement"("id") ON DELETE CASCADE ON UPDATE CASCADE;
