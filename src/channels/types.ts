/**
 * One interface for both marketplaces. The real clients (shopee/client.ts, lazada/client.ts) call
 * the Open Platform APIs; the fakes (fake.ts) keep state in memory for tests and the demo.
 * Everything above this layer only sees these normalised shapes.
 */
export type MarketplaceChannel = 'SHOPEE' | 'LAZADA';

export interface PublishListingInput {
  listingId: string;
  title: string;
  tier1: { name: string; options: string[] };
  tier2: { name: string; options: string[] };
  variations: Array<{ sellerSku: string; tier1Index: number; tier2Index: number; priceMyr: string }>;
}

export interface PublishListingResult {
  externalItemId: string;
  skus: Array<{ sellerSku: string; externalSkuId: string }>;
}

export interface PriceUpdate {
  externalItemId: string;
  externalSkuId: string;
  sellerSku: string;
  priceMyr: string;
}

/** Normalised order status: we only buy eSIMs for PAID orders. */
export type ChannelOrderState = 'UNPAID' | 'PAID' | 'CANCELLED' | 'COMPLETED';

export interface ChannelOrderItem {
  /** Our SKU (Shopee model_sku / Lazada SellerSku) -> Variation.sellerSku */
  sellerSku: string;
  externalItemRef: string;
  quantity: number;
  unitPriceMyr: string;
  /** Lazada returns one order_item_id per unit; Shopee has none. */
  externalOrderItemIds: string[];
}

export interface ChannelOrder {
  externalOrderId: string;
  rawStatus: string;
  state: ChannelOrderState;
  buyerName: string | null;
  placedAt: Date;
  paidAt: Date | null;
  totalPaidMyr: string;
  items: ChannelOrderItem[];
  raw: unknown;
}

export interface ChannelSettlementLine {
  type: 'ITEM_PRICE' | 'VOUCHER' | 'COMMISSION' | 'SERVICE_FEE' | 'TRANSACTION_FEE' | 'REFUND' | 'ADJUSTMENT' | 'PAYOUT';
  externalRef: string;
  amountMyr: string;
  description?: string;
}

export interface ChannelSettlement {
  /** true once the money is released (Shopee escrow released / Lazada transactions settled). */
  final: boolean;
  netPayoutMyr: string;
  lines: ChannelSettlementLine[];
  raw: unknown;
}

export type ChannelRefundState = 'REQUESTED' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED';

export interface ChannelRefund {
  externalRefundId: string;
  externalOrderId: string;
  kind: 'RETURN' | 'CANCEL';
  state: ChannelRefundState;
  /** Amount the marketplace gives back to the buyer (marketplace decides). */
  refundAmountMyr: string;
  reason: string | null;
  items: Array<{ sellerSku: string; quantity: number; externalOrderItemIds: string[] }>;
  raw: unknown;
}

export type PushEvent =
  | { kind: 'ORDER'; externalOrderId: string; status?: string; dedupeKey: string }
  | { kind: 'REFUND'; externalRefundId: string; externalOrderId: string; dedupeKey: string }
  | { kind: 'IGNORE'; dedupeKey: string; reason: string };

export interface MarketplaceAdapter {
  readonly channel: MarketplaceChannel;
  publishListing(input: PublishListingInput): Promise<PublishListingResult>;
  updatePrices(updates: PriceUpdate[]): Promise<void>;
  getOrder(externalOrderId: string): Promise<ChannelOrder | null>;
  /** Order ids updated in [from, to): used by the reconciliation poll. */
  listUpdatedOrderIds(from: Date, to: Date): Promise<string[]>;
  getSettlement(externalOrderId: string): Promise<ChannelSettlement | null>;
  getRefund(externalRefundId: string, externalOrderId?: string): Promise<ChannelRefund | null>;
  /** Accept a return/refund on the platform (after we revoked the eSIMs). */
  acceptRefund(refund: ChannelRefund): Promise<void>;
  /** Tell the platform the digital goods were delivered (so the order completes). */
  markDelivered(externalOrderId: string, deliveryRef: string): Promise<void>;
  verifyPush(input: { rawBody: string; headers: Record<string, string | string[] | undefined>; url: string }): boolean;
  parsePush(body: unknown): PushEvent;
}
