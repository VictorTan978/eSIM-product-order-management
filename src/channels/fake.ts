import { shopeePushSignature } from './shopee/sign.js';
import { lazadaPushSignature } from './lazada/sign.js';
import { parseShopeePush, SHOPEE_PUSH_ORDER_STATUS, SHOPEE_PUSH_RETURN_UPDATE } from './shopee/client.js';
import { parseLazadaPush, LAZADA_PUSH_REVERSE_ORDER, LAZADA_PUSH_TRADE_ORDER } from './lazada/client.js';
import { verifyShopeePush } from './shopee/sign.js';
import { verifyLazadaPush } from './lazada/sign.js';
import type {
  ChannelOrder,
  ChannelRefund,
  ChannelSettlement,
  MarketplaceAdapter,
  MarketplaceChannel,
  PriceUpdate,
  PublishListingInput,
  PublishListingResult,
  PushEvent,
} from './types.js';

export interface FakeSecrets {
  shopee: { partnerKey: string; pushUrl: string };
  lazada: { appKey: string; appSecret: string };
}

/**
 * In-memory marketplace used by tests and the demo. It behaves like the platform from our side
 * (orders, refunds, settlements, price updates) and signs push bodies with the REAL signing
 * functions, so the webhook endpoints verify them exactly as they would verify Shopee/Lazada.
 */
export class FakeMarketplace implements MarketplaceAdapter {
  readonly orders = new Map<string, ChannelOrder>();
  readonly refunds = new Map<string, ChannelRefund>();
  readonly settlements = new Map<string, ChannelSettlement>();
  readonly published: PublishListingInput[] = [];
  readonly priceUpdates: PriceUpdate[] = [];
  readonly delivered: Array<{ externalOrderId: string; deliveryRef: string }> = [];
  readonly acceptedRefunds: string[] = [];
  /** Make the next N updatePrices calls fail (simulates a platform outage). */
  failPriceUpdates = 0;
  private seq = 1;

  constructor(readonly channel: MarketplaceChannel, private readonly secrets: FakeSecrets) {}

  async publishListing(input: PublishListingInput): Promise<PublishListingResult> {
    this.published.push(input);
    const base = this.seq++ * 1000;
    return {
      externalItemId: `${this.channel.toLowerCase()}-item-${base}`,
      skus: input.variations.map((v, i) => ({ sellerSku: v.sellerSku, externalSkuId: `${this.channel.toLowerCase()}-sku-${base + i}` })),
    };
  }

  async updatePrices(updates: PriceUpdate[]): Promise<void> {
    if (this.failPriceUpdates > 0) {
      this.failPriceUpdates--;
      throw new Error(`${this.channel} price update failed (simulated outage)`);
    }
    this.priceUpdates.push(...updates);
  }

  async getOrder(id: string) {
    return this.orders.get(id) ?? null;
  }

  async listUpdatedOrderIds(): Promise<string[]> {
    return [...this.orders.keys()];
  }

  async getSettlement(id: string) {
    return this.settlements.get(id) ?? null;
  }

  async getRefund(id: string) {
    return this.refunds.get(id) ?? null;
  }

  async acceptRefund(refund: ChannelRefund) {
    this.acceptedRefunds.push(refund.externalRefundId);
  }

  async markDelivered(externalOrderId: string, deliveryRef: string) {
    this.delivered.push({ externalOrderId, deliveryRef });
  }

  verifyPush(input: { rawBody: string; headers: Record<string, string | string[] | undefined>; url: string }): boolean {
    const auth = input.headers['authorization'];
    const a = Array.isArray(auth) ? auth[0] : auth;
    return this.channel === 'SHOPEE'
      ? verifyShopeePush(this.secrets.shopee.partnerKey, this.secrets.shopee.pushUrl, input.rawBody, a)
      : verifyLazadaPush(this.secrets.lazada.appKey, this.secrets.lazada.appSecret, input.rawBody, a);
  }

  parsePush(body: unknown): PushEvent {
    return this.channel === 'SHOPEE' ? parseShopeePush(body) : parseLazadaPush(body);
  }

  // ───────────── helpers for tests / demo ─────────────

  reset() {
    this.orders.clear();
    this.refunds.clear();
    this.settlements.clear();
    this.published.length = 0;
    this.priceUpdates.length = 0;
    this.delivered.length = 0;
    this.acceptedRefunds.length = 0;
    this.failPriceUpdates = 0;
  }

  putOrder(order: ChannelOrder) {
    this.orders.set(order.externalOrderId, order);
  }

  putRefund(refund: ChannelRefund) {
    this.refunds.set(refund.externalRefundId, refund);
  }

  putSettlement(orderId: string, s: ChannelSettlement) {
    this.settlements.set(orderId, s);
  }

  /** A signed push body the platform would send for an order status change. */
  orderPush(externalOrderId: string, status: string, updateTime = Math.floor(Date.now() / 1000)) {
    const body =
      this.channel === 'SHOPEE'
        ? { code: SHOPEE_PUSH_ORDER_STATUS, shop_id: 1, timestamp: updateTime, data: { ordersn: externalOrderId, status, update_time: updateTime } }
        : { message_type: LAZADA_PUSH_TRADE_ORDER, seller_id: '1', timestamp: updateTime, data: { trade_order_id: externalOrderId, order_status: status, status_update_time: updateTime } };
    return this.sign(body);
  }

  /** A signed push body for a return / reverse order change. */
  refundPush(externalRefundId: string, externalOrderId: string, status: string, updateTime = Math.floor(Date.now() / 1000)) {
    const body =
      this.channel === 'SHOPEE'
        ? { code: SHOPEE_PUSH_RETURN_UPDATE, shop_id: 1, timestamp: updateTime, data: { return_sn: externalRefundId, ordersn: externalOrderId, status, update_time: updateTime } }
        : { message_type: LAZADA_PUSH_REVERSE_ORDER, seller_id: '1', timestamp: updateTime, data: { reverse_order_id: externalRefundId, trade_order_id: externalOrderId, reverse_status: status, status_update_time: updateTime } };
    return this.sign(body);
  }

  sign(body: unknown): { rawBody: string; headers: Record<string, string> } {
    const rawBody = JSON.stringify(body);
    const authorization =
      this.channel === 'SHOPEE'
        ? shopeePushSignature(this.secrets.shopee.partnerKey, this.secrets.shopee.pushUrl, rawBody)
        : lazadaPushSignature(this.secrets.lazada.appKey, this.secrets.lazada.appSecret, rawBody);
    return { rawBody, headers: { 'content-type': 'application/json', authorization } };
  }
}
