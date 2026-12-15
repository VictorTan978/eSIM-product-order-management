import { fetchJson, type FetchLike } from '../../lib/http.js';
import type {
  ChannelOrder,
  ChannelOrderState,
  ChannelRefund,
  ChannelSettlement,
  MarketplaceAdapter,
  PriceUpdate,
  PublishListingInput,
  PublishListingResult,
  PushEvent,
} from '../types.js';
import { shopeeSign, verifyShopeePush } from './sign.js';

export interface ShopeeConfig {
  baseUrl: string;
  partnerId: number;
  partnerKey: string;
  shopId: number;
  accessToken: string;
  pushUrl: string;
  /** Category / logistics ids for a digital-goods eSIM item: shop-specific, configured per shop. */
  categoryId?: number;
  logisticsChannelId?: number;
  imageId?: string;
}

/** Shopee push codes we handle (Open Platform push mechanism). */
export const SHOPEE_PUSH_ORDER_STATUS = 3;
export const SHOPEE_PUSH_RETURN_UPDATE = 29; // assumption: return/refund status push

const PAID_STATES = new Set(['READY_TO_SHIP', 'PROCESSED', 'RETRY_SHIP', 'SHIPPED', 'TO_CONFIRM_RECEIVE']);

export function mapShopeeOrderStatus(status: string): ChannelOrderState {
  if (status === 'UNPAID') return 'UNPAID';
  if (status === 'CANCELLED') return 'CANCELLED';
  if (status === 'COMPLETED' || status === 'TO_RETURN') return 'COMPLETED';
  if (PAID_STATES.has(status)) return 'PAID';
  // IN_CANCEL: the buyer asked to cancel. Start no purchase; CANCELLED or READY_TO_SHIP follows.
  return 'UNPAID'; // unknown: do not fulfil
}

/**
 * Shopee Open Platform v2 client (MY). Not exercised against the live API (no credentials);
 * request shapes follow https://open.shopee.com/documents. Tests use the fake adapter.
 */
export class ShopeeClient implements MarketplaceAdapter {
  readonly channel = 'SHOPEE' as const;
  constructor(private readonly cfg: ShopeeConfig, private readonly fetchImpl: FetchLike = fetch) {}

  /** Builds the signed URL for a shop-level API call. Exposed for tests. */
  signedUrl(path: string, query: Record<string, string | number> = {}, timestamp = Math.floor(Date.now() / 1000)): string {
    const sign = shopeeSign({
      partnerId: this.cfg.partnerId,
      partnerKey: this.cfg.partnerKey,
      path,
      timestamp,
      accessToken: this.cfg.accessToken,
      shopId: this.cfg.shopId,
    });
    const params = new URLSearchParams({
      partner_id: String(this.cfg.partnerId),
      timestamp: String(timestamp),
      access_token: this.cfg.accessToken,
      shop_id: String(this.cfg.shopId),
      sign,
      ...Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])),
    });
    return `${this.cfg.baseUrl}${path}?${params.toString()}`;
  }

  private async call<T>(method: 'GET' | 'POST', path: string, query: Record<string, string | number> = {}, body?: unknown): Promise<T> {
    const { status, body: res } = await fetchJson(this.fetchImpl, this.signedUrl(path, query), {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const r = res as { error?: string; message?: string; response?: T };
    if (status >= 400 || (r?.error && r.error !== '')) {
      throw new Error(`Shopee ${path} failed: ${status} ${r?.error ?? ''} ${r?.message ?? ''}`);
    }
    return r.response as T;
  }

  async publishListing(input: PublishListingInput): Promise<PublishListingResult> {
    const prices = input.variations.map((v) => Number(v.priceMyr));
    const item = await this.call<{ item_id: number }>('POST', '/api/v2/product/add_item', {}, {
      item_name: input.title,
      description: `${input.title}. Instant eSIM QR code delivered after payment.`,
      original_price: Math.min(...prices),
      seller_stock: [{ stock: 9999 }],
      category_id: this.cfg.categoryId,
      image: { image_id_list: this.cfg.imageId ? [this.cfg.imageId] : [] },
      weight: 0.01,
      logistic_info: [{ logistic_id: this.cfg.logisticsChannelId, enabled: true }],
      item_sku: input.listingId,
      condition: 'NEW',
    });
    const models = await this.call<{ model: Array<{ model_id: number; model_sku: string }> }>(
      'POST',
      '/api/v2/product/init_tier_variation',
      {},
      {
        item_id: item.item_id,
        tier_variation: [
          { name: input.tier1.name, option_list: input.tier1.options.map((option) => ({ option })) },
          { name: input.tier2.name, option_list: input.tier2.options.map((option) => ({ option })) },
        ],
        model: input.variations.map((v) => ({
          tier_index: [v.tier1Index, v.tier2Index],
          original_price: Number(v.priceMyr),
          model_sku: v.sellerSku,
          seller_stock: [{ stock: 9999 }],
        })),
      },
    );
    return {
      externalItemId: String(item.item_id),
      skus: models.model.map((m) => ({ sellerSku: m.model_sku, externalSkuId: String(m.model_id) })),
    };
  }

  async updatePrices(updates: PriceUpdate[]): Promise<void> {
    const byItem = new Map<string, PriceUpdate[]>();
    for (const u of updates) byItem.set(u.externalItemId, [...(byItem.get(u.externalItemId) ?? []), u]);
    for (const [itemId, list] of byItem) {
      await this.call('POST', '/api/v2/product/update_price', {}, {
        item_id: Number(itemId),
        price_list: list.map((u) => ({ model_id: Number(u.externalSkuId), original_price: Number(u.priceMyr) })),
      });
    }
  }

  async getOrder(orderSn: string): Promise<ChannelOrder | null> {
    const r = await this.call<{ order_list: ShopeeOrder[] }>('GET', '/api/v2/order/get_order_detail', {
      order_sn_list: orderSn,
      response_optional_fields: 'buyer_username,item_list,total_amount,pay_time',
    });
    const o = r.order_list?.[0];
    if (!o) return null;
    return {
      externalOrderId: o.order_sn,
      rawStatus: o.order_status,
      state: mapShopeeOrderStatus(o.order_status),
      buyerName: o.buyer_username ?? null,
      placedAt: new Date(o.create_time * 1000),
      paidAt: o.pay_time ? new Date(o.pay_time * 1000) : null,
      totalPaidMyr: String(o.total_amount),
      items: o.item_list.map((it) => ({
        sellerSku: it.model_sku,
        externalItemRef: `${it.item_id}:${it.model_id}`,
        quantity: it.model_quantity_purchased,
        unitPriceMyr: String(it.model_discounted_price),
        externalOrderItemIds: [],
      })),
      raw: o,
    };
  }

  async listUpdatedOrderIds(from: Date, to: Date): Promise<string[]> {
    const ids: string[] = [];
    let cursor = '';
    // Shopee allows a 15-day window per call.
    for (;;) {
      const r = await this.call<{ order_list: Array<{ order_sn: string }>; more: boolean; next_cursor: string }>(
        'GET',
        '/api/v2/order/get_order_list',
        {
          time_range_field: 'update_time',
          time_from: Math.floor(from.getTime() / 1000),
          time_to: Math.floor(to.getTime() / 1000),
          page_size: 100,
          cursor,
        },
      );
      ids.push(...r.order_list.map((o) => o.order_sn));
      if (!r.more) break;
      cursor = r.next_cursor;
    }
    return ids;
  }

  async getSettlement(orderSn: string): Promise<ChannelSettlement | null> {
    const r = await this.call<{ order_income?: ShopeeOrderIncome }>('GET', '/api/v2/payment/get_escrow_detail', {
      order_sn: orderSn,
    });
    const inc = r.order_income;
    if (!inc) return null;
    const line = (type: ChannelSettlement['lines'][number]['type'], field: keyof ShopeeOrderIncome, sign: 1 | -1) => ({
      type,
      externalRef: `escrow:${orderSn}:${String(field)}`,
      amountMyr: (sign * Number(inc[field] ?? 0)).toFixed(2),
      description: String(field),
    });
    // escrow_amount is what Shopee releases to us: already net of fees, vouchers and refunds.
    return {
      final: Boolean(inc.escrow_release_time),
      netPayoutMyr: Number(inc.escrow_amount).toFixed(2),
      lines: [{ type: 'PAYOUT', externalRef: `escrow:${orderSn}:escrow_amount`, amountMyr: Number(inc.escrow_amount).toFixed(2), description: 'escrow_amount' }],
      raw: { ...inc, breakdown: [line('COMMISSION', 'commission_fee', -1), line('SERVICE_FEE', 'service_fee', -1), line('TRANSACTION_FEE', 'seller_transaction_fee', -1)] },
    };
  }

  async getRefund(returnSn: string): Promise<ChannelRefund | null> {
    const r = await this.call<ShopeeReturn>('GET', '/api/v2/returns/get_return_detail', { return_sn: returnSn });
    if (!r?.return_sn) return null;
    const state = r.status === 'ACCEPTED' || r.status === 'REFUND_PAID' || r.status === 'COMPLETED'
      ? 'ACCEPTED'
      : r.status === 'CANCELLED' || r.status === 'CLOSED'
        ? 'CANCELLED'
        : r.status === 'JUDGING' || r.status === 'REQUESTED' || r.status === 'PROCESSING' || r.status === 'SELLER_DISPUTE'
          ? 'REQUESTED'
          : 'REJECTED';
    return {
      externalRefundId: r.return_sn,
      externalOrderId: r.order_sn,
      kind: 'RETURN',
      state,
      refundAmountMyr: Number(r.refund_amount).toFixed(2),
      reason: r.reason ?? null,
      items: r.item.map((it) => ({ sellerSku: it.variation_sku ?? it.item_sku, quantity: it.amount, externalOrderItemIds: [] })),
      raw: r,
    };
  }

  async acceptRefund(refund: ChannelRefund): Promise<void> {
    if (refund.kind === 'RETURN') await this.call('POST', '/api/v2/returns/confirm', {}, { return_sn: refund.externalRefundId });
    else await this.call('POST', '/api/v2/order/handle_buyer_cancellation', {}, { order_sn: refund.externalOrderId, operation: 'ACCEPT' });
  }

  async markDelivered(orderSn: string, deliveryRef: string): Promise<void> {
    // Digital goods: ship with the shop's non-integrated channel, our eSIM delivery ref as tracking number.
    await this.call('POST', '/api/v2/logistics/ship_order', {}, { order_sn: orderSn, non_integrated: { tracking_number: deliveryRef } });
  }

  verifyPush(input: { rawBody: string; headers: Record<string, string | string[] | undefined>; url: string }): boolean {
    const auth = input.headers['authorization'];
    return verifyShopeePush(this.cfg.partnerKey, this.cfg.pushUrl, input.rawBody, Array.isArray(auth) ? auth[0] : auth);
  }

  parsePush(body: unknown): PushEvent {
    return parseShopeePush(body);
  }
}

export function parseShopeePush(body: unknown): PushEvent {
  const b = body as { code?: number; timestamp?: number; data?: Record<string, unknown> };
  const d = b?.data ?? {};
  if (b?.code === SHOPEE_PUSH_ORDER_STATUS && typeof d.ordersn === 'string') {
    return { kind: 'ORDER', externalOrderId: d.ordersn, status: String(d.status ?? ''), dedupeKey: `3:${d.ordersn}:${d.status}:${d.update_time ?? b.timestamp}` };
  }
  if (b?.code === SHOPEE_PUSH_RETURN_UPDATE && typeof d.return_sn === 'string') {
    return {
      kind: 'REFUND',
      externalRefundId: d.return_sn,
      externalOrderId: String(d.ordersn ?? d.order_sn ?? ''),
      dedupeKey: `29:${d.return_sn}:${d.status ?? ''}:${d.update_time ?? b.timestamp}`,
    };
  }
  return { kind: 'IGNORE', dedupeKey: `${b?.code}:${b?.timestamp}:${JSON.stringify(d).slice(0, 200)}`, reason: `push code ${b?.code} not handled` };
}

interface ShopeeOrder {
  order_sn: string;
  order_status: string;
  buyer_username?: string;
  create_time: number;
  pay_time?: number;
  total_amount: number;
  item_list: Array<{ item_id: number; model_id: number; model_sku: string; model_quantity_purchased: number; model_discounted_price: number }>;
}

interface ShopeeOrderIncome {
  escrow_amount: number;
  commission_fee?: number;
  service_fee?: number;
  seller_transaction_fee?: number;
  escrow_release_time?: number;
}

interface ShopeeReturn {
  return_sn: string;
  order_sn: string;
  status: string;
  refund_amount: number;
  reason?: string;
  item: Array<{ item_sku: string; variation_sku?: string; amount: number }>;
}
